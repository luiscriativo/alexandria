// Compactador .zip mínimo (sem dependências): usado para mandar pastas de código e cofres de
// anotações como um anexo só. Arquivos de até 4 GB cada; deflate do próprio Node.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SKIP_DIR = /^(node_modules|\.git|__pycache__|\.venv|venv|\.next|dist|build|\.cache|\.DS_Store)$/i;
const SKIP_FILE = /^(\.ds_store|thumbs\.db|desktop\.ini)$/i;

function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.test(e.name)) listFiles(p, base, out); } else if (e.isFile() && !SKIP_FILE.test(e.name)) out.push({ abs: p, rel: path.relative(base, p).split(path.sep).join('/') });
  }
  return out;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * Compacta `dir` em `output`. A pasta vira a raiz do zip (com o nome dela), a menos que
 * withRoot = false (o conteúdo fica direto na raiz, como nos arquivos do Office).
 * onProgress({ fraction }) ; signal cancela. Devolve { files, bytes }.
 */
async function zipFolder(dir, output, { onProgress, signal, withRoot = true, files: only = null } = {}) {
  // only: lista de caminhos absolutos dentro de dir (compactar só alguns arquivos)
  const files = only ? only.map((abs) => ({ abs, rel: path.relative(dir, abs).split(path.sep).join('/') })) : listFiles(dir);
  const rootName = path.basename(dir);
  const total = files.reduce((n, f) => n + fs.statSync(f.abs).size, 0) || 1;
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const fd = fs.openSync(output, 'w');
  const central = [];
  let offset = 0;
  let done = 0;
  const write = (buf) => { fs.writeSync(fd, buf); offset += buf.length; };
  try {
    for (const f of files) {
      if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
      const st = fs.statSync(f.abs);
      if (st.size >= 0xffffffff) throw Object.assign(new Error(`O arquivo ${f.rel} passa de 4 GB e não cabe no .zip.`), { friendly: true });
      const data = fs.readFileSync(f.abs);
      const crc = zlib.crc32(data) >>> 0;
      const deflated = zlib.deflateRawSync(data, { level: 6 });
      const useDeflate = deflated.length < data.length;
      const body = useDeflate ? deflated : data;
      const name = Buffer.from(withRoot ? `${rootName}/${f.rel}` : f.rel, 'utf8');
      const { time, date } = dosTime(st.mtime);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6); // nomes em UTF-8
      local.writeUInt16LE(useDeflate ? 8 : 0, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      const at = offset;
      write(local);
      write(name);
      write(body);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(20, 4);
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(useDeflate ? 8 : 0, 10);
      cen.writeUInt16LE(time, 12);
      cen.writeUInt16LE(date, 14);
      cen.writeUInt32LE(crc, 16);
      cen.writeUInt32LE(body.length, 20);
      cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(name.length, 28);
      cen.writeUInt32LE(at, 42);
      central.push(Buffer.concat([cen, name]));
      if (offset >= 0xffffffff) throw Object.assign(new Error('A pasta passa de 4 GB e não cabe num .zip simples.'), { friendly: true });
      done += st.size;
      onProgress?.({ fraction: done / total });
      await new Promise((r) => setImmediate(r)); // não trava o app em pastas grandes
    }
    const cdStart = offset;
    for (const c of central) write(c);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - cdStart, 12);
    end.writeUInt32LE(cdStart, 16);
    write(end);
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(output, { force: true });
    throw err;
  }
  fs.closeSync(fd);
  return { files: files.length, bytes: offset };
}

/**
 * Um .zip escrito arquivo a arquivo (para montar um CBZ com as páginas na ordem, sem precisar de
 * todas numa pasta antes). As entradas vão só guardadas, sem compactar: imagem já é compactada.
 *   const zip = createZip(saida); zip.add('0001.jpg', buffer); …; zip.finish() → { files, bytes }
 * Se algo der errado no meio, zip.abort() fecha e apaga o arquivo pela metade.
 */
function createZip(output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const fd = fs.openSync(output, 'w');
  const central = [];
  // Data fixa: o mesmo conteúdo dá sempre o mesmo arquivo, byte a byte (a importação reconhece
  // pelo conteúdo um arquivo que já entrou, mesmo convertido de novo)
  const { time, date } = dosTime(new Date(2000, 0, 1));
  let offset = 0;
  let open = true;
  const write = (buf) => { fs.writeSync(fd, buf); offset += buf.length; };
  const tooBig = () => Object.assign(new Error('O arquivo passa de 4 GB e não cabe num CBZ.'), { friendly: true });
  return {
    add(name, data) {
      if (data.length >= 0xffffffff || offset + data.length >= 0xffffffff || central.length >= 0xfffe) throw tooBig();
      const nameBuf = Buffer.from(name, 'utf8');
      const crc = zlib.crc32(data) >>> 0;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(0, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      const at = offset;
      write(local);
      write(nameBuf);
      write(data);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(20, 4);
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(0, 10);
      cen.writeUInt16LE(time, 12);
      cen.writeUInt16LE(date, 14);
      cen.writeUInt32LE(crc, 16);
      cen.writeUInt32LE(data.length, 20);
      cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE(at, 42);
      central.push(Buffer.concat([cen, nameBuf]));
    },
    finish() {
      const cdStart = offset;
      for (const c of central) write(c);
      if (offset >= 0xffffffff) { this.abort(); throw tooBig(); }
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(central.length, 8);
      end.writeUInt16LE(central.length, 10);
      end.writeUInt32LE(offset - cdStart, 12);
      end.writeUInt32LE(cdStart, 16);
      write(end);
      fs.closeSync(fd);
      open = false;
      return { files: central.length, bytes: offset };
    },
    abort() {
      if (open) { try { fs.closeSync(fd); } catch { /* já fechado */ } open = false; }
      fs.rmSync(output, { force: true });
    },
  };
}

module.exports = { zipFolder, listFiles, createZip };
