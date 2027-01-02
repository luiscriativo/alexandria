// Leitura das HQs em arquivo compactado (CBZ = ZIP, CBR = RAR, CB7 = 7z, CBT = tar).
//
// listPages()    → as imagens das páginas, em ordem natural ("pag 2" antes de "pag 10"),
//                  sem miniaturas, pastas de sistema (__MACOSX) e afins;
// readEntry()    → um arquivo de dentro (ComicInfo.xml, a capa) para a memória;
// extractPages() → todas as páginas para uma pasta, uma a uma, avisando cada página pronta
//                  (o leitor já mostra as primeiras enquanto o resto sai).
//
// ZIP é lido direto do disco (yauzl, sem carregar tudo na memória); RAR usa o unrar em
// WebAssembly; 7z e tar usam o 7-Zip em WebAssembly. Nada de programa externo instalado.
//
// Compactado dentro de compactado: nos canais, um volume de mangá costuma vir como um .rar com um
// .rar por capítulo dentro, e uma revista como um ".cbz" embrulhado num .zip. Quando o arquivo não
// tem páginas soltas mas tem compactados dentro, as páginas deles valem como as páginas da obra,
// em sequência (capítulo 2 antes do 10). O nome de cada página fica "capítulo.rar/001.jpg"; as
// três funções acima aceitam esse nome. Cada compactado de dentro é tirado para uma pasta
// temporária, um de cada vez, e apagado em seguida (um nível só: não se abre o que houver dentro
// do de dentro).
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { extOf, isImageName, detectFormat, EXT_FORMAT, FORMAT_LABEL, COMIC_FORMATS } = require('./formats');

const abortError = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
const naturalCompare = (a, b) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });

/** Entradas que não são páginas (miniaturas, metadados de outros sistemas). */
function isJunk(name) {
  const n = name.replace(/\\/g, '/');
  const base = n.split('/').pop();
  return /(^|\/)__MACOSX\//i.test(n) || base.startsWith('.') || /^thumbs\.db$/i.test(base) || /(^|\/)\.?thumbnails?\//i.test(n);
}

/** Ordena as páginas: pelo caminho, com números em ordem natural. */
function sortPages(names) {
  return [...names].sort((a, b) => {
    const da = path.posix.dirname(a.replace(/\\/g, '/'));
    const db = path.posix.dirname(b.replace(/\\/g, '/'));
    return naturalCompare(da, db) || naturalCompare(a, b);
  });
}

/** Compactado guardado dentro de outro (o capítulo dentro do volume, o .cbz embrulhado num .zip). */
const INNER_EXT = new Set(['cbz', 'cbr', 'cb7', 'cbt', 'zip', 'rar', '7z', 'tar']);
const INNER_PATH = /\.(cbz|cbr|cb7|cbt|zip|rar|7z|tar)[\\/]/i;
const isInnerArchive = (name) => INNER_EXT.has(extOf(name)) && !isJunk(name);
const rmQuiet = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* fica para a limpeza da pasta temporária */ } };

function archiveType(file, format) {
  const f = format || detectFormat(file);
  return { cbz: 'zip', epub: 'zip', cbr: 'rar', cb7: '7z', cbt: 'tar' }[f] || null;
}

// ── ZIP (yauzl) ──────────────────────────────────────────────────────────

function openZip(file) {
  const yauzl = require('yauzl');
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false, decodeStrings: true, strictFileNames: false, validateEntrySizes: true }, (err, zip) => (err ? reject(err) : resolve(zip)));
  });
}

async function zipEntries(file) {
  const zip = await openZip(file);
  const entries = await new Promise((resolve, reject) => {
    const list = [];
    zip.on('entry', (e) => { if (!/\/$/.test(e.fileName)) list.push(e); zip.readEntry(); });
    zip.on('end', () => resolve(list));
    zip.on('error', reject);
    zip.readEntry();
  }).catch(async (err) => {
    // Índice estragado no meio da lista: sem fechar aqui o arquivo ficava aberto (e, no Windows,
    // preso: não dava para consertar, mover nem apagar) até o programa fechar.
    await new Promise((done) => { zip.once('close', done); try { zip.close(); } catch { done(); } setTimeout(done, 500); });
    throw err;
  });
  return { zip, entries };
}

