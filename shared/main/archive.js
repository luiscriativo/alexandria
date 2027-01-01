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
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { extOf, isImageName, detectFormat } = require('./formats');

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
 * Páginas da HQ, em ordem: { type, pages: [{ name, size }], comicInfo, encrypted }.
 * comicInfo = nome do ComicInfo.xml, se houver.
 */
async function listPages(file, format) {
  const type = archiveType(file, format);
  const all = await listEntries(file, format);
  const pages = sortPages(all.filter((e) => isImageName(e.name) && !isJunk(e.name) && e.size !== 0).map((e) => e.name))
    .map((name) => all.find((e) => e.name === name));
  const ci = all.find((e) => /(^|\/)comicinfo\.xml$/i.test(e.name));
  return { type, pages, comicInfo: ci ? ci.name : null };
}

/** Lê um arquivo de dentro para a memória (Buffer) ou null se não existir. */
async function readEntry(file, name, format) {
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
  const out = new Map();
  const want = [...new Set(names)];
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
  for (const name of want) { const data = await readEntry(file, name, format); if (data) out.set(name, data); }
  return out;
}

const pageFileName = (index, name) => `${String(index + 1).padStart(4, '0')}.${extOf(name) === 'jfif' ? 'jpg' : extOf(name) || 'jpg'}`;

/**
 * Extrai todas as páginas para outDir como 0001.jpg, 0002.png… na ordem de leitura.
 * onPage(index, filePath) a cada página pronta (fora de ordem no RAR/7z: na ordem em que
 * estão guardadas). Devolve a lista de caminhos, na ordem de leitura.
 */
async function extractPages(file, outDir, { format, pages: known, onPage, signal } = {}) {
  const listing = known ? { type: archiveType(file, format), pages: known } : await listPages(file, format);
  const pages = listing.pages;
  fs.mkdirSync(outDir, { recursive: true });
  const indexOf = new Map(pages.map((p, i) => [p.name, i]));
  const target = (name) => path.join(outDir, pageFileName(indexOf.get(name), name));
  const done = (name) => onPage?.(indexOf.get(name), target(name));

  if (listing.type === 'zip') {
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

module.exports = { isJunk, sortPages, archiveType, listEntries, listPages, readEntry, readEntries, extractPages, pageFileName, archiveError, dropRarTraps };
