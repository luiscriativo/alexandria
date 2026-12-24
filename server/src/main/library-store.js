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
const { distinctPatch } = require('./shared/duplicates');
const { createWorkDir, isInside, relTo, pruneEmptyDirs, safeSegment, groupOf, baseNameOf, KIND_DIR } = require('./library-paths');

const FICHA = 'obra.json';
const COVER = 'capa.jpg';
const THUMB = 'capa-p.jpg';
const SNAPSHOT = 'catalogo.json';
const BACKUP_DIR = 'catalogo.bak';
const BACKUPS = 7;
const TRASH_DAYS = 30;
const NOT_META = new Set(['cover', 'claudeReview', 'pages']);

/** A mesma obra em outro formato, na mesma pasta (a HQ em CBR e também em PDF). */
const LocalAlt = z.object({
  format: z.string().min(1),
  file: z.string().min(1),
  size: z.number().int().nonnegative().default(0),
  pages: z.number().int().nonnegative().default(0),
  fingerprint: z.string().default(''),
  sourceName: z.string().default(''),
});

/** Onde a obra está no HD (o que o catálogo do canal não tem). */
const LocalRef = z.object({
  dir: z.string().min(1), // relativo à biblioteca, com "/"
  file: z.string().min(1),
  size: z.number().int().nonnegative().default(0),
  cover: z.string().nullable().default(null),
  thumb: z.string().nullable().default(null),
  coverWidth: z.number().int().nonnegative().default(0),
  coverHeight: z.number().int().nonnegative().default(0),
  coverAt: z.string().default(''), // quando a capa foi trocada pela última vez (para saber se mudou desde o envio ao canal)
  alternates: z.array(LocalAlt).max(8).default([]),
});

/**
 * A obra do HD no formato que a comparação de repetidas espera (shared/duplicates.js foi
 * escrita para o catálogo do canal, onde cada arquivo é uma mensagem).
 */
function asSlots(w) {
  return {
    ...w,
    file: { size: w.local?.size || 0, name: w.local?.file || '', messageId: 1 },
    alternates: (w.local?.alternates || []).map((a) => ({ ...a, name: a.file, messageId: 1 })),
  };
}

