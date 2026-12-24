// Progresso de leitura nos outros aparelhos da mesma conta.
//
// O leitor não tem servidor: cada aparelho (computador, celular, tablet) fala direto com o
// Telegram. Para a pessoa parar num e continuar no outro, o app guarda o progresso num canal
// privado da conta dela ("Alexandria · Leitura"), criado por ele quando há o que guardar. Outro
// aparelho, com a mesma conta, acha esse canal sozinho: nada é configurado à mão.
//
// O canal tem um arquivo só (alexandria-leitura.json.gz), lido e gravado com as mesmas peças do
// catálogo. Cada aparelho continua com o progresso inteiro em disco (progress-store.js) e o
// junta com o do canal:
//  - por obra, vale a posição mais recente (updatedAt); os dias de leitura são somados;
//  - "marcar como não lida" apaga a posição, então fica anotado quando foi (removed): sem isso,
//    o outro aparelho traria a posição de volta.
// Quem grava por último não apaga o que o outro gravou: antes de gravar, o app lê o arquivo de
// novo e junta; e a cada conferência compara o que está lá com o que tem aqui.
'use strict';

const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { friendlyError, userError } = require('./errors');

const TITLE = 'Alexandria · Leitura';
const ABOUT = 'Onde você parou em cada obra do Alexandria, para continuar em outro aparelho. O app cuida deste canal: não apague nem edite por aqui.';
const DOC_NAME = 'alexandria-leitura.json.gz';
const CAPTION = 'Onde você parou em cada obra. O Alexandria atualiza este arquivo sozinho.';
const FAKE_FOLDER = 'channel-3'; // a pasta deste canal no Telegram de mentira
const VERSION = 1;
const DAYS_KEPT = 30;

const PUSH_MS = 2 * 60 * 1000;  // lendo: grava no canal no máximo a cada dois minutos (o Telegram limita as edições)
const SOON_MS = 1500;           // fechou a obra, marcou como lida ou saiu do app: grava em seguida
const POLL_MS = 2 * 60 * 1000;  // com o app aberto, confere se outro aparelho mudou algo (uma consulta leve)
const RETRY_MS = 60 * 1000;     // não deu para gravar: nova tentativa
const CHECK_GAP_MS = 20 * 1000; // voltar ao app várias vezes seguidas não vira várias conferências

const at = (e) => Number(e?.updatedAt) || 0;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Texto igual para conteúdos iguais (as chaves em ordem), para comparar o daqui com o de lá. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

/** Só o que tem a forma esperada: { progress: { id: posição }, removed: { id: quando } }. */
function clean(side) {
  const progress = {};
  const removed = {};
  for (const [id, e] of Object.entries(isObject(side?.progress) ? side.progress : {})) if (id && isObject(e)) progress[id] = e;
  for (const [id, t] of Object.entries(isObject(side?.removed) ? side.removed : {})) if (id && Number.isFinite(t) && t > 0) removed[id] = t;
  return { progress, removed };
}

/** A posição mais recente, com os dias de leitura dos dois aparelhos e o começo mais antigo. */
function mergeEntry(a, b) {
  if (!a || !b) return a || b || null;
  const [newer, older] = at(b) > at(a) ? [b, a] : [a, b];
  const days = [...new Set([...(Array.isArray(older.days) ? older.days : []), ...(Array.isArray(newer.days) ? newer.days : [])].filter(Number.isFinite))].sort((x, y) => x - y).slice(-DAYS_KEPT);
  const started = [a.startedAt, b.startedAt].filter((t) => Number.isFinite(t) && t > 0);
  return { ...newer, startedAt: started.length ? Math.min(...started) : newer.startedAt, days };
}

/**
 * Junta o progresso deste aparelho (mine) com o do canal (theirs).
 * Devolve { progress, removed, progressChanged, localChanged, remoteChanged }:
 *  - progressChanged: as posições daqui mudaram (as telas precisam saber);
 *  - localChanged: algo daqui mudou (posições ou as anotações de "não lida");
 *  - remoteChanged: o canal não tem tudo o que saiu da junção (precisa gravar).
 */
function mergeProgress(mine, theirs) {
  const L = clean(mine);
  const R = clean(theirs);
  const progress = {};
  const removed = {};
  for (const id of new Set([...Object.keys(L.progress), ...Object.keys(R.progress), ...Object.keys(L.removed), ...Object.keys(R.removed)])) {
    const e = mergeEntry(L.progress[id], R.progress[id]);
    const gone = Math.max(L.removed[id] || 0, R.removed[id] || 0);
    // Marcada como não lida depois da última leitura: fica sem posição nos dois
    if (gone && (!e || gone >= at(e))) removed[id] = gone;
    else if (e) progress[id] = e;
  }
  const out = stable({ progress, removed });
  return {
    progress, removed,
    progressChanged: stable(progress) !== stable(L.progress),
    localChanged: out !== stable(L),
    remoteChanged: out !== stable(R),
  };
}