function zipRead(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) { reject(err); return; }
      const parts = [];
      stream.on('data', (d) => parts.push(d));
      stream.on('end', () => resolve(Buffer.concat(parts)));
      stream.on('error', reject);
    });
  });
}

/** Grava uma entrada do ZIP num arquivo, sem passar tudo pela memória (um capítulo pode ter centenas de MB). */
function zipToFile(zip, entry, out) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) { reject(err); return; }
      const w = fs.createWriteStream(out);
      stream.on('error', (e) => { w.destroy(); reject(e); });
      w.on('error', reject);
      w.on('close', resolve);
      stream.pipe(w);
    });
  });
}

// ── RAR (node-unrar-js) ──────────────────────────────────────────────────

/**
 * Ao carregar, a biblioteca de RAR pendura no processo dois ouvintes que relançam qualquer erro
 * solto. Com eles, um erro pequeno em qualquer parte do app fecha o app inteiro. Eles saem daqui.
 */
const RAR_TRAP = /^function\s*\((ex|reason)\)\s*\{(if\s*\(!\(ex instanceof ExitStatus\)\)\s*\{)?\s*throw (ex|reason);?\s*\}*$/;
function dropRarTraps() {
  for (const ev of ['uncaughtException', 'unhandledRejection']) {
    for (const fn of process.listeners(ev)) if (RAR_TRAP.test(String(fn))) process.removeListener(ev, fn);
  }
}

async function rarExtractor(file, targetPath, filenameTransform) {
  const { createExtractorFromFile } = require('node-unrar-js');
  try { return await createExtractorFromFile({ filepath: file, targetPath, filenameTransform }); } finally { dropRarTraps(); }
}

async function rarNames(file) {
  const ex = await rarExtractor(file, os.tmpdir());
  const list = ex.getFileList();
  const out = [];
  for (const h of list.fileHeaders) if (!h.flags.directory) out.push({ name: h.name, size: h.unpSize });
  return out;
}

// ── 7z e tar (7z-wasm) ───────────────────────────────────────────────────

/** Roda o 7-Zip (WebAssembly) com a pasta do arquivo montada. Devolve a saída de texto. */
async function run7z(file, args, outDir) {
  const SevenZip = require('7z-wasm');
  let out = '';
  const sz = await SevenZip({ print: (t) => { out += `${t}\n`; }, printErr: () => {} });
  sz.FS.mkdir('/src');
  sz.FS.mount(sz.NODEFS, { root: path.dirname(path.resolve(file)) }, '/src');
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    sz.FS.mkdir('/out');
    sz.FS.mount(sz.NODEFS, { root: path.resolve(outDir) }, '/out');
  }
  sz.FS.chdir('/src');
  sz.callMain([...args.map((a) => a.replace('{file}', path.basename(file)))]);
  return out;
}

async function sevenNames(file) {
  // A barra de progresso do 7-Zip vem na mesma saída, apagada com backspaces
  const BS = String.fromCharCode(8);
  const text = (await run7z(file, ['l', '-slt', '-ba', '-bsp0', '{file}'])).split('\n').map((l) => l.slice(l.lastIndexOf(BS) + 1)).join('\n');

  const out = [];
  let cur = {};
  for (const line of `${text}\n`.split(/\r?\n/)) {
    const m = /^(\w[\w ]*?) = (.*)$/.exec(line);
    if (m) { cur[m[1]] = m[2]; continue; }
    if (!line.trim() && cur.Path) {
      if (!/D/.test(cur.Attributes || '') && cur.Folder !== '+') out.push({ name: cur.Path.replace(/\\/g, '/'), size: Number(cur.Size || 0) });
      cur = {};
    }
  }
  return out;
}

