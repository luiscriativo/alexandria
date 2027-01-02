// Cópia de trabalho do catálogo no Admin + publicação no canal.
//
// Toda alteração é gravada primeiro no computador (nada se perde se a internet cair) e
// publicada no canal alguns segundos depois.
//
// Mais de um app pode publicar no mesmo canal (o Admin em outro computador, o servidor). Por
// isso, antes de gravar, o app lê o catálogo do canal e JUNTA o que mudou lá com o que mudou
// aqui, obra por obra (shared/catalog-merge.js), em vez de sobrescrever. Só pergunta quando o
// mesmo campo da mesma obra mudou dos dois lados, ou quando o canal perdeu muitas obras de
// uma vez.
//
// O Telegram não tem "gravar só se ninguém mexeu": dois apps podem ler a mesma revisão e
// gravar quase juntos, e uma das gravações some. Cada publicação leva um código único
// (publishId); alguns segundos depois o app relê o canal. Se o código que está lá não é o
// dele, junta de novo e publica outra vez. A "base" (último estado do canal que este app
// viu) só avança quando a leitura do canal confirma.
'use strict';

const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { parseCatalog, serializeCatalog, emptyCatalog, nowIso, newId, validateWork } = require('./catalog');
const { mergeCatalogs, contentKey } = require('./catalog-merge');
const { catalogStats } = require('./catalog-view');
const { distinctPatch } = require('./duplicates');
const { friendlyError, userError, floodWaitSeconds, rawMessage } = require('./errors');
const { plural } = require('./format');
const { FORMATS } = require('./formats');

const PUBLISH_DELAY_MS = 2500;
const CONFIRM_DELAY_MS = 4000;
const RETRY_MS = 30000;
const NOT_META = new Set(['cover', 'coverOriginal', 'claudeReview', 'pages']); // campos que não são "dados da obra"

/** Identifica uma publicação: a mesma revisão pode ter sido gravada por dois apps. */
const stampOf = (c) => `${c?.revision || 0}:${c?.publishId || ''}:${c?.updatedAt || ''}`;
/** Cópia independente do estado do canal (as obras da cópia de trabalho mudam no lugar). */
const baseOf = (c) => structuredClone({ revision: c.revision || 0, publishId: c.publishId || '', updatedAt: c.updatedAt || '', ancestors: c.ancestors || [], works: c.works || [], series: c.series || [] });
/** Quantas publicações anteriores cada catálogo lembra (ver `ancestors` em schema.js). */
const ANCESTORS_MAX = 50;

/** Troca o arquivo principal da obra pelo do outro formato `format` (o principal vira outro formato). */
function swapPrimary(w, format) {
  const alt = (w.alternates || []).find((a) => a.format === format);
  if (!alt || !w.file) return;
  const old = { ...w.file, format: w.format, pages: w.pages || 0, sourceName: w.sourceName || '', fingerprint: w.fingerprint || '' };
  w.file = { messageId: alt.messageId, size: alt.size, mimeType: alt.mimeType, name: alt.name };
  w.format = alt.format;
  if (alt.pages) w.pages = alt.pages;
  w.sourceName = alt.sourceName || w.sourceName;
  w.fingerprint = alt.fingerprint || '';
  w.alternates = [...w.alternates.filter((a) => a !== alt), old];
}

