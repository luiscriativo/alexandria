// O que o começo de uma imagem diz sobre a qualidade dela, sem decodificar nada: tamanho em
// pixels, formato e, no JPEG, com quanta compressão foi salva (a tabela de quantização fica no
// cabeçalho) e se as cores foram reduzidas. Basta o primeiro pedaço do arquivo.
//
// É a parte barata da medição de qualidade das Fontes do Telegram: lê-se só o início de algumas
// páginas, direto da fonte, sem baixar a obra.
'use strict';

const { imageSize } = require('./image-size');

// Tabela de luminância do padrão JPEG (qualidade 50). As tabelas de um arquivo são esta,
// multiplicada por um fator que depende da "qualidade" escolhida ao salvar.
const STD_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const STD_SUM = STD_LUMA.reduce((a, b) => a + b, 0);

/** A "qualidade" (1 a 100) que gera uma tabela com esta soma: a conta inversa da que os programas fazem ao salvar. */
function qualityOfTable(table) {
  const scale = (table.reduce((a, b) => a + b, 0) / STD_SUM) * 100;
  const q = scale <= 100 ? (200 - scale) / 2 : 5000 / scale;
  return Math.max(1, Math.min(100, Math.round(q)));
}

/**
 * Lê os blocos do JPEG até o começo dos dados da imagem.
 * → { quality, sub, gray, progressive } (o que foi achado) e `complete` (chegou ao fim do cabeçalho).
 */
function jpegHeader(buf) {
  const tables = new Map(); // número da tabela → 64 valores
  const out = { quality: null, sub: null, gray: false, progressive: false, complete: false };
  let lumaTable = 0;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // sem tamanho
    const len = buf.readUInt16BE(i + 2);
    const end = i + 2 + len;
    if (m === 0xdb && end <= buf.length) {
      // Um bloco pode trazer várias tabelas: 1 byte (precisão e número) e 64 valores de 1 ou 2 bytes
      for (let p = i + 4; p < end;) {
        const wide = buf[p] >> 4;
        const id = buf[p] & 15;
        const size = wide ? 128 : 64;
        if (p + 1 + size > end) break;
        const t = new Array(64);
        for (let k = 0; k < 64; k++) t[k] = wide ? buf.readUInt16BE(p + 1 + k * 2) : buf[p + 1 + k];
        tables.set(id, t);
        p += 1 + size;
      }
    } else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && end <= buf.length) {
      out.progressive = m === 0xc2 || m === 0xca;
      const n = buf[i + 9];
      out.gray = n === 1;
      if (n >= 1 && i + 10 + n * 3 <= buf.length) {
        const hv = buf[i + 11];
        lumaTable = buf[i + 12];
        const key = `${hv >> 4}x${hv & 15}`;
        out.sub = n === 1 ? 'gray' : ({ '1x1': '4:4:4', '2x1': '4:2:2', '2x2': '4:2:0', '1x2': '4:4:0' }[key] || key);
      }
    } else if (m === 0xda) { out.complete = true; break; }
    i = end;
  }
  const t = tables.get(lumaTable) || tables.get(0) || [...tables.values()][0];
  if (t) out.quality = qualityOfTable(t);
  return out;
}

/**
 * O que o começo de uma imagem diz: { type, width, height } e, conforme o formato,
 * quality (JPEG: 1 a 100, aproximada), sub ('4:4:4' | '4:2:2' | '4:2:0' | 'gray'), gray, lossless.
 * `partial: true` quando o pedaço acabou antes do fim do cabeçalho do JPEG (falta ler mais).
 * null se não for uma imagem conhecida ou se o tamanho ainda não apareceu no pedaço.
 */
function probeImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 26) return null;
  const size = imageSize(buf);
  if (!size) return null;
  const out = { type: size.type, width: size.width, height: size.height };
  if (size.type === 'jpeg') {
    const j = jpegHeader(buf);
    if (j.quality != null) out.quality = j.quality;
    if (j.sub) out.sub = j.sub;
    out.gray = j.gray;
    out.lossless = false;
    if (!j.complete) out.partial = true;
  } else if (size.type === 'png') {
    const color = buf[25];
    out.gray = color === 0 || color === 4;
    out.lossless = true;
  } else if (size.type === 'webp') {
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8L') out.lossless = true;
    else if (kind === 'VP8 ') out.lossless = false;
  } else if (size.type === 'gif' || size.type === 'bmp') out.lossless = true;
  return out;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Onde começa a primeira imagem (JPEG ou PNG) dentro de um pedaço qualquer de um arquivo, a
 * partir de `from`; -1 se não houver. Serve para achar páginas guardadas sem compressão dentro
 * de um arquivo que não tem índice (CBR).
 */
function findImage(buf, from = 0) {
  for (let i = Math.max(0, from); i + 4 <= buf.length; i++) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
      const m = buf[i + 3];
      if (m === 0xe0 || m === 0xe1 || m === 0xe2 || m === 0xdb || m === 0xee || m === 0xfe || m === 0xed) return i;
    } else if (buf[i] === 0x89 && i + 8 <= buf.length && buf.compare(PNG_SIG, 0, 8, i, i + 8) === 0) return i;
  }
  return -1;
}

module.exports = { probeImage, findImage, qualityOfTable };