/**
 * Compacta os arquivos de `dir` (só o primeiro nível) num 7z em `out`, sem comprimir (páginas já
 * são imagens compactadas). O mesmo 7-Zip em WebAssembly que lê os CB7.
 */
async function make7z(dir, out) {
  const SevenZip = require('7z-wasm');
  let log = '';
  const sz = await SevenZip({ print: (t) => { log += `${t}\n`; }, printErr: (t) => { log += `${t}\n`; } });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.rmSync(out, { force: true });
  sz.FS.mkdir('/src');
  sz.FS.mount(sz.NODEFS, { root: path.resolve(dir) }, '/src');
  sz.FS.mkdir('/out');
  sz.FS.mount(sz.NODEFS, { root: path.dirname(path.resolve(out)) }, '/out');
  sz.FS.chdir('/src');
  sz.callMain(['a', '-t7z', '-mx0', '-ms=off', '-bsp0', '-bso0', `/out/${path.basename(out)}`, '*']);
  if (!fs.existsSync(out) || !fs.statSync(out).size) throw new Error(`O 7-Zip não gravou o arquivo. ${log.trim().split('\n').slice(-2).join(' ')}`);
  return { bytes: fs.statSync(out).size };
}

// ── Compactado dentro de compactado ──────────────────────────────────────

/**
 * Passa por cada compactado de dentro, um de cada vez: tira para `dir`, entrega a fn(nome, caminho)
 * e apaga. No RAR é uma passada só pelo arquivo de fora.
 */
async function eachInner(file, type, names, dir, fn, signal) {
  if (!names.length) return;
  fs.mkdirSync(dir, { recursive: true });
  const slot = new Map(names.map((n, i) => [n, path.join(dir, `parte-${i + 1}.${extOf(n)}`)]));
  const handle = async (name) => {
    const p = slot.get(name);
    try { if (fs.existsSync(p)) await fn(name, p); } finally { rmQuiet(p); }
  };
  if (type === 'zip') {
    const { zip, entries } = await zipEntries(file);
    try {
      for (const name of names) {
        if (signal?.aborted) throw abortError();
        const e = entries.find((x) => x.fileName === name);
        if (!e) continue;
        try { await zipToFile(zip, e, slot.get(name)); } catch (err) { rmQuiet(slot.get(name)); throw err; }
        await handle(name);
      }
    } finally { zip.close(); }
  } else if (type === 'rar') {
    // A biblioteca de RAR não deixa abrir um RAR enquanto outro está no meio da extração (e o de
    // dentro quase sempre é outro RAR): cada passada pelo arquivo de fora vai até o fim antes de se
    // mexer no que saiu. Um de cada vez, para a pasta temporária nunca ter mais que um capítulo; no
    // RAR "sólido", em que chegar a cada um seria descompactar tudo desde o começo, todos de uma vez.
    const pass = async (want) => {
      const ex = await rarExtractor(file, dir, (n) => (slot.has(n) ? path.basename(slot.get(n)) : `ignorar-${crypto.randomUUID()}`));
      const { arcHeader, files } = ex.extract({ files: (h) => want.has(h.name) });
      for (const f of files) { if (signal?.aborted) throw abortError(); void f; }
      return !!arcHeader?.flags?.solid;
    };
    try {
      let solid = false;
      for (const [i, name] of names.entries()) {
        if (signal?.aborted) throw abortError();
        if (!solid) {
          solid = await pass(new Set([name]));
          if (solid && i < names.length - 1) await pass(new Set(names.slice(i + 1)));
        }
        await handle(name);
      }
    } finally { for (const p of slot.values()) rmQuiet(p); }
  } else {
    for (const name of names) {
      if (signal?.aborted) throw abortError();
      await run7z(file, ['e', '-y', '-bsp0', '-o/out', '{file}', name], dir);
      const got = path.join(dir, path.posix.basename(name.replace(/\\/g, '/')));
      if (!fs.existsSync(got)) continue;
      fs.renameSync(got, slot.get(name));
      await handle(name);
    }
  }
}

