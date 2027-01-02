// Converter e juntar HQs: as páginas de um ou mais arquivos viram um arquivo só, no formato pedido.
//
//  Entra:  HQ compactada (CBZ, CBR, CB7, CBT e os mesmos com .zip/.rar/.7z/.tar, inclusive o
//          volume com um compactado por capítulo), pasta de imagens, PDF de HQ e EPUB/MOBI/AZW3
//          feitos só de imagens.
//  Sai:    CBZ, CB7, CBT ou PDF. (CBR não: o formato RAR é fechado, só o programa RAR grava.)
//
// As páginas passam como estão guardadas, sem regravar a imagem, em todos os caminhos menos dois:
//  - PDF de entrada: a página que é uma imagem JPEG inteira sai do PDF como está (pdf-images.js);
//    a que não é (texto por cima, várias tiras, outro tipo de imagem) é desenhada no tamanho da
//    imagem dela e gravada em JPEG (`redrawn`);
//  - PDF de saída: só JPEG entra direto num PDF; página em PNG, WebP, GIF etc. é regravada em
//    JPEG (`recoded`).
// Livro de texto não é convertido: virar páginas de imagem deixaria o livro pior que o original.
//
// Um arquivo de cada vez e, dentro dele, as páginas passam pela pasta de trabalho e saem: o disco
// nunca guarda mais que as páginas de um arquivo além do resultado (no CB7, as de todos: o 7-Zip
// só grava de uma vez). A pasta de trabalho é apagada no fim, dê certo ou não.
'use strict';

const fs = require('fs');
const path = require('path');
const archive = require('./archive');
const formats = require('./formats');
const md = require('./metadata');
const { createZip } = require('./zip');
const { probeImage } = require('./image-probe');
const { probeRemote, mobiRecords, peeker } = require('./remote-probe');
const { pdfPageImages, readPdfImage } = require('./pdf-images');
const { formatBytes } = require('./format');

/** Formatos em que dá para gravar. */
const TARGETS = ['cbz', 'cb7', 'cbt', 'pdf'];
const TARGET_LABEL = { cbz: 'CBZ', cb7: 'CB7', cbt: 'CBT', pdf: 'PDF' };
const TEXT_PAGE = 250;      // letras numa página de PDF para ela contar como página de texto (a mesma conta da importação)
const PDF_DPI = 150;        // o tamanho da folha do PDF de saída: os pixels da página a 150 pontos por polegada
const IMAGE_TYPE_EXT = { jpeg: 'jpg', png: 'png', gif: 'gif', webp: 'webp', bmp: 'bmp', avif: 'avif' };

const friendly = (message, code) => Object.assign(new Error(message), { friendly: true, code });
const abortError = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
const rmQuiet = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* fica para a limpeza da pasta de trabalho */ } };
const extOfPage = (name) => { const e = formats.extOf(name); return e === 'jfif' || e === 'jpeg' ? 'jpg' : e || 'jpg'; };

/** Um arquivo do disco lido por trechos, do jeito que os leitores de shared/remote-probe.js esperam. */
function localSource(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  return {
    size,
    fetchChunk: async (offset, limit) => {
      const buf = Buffer.allocUnsafe(Math.max(0, Math.min(limit, size - offset)));
      let got = 0;
      while (got < buf.length) { const n = fs.readSync(fd, buf, got, buf.length - got, offset + got); if (!n) break; got += n; }
      return buf.subarray(0, got);
    },
    close: () => { try { fs.closeSync(fd); } catch { /* já fechado */ } },
  };
}

/** O que um JPEG diz de si: { width, height, components } (1 = cinza, 3 = cor, 4 = CMYK) ou null. */
function jpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let p = 2;
  while (p + 9 < buf.length) {
    if (buf[p] !== 0xff) { p++; continue; }
    const m = buf[p + 1];
    if (m === 0xff) { p++; continue; }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
    const len = buf.readUInt16BE(p + 2);
    // SOF0 a SOF15, menos DHT (C4), JPG (C8) e DAC (CC)
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7), components: buf[p + 9], bits: buf[p + 4] };
    }
    if (m === 0xda || len < 2) return null;
    p += 2 + len;
  }
  return null;
}

// ── De onde vêm as páginas ───────────────────────────────────────────────
//
// Cada tipo de arquivo vira { count, pages(dir) }: pages é uma sequência de { data } ou { file }
// (uma página de cada vez, na ordem de leitura); `dir` é uma pasta de trabalho só deste arquivo.