const encode = (d) => zlib.gzipSync(Buffer.from(JSON.stringify({ v: VERSION, progress: d.progress, removed: d.removed }), 'utf8'));

/** O arquivo do canal. Ilegível vale como vazio (o daqui é gravado por cima). */
function decode(buf) {
  let d;
  try { d = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); } catch { return clean(null); }
  // Gravado por uma versão mais nova do app, num formato que esta não conhece: não mexe
  if (Number(d?.v) > VERSION) throw userError('O progresso de leitura foi gravado por uma versão mais nova do Alexandria. Atualize o app neste aparelho para continuar de onde parou nos outros.', 'PROGRESS_NEWER');
  return clean(d);
}

class ProgressSync extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir         pasta do app (guarda progress-sync.json)
   * @param {object} o.store       ProgressStore deste aparelho
   * @param {object} o.telegram    o serviço do acervo (este canal usa a mesma conexão)
   * @param {number} [o.pushMs] [o.soonMs] [o.pollMs] [o.retryMs]  esperas (testes)
   */
  constructor(o) {
    super();
    this.o = o;
    this.file = path.join(o.dir, 'progress-sync.json');
    this.store = o.store;
    this.main = o.telegram;
    this.tg = o.telegram.secondary(FAKE_FOLDER);
    this.tg.docName = DOC_NAME;
    this.pushMs = o.pushMs ?? PUSH_MS;
    this.soonMs = o.soonMs ?? SOON_MS;
    this.pollMs = o.pollMs ?? POLL_MS;
    this.retryMs = o.retryMs ?? RETRY_MS;

    const saved = readJson(this.file, null);
    this.s = {
      channelId: saved?.channelId ? String(saved.channelId) : null,
      messageId: saved?.messageId || null,
      stamp: saved?.stamp || null,
      // Sem este arquivo, o progresso que já existe aqui ainda não foi para o canal
      dirty: saved ? !!saved.dirty : true,
      removed: clean({ removed: saved?.removed }).removed,
      at: saved?.at || null,
    };
    this.status = 'off'; // off (sem conta) | idle (nada para guardar ainda) | syncing | ok | error
    this.error = null;
    this.channelId = null; // o canal achado nesta abertura do app
    this.changes = 0;      // mudanças feitas aqui (para saber se algo mudou durante uma gravação)
    this.firstPending = 0;
    this.pushTimer = null;
    this.pushAt = 0;
    this.saveTimer = null;
    this.pollTimer = null;
    this.running = null;
    this.again = false;
    this.lastRun = 0;

    this.store.onChange = (workId, entry) => this._localChange(workId, entry);
  }

  // ── Situação ─────────────────────────────────────────────────────────────

  publicState() { return { status: this.status, error: this.error, at: this.s.at }; }

  _set(status, error = null) {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error;
    this.emit('state', this.publicState());
  }

  _saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 400);
    this.saveTimer.unref?.();
  }

  /** Grava em disco o que este aparelho sabe do canal (ao fechar o app). */
  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try { writeJsonAtomic(this.file, this.s); } catch { /* disco cheio: a próxima conferência refaz */ }
  }

  // ── Mudanças feitas neste aparelho ───────────────────────────────────────

  _localChange(workId, entry) {
    if (entry) delete this.s.removed[workId]; else this.s.removed[workId] = Date.now();
    this.changes++;
    this.s.dirty = true;
    this._saveSoon();
    if (!this.firstPending) this.firstPending = Date.now();
    this._pushIn(Math.max(0, this.firstPending + this.pushMs - Date.now()));
  }

  /** Agenda a gravação; uma já marcada para antes continua valendo. */
  _pushIn(ms) {
    const when = Date.now() + ms;
    if (this.pushTimer && this.pushAt <= when) return;
    clearTimeout(this.pushTimer);
    this.pushAt = when;
    this.pushTimer = setTimeout(() => { this.pushTimer = null; this.sync(); }, ms);
    this.pushTimer.unref?.();
  }

  /** A obra foi fechada, marcada como lida ou o app saiu da frente: grava logo o que falta. */
  flushSoon() {
    if (this.s.dirty) this._pushIn(this.soonMs);
  }

  /** O app voltou para a frente: confere se outro aparelho mudou algo. */
  check() {
    if (!this.s.dirty && Date.now() - this.lastRun < CHECK_GAP_MS) return;
    this.sync();
  }

  start() {
    clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => this.sync(), this.pollMs);
    this.pollTimer.unref?.();
  }

  stop() {
    clearInterval(this.pollTimer);
    clearTimeout(this.pushTimer);
    this.pushTimer = null;
  }

  /** A conta saiu: o canal era dela. O progresso deste aparelho fica e vai para a conta que entrar. */
  reset() {
    this.stop();
    this.channelId = null;
    this.firstPending = 0;
    Object.assign(this.s, { channelId: null, messageId: null, stamp: null, dirty: true, at: null });
    this.flush();
    this._set('off');
  }

  // ── Conferir e gravar ────────────────────────────────────────────────────

  /** Junta o daqui com o do canal e grava o que faltar lá. Uma conferência por vez. */
  sync() {
    if (this.running) { this.again = true; return this.running; }
    this.running = this._run().finally(() => {
      this.running = null;
      if (this.again) { this.again = false; this.sync(); }
    });
    return this.running;
  }

  async _run() {
    clearTimeout(this.pushTimer);
    this.pushTimer = null;
    this.lastRun = Date.now();
    if (this.main.status.state !== 'ready') { this._set('off'); return this.publicState(); }
    if (this.status !== 'ok') this._set('syncing');
    try {
      const hasLocal = Object.keys(this.store.all()).length > 0 || Object.keys(this.s.removed).length > 0;
      if (!(await this._openChannel(hasLocal))) {
        this.s.dirty = false; // nada lido aqui e nenhum canal na conta: não há o que guardar
        this.firstPending = 0;
        this._set('idle');
        return this.publicState();
      }
      // Nada mudou aqui nem lá: não baixa o arquivo de novo
      if (!this.s.dirty && this.s.messageId) {
        const stamp = await this.tg.docStamp(this.s.messageId).catch(() => null);
        if (stamp && stamp === this.s.stamp) { this._done(); return this.publicState(); }
      }
      const remote = await this.tg.readCatalog();
      const theirs = remote ? decode(remote.data) : clean(null);
      // Daqui até a gravação em disco nada espera: o que a pessoa ler nesse meio-tempo entra depois
      const seen = this.changes;
      const m = mergeProgress({ progress: this.store.all(), removed: this.s.removed }, theirs);
      if (m.localChanged) {
        this.s.removed = m.removed;
        if (m.progressChanged) { this.store.replaceAll(m.progress); this.emit('progress', this.store.all()); }
      }
      let messageId = remote?.messageId || null;
      let stamp = remote?.stamp || null;
      if (m.remoteChanged) {
        messageId = await this.tg.writeCatalog(encode(m), CAPTION, messageId);
        // A marca do que este aparelho gravou. Sem ela (null), a próxima conferência baixa o arquivo
        stamp = this.tg.lastDocStamp || null;
      }
      Object.assign(this.s, { messageId, stamp });
      if (this.changes === seen) { this.s.dirty = false; this.firstPending = 0; }
      else this._pushIn(this.pushMs); // leu mais enquanto gravava: vai na próxima
      this._done();
    } catch (err) {
      this._set('error', friendlyError(err));
      if (this.s.dirty) this._pushIn(this.retryMs);
    }
    return this.publicState();
  }

  _done() {
    this.s.at = Date.now();
    this._saveSoon();
    this.status = 'ok';
    this.error = null;
    this.emit('state', this.publicState());
  }

  /**
   * Abre o canal do progresso: o desta abertura do app; senão procura na conta um criado pelo
   * app; senão cria (só se houver o que guardar). false = não há canal e não foi criado.
   */
  async _openChannel(create) {
    if (this.channelId) {
      try { await this.tg.useChannel(this.channelId); return true; } catch (err) {
        if (err.code !== 'CHANNEL_NOT_FOUND') throw err;
        this.channelId = null; // apagado no Telegram, ou outra conta entrou
      }
    }
    // Dois aparelhos podem ter criado o canal ao mesmo tempo: todos ficam com o mais antigo
    const pick = (list) => list.filter((c) => c.isCreator && c.isBroadcast && c.isPrivate && c.title === TITLE).sort((a, b) => Number(a.id) - Number(b.id))[0];
    let found = pick(await this.main.listChannels({ fresh: false }));
    if (!found && create) found = pick(await this.main.listChannels()); // confere de novo antes de criar
    if (found) await this.tg.useChannel(found.id);
    else if (create) found = await this.tg.createChannel(TITLE, ABOUT);
    else return false;
    this.channelId = String(found.id);
    // Outro canal (outra conta, ou o que valia foi apagado): o que este aparelho sabia do arquivo não vale mais
    if (this.s.channelId !== this.channelId) Object.assign(this.s, { channelId: this.channelId, messageId: null, stamp: null, dirty: true });
    return true;
  }

  /** Chamadas das telas (as mesmas no computador e no Android). */
  handlers() {
    return {
      'progress:sync': () => { this.flushSoon(); return { ok: true }; },
      'progress:syncState': () => this.publicState(),
    };
  }
}

module.exports = { ProgressSync, mergeProgress, PROGRESS_TITLE: TITLE, PROGRESS_DOC: DOC_NAME };