/** As páginas de uma lista de entradas, em ordem de leitura. */
function pagesOf(all) {
  const byName = new Map(all.map((e) => [e.name, e]));
  return sortPages(all.filter((e) => isImageName(e.name) && !isJunk(e.name) && e.size !== 0).map((e) => e.name)).map((name) => byName.get(name));
}

/**
 * As páginas que estão nos compactados de dentro, na ordem dos capítulos.
 * → { pages: [{ name: 'capítulo.rar/001.jpg', size, inner, entry }], parts } (parts: quantos tinham páginas)
 */
async function nestedPages(file, type, all, signal) {
  const inner = sortPages(all.filter((e) => isInnerArchive(e.name) && e.size !== 0).map((e) => e.name));
  if (!inner.length) return { pages: [], parts: 0 };
  const found = new Map();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-'));
  try {
    await eachInner(file, type, inner, tmp, async (name, p) => {
      const fmt = detectFormat(p);
      if (COMIC_FORMATS.has(fmt)) found.set(name, pagesOf(await listEntries(p, fmt)));
    }, signal);
  } finally { rmQuiet(tmp); }
  const pages = [];
  let parts = 0;
  for (const name of inner) {
    const list = found.get(name) || [];
    if (list.length) parts++;
    for (const e of list) pages.push({ name: `${name}/${e.name}`, size: e.size, inner: name, entry: e.name });
  }
  return { pages, parts };
}

/** Lê de dentro dos compactados de dentro: nomes "capítulo.rar/001.jpg". → Map(nome → Buffer) */
async function readNested(file, names, format) {
  const out = new Map();
  const type = archiveType(file, format);
  const inners = (await listEntries(file, format)).filter((e) => isInnerArchive(e.name)).map((e) => e.name).sort((a, b) => b.length - a.length);
  const groups = new Map(); // compactado de dentro → [[nome pedido, nome lá dentro]]
  for (const n of names) {
    const inner = inners.find((i) => n.startsWith(`${i}/`));
    if (!inner) continue;
    if (!groups.has(inner)) groups.set(inner, []);
    groups.get(inner).push([n, n.slice(inner.length + 1)]);
  }
  if (!groups.size) return out;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-'));
  try {
    await eachInner(file, type, [...groups.keys()], tmp, async (inner, p) => {
      const fmt = detectFormat(p);
      if (!COMIC_FORMATS.has(fmt)) return;
      const got = await readDirectMany(p, groups.get(inner).map((x) => x[1]), fmt);
      for (const [asked, entry] of groups.get(inner)) if (got.has(entry)) out.set(asked, got.get(entry));
    });
  } finally { rmQuiet(tmp); }
  return out;
}

/**
 * Tira arquivos inteiros de dentro do compactado para `dir` (o pacote com várias HQs: cada uma
 * vira um arquivo no disco). Cada um sai com o próprio nome (sem a pasta em que estava); se dois
 * têm o mesmo nome, o segundo ganha " (2)". → [{ name (lá dentro), file (no disco), size }], na ordem pedida.
 */
async function extractFiles(file, format, names, dir, { signal } = {}) {
  const type = archiveType(file, format);
  if (!type) throw Object.assign(new Error('Este arquivo não é um compactado.'), { friendly: true, code: 'NOT_ARCHIVE' });
  fs.mkdirSync(dir, { recursive: true });
  const taken = new Set(fs.readdirSync(dir).map((n) => n.toLowerCase()));
  const out = new Map();
  const tmp = path.join(dir, '_saindo');
  try {
    await eachInner(file, type, names, tmp, async (name, p) => {
      const base = path.posix.basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_') || 'arquivo';
      const ext = path.extname(base);
      let final = base;
      for (let n = 2; taken.has(final.toLowerCase()); n++) final = `${base.slice(0, base.length - ext.length)} (${n})${ext}`;
      taken.add(final.toLowerCase());
      fs.renameSync(p, path.join(dir, final));
      out.set(name, { name, file: path.join(dir, final), size: fs.statSync(path.join(dir, final)).size });
    }, signal);
  } finally { rmQuiet(tmp); }
  return names.map((n) => out.get(n)).filter(Boolean);
}

