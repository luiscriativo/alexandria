// Cópia de trabalho do catálogo no Admin + publicação no canal.
//
// Toda alteração é gravada primeiro no computador (nada se perde se a internet cair) e
// publicada no canal alguns segundos depois. Cada publicação aumenta a "revisão"; se o
// catálogo do canal tiver uma revisão maior do que a que serviu de base (outro computador
// publicou), o app pergunta qual manter em vez de sobrescrever.
'use strict';

const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { parseCatalog, serializeCatalog, emptyCatalog, nowIso, newId, validateWork } = require('./shared/catalog');
const { catalogStats } = require('./shared/catalog-view');
const { friendlyError, userError } = require('./shared/errors');
const { plural } = require('./shared/format');

const PUBLISH_DELAY_MS = 2500;
const NOT_META = new Set(['cover', 'claudeReview', 'pages']); // campos que não são "dados da obra"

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
  constructor({ dir, telegram, getChannelId, publishDelayMs = PUBLISH_DELAY_MS }) {
    super();
    this.file = path.join(dir, 'catalog-work.json');
    this.telegram = telegram;
    this.getChannelId = getChannelId;
    this.publishDelayMs = publishDelayMs;
    this.work = readJson(this.file, null); // { channelId, baseRevision, messageId, dirty, catalog }
    this.status = { state: 'idle', error: null, publishedAt: this.work?.publishedAt || null };
    this.timer = null;
    this.publishing = null;
    this.again = false;
    this.conflict = null;
  }

  get catalog() { return this.work?.catalog || null; }

  _setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.publicStatus());
  }

  publicStatus() {
    return {
      ...this.status,
      dirty: !!this.work?.dirty,
      revision: this.work?.catalog?.revision ?? 0,
      hasCatalog: !!this.work,
      conflict: this.conflict ? { remoteRevision: this.conflict.catalog.revision, localRevision: this.work?.baseRevision ?? 0 } : null,
    };
  }

  _save() { if (this.work) writeJsonAtomic(this.file, this.work); }

  _changed() {
    this._save();
    this.emit('catalog', this.catalog);
    this.emit('status', this.publicStatus());
  }

  /** Ao abrir o canal: compara a cópia local com a do canal. */
  async load() {
    const channelId = this.getChannelId();
    this._setStatus({ state: 'loading', error: null });
    let remote;
    try {
      remote = await this.telegram.readCatalog();
    } catch (err) {
      this._setStatus({ state: 'offline', error: friendlyError(err) });
      if (this.work?.channelId === channelId) this.emit('catalog', this.catalog);
      return this.publicStatus();
    }
    const parsed = remote ? parseCatalog(remote.data) : null;
    if (parsed?.warnings.length) this.emit('warnings', parsed.warnings);
    const local = this.work?.channelId === channelId ? this.work : null;

    if (!local || !local.dirty) {
      this.work = parsed
        ? { channelId, baseRevision: parsed.catalog.revision, messageId: remote.messageId, dirty: false, catalog: parsed.catalog, publishedAt: this.work?.publishedAt || null }
        : { channelId, baseRevision: 0, messageId: null, dirty: false, catalog: emptyCatalog() };
      this.conflict = null;
      this._changed();
      this._setStatus({ state: parsed ? 'synced' : 'empty', error: null });
    } else if (!parsed || parsed.catalog.revision <= local.baseRevision) {
      // Alterações locais ainda não publicadas e o canal não mudou: publica
      if (remote) local.messageId = remote.messageId;
      this._changed();
      this.schedulePublish(0);
    } else {
      this.conflict = { catalog: parsed.catalog, messageId: remote.messageId };
      this._setStatus({ state: 'conflict' });
      this.emit('conflict', this.publicStatus().conflict);
    }
    return this.publicStatus();
  }

  /** Resolve o conflito: 'remote' descarta as mudanças locais; 'local' publica por cima. */
  resolveConflict(choice) {
    if (!this.conflict) return this.publicStatus();
    const c = this.conflict;
    this.conflict = null;
    if (choice === 'remote') {
      this.work = { ...this.work, baseRevision: c.catalog.revision, messageId: c.messageId, dirty: false, catalog: c.catalog };
      this._changed();
      this._setStatus({ state: 'synced' });
    } else {
      this.work.baseRevision = c.catalog.revision;
      this.work.catalog.revision = c.catalog.revision;
      this.work.messageId = c.messageId;
      this._changed();
      this.schedulePublish(0);
    }
    return this.publicStatus();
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
    this._setStatus({ state: 'pending', error: null });
    this.timer = setTimeout(() => this.publish().catch(() => {}), delay);
    this.timer.unref?.();
  }

  /** "Publicar agora": publica mesmo sem alterações (ex.: depois de um erro). */
  publishNow() {
    if (!this.work) throw userError('O catálogo ainda não foi carregado.', 'NO_CATALOG');
    this.work.dirty = true;
    return this.publish();
  }

  async publish() {
    clearTimeout(this.timer);
    if (this.publishing) { this.again = true; return this.publishing; }
    if (!this.work?.dirty || this.conflict) return this.publicStatus();
    this.publishing = this._publish().finally(() => {
      this.publishing = null;
      if (this.again) { this.again = false; this.schedulePublish(500); }
    });
    return this.publishing;
  }

  async _publish() {
    const w = this.work;
    this._setStatus({ state: 'publishing', error: null });
    try {
      // Antes de sobrescrever, confere se ninguém publicou nesse meio-tempo
      const remote = await this.telegram.readCatalog();
      if (remote) {
        const { catalog: rc } = parseCatalog(remote.data);
        if (rc.revision > w.baseRevision) {
          this.conflict = { catalog: rc, messageId: remote.messageId };
          this._setStatus({ state: 'conflict' });
          this.emit('conflict', this.publicStatus().conflict);
          return this.publicStatus();
        }
        w.messageId = remote.messageId;
      }
      const snapshotJson = JSON.stringify(w.catalog);
      const next = { ...w.catalog, revision: w.baseRevision + 1, updatedAt: nowIso() };
      const data = serializeCatalog(next);
      const s = catalogStats(next);
      const when = new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
      const caption = `📚 Catálogo do Alexandria — não apague esta mensagem.\nAtualizado em ${when} · ${plural(s.works, 'obra', 'obras')} (${plural(s.comics + s.manga + s.magazines, 'HQ/revista', 'HQs/revistas')}, ${plural(s.books, 'livro', 'livros')}).`;
      const messageId = await this.telegram.writeCatalog(data, caption, w.messageId);
      w.messageId = messageId;
      w.baseRevision = next.revision;
      w.catalog.revision = next.revision;
      w.catalog.updatedAt = next.updatedAt;
      // Se algo mudou enquanto publicava, continua "sujo" para publicar de novo
      w.dirty = JSON.stringify({ ...w.catalog, revision: 0, updatedAt: '' }) !== JSON.stringify({ ...JSON.parse(snapshotJson), revision: 0, updatedAt: '' });
      w.publishedAt = Date.now();
      this._save();
      this._setStatus({ state: w.dirty ? 'pending' : 'synced', error: null, publishedAt: w.publishedAt });
      this.emit('published', { revision: next.revision });
      if (w.dirty) this.again = true;
      return this.publicStatus();
    } catch (err) {
      this._setStatus({ state: 'error', error: friendlyError(err) });
      this.emit('publish-error', friendlyError(err));
      // Tenta de novo sozinho em 30 s (ex.: internet voltou)
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.publish().catch(() => {}), 30000);
      this.timer.unref?.();
      return this.publicStatus();
    }
  }

  reset() {
    clearTimeout(this.timer);
    this.work = null;
    this.conflict = null;
    this._setStatus({ state: 'idle', error: null });
    this.emit('catalog', null);
  }
}

module.exports = { CatalogStore };
