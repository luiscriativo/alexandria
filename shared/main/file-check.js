// Conferir se o arquivo de uma obra abre — a varredura do acervo.
//
// O caso que motivou: um EPUB cujo download parou no meio entra no acervo e só mostra o problema
// quando alguém tenta ler ("End of central directory not found"). A varredura acha esses
// arquivos sem abrir obra por obra.
//
//  - checkLocal(arquivo, formato): com o arquivo no disco (o original no computador, ou o
//    acervo no HD do servidor). Abre de verdade o índice do arquivo.
//  - checkTail({ formato, tamanho, fim }): só com os últimos bytes do arquivo, para conferir o
//    que está no canal do Telegram sem baixar o livro inteiro. EPUB e CBZ são ZIPs, e o índice
//    de um ZIP fica no fim: se o fim não tem o índice, o arquivo está cortado.
//
// As duas devolvem { ok: true } | { ok: false, reason } | { ok: true, unchecked: true } (formato
// que não dá para conferir assim).
'use strict';

const fs = require('fs');
const archive = require('./archive');
const { isImageName } = require('./formats');

/** Quantos bytes do fim bastam para conferir um arquivo do canal. */
const TAIL_BYTES = 256 * 1024;
const BROKEN = 'O arquivo está corrompido ou incompleto (o download pode ter parado no meio).';
const NO_INDEX = 'Não é um EPUB válido: falta o índice do livro (META-INF/container.xml).';
const NO_PAGES = 'Nenhuma página (imagem) dentro do arquivo.';
const ZIP_FORMATS = new Set(['epub', 'cbz']);
const bad = (reason) => ({ ok: false, reason });

async function readPart(file, start, length) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fd.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally { await fd.close(); }
}

/** Confere o arquivo no disco. */
async function checkLocal(file, format) {
  let size;
  try { size = (await fs.promises.stat(file)).size; } catch { return bad('O arquivo não foi encontrado.'); }
  if (!size) return bad('O arquivo está vazio.');
  if (ZIP_FORMATS.has(format)) {
    let entries;
    try { entries = await archive.listEntries(file, 'cbz'); } catch (err) { return bad(archive.archiveError(err) || BROKEN); }
    const names = entries.map((e) => String(e.name).replace(/\\/g, '/'));
    if (format === 'epub' && !names.some((n) => /^META-INF\/container\.xml$/i.test(n))) return bad(NO_INDEX);
    if (format === 'cbz' && !names.some((n) => isImageName(n))) return bad(NO_PAGES);
    return { ok: true };
  }
  if (format === 'pdf') {
    const head = await readPart(file, 0, 1024);
    const tail = await readPart(file, Math.max(0, size - 2048), 2048);
    return checkPdf(head, tail);
  }
  if (['cbr', 'cb7', 'cbt'].includes(format)) {
    try {
      const listing = await archive.listPages(file, format);
      return listing.pages.length ? { ok: true } : bad(NO_PAGES);
    } catch (err) { return bad(archive.archiveError(err) || BROKEN); }
  }
  return { ok: true, unchecked: true };
}

function checkPdf(head, tail) {
  if (head && head.length && !head.subarray(0, 1024).includes('%PDF-')) return bad('Não é um PDF válido (o começo do arquivo não é de um PDF).');
  if (tail && tail.length && !tail.includes('%%EOF')) return bad('O PDF está incompleto: o fim do arquivo não está lá (o download pode ter parado no meio).');
  return { ok: true };
}

/**
 * Confere só pelo fim do arquivo. tail: os últimos bytes (até TAIL_BYTES); size: o tamanho do
 * arquivo inteiro.
 */
function checkTail({ format, size, tail }) {
  if (!size) return bad('O arquivo está vazio.');
  if (!tail || !tail.length) return { ok: true, unchecked: true };
  if (format === 'pdf') return checkPdf(null, tail);
  if (!ZIP_FORMATS.has(format)) return { ok: true, unchecked: true };
  // O fim de um ZIP: o registro "fim do diretório central" (PK\x05\x06), nos últimos 22 a 65.557 bytes
  let at = -1;
  for (let i = tail.length - 22; i >= Math.max(0, tail.length - 65557); i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { at = i; break; }
  }
  if (at < 0) return bad(BROKEN);
  const cdSize = tail.readUInt32LE(at + 12);
  const cdOffset = tail.readUInt32LE(at + 16);
  const zip64 = cdSize === 0xffffffff || cdOffset === 0xffffffff;
  // O índice tem de caber no arquivo: num arquivo emendado ou cortado no começo, não cabe
  const eocdPos = size - tail.length + at;
  if (!zip64 && cdOffset + cdSize > eocdPos) return bad(BROKEN);
  // Com o índice inteiro dentro do trecho lido, dá para ver o que há no arquivo
  const cdStart = zip64 ? -1 : cdOffset - (size - tail.length);
  if (cdStart >= 0) {
    const names = [];
    let p = cdStart;
    while (p + 46 <= at && tail.readUInt32LE(p) === 0x02014b50) {
      const nameLen = tail.readUInt16LE(p + 28);
      const extraLen = tail.readUInt16LE(p + 30);
      const commentLen = tail.readUInt16LE(p + 32);
      names.push(tail.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/'));
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (!names.length) return bad(BROKEN);
    if (format === 'epub' && !names.some((n) => /^META-INF\/container\.xml$/i.test(n))) return bad(NO_INDEX);
    if (format === 'cbz' && !names.some((n) => isImageName(n))) return bad(NO_PAGES);
  }
  return { ok: true };
}

module.exports = { checkLocal, checkTail, TAIL_BYTES };
