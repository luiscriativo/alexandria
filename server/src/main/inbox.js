// Importação pela pasta "entrada" da biblioteca.
//
// No desktop você arrasta os arquivos para a janela. Aqui os arquivos chegam pela rede (ou
// pelo navegador) à pasta entrada/; o servidor acha as obras, monta a ficha e a capa de cada
// uma (o mesmo importador do Admin) e deixa a lista pronta para você conferir. "Guardar no
// acervo" MOVE cada arquivo para a pasta da obra — dentro do mesmo HD, instantâneo.
//
//  - Arquivo que ainda está sendo copiado (mudou há poucos segundos) espera a próxima busca.
//  - A lista vive no servidor e fica gravada: fechar a aba ou reiniciar o app não a perde.
//  - "Tirar da lista" não apaga nada: o arquivo fica na entrada e é ignorado até mudar.
//  - O mesmo arquivo que já está no acervo não entra de novo.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const importer = require('./shared/importer');
const covers = require('./shared/covers');
const duplicates = require('./shared/duplicates');
const wm = require('./shared/work-meta');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, userError, isCancel } = require('./shared/errors');
const { relTo } = require('./library-paths');

class Inbox extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library-volume').LibraryVolume} o.library
   * @param {import('./library-store').LibraryStore} o.store
   * @param {object} o.imaging
   * @param {string} o.configDir
   * @param {number} [o.settleMs]   tempo sem mudar para um arquivo ser considerado completo
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ library, store, imaging, configDir, settleMs = 15000, log = () => {} }) {
    super();
    this.library = library;
    this.store = store;
    this.imaging = imaging;
    this.configDir = configDir;
    this.settleMs = settleMs;
    this.log = log;
    this.drafts = [];
    this.skipped = [];
    this.ignored = new Set();
    this.edited = new Map(); // id do rascunho → Set dos campos mexidos à mão
    this.waiting = 0;        // arquivos que ainda estão chegando
    this.progress = null;    // { stage: 'scanning' | 'analyzing' | 'saving', done, total, current }
    this.busy = null;        // uma operação por vez (procurar e guardar mexem nos mesmos arquivos)
    this.ac = null;
    this.libraryId = null;
    this.saveTimer = null;
    this.scannedAt = null;
  }

  get dir() { return path.join(this.library.dir, 'entrada'); }
  get coverDir() { return path.join(this.library.dir, '.rascunhos', 'capas'); }
  _file() { return path.join(this.configDir, `importacao-${this.libraryId.slice(0, 8)}.json`); }

  // ── Estado ───────────────────────────────────────────────────────────────

  _public(d, dups) {
    const m = dups?.get(d.id);
    return {
      ...d, edited: [...(this.edited.get(d.id) || [])],
      rel: relTo(this.dir, d.path),
      duplicateOf: m ? { type: m.type, action: m.action, title: m.title, workId: m.workId || null, draftId: m.draftId || null } : null,
    };
  }

  publicState() {
    const dups = duplicates.findDuplicates(this.drafts, this.store.works);
    return {
      available: this.library.current().state === 'ok',
      folder: this.dir,
      drafts: this.drafts.map((d) => this._public(d, dups)),
      skipped: this.skipped.slice(0, 200),
      waiting: this.waiting,
      ignored: this.ignored.size,
      progress: this.progress,
      scannedAt: this.scannedAt,
    };
  }

  _emitState() { this.emit('state', this.publicState()); }
  _setProgress(p) { this.progress = p; this.emit('progress', p); }

  _scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._save(), 500);
    this.saveTimer.unref?.();
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.libraryId) return;
    const edited = Object.fromEntries([...this.edited].map(([id, set]) => [id, [...set]]));
    try { writeJsonAtomic(this._file(), JSON.stringify({ libraryId: this.libraryId, drafts: this.drafts, ignored: [...this.ignored], edited, scannedAt: this.scannedAt })); } catch (err) { this.log(`não foi possível gravar a lista de importação: ${friendlyError(err)}`); }
  }

  flush() { if (this.saveTimer) this._save(); }

  /** Chave de um arquivo da entrada: muda se ele for trocado por outro com o mesmo nome. */
  _key(p, size, mtimeMs) { return `${relTo(this.dir, p)}|${size}|${Math.round(mtimeMs)}`; }

  /** Abre a lista gravada da biblioteca ligada (só o que continua igual na entrada). */
  load() {
    const st = this.library.current();
    if (st.state !== 'ok' && st.state !== 'readonly') return false;
    if (this.libraryId === st.id) return true;
    this.flush();
    this.libraryId = st.id;
    this.drafts = [];
    this.skipped = [];
    this.edited = new Map();
    this.ignored = new Set();
    const raw = readJson(this._file(), null);
    if (raw && raw.libraryId === st.id) {
      this.ignored = new Set(Array.isArray(raw.ignored) ? raw.ignored : []);
      this.scannedAt = raw.scannedAt || null;
      for (const d of Array.isArray(raw.drafts) ? raw.drafts : []) {
        if (!d || !d.key || !d.path) continue;
        const cur = this._stat(d.path, !!d.folder);
        if (!cur || this._key(d.path, cur.size, cur.mtimeMs) !== d.key) continue;
        if (d.cover?.file && !fs.existsSync(d.cover.file)) d.cover = null;
        this.drafts.push(d);
        if (raw.edited?.[d.id]) this.edited.set(d.id, new Set(raw.edited[d.id]));
      }
    }
    this._emitState();
    return true;
  }

  unload() {
    this.ac?.abort();
    this.flush();
    this.libraryId = null;
    this.drafts = [];
    this.skipped = [];
    this.waiting = 0;
    this._emitState();
  }

  /** Tamanho e data de um arquivo (ou de uma pasta de imagens: a soma e a imagem mais recente). */
  _stat(p, folder) {
    try {
      if (!folder) { const s = fs.statSync(p); return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null; }
      let size = 0;
      let mtimeMs = fs.statSync(p).mtimeMs;
      for (const f of importer.imagesIn(p)) { const s = fs.statSync(f); size += s.size; mtimeMs = Math.max(mtimeMs, s.mtimeMs); }
      return { size, mtimeMs };
    } catch { return null; }
  }

  _exclusive(fn) {
    const run = (this.busy || Promise.resolve()).then(fn);
    // A fila segue mesmo se esta operação falhar (quem chamou é que recebe o erro)
    const tail = run.then(() => {}, () => {}).finally(() => { if (this.busy === tail) this.busy = null; });
    this.busy = tail;
    return run;
  }

  // ── Procurar na entrada ──────────────────────────────────────────────────

  /**
   * Procura obras na pasta entrada e analisa as novas (formato, páginas, capa, dados). As
   * que saíram da pasta saem da lista. includeIgnored: volta a considerar as tiradas da lista.
   */
  scan({ includeIgnored = false } = {}) {
    return this._exclusive(async () => {
      this.library.assertWritable();
      if (!this.load()) throw userError('A biblioteca não está ligada.', 'LIBRARY_UNAVAILABLE');
      if (!this.store.loaded) this.store.load();
      fs.mkdirSync(this.dir, { recursive: true });
      if (includeIgnored) this.ignored.clear();
      const ac = new AbortController();
      this.ac = ac;
      try {
        this._setProgress({ stage: 'scanning', done: 0, total: 0, current: '' });
        const { entries, skipped } = importer.scanPaths([this.dir], { signal: ac.signal });
        this.skipped = skipped.map((x) => ({ name: path.basename(x.path), rel: relTo(this.dir, x.path), reason: x.reason }));
        const now = Date.now();
        const current = new Map();
        this.waiting = 0;
        for (const e of entries) {
          const st = this._stat(e.path, !!e.folder);
          if (!st) continue;
          // Ainda sendo copiado para a pasta: fica para a próxima busca
          if (now - st.mtimeMs < this.settleMs) { this.waiting++; continue; }
          current.set(this._key(e.path, st.size, st.mtimeMs), e);
        }
        // O que saiu da pasta (ou foi trocado) sai da lista
        const before = this.drafts.length;
        this.drafts = this.drafts.filter((d) => current.has(d.key));
        for (const id of [...this.edited.keys()]) if (!this.drafts.some((d) => d.id === id)) this.edited.delete(id);
        for (const k of [...this.ignored]) if (!current.has(k)) this.ignored.delete(k);
        const have = new Set(this.drafts.map((d) => d.key));
        const fresh = [...current].filter(([k]) => !have.has(k) && !this.ignored.has(k));
        if (before !== this.drafts.length || fresh.length) this._emitState();
        let done = 0;
        for (const [key, e] of fresh) {
          if (ac.signal.aborted) break;
          this._setProgress({ stage: 'analyzing', done, total: fresh.length, current: e.name });
          const d = await importer.analyzeEntry(e, { imaging: this.imaging, saveCover: (input) => covers.prepareImage(input, this.coverDir, this.imaging, { source: 'arquivo' }), signal: ac.signal });
          if (ac.signal.aborted) break;
          d.key = key;
          wm.fitToCatalog(d, this.store.works);
          this.drafts.push(d);
          done++;
          this.emit('draft', this._public(d, null));
          this._scheduleSave();
        }
        this.scannedAt = Date.now();
      } catch (err) {
        if (!isCancel(err)) throw err;
      } finally {
        this.ac = null;
        this._setProgress(null);
        this._cleanCovers();
        this._save();
        this._emitState();
      }
      return this.publicState();
    });
  }

  stop() { this.ac?.abort(); }

  /** Apaga as capas preparadas que nenhuma obra da lista usa mais. */
  _cleanCovers() {
    if (this.library.current().state !== 'ok') return;
    covers.cleanSuggestions(this.coverDir, this.drafts.map((d) => d.cover?.file).filter(Boolean));
  }

  // ── Mexer na lista ───────────────────────────────────────────────────────

  _draft(id) {
    const d = this.drafts.find((x) => x.id === id);
    if (!d) throw userError('Esta obra não está mais na lista.', 'NOT_FOUND');
    return d;
  }

  /** Muda campos de uma obra da lista; o que é mexido à mão fica marcado como editado por você. */
  update(id, patch) {
    const d = this._draft(id);
    const clean = wm.cleanMeta(patch, this.store.works);
    Object.assign(d.meta, clean);
    const edited = this.edited.get(id) || new Set();
    for (const k of Object.keys(clean)) { edited.add(k); d.sources[k] = 'manual'; }
    this.edited.set(id, edited);
    delete d.saveError;
    this._scheduleSave();
    return this._public(d, duplicates.findDuplicates(this.drafts, this.store.works));
  }

  bulk(ids, patch) {
    for (const id of ids || []) this.update(id, patch);
    return this.publicState();
  }

  /** Tira obras da lista. Os arquivos continuam na entrada e são ignorados nas próximas buscas. */
  remove(ids) {
    const set = new Set(ids || []);
    for (const d of this.drafts) if (set.has(d.id)) this.ignored.add(d.key);
    this.drafts = this.drafts.filter((d) => !set.has(d.id));
    for (const id of set) this.edited.delete(id);
    this._cleanCovers();
    this._save();
    this._emitState();
    return this.publicState();
  }

  /** Capa de uma obra da lista: { kind: 'url', url } (da busca online) ou { kind: 'remove' }. */
  async setCover(id, source) {
    const d = this._draft(id);
    if (source?.kind === 'remove') d.cover = null;
    else if (source?.kind === 'url') {
      this.library.assertWritable();
      let found = null;
      await covers.fetchCandidates({ images: [String(source.url || '')], dir: this.coverDir, imaging: this.imaging, onFound: (c) => { found = found || c; } });
      if (!found) throw userError('Não foi possível baixar essa capa.', 'COVER');
      d.cover = found;
    } else throw userError('Origem de capa desconhecida.', 'INVALID');
    this._cleanCovers();
    this._scheduleSave();
    return this._public(d, null);
  }

  // ── Guardar no acervo ────────────────────────────────────────────────────

  /**
   * Guarda as obras escolhidas (todas as prontas, se nenhuma) no acervo, uma a uma. Devolve
   * { saved, same: [nomes que já estavam no acervo], failed: [{ name, error }] }.
   */
  commit(ids) {
    return this._exclusive(async () => {
      this.library.assertWritable();
      const pick = new Set(ids || []);
      const chosen = this.drafts.filter((d) => (!pick.size || pick.has(d.id)) && !d.error && d.format);
      if (!chosen.length) throw userError('Nenhuma obra pronta para guardar.', 'EMPTY');
      const dups = duplicates.findDuplicates(this.drafts, this.store.works);
      const out = { saved: 0, same: [], failed: [] };
      const ac = new AbortController();
      this.ac = ac;
      try {
        let done = 0;
        for (const d of chosen) {
          if (ac.signal.aborted) break;
          this._setProgress({ stage: 'saving', done, total: chosen.length, current: d.name });
          if (dups.get(d.id)?.action === 'skip') {
            // O mesmo arquivo já está no acervo (ou veio duas vezes): este fica na entrada
            out.same.push(d.name);
            done++;
            continue;
          }
          try {
            const work = await this.store.addFromDraft(d, { signal: ac.signal });
            this.drafts = this.drafts.filter((x) => x !== d);
            this.edited.delete(d.id);
            out.saved++;
            this.emit('saved', { draftId: d.id, work });
          } catch (err) {
            if (isCancel(err)) break;
            d.saveError = friendlyError(err);
            out.failed.push({ name: d.name, error: d.saveError });
            // HD saiu no meio: não adianta tentar as outras
            if (err?.code === 'LIBRARY_UNAVAILABLE') break;
          }
          done++;
          this._scheduleSave();
        }
      } finally {
        this.ac = null;
        this._setProgress(null);
        this._cleanCovers();
        this._save();
        this._emitState();
      }
      return { ok: true, ...out };
    });
  }
}

module.exports = { Inbox };
