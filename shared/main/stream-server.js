// Servidor HTTP local que entrega capas, arquivos e páginas para a janela do app.
//
//  /img/<token>/<messageId>       capa (foto do canal), com cache em disco
//  /f/<token>/<messageId>?t=mime  arquivo do canal por trechos (Range): o leitor de PDF pede
//                                 só os pedaços das páginas que vai mostrar — nada é gravado
//  /l/<token>/<id>                arquivo do computador registrado com registerLocal()
//  /pg/<token>/<livro>/<n>        página n de uma HQ aberta; se ainda está sendo extraída, a
//                                 resposta espera ela ficar pronta
//  /s/<token>/<pasta>/<caminho>   arquivos fixos do app (fontes e decodificadores do PDF.js)
//
// Segurança: escuta só em 127.0.0.1 e exige um token aleatório em toda URL; só serve o que
// foi registrado (nada de caminhos livres do disco).
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { parseRange, readRange } = require('./range-reader');

const IMAGE_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };
const mimeOfPath = (p) => IMAGE_MIME[String(p).split('.').pop().toLowerCase()] || 'application/octet-stream';

class StreamServer extends EventEmitter {
  /**
   * @param {object} o
   * @param {(id: string) => Promise<{ size: number, mimeType: string, fetchChunk: (offset: number, limit: number) => Promise<Buffer> }>} o.resolveFile
   * @param {(id: string) => Promise<{ buffer: Buffer, mimeType: string } | null>} o.resolveImage
   * @param {(err: Error) => void} [o.onError]
   */
  constructor({ resolveFile, resolveImage, onError }) {
    super();
    this.resolveFile = resolveFile;
    this.resolveImage = resolveImage;
    this.onError = onError || (() => {});
    this.token = crypto.randomBytes(18).toString('hex');
    this.server = null;
    this.port = 0;
    this.active = 0;
    this.bytesWindow = []; // [timestamp, bytes] dos últimos segundos, para a velocidade
    this.totalBytes = 0;
    this.statsTimer = null;
    this.locals = new Map();
    this.sources = new Map(); // fontes de trechos publicadas por um tempo (registerSource)
    this.books = new Map(); // chave → { pages: [caminho | null], waiters: Map<n, fn[]>, failed }
    this.statics = new Map(); // nome → pasta
  }

  /** Publica uma pasta de arquivos fixos do app (só leitura, sem sair dela). */
  addStatic(name, dir) {
    this.statics.set(name, path.resolve(dir));
    return `${this.base()}/s/${this.token}/${name}/`;
  }

