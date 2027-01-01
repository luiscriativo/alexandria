// Imagens e PDFs no servidor, sem navegador: a mesma interface do imaging.js do Admin (que
// usa uma janela escondida do Electron), para a importação funcionar igual nos dois.
//
//  - Imagens (JPEG, PNG, WebP, AVIF, GIF, TIFF): sharp. O que o sharp não abre (BMP) tenta o
//    desenho em canvas. Tudo sai como JPEG, com o maior lado limitado.
//  - PDF: PDF.js lendo o arquivo por trechos (um PDF de 500 MB não vai inteiro para a
//    memória) e desenhando a primeira página num canvas para servir de capa (ou as primeiras,
//    para você escolher qual é a capa).
//
// Uma tarefa por vez: o servidor costuma ter pouca memória e as imagens podem ser grandes.
'use strict';

const fs = require('fs');
const path = require('path');

const { pageMetrics, grayOfRgba } = require('./shared/image-quality');

const TIMEOUT_MS = 90 * 1000;
const METRICS_MAX_PIXELS = 40 * 1000 * 1000; // acima disso a página não é medida pelos pixels (memória do servidor)
const RANGE = 256 * 1024;

let sharpLib = null;
function sharp() {
  if (!sharpLib) {
    sharpLib = require('sharp');
    sharpLib.cache(false); // sem guardar imagens decodificadas entre uma capa e outra
    sharpLib.concurrency(2);
  }
  return sharpLib;
}

class Imaging {
  constructor() {
    this.chain = Promise.resolve();
    this.pdfjs = null;
    this.pdfjsBase = null;
  }

