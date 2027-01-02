// Formatos de HQs e livros: extensões aceitas, tipo MIME e detecção pelo conteúdo.
//
// HQs antigas circulam com a extensão trocada com frequência (um ".cbr" que é ZIP, um
// ".cbz" que é RAR, um EPUB salvo como ".zip"). Por isso o formato real vem dos primeiros
// bytes do arquivo; a extensão só desempata.
'use strict';

const fs = require('fs');
const path = require('path');

/** Formatos guardados no catálogo. */
const FORMATS = ['pdf', 'epub', 'mobi', 'azw3', 'fb2', 'cbz', 'cbr', 'cb7', 'cbt'];
/** Formatos de HQ (arquivo compactado com as páginas em imagens). */
const COMIC_FORMATS = new Set(['cbz', 'cbr', 'cb7', 'cbt']);
/** Formatos de livro com texto que se ajusta à tela (EPUB e parecidos). */
const REFLOW_FORMATS = new Set(['epub', 'mobi', 'azw3', 'fb2']);

/** Extensão → formato provável (antes de olhar o conteúdo). */
const EXT_FORMAT = {
  pdf: 'pdf', epub: 'epub', mobi: 'mobi', prc: 'mobi', azw: 'azw3', azw3: 'azw3', kf8: 'azw3', fb2: 'fb2',
  cbz: 'cbz', zip: 'cbz', cbr: 'cbr', rar: 'cbr', cb7: 'cb7', '7z': 'cb7', cbt: 'cbt', tar: 'cbt',
};

const MIME = {
  pdf: 'application/pdf',
  epub: 'application/epub+zip',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  fb2: 'application/x-fictionbook+xml',
  cbz: 'application/vnd.comicbook+zip',
  cbr: 'application/vnd.comicbook-rar',
  cb7: 'application/x-cb7',
  cbt: 'application/x-cbt',
};

const FORMAT_LABEL = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'jfif']);

const extOf = (name) => path.extname(String(name || '')).slice(1).toLowerCase();
const isImageName = (name) => IMAGE_EXT.has(extOf(name));
/** Arquivos que o importador aceita (pelo nome). */
const isSupportedName = (name) => !!EXT_FORMAT[extOf(name)];

/**
 * Formato pelo conteúdo (primeiros bytes). Devolve um dos FORMATS ou null quando não
 * reconhece. `hintExt` desempata (ex.: MOBI × AZW3 têm a mesma assinatura).
 */
function sniff(head, hintExt = '') {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  const ascii = (from, len) => b.subarray(from, from + len).toString('latin1');
  if (ascii(0, 5) === '%PDF-') return 'pdf';
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) {
    // EPUB: o primeiro item do ZIP é "mimetype" com o texto application/epub+zip
    if (ascii(30, 8) === 'mimetype' && ascii(38, 20).includes('application/epub+zip')) return 'epub';
    if (hintExt === 'epub') return 'epub';
    return 'cbz';
  }
  if (ascii(0, 4) === 'Rar!') return 'cbr';
  if (b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf && b[4] === 0x27 && b[5] === 0x1c) return 'cb7';
  if (ascii(257, 5) === 'ustar') return 'cbt';
  // %PDF pode vir depois de lixo no começo (até 1 KB, como os leitores de PDF aceitam). Só depois
  // de descartar os compactados: um .zip ou .rar com um PDF guardado dentro também tem "%PDF" no
  // primeiro KB, e era tomado por PDF
  if (b.indexOf('%PDF-', 0, 'latin1') > 0 && b.indexOf('%PDF-', 0, 'latin1') < 1024) return 'pdf';
  if (ascii(60, 8) === 'BOOKMOBI' || ascii(60, 8) === 'TEXtREAd') return hintExt === 'azw3' || hintExt === 'azw' || hintExt === 'kf8' ? 'azw3' : 'mobi';
  const text = ascii(0, 400).replace(/^﻿|^ï»¿/, '');
  if (/<FictionBook\b/i.test(text) || (/^\s*<\?xml/.test(text) && hintExt === 'fb2')) return 'fb2';
  return null;
}

/** Formato real de um arquivo do computador (lê só o começo). */
function detectFormat(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1100);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return sniff(buf.subarray(0, n), extOf(file)) || EXT_FORMAT[extOf(file)] || null;
  } finally { fs.closeSync(fd); }
}

/** Tipo da obra que o formato sugere (o PDF fica para a análise das páginas). */
function kindForFormat(format) {
  if (COMIC_FORMATS.has(format)) return 'comic';
  if (REFLOW_FORMATS.has(format)) return 'book';
  return null;
}

/** Nome de arquivo com a extensão certa para o formato (corrige ".cbr" que é ZIP). */
function fileNameFor(base, format) {
  const clean = String(base || 'obra').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150) || 'obra';
  return `${clean}.${format}`;
}

module.exports = {
  FORMATS, COMIC_FORMATS, REFLOW_FORMATS, EXT_FORMAT, MIME, FORMAT_LABEL, IMAGE_EXT,
  extOf, isImageName, isSupportedName, sniff, detectFormat, kindForFormat, fileNameFor,
};
