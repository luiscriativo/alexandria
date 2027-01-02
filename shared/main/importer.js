// Importação: encontra as obras nos arquivos e pastas escolhidos e monta um rascunho de cada
// uma (formato real, páginas, capa e metadados), para revisar antes de enviar.
//
//  - Arquivos aceitos: CBZ/CBR/CB7/CBT (e ZIP/RAR/7z com imagens), PDF, EPUB, MOBI, AZW3, FB2.
//  - Pasta só com imagens (uma HQ "solta") vira um CBZ na hora do envio.
//  - Pastas com outras coisas são percorridas (até 6 níveis); o resto fica de fora, listado.
//
// Ordem dos metadados: nome do arquivo < o que vem dentro do arquivo (ComicInfo, OPF, FB2,
// EXTH, info do PDF). Depois o usuário pode buscar nas bases públicas ou pedir ao Claude.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const formats = require('./formats');
const archive = require('./archive');
const zipRepair = require('./zip-repair');
const md = require('./metadata');

const IGNORE = /^(\.ds_store|thumbs\.db|desktop\.ini|\._.*)$/i;
const MAX_DEPTH = 6;
const abortError = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
const naturalCompare = (a, b) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });

// ── Encontrar as obras ───────────────────────────────────────────────────

/** Imagens de uma pasta (só o primeiro nível), em ordem natural. */
function imagesIn(dir) {
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && formats.isImageName(e.name) && !IGNORE.test(e.name)).map((e) => e.name); } catch { return []; }
  return archive.sortPages(names).map((n) => path.join(dir, n));
}

/** A pasta é uma HQ solta? (2 imagens ou mais, nenhum arquivo de obra, nenhuma subpasta com obras) */
function isImageFolder(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  const files = entries.filter((e) => e.isFile() && !IGNORE.test(e.name));
  const images = files.filter((e) => formats.isImageName(e.name));
  if (images.length < 2) return false;
  if (files.some((e) => formats.isSupportedName(e.name))) return false;
  // Quase tudo imagem (aceita um .txt/.nfo de quem escaneou)
  return images.length >= files.length - 2;
}

/**
 * Percorre os caminhos escolhidos. Devolve { entries: [{ path, name, size, folder }], skipped:
 * [{ path, reason }] }. onProgress({ found, scanned }).
 */
function scanPaths(paths, { signal, onProgress } = {}) {
  const entries = [];
  const skipped = [];
  const seen = new Set();
  let scanned = 0;
  const add = (p, folder) => {
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const size = folder ? imagesIn(p).reduce((n, f) => n + fs.statSync(f).size, 0) : fs.statSync(p).size;
    entries.push({ path: p, name: path.basename(p), size, folder });
    onProgress?.({ found: entries.length, scanned });
  };
  const walk = (dir, depth) => {
    if (signal?.aborted) throw abortError();
    if (isImageFolder(dir)) { add(dir, true); return; }
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { skipped.push({ path: dir, reason: `sem acesso (${err.code || err.message})` }); return; }
    list.sort((a, b) => naturalCompare(a.name, b.name));
    for (const e of list) {
      const p = path.join(dir, e.name);
      scanned++;
      if (IGNORE.test(e.name)) continue;
      if (e.isDirectory()) { if (depth < MAX_DEPTH) walk(p, depth + 1); else skipped.push({ path: p, reason: 'pasta funda demais' }); continue; }
      if (!e.isFile()) continue;
      if (formats.isSupportedName(e.name)) add(p, false);
      else if (!formats.isImageName(e.name)) skipped.push({ path: p, reason: 'formato não aceito' });
    }
    if (scanned % 50 === 0) onProgress?.({ found: entries.length, scanned });
  };
  for (const p of paths) {
    let st;
    try { st = fs.statSync(p); } catch { skipped.push({ path: p, reason: 'não encontrado' }); continue; }
    if (st.isDirectory()) walk(p, 0);
    else if (formats.isSupportedName(p)) add(p, false);
    else skipped.push({ path: p, reason: formats.isImageName(p) ? 'imagem solta (escolha a pasta inteira)' : 'formato não aceito' });
  }
  onProgress?.({ found: entries.length, scanned });
  return { entries, skipped };
}