  async _serveStatic(name, rest, req, res) {
    const dir = this.statics.get(name);
    const rel = decodeURIComponent(rest || '');
    const file = dir && path.resolve(dir, rel);
    if (!file || !file.startsWith(dir + path.sep) || rel.includes('\0')) { res.writeHead(404); res.end(); return; }
    const ext = path.extname(file).slice(1).toLowerCase();
    const type = { wasm: 'application/wasm', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', icc: 'application/vnd.iccprofile' }[ext] || 'application/octet-stream';
    await this._sendLocal({ path: file, mimeType: type, cache: true }, req, res);
  }

  async start() {
    if (this.server) return this.port;
    this.server = http.createServer((req, res) => this._handle(req, res).catch((err) => {
      this.onError(err);
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(err.message); } else res.destroy();
    }));
    this.server.keepAliveTimeout = 5000;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
    });
    this.port = this.server.address().port;
    this.statsTimer = setInterval(() => this._emitStats(), 1000);
    this.statsTimer.unref?.();
    return this.port;
  }

  async stop() {
    clearInterval(this.statsTimer);
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }

  base() { return `http://127.0.0.1:${this.port}`; }
  imageUrl(id) { return `${this.base()}/img/${this.token}/${encodeURIComponent(id)}`; }
  fileUrl(id, mimeType) { return `${this.base()}/f/${this.token}/${encodeURIComponent(id)}${mimeType ? `?t=${encodeURIComponent(mimeType)}` : ''}`; }

  /** Publica um arquivo do computador num endereço local com token. */
  registerLocal(filePath, mimeType) {
    const id = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 16);
    this.locals.delete(id);
    this.locals.set(id, { path: filePath, mimeType: mimeType || mimeOfPath(filePath) });
    if (this.locals.size > 2000) this.locals.delete(this.locals.keys().next().value);
    return `${this.base()}/l/${this.token}/${id}`;
  }

  /**
   * Publica por um tempo uma fonte de trechos ({ size, mimeType, fetchChunk, chunkSize? }) num
   * endereço local com token, com pedidos parciais (Range): é como o PDF.js espia um PDF que está
   * numa fonte do Telegram sem baixá-lo. release() tira do ar.
   */
  registerSource(source) {
    const id = crypto.randomBytes(8).toString('hex');
    this.sources.set(id, source);
    return { url: `${this.base()}/r/${this.token}/${id}`, release: () => this.sources.delete(id) };
  }

  // ── Páginas de HQ ────────────────────────────────────────────────────────

  /** Começa a servir uma HQ de `count` páginas (as páginas chegam com pageReady). */
  openBook(key, count, { onWant } = {}) {
    this.closeBook(key);
    // onWant(n): a página n foi pedida e ainda não existe (HQ aberta por streaming: busca só o que é pedido)
    this.books.set(key, { pages: new Array(count).fill(null), waiters: new Map(), failed: null, onWant: onWant || null });
    return { base: `${this.base()}/pg/${this.token}/${encodeURIComponent(key)}/` };
  }

  pageReady(key, index, filePath) {
    const b = this.books.get(key);
    if (!b || index < 0 || index >= b.pages.length) return;
    b.pages[index] = filePath;
    const w = b.waiters.get(index);
    if (w) { b.waiters.delete(index); w.forEach((fn) => fn()); }
  }

  /** Uma página não pôde ser preparada: quem a esperava recebe erro (as outras continuam). */
  pageMissed(key, index) {
    const b = this.books.get(key);
    const w = b?.waiters.get(index);
    if (w) { b.waiters.delete(index); w.forEach((fn) => fn()); }
  }

  /** A extração falhou: quem estava esperando recebe erro. */
  bookFailed(key, message) {
    const b = this.books.get(key);
    if (!b) return;
    b.failed = message || 'falhou';
    for (const list of b.waiters.values()) list.forEach((fn) => fn());
    b.waiters.clear();
  }

  closeBook(key) {
    const b = this.books.get(key);
    if (!b) return;
    this.books.delete(key);
    for (const list of b.waiters.values()) list.forEach((fn) => fn());
  }

  _waitPage(b, index, req) {
    return new Promise((resolve) => {
      if (!b.waiters.has(index)) b.waiters.set(index, []);
      b.waiters.get(index).push(resolve);
      req.on('close', resolve);
    });
  }

  async _servePage(rawKey, rawIndex, req, res) {
    const b = this.books.get(rawKey);
    const index = Number(rawIndex);
    if (!b || !Number.isInteger(index) || index < 0 || index >= b.pages.length) { res.writeHead(404); res.end(); return; }
    if (!b.pages[index] && !b.failed) {
      const waiting = this._waitPage(b, index, req);
      try { b.onWant?.(index); } catch { /* quem prepara as páginas trata os próprios erros */ }
      await waiting;
    }
    const file = b.pages[index];
    if (!file || req.destroyed) { if (!res.headersSent && !req.destroyed) { res.writeHead(b.failed ? 500 : 404); res.end(); } return; }
    await this._sendLocal({ path: file, mimeType: mimeOfPath(file), cache: true }, req, res);
  }

  // ── Requisições ──────────────────────────────────────────────────────────

  _emitStats() {
    const now = Date.now();
    this.bytesWindow = this.bytesWindow.filter(([t]) => now - t < 4000);
    const bytes = this.bytesWindow.reduce((n, [, b]) => n + b, 0);
    if (!this.active && !bytes) return;
    this.emit('stats', { active: this.active, bytesPerSecond: Math.round(bytes / 4), totalBytes: this.totalBytes });
  }

  async _sendLocal(f, req, res) {
    let size = 0;
    try { size = f ? fs.statSync(f.path).size : 0; } catch { size = 0; }
    if (!f || !size) { res.writeHead(404); res.end(); return; }
    const range = parseRange(req.headers.range, size);
    if (!range) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
    const headers = {
      'Content-Type': f.mimeType || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': range.end - range.start + 1,
      'Cache-Control': f.cache ? 'private, max-age=3600' : 'no-store', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    };
    if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    res.writeHead(range.partial ? 206 : 200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    const rs = fs.createReadStream(f.path, { start: range.start, end: range.end }).on('error', () => res.destroy());
    // Quem pediu desistiu no meio (o leitor de PDF faz isso sempre): a leitura fecha junto, senão o arquivo fica preso até o app fechar
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const [, kind, token, rawId, rawExtra] = url.pathname.split('/');
    const tokenOk = token && token.length === this.token.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.token));
    if (!tokenOk || !rawId) { res.writeHead(404); res.end(); return; }
    const id = decodeURIComponent(rawId);
    // A janela é file:// (origem "null") e o leitor de PDF usa fetch: precisa de CORS. O token já protege.
    // (No servidor, embutido no mesmo endereço das telas, isso fica desligado: this.cors = false.)
    if (this.cors !== false) res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Allow-Methods': 'GET, HEAD' });
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }

    if (kind === 'img') {
      const img = await this.resolveImage(id);
      if (!img) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': img.mimeType, 'Content-Length': img.buffer.length, 'Cache-Control': 'private, max-age=86400' });
      res.end(req.method === 'HEAD' ? undefined : img.buffer);
      return;
    }
    if (kind === 'l') { await this._sendLocal(this.locals.get(id), req, res); return; }
    if (kind === 'pg') { await this._servePage(id, rawExtra, req, res); return; }
    if (kind === 's') { await this._serveStatic(id, url.pathname.split('/').slice(4).join('/'), req, res); return; }
    if (kind !== 'f' && kind !== 'r') { res.writeHead(404); res.end(); return; }

    const file = kind === 'r' ? this.sources.get(id) : await this.resolveFile(id);
    if (!file) { res.writeHead(404); res.end(); return; }
    const range = parseRange(req.headers.range, file.size);
    if (!range) {
      res.writeHead(416, { 'Content-Range': `bytes */${file.size}` });
      res.end();
      return;
    }
    // ?t=application/pdf: o tipo certo do arquivo (o catálogo sabe; a mensagem às vezes diz octet-stream)
    const typeHint = url.searchParams.get('t');
    const headers = {
      'Content-Type': typeHint && /^[a-z]+\/[\w.+-]+$/i.test(typeHint) ? typeHint : (file.mimeType || 'application/octet-stream'),
      'Accept-Ranges': 'bytes',
      'Content-Length': range.end - range.start + 1,
      'Cache-Control': 'no-store',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    };
    if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
    res.writeHead(range.partial ? 206 : 200, headers);
    if (req.method === 'HEAD') { res.end(); return; }

    const ac = new AbortController();
    const abort = () => ac.abort();
    res.on('close', abort);
    this.active++;
    try {
      for await (const part of readRange({ start: range.start, end: range.end, fetchChunk: file.fetchChunk, ...(file.chunkSize ? { chunkSize: file.chunkSize } : {}), signal: ac.signal })) {
        if (ac.signal.aborted) break;
        this.totalBytes += part.length;
        this.bytesWindow.push([Date.now(), part.length]);
        // Espera a resposta dar vazão (ou fechar). Quem não disparou é tirado: num arquivo grande, um
        // "close" sobrava a cada espera e o Node avisava de vazamento (MaxListenersExceededWarning)
        if (!res.write(part)) await new Promise((r) => { const done = () => { res.off('drain', done); res.off('close', done); r(); }; res.once('drain', done); res.once('close', done); });
      }
      if (!ac.signal.aborted) res.end();
    } catch (err) {
      // O leitor pode ter fechado o arquivo no meio: não é erro
      if (!ac.signal.aborted) { this.onError(err); res.destroy(err); }
    } finally {
      this.active--;
      res.off('close', abort);
    }
  }
}

module.exports = { StreamServer, mimeOfPath };