async function openArchive(src, ctx) {
  const listing = await archive.listPages(src.file, src.format, { signal: ctx.signal });
  if (!listing.pages.length) throw friendly(archive.noPagesText(listing), 'NO_PAGES');
  return {
    count: listing.pages.length,
    async* pages(dir) {
      const files = await archive.extractPages(src.file, dir, { format: src.format, pages: listing.pages, signal: ctx.signal });
      for (const file of files) yield { file, ext: extOfPage(file) };
    },
  };
}

function openFolder(src) {
  let names = [];
  try { names = fs.readdirSync(src.file, { withFileTypes: true }).filter((e) => e.isFile() && formats.isImageName(e.name) && !archive.isJunk(e.name)).map((e) => e.name); } catch { /* sem acesso: conta como vazia */ }
  const files = archive.sortPages(names).map((n) => path.join(src.file, n));
  if (!files.length) throw friendly('Nenhuma imagem nesta pasta.', 'NO_PAGES');
  return {
    count: files.length,
    // As imagens da pasta são do usuário: são só lidas, nunca movidas nem apagadas
    async* pages() { for (const file of files) yield { data: fs.readFileSync(file), ext: extOfPage(file) }; },
  };
}

async function openPdf(src, ctx) {
  const found = await pdfPageImages(src.file);
  const render = ctx.renderPdfPage;
  let total = found.ok ? found.pages : 0;
  let first = null;
  if (!total) {
    if (!render) throw friendly('Este PDF não pôde ser lido para converter.', 'PDF_UNREADABLE');
    first = await render(src.file, 0);
    total = first?.pages || 0;
  }
  if (!total) throw friendly('Este PDF não tem páginas.', 'NO_PAGES');
  const images = found.ok ? found.images : [];
  const direct = images.filter(Boolean).length;
  if (direct < total && !render) throw friendly('Este PDF tem páginas que precisam ser desenhadas, e aqui não há como desenhá-las.', 'PDF_NEEDS_RENDER');
  return {
    count: total,
    async* pages() {
      let drawn = 0;
      let texty = 0;
      for (let i = 0; i < total; i++) {
        if (ctx.signal?.aborted) throw abortError();
        if (images[i]) { yield { data: readPdfImage(src.file, images[i]), ext: 'jpg' }; continue; }
        const r = i === 0 && first ? first : await render(src.file, i);
        if (!r?.image?.buffer) throw friendly(`A página ${i + 1} deste PDF não pôde ser desenhada.`, 'PDF_PAGE');
        drawn++;
        if ((r.text || 0) >= TEXT_PAGE) texty++;
        // As primeiras páginas desenhadas são quase todas de texto: é um livro, não uma HQ
        if (drawn === 5 && texty >= 4) throw friendly('Este PDF é um livro de texto. Virar páginas de imagem deixaria o livro pior que o original, por isso ele não é convertido.', 'TEXT_BOOK');
        ctx.tally.redrawn++;
        yield { data: r.image.buffer, ext: 'jpg' };
      }
    },
  };
}