/**
 * O mesmo que scanPaths, sem prender o app: numa pasta de rede com milhares de arquivos, listar
 * e perguntar o tamanho de cada um leva vários segundos, e na versão acima a janela congela até
 * acabar. Aqui as consultas ao disco são esperadas (em grupos, para não ir uma a uma) e o app
 * continua respondendo. Mesma ordem e mesmo resultado.
 */
async function scanPathsAsync(paths, { signal, onProgress } = {}) {
  const P = fs.promises;
  const entries = [];
  const skipped = [];
  const seen = new Set();
  let scanned = 0;
  const sizesOf = async (files) => {
    const out = [];
    for (let i = 0; i < files.length; i += 32) out.push(...await Promise.all(files.slice(i, i + 32).map((f) => P.stat(f).then((s) => s.size))));
    return out;
  };
  const push = (p, size, folder) => {
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ path: p, name: path.basename(p), size, folder });
    onProgress?.({ found: entries.length, scanned });
  };
  const walk = async (dir, depth) => {
    if (signal?.aborted) throw abortError();
    let list;
    try { list = await P.readdir(dir, { withFileTypes: true }); } catch (err) { skipped.push({ path: dir, reason: `sem acesso (${err.code || err.message})` }); return; }
    // Pasta só com imagens (ver isImageFolder): é uma HQ solta
    const files = list.filter((e) => e.isFile() && !IGNORE.test(e.name));
    const images = files.filter((e) => formats.isImageName(e.name));
    if (images.length >= 2 && !files.some((e) => formats.isSupportedName(e.name)) && images.length >= files.length - 2) {
      const pages = archive.sortPages(images.map((e) => e.name)).map((n) => path.join(dir, n));
      push(dir, (await sizesOf(pages)).reduce((n, x) => n + x, 0), true);
      return;
    }
    list.sort((a, b) => naturalCompare(a.name, b.name));
    // Os arquivos seguidos têm o tamanho perguntado em grupo; a ordem da lista é mantida
    let run = [];
    const flush = async () => {
      if (!run.length) return;
      const batch = run; run = [];
      const sizes = await sizesOf(batch);
      batch.forEach((p, i) => push(p, sizes[i], false));
    };
    for (const e of list) {
      if (signal?.aborted) throw abortError();
      const p = path.join(dir, e.name);
      scanned++;
      if (IGNORE.test(e.name)) continue;
      if (e.isDirectory()) { await flush(); if (depth < MAX_DEPTH) await walk(p, depth + 1); else skipped.push({ path: p, reason: 'pasta funda demais' }); continue; }
      if (!e.isFile()) continue;
      if (formats.isSupportedName(e.name)) run.push(p);
      else if (!formats.isImageName(e.name)) skipped.push({ path: p, reason: 'formato não aceito' });
      if (scanned % 50 === 0) onProgress?.({ found: entries.length, scanned });
    }
    await flush();
  };
  for (const p of paths) {
    let st;
    try { st = await P.stat(p); } catch { skipped.push({ path: p, reason: 'não encontrado' }); continue; }
    if (st.isDirectory()) await walk(p, 0);
    else if (formats.isSupportedName(p)) push(p, st.size, false);
    else skipped.push({ path: p, reason: formats.isImageName(p) ? 'imagem solta (escolha a pasta inteira)' : 'formato não aceito' });
  }
  onProgress?.({ found: entries.length, scanned });
  return { entries, skipped };
}

// ── Impressão digital (para não enviar a mesma obra duas vezes) ───────────