// ── API ──────────────────────────────────────────────────────────────────

/** Todos os arquivos de dentro: [{ name, size }]. */
async function listEntries(file, format) {
  const type = archiveType(file, format);
  if (type === 'zip') {
    const { zip, entries } = await zipEntries(file);
    zip.close();
    return entries.map((e) => ({ name: e.fileName, size: e.uncompressedSize }));
  }
  if (type === 'rar') return rarNames(file);
  if (type === '7z' || type === 'tar') return sevenNames(file);
  throw Object.assign(new Error('Este arquivo não é uma HQ compactada (CBZ, CBR, CB7 ou CBT).'), { friendly: true, code: 'NOT_ARCHIVE' });
}

/**
 * Páginas da HQ, em ordem: { type, pages: [{ name, size }], comicInfo, parts, bundle, others }.
 * comicInfo = nome do ComicInfo.xml, se houver. parts = quando as páginas estão em compactados de
 * dentro (capítulos), quantos são; senão 0. bundle = quando o arquivo não tem páginas soltas, os
 * arquivos de obra que há dentro dele (HQs, PDFs, livros), em ordem: é um pacote, e a importação
 * põe cada um no acervo como uma obra (extractFiles). others = quando não há nenhuma página, os
 * nomes do que há dentro (para dizer o que o arquivo é: ver noPagesText).
 */
async function listPages(file, format, { signal } = {}) {
  const type = archiveType(file, format);
  const all = await listEntries(file, format);
  const pages = pagesOf(all);
  const ci = all.find((e) => /(^|\/)comicinfo\.xml$/i.test(e.name));
  if (pages.length) return { type, pages, comicInfo: ci ? ci.name : null, parts: 0, bundle: [], others: [] };
  const nested = await nestedPages(file, type, all, signal);
  const bundle = sortPages(all.filter((e) => EXT_FORMAT[extOf(e.name)] && !isJunk(e.name) && e.size !== 0).map((e) => e.name));
  return { type, pages: nested.pages, comicInfo: null, parts: nested.parts, bundle, others: nested.pages.length ? [] : all.filter((e) => !isJunk(e.name)).map((e) => e.name) };
}

/**
 * O que dizer quando o arquivo compactado não tem páginas. Nos canais é comum ele ser um embrulho
 * (um "Revista 12.cbz" dentro de um .zip) ou um pacote com várias edições: a mensagem diz qual dos dois.
 */
function noPagesText(listing) {
  const others = listing?.others || [];
  const works = others.filter((n) => EXT_FORMAT[extOf(n)]);
  const labels = (names) => { const l = [...new Set(names.map((n) => FORMAT_LABEL[EXT_FORMAT[extOf(n)]] || extOf(n).toUpperCase()).filter(Boolean))].slice(0, 4); return l.length > 1 ? `${l.slice(0, -1).join(', ')} e ${l[l.length - 1]}` : l[0] || ''; };
  if (works.length === 1) return `Este arquivo é um embrulho: dentro dele não estão as páginas, e sim outro arquivo ("${path.posix.basename(works[0].replace(/\\/g, '/'))}"). Descompacte-o e use o arquivo de dentro.`;
  if (works.length > 1) return `Este arquivo é um pacote com ${works.length} obras dentro (${labels(works)}), não uma obra só. Descompacte-o e use os arquivos de dentro.`;
  if (others.length) return `Nenhuma página (imagem) dentro deste arquivo: o que há nele é de outro tipo (${labels(others) || 'sem extensão'}).`;
  return 'Nenhuma página (imagem) foi encontrada dentro deste arquivo.';
}