/** As imagens de um EPUB na ordem de leitura (cada capítulo cita as suas). */
async function epubPageNames(file) {
  const container = await archive.readEntry(file, 'META-INF/container.xml', 'cbz').catch(() => null);
  const opfPath = container ? md.opfPathFromContainer(container.toString('utf8')) : null;
  const opf = opfPath ? await archive.readEntry(file, opfPath, 'cbz').catch(() => null) : null;
  if (!opf) return [];
  const { items, spine } = md.opfStructure(opf.toString('utf8'));
  const rel = (from, href) => path.posix.normalize(path.posix.join(path.posix.dirname(from), href));
  const inside = new Set((await archive.listEntries(file, 'cbz')).filter((e) => e.size > 0).map((e) => e.name));
  const docs = spine.map((href) => rel(opfPath, href));
  const contents = await archive.readEntries(file, docs, 'cbz');
  const out = [];
  const add = (p) => { if (inside.has(p) && formats.isImageName(p) && !out.includes(p)) out.push(p); };
  for (const doc of docs) for (const ref of md.imageRefs(contents.get(doc)?.toString('utf8') || '')) add(rel(doc, ref));
  // Nenhum capítulo cita imagem (EPUB fora do comum): as do manifesto, na ordem em que estão lá
  if (!out.length) for (const it of items) if (/^image\//.test(it.type)) add(rel(opfPath, it.href));
  return out;
}

const NOT_COMIC = 'Este arquivo é um livro de texto. Virar páginas de imagem deixaria o livro pior que o original, por isso ele não é convertido.';

async function openEpub(src) {
  const source = localSource(src.file);
  let look;
  try { look = await probeRemote(source, 'epub'); } catch { look = null; } finally { source.close(); }
  if (look?.kind !== 'pages') throw friendly(NOT_COMIC, 'TEXT_BOOK');
  const names = await epubPageNames(src.file);
  if (!names.length) throw friendly('Não achei as páginas deste EPUB.', 'NO_PAGES');
  return {
    count: names.length,
    async* pages() {
      // Em grupos, para não abrir o arquivo uma vez por página nem pôr o livro inteiro na memória
      for (let i = 0; i < names.length; i += 12) {
        const part = names.slice(i, i + 12);
        const data = await archive.readEntries(src.file, part, 'cbz');
        for (const n of part) { if (!data.get(n)) throw friendly(`Uma página deste EPUB não pôde ser lida (${path.posix.basename(n)}).`, 'BAD_PAGE'); yield { data: data.get(n), ext: extOfPage(n) }; }
      }
    },
  };
}

async function openMobi(src) {
  const source = localSource(src.file);
  const close = () => source.close();
  try {
    const r = await mobiRecords(peeker(source));
    const sizes = (r?.pages || []).map((i) => r.sizeOf(i));
    if (!r || r.pages.length < 8 || sizes.reduce((a, b) => a + b, 0) < source.size * 0.25) throw friendly(NOT_COMIC, 'TEXT_BOOK');
    return {
      count: r.pages.length,
      async* pages() {
        try {
          const big = peeker(source, { chunk: 512 * 1024 });
          for (const i of r.pages) {
            const data = await big.read(r.offs[i], r.sizeOf(i));
            const head = probeImage(data);
            if (!head) continue; // registro que não é imagem (índice, fonte)
            yield { data, ext: IMAGE_TYPE_EXT[head.type] || 'jpg' };
          }
        } finally { close(); }
      },
      close,
    };
  } catch (err) { close(); throw err; }
}

function openSource(src, ctx) {
  if (src.folder) return openFolder(src);
  const format = src.format || formats.detectFormat(src.file);
  const s = { ...src, format };
  if (formats.COMIC_FORMATS.has(format)) return openArchive(s, ctx);
  if (format === 'pdf') return openPdf(s, ctx);
  if (format === 'epub') return openEpub(s, ctx);
  if (format === 'mobi' || format === 'azw3') return openMobi(s, ctx);
  throw friendly(`${formats.FORMAT_LABEL[format] || 'Este formato'} não dá para converter.`, 'UNSUPPORTED');
}

// ── Para onde vão ────────────────────────────────────────────────────────
//
// Cada gravador: add(nome, dados), finish() → bytes, abort().

function zipWriter(out) {
  const zip = createZip(out);
  return { add: (name, data) => zip.add(name, data), finish: async () => zip.finish().bytes, abort: () => zip.abort() };
}

/** tar simples (ustar): um cabeçalho de 512 bytes por arquivo, o conteúdo e o enchimento até 512. */
function tarWriter(out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const fd = fs.openSync(out, 'w');
  let bytes = 0;
  let open = true;
  const write = (buf) => { fs.writeSync(fd, buf); bytes += buf.length; };
  const mtime = 946684800; // data fixa (1º/1/2000): o mesmo conteúdo dá sempre o mesmo arquivo
  return {
    add(name, data) {
      const h = Buffer.alloc(512);
      h.write(name, 0, 100, 'utf8');
      h.write('0000644\0', 100, 'latin1');
      h.write('0000000\0', 108, 'latin1');
      h.write('0000000\0', 116, 'latin1');
      h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
      h.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 'latin1');
      h.write('        ', 148, 'latin1');
      h.write('0', 156, 'latin1');
      h.write('ustar\0' + '00', 257, 'latin1');
      let sum = 0;
      for (const b of h) sum += b;
      h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
      write(h);
      write(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) write(Buffer.alloc(pad));
    },
    async finish() { write(Buffer.alloc(1024)); fs.closeSync(fd); open = false; return bytes; },
    abort() { if (open) { try { fs.closeSync(fd); } catch { /* já fechado */ } open = false; } fs.rmSync(out, { force: true }); },
  };
}

/** 7z: as páginas esperam numa pasta e o 7-Zip grava todas de uma vez no fim. */
function sevenWriter(out, stage) {
  fs.mkdirSync(stage, { recursive: true });
  return {
    add: (name, data) => { const f = path.join(stage, name); fs.writeFileSync(f, data); fs.utimesSync(f, 946684800, 946684800); },
    finish: async () => (await archive.make7z(stage, out)).bytes,
    abort: () => fs.rmSync(out, { force: true }),
  };
}

