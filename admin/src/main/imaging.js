// Imagens e PDFs sem programas externos: uma janela escondida do próprio Electron (Chromium)
// decodifica qualquer imagem (JPEG, PNG, WebP, AVIF, GIF, BMP), reduz e devolve JPEG, e usa o
// PDF.js para contar as páginas, ler as informações e desenhar a primeira página como capa.
//
// Os arquivos chegam à janela pelo servidor local (endereço com token), nunca por file://.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, nativeImage } = require('electron');

const PAGE = path.join(__dirname, '..', 'renderer', 'worker', 'worker.html');
const TIMEOUT_MS = 90 * 1000;

class Imaging {
  /**
   * @param {object} o
   * @param {import('./shared/stream-server').StreamServer} o.stream
   * @param {() => string} o.pdfjsBase   endereço da pasta do pdfjs-dist no servidor local
   */
  constructor({ stream, pdfjsBase }) {
    this.stream = stream;
    this.pdfjsBase = pdfjsBase;
    this.win = null;
    this.ready = null;
    this.chain = Promise.resolve();
    this.tmp = null; // pasta na Temp, criada só quando chega uma imagem em memória
    app.once('will-quit', () => this.destroy());
  }

  _window() {
    if (this.win && !this.win.isDestroyed()) return this.ready;
    this.win = new BrowserWindow({
      show: false, width: 400, height: 400, paintWhenInitiallyHidden: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, offscreen: false, backgroundThrottling: false },
    });
    this.win.on('closed', () => { this.win = null; this.ready = null; });
    this.ready = this.win.loadFile(PAGE).then(() => this.win.webContents.executeJavaScript(`window.__init(${JSON.stringify(this.pdfjsBase())})`));
    return this.ready;
  }

  /** Uma tarefa por vez (a janela é uma só e as imagens podem ser grandes). */
  _run(code) {
    const job = this.chain.then(async () => {
      await this._window();
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('A leitura da imagem demorou demais.'), { friendly: true })), TIMEOUT_MS); });
      try {
        return await Promise.race([this.win.webContents.executeJavaScript(code), timeout]);
      } catch (err) {
        // Janela travada ou caiu: recria na próxima
        if (/demorou|destroyed|crashed/i.test(String(err?.message))) { try { this.win?.destroy(); } catch { /* já foi */ } this.win = null; }
        throw err;
      } finally { clearTimeout(timer); }
    });
    this.chain = job.catch(() => {});
    return job;
  }

  _urlFor(input) {
    if (Buffer.isBuffer(input)) {
      this.tmp = this.tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'alexandria-img-'));
      const file = path.join(this.tmp, `${crypto.randomUUID()}.bin`);
      fs.writeFileSync(file, input);
      return { url: this.stream.registerLocal(file, 'application/octet-stream'), cleanup: () => fs.rm(file, { force: true }, () => {}) };
    }
    return { url: this.stream.registerLocal(input, 'application/octet-stream'), cleanup: () => {} };
  }

  /**
   * Imagem (caminho ou Buffer) → JPEG com o maior lado em até maxSide. Devolve
   * { buffer, width, height } ou null se não for uma imagem que o Chromium abra.
   */
  async toJpeg(input, { maxSide = 1400, quality = 0.86 } = {}) {
    const { url, cleanup } = this._urlFor(input);
    try {
      const r = await this._run(`window.__toJpeg(${JSON.stringify(url)}, ${Number(maxSide)}, ${Number(quality)})`);
      return r ? { buffer: Buffer.from(r.data, 'base64'), width: r.width, height: r.height } : null;
    } finally { cleanup(); }
  }

  /**
   * A imagem reduzida a 9×8 pontos em tons de cinza (72 valores, linha a linha), para comparar
   * capas (shared/cover-compare.js). Aceita JPEG ou PNG, em arquivo ou Buffer; null se não abrir.
   * Sem a janela escondida: é o próprio Electron que decodifica e reduz, em milésimos de segundo.
   */
  async tinyGray(input) {
    try {
      const buf = Buffer.isBuffer(input) ? input : await fs.promises.readFile(input);
      const img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) return null;
      const small = img.resize({ width: 9, height: 8, quality: 'best' });
      const { width, height } = small.getSize();
      if (width !== 9 || height !== 8) return null;
      const px = small.toBitmap({ scaleFactor: 1 }); // BGRA
      const gray = new Uint8Array(72);
      for (let i = 0; i < 72; i++) gray[i] = Math.round((px[i * 4 + 2] * 299 + px[i * 4 + 1] * 587 + px[i * 4] * 114) / 1000);
      return gray;
    } catch { return null; }
  }

  /** Grava o JPEG em `out`. Devolve { width, height } ou null. */
  async toJpegFile(input, out, opts) {
    const r = await this.toJpeg(input, opts);
    if (!r) return null;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, r.buffer);
    return { width: r.width, height: r.height };
  }

  /**
   * PDF: { pages, info, textPerPage (média de letras nas primeiras páginas), cover: { buffer,
   * width, height } | null }. A primeira página desenhada vira a capa.
   */
  async pdfInfo(file, { cover = true, maxSide = 1400, samplePages = 4 } = {}) {
    const { url, cleanup } = this._urlFor(file);
    try {
      const r = await this._run(`window.__pdfInfo(${JSON.stringify(url)}, ${cover ? Number(maxSide) : 0}, ${Number(samplePages)})`);
      return { pages: r.pages, info: r.info || {}, textPerPage: r.textPerPage || 0, cover: r.cover ? { buffer: Buffer.from(r.cover.data, 'base64'), width: r.cover.width, height: r.cover.height } : null };
    } finally { cleanup(); }
  }

  /**
   * Uma imagem (a página de amostra de um arquivo das Fontes): { width, height, metrics } com as
   * medidas de shared/main/image-quality.js, ou null se o Chromium não abrir a imagem.
   */
  async imageMetrics(input) {
    const { url, cleanup } = this._urlFor(input);
    try { return await this._run(`window.__imageMetrics(${JSON.stringify(url)})`); } finally { cleanup(); }
  }

  /**
   * Uma página de um PDF publicado num endereço do servidor local (lido por trechos): quantas
   * páginas o arquivo tem, o tamanho das imagens da página e, com withImage, a página desenhada
   * (image.buffer, em JPEG) e as medidas dela. index null = a página do meio. maxSide: o maior
   * lado do desenho (para uma capa pequena; aí a página não é medida).
   */
  async pdfPage(url, index = null, withImage = false, maxSide = 0) {
    const r = await this._run(`window.__pdfPage(${JSON.stringify(url)}, ${index == null ? 'null' : Number(index)}, ${withImage ? 'true' : 'false'}, ${Number(maxSide) || 0})`);
    if (r?.image) r.image = { buffer: Buffer.from(r.image.data, 'base64'), width: r.image.width, height: r.image.height };
    return r;
  }

  destroy() {
    try { this.win?.destroy(); } catch { /* já foi */ }
    this.win = null;
    if (this.tmp) try { fs.rmSync(this.tmp, { recursive: true, force: true }); } catch { /* arquivo preso: fica para o sistema */ }
    this.tmp = null;
  }
}

module.exports = { Imaging };
