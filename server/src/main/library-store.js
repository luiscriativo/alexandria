// O acervo no HD: cada obra numa pasta própria, com o arquivo, a capa e a ficha (obra.json).
//
//   acervo/HQs/Tex/Tex nº 012 - O Vale da Morte (1975)/
//       Tex nº 012 - O Vale da Morte (1975).cbr     o arquivo
//       capa.jpg · capa-p.jpg                       a capa e a miniatura da grade
//       obra.json                                   a ficha (os mesmos dados do catálogo)
//
// O catálogo de trabalho fica na pasta de configurações (disco do Zima: rápido, e não regrava
// um arquivo grande no HD a cada edição). No HD ficam a ficha de cada obra, gravada a cada
// mudança, e uma cópia do catálogo (catalogo.json, com cópias diárias em catalogo.bak/).
// Qualquer um dos lados refaz o outro: sem o catálogo, a conferência (reconcile) remonta
// tudo a partir das fichas; sem uma ficha, o catálogo a regrava.
//
// Guardar uma obra grava a ficha ANTES de mover o arquivo: se o servidor cair no meio, a
// próxima conferência encontra a pasta e termina (arquivo já lá) ou desfaz (ainda na entrada).
// Nada é gravado sem a biblioteca estar ligada e com a marca certa (library-volume.js).
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { z } = require('zod');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { validateWork, nowIso, newId } = require('./shared/catalog');
const { workFromDraft } = require('./shared/work-meta');
const { zipFolder } = require('./shared/zip');
const { imagesIn } = require('./shared/importer');
const { friendlyError, userError } = require('./shared/errors');
const { createWorkDir, isInside, relTo, pruneEmptyDirs, safeSegment } = require('./library-paths');

const FICHA = 'obra.json';
const COVER = 'capa.jpg';
const THUMB = 'capa-p.jpg';
const SNAPSHOT = 'catalogo.json';
const BACKUP_DIR = 'catalogo.bak';
const BACKUPS = 7;
const TRASH_DAYS = 30;
const NOT_META = new Set(['cover', 'claudeReview', 'pages']);

/** Onde a obra está no HD (o que o catálogo do canal não tem). */
const LocalRef = z.object({
  dir: z.string().min(1), // relativo à biblioteca, com "/"
  file: z.string().min(1),
  size: z.number().int().nonnegative().default(0),
  cover: z.string().nullable().default(null),
  thumb: z.string().nullable().default(null),
  coverWidth: z.number().int().nonnegative().default(0),
  coverHeight: z.number().int().nonnegative().default(0),
});

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const TRASH_NAME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2}) /;