/** Lê um arquivo de dentro para a memória (Buffer) ou null se não existir. */
async function readEntry(file, name, format) {
  const data = await readDirect(file, name, format);
  if (data || !INNER_PATH.test(name)) return data;
  return (await readNested(file, [name], format)).get(name) || null;
}

async function readDirect(file, name, format) {
  const type = archiveType(file, format);
  if (type === 'zip') {
    const { zip, entries } = await zipEntries(file);
    try {
      const e = entries.find((x) => x.fileName === name);
      return e ? await zipRead(zip, e) : null;
    } finally { zip.close(); }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-'));
  try {
    if (type === 'rar') {
      const ex = await rarExtractor(file, tmp, () => 'entrada.bin');
      const { files } = ex.extract({ files: (h) => h.name === name });
      let found = false;
      for (const f of files) { if (!f.fileHeader.flags.directory) found = true; }
      return found ? fs.readFileSync(path.join(tmp, 'entrada.bin')) : null;
    }
    await run7z(file, ['e', '-y', '-bsp0', '-o/out', '{file}', name], tmp);
    const out = path.join(tmp, path.posix.basename(name));
    return fs.existsSync(out) ? fs.readFileSync(out) : null;
  } finally {
    fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }, () => {});
  }
}

/**
 * Lê vários arquivos de dentro de uma vez só. → Map(nome → Buffer), só com os que existem.
 * No RAR é uma passada só pelo arquivo (ler um a um recomeça do início a cada vez, e num RAR
 * "sólido" isso é descompactar tudo de novo).
 */
async function readEntries(file, names, format) {
  const want = [...new Set(names)];
  const out = await readDirectMany(file, want, format);
  const missing = want.filter((n) => !out.has(n) && INNER_PATH.test(n));
  if (missing.length) for (const [n, data] of await readNested(file, missing, format)) out.set(n, data);
  return out;
}

async function readDirectMany(file, want, format) {
  const out = new Map();
  if (!want.length) return out;
  const type = archiveType(file, format);
  if (type === 'zip') {
    const { zip, entries } = await zipEntries(file);
    try {
      for (const name of want) { const e = entries.find((x) => x.fileName === name); if (e) out.set(name, await zipRead(zip, e)); }
    } finally { zip.close(); }
    return out;
  }
  if (type === 'rar') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-'));
    try {
      const slot = new Map(want.map((n, i) => [n, `${i}.bin`]));
      const ex = await rarExtractor(file, tmp, (name) => slot.get(name) || 'outro.bin');
      const { files } = ex.extract({ files: (h) => slot.has(h.name) });
      for (const f of files) { /* a extração acontece ao percorrer a lista */ void f; }
      for (const [name, bin] of slot) { const p = path.join(tmp, bin); if (fs.existsSync(p)) out.set(name, fs.readFileSync(p)); }
    } finally {
      fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }, () => {});
    }
    return out;
  }
  for (const name of want) { const data = await readDirect(file, name, format); if (data) out.set(name, data); }
  return out;
}

const pageFileName = (index, name) => `${String(index + 1).padStart(4, '0')}.${extOf(name) === 'jfif' ? 'jpg' : extOf(name) || 'jpg'}`;

/**
 * Extrai todas as páginas para outDir como 0001.jpg, 0002.png… na ordem de leitura.
 * onPage(index, filePath) a cada página pronta (fora de ordem no RAR/7z: na ordem em que
 * estão guardadas). Devolve a lista de caminhos, na ordem de leitura.
 */
