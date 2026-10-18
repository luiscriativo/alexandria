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
const { parseCatalog, serializeCatalog, emptyCatalog, nowIso, newId, validateCourse } = require('./shared/catalog');
const { catalogStats, findLesson } = require('./shared/catalog-view');
const { friendlyError, userError } = require('./shared/errors');
const { plural } = require('./shared/format');

const PUBLISH_DELAY_MS = 2500;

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

  getCourse(id) { return this.catalog?.courses.find((c) => c.id === id) || null; }

  /** Cria ou substitui um curso inteiro (valida antes de gravar). */
  saveCourse(input) {
    return this.mutate((cat) => {
      const now = nowIso();
      const existing = input.id ? cat.courses.find((c) => c.id === input.id) : null;
      const merged = existing
        ? { ...existing, ...input, addedAt: existing.addedAt, updatedAt: now }
        : { modules: [], ...input, id: input.id || newId(), addedAt: now, updatedAt: now };
      const v = validateCourse(merged);
      if (!v.ok) throw userError(`Não foi possível salvar: ${v.error}`, 'INVALID');
      if (existing) cat.courses[cat.courses.indexOf(existing)] = v.course; else cat.courses.push(v.course);
      return v.course;
    });
  }

  /** Muda campos do curso (título, autor, capa…) sem mexer nas aulas. */
  updateCourse(id, patch) {
    const c = this.getCourse(id);
    if (!c) throw userError('Este curso não existe mais.', 'NOT_FOUND');
    const allowed = ['title', 'author', 'category', 'year', 'description', 'tags', 'cover'];
    const clean = {};
    for (const k of allowed) if (k in (patch || {})) clean[k] = patch[k];
    return this.saveCourse({ ...c, ...clean });
  }

  /** Edita uma cópia do curso (estrutura, textos) e grava se continuar válido. */
  editCourse(id, fn) {
    const c = this.getCourse(id);
    if (!c) throw userError('Este curso não existe mais.', 'NOT_FOUND');
    const copy = JSON.parse(JSON.stringify(c));
    const result = fn(copy);
    this.saveCourse(copy);
    return result;
  }

  removeCourse(id) {
    return this.mutate((cat) => {
      const i = cat.courses.findIndex((x) => x.id === id);
      if (i < 0) throw userError('Este curso não existe mais.', 'NOT_FOUND');
      return cat.courses.splice(i, 1)[0];
    });
  }

  /** Item de uma aula (ou null se o curso/aula/item saiu do catálogo). */
  findItem(target) {
    const c = this.getCourse(target.courseId);
    const found = c && findLesson(c, target.lessonId);
    const item = found?.lesson.items.find((i) => i.id === target.itemId);
    return item ? { course: c, lesson: found.lesson, item } : null;
  }

  /**
   * Liga um arquivo (já enviado ao canal) a um item de aula. extra: { durationSec, width,
   * height, pages, subtitles }. Devolve false se o destino sumiu nesse meio-tempo.
   */
  attachFile(target, file, extra = {}) {
    if (!this.findItem(target)) return false;
    this.mutate((cat) => {
      const c = cat.courses.find((x) => x.id === target.courseId);
      const it = findLesson(c, target.lessonId).lesson.items.find((i) => i.id === target.itemId);
      it.file = file;
      for (const k of ['durationSec', 'width', 'height', 'pages']) if (extra[k]) it[k] = Math.round(extra[k]);
      if (Array.isArray(extra.subtitles)) it.subtitles = extra.subtitles;
      c.updatedAt = nowIso();
    });
    return true;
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
      const caption = `📚 Catálogo do Pergamus — não apague esta mensagem.\nAtualizado em ${when} · ${plural(s.courses, 'curso', 'cursos')}, ${plural(s.lessons, 'aula', 'aulas')}.`;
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