class CatalogStore extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                  pasta do perfil
   * @param {object} o.telegram
   * @param {() => string} o.getChannelId
   * @param {string} [o.writer]             quem publica ("Alexandria Admin · NOME-DO-PC")
   * @param {number} [o.publishDelayMs]     espera depois de uma alteração
   * @param {number} [o.confirmDelayMs]     espera antes de reler o canal para confirmar
   * @param {number} [o.saveDelayMs]        junta as gravações em disco de alterações seguidas (0: grava a cada uma).
   *                                        Com milhares de obras o arquivo tem vários MB; gravá-lo a cada obra enviada pesa.
   * @param {() => number} [o.minPublishGapMs] tempo mínimo entre duas publicações no canal (0: sem mínimo). Durante
   *                                        um envio grande, publicar o catálogo inteiro a cada obra disputa a conexão com os arquivos.
   */
  constructor({ dir, telegram, getChannelId, writer = '', publishDelayMs = PUBLISH_DELAY_MS, confirmDelayMs = CONFIRM_DELAY_MS, saveDelayMs = 0, minPublishGapMs = () => 0 }) {
    super();
    this.file = path.join(dir, 'catalog-work.json');
    this.baseFile = path.join(dir, 'catalog-base.json');
    this.sentFile = path.join(dir, 'catalog-sent.json'); // o que foi gravado por último, até confirmar
    this.backupFile = path.join(dir, 'catalog-antes-da-juncao.json');
    this.telegram = telegram;
    this.getChannelId = getChannelId;
    this.writer = String(writer || '').slice(0, 120);
    this.publishDelayMs = publishDelayMs;
    this.confirmDelayMs = confirmDelayMs;
    this.saveDelayMs = saveDelayMs;
    this.minPublishGapMs = minPublishGapMs;
    this.saveTimer = null;
    // { channelId, baseRevision, baseStamp, messageId, dirty, sent, catalog, publishedAt }
    //   dirty: há alterações que ainda não foram gravadas no canal
    //   sent:  { publishId, revision } da última gravação, até a releitura confirmar
    this.work = readJson(this.file, null);
    this.base = null; // último estado do canal confirmado: { revision, publishId, updatedAt, works, series }
    this.baseKey = null;
    this._loadBase();
    this.status = { state: 'idle', error: null, publishedAt: this.work?.publishedAt || null };
    this.timer = null;
    this.verifyTimer = null;
    this.publishing = null;
    this.again = false;
    this.force = false;
    this.conflict = null; // { remote: { catalog, messageId }, works: [{ id, title, fields }], massRemoval }
  }

  get catalog() { return this.work?.catalog || null; }

  _setStatus(patch) {
    // pausedUntil só vale enquanto a pausa do Telegram durar: qualquer outra situação a limpa
    this.status = { ...this.status, pausedUntil: null, ...patch };
    this.emit('status', this.publicStatus());
  }

  publicStatus() {
    const c = this.conflict;
    return {
      ...this.status,
      dirty: !!this.work?.dirty,
      revision: this.work?.catalog?.revision ?? 0,
      hasCatalog: !!this.work,
      conflict: c ? {
        remoteRevision: c.remote.catalog.revision, localRevision: this.base?.revision ?? this.work?.baseRevision ?? 0,
        writer: c.remote.catalog.writer || '', count: c.works.length, titles: c.works.slice(0, 5).map((x) => x.title), massRemoval: c.massRemoval || 0,
      } : null,
    };
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.work) writeJsonAtomic(this.file, this.work);
  }

  /** Grava agora o que estava esperando (ao fechar o app). */
  flush() { if (this.saveTimer) this._save(); }

  _changed() {
    if (this.saveDelayMs > 0) {
      if (!this.saveTimer) { this.saveTimer = setTimeout(() => this._save(), this.saveDelayMs); this.saveTimer.unref?.(); }
    } else this._save();
    this.emit('catalog', this.catalog);
    this.emit('status', this.publicStatus());
  }

  // ── Base (o último estado do canal que este app viu) ─────────────────────

  _loadBase() {
    const w = this.work;
    if (!w) return;
    const b = readJson(this.baseFile, null);
    if (b && Array.isArray(b.works) && w.baseStamp && stampOf(b) === w.baseStamp) this.base = b;
    // Cópia de uma versão anterior do app (sem base guardada): sem nada pendente, a cópia
    // local é o que estava no canal. Com alterações pendentes não dá para saber: a junção
    // trata toda obra diferente como conflito e pergunta.
    else if (!w.dirty && !w.sent && w.catalog) this.base = baseOf(w.catalog);
    this.baseKey = this.base ? contentKey(this.base) : null;
  }

  /** A base é gravada antes da cópia de trabalho: se o app fechar no meio, o carimbo não bate e a base é refeita. */
  _setBase(catalog) {
    this.base = baseOf(catalog);
    this.baseKey = contentKey(this.base);
    this.work.baseStamp = stampOf(this.base);
    this.work.baseRevision = this.base.revision;
    writeJsonAtomic(this.baseFile, JSON.stringify(this.base));
  }

  async _readRemote({ warn = false } = {}) {
    const r = await this.telegram.readCatalog();
    if (!r) return null;
    const parsed = parseCatalog(r.data);
    if (warn && parsed.warnings.length) this.emit('warnings', parsed.warnings);
    return { catalog: parsed.catalog, messageId: r.messageId };
  }

  /**
   * Traz para a cópia local o que está no canal. Devolve 'same' (nada mudou aqui), 'changed'
   * (a cópia local recebeu mudanças do canal) ou 'conflict' (o app precisa perguntar; nada
   * foi alterado). prefer = 'local' | 'remote' resolve os conflitos sem perguntar.
   */
  _absorb(remote, { prefer = null } = {}) {
    const w = this.work;
    if (!remote) {
      // O canal está sem catálogo (ainda não existe, ou a mensagem foi apagada): vale a cópia
      // local, que será publicada de novo. A revisão continua de onde estava.
      w.messageId = null;
      w.sent = null;
      this._setBase({ revision: this.base?.revision || w.catalog.revision || 0, works: [], series: [] });
      w.dirty = contentKey(w.catalog) !== this.baseKey;
      return 'same';
    }
    const rc = remote.catalog;
    w.messageId = remote.messageId;
    if (w.sent && rc.publishId && rc.publishId === w.sent.publishId) {
      // A publicação deste app é a que está no canal: confirmada, passa a ser a base
      w.sent = null;
      this._setBase(rc);
      w.dirty = contentKey(w.catalog) !== this.baseKey;
      return 'same';
    }
    if (this.base && stampOf(rc) === stampOf(this.base)) {
      // O canal está como este app o deixou. Se havia uma gravação a confirmar, ela não chegou lá
      if (w.sent) { w.sent = null; w.dirty = contentKey(w.catalog) !== this.baseKey; }
      return 'same';
    }
    // Outro app publicou. Se a publicação dele descende da última daqui (ainda não conferida),
    // ele já tinha visto o que este app gravou: a junção parte dela, e uma edição feita lá por
    // cima da daqui não é conflito. Se não descende, a gravação daqui foi atropelada e a base
    // continua a anterior (as duas mudanças são juntadas).
    if (w.sent && (rc.ancestors || []).includes(w.sent.publishId)) {
      const s = readJson(this.sentFile, null);
      if (s && Array.isArray(s.works) && s.publishId === w.sent.publishId) { this.base = s; this.baseKey = contentKey(s); }
    }
    const m = mergeCatalogs(this.base, w.catalog, rc, { prefer });
    if (!prefer && (m.conflicts.length || m.massRemoval)) {
      this.conflict = { remote, works: m.conflicts, massRemoval: m.massRemoval };
      return 'conflict';
    }
    const before = contentKey(w.catalog);
    const after = contentKey(m.catalog);
    // Antes de trocar a cópia local pela junção, guarda a anterior (uma cópia só, sempre a última)
    if (after !== before) { try { writeJsonAtomic(this.backupFile, JSON.stringify(w.catalog)); } catch { /* sem cópia: segue */ } }
    w.sent = null;
    this._setBase(rc);
    w.catalog = m.catalog;
    w.dirty = after !== this.baseKey;
    if (after === before) return 'same';
    this.emit('merged', { ...m.stats, mixed: w.dirty });
    return 'changed';
  }

  /** Depois de _absorb: avisa a interface e publica o que ficou pendente. */
  _settle(outcome) {
    if (outcome === 'conflict') {
      this._save();
      this._setStatus({ state: 'conflict', error: null });
      this.emit('conflict', this.publicStatus().conflict);
      return this.publicStatus();
    }
    this.conflict = null;
    this._changed();
    if (this.work.dirty) this.schedulePublish(0);
    else this._setStatus({ state: this.work.messageId ? 'synced' : 'empty', error: null });
    return this.publicStatus();
  }

  /** Ao abrir o canal: junta a cópia local com a do canal. */
  async load() {
    const channelId = this.getChannelId();
    this._setStatus({ state: 'loading', error: null });
    let remote;
    try {
      remote = await this._readRemote({ warn: true });
    } catch (err) {
      this._setStatus({ state: 'offline', error: friendlyError(err) });
      if (this.work?.channelId === channelId) this.emit('catalog', this.catalog);
      return this.publicStatus();
    }
    if (this.work?.channelId !== channelId) {
      // Primeira vez neste canal: começa do que está nele
      clearTimeout(this.timer);
      clearTimeout(this.verifyTimer);
      this.work = { channelId, messageId: remote?.messageId || null, dirty: false, sent: null, catalog: remote ? remote.catalog : emptyCatalog() };
      this._setBase(this.work.catalog);
      this.conflict = null;
      this._changed();
      this._setStatus({ state: remote ? 'synced' : 'empty', error: null });
      return this.publicStatus();
    }
    this.conflict = null;
    return this._settle(this._absorb(remote));
  }

  /**
   * Resolve o conflito: nas obras editadas dos dois lados (ou sumidas do canal), 'remote' fica
   * com a versão do canal e 'local' com a deste computador. O resto é juntado normalmente.
   */
  resolveConflict(choice) {
    if (!this.conflict) return this.publicStatus();
    const c = this.conflict;
    this.conflict = null;
    return this._settle(this._absorb(c.remote, { prefer: choice === 'remote' ? 'remote' : 'local' }));
  }

  // ── Alterações ───────────────────────────────────────────────────────────

  _requireWork() {
    if (!this.work) throw userError('O catálogo ainda não foi carregado. Confira a conexão com o canal.', 'NO_CATALOG');
    if (this.conflict) throw userError('Resolva primeiro o conflito do catálogo (aviso no topo).', 'CONFLICT');
    return this.work;
  }

  mutate(fn) {
    const w = this._requireWork();
    const result = fn(w.catalog);
    w.dirty = true;
    this._changed();
    this.schedulePublish();
    return result;
  }

  getWork(id) { return this.catalog?.works.find((w) => w.id === id) || null; }

  /** Cria ou substitui uma obra inteira (valida antes de gravar). */
  saveWork(input) {
    return this.mutate((cat) => {
      const now = nowIso();
      const existing = input.id ? cat.works.find((w) => w.id === input.id) : null;
      const merged = existing
        ? { ...existing, ...input, addedAt: existing.addedAt, updatedAt: now }
        : { ...input, id: input.id || newId(), addedAt: now, updatedAt: now };
      const v = validateWork(merged);
      if (!v.ok) throw userError(`Não foi possível salvar: ${v.error}`, 'INVALID');
      if (existing) cat.works[cat.works.indexOf(existing)] = v.work; else cat.works.push(v.work);
      return v.work;
    });
  }

  /** A obra seria aceita pelo catálogo? Devolve o motivo da recusa, ou null. */
  checkWork(input) {
    const now = nowIso();
    const v = validateWork({ ...input, id: input.id || newId(), addedAt: now, updatedAt: now });
    return v.ok ? null : v.error;
  }

  /** Várias obras de uma vez (uma publicação só). Devolve as obras salvas, na ordem. */
  saveWorks(inputs) {
    // Valida todas antes de gravar: uma inválida não deixa as outras pela metade
    const now = nowIso();
    const valid = inputs.map((input) => {
      const v = validateWork({ ...input, id: input.id || newId(), addedAt: now, updatedAt: now });
      if (!v.ok) throw userError(`"${input.title || 'obra'}" não pôde ser salva: ${v.error}`, 'INVALID');
      return v.work;
    });
    return this.mutate((cat) => { cat.works.push(...valid); return valid; });
  }

  /**
   * Muda campos de uma obra (metadados, capa) sem mexer no arquivo. source: de onde vieram os
   * dados ('manual', 'claude'…), anotado em `sources` para cada campo de metadado mudado.
   */
  updateWork(id, patch, { source } = {}) {
    const w = this.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    const clean = { ...patch };
    for (const k of ['id', 'file', 'alternates', 'addedAt', 'fingerprint', 'sourceName', 'sources']) delete clean[k];
    const marks = source ? Object.keys(clean).filter((k) => !NOT_META.has(k)).map((k) => [k, source]) : [];
    return this.saveWork({ ...w, ...clean, ...(marks.length ? { sources: { ...w.sources, ...Object.fromEntries(marks) } } : {}) });
  }

  removeWork(id) {
    return this.mutate((cat) => {
      const i = cat.works.findIndex((x) => x.id === id);
      if (i < 0) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
      return cat.works.splice(i, 1)[0];
    });
  }

  /**
   * "São obras diferentes": estas obras deixam de ser apontadas como repetidas umas das outras
   * (cada uma guarda os códigos das demais). Devolve as obras que mudaram.
   */
  markDistinct(ids) {
    const patch = distinctPatch(this.catalog?.works || [], ids);
    if (!patch.size) return [];
    return this.mutate((cat) => {
      const now = nowIso();
      const out = [];
      cat.works.forEach((w, i) => {
        const next = patch.get(w.id);
        if (next) { cat.works[i] = { ...w, distinctFrom: next, updatedAt: now }; out.push(cat.works[i]); }
      });
      return out;
    });
  }

  /** Descrição de uma série (opcional; a série em si vem do campo "series" das obras). */
  setSeriesInfo(name, info) {
    return this.mutate((cat) => {
      const key = String(name || '').trim().toLowerCase();
      cat.series = (cat.series || []).filter((s) => s.name.trim().toLowerCase() !== key);
      if (info && (info.description || info.publisher)) cat.series.push({ name: String(name).trim(), description: String(info.description || '').slice(0, 3000), publisher: String(info.publisher || '').slice(0, 160) });
    });
  }

  /**
   * Liga o arquivo (já enviado ao canal) à obra. extra: { pages, fingerprint, sourceName } e,
   * para outro formato da mesma obra, { slot: <formato> } (vira uma opção de download; um que
   * já existia com esse formato é trocado). Devolve false se a obra saiu do catálogo nesse
   * meio-tempo.
   */
  attachFile(workId, file, extra = {}) {
    if (!this.getWork(workId)) return false;
    this.mutate((cat) => {
      const w = cat.works.find((x) => x.id === workId);
      if (extra.slot && extra.slot !== 'main') {
        const alt = { ...file, format: extra.slot, pages: Math.round(extra.pages || 0), sourceName: extra.sourceName || '', fingerprint: extra.fingerprint || '' };
        w.alternates = [...(w.alternates || []).filter((a) => a.format !== extra.slot), alt].slice(-8);
        // Escolhido na importação para ser o principal: troca de lugar com o que estava
        if (extra.promote && w.file) swapPrimary(w, extra.slot);
      } else {
        w.file = file;
        // O arquivo principal novo é de outro formato (a obra foi convertida): a obra passa a ser desse formato
        if (extra.format && FORMATS.includes(extra.format)) w.format = extra.format;
        if (extra.pages) w.pages = Math.round(extra.pages);
        if (extra.fingerprint) w.fingerprint = extra.fingerprint;
        if (extra.sourceName) w.sourceName = extra.sourceName;
      }
      w.updatedAt = nowIso();
    });
    return true;
  }

  /**
   * Um dos outros formatos passa a ser o principal (o que o Alexandria abre para ler) e o
   * principal vira opção de download. Nada é enviado: os dois arquivos já estão no canal.
   */
  makePrimary(workId, format) {
    const w = this.getWork(workId);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    if (!w.file) throw userError('Espere o arquivo principal chegar ao canal antes de trocar.', 'PENDING');
    if (!(w.alternates || []).some((a) => a.format === format)) throw userError('Esta obra não tem esse formato.', 'NOT_FOUND');
    this.mutate((cat) => {
      const x = cat.works.find((y) => y.id === workId);
      swapPrimary(x, format);
      x.updatedAt = nowIso();
    });
    return this.getWork(workId);
  }

  /** Mensagem do arquivo de uma obra: o principal ('main') ou o de outro formato. */
  fileMessageId(workId, slot = 'main') {
    const w = this.getWork(workId);
    if (!w) return null;
    return slot === 'main' ? w.file?.messageId || null : (w.alternates || []).find((a) => a.format === slot)?.messageId || null;
  }

  /** Tira um dos outros formatos da obra. Devolve a mensagem dele (para apagar do canal). */
  removeAlternate(workId, format) {
    const old = this.fileMessageId(workId, format);
    if (!old) return null;
    this.mutate((cat) => {
      const w = cat.works.find((x) => x.id === workId);
      w.alternates = (w.alternates || []).filter((a) => a.format !== format);
      w.updatedAt = nowIso();
    });
    return old;
  }

  // ── Publicação ─────────────────────────────────────────────────────────

  schedulePublish(delay = this.publishDelayMs) {
    clearTimeout(this.timer);
    if (!this.work?.dirty) return;
    // Publicou há pouco e ainda há muito por vir: espera o intervalo mínimo
    const gap = Number(this.minPublishGapMs()) || 0;
    if (gap > 0 && this.work.publishedAt) delay = Math.max(delay, this.work.publishedAt + gap - Date.now());
    // Em pausa pedida pelo Telegram: uma alteração nova não adianta a publicação
    const paused = this.status.pausedUntil > Date.now() ? this.status.pausedUntil : 0;
    if (paused) delay = Math.max(delay, paused - Date.now());
    this._setStatus({ state: 'pending', error: null, pausedUntil: paused || null });
    this.timer = setTimeout(() => this.publish().catch(() => {}), delay);
    this.timer.unref?.();
  }

  /** Relê o canal daqui a pouco para confirmar que a última gravação ficou (ver o topo do arquivo). */
  _scheduleVerify(delay = this.confirmDelayMs) {
    clearTimeout(this.verifyTimer);
    if (!this.work?.sent) return;
    // Um pouco de acaso no tempo: dois apps que se atropelaram não repetem a dança no mesmo passo
    this.verifyTimer = setTimeout(() => this.publish({ check: true }).catch(() => {}), Math.round(delay * (1 + Math.random() * 0.5)));
    this.verifyTimer.unref?.();
  }

  /** "Publicar agora": publica mesmo sem alterações (ex.: depois de um erro). */
  publishNow() {
    if (!this.work) throw userError('O catálogo ainda não foi carregado.', 'NO_CATALOG');
    this.work.dirty = true;
    this.force = true;
    return this.publish();
  }

  /** check: só confere o canal (junta o que mudou lá) e publica se sobrar algo pendente. */
  async publish({ check = false } = {}) {
    clearTimeout(this.timer);
    if (this.publishing) { this.again = true; return this.publishing; }
    if (!this.work || this.conflict || !(this.work.dirty || check)) return this.publicStatus();
    this.publishing = this._publish().finally(() => {
      this.publishing = null;
      if (this.again) { this.again = false; if (this.work?.dirty) this.schedulePublish(500); else this._scheduleVerify(); }
    });
    return this.publishing;
  }

  async _publish() {
    const w = this.work;
    const force = this.force;
    this.force = false;
    clearTimeout(this.verifyTimer);
    if (w.dirty) this._setStatus({ state: 'publishing', error: null });
    try {
      // Antes de gravar: confirma a gravação anterior e junta o que outro app publicou
      const remote = await this._readRemote();
      if (this.work !== w) return this.publicStatus(); // o canal foi trocado no meio
      const outcome = this._absorb(remote);
      if (outcome === 'conflict') return this._settle(outcome);
      if (outcome === 'changed') this.emit('catalog', this.catalog);
      if (!w.dirty && !force) {
        this._save();
        this._setStatus({ state: w.messageId ? 'synced' : 'empty', error: null });
        return this.publicStatus();
      }
      this._setStatus({ state: 'publishing', error: null });
      const snapshot = contentKey(w.catalog);
      const ancestors = [...(this.base.ancestors || []), this.base.publishId].filter(Boolean).slice(-ANCESTORS_MAX);
      const next = { ...w.catalog, revision: this.base.revision + 1, updatedAt: nowIso(), publishId: newId(), writer: this.writer, ancestors };
      const data = serializeCatalog(next);
      // Guarda o que vai ser gravado: se outro app publicar por cima antes da conferência, é a base da junção
      writeJsonAtomic(this.sentFile, JSON.stringify({ revision: next.revision, publishId: next.publishId, updatedAt: next.updatedAt, ancestors, works: next.works, series: next.series || [] }));
      const s = catalogStats(next);
      const when = new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
      const caption = `📚 Catálogo do Alexandria — não apague esta mensagem.\nAtualizado em ${when} · ${plural(s.works, 'obra', 'obras')} (${plural(s.comics + s.manga + s.magazines, 'HQ/revista', 'HQs/revistas')}, ${plural(s.books, 'livro', 'livros')}).`;
      const messageId = await this.telegram.writeCatalog(data, caption, w.messageId);
      if (this.work !== w) return this.publicStatus();
      w.messageId = messageId;
      // A base só avança quando a releitura confirmar (_absorb); até lá fica anotado o que foi gravado
      w.sent = { publishId: next.publishId, revision: next.revision };
      Object.assign(w.catalog, { revision: next.revision, updatedAt: next.updatedAt, publishId: next.publishId, writer: next.writer, ancestors });
      // Se algo mudou enquanto publicava, continua "sujo" para publicar de novo
      w.dirty = contentKey(w.catalog) !== snapshot;
      w.publishedAt = Date.now();
      this._save();
      this._setStatus({ state: w.dirty ? 'pending' : 'synced', error: null, publishedAt: w.publishedAt });
      this.emit('published', { revision: next.revision });
      if (w.dirty) this.again = true; else this._scheduleVerify();
      return this.publicStatus();
    } catch (err) {
      if (this.work !== w) return this.publicStatus();
      // O Telegram pediu uma pausa: insistir antes da hora só a aumenta. Espera o tempo pedido
      // (sem saber quanto, 5 minutos) em vez dos 30 s de uma falha comum
      const flood = floodWaitSeconds(err) || (/FLOOD/i.test(rawMessage(err)) ? 300 : 0);
      const retry = flood ? (flood + 5) * 1000 : RETRY_MS;
      if (!w.dirty && !force) {
        // Era só a conferência: tenta de novo mais tarde, sem alarmar
        this._scheduleVerify(retry);
        return this.publicStatus();
      }
      this._setStatus(flood ? { state: 'pending', error: null, pausedUntil: Date.now() + retry } : { state: 'error', error: friendlyError(err) });
      if (!flood) this.emit('publish-error', friendlyError(err));
      // Tenta de novo sozinho: em 30 s numa falha comum (ex.: internet voltou), ou quando a pausa acabar
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.publish().catch(() => {}), retry);
      this.timer.unref?.();
      return this.publicStatus();
    }
  }

  reset() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    clearTimeout(this.timer);
    clearTimeout(this.verifyTimer);
    this.work = null;
    this.base = null;
    this.baseKey = null;
    this.conflict = null;
    this.again = false;
    this.force = false;
    this._setStatus({ state: 'idle', error: null });
    this.emit('catalog', null);
  }
}

module.exports = { CatalogStore };