async function extractPages(file, outDir, { format, pages: known, onPage, signal } = {}) {
  const listing = known ? { type: archiveType(file, format), pages: known } : await listPages(file, format, { signal });
  const pages = listing.pages;
  fs.mkdirSync(outDir, { recursive: true });
  const indexOf = new Map(pages.map((p, i) => [p.name, i]));
  const target = (name) => path.join(outDir, pageFileName(indexOf.get(name), name));
  const done = (name) => onPage?.(indexOf.get(name), target(name));

  if (pages.some((p) => p.inner)) {
    // Páginas nos compactados de dentro: cada um é tirado para uma pasta de trabalho, entrega as
    // páginas dele e é apagado. O que já foi extraído de uma vez anterior é pulado.
    const groups = new Map();
    for (const p of pages) { if (!groups.has(p.inner)) groups.set(p.inner, []); groups.get(p.inner).push(p); }
    const todo = [];
    for (const [inner, list] of groups) {
      if (list.every((p) => fs.existsSync(target(p.name)))) for (const p of list) done(p.name); else todo.push(inner);
    }
    const work = path.join(outDir, '_partes');
    try {
      await eachInner(file, listing.type, todo, work, async (inner, innerFile) => {
        const list = groups.get(inner);
        const sub = path.join(work, `p${todo.indexOf(inner) + 1}`);
        try {
          await extractPages(innerFile, sub, {
            format: detectFormat(innerFile), pages: list.map((p) => ({ name: p.entry, size: p.size })), signal,
            onPage: (i, made) => { const out = target(list[i].name); fs.rmSync(out, { force: true }); fs.renameSync(made, out); done(list[i].name); },
          });
        } finally { rmQuiet(sub); }
      }, signal);
    } finally { rmQuiet(work); }
  } else if (listing.type === 'zip') {
    const { zip, entries } = await zipEntries(file);
    try {
      const byName = new Map(entries.map((e) => [e.fileName, e]));
      for (const p of pages) {
        if (signal?.aborted) throw abortError();
        const out = target(p.name);
        if (!fs.existsSync(out)) {
          const buf = await zipRead(zip, byName.get(p.name));
          fs.writeFileSync(`${out}.part`, buf);
          fs.renameSync(`${out}.part`, out);
        }
        done(p.name);
      }
    } finally { zip.close(); }
  } else if (listing.type === 'rar') {
    // Cada página sai com o nome final; as que já existem são puladas
    const pending = new Set(pages.filter((p) => !fs.existsSync(target(p.name))).map((p) => p.name));
    for (const p of pages) if (!pending.has(p.name)) done(p.name);
    if (pending.size) {
      const ex = await rarExtractor(file, outDir, (n) => (indexOf.has(n) ? path.basename(target(n)) : `ignorar-${crypto.randomUUID()}`));
      const { files } = ex.extract({ files: (h) => pending.has(h.name) });
      for (const f of files) {
        if (signal?.aborted) throw abortError();
        if (!f.fileHeader.flags.directory && indexOf.has(f.fileHeader.name)) done(f.fileHeader.name);
      }
    }
  } else {
    // 7z/tar: extrai tudo de uma vez numa pasta temporária e renomeia
    const tmp = path.join(outDir, '_extraindo');
    await run7z(file, ['x', '-y', '-bsp0', '-o/out', '{file}'], tmp);
    if (signal?.aborted) throw abortError();
    for (const p of pages) {
      const src = path.join(tmp, ...p.name.split('/'));
      if (fs.existsSync(src) && !fs.existsSync(target(p.name))) fs.renameSync(src, target(p.name));
      done(p.name);
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
  return pages.map((p) => target(p.name));
}

/** Mensagem humana para os erros dos leitores de arquivo compactado. */
function archiveError(err) {
  const raw = String(err?.reason || err?.message || err);
  if (/ERAR_MISSING_PASSWORD|ERAR_BAD_PASSWORD|encrypted/i.test(raw)) return 'Este arquivo está protegido por senha e não pode ser aberto.';
  if (/ERAR_BAD_DATA|ERAR_BAD_ARCHIVE|end of central directory|invalid (signature|comment)|ERAR_UNKNOWN_FORMAT/i.test(raw)) return 'O arquivo está corrompido ou incompleto (o download pode ter parado no meio).';
  return null;
}

module.exports = { isJunk, sortPages, archiveType, isInnerArchive, make7z, extractFiles, listEntries, listPages, noPagesText, readEntry, readEntries, extractPages, pageFileName, archiveError, dropRarTraps };
