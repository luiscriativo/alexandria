// Arquivos de teste para a medição de qualidade das Fontes do Telegram: o mesmo conjunto de
// páginas embrulhado em CBZ/EPUB (ZIP), CBR (RAR 4 e RAR 5, só guardado, sem compressão), MOBI e
// PDF. Usado pelos testes (com imagens de mentira, só o cabeçalho) e pela demonstração
// (scripts/make-demo-quality.js, com páginas desenhadas).
'use strict';

const zlib = require('zlib');

const crc32 = (buf) => zlib.crc32(buf) >>> 0;
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u32be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

// Tabela de luminância do padrão JPEG (a mesma de shared/main/image-probe.js)
const STD_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

/**
 * Um "JPEG" só com o cabeçalho de verdade (tabela de quantização da qualidade pedida, tamanho,
 * cores) e o resto preenchido: basta para quem lê o começo do arquivo. Não abre num visualizador.
 */
function fakeJpeg(width, height, { quality = 90, bytes = 4000, gray = false, sub = '4:2:0', pad = 0 } = {}) {
  const scale = quality < 50 ? 5000 / quality : 200 - quality * 2;
  const table = STD_LUMA.map((v) => Math.max(1, Math.min(255, Math.floor((v * scale + 50) / 100))));
  const seg = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  const hv = { '4:4:4': 0x11, '4:2:2': 0x21, '4:2:0': 0x22 }[sub] || 0x22;
  const comps = gray ? [[1, 0x11, 0]] : [[1, hv, 0], [2, 0x11, 1], [3, 0x11, 1]];
  const head = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    pad ? seg(0xe1, Buffer.alloc(pad, 0x20)) : Buffer.alloc(0), // um bloco comprido antes do tamanho (EXIF, perfil de cor)
    seg(0xdb, Buffer.from([0, ...table])),
    gray ? Buffer.alloc(0) : seg(0xdb, Buffer.from([1, ...table])),
    seg(0xc0, Buffer.from([8, height >> 8, height & 255, width >> 8, width & 255, comps.length, ...comps.flat()])),
    seg(0xda, Buffer.from([comps.length, ...comps.flatMap((c) => [c[0], 0]), 0, 63, 0])),
  ]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - head.length - 2), 0x5a), Buffer.from([0xff, 0xd9])]);
}

/** ZIP: entries [{ name, data }]. deflate: compacta as entradas (o normal dos CBZ é só guardar). */
function zipOf(entries, { deflate = false } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const body = deflate ? zlib.deflateRawSync(e.data) : e.data;
    const common = Buffer.concat([u16(20), u16(0x0800), u16(deflate ? 8 : 0), u16(0), u16(0x21), u32(crc32(e.data)), u32(body.length), u32(e.data.length), u16(name.length), u16(0)]);
    const local = Buffer.concat([u32(0x04034b50), common, name]);
    central.push(Buffer.concat([u32(0x02014b50), u16(20), common, u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    parts.push(local, body);
    offset += local.length + body.length;
  }
  const dir = Buffer.concat(central);
  return Buffer.concat([...parts, dir, u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(dir.length), u32(offset), u16(0)]);
}

/** RAR 4 com os arquivos só guardados (método 0x30). method: para simular páginas compactadas (0x33). */
function rar4Of(entries, { method = 0x30 } = {}) {
  const block = (type, flags, rest) => {
    const body = Buffer.concat([Buffer.from([type]), u16(flags), u16(7 + rest.length), rest]);
    return Buffer.concat([u16(crc32(body) & 0xffff), body]);
  };
  const out = [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), block(0x73, 0, Buffer.alloc(6))];
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    out.push(block(0x74, 0x8000, Buffer.concat([u32(e.data.length), u32(e.data.length), Buffer.from([2]), u32(crc32(e.data)), u32(0x5a000000), Buffer.from([29, method]), u16(name.length), u32(0x20), name])), e.data);
  }
  out.push(block(0x7b, 0x4000, Buffer.alloc(0)));
  return Buffer.concat(out);
}

/** Número de tamanho variável do RAR 5. */
function vint(n) {
  const out = [];
  let v = n;
  do { const b = v % 128; v = Math.floor(v / 128); out.push(v ? b | 0x80 : b); } while (v);
  return Buffer.from(out);
}

