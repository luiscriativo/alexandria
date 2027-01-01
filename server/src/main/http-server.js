// Servidor web: entrega a interface, cuida da entrada com senha e liga a interface ao núcleo.
//
//  GET  /                      a interface (arquivos de src/web)
//  GET  /api/health            "estou no ar" (para o Docker; não revela nada)
//  GET  /api/auth/state        precisa criar a senha? este navegador já entrou?
//  POST /api/auth/setup|login|logout|logout-all|change
//  POST /api/rpc/<canal>       chama uma função do núcleo: { args: [...] } → o que ela devolve
//  PUT  /api/upload?path=…     um arquivo arrastado para a página, gravado na pasta entrada
//  POST /api/cover?kind=…&id=… uma imagem para ser a capa de uma obra
//  GET  /api/events            avisos do servidor para a aba aberta (Server-Sent Events)
//  GET  /ler/                  a biblioteca e o leitor (as telas do Alexandria de desktop)
//  GET  /stream/…              páginas, PDFs por trechos e livros da obra aberta para ler
//  GET  /baixar/<obra>         o arquivo da obra, para guardar no computador
//
// Segurança: tudo em /api/rpc e /api/events exige a sessão (cookie HttpOnly, SameSite=Strict).
// Toda chamada que altera algo precisa do cabeçalho X-Alexandria e, se o navegador mandar a
// origem, ela tem de ser o próprio servidor — uma página de outro site não consegue comandar
// o Alexandria pelo seu navegador. Os arquivos da interface são públicos (a tela de entrada
// precisa deles); os dados, não.
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { friendlyError } = require('./shared/errors');

const COOKIE = 'alx_sessao';
const MAX_BODY = 1024 * 1024;
const MAX_COVER = 25 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
};
const CSP = "default-src 'self'; img-src 'self' data: blob: https:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";
// O leitor abre os capítulos dos livros em quadros blob: (que herdam esta política: um EPUB
// não consegue rodar scripts próprios) e o PDF.js usa decodificadores em WebAssembly
const CSP_READER = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; font-src 'self' data: blob:; connect-src 'self' blob: data:; style-src 'self' 'unsafe-inline' blob:; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";

/** O que um usuário do visualizador pode pedir: só o que as telas de leitura usam. */
const READER_CHANNELS = new Set(['app:info', 'reader:catalog', 'reader:progress:all', 'reader:progress:update', 'reader:progress:finished', 'reader:favorites:all', 'reader:favorites:set', 'reader:book:open', 'reader:book:close', 'reader:book:assets',
  'reader:requests:info', 'reader:requests:search', 'reader:requests:send', 'reader:requests:cancel', 'reader:requests:notified']);
/** Os avisos que chegam a um usuário do visualizador (o resto é do Gerenciar). */
const READER_EVENTS = new Set(['work:saved', 'work:removed', 'catalog:reload', 'library:status', 'book:pages']);
const ADMIN_ONLY = { ok: false, error: 'Só o administrador da biblioteca pode fazer isto.', code: 'FORBIDDEN' };

/**
 * Manda um arquivo do disco. Se quem pediu desistir no meio (o leitor de PDF faz isso sempre), a
 * leitura fecha junto; senão o arquivo ficaria aberto até o servidor reiniciar.
 */
