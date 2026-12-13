// Conserto de ZIP com o final estragado (EPUB é um ZIP).
//
// Um ZIP guarda cada arquivo de dentro em sequência, do começo, e no fim um índice. O Alexandria
// (importação e leitor) abre pelo índice. Há arquivos em que o conteúdo está inteiro e só o
// índice não serve: sobrou lixo depois do fim, ou o índice aponta para o lugar errado. Programas
// mais tolerantes abrem esses arquivos lendo do começo; aqui fazemos o mesmo uma vez e
// regravamos o arquivo com um índice novo.
//
// Só conserta quando dá para provar que nada se perdeu: cada arquivo de dentro descomprime e
// confere com a soma de verificação dele, e a sequência termina onde o índice antigo começava
// (ou seja, a lista de arquivos estava completa). Arquivo cortado no meio não tem conserto.
'use strict';

const fs = require('fs');
const zlib = require('zlib');

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DESCRIPTOR = 0x08074b50;
const MAX_BYTES = 400 * 1024 * 1024;

let table = null;
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Lê o ZIP pelo conteúdo, do começo. Devolve { ok: true, entries: [{ name, flags, method, time,
 * date, crc, size, data }] } ou { ok: false, reason } — reason: 'not-zip', 'truncated' (cortado
 * ou com um arquivo de dentro estragado), 'unsupported' (com senha, grande demais).
 */
function scanZip(buf) {
  if (buf.length < 30 || buf.readUInt32LE(0) !== LOCAL) return { ok: false, reason: 'not-zip' };
  const entries = [];
  let p = 0;
  while (p + 4 <= buf.length && buf.readUInt32LE(p) === LOCAL) {
    if (p + 30 > buf.length) return { ok: false, reason: 'truncated' };
    const flags = buf.readUInt16LE(p + 6);
    const method = buf.readUInt16LE(p + 8);
    const time = buf.readUInt16LE(p + 10);
    const date = buf.readUInt16LE(p + 12);
    let crc = buf.readUInt32LE(p + 14);
    let csize = buf.readUInt32LE(p + 18);
    let size = buf.readUInt32LE(p + 22);
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    const start = p + 30 + nameLen + extraLen;
    if (flags & 1) return { ok: false, reason: 'unsupported' }; // com senha
    if (method !== 0 && method !== 8) return { ok: false, reason: 'unsupported' };
    if (csize === 0xffffffff || size === 0xffffffff) return { ok: false, reason: 'unsupported' }; // ZIP64
    if (start > buf.length) return { ok: false, reason: 'truncated' };
    const name = buf.subarray(p + 30, p + 30 + nameLen);
    let raw; let next;
    if (flags & 8) {
      // Os tamanhos vêm depois dos dados: descomprimir diz onde os dados terminam
      if (method !== 8) return { ok: false, reason: 'unsupported' };
      let r;
      try { r = zlib.inflateRawSync(buf.subarray(start), { info: true }); } catch { return { ok: false, reason: 'truncated' }; }
      raw = r.buffer; csize = r.engine.bytesWritten; next = start + csize;
      if (next + 4 > buf.length) return { ok: false, reason: 'truncated' };
      const signed = buf.readUInt32LE(next) === DESCRIPTOR;
      const at = next + (signed ? 4 : 0);
      if (at + 12 > buf.length) return { ok: false, reason: 'truncated' };
      crc = buf.readUInt32LE(at); size = buf.readUInt32LE(at + 8);
      next = at + 12;
    } else {
      if (start + csize > buf.length) return { ok: false, reason: 'truncated' };
      const data = buf.subarray(start, start + csize);
      try { raw = method === 0 ? data : zlib.inflateRawSync(data); } catch { return { ok: false, reason: 'truncated' }; }
      next = start + csize;
    }
    if (raw.length !== size || crc32(raw) !== (crc >>> 0)) return { ok: false, reason: 'truncated' };
    entries.push({ name, flags: flags & ~8, method, time, date, crc: crc >>> 0, size, data: buf.subarray(start, start + csize) });
    p = next;
  }
  // A lista só estava completa se depois do último arquivo vinha o índice antigo
  if (!entries.length || p + 4 > buf.length) return { ok: false, reason: 'truncated' };
  const sig = buf.readUInt32LE(p);
  if (sig !== CENTRAL && sig !== END) return { ok: false, reason: 'truncated' };
  if (entries.length > 0xfffe) return { ok: false, reason: 'unsupported' };
  return { ok: true, entries };
}

/** Monta um ZIP novo com as mesmas entradas (dados comprimidos como estavam) e um índice certo. */
function buildZip(entries) {
  const parts = []; const central = [];
  let offset = 0;
  for (const e of entries) {
    const head = Buffer.alloc(30);
    head.writeUInt32LE(LOCAL, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(e.flags, 6); head.writeUInt16LE(e.method, 8);
    head.writeUInt16LE(e.time, 10); head.writeUInt16LE(e.date, 12); head.writeUInt32LE(e.crc, 14);
    head.writeUInt32LE(e.data.length, 18); head.writeUInt32LE(e.size, 22); head.writeUInt16LE(e.name.length, 26); head.writeUInt16LE(0, 28);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(CENTRAL, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(e.flags, 8); dir.writeUInt16LE(e.method, 10);
    dir.writeUInt16LE(e.time, 12); dir.writeUInt16LE(e.date, 14); dir.writeUInt32LE(e.crc, 16);
    dir.writeUInt32LE(e.data.length, 20); dir.writeUInt32LE(e.size, 24); dir.writeUInt16LE(e.name.length, 28);
    dir.writeUInt32LE(offset, 42);
    parts.push(head, e.name, e.data);
    central.push(dir, e.name);
    offset += 30 + e.name.length + e.data.length;
  }
  const dirSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dirSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

/**
 * Conserta o arquivo no lugar, se o conteúdo estiver inteiro. Grava ao lado e só então troca,
 * para uma falha no meio não piorar o arquivo. `require`: nomes que precisam existir dentro
 * (ex.: 'META-INF/container.xml' para um EPUB).
 * Devolve { ok: true, entries } ou { ok: false, reason } — reason como em scanZip, mais
 * 'missing' (falta um dos nomes exigidos) e 'write' (não deu para gravar na pasta).
 */
function repairZipFile(file, { require: needed = [] } = {}) {
  let buf;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return { ok: false, reason: 'unsupported' };
    buf = fs.readFileSync(file);
  } catch { return { ok: false, reason: 'write' }; }
  const scan = scanZip(buf);
  if (!scan.ok) return scan;
  const names = new Set(scan.entries.map((e) => e.name.toString('utf8').replace(/\\/g, '/').toLowerCase()));
  if (needed.some((n) => !names.has(n.toLowerCase()))) return { ok: false, reason: 'missing' };
  const fixed = buildZip(scan.entries);
  const tmp = `${file}.consertando`;
  try {
    fs.writeFileSync(tmp, fixed);
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nada a limpar */ }
    return { ok: false, reason: 'write' };
  }
  return { ok: true, entries: scan.entries.length };
}

module.exports = { scanZip, buildZip, repairZipFile };
