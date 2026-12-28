// O que a pessoa faz num aparelho e vale nos outros da mesma conta: a base comum ao progresso de
// leitura (progress-sync.js) e aos favoritos (favorites-sync.js).
//
// O leitor não tem servidor: cada aparelho (computador, celular, tablet) fala direto com o
// Telegram. O app guarda essas coisas num canal privado da conta da pessoa ("Alexandria ·
// Leitura"), criado por ele quando há o que guardar. Outro aparelho, com a mesma conta, acha esse
// canal sozinho: nada é configurado à mão. Cada coisa tem um arquivo só dela no canal: assim uma
// versão do app que ainda não conhece uma delas não a apaga ao gravar a outra.
//
// Cada aparelho continua com tudo em disco e o junta com o do canal:
//  - por obra, vale a anotação mais recente (updatedAt);
//  - tirar uma obra ("não lida", "tirar dos favoritos") fica anotado com a data (removed): sem
//    isso, o outro aparelho a traria de volta.
// Quem grava por último não apaga o que o outro gravou: antes de gravar, o app lê o arquivo de
// novo e junta; e a cada conferência compara o que está lá com o que tem aqui.
'use strict';

const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { friendlyError, userError } = require('./errors');

const TITLE = 'Alexandria · Leitura';
const ABOUT = 'Onde você parou em cada obra do Alexandria e os seus favoritos, para valer em todos os seus aparelhos. O app cuida deste canal: não apague nem edite por aqui.';
const FAKE_FOLDER = 'channel-3'; // a pasta deste canal no Telegram de mentira
const VERSION = 1;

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

/** Só o que tem a forma esperada: { entries: { id: anotação }, removed: { id: quando } }. */
function clean(side) {
  const entries = {};
  const removed = {};
  for (const [id, e] of Object.entries(isObject(side?.entries) ? side.entries : {})) if (id && isObject(e)) entries[id] = e;
  for (const [id, t] of Object.entries(isObject(side?.removed) ? side.removed : {})) if (id && Number.isFinite(t) && t > 0) removed[id] = t;
  return { entries, removed };
}

/**
 * Junta o que está neste aparelho (mine) com o do canal (theirs). mergeEntry junta as duas
 * anotações da mesma obra. Devolve { entries, removed, entriesChanged, localChanged, remoteChanged }:
 *  - entriesChanged: as anotações daqui mudaram (as telas precisam saber);
 *  - localChanged: algo daqui mudou (as anotações ou o que foi tirado);
 *  - remoteChanged: o canal não tem tudo o que saiu da junção (precisa gravar).
 */
function mergeSides(mine, theirs, mergeEntry) {
  const L = clean(mine);
  const R = clean(theirs);
  const entries = {};
  const removed = {};
  for (const id of new Set([...Object.keys(L.entries), ...Object.keys(R.entries), ...Object.keys(L.removed), ...Object.keys(R.removed)])) {
    const e = mergeEntry(L.entries[id], R.entries[id]);
    const gone = Math.max(L.removed[id] || 0, R.removed[id] || 0);
    // Tirada depois da última anotação: fica sem ela nos dois
    if (gone && (!e || gone >= at(e))) removed[id] = gone;
    else if (e) entries[id] = e;
  }
  const out = stable({ entries, removed });
  return {
    entries, removed,
    entriesChanged: stable(entries) !== stable(L.entries),
    localChanged: out !== stable(L),
    remoteChanged: out !== stable(R),
  };
}

/**
 * O canal privado da conta. É um objeto só para tudo o que o app guarda nele: abrir passa por
 * uma fila, então o progresso e os favoritos, conferidos ao mesmo tempo, não criam um canal cada.
 */
class ReadingChannel {
  constructor(telegram) {
    this.main = telegram;
    this.id = null; // o canal achado nesta abertura do app
    this.last = Promise.resolve();
  }

  /** A conta saiu: o canal era dela. */
  reset() { this.id = null; }

  /**
   * Abre o canal em tg: o desta abertura do app; senão procura na conta um criado pelo app; senão
   * cria (só com create: há o que guardar). Devolve o número dele, ou null (não há e não foi criado).
   */
  open(tg, create) {
    const r = this.last.then(() => this._open(tg, create));
    this.last = r.catch(() => {});
    return r;
  }

  async _open(tg, create) {
    if (this.id) {
      try { await tg.useChannel(this.id); return this.id; } catch (err) {
        if (err.code !== 'CHANNEL_NOT_FOUND') throw err;
        this.id = null; // apagado no Telegram, ou outra conta entrou
      }
    }
    // Dois aparelhos podem ter criado o canal ao mesmo tempo: todos ficam com o mais antigo
    const pick = (list) => list.filter((c) => c.isCreator && c.isBroadcast && c.isPrivate && c.title === TITLE).sort((a, b) => Number(a.id) - Number(b.id))[0];
    let found = pick(await this.main.listChannels({ fresh: false }));
    if (!found && create) found = pick(await this.main.listChannels()); // confere de novo antes de criar
    if (found) await tg.useChannel(found.id);
    else if (create) found = await tg.createChannel(TITLE, ABOUT);
    else return null;
    this.id = String(found.id);
    return this.id;
  }
}