  /** Uma tarefa por vez, com tempo limite (um arquivo estragado não pode travar a fila). */
  _run(fn) {
    const job = this.chain.then(() => {
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('A leitura da imagem demorou demais.'), { friendly: true })), TIMEOUT_MS); });
      return Promise.race([fn(), timeout]).finally(() => clearTimeout(timer));
    });
    this.chain = job.catch(() => {});
    return job;
  }

  async _canvasJpeg(input, maxSide, quality) {
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const img = await loadImage(Buffer.isBuffer(input) ? input : fs.readFileSync(input));
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return { buffer: canvas.toBuffer('image/jpeg', Math.round(quality * 100)), width: w, height: h };
  }

  /**
   * Imagem (caminho ou Buffer) → JPEG com o maior lado em até maxSide. Devolve
   * { buffer, width, height } ou null se não for uma imagem que dê para abrir.
   */
  toJpeg(input, { maxSide = 1400, quality = 0.86 } = {}) {
    return this._run(async () => {
      try {
        // rotate(): respeita a orientação da foto; flatten(): PNG transparente não fica preto no JPEG
        const r = await sharp()(input, { failOn: 'none', limitInputPixels: 400e6 })
          .rotate()
          .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: Math.round(quality * 100) })
          .toBuffer({ resolveWithObject: true });
        return { buffer: r.data, width: r.info.width, height: r.info.height };
      } catch {
        try { return await this._canvasJpeg(input, maxSide, quality); } catch { return null; }
      }
    });
  }

  /**
   * A imagem reduzida a 9×8 pontos em tons de cinza (72 valores, linha a linha), para comparar
   * capas (shared/cover-compare.js). Caminho ou Buffer; null se não abrir.
   */
  async tinyGray(input) {
    try {
      const r = await sharp()(input, { failOn: 'none', limitInputPixels: 400e6 }).rotate().flatten({ background: '#ffffff' }).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
      if (r.info.width !== 9 || r.info.height !== 8) return null;
      const ch = r.info.channels;
      const gray = new Uint8Array(72);
      for (let i = 0; i < 72; i++) gray[i] = r.data[i * ch];
      return gray;
    } catch { return null; }
  }

  /**
   * As medidas de detalhe e de blocos de uma página (shared/image-quality.js), para comparar duas
   * versões de uma HQ: { width, height, metrics } (metrics null se a página é grande demais para
   * a memória), ou null se a imagem não abrir.
   */
  imageMetrics(input) {
    return this._run(async () => {
      try {
        const img = sharp()(input, { failOn: 'none', limitInputPixels: 400e6 });
        const meta = await img.metadata();
        if (!meta.width || !meta.height) return null;
        if (meta.width * meta.height > METRICS_MAX_PIXELS) return { width: meta.width, height: meta.height, metrics: null };
        const { data, info } = await img.flatten({ background: '#ffffff' }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
        const gray = info.channels === 1 ? data : Uint8Array.from({ length: info.width * info.height }, (_, i) => data[i * info.channels]);
        return { width: info.width, height: info.height, metrics: pageMetrics(gray, info.width, info.height) };
      } catch { return null; }
    });
  }

  /**
   * Uma página de um PDF do disco: quantas páginas o arquivo tem, o tamanho em pixels das imagens
   * desta página (0 se ela não tem imagem) e quantas letras de texto. index: a página (0 = a
   * primeira; null = a do meio). withImage: desenha a página no tamanho das imagens dela, mede e
   * devolve em JPEG. → { pages, index, w, h, text, image?: { buffer, width, height }, metrics? }
   */
  pdfPage(file, index = null, withImage = false) {
    return this._withPdf(file, async (doc, lib) => {
      const pages = doc.numPages;
      const i = index == null ? Math.floor(pages / 2) : Math.max(0, Math.min(pages - 1, index));
      const page = await doc.getPage(i + 1);
      const vp1 = page.getViewport({ scale: 1 });
      // As imagens pintadas na página (uma só, ou várias tiras): somam-se os pixels de todas
      const ops = await page.getOperatorList();
      const IMG = new Set([lib.OPS.paintImageXObject, lib.OPS.paintInlineImageXObject, lib.OPS.paintImageMaskXObject, lib.OPS.paintImageXObjectRepeat].filter((x) => x != null));
      let pixels = 0;
      for (let k = 0; k < ops.fnArray.length; k++) {
        if (!IMG.has(ops.fnArray[k])) continue;
        const a = ops.argsArray[k] || [];
        const w = typeof a[1] === 'number' ? a[1] : a[0]?.width;
        const h = typeof a[2] === 'number' ? a[2] : a[0]?.height;
        if (w > 0 && h > 0) pixels += w * h;
      }
      const tc = await page.getTextContent().catch(() => ({ items: [] }));
      const text = tc.items.reduce((n, it) => n + (it.str ? it.str.trim().length : 0), 0);
      const ratio = vp1.height / vp1.width;
      const h = pixels ? Math.round(Math.sqrt(pixels * ratio)) : 0;
      const w = h ? Math.round(h / ratio) : 0;
      const out = { pages, index: i, w, h, text };
      if (withImage) {
        // Sem imagem na página (PDF de texto): desenha num tamanho de leitura
        const side = Math.min(4200, Math.max(w, h) || 1800);
        const vp = page.getViewport({ scale: side / Math.max(vp1.width, vp1.height) });
        const cc = doc.canvasFactory.create(Math.max(1, Math.round(vp.width)), Math.max(1, Math.round(vp.height)));
        try {
          cc.context.fillStyle = '#fff';
          cc.context.fillRect(0, 0, cc.canvas.width, cc.canvas.height);
          await page.render({ canvas: cc.canvas, canvasContext: cc.context, viewport: vp, annotationMode: lib.AnnotationMode.DISABLE }).promise;
          const { width, height } = cc.canvas;
          out.metrics = w && width * height <= METRICS_MAX_PIXELS ? pageMetrics(grayOfRgba(cc.context.getImageData(0, 0, width, height).data, width, height), width, height) : null;
          out.image = { buffer: cc.canvas.toBuffer('image/jpeg', 93), width, height };
        } finally { doc.canvasFactory.destroy(cc); }
      }
      return out;
    });
  }

  /** Grava o JPEG em `out`. Devolve { width, height } ou null. */
  async toJpegFile(input, out, opts) {
    const r = await this.toJpeg(input, opts);
    if (!r) return null;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, r.buffer);
    return { width: r.width, height: r.height };
  }

  async _pdfjs() {
    if (!this.pdfjs) {
      this.pdfjsBase = path.dirname(require.resolve('pdfjs-dist/package.json')).replace(/\\/g, '/');
      this.pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    }
    return this.pdfjs;
  }

  /**
   * PDF: { pages, info, textPerPage (média de letras nas primeiras páginas), cover: { buffer,
   * width, height } | null }. A primeira página desenhada vira a capa.
   */
  /** Abre o PDF lendo por trechos, roda fn(doc, lib) e fecha tudo (uma tarefa da fila). */
  _withPdf(file, fn) {
    return this._run(async () => {
      const lib = await this._pdfjs();
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      let closed = false;
      // O PDF.js pede os trechos de que precisa; cada um é lido do disco na hora
      class FileTransport extends lib.PDFDataRangeTransport {
        requestDataRange(begin, end) {
          if (closed) return;
          const buf = Buffer.alloc(Math.max(0, Math.min(end, size) - begin));
          fs.read(fd, buf, 0, buf.length, begin, (err, n) => { if (!err && !closed) this.onDataRange(begin, new Uint8Array(buf.buffer, buf.byteOffset, n)); });
        }
      }
      const base = this.pdfjsBase;
      const task = lib.getDocument({
        range: new FileTransport(size, null), length: size, isEvalSupported: false, enableXfa: false, disableAutoFetch: true, disableStream: true, rangeChunkSize: RANGE,
        cMapUrl: `${base}/cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}/standard_fonts/`, wasmUrl: `${base}/wasm/`, iccUrl: `${base}/iccs/`, verbosity: 0,
      });
      try {
        return await fn(await task.promise, lib);
      } finally {
        closed = true;
        await task.destroy().catch(() => {});
        fs.close(fd, () => {});
      }
    });
  }

  /** Desenha a página n (1…) como JPEG: { buffer, width, height }. */
  async _renderPage(doc, lib, n, maxSide) {
    const page = await doc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: maxSide / Math.max(vp1.width, vp1.height) });
    const cc = doc.canvasFactory.create(Math.max(1, Math.round(vp.width)), Math.max(1, Math.round(vp.height)));
    try {
      cc.context.fillStyle = '#fff';
      cc.context.fillRect(0, 0, cc.canvas.width, cc.canvas.height);
      await page.render({ canvas: cc.canvas, canvasContext: cc.context, viewport: vp, annotationMode: lib.AnnotationMode.DISABLE }).promise;
      return { buffer: cc.canvas.toBuffer('image/jpeg', 86), width: cc.canvas.width, height: cc.canvas.height };
    } finally { doc.canvasFactory.destroy(cc); }
  }

  /**
   * As primeiras páginas desenhadas (para escolher a capa quando ela não é a página 1):
   * [{ page, buffer, width, height }]. Uma página que não desenha fica de fora.
   */
  pdfPages(file, { count = 6, maxSide = 1400 } = {}) {
    return this._withPdf(file, async (doc, lib) => {
      const out = [];
      for (let n = 1; n <= Math.min(count, doc.numPages); n++) {
        try { out.push({ page: n, ...(await this._renderPage(doc, lib, n, maxSide)) }); } catch { /* página estragada */ }
      }
      return out;
    });
  }

  pdfInfo(file, { cover = true, maxSide = 1400, samplePages = 4 } = {}) {
    return this._withPdf(file, async (doc, lib) => {
      const meta = await doc.getMetadata().catch(() => null);
      const info = {};
      for (const k of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer']) if (meta?.info?.[k]) info[k] = String(meta.info[k]);
      // Letras por página nas primeiras páginas (pula a capa): pouca letra = HQ/revista escaneada
      let chars = 0;
      let sampled = 0;
      for (let i = Math.min(2, doc.numPages); i <= Math.min(doc.numPages, samplePages + 1); i++) {
        const page = await doc.getPage(i);
        const tc = await page.getTextContent();
        chars += tc.items.reduce((n, it) => n + (it.str ? it.str.trim().length : 0), 0);
        sampled++;
      }
      let coverOut = null;
      if (cover) {
        try { coverOut = await this._renderPage(doc, lib, 1, maxSide); } catch { coverOut = null; } // a obra entra mesmo sem a capa desenhada
      }
      return { pages: doc.numPages, info, textPerPage: sampled ? Math.round(chars / sampled) : 0, cover: coverOut };
    });
  }

  destroy() { /* nada aberto entre uma tarefa e outra */ }
}

module.exports = { Imaging };
