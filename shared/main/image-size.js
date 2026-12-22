// Largura e altura de uma imagem lidas do começo do arquivo (JPEG, PNG, GIF, WebP e BMP), sem
// decodificar nada. Serve onde não há um conversor de imagens no processo principal: o leitor
// baixa as capas achadas na internet, confere o tamanho por aqui e deixa a conversão para a tela.
'use strict';

const fs = require('fs');
const path = require('path');

/** { width, height, type } ou null se não for uma imagem conhecida. */
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 26) return null;
  // PNG: assinatura, depois o bloco IHDR com largura e altura
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.toString('latin1', 12, 16) === 'IHDR') return ok(buf.readUInt32BE(16), buf.readUInt32BE(20), 'png');
  // GIF
  if (buf.toString('latin1', 0, 3) === 'GIF') return ok(buf.readUInt16LE(6), buf.readUInt16LE(8), 'gif');
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) return ok(Math.abs(buf.readInt32LE(18)), Math.abs(buf.readInt32LE(22)), 'bmp');
  // WebP: RIFF....WEBP e um de três tipos de bloco
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP' && buf.length >= 30) {
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8X') return ok(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3), 'webp');
    if (kind === 'VP8 ') return ok(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff, 'webp');
    if (kind === 'VP8L') { const b = buf.readUInt32LE(21); return ok(1 + (b & 0x3fff), 1 + ((b >> 14) & 0x3fff), 'webp'); }
    return null;
  }
  // JPEG: percorre os blocos até o que traz o tamanho (SOF0…SOF15, menos DHT, JPG e DAC)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5), 'jpeg');
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // sem tamanho
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

function ok(width, height, type) {
  return width > 0 && height > 0 && width <= 65535 && height <= 65535 ? { width, height, type } : null;
}

/**
 * No lugar do conversor (imaging) onde ele não existe: guarda a imagem como veio e informa o
 * tamanho. O nome do arquivo de saída pode terminar em .jpg mesmo sem ser JPEG: quem mostra é o
 * navegador, que reconhece pelo conteúdo, e quem converte para enviar é a tela.
 */
const keepAsIs = {
  async toJpegFile(input, out) {
    const buf = Buffer.isBuffer(input) ? input : await fs.promises.readFile(input);
    const size = imageSize(buf);
    if (!size) return null;
    await fs.promises.mkdir(path.dirname(out), { recursive: true });
    await fs.promises.writeFile(out, buf);
    return { width: size.width, height: size.height };
  },
};

module.exports = { imageSize, keepAsIs };