/** RAR 5 com os arquivos só guardados. */
function rar5Of(entries) {
  const header = (fields) => {
    const body = Buffer.concat(fields);
    const sized = Buffer.concat([vint(body.length), body]);
    return Buffer.concat([u32(crc32(sized)), sized]);
  };
  const out = [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), header([vint(1), vint(0), vint(0)])];
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    out.push(header([vint(2), vint(2), vint(e.data.length), vint(4), vint(e.data.length), vint(0x20), u32(crc32(e.data)), vint(0), vint(0), vint(name.length), name]), e.data);
  }
  out.push(header([vint(5), vint(0), vint(0)]));
  return Buffer.concat(out);
}

/**
 * MOBI com as imagens como registros. dual: repete as imagens, como o arquivo "duplo" (MOBI antigo
 * + KF8) que os conversores geram.
 */
function mobiOf(images, { dual = false, text = 'Texto do livro. '.repeat(40), cover = null } = {}) {
  // cover: qual imagem é a capa (0 = a primeira), dito nos dados extras do cabeçalho (EXTH, item 201)
  const exth = cover == null ? Buffer.alloc(0) : Buffer.concat([Buffer.from('EXTH'), u32be(24), u32be(1), u32be(201), u32be(12), u32be(cover)]);
  const rec0 = Buffer.concat([Buffer.alloc(16 + 232), exth]);
  if (cover != null) rec0.writeUInt32BE(0x40, 128);
  rec0.writeUInt16BE(1, 0);
  rec0.writeUInt32BE(text.length, 4);
  rec0.writeUInt16BE(1, 8);
  rec0.writeUInt16BE(4096, 10);
  rec0.write('MOBI', 16, 'latin1');
  rec0.writeUInt32BE(232, 20);
  rec0.writeUInt32BE(2, 24);
  rec0.writeUInt32BE(65001, 28);
  rec0.writeUInt32BE(2, 108); // o primeiro registro de imagem
  const records = [rec0, Buffer.from(text, 'latin1'), ...images, ...(dual ? [Buffer.from('BOUNDARY'), ...images] : []), Buffer.from('FLIS\0\0\0\x08'), Buffer.from([0xe9, 0x8e, 0x0d, 0x0a])];
  const head = Buffer.alloc(78);
  head.write('Alexandria_teste', 0, 'latin1');
  head.write('BOOKMOBI', 60, 'latin1');
  head.writeUInt16BE(records.length, 76);
  let offset = 78 + records.length * 8 + 2;
  const list = records.map((r, i) => { const b = Buffer.concat([u32be(offset), u32be(i * 2)]); offset += r.length; return b; });
  return Buffer.concat([head, ...list, Buffer.alloc(2), ...records]);
}

const jpegDims = (buf) => {
  for (let i = 2; i < buf.length - 9;) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), gray: buf[i + 9] === 1 };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return { w: 800, h: 1200, gray: false };
};

/** PDF com uma imagem JPEG por página (de verdade: abre em qualquer leitor). */
function pdfOf(jpegs) {
  const chunks = [];
  const offsets = [];
  let len = 0;
  const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); chunks.push(buf); len += buf.length; };
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const pageId = (i) => 3 + i * 3;
  const obj = (id, body) => { offsets[id] = len; push(`${id} 0 obj\n`); push(body); push('\nendobj\n'); };
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${jpegs.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${jpegs.length} >>`);
  jpegs.forEach((jpg, i) => {
    const { w, h, gray } = jpegDims(jpg);
    const pw = 595;
    const ph = Math.round((595 * h) / w);
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(pageId(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Contents ${pageId(i) + 1} 0 R /Resources << /XObject << /Im0 ${pageId(i) + 2} 0 R >> >> >>`);
    obj(pageId(i) + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    offsets[pageId(i) + 2] = len;
    push(`${pageId(i) + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /${gray ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
    push(jpg);
    push('\nendstream\nendobj\n');
  });
  const total = 3 + jpegs.length * 3;
  const xref = len;
  push(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let id = 1; id < total; id++) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** Uma fonte de trechos em cima de um Buffer, contando os pedidos e os bytes pedidos. */
function sourceOf(buf) {
  const src = { size: buf.length, requests: 0, bytes: 0, fetchChunk: async (offset, limit) => { src.requests++; const part = buf.subarray(offset, Math.min(buf.length, offset + limit)); src.bytes += part.length; return Buffer.from(part); } };
  return src;
}

module.exports = { fakeJpeg, zipOf, rar4Of, rar5Of, mobiOf, pdfOf, sourceOf };