/**
 * Um arquivo do canal, junto com o que este aparelho tem. Quem herda diz o que é seu:
 *  - doc: { state, name, caption, field, event, newer } — o arquivo de situação em disco, o nome e
 *    a legenda do arquivo no canal, o campo das anotações dentro dele, o aviso às telas e o que
 *    dizer se ele foi gravado por uma versão mais nova do app;
 *  - mergeEntry(a, b): as duas anotações da mesma obra viram uma.
 */
class AccountSync extends EventEmitter {
  /**
   * @param {object} doc           ver acima
   * @param {object} o
   * @param {string} o.dir         pasta do app (guarda doc.state)
   * @param {object} o.store       o que há neste aparelho: all(), replaceAll(tudo) e onChange
   * @param {object} o.telegram    o serviço do acervo (este canal usa a mesma conexão)
   * @param {ReadingChannel} [o.channel]  o canal, quando já é usado por outro arquivo
   * @param {number} [o.pushMs] [o.soonMs] [o.pollMs] [o.retryMs]  esperas (testes)
   */
  constructor(doc, o) {
    super();
    this.doc = doc;
    this.o = o;
    this.file = path.join(o.dir, doc.state);
    this.store = o.store;
    this.main = o.telegram;
    this.tg = o.telegram.secondary(FAKE_FOLDER);
    this.tg.docName = doc.name;
    this.channel = o.channel || new ReadingChannel(o.telegram);
    this.pushMs = o.pushMs ?? PUSH_MS;
    this.soonMs = o.soonMs ?? SOON_MS;
    this.pollMs = o.pollMs ?? POLL_MS;
    this.retryMs = o.retryMs ?? RETRY_MS;

    const saved = readJson(this.file, null);
    this.s = {
      channelId: saved?.channelId ? String(saved.channelId) : null,
      messageId: saved?.messageId || null,
      stamp: saved?.stamp || null,
      // Sem este arquivo, o que já existe aqui ainda não foi para o canal
      dirty: saved ? !!saved.dirty : true,
      removed: clean({ removed: saved?.removed }).removed,
      at: saved?.at || null,
    };
    this.status = 'off'; // off (sem conta) | idle (nada para guardar ainda) | syncing | ok | error
    this.error = null;
    this.changes = 0;      // mudanças feitas aqui (para saber se algo mudou durante uma gravação)
    this.firstPending = 0;
    this.pushTimer = null;
    this.pushAt = 0;
    this.saveTimer = null;
    this.pollTimer = null;
    this.running = null;
    this.again = false;
    this.lastRun = 0;

    this.store.onChange = (...a) => this._localChange(...a);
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

  /** A conta saiu: o canal era dela. O que há neste aparelho fica e vai para a conta que entrar. */
  reset() {
    this.stop();
    this.channel.reset();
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
      // Sem canal na conta, o que foi tirado não tem de onde sair: só uma anotação pede um canal novo
      const hasLocal = Object.keys(this.store.all()).length > 0;
      if (!(await this._openChannel(hasLocal))) {
        this.s.dirty = false; // nada aqui e nenhum canal na conta: não há o que guardar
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
      const theirs = remote ? this._decode(remote.data) : clean(null);
      // Daqui até a gravação em disco nada espera: o que a pessoa fizer nesse meio-tempo entra depois
      const seen = this.changes;
      const m = mergeSides({ entries: this.store.all(), removed: this.s.removed }, theirs, this.mergeEntry);
      if (m.localChanged) {
        this.s.removed = m.removed;
        if (m.entriesChanged) { this.store.replaceAll(m.entries); this.emit(this.doc.event, this.store.all()); }
      }
      let messageId = remote?.messageId || null;
      let stamp = remote?.stamp || null;
      if (m.remoteChanged) {
        messageId = await this.tg.writeCatalog(this._encode(m), this.doc.caption, messageId);
        // A marca do que este aparelho gravou. Sem ela (null), a próxima conferência baixa o arquivo
        stamp = this.tg.lastDocStamp || null;
      }
      Object.assign(this.s, { messageId, stamp });
      if (this.changes === seen) { this.s.dirty = false; this.firstPending = 0; }
      else this._pushIn(this.pushMs); // mudou mais enquanto gravava: vai na próxima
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

  /** Abre o canal. false = não há canal e não foi criado. */
  async _openChannel(create) {
    const id = await this.channel.open(this.tg, create);
    if (!id) return false;
    // Outro canal (outra conta, ou o que valia foi apagado): o que este aparelho sabia do arquivo não vale mais
    if (this.s.channelId !== id) Object.assign(this.s, { channelId: id, messageId: null, stamp: null, dirty: true });
    return true;
  }

  // ── O arquivo do canal ───────────────────────────────────────────────────

  _encode(d) { return zlib.gzipSync(Buffer.from(JSON.stringify({ v: VERSION, [this.doc.field]: d.entries, removed: d.removed }), 'utf8')); }

  /** Ilegível vale como vazio (o daqui é gravado por cima). */
  _decode(buf) {
    let d;
    try { d = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); } catch { return clean(null); }
    // Gravado por uma versão mais nova do app, num formato que esta não conhece: não mexe
    if (Number(d?.v) > VERSION) throw userError(this.doc.newer, 'PROGRESS_NEWER');
    return clean({ entries: d?.[this.doc.field], removed: d?.removed });
  }
}

module.exports = { AccountSync, ReadingChannel, mergeSides, at, CHANNEL_TITLE: TITLE };