/** "Tex nº 001 (2)" → "tex nº 001": o nome da pasta sem o número de desempate, para comparar. */
const plainName = (s) => String(s).normalize('NFC').toLocaleLowerCase('pt-BR').replace(/ \(\d+\)$/, '');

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

  /** O rascunho pode ser guardado? Devolve o caminho de origem (sempre dentro da entrada). */
  _source(d) {
    if (!this.data) throw userError('O acervo ainda não foi aberto. Confira a biblioteca no Painel.', 'NO_CATALOG');
    this.library.assertWritable();
    // Os arquivos chegam pela pasta entrada; os trazidos do canal, pelos temporários da biblioteca
    const base = path.join(this.root, d.fromChannel ? '.tmp' : 'entrada');
    const src = path.resolve(d.path);
    if (!isInside(src, base)) throw userError('Este arquivo não está na pasta entrada da biblioteca.', 'OUTSIDE');
    if (!fs.existsSync(src)) throw userError('O arquivo saiu da pasta entrada (foi movido ou apagado).', 'GONE');
    if (d.error || !d.format) throw userError(d.error || 'Este arquivo não pôde ser lido.', 'BAD_DRAFT');
    return src;
  }

  /**
   * Leva o arquivo do rascunho para `dest`: pasta de imagens vira um CBZ (a pasta original vai
   * para a lixeira); arquivo é movido. Devolve o tamanho final.
   */
  async _bring(d, src, dest, { signal, onProgress } = {}) {
    if (d.pack) {
      const images = imagesIn(src);
      if (!images.length) throw userError('A pasta não tem mais imagens.', 'EMPTY');
      const part = `${dest}.part`;
      try {
        await zipFolder(src, part, { withRoot: false, files: images, signal, onProgress });
        fs.renameSync(part, dest);
      } catch (err) { fs.rmSync(part, { force: true }); throw err; }
      // A pasta original não é apagada: vai para a lixeira (some sozinha em 30 dias)
      this._toTrash(src);
    } else {
      await moveFile(src, dest);
      pruneEmptyDirs(path.dirname(src), path.join(this.root, d.fromChannel ? '.tmp' : 'entrada'));
    }
    return fs.statSync(dest).size;
  }

  /**
   * Leva uma obra da pasta entrada para o acervo: cria a pasta, grava a capa e a ficha e move
   * o arquivo (pasta de imagens vira um CBZ; a pasta original vai para a lixeira). Devolve a obra.
   */
  /**
   * id / work: para uma obra que já existe no canal do Telegram (trazida de lá, ou "é a mesma
   * obra" na importação) — entra com o mesmo código e com a ficha que está no canal.
   */
  async addFromDraft(d, { signal, onProgress, id = null, work: given = null } = {}) {
    const src = this._source(d);
    if (id && this.getWork(id)) throw userError('Esta obra já está no acervo.', 'EXISTS');

    const now = nowIso();
    const fields = given ? { ...given, format: d.format, pages: d.pages || given.pages || 0, cover: null, file: null, alternates: [], sourceName: d.name || given.sourceName || '', fingerprint: d.fingerprint || given.fingerprint || '' } : workFromDraft(d);
    const v = validateWork({ ...fields, id: id || newId(), addedAt: now, updatedAt: now });
    if (!v.ok) throw userError(`Não foi possível guardar: ${v.error}`, 'INVALID');
    const work = v.work;

    fs.mkdirSync(this.acervoDir, { recursive: true });
    const dir = createWorkDir(this.acervoDir, work);
    const fileName = `${path.basename(dir)}.${work.format}`;
    const dest = path.join(dir, fileName);
    work.local = { dir: relTo(this.root, dir), file: fileName, size: d.size || 0, cover: null, thumb: null, coverWidth: 0, coverHeight: 0, alternates: [] };
    let moved = false;
    try {
      if (d.cover?.file && fs.existsSync(d.cover.file)) {
        fs.copyFileSync(d.cover.file, path.join(dir, COVER));
        Object.assign(work.local, { cover: COVER, coverWidth: d.cover.width || 0, coverHeight: d.cover.height || 0 });
        const t = await this.imaging?.toJpegFile(path.join(dir, COVER), path.join(dir, THUMB), { maxSide: 420, quality: 0.8 }).catch(() => null);
        if (t) work.local.thumb = THUMB;
      }
      this._writeFicha(work); // antes do arquivo: é o que deixa a conferência terminar o serviço
      work.local.size = await this._bring(d, src, dest, { signal, onProgress });
      moved = true;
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
    return work;
  }

  // ── Capa, outros formatos e troca de arquivo ─────────────────────────────

  _mine(id) {
    const w = this.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    this.library.assertWritable();
    if (!fs.existsSync(this.dirOf(w))) throw userError('A pasta desta obra não foi encontrada no HD. Use "Conferir com o HD".', 'MISSING');
    return w;
  }

  /** Grava a obra alterada (catálogo + ficha no HD) e devolve a versão nova. */
  _put(w, changes) {
    const next = this._validate({ ...w, ...changes, updatedAt: nowIso() });
    if (!next) throw userError('Não foi possível salvar a obra: dados inválidos.', 'INVALID');
    this.data.works[this.data.works.indexOf(w)] = next;
    this._changed({ ficha: next });
    return next;
  }

  /** Troca a capa por uma imagem (caminho ou Buffer, qualquer formato) ou tira (null). */
  async setCover(id, input) {
    const w = this._mine(id);
    const dir = this.dirOf(w);
    if (input == null) {
      for (const n of [COVER, THUMB]) fs.rmSync(path.join(dir, n), { force: true });
      return this._put(w, { local: { ...w.local, cover: null, thumb: null, coverWidth: 0, coverHeight: 0, coverAt: nowIso() } });
    }
    // Primeiro num arquivo ao lado: se a imagem não abrir, a capa atual continua inteira
    const fresh = path.join(dir, 'capa.nova.jpg');
    let dims = null;
    try { dims = await this.imaging.toJpegFile(input, fresh, { maxSide: 1400 }); } catch { dims = null; }
    if (!dims) { fs.rmSync(fresh, { force: true }); throw userError('Esta imagem não pôde ser lida. Tente um JPG ou PNG.', 'BAD_IMAGE'); }
    fs.renameSync(fresh, path.join(dir, COVER));
    const t = await this.imaging.toJpegFile(path.join(dir, COVER), path.join(dir, THUMB), { maxSide: 420, quality: 0.8 }).catch(() => null);
    return this._put(w, { local: { ...w.local, cover: COVER, thumb: t ? THUMB : null, coverWidth: dims.width, coverHeight: dims.height, coverAt: nowIso() } });
  }

  /** Arquivo de um formato da obra: 'main' (o principal) ou o formato de um dos outros. */
  _slot(w, slot) {
    if (slot === 'main' || slot === w.format) return { main: true, format: w.format, file: w.local.file };
    const a = (w.local.alternates || []).find((x) => x.format === slot);
    return a ? { main: false, format: a.format, file: a.file } : null;
  }

  /**
   * A obra já existe em outro formato: este arquivo entra na mesma pasta como mais um formato.
   * promote: ele passa a ser o principal (o que será aberto para ler) e o que estava vira extra.
   */
  async addAlternate(id, d, { promote = false, signal } = {}) {
    const src = this._source(d);
    const w = this._mine(id);
    if (d.format === w.format) throw userError('Esta obra já tem um arquivo nesse formato.', 'SAME_FORMAT');
    const dir = this.dirOf(w);
    const fileName = `${path.basename(dir)}.${d.format}`;
    const dest = path.join(dir, fileName);
    const old = (w.local.alternates || []).find((a) => a.format === d.format);
    if (old && fs.existsSync(path.join(dir, old.file))) this._toTrash(path.join(dir, old.file));
    if (fs.existsSync(dest)) throw userError('Já existe um arquivo com esse nome na pasta da obra.', 'EXISTS');
    const size = await this._bring(d, src, dest, { signal });
    const alt = { format: d.format, file: fileName, size, pages: d.pages || 0, fingerprint: d.fingerprint || '', sourceName: d.name || '' };
    const local = { ...w.local, alternates: [...(w.local.alternates || []).filter((a) => a.format !== d.format), alt].slice(-8) };
    const next = this._put(w, { local });
    return promote ? this.makePrimary(id, d.format) : next;
  }

  /** Um dos outros formatos passa a ser o principal; o principal vira formato extra. Nada é movido. */
  makePrimary(id, format) {
    const w = this._mine(id);
    const alt = (w.local.alternates || []).find((a) => a.format === format);
    if (!alt) throw userError('Esta obra não tem esse formato.', 'NOT_FOUND');
    const oldMain = { format: w.format, file: w.local.file, size: w.local.size, pages: w.pages || 0, fingerprint: w.fingerprint || '', sourceName: w.sourceName || '' };
    return this._put(w, {
      format: alt.format, pages: alt.pages || w.pages, fingerprint: alt.fingerprint || '', sourceName: alt.sourceName || w.sourceName,
      local: { ...w.local, file: alt.file, size: alt.size, alternates: [...w.local.alternates.filter((a) => a !== alt), oldMain] },
    });
  }

  /** Tira um dos outros formatos: o arquivo vai para a lixeira. */
  removeAlternate(id, format) {
    const w = this._mine(id);
    const alt = (w.local.alternates || []).find((a) => a.format === format);
    if (!alt) throw userError('Esta obra não tem esse formato.', 'NOT_FOUND');
    const file = path.join(this.dirOf(w), alt.file);
    if (fs.existsSync(file)) this._toTrash(file);
    return this._put(w, { local: { ...w.local, alternates: w.local.alternates.filter((a) => a !== alt) } });
  }

  /**
   * Troca o arquivo de um formato da obra (um scan melhor): o antigo vai para a lixeira e o
   * novo entra no lugar. A ficha e a capa continuam as mesmas (a capa só entra se não havia).
   */
  async replaceFile(id, slot, d, { signal } = {}) {
    const src = this._source(d);
    const w = this._mine(id);
    const cur = this._slot(w, slot);
    if (!cur) throw userError('Esta obra não tem esse formato.', 'NOT_FOUND');
    if (cur.format !== d.format) throw userError('O arquivo novo é de outro formato.', 'OTHER_FORMAT');
    const dir = this.dirOf(w);
    const dest = path.join(dir, cur.file);
    if (fs.existsSync(dest)) this._toTrash(dest);
    const size = await this._bring(d, src, dest, { signal });
    let next;
    if (cur.main) next = this._put(w, { pages: d.pages || w.pages, fingerprint: d.fingerprint || '', sourceName: d.name || w.sourceName, local: { ...w.local, size } });
    else next = this._put(w, { local: { ...w.local, alternates: w.local.alternates.map((a) => (a.format === cur.format ? { ...a, size, pages: d.pages || a.pages, fingerprint: d.fingerprint || '', sourceName: d.name || a.sourceName } : a)) } });
    if (!next.local.cover && d.cover?.file && fs.existsSync(d.cover.file)) next = await this.setCover(id, d.cover.file).catch(() => next);
    return next;
  }

  /** Descrição de uma série (opcional; a série em si vem do campo "series" das obras). */
  setSeriesInfo(name, info) {
    if (!this.data) throw userError('O acervo ainda não foi aberto.', 'NO_CATALOG');
    this.library.assertWritable();
    const clean = String(name || '').trim();
    if (!clean) throw userError('Série sem nome.', 'INVALID');
    const key = clean.toLowerCase();
    this.data.series = (this.data.series || []).filter((s) => String(s.name).trim().toLowerCase() !== key);
    if (info && (info.description || info.publisher)) this.data.series.push({ name: clean, description: String(info.description || '').slice(0, 3000), publisher: String(info.publisher || '').slice(0, 160) });
    this._changed();
    return this.data.series;
  }

  // ── Arrumar pastas ───────────────────────────────────────────────────────

  /**
   * Obras cuja pasta não combina mais com a ficha (a série, o título ou o tipo mudaram depois
   * de guardadas). Devolve [{ id, title, from, to }] — só a lista: nada é movido aqui.
   */
  planTidy() {
    const out = [];
    for (const w of this.works) {
      if (w.missing) continue;
      const parts = String(w.local.dir).split('/');
      const base = parts.pop();
      const want = ['acervo', KIND_DIR[w.kind] || 'Outros', groupOf(w)];
      const wantBase = baseNameOf(w);
      const sameParent = parts.length === want.length && parts.every((p, i) => plainName(p) === plainName(want[i]));
      if (sameParent && plainName(base) === plainName(wantBase)) continue;
      out.push({ id: w.id, title: w.title, from: w.local.dir, to: [...want, wantBase].join('/') });
    }
    return out;
  }

  /**
   * Move as pastas das obras escolhidas (todas as da lista de planTidy, se nenhuma) para o
   * lugar que combina com a ficha, e acerta o nome dos arquivos. Devolve { moved, failed }.
   */
  async tidy(ids) {
    if (!this.data) throw userError('O acervo ainda não foi aberto.', 'NO_CATALOG');
    this.library.assertWritable();
    const pick = new Set(ids || []);
    const plan = this.planTidy().filter((p) => !pick.size || pick.has(p.id));
    const out = { moved: 0, failed: [] };
    for (const p of plan) {
      const w = this.getWork(p.id);
      if (!w) continue;
      const from = this.dirOf(w);
      try {
        if (!fs.existsSync(from)) throw userError('a pasta não foi encontrada no HD', 'MISSING');
        this.library.assertWritable();
        // Reserva um nome livre no destino e move a pasta inteira para ele (um passo só)
        const to = createWorkDir(this.acervoDir, w);
        fs.rmdirSync(to);
        fs.renameSync(from, to);
        const base = path.basename(to);
        const rename = (file, format) => {
          const name = `${base}.${format}`;
          if (file === name || !fs.existsSync(path.join(to, file)) || fs.existsSync(path.join(to, name))) return file;
          fs.renameSync(path.join(to, file), path.join(to, name));
          return name;
        };
        const local = { ...w.local, dir: relTo(this.root, to), file: rename(w.local.file, w.format), alternates: (w.local.alternates || []).map((a) => ({ ...a, file: rename(a.file, a.format) })) };
        const next = this._validate({ ...w, local });
        this.data.works[this.data.works.indexOf(w)] = next;
        this._writeFicha(next);
        pruneEmptyDirs(path.dirname(from), this.acervoDir);
        out.moved++;
      } catch (err) {
        out.failed.push({ title: w.title, error: friendlyError(err) });
        if (err?.code === 'LIBRARY_UNAVAILABLE') break;
      }
    }
    if (out.moved) this._changed();
    return out;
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

  /**
   * "São obras diferentes": estas obras deixam de ser apontadas como repetidas umas das outras
   * (cada uma guarda os códigos das demais, no catálogo e na ficha do HD). Devolve as que mudaram.
   */
  markDistinct(ids) {
    const patch = distinctPatch(this.works, ids);
    if (!patch.size) return [];
    this.library.assertWritable();
    const out = [];
    for (const [id, distinctFrom] of patch) out.push(this._put(this.getWork(id), { distinctFrom }));
    return out;
  }

  /**
   * Devolve a ficha de uma obra ao que era (o desfazer de uma pesquisa): `next` é a obra inteira, com
   * os campos e as origens de antes. O que é do arquivo (capa, formatos, lugar no HD) não muda.
   */
  restoreMeta(id, next) {
    const w = this.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    this.library.assertWritable();
    const own = {};
    for (const k of ['id', 'file', 'cover', 'alternates', 'addedAt', 'fingerprint', 'sourceName', 'local', 'format', 'missing']) if (k in w) own[k] = w[k];
    const back = this._validate({ ...next, ...own, updatedAt: nowIso() });
    if (!back) throw userError('Não foi possível desfazer: os dados de antes não são mais aceitos nesta ficha.', 'INVALID');
    this.data.works[this.data.works.indexOf(w)] = back;
    this._changed({ ficha: back });
    return back;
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

  /**
   * Um arquivo (ou pasta de imagens) da pasta entrada que você não quis guardar: vai para a
   * lixeira da biblioteca. Devolve o novo caminho, ou null se ele já tinha saído da entrada.
   */
  trashFromInbox(p) {
    this.library.assertWritable();
    const base = path.join(this.root, 'entrada');
    const src = path.resolve(p);
    if (!isInside(src, base)) throw userError('Este arquivo não está na pasta entrada da biblioteca.', 'OUTSIDE');
    if (!fs.existsSync(src)) return null;
    const dest = this._toTrash(src);
    pruneEmptyDirs(path.dirname(src), base);
    return dest;
  }

  /** O arquivo deste formato da obra ('main' ou o formato de um dos outros) está mesmo no HD? */
  hasFile(id, slot = 'main') {
    const w = this.getWork(id);
    const cur = w && !w.missing ? this._slot(w, slot) : null;
    return !!cur && fs.existsSync(path.join(this.dirOf(w), cur.file));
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
      const cur = known.get(id);
      let fileName = (cur || f.work).local?.file;
      let hasFile = !!fileName && f.names.includes(fileName);
      if (!hasFile) {
        // O nome do arquivo não bate (uma arrumação interrompida, ou renomeado à mão): se há
        // um só arquivo do formato da obra na pasta, é ele
        const format = (cur || f.work).format;
        const others = new Set([FICHA, COVER, THUMB, ...((cur || f.work).local?.alternates || []).map((a) => a.file)]);
        const cand = f.names.filter((n) => !others.has(n) && n.toLowerCase().endsWith(`.${format}`));
        if (cand.length === 1) { fileName = cand[0]; hasFile = true; if (cur) { cur.local.file = fileName; changed = true; } else f.work.local = { ...f.work.local, file: fileName }; }
      }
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

module.exports = { LibraryStore, moveFile, asSlots, LocalRef, FICHA, COVER, THUMB, SNAPSHOT };