/** Tamanho + começo + fim do arquivo (rápido mesmo em arquivos grandes). */
function fingerprint(file) {
  const st = fs.statSync(file);
  const h = crypto.createHash('sha1').update(String(st.size));
  const fd = fs.openSync(file, 'r');
  try {
    const n = Math.min(st.size, 256 * 1024);
    const a = Buffer.alloc(n);
    fs.readSync(fd, a, 0, n, 0);
    h.update(a);
    if (st.size > n) {
      const b = Buffer.alloc(n);
      fs.readSync(fd, b, 0, n, st.size - n);
      h.update(b);
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex').slice(0, 24);
}

function folderFingerprint(images) {
  const h = crypto.createHash('sha1');
  for (const f of images) h.update(`${path.basename(f)}:${fs.statSync(f).size};`);
  return h.digest('hex').slice(0, 24);
}

// ── Tipo da obra ─────────────────────────────────────────────────────────

const MAGAZINE = /\b(revista|magazine|almanaque|almanac|anu[áa]rio|fanzine)\b/i;
// "Ed. 02", "Edição 5", "nº 12", "#7" no nome do arquivo: é uma publicação com edições
const EDITION = /(?:^|[\s._-])(?:ed(?:i[çc][ãa]o)?\.?|n[º°]\.?|#)\s*0*\d{1,4}(?![\dªº])/i;

/** HQ, mangá, livro ou revista, pelo formato e pelo que se sabe. */
function guessKind({ format, meta = {}, textPerPage = null, name = '' }) {
  const hay = `${name} ${meta.series || ''} ${meta.title || ''}`;
  if (meta.manga || /\b(mang[áa]|manhwa|tank[ōo]bon)\b/i.test(hay)) return 'manga';
  if (formats.COMIC_FORMATS.has(format)) return MAGAZINE.test(hay) ? 'magazine' : 'comic';
  if (formats.REFLOW_FORMATS.has(format)) return 'book';
  // PDF: muito texto por página = livro; pouco = escaneado (HQ/revista)
  if (textPerPage != null && textPerPage < 250) return MAGAZINE.test(hay) ? 'magazine' : 'comic';
  // PDF com texto e número de edição no nome ("Guia de Desenho Ed. 02"): revista, não livro
  if (format === 'pdf' && EDITION.test(name)) return 'magazine';
  return MAGAZINE.test(hay) ? 'magazine' : 'book';
}

// ── Análise de cada obra ─────────────────────────────────────────────────

const emptyMeta = () => ({
  kind: 'comic', title: '', originalTitle: '', series: '', number: '', volume: null, authors: [], artists: [], translators: [],
  publisher: '', year: null, month: null, language: '', isbn: '', category: '', tags: [], description: '', rtl: false, links: [],
});

/** Capa de um arquivo compactado: a imagem chamada "capa"/"cover", senão a primeira. */
function coverEntry(pages) {
  return pages.find((p) => /(^|[\s/_-])(capa|cover|front|00+)([\s._-]|$)/i.test(path.posix.basename(p.name.replace(/\\/g, '/')))) || pages[0] || null;
}

// Imagens pequenas demais para serem capa (vinhetas, logotipos, enfeites)
const MIN_COVER_BYTES = 15 * 1024;

/**
 * As imagens de um EPUB em ordem de "cara de capa": a marcada como capa, depois as que
 * aparecem nos capítulos na ordem de leitura, depois as que sobram no manifesto. Só as que
 * existem no arquivo e não são pequenas demais. Devolve { opfPath, meta, images: [caminho] , early }:
 * early = as que aparecem nas duas primeiras páginas do livro (onde a capa costuma estar).
 */
async function epubImages(file, { chapters = 6 } = {}) {
  const container = await archive.readEntry(file, 'META-INF/container.xml', 'cbz').catch(() => null);
  const opfPath = container ? md.opfPathFromContainer(container.toString('utf8')) : null;
  if (!opfPath) return { opfPath: null, meta: {}, images: [], early: [] };
  const opf = await archive.readEntry(file, opfPath, 'cbz').catch(() => null);
  if (!opf) return { opfPath, meta: {}, images: [], early: [] };
  const xml = opf.toString('utf8');
  const meta = md.parseOpf(xml);
  const { items, spine } = md.opfStructure(xml);
  const all = await archive.listEntries(file, 'cbz').catch(() => []);
  const sizes = new Map(all.map((e) => [e.name, e.size]));
  const rel = (from, href) => path.posix.normalize(path.posix.join(path.posix.dirname(from), href));
  const ok = (p) => (sizes.get(p) || 0) >= MIN_COVER_BYTES && formats.isImageName(p);
  const ordered = [];
  const add = (p) => { if (p && ok(p) && !ordered.includes(p)) ordered.push(p); };
  if (meta.coverHref) add(rel(opfPath, meta.coverHref));
  const early = [];
  for (const [i, href] of spine.slice(0, chapters).entries()) {
    const doc = rel(opfPath, href);
    const content = await archive.readEntry(file, doc, 'cbz').catch(() => null);
    for (const ref of md.imageRefs(content ? content.toString('utf8') : '')) {
      const p = rel(doc, ref);
      if (i < 2 && ok(p) && !early.includes(p)) early.push(p);
      add(p);
    }
  }
  for (const it of items) if (/^image\//.test(it.type)) add(rel(opfPath, it.href));
  return { opfPath, meta, images: ordered, early };
}

async function epubDetails(file) {
  const r = await epubImages(file, { chapters: 2 });
  if (!r.opfPath) return { meta: {}, cover: null };
  let cover = null;
  if (r.meta.coverHref) cover = await archive.readEntry(file, path.posix.normalize(path.posix.join(path.posix.dirname(r.opfPath), r.meta.coverHref)), 'cbz').catch(() => null);
  // Sem capa marcada: a primeira imagem das primeiras páginas do livro (a capa quase sempre está ali)
  if (!cover && r.early[0]) cover = await archive.readEntry(file, r.early[0], 'cbz').catch(() => null);
  return { meta: r.meta, cover };
}

/**
 * Imagens de dentro de um arquivo para escolher a capa, em ordem de "cara de capa":
 *  - EPUB: a capa marcada, as imagens dos primeiros capítulos na ordem de leitura, o resto.
 *  - HQ compactada (CBZ/CBR/CB7/CBT) e pasta de imagens: as primeiras páginas (a capa às
 *    vezes é a 2ª, depois de uma folha de rosto ou de um aviso do scan).
 *  - PDF: as primeiras páginas desenhadas (imaging.pdfPages; sem ele, só a primeira).
 *  - FB2, MOBI e AZW3: a capa guardada dentro, se houver.
 * Devolve [{ input: Buffer | caminho, label }] — no máximo `limit`.
 */
async function fileImages({ file, format, folder = false }, { imaging, limit = 12, pages = 8 } = {}) {
  if (folder) return imagesIn(file).slice(0, Math.min(limit, pages)).map((p, i) => ({ input: p, label: `Página ${i + 1}` }));
  const out = [];
  if (format === 'epub') {
    const r = await epubImages(file);
    for (const p of r.images.slice(0, limit)) {
      const buf = await archive.readEntry(file, p, 'cbz').catch(() => null);
      if (buf) out.push({ input: buf, label: r.early.includes(p) ? 'Começo do livro' : 'Imagem do livro' });
    }
  } else if (formats.COMIC_FORMATS.has(format)) {
    const listing = await archive.listPages(file, format);
    for (const [i, pg] of listing.pages.slice(0, Math.min(limit, pages)).entries()) {
      const buf = await archive.readEntry(file, pg.name, format).catch(() => null);
      if (buf) out.push({ input: buf, label: `Página ${i + 1}` });
    }
  } else if (format === 'pdf' && imaging) {
    if (imaging.pdfPages) {
      for (const pg of await imaging.pdfPages(file, { count: Math.min(limit, pages) })) out.push({ input: pg.buffer, label: `Página ${pg.page}` });
    } else {
      const r = await imaging.pdfInfo(file);
      if (r.cover?.buffer) out.push({ input: r.cover.buffer, label: 'Página 1' });
    }
  } else if (format === 'fb2') {
    const r = md.parseFb2(fs.readFileSync(file, 'utf8'));
    if (r.coverBase64) out.push({ input: Buffer.from(r.coverBase64, 'base64'), label: 'Capa do FB2' });
  } else if (format === 'mobi' || format === 'azw3') {
    const r = md.parseMobi(readHead(file, 512 * 1024));
    const buf = mobiRecord(file, r.records, r.coverRecord);
    if (buf) out.push({ input: buf, label: `Capa do ${format.toUpperCase()}` });
  }
  return out;
}

/** Registro PalmDB `index` de um MOBI (a capa). */
function mobiRecord(file, records, index) {
  if (index == null || index >= records.length) return null;
  const start = records[index];
  const end = index + 1 < records.length ? records[index + 1] : fs.statSync(file).size;
  if (!(end > start) || end - start > 20 * 1024 * 1024) return null;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf;
  } finally { fs.closeSync(fd); }
}

function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(bytes, fs.statSync(file).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf;
  } finally { fs.closeSync(fd); }
}

/**
 * Rascunho de uma obra. Nunca lança erro: um arquivo com problema vira um rascunho com
 * `error` (aparece na lista, sem enviar). saveCover(buffer|path) → { file, width, height }.
 */
async function analyzeEntry(entry, { imaging, saveCover, signal, copyFor } = {}) {
  const draft = {
    id: crypto.randomUUID(), path: entry.path, name: entry.name, size: entry.size, folder: !!entry.folder,
    format: null, pack: false, pages: 0, fingerprint: '', meta: emptyMeta(), sources: {}, cover: null, error: null, notes: [],
  };
  const fromName = md.parseFileName(entry.folder ? entry.name : entry.name, { book: false });
  try {
    if (signal?.aborted) throw abortError();
    let embedded = {};
    let coverInput = null;
    let textPerPage = null;

    if (entry.folder) {
      const images = imagesIn(entry.path);
      draft.format = 'cbz';
      draft.pack = true;
      draft.pages = images.length;
      draft.fingerprint = folderFingerprint(images);
      const c = images.find((f) => /(^|[\s_-])(capa|cover|front|00+)([\s._-]|$)/i.test(path.basename(f))) || images[0];
      coverInput = c;
      draft.notes.push(`Pasta com ${images.length} imagens: vira um CBZ no envio.`);
    } else {
      const format = formats.detectFormat(entry.path);
      if (!format) throw Object.assign(new Error('Formato não reconhecido pelo conteúdo do arquivo.'), { friendly: true });
      draft.format = format;
      draft.fingerprint = fingerprint(entry.path);
      const ext = formats.extOf(entry.name);
      if (formats.EXT_FORMAT[ext] && formats.EXT_FORMAT[ext] !== format) draft.notes.push(`A extensão diz .${ext}, mas o arquivo é ${formats.FORMAT_LABEL[format]}: vai com a extensão certa.`);

      if (formats.COMIC_FORMATS.has(format)) {
        const listing = await archive.listPages(entry.path, format);
        // Pacote: sem páginas soltas, com arquivos de obra dentro (várias HQs, ou uma HQ embrulhada).
        // A importação do Admin e a entrada do Zima põem cada arquivo de dentro no acervo como uma
        // obra; onde isso não existe (a estante do leitor), o pacote de HQs abre como uma obra só.
        draft.bundle = listing.bundle || [];
        if (!listing.pages.length) throw Object.assign(new Error(archive.noPagesText(listing)), { friendly: true });
        draft.pages = listing.pages.length;
        draft.parts = listing.parts || 0; // compactados de dentro (capítulos, ou a HQ embrulhada)
        if (listing.parts === 1) draft.notes.push('A HQ está embrulhada: um arquivo compactado dentro de outro. O leitor abre assim mesmo.');
        else if (listing.parts > 1) draft.notes.push(`Este arquivo tem ${listing.parts} arquivos compactados dentro (capítulos ou edições): aqui entra como uma obra só, com as páginas em sequência.`);
        if (listing.comicInfo) {
          const xml = await archive.readEntry(entry.path, listing.comicInfo, format).catch(() => null);
          if (xml) { embedded = md.parseComicInfo(xml.toString('utf8')); embedded._source = 'comicinfo'; }
        }
        const ce = coverEntry(listing.pages);
        coverInput = ce ? await archive.readEntry(entry.path, ce.name, format) : null;
      } else if (format === 'epub') {
        // Um EPUB é um ZIP: se ele não abre (download cortado no meio) ou não tem o índice do
        // livro, o leitor não consegue abrir. Antes isto passava sem erro — a obra entrava no
        // acervo só com o nome do arquivo, sem capa, e só se descobria ao tentar ler.
        let inside;
        try { inside = await archive.listEntries(entry.path, 'cbz'); } catch (err) {
          // O índice do fim não serve, mas o conteúdo pode estar inteiro (sobrou lixo depois do
          // fim, índice apontando errado): nesse caso o arquivo é regravado com um índice novo.
          // Cortado no meio não tem conserto: fica o erro de antes.
          if (signal?.aborted || err?.code === 'ENOENT') throw err;
          // Arquivo que não pode ser regravado (está semeando num torrent): o conserto é feito
          // numa cópia, e é a cópia que entra no acervo
          const copy = copyFor ? await copyFor(entry.path) : null;
          const fix = zipRepair.repairZipFile(copy || entry.path, { require: ['META-INF/container.xml'] });
          if (!fix.ok) { if (copy) fs.rm(copy, { force: true }, () => {}); throw err; }
          if (copy) { entry.path = copy; draft.path = copy; draft.repairedCopy = true; }
          inside = await archive.listEntries(entry.path, 'cbz');
          draft.size = fs.statSync(entry.path).size;
          draft.fingerprint = fingerprint(entry.path);
          draft.repaired = true;
          draft.notes.push('O arquivo estava com o final estragado, mas o conteúdo estava inteiro: foi consertado.');
        }
        if (!inside.some((e) => /^META-INF\/container\.xml$/i.test(String(e.name).replace(/\\/g, '/')))) throw Object.assign(new Error('Este arquivo não é um EPUB válido: falta o índice do livro (META-INF/container.xml).'), { friendly: true });
        const r = await epubDetails(entry.path);
        embedded = { ...r.meta, _source: 'file' };
        coverInput = r.cover;
      } else if (format === 'fb2') {
        const r = md.parseFb2(fs.readFileSync(entry.path, 'utf8'));
        embedded = { ...r, _source: 'file' };
        if (r.coverBase64) coverInput = Buffer.from(r.coverBase64, 'base64');
      } else if (format === 'mobi' || format === 'azw3') {
        const head = readHead(entry.path, 512 * 1024);
        const r = md.parseMobi(head);
        embedded = { ...r, _source: 'file' };
        coverInput = mobiRecord(entry.path, r.records, r.coverRecord);
      } else if (format === 'pdf' && imaging) {
        const r = await imaging.pdfInfo(entry.path);
        draft.pages = r.pages;
        textPerPage = r.textPerPage;
        embedded = { ...md.fromPdfInfo(r.info), _source: 'file' };
        coverInput = r.cover?.buffer || null;
      }
    }

    // Metadados: nome do arquivo, depois o que veio de dentro (mais confiável)
    const book = formats.REFLOW_FORMATS.has(draft.format) || (draft.format === 'pdf' && textPerPage != null && textPerPage >= 250);
    const nameMeta = md.parseFileName(entry.name, { book });
    md.merge(draft.meta, draft.sources, nameMeta, 'filename');
    if (embedded._source) md.merge(draft.meta, draft.sources, { ...embedded, title: md.fixCase(embedded.title || '') }, embedded._source, { override: true });
    if (embedded.pages && !draft.pages) draft.pages = embedded.pages;
    draft.meta.kind = guessKind({ format: draft.format, meta: { ...draft.meta, manga: embedded.manga }, textPerPage, name: entry.name });
    if (draft.meta.kind === 'manga' && embedded.rtl !== false) draft.meta.rtl = embedded.rtl || draft.meta.rtl || true;
    // Sem título: "Série nº X" já basta para HQs; livro usa o nome do arquivo
    if (!draft.meta.title) {
      draft.meta.title = draft.meta.series || md.fixCase(fromName.title) || entry.name.replace(/\.[^.]+$/, '');
      draft.sources.title = draft.sources.series || 'filename';
    }

    if (coverInput && saveCover) {
      try { draft.cover = await saveCover(coverInput); } catch { draft.notes.push('Não foi possível ler a capa: escolha uma imagem.'); }
    }
    if (!draft.cover) draft.notes.push('Sem capa: escolha uma imagem.');
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    draft.error = archive.archiveError(err) || (err.friendly ? err.message : `Não foi possível ler o arquivo: ${err.message}`);
    md.merge(draft.meta, draft.sources, fromName, 'filename');
    if (!draft.meta.title) draft.meta.title = entry.name;
  }
  return draft;
}

/** Nome do arquivo no canal: "Série nº 004 - Título (1979).cbz" (extensão do formato real). */
function uploadName(work) {
  const num = work.number && /^\d+$/.test(work.number) ? `nº ${work.number.padStart(3, '0')}` : work.number;
  let base = work.title || work.series || 'obra';
  if (work.series && !base.toLowerCase().startsWith(work.series.toLowerCase())) base = `${work.series}${num ? ` ${num}` : ''} - ${base}`;
  else if (num && !base.includes(work.number)) base = `${base} ${num}`;
  if (work.volume != null && !/vol/i.test(base)) base += ` vol. ${work.volume}`;
  if (work.year) base += ` (${work.year})`;
  return formats.fileNameFor(base, work.format);
}

module.exports = { scanPaths, scanPathsAsync, imagesIn, isImageFolder, fingerprint, folderFingerprint, guessKind, coverEntry, epubImages, fileImages, analyzeEntry, emptyMeta, uploadName };