/** Move um arquivo. No mesmo disco é instantâneo; entre discos, copia, confere o tamanho e só então apaga a origem. */
async function moveFile(src, dest) {
  try { fs.renameSync(src, dest); return; } catch (err) {
    if (err.code !== 'EXDEV') throw err;
  }
  const size = fs.statSync(src).size;
  let free = Infinity;
  try { const s = fs.statfsSync(path.dirname(dest)); free = Number(s.bavail) * Number(s.bsize); } catch { /* sem a medida: tenta */ }
  if (free < size + 64 * 1024 * 1024) throw userError('Não há espaço livre no disco do acervo para este arquivo.', 'NO_SPACE');
  const part = `${dest}.part`;
  try {
    await fs.promises.copyFile(src, part);
    if (fs.statSync(part).size !== size) throw new Error('a cópia ficou com tamanho diferente do original');
    fs.renameSync(part, dest);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
  fs.rmSync(src, { force: true });
}

class LibraryStore extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library-volume').LibraryVolume} o.library
   * @param {string} o.configDir
   * @param {object} o.imaging            para a miniatura da capa
   * @param {number} [o.saveDelayMs]
   * @param {number} [o.snapshotDelayMs]
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ library, configDir, imaging, saveDelayMs = 300, snapshotDelayMs = 10000, log = () => {} }) {
    super();
    this.library = library;
    this.configDir = configDir;
    this.imaging = imaging;
    this.saveDelayMs = saveDelayMs;
    this.snapshotDelayMs = snapshotDelayMs;
    this.log = log;
    this.libraryId = null;
    this.data = null; // { libraryId, updatedAt, works: [...], series: [...] }
    this.saveTimer = null;
    this.snapshotTimer = null;
    this.reconciling = null;
  }

  get root() { return this.library.dir; }
  get acervoDir() { return path.join(this.root, 'acervo'); }
  get works() { return this.data?.works || []; }
  get loaded() { return !!this.data; }
  getWork(id) { return this.works.find((w) => w.id === id) || null; }
  _file() { return path.join(this.configDir, `acervo-${this.libraryId.slice(0, 8)}.json`); }
  dirOf(work) { return path.join(this.root, ...String(work.local.dir).split('/')); }

  // ── Abrir e gravar o catálogo ────────────────────────────────────────────

  /** Abre o catálogo da biblioteca ligada (a cópia das configurações; se faltar, a do HD). */
  load() {
    const st = this.library.current();
    if (st.state !== 'ok' && st.state !== 'readonly') return false;
    if (this.data && this.libraryId === st.id) return true;
    this.flush();
    this.libraryId = st.id;
    const empty = () => ({ libraryId: st.id, updatedAt: nowIso(), works: [], series: [] });
    let raw = readJson(this._file(), null);
    if (!raw || raw.libraryId !== st.id) {
      const snap = readJson(path.join(this.root, SNAPSHOT), null);
      raw = snap && snap.libraryId === st.id ? snap : null;
      if (raw) this.log(`catálogo aberto a partir da cópia do HD (${(raw.works || []).length} obras)`);
    }
    const data = empty();
    for (const w of Array.isArray(raw?.works) ? raw.works : []) {
      const v = this._validate(w);
      if (v) data.works.push(v);
    }
    data.series = Array.isArray(raw?.series) ? raw.series.filter((s) => s && typeof s.name === 'string') : [];
    data.updatedAt = raw?.updatedAt || data.updatedAt;
    this.data = data;
    this.emit('catalog', this.publicCatalog());
    return true;
  }

  /** Confere os campos da obra (formato do catálogo) e os do HD. Devolve a obra limpa ou null. */
  _validate(input) {
    const v = validateWork({ ...input, cover: null, file: null });
    const l = LocalRef.safeParse(input?.local);
    if (!v.ok || !l.success) return null;
    const out = { ...v.work, local: l.data };
    if (input.missing) out.missing = true;
    return out;
  }

  _changed({ ficha = null } = {}) {
    this.data.updatedAt = nowIso();
    if (ficha) this._writeFicha(ficha);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._save(), this.saveDelayMs);
    this.saveTimer.unref?.();
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this._snapshot(), this.snapshotDelayMs);
    this.snapshotTimer.unref?.();
    this.emit('catalog', this.publicCatalog());
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.data) return;
    try { writeJsonAtomic(this._file(), JSON.stringify(this.data)); } catch (err) { this.log(`não foi possível gravar o catálogo: ${friendlyError(err)}`); }
  }

  /** Cópia do catálogo no HD, com uma cópia por dia das versões anteriores (as 7 últimas). */
  _snapshot() {
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
    if (!this.data || this.library.current().state !== 'ok') return;
    const file = path.join(this.root, SNAPSHOT);
    try {
      if (fs.existsSync(file)) {
        const dir = path.join(this.root, BACKUP_DIR);
        const day = new Date().toISOString().slice(0, 10);
        const copy = path.join(dir, `catalogo-${day}.json`);
        if (!fs.existsSync(copy)) {
          fs.mkdirSync(dir, { recursive: true });
          fs.copyFileSync(file, copy);
          const old = fs.readdirSync(dir).filter((n) => /^catalogo-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort().reverse().slice(BACKUPS);
          for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
        }
      }
      writeJsonAtomic(file, JSON.stringify(this.data));
    } catch (err) { this.log(`não foi possível gravar a cópia do catálogo no HD: ${friendlyError(err)}`); }
  }

  /** Grava agora o que estiver pendente (ao desligar o servidor). */
  flush() {
    if (this.saveTimer) this._save();
    if (this.snapshotTimer) this._snapshot();
  }

  _writeFicha(work) {
    writeJsonAtomic(path.join(this.dirOf(work), FICHA), { app: 'alexandria', kind: 'obra', version: 1, work });
  }

  publicCatalog() {
    return { libraryId: this.libraryId, updatedAt: this.data?.updatedAt || null, works: this.works, series: this.data?.series || [] };
  }

  // ── Guardar uma obra ─────────────────────────────────────────────────────

  /**
   * Leva uma obra da pasta entrada para o acervo: cria a pasta, grava a capa e a ficha e move
   * o arquivo (pasta de imagens vira um CBZ; a pasta original vai para a lixeira). Devolve a obra.
   */
  async addFromDraft(d, { signal, onProgress } = {}) {
    if (!this.data) throw userError('O acervo ainda não foi aberto. Confira a biblioteca no Painel.', 'NO_CATALOG');
    this.library.assertWritable();
    const entrada = path.join(this.root, 'entrada');
    const src = path.resolve(d.path);
    if (!isInside(src, entrada)) throw userError('Este arquivo não está na pasta entrada da biblioteca.', 'OUTSIDE');
    if (!fs.existsSync(src)) throw userError('O arquivo saiu da pasta entrada (foi movido ou apagado).', 'GONE');
    if (d.error || !d.format) throw userError(d.error || 'Este arquivo não pôde ser lido.', 'BAD_DRAFT');

    const now = nowIso();
    const v = validateWork({ ...workFromDraft(d), id: newId(), addedAt: now, updatedAt: now });
    if (!v.ok) throw userError(`Não foi possível guardar: ${v.error}`, 'INVALID');
    const work = v.work;

    fs.mkdirSync(this.acervoDir, { recursive: true });
    const dir = createWorkDir(this.acervoDir, work);
    const fileName = `${path.basename(dir)}.${work.format}`;
    const dest = path.join(dir, fileName);
    work.local = { dir: relTo(this.root, dir), file: fileName, size: d.size || 0, cover: null, thumb: null, coverWidth: 0, coverHeight: 0 };
    let moved = false;
    try {
      if (d.cover?.file && fs.existsSync(d.cover.file)) {
        fs.copyFileSync(d.cover.file, path.join(dir, COVER));
        Object.assign(work.local, { cover: COVER, coverWidth: d.cover.width || 0, coverHeight: d.cover.height || 0 });
        const t = await this.imaging?.toJpegFile(path.join(dir, COVER), path.join(dir, THUMB), { maxSide: 420, quality: 0.8 }).catch(() => null);
        if (t) work.local.thumb = THUMB;
      }
      this._writeFicha(work); // antes do arquivo: é o que deixa a conferência terminar o serviço
      if (d.pack) {
        const images = imagesIn(src);
        if (!images.length) throw userError('A pasta não tem mais imagens.', 'EMPTY');
        const part = `${dest}.part`;
        try {
          await zipFolder(src, part, { withRoot: false, files: images, signal, onProgress });
          fs.renameSync(part, dest);
        } catch (err) { fs.rmSync(part, { force: true }); throw err; }
        moved = true;
        // A pasta original não é apagada: vai para a lixeira (some sozinha em 30 dias)
        this._toTrash(src);
      } else {
        await moveFile(src, dest);
        moved = true;
      }
      work.local.size = fs.statSync(dest).size;
      this._writeFicha(work);
    } catch (err) {
      // Não chegou a mover: desfaz a pasta criada (o arquivo continua na entrada)
      if (!moved) {
        for (const n of [COVER, THUMB, FICHA]) fs.rmSync(path.join(dir, n), { force: true });
        pruneEmptyDirs(dir, this.acervoDir);
      }
      throw err;
    }
    this.data.works.push(work);
    this._changed();
    if (!d.pack) pruneEmptyDirs(path.dirname(src), entrada);
    return work;
  }

  // ── Alterar e tirar ──────────────────────────────────────────────────────

  /** Muda os dados de uma obra (já limpos por cleanMeta). source: de onde vieram ('manual', 'claude'…). */
  updateWork(id, patch, { source } = {}) {
    const w = this.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    this.library.assertWritable();
    const clean = { ...patch };
    for (const k of ['id', 'file', 'cover', 'alternates', 'addedAt', 'fingerprint', 'sourceName', 'sources', 'local', 'format', 'missing']) delete clean[k];
    const marks = source ? Object.keys(clean).filter((k) => !NOT_META.has(k)).map((k) => [k, source]) : [];
    const next = this._validate({ ...w, ...clean, sources: { ...w.sources, ...Object.fromEntries(marks) }, updatedAt: nowIso() });
    if (!next) {
      const v = validateWork({ ...w, ...clean, cover: null, file: null, updatedAt: nowIso() });
      throw userError(`Não foi possível salvar: ${v.ok ? 'dados do arquivo inválidos' : v.error}`, 'INVALID');
    }
    this.data.works[this.data.works.indexOf(w)] = next;
    this._changed({ ficha: next });
    return next;
  }

  /** Move `p` (pasta ou arquivo) para a lixeira da biblioteca. Devolve o novo caminho. */
  _toTrash(p) {
    const trash = path.join(this.root, 'lixeira');
    fs.mkdirSync(trash, { recursive: true });
    const base = `${stamp()} ${safeSegment(path.basename(p), 100)}`;
    let dest = path.join(trash, base);
    for (let i = 2; fs.existsSync(dest); i++) dest = path.join(trash, `${base} (${i})`);
    fs.renameSync(p, dest);
    return dest;
  }

  /** Tira a obra do acervo: a pasta inteira (arquivo, capa, ficha) vai para a lixeira por 30 dias. */
  trashWork(id) {
    const w = this.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    this.library.assertWritable();
    const dir = this.dirOf(w);
    if (!isInside(dir, this.acervoDir)) throw userError('A pasta desta obra está fora do acervo.', 'OUTSIDE');
    let trashed = null;
    if (fs.existsSync(dir)) {
      trashed = this._toTrash(dir);
      pruneEmptyDirs(path.dirname(dir), this.acervoDir);
    }
    this.data.works = this.data.works.filter((x) => x !== w);
    this._changed();
    return { work: w, trashed: trashed ? relTo(this.root, trashed) : null };
  }

  /** Apaga de vez o que está na lixeira há mais de 30 dias (só o que o app mesmo pôs lá). */
  purgeTrash(days = TRASH_DAYS, now = Date.now()) {
    if (this.library.current().state !== 'ok') return 0;
    const trash = path.join(this.root, 'lixeira');
    let names = [];
    try { names = fs.readdirSync(trash); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      const m = TRASH_NAME.exec(name);
      if (!m) continue;
      const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
      if (now - at < days * 24 * 60 * 60 * 1000) continue;
      try { fs.rmSync(path.join(trash, name), { recursive: true, force: true, maxRetries: 2 }); n++; } catch { /* fica para a próxima */ }
    }
    return n;
  }

  // ── Conferir o acervo com o HD ───────────────────────────────────────────

  /**
   * Compara o catálogo com as fichas que estão no HD. Obra com ficha e sem registro entra no
   * catálogo; pasta que mudou de lugar é reencontrada; guardar interrompido é terminado ou
   * desfeito; obra cujo arquivo sumiu fica marcada. Devolve o resumo.
   */
  reconcile() {
    if (this.reconciling) return this.reconciling;
    this.reconciling = this._reconcile().finally(() => { this.reconciling = null; });
    return this.reconciling;
  }

  async _reconcile() {
    const report = { scanned: 0, adopted: 0, moved: 0, incomplete: 0, missing: 0, restored: 0 };
    if (!this.data || this.library.current().state !== 'ok') return report;
    const found = new Map(); // id → { dir, work }
    const walk = async (dir, depth) => {
      let list;
      try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      if (list.some((e) => e.isFile() && e.name === FICHA)) {
        report.scanned++;
        const raw = readJsonQuiet(path.join(dir, FICHA));
        const w = raw && raw.app === 'alexandria' && raw.work ? raw.work : null;
        if (w?.id && !found.has(w.id)) found.set(w.id, { dir, work: w, names: list.map((e) => e.name) });
        return;
      }
      if (depth >= 5) return;
      for (const e of list) if (e.isDirectory()) await walk(path.join(dir, e.name), depth + 1);
    };
    await walk(this.acervoDir, 0);
    if (!this.data) return report;
    let changed = false;
    const known = new Map(this.works.map((w) => [w.id, w]));
    for (const [id, f] of found) {
      const rel = relTo(this.root, f.dir);
      const fileName = f.work.local?.file;
      const hasFile = !!fileName && f.names.includes(fileName);
      const cur = known.get(id);
      if (cur) {
        if (cur.local.dir !== rel) { cur.local.dir = rel; report.moved++; changed = true; }
        if (hasFile && cur.missing) { delete cur.missing; report.restored++; changed = true; }
        // A ficha está lá, mas o arquivo saiu da pasta: a obra fica marcada (não some do acervo)
        if (!hasFile && !cur.missing) { cur.missing = true; report.missing++; changed = true; }
        continue;
      }
      if (!hasFile) {
        // Guardar interrompido antes de mover o arquivo: ele continua na entrada; some a pasta pela metade
        report.incomplete++;
        if (f.names.every((n) => [FICHA, COVER, THUMB].includes(n))) {
          for (const n of f.names) fs.rmSync(path.join(f.dir, n), { force: true });
          pruneEmptyDirs(f.dir, this.acervoDir);
        }
        continue;
      }
      let size = 0;
      try { size = fs.statSync(path.join(f.dir, fileName)).size; } catch { /* fica 0 */ }
      const v = this._validate({ ...f.work, local: { ...f.work.local, dir: rel, size } });
      if (!v) { report.incomplete++; continue; }
      this.data.works.push(v);
      report.adopted++;
      changed = true;
    }
    for (const w of this.works) {
      if (found.has(w.id)) continue;
      const file = path.join(this.dirOf(w), w.local.file);
      if (fs.existsSync(file)) {
        // A obra está lá, só a ficha se perdeu: o catálogo a regrava
        try { this._writeFicha(w); report.restored++; } catch { /* disco sem gravação */ }
        if (w.missing) { delete w.missing; changed = true; }
      } else if (!w.missing) { w.missing = true; report.missing++; changed = true; }
    }
    if (changed) this._changed();
    this.emit('reconciled', report);
    return report;
  }

  unload() {
    this.flush();
    this.data = null;
    this.libraryId = null;
    this.emit('catalog', this.publicCatalog());
  }
}

function readJsonQuiet(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

module.exports = { LibraryStore, moveFile, LocalRef, FICHA, COVER, THUMB, SNAPSHOT };
