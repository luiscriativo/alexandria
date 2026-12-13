// Lista de arquivos de dentro de um .torrent, só para mostrar: nada é baixado nem gravado, e os
// nomes nunca são usados como caminho no disco.
'use strict';

const MAX_BYTES = 30 * 1024 * 1024;
const MAX_DEPTH = 60;
const MAX_FILES = 50000;

class TorrentFileError extends Error { constructor(m) { super(m); this.friendly = true; } }

/** Bencode → valores. Textos ficam como Buffer; as chaves dos dicionários, como texto. */
function bdecode(buf) {
  let i = 0;
  const fail = () => { throw new TorrentFileError('Não consegui ler este .torrent.'); };
  const until = (ch) => { const e = buf.indexOf(ch, i); if (e < 0 || e - i > 25) fail(); const s = buf.toString('latin1', i, e); i = e + 1; return s; };
  const bytes = () => { const n = until(0x3a); if (!/^\d{1,9}$/.test(n)) fail(); const len = Number(n); if (i + len > buf.length) fail(); const b = buf.subarray(i, i + len); i += len; return b; };
  const value = (depth) => {
    if (depth > MAX_DEPTH || i >= buf.length) fail();
    const c = buf[i];
    if (c === 0x69) { i++; const n = until(0x65); if (!/^-?\d+$/.test(n)) fail(); return Number(n); }
    if (c === 0x6c) { i++; const l = []; while (buf[i] !== 0x65) l.push(value(depth + 1)); i++; return l; }
    if (c === 0x64) { i++; const d = new Map(); while (buf[i] !== 0x65) { const k = bytes().toString('utf8'); d.set(k, value(depth + 1)); } i++; return d; }
    return bytes();
  };
  return value(0);
}

// Sem caracteres de controle nem os que invertem a direção do texto (disfarçam a extensão)
const text = (b) => (Buffer.isBuffer(b) ? b.toString('utf8') : '').replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, '').replace(/[\\/]/g, '_').slice(0, 300);

/** { name, files: [{ name: "Pasta/Aula.mp4", size }], count, size } */
function torrentFiles(buf) {
  if (!Buffer.isBuffer(buf) || buf.length > MAX_BYTES || buf[0] !== 0x64) throw new TorrentFileError('Não consegui ler este .torrent.');
  const root = bdecode(buf);
  const info = root instanceof Map ? root.get('info') : null;
  if (!(info instanceof Map)) throw new TorrentFileError('Não consegui ler este .torrent.');
  const name = text(info.get('name.utf-8') || info.get('name'));
  const out = { name, files: [], count: 0, size: 0 };
  const add = (parts, length) => {
    const size = Number.isFinite(length) && length > 0 ? length : 0;
    out.count++;
    out.size += size;
    if (out.files.length < MAX_FILES) out.files.push({ name: parts.filter(Boolean).join('/'), size });
  };
  const list = info.get('files');
  if (Array.isArray(list)) {
    for (const f of list) {
      if (!(f instanceof Map)) continue;
      const path = f.get('path.utf-8') || f.get('path');
      const parts = (Array.isArray(path) ? path : []).map(text);
      if (!parts.length || /p/.test(text(f.get('attr'))) || parts[0] === '.pad') continue; // preenchimento, não é arquivo
      add(parts, f.get('length'));
    }
  } else if (info.get('file tree') instanceof Map) { // formato novo (v2)
    const walk = (node, parts, depth) => {
      if (depth > MAX_DEPTH) return;
      for (const [k, v] of node) {
        if (!(v instanceof Map)) continue;
        if (k === '') { add(parts, v.get('length')); continue; }
        walk(v, [...parts, text(Buffer.from(k))], depth + 1);
      }
    };
    walk(info.get('file tree'), [], 0);
  } else add([name], info.get('length'));
  return out;
}

module.exports = { torrentFiles, bdecode };