/**
 * PDF com uma página por imagem. O JPEG entra como está (o PDF guarda JPEG por dentro); qualquer
 * outra imagem é regravada em JPEG por toJpeg (a janela escondida do Admin, ou o sharp no Zima).
 */
function pdfWriter(out, ctx) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const fd = fs.openSync(out, 'w');
  const offsets = [];
  const kids = [];
  let bytes = 0;
  let open = true;
  const write = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); fs.writeSync(fd, buf); bytes += buf.length; };
  const begin = (id) => { offsets[id] = bytes; write(`${id} 0 obj\n`); };
  write('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const num = (n) => String(Math.round(n * 100) / 100);
  return {
    async add(name, data) {
      let jpg = data;
      let info = jpegInfo(data);
      if (!info || ![1, 3].includes(info.components) || info.bits !== 8) {
        const r = ctx.toJpeg ? await ctx.toJpeg(data, { maxSide: 12000, quality: 0.92 }).catch(() => null) : null;
        if (!r?.buffer) throw friendly(`A página ${kids.length + 1} não é JPEG e não pôde ser regravada para entrar no PDF.`, 'PDF_IMAGE');
        jpg = r.buffer;
        info = jpegInfo(jpg);
        if (!info) throw friendly(`A página ${kids.length + 1} não pôde ser regravada para entrar no PDF.`, 'PDF_IMAGE');
        ctx.tally.recoded++;
      }
      const id = 3 + kids.length * 3;
      // O tamanho da folha acompanha os pixels (o PDF aceita folhas de até 14.400 pontos de lado)
      const k = Math.min(72 / PDF_DPI, 14400 / Math.max(info.width, info.height));
      const w = Math.max(3, info.width * k);
      const h = Math.max(3, info.height * k);
      const content = `q ${num(w)} 0 0 ${num(h)} 0 0 cm /Im0 Do Q`;
      begin(id);
      write(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(w)} ${num(h)}] /Contents ${id + 1} 0 R /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> >>\nendobj\n`);
      begin(id + 1);
      write(`<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);
      begin(id + 2);
      write(`<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace /${info.components === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
      write(jpg);
      write('\nendstream\nendobj\n');
      kids.push(id);
    },
    async finish() {
      begin(1);
      write('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
      begin(2);
      write(`<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] /Count ${kids.length} >>\nendobj\n`);
      const total = 3 + kids.length * 3;
      const xref = bytes;
      write(`xref\n0 ${total}\n0000000000 65535 f \n`);
      for (let id = 1; id < total; id++) write(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
      write(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
      fs.closeSync(fd);
      open = false;
      return bytes;
    },
    abort() { if (open) { try { fs.closeSync(fd); } catch { /* já fechado */ } open = false; } fs.rmSync(out, { force: true }); },
  };
}

// ── Converter ────────────────────────────────────────────────────────────

/**
 * Converte (uma fonte) ou junta (várias, na ordem dada) num arquivo só.
 *
 * @param {object} o
 * @param {Array<{ file: string, format?: string, folder?: boolean }>} o.sources
 * @param {string} o.out        o arquivo de saída (com a extensão do formato)
 * @param {'cbz'|'cb7'|'cbt'|'pdf'} o.to
 * @param {string} o.workDir    pasta de trabalho só desta conversão (é criada e apagada aqui)
 * @param {(file: string, index: number) => Promise<{ pages, text, image: { buffer } }>} [o.renderPdfPage]  desenha uma página de PDF
 * @param {(input: Buffer, opts: object) => Promise<{ buffer }|null>} [o.toJpeg]  regrava uma imagem em JPEG
 * @param {AbortSignal} [o.signal]
 * @param {(p: { source, sources, page, pages, done, total }) => void} [o.onProgress]
 * @returns {Promise<{ file, format, pages, bytes, sourceBytes, redrawn, recoded, perSource: number[] }>}
 *   redrawn: páginas de PDF que tiveram de ser desenhadas; recoded: páginas regravadas em JPEG
 *   para caber num PDF. As outras saíram como estavam guardadas.
 */
async function convert({ sources, out, to, workDir, renderPdfPage = null, toJpeg = null, signal = null, onProgress = null }) {
  if (!TARGETS.includes(to)) throw friendly(to === 'cbr' ? 'Não dá para gravar CBR: o formato RAR é fechado, só o programa RAR grava. Escolha CBZ, CB7, CBT ou PDF.' : 'Formato de saída desconhecido.', 'BAD_TARGET');
  if (!sources?.length) throw friendly('Nenhum arquivo para converter.', 'NO_SOURCES');
  const ctx = { signal, renderPdfPage, toJpeg, tally: { redrawn: 0, recoded: 0 } };
  const opened = [];
  let writer = null;
  fs.mkdirSync(workDir, { recursive: true });
  try {
    for (const src of sources) {
      if (signal?.aborted) throw abortError();
      try { opened.push(await openSource(src, ctx)); } catch (err) {
        if (err?.name === 'AbortError') throw err;
        const why = archive.archiveError(err) || (err.friendly ? err.message : `não pôde ser lido (${err.message})`);
        throw friendly(sources.length > 1 ? `"${path.basename(src.file)}": ${why}` : why, err.code || 'BAD_SOURCE');
      }
    }
    const total = opened.reduce((n, s) => n + s.count, 0);
    const pad = Math.max(4, String(total).length);
    writer = to === 'cbz' ? zipWriter(out) : to === 'cbt' ? tarWriter(out) : to === 'cb7' ? sevenWriter(out, path.join(workDir, 'para-o-7z')) : pdfWriter(out, ctx);
    const perSource = [];
    let done = 0;
    for (const [si, s] of opened.entries()) {
      const dir = path.join(workDir, `fonte-${si + 1}`);
      let n = 0;
      try {
        for await (const pg of s.pages(dir)) {
          if (signal?.aborted) throw abortError();
          const data = pg.data || fs.readFileSync(pg.file);
          await writer.add(`${String(done + 1).padStart(pad, '0')}.${pg.ext}`, data);
          if (pg.file) rmQuiet(pg.file);
          done++;
          n++;
          onProgress?.({ source: si, sources: opened.length, page: n, pages: s.count, done, total });
        }
      } finally { rmQuiet(dir); }
      perSource.push(n);
    }
    if (!done) throw friendly('Nenhuma página foi encontrada para gravar.', 'NO_PAGES');
    const bytes = await writer.finish();
    writer = null;
    // O que foi gravado abre e tem todas as páginas? (o PDF é conferido por quem chamou, ao ler o resultado)
    if (to !== 'pdf') {
      const check = await archive.listPages(out, to).catch(() => null);
      if (!check || check.pages.length !== done) { rmQuiet(out); throw friendly('O arquivo gravado não passou na conferência (as páginas não batem). Nada foi trocado.', 'VERIFY'); }
    }
    // O tamanho de onde veio (só arquivos; pasta de imagens não conta), para dizer quando o resultado cresceu
    const sourceBytes = sources.reduce((n, s) => { try { return n + (s.folder ? 0 : fs.statSync(s.file).size); } catch { return n; } }, 0);
    return { file: out, format: to, pages: done, bytes, sourceBytes, redrawn: ctx.tally.redrawn, recoded: ctx.tally.recoded, perSource };
  } catch (err) {
    try { writer?.abort(); } catch { /* o arquivo pela metade sai na limpeza */ }
    throw err;
  } finally {
    for (const s of opened) try { s.close?.(); } catch { /* já fechado */ }
    rmQuiet(workDir);
  }
}

/** O que dizer de uma conversão pronta, em uma frase (para a nota da obra e o aviso na tela). */
function describeResult(r, fromLabel = '') {
  const parts = [`${r.pages} ${r.pages === 1 ? 'página' : 'páginas'} em ${TARGET_LABEL[r.format]}`];
  if (r.redrawn) parts.push(r.redrawn === r.pages ? 'todas desenhadas de novo a partir do PDF' : `${r.redrawn} desenhadas de novo a partir do PDF`);
  if (r.recoded) parts.push(`${r.recoded} regravadas em JPEG para caber no PDF`);
  if (!r.redrawn && !r.recoded) parts.push('imagens como estavam, sem regravar');
  // Página desenhada de novo ou regravada pesa diferente da original: quando o arquivo cresce bastante, isso é dito
  const grew = (r.redrawn || r.recoded) && r.sourceBytes > 0 && r.bytes > r.sourceBytes * 1.3 ? ` O arquivo novo ficou com ${formatBytes(r.bytes)}; o de origem tinha ${formatBytes(r.sourceBytes)}.` : '';
  return `${fromLabel ? `${fromLabel} → ` : ''}${parts.join('; ')}.${grew}`;
}

module.exports = { TARGETS, TARGET_LABEL, convert, describeResult, jpegInfo, epubPageNames };