function pipeFile(res, file, opts) {
  const rs = fs.createReadStream(file, opts).on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

class WebServer {
  /**
   * @param {object} o
   * @param {import('./server-core').ServerCore} o.core
   * @param {import('./auth').Auth} o.auth
   * @param {string} o.webDir
   * @param {number} [o.port]
   * @param {string} [o.host]
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ core, auth, webDir, port = 8484, host = '0.0.0.0', log = () => {} }) {
    this.core = core;
    this.auth = auth;
    this.webDir = path.resolve(webDir);
    this.port = port;
    this.host = host;
    this.log = log;
    this.clients = new Map(); // resposta aberta de /api/events → { token (código de sessão), admin }
    this.server = http.createServer((req, res) => {
      this._route(req, res).catch((err) => {
        this.log(`erro em ${req.method} ${req.url}: ${err?.stack || err}`);
        if (!res.headersSent) this._json(res, 500, { ok: false, error: 'O servidor encontrou um erro inesperado.' });
        else res.end();
      });
    });
    this.server.on('clientError', (_e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* já fechou */ } });
    this.onEvent = (channel, data) => this._broadcast(channel, data);
    this.onAuth = () => this._dropInvalidClients();
    this.keepAlive = null;
    // O PDF.js do leitor é carregado do pacote instalado (o leitor de desktop o busca em node_modules)
    this.pdfjsDir = null;
    try { this.pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json')); } catch { /* sem o pacote: o leitor de PDF não abre */ }
  }

  start() {
    this.core.on('event', this.onEvent);
    this.auth.on('changed', this.onAuth);
    // Uma linha de comentário de tempos em tempos mantém a conexão de eventos aberta
    this.keepAlive = setInterval(() => { for (const res of this.clients.keys()) { try { res.write(': ok\n\n'); } catch { /* cai no close */ } } }, 25000);
    this.keepAlive.unref?.();
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  stop() {
    clearInterval(this.keepAlive);
    this.core.off('event', this.onEvent);
    this.auth.off('changed', this.onAuth);
    for (const res of this.clients.keys()) { try { res.end(); } catch { /* já fechou */ } }
    this.clients.clear();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  // ── Respostas ────────────────────────────────────────────────────────────

  _headers(extra = {}) {
    return { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', ...extra };
  }

  _json(res, status, body, extra = {}) {
    const data = JSON.stringify(body === undefined ? null : body);
    res.writeHead(status, this._headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data), ...extra }));
    res.end(data);
  }

  _sessionCookie(token) {
    const days = Math.round(this.auth.sessionMs / 86400000);
    return token
      ? `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${days * 86400}`
      : `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  _token(req) { return parseCookies(req.headers.cookie)[COOKIE] || ''; }

  /** Uma chamada que altera algo veio mesmo da interface deste servidor? */
  _sameSite(req) {
    if (req.headers['x-alexandria'] !== '1') return false;
    const origin = req.headers.origin;
    if (!origin) return true; // chamadas da mesma origem em alguns navegadores não mandam Origin
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }

  async _body(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return {};
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw Object.assign(new Error('Pedido grande demais.'), { friendly: true, status: 413 });
      chunks.push(c);
    }
    if (!size) return {};
    try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); return v && typeof v === 'object' ? v : {}; } catch {
      throw Object.assign(new Error('Pedido em formato inválido.'), { friendly: true, status: 400 });
    }
  }

  // ── Rotas ────────────────────────────────────────────────────────────────

  async _route(req, res) {
    let url;
    try { url = new URL(req.url, 'http://alexandria'); } catch { res.writeHead(400); res.end(); return; }
    const p = url.pathname;
    if (p.startsWith('/media/')) return this._media(req, res, url);
    if (p.startsWith('/stream/')) return this._stream(req, res);
    if (p.startsWith('/baixar/')) return this._download(req, res, url);
    if (!p.startsWith('/api/')) return this._static(req, res, p);
    if (p === '/api/health') return this._json(res, 200, { ok: true });

    const token = this._token(req);
    const who = this.auth.who(token);
    const authed = !!who;
    const admin = !!who?.admin;
    const meta = { ip: req.socket.remoteAddress || '', ua: req.headers['user-agent'] || '' };

    if (req.method === 'GET' && p === '/api/auth/state') {
      return this._json(res, 200, { needsSetup: this.auth.needsSetup(), authenticated: authed, role: who ? (admin ? 'admin' : 'user') : null, user: who?.name || null, hasUsers: this.auth.hasUsers(), app: { name: this.core.appName, version: this.core.version } });
    }
    if (req.method === 'GET' && p === '/api/events') {
      if (!authed) return this._json(res, 401, { ok: false, error: 'Entre com a senha.' });
      return this._events(req, res, token, admin);
    }
    if (req.method !== 'POST' && !(req.method === 'PUT' && p === '/api/upload')) return this._json(res, 404, { ok: false, error: 'Endereço desconhecido.' });
    if (!this._sameSite(req)) return this._json(res, 403, { ok: false, error: 'Pedido recusado: ele não veio da interface do Alexandria.' });
    // Os dois pedidos que trazem um arquivo no corpo (não JSON)
    if (p === '/api/upload' || p === '/api/cover') {
      if (!authed) return this._json(res, 401, { ok: false, error: 'Sessão encerrada. Entre de novo.' });
      if (!admin) { req.resume(); return this._json(res, 403, ADMIN_ONLY); }
      return p === '/api/upload' ? this._upload(req, res, url) : this._cover(req, res, url);
    }

    let body;
    try { body = await this._body(req); } catch (err) { return this._json(res, err.status || 400, { ok: false, error: err.message }); }

    if (p.startsWith('/api/auth/')) return this._auth(res, p.slice('/api/auth/'.length), body, { token, authed, admin, meta });
    if (p.startsWith('/api/rpc/')) {
      if (!authed) return this._json(res, 401, { ok: false, error: 'Sessão encerrada. Entre de novo.' });
      let channel;
      try { channel = decodeURIComponent(p.slice('/api/rpc/'.length)); } catch { return this._json(res, 400, { ok: false, error: 'Pedido inválido.' }); }
      if (!admin && !READER_CHANNELS.has(channel)) return this._json(res, 403, ADMIN_ONLY);
      return this._json(res, 200, await this.core.invoke(channel, body.args, { userId: admin ? null : who.userId, userName: admin ? '' : who.name }));
    }
    return this._json(res, 404, { ok: false, error: 'Endereço desconhecido.' });
  }

  async _auth(res, action, body, { token, authed, admin, meta }) {
    try {
      if (action === 'setup') {
        const t = await this.auth.setup(body.password, meta);
        this.log('senha da interface criada');
        return this._json(res, 200, { ok: true }, { 'Set-Cookie': this._sessionCookie(t) });
      }
      if (action === 'login') {
        const t = await this.auth.login(body.password, meta, body.user);
        return this._json(res, 200, { ok: true, role: this.auth.who(t)?.admin ? 'admin' : 'user' }, { 'Set-Cookie': this._sessionCookie(t) });
      }
      if (action === 'logout') {
        this.auth.logout(token);
        return this._json(res, 200, { ok: true }, { 'Set-Cookie': this._sessionCookie('') });
      }
      if (!authed) return this._json(res, 401, { ok: false, error: 'Sessão encerrada. Entre de novo.' });
      if (!admin) return this._json(res, 403, ADMIN_ONLY);
      // Usuários do visualizador: só o administrador cadastra, troca a senha e remove
      if (action === 'users') return this._json(res, 200, { ok: true, users: this.auth.users() });
      if (action === 'user-add') {
        const u = await this.auth.addUser(body.name, body.password);
        this.log(`usuário do visualizador cadastrado: ${u.name}`);
        return this._json(res, 200, { ok: true, user: u, users: this.auth.users() });
      }
      if (action === 'user-password') {
        await this.auth.setUserPassword(body.id, body.password);
        this.log('senha de um usuário do visualizador trocada');
        return this._json(res, 200, { ok: true, users: this.auth.users() });
      }
      if (action === 'user-remove') {
        this.auth.removeUser(body.id);
        this.core.reading.forgetUser(body.id);
        this.core.requests.forgetUser(body.id);
        this.log('usuário do visualizador removido');
        return this._json(res, 200, { ok: true, users: this.auth.users() });
      }
      if (action === 'logout-all') {
        this.auth.logoutAll(token);
        return this._json(res, 200, { ok: true, sessions: this.auth.sessionCount() });
      }
      if (action === 'change') {
        await this.auth.change(body.current, body.next, { keepToken: token, ip: meta.ip });
        this.log('senha da interface trocada');
        return this._json(res, 200, { ok: true });
      }
      if (action === 'sessions') return this._json(res, 200, { ok: true, sessions: this.auth.sessionCount() });
      return this._json(res, 404, { ok: false, error: 'Endereço desconhecido.' });
    } catch (err) {
      if (err?.code === 'WRONG_PASSWORD' || err?.code === 'TOO_MANY') this.log(`entrada recusada (${err.code}) de ${meta.ip}`);
      return this._json(res, 200, { ok: false, error: friendlyError(err), code: err?.code });
    }
  }

  // ── Avisos (Server-Sent Events) ──────────────────────────────────────────

  _events(req, res, token, admin) {
    res.writeHead(200, this._headers({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }));
    res.write('retry: 3000\n\n');
    this.clients.set(res, { token, admin });
    req.on('close', () => this.clients.delete(res));
  }

  _broadcast(channel, data) {
    if (!this.clients.size) return;
    const line = `data: ${JSON.stringify({ channel, data: data === undefined ? null : data })}\n\n`;
    const forReaders = READER_EVENTS.has(channel);
    for (const [res, c] of this.clients) { if (!c.admin && !forReaders) continue; try { res.write(line); } catch { this.clients.delete(res); } }
  }

  /** Sessão encerrada (saiu, trocou a senha): fecha os avisos dessas abas. */
  _dropInvalidClients() {
    for (const [res, { token }] of this.clients) {
      if (!this.auth.check(token)) { try { res.end(); } catch { /* já fechou */ } this.clients.delete(res); }
    }
  }

  // ── Arquivos que chegam pelo navegador ───────────────────────────────────

  /**
   * Um arquivo arrastado para a página: vai direto para o disco (nunca inteiro na memória),
   * primeiro como ".part"; só ganha o nome final quando chega completo.
   */
  async _upload(req, res, url) {
    let target;
    const length = Number(req.headers['content-length'] || 0);
    try {
      target = this.core.inbox.uploadTarget(url.searchParams.get('path') || '');
      let free = Infinity;
      try { const s = fs.statfsSync(path.dirname(target.file)); free = Number(s.bavail) * Number(s.bsize); } catch { /* sem a medida: tenta */ }
      if (length && free < length + 64 * 1024 * 1024) throw Object.assign(new Error('Não há espaço livre no HD para este arquivo.'), { friendly: true });
    } catch (err) {
      req.resume();
      return this._json(res, 200, { ok: false, error: friendlyError(err), code: err?.code });
    }
    const part = `${target.file}.part`;
    const out = fs.createWriteStream(part);
    let received = 0;
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => { received += c.length; });
        req.on('aborted', () => reject(Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' })));
        req.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        req.pipe(out);
      });
      if (length && received !== length) throw Object.assign(new Error('O arquivo chegou incompleto. Envie de novo.'), { friendly: true });
      fs.renameSync(part, target.file);
      this.core.inbox.uploaded(target.file);
      return this._json(res, 200, { ok: true, rel: target.rel, size: received });
    } catch (err) {
      out.destroy();
      fs.rm(part, { force: true }, () => {});
      if (res.writableEnded || res.destroyed) return undefined;
      return this._json(res, 200, { ok: false, error: friendlyError(err) });
    }
  }

  /** Uma imagem para ser a capa (até 25 MB): o núcleo converte e guarda. */
  async _cover(req, res, url) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_COVER) return this._json(res, 200, { ok: false, error: 'Imagem grande demais (o limite é 25 MB).' });
      chunks.push(c);
    }
    if (!size) return this._json(res, 200, { ok: false, error: 'Nenhuma imagem recebida.' });
    try {
      return this._json(res, 200, await this.core.coverUpload(url.searchParams.get('kind'), url.searchParams.get('id') || '', Buffer.concat(chunks)));
    } catch (err) {
      return this._json(res, 200, { ok: false, error: friendlyError(err), code: err?.code });
    }
  }

  // ── Ler e baixar ─────────────────────────────────────────────────────────

  /** Páginas, PDF por trechos e livros da obra aberta: o mesmo servidor de arquivos do leitor, atrás da sessão. */
  async _stream(req, res) {
    if (!this.auth.check(this._token(req))) { res.writeHead(401, this._headers()); res.end(); return; }
    req.url = req.url.slice('/stream'.length);
    for (const [k, v] of Object.entries(this._headers())) res.setHeader(k, v);
    // Página de HQ pedida: a obra está em uso (as menos usadas fecham sozinhas)
    const page = /^\/pg\/[^/]+\/([^/]+)\//.exec(req.url);
    if (page) { try { this.core.reading.touch(decodeURIComponent(page[1])); } catch { /* endereço torto: o servidor de arquivos responde 404 */ } }
    try { await this.core.reading.stream._handle(req, res); } catch (err) {
      if (!res.headersSent) { res.writeHead(502, this._headers({ 'Content-Type': 'text/plain; charset=utf-8' })); res.end(friendlyError(err)); } else res.destroy();
    }
  }

  /** /baixar/<obra>[?formato=pdf] — o arquivo como anexo, com um nome legível; aceita retomar (Range). */
  _download(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, this._headers()); res.end(); return; }
    if (!this.auth.check(this._token(req))) { res.writeHead(401, this._headers()); res.end(); return; }
    let d;
    try { d = this.core.reading.download(decodeURIComponent(url.pathname.split('/')[2] || ''), url.searchParams.get('formato') || null); } catch (err) {
      res.writeHead(404, this._headers({ 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end(friendlyError(err));
      return;
    }
    const ascii = d.name.normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '').trim() || 'obra';
    const headers = this._headers({
      'Content-Type': d.mimeType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(d.name)}`,
    });
    let start = 0;
    let end = d.size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else start = Math.max(0, d.size - Number(m[2]));
      if (start > end || start >= d.size) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${d.size}` }); res.end(); return; }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${d.size}`, 'Content-Length': end - start + 1 });
    } else res.writeHead(200, { ...headers, 'Content-Length': d.size });
    if (req.method === 'HEAD') { res.end(); return; }
    pipeFile(res, d.file, { start, end });
  }

  // ── Imagens do acervo (capas) ────────────────────────────────────────────

  /** /media/<obra|rascunho>/<id>/capa[?p=1] e /media/escolha/<lote>/<n>.jpg — só com a sessão; o núcleo diz qual arquivo é. */
  async _media(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, this._headers()); res.end(); return; }
    if (!this.auth.check(this._token(req))) { res.writeHead(401, this._headers()); res.end(); return; }
    const [, , kind, rawId, what] = url.pathname.split('/');
    let file = null;
    // /media/capa/canal-<mensagem>: capa de uma obra que só está no canal do Telegram (baixada uma vez e guardada)
    const fromChannel = kind === 'capa' && !what && /^canal-\d+$/.test(rawId || '');
    if (fromChannel) { try { file = await this.core.channel.imageFile(Number(rawId.slice(6))); } catch { file = null; } }
    else
    // /media/capa/<obra> é o endereço que as telas do leitor montam (sempre a miniatura)
    try {
      if (what === 'capa' || (kind === 'capa' && !what)) file = this.core.mediaFile(kind, decodeURIComponent(rawId || ''), { mini: url.searchParams.get('p') === '1' });
      // /media/rascunho/<id>/amostra-antiga|nova: a página de amostra de uma das versões de uma repetida
      else if (kind === 'rascunho' && /^amostra-(antiga|nova)$/.test(what || '')) file = this.core.mediaFile('amostra', `${decodeURIComponent(rawId || '')}/${what.slice(8)}`);
      // /media/escolha/<lote>/<n>.jpg: uma das capas para escolher
      else if (kind === 'escolha' && rawId && what) file = this.core.mediaFile('escolha', `${rawId}/${what}`);
    } catch { file = null; }
    let stat = null;
    try { stat = file ? fs.statSync(file) : null; } catch { stat = null; }
    if (!stat || !stat.isFile()) { res.writeHead(404, this._headers()); res.end(); return; }
    const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
    // A capa pode ser trocada: o navegador guarda, mas confere se mudou antes de reusar
    const type = { '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' }[path.extname(file).toLowerCase()] || 'image/jpeg';
    const headers = this._headers({ 'Content-Type': type, 'Cache-Control': 'private, no-cache', ETag: etag });
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') { res.end(); return; }
    pipeFile(res, file);
  }

  // ── Arquivos da interface ────────────────────────────────────────────────

  _static(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, this._headers()); res.end(); return; }
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400, this._headers()); res.end(); return; }
    if (rel === '/ler') { res.writeHead(302, this._headers({ Location: '/ler/' })); res.end(); return; }
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    // As telas do leitor pedem "shared/…" ao lado delas: é a mesma pasta comum da interface
    if (rel.startsWith('/ler/shared/')) rel = rel.slice('/ler'.length);
    // O PDF.js do leitor vem do pacote instalado; o resto, da pasta da interface
    const lib = '/node_modules/pdfjs-dist/';
    const base = rel.startsWith(lib) && this.pdfjsDir ? this.pdfjsDir : this.webDir;
    const file = path.join(base, rel.startsWith(lib) && this.pdfjsDir ? rel.slice(lib.length) : rel);
    // Nada de sair da pasta combinada ("..", caminhos absolutos)
    if (file !== base && !file.startsWith(base + path.sep)) { res.writeHead(404, this._headers()); res.end(); return; }
    let stat;
    try { stat = fs.statSync(file); } catch { stat = null; }
    if (!stat || !stat.isFile()) { res.writeHead(404, this._headers({ 'Content-Type': 'text/plain; charset=utf-8' })); res.end('Não encontrado'); return; }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
    const headers = this._headers({ 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag, ...(type.startsWith('text/html') ? { 'Content-Security-Policy': pathname.startsWith('/ler') ? CSP_READER : CSP } : {}) });
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') { res.end(); return; }
    pipeFile(res, file);
  }
}

module.exports = { WebServer, COOKIE, parseCookies };
