// Núcleo do Alexandria para Android: o equivalente, sem Electron, ao app-core.js do leitor de
// desktop somado ao reader/src/main/index.js. Roda no Node embutido no APK (main.js).
//
// As telas são as mesmas do desktop e conversam com este núcleo do mesmo jeito que a janela
// conversa com o processo principal: chamam funções por nome (handle → /api/rpc/<canal>) e
// recebem avisos (send → /api/events). A ponte fica em android/web/api.js.
//
// Tudo é servido só para o próprio aparelho (127.0.0.1) e toda chamada precisa trazer o código
// que o app criou ao abrir.
'use strict';

const fs = require('fs');
const dns = require('dns');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const QRCode = require('qrcode');

const { SettingsStore } = require('./shared/store');
const { TelegramService } = require('./shared/telegram');
const { FakeTelegramService } = require('./shared/fake-telegram');
const { StreamServer } = require('./shared/stream-server');
const { friendlyError, isCancel } = require('./shared/errors');
const { SetupFile } = require('./shared/schema');
const { formatBytes, plural } = require('./shared/format');
const { catalogStats } = require('./shared/catalog-view');
const { SecretBox } = require('./secret-box');
const { CatalogManager } = require('./catalog-manager');
const { ProgressStore } = require('./progress-store');
const { ProgressSync } = require('./shared/progress-sync');
const { FavoritesStore } = require('./shared/favorites-store');
const { FavoritesSync } = require('./shared/favorites-sync');
const { ApkUpdater } = require('./apk-updater');
const { ReadingCache } = require('./library');
const { BookOpener } = require('./books');
const { Shelf } = require('./shared/shelf');
const { FriendShelves } = require('./shared/friend-shelves');
const { OfflineShelf } = require('./shared/offline');
const { RequestsClient } = require('./shared/requests-client');

const GB = 1024 ** 3;
const DEVICE = 'Este aparelho';
const RETRY_MS = 20000; // sem conexão com o Telegram: nova tentativa a cada 20 s
const oneOf = (list, label) => (v) => { if (!list.includes(v)) throw new Error(`${label} inválido`); return v; };
const MIME = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2', wasm: 'application/wasm', txt: 'text/plain; charset=utf-8',
};

/** O cofre de segredos com a chave que o app entrega (guardada no Keystore do Android). */
class KeyBox extends SecretBox {
  constructor(key) { super(null); this.key = key; }
}

class AndroidCore extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.appName
   * @param {string} o.version
   * @param {string} o.dataDir      configurações, progresso e cópias de leitura (pasta do app)
   * @param {string} o.webDir       as telas (index.html, app.js…)
   * @param {string} o.pdfjsDir     o pacote do PDF.js (build/, cmaps/, standard_fonts/…)
   * @param {string} [o.device]     como o aparelho aparece em Dispositivos no Telegram
   * @param {Buffer} [o.key]        chave dos segredos (sem ela, uma chave num arquivo da pasta do app)
   * @param {boolean} [o.keySecure] a chave está protegida pelo Keystore do aparelho
   * @param {number} [o.port]       porta das telas (0 = qualquer uma livre)
   * @param {string} [o.token]      código das chamadas (sem ele, um novo é criado)
   * @param {string} [o.demoDir]    canal de mentira, para desenvolver e testar
   * @param {string} [o.updateFeed] servidor local no lugar do GitHub, para testar a atualização
   */
  constructor(o) {
    super();
    this.o = o;
    this.appName = o.appName;
    this.version = o.version;
    this.dataDir = path.resolve(o.dataDir);
    this.webDir = path.resolve(o.webDir);
    this.pdfjsDir = path.resolve(o.pdfjsDir);
    this.token = o.token || crypto.randomBytes(18).toString('hex');
    this.demoDir = o.demoDir || null;
    this.handlers = new Map();
    this.clients = new Set(); // telas ouvindo os avisos
    this.imageLoads = new Map();
    this.passwordWaiter = null;
    this.reconnectTimer = null;
    this.retryMs = RETRY_MS;
    this.server = null;
    this.port = 0;
  }

  // ── Inicialização ────────────────────────────────────────────────────────

  init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.secrets = this.o.key ? new KeyBox(this.o.key) : new SecretBox(path.join(this.dataDir, 'chave.bin'));
    this.secureStorage = !!this.o.key && this.o.keySecure !== false;
    this.settings = new SettingsStore(path.join(this.dataDir, 'settings.json'), {
      defaults: {
        theme: 'system', apiId: null, channelId: null, channelTitle: '', welcomeDone: false, textSize: 'normal',
        comicMode: 'single', comicFit: 'page', comicDirection: 'auto', comicGap: true,
        pdfMode: 'scroll', pdfFit: 'width',
        bookFont: 'serif', bookSize: 19, bookTheme: 'paper', bookLayout: 'paginated', bookSpacing: 1.55, bookWidth: 720,
        libraryView: 'grid', librarySort: 'recent', cacheLimitGb: 2, shelfChannelId: '',
      },
      secretKeys: ['apiHash', 'session'],
      crypto: { encrypt: (t) => this.secrets.encrypt(t), decrypt: (s) => this.secrets.decrypt(s) },
    });
    if (this.demoDir && !this.settings.hasSecret('apiHash')) {
      this.settings.set({ apiId: 123456, apiHash: '0123456789abcdef0123456789abcdef', session: 'demo-session', channelId: '1001', channelTitle: 'Biblioteca de Alexandria', welcomeDone: true });
    }

    const telegramOpts = {
      getConfig: () => ({ apiId: this.settings.get('apiId'), apiHash: this.settings.get('apiHash'), session: this.settings.get('session') }),
      saveSession: (s) => this.settings.set({ session: s }),
      appName: this.appName,
      appVersion: this.version,
      deviceModel: `${this.appName} (${this.o.device || 'Android'})`,
    };
    this.telegram = this.demoDir ? new FakeTelegramService({ dir: this.demoDir, ...telegramOpts }) : new TelegramService(telegramOpts);
    this.telegram.on('status', () => this.sendTelegramStatus());

    this.stream = new StreamServer({
      resolveFile: async (id) => { await this.waitForChannel(); return this.telegram.fileSource(Number(id)); },
      resolveImage: (id) => this.resolveImage(id),
      onError: (err) => { if (!isCancel(err)) this.send('stream:error', { message: friendlyError(err) }); },
    });

    const getChannelId = () => this.settings.get('channelId');
    this.catalog = new CatalogManager({ dir: this.dataDir, telegram: this.telegram, getChannelId });
    this.progress = new ProgressStore(this.dataDir);
    // O progresso de leitura nos outros aparelhos da mesma conta (shared/main/progress-sync.js)
    this.progressSync = new ProgressSync({ dir: this.dataDir, store: this.progress, telegram: this.telegram });
    this.progressSync.on('progress', (all) => this.send('progress:changed', all));
    this.progressSync.on('state', (st) => this.send('progress:sync', st));
    // Os favoritos, no mesmo canal (shared/main/favorites-sync.js)
    this.favorites = new FavoritesStore(this.dataDir);
    this.favoritesSync = new FavoritesSync({ dir: this.dataDir, store: this.favorites, telegram: this.telegram, channel: this.progressSync.channel });
    this.favoritesSync.on('favorites', (all) => this.send('favorites:changed', all));
    this.favoritesSync.on('state', (st) => this.send('favorites:sync', st));
    this.cache = new ReadingCache({ dir: path.join(this.dataDir, 'obras'), telegram: this.telegram, getChannelId, getLimitBytes: () => this.settings.get('cacheLimitGb') * GB });
    // No celular, HQ em CBZ abre por streaming (só as páginas pedidas vêm do canal); o que a pessoa
    // quiser ter sem internet ela baixa (offline)
    this.opener = new BookOpener({ cache: this.cache, stream: this.stream, pagesDir: path.join(this.dataDir, 'paginas'), streamComics: true });

    // Estante pessoal: as obras que a própria pessoa adiciona (shared/main/shelf.js). No Android o
    // arquivo escolhido chega pela tela e fica em "recebidos" até o envio terminar
    this.stagingDir = path.join(this.dataDir, 'estante', 'recebidos');
    this.shelf = new Shelf({
      dir: path.join(this.dataDir, 'estante'), telegram: this.telegram, stream: this.stream, ReadingCache, cache: this.cache, pagesDir: path.join(this.dataDir, 'paginas'),
      imageDir: path.join(this.cacheDir, 'images'), stagingDir: this.stagingDir, streamComics: true,
      getChannelId: () => this.settings.get('shelfChannelId') || '', setChannelId: (id) => this.settings.set({ shelfChannelId: id || '' }),
      isPremium: () => !!this.telegram.status.user?.premium, writer: `Alexandria (${this.o.device || 'Android'})`,
    });
    this.shelf.on('state', (st) => this.send('shelf:state', st));
    this.shelf.on('fetch', (p) => this.send('book:fetch', p));
    this.shelf.on('pages', (p) => this.send('book:pages', p));
    this.shelf.on('toast', (kind, message) => this.toast(kind, message));
    // Estantes que amigos compartilharam com esta conta, só para ler (shared/main/friend-shelves.js)
    this.friends = new FriendShelves({
      dir: path.join(this.dataDir, 'estantes-de-amigos'), telegram: this.telegram, stream: this.stream, ReadingCache, cache: this.cache, pagesDir: path.join(this.dataDir, 'paginas'),
      imageDir: path.join(this.cacheDir, 'images'), streamComics: true,
    });
    this.friends.on('state', (st) => this.send('friends:state', st));
    this.friends.on('fetch', (p) => this.send('book:fetch', p));
    this.friends.on('pages', (p) => this.send('book:pages', p));
    this.friends.on('toast', (kind, message) => this.toast(kind, message));
    const acervoFile = this.stream.resolveFile;
    const acervoImage = this.stream.resolveImage;
    this.stream.resolveFile = (id) => (this.shelf.ownsId(id) ? this.shelf.fileSource(id) : this.friends.ownsId(id) ? this.friends.fileSource(id) : acervoFile(id));
    this.stream.resolveImage = async (id) => {
      const from = this.shelf.ownsId(id) ? this.shelf : this.friends.ownsId(id) ? this.friends : null;
      if (!from) return acervoImage(id);
      const buffer = await from.image(id);
      return buffer?.length ? { buffer, mimeType: 'image/jpeg' } : null;
    };

    // Obras baixadas para ler sem internet (do acervo, da estante pessoal e das estantes de amigos)
    this.offline = new OfflineShelf({ dir: this.dataDir, sources: () => [
      { name: 'acervo', works: () => this.catalog.state.catalog?.works || [], cache: this.cache, ready: () => !!this.catalog.state.catalog },
      { name: 'estante', works: () => this.shelf.works(), cache: this.shelf.cache, ready: () => this.shelf.status === 'ready' },
      ...this.friends.sources(),
    ] });
    this.offline.on('state', (st) => this.send('offline:state', st));
    // As estantes de amigos chegam depois de o app abrir: cada uma entra como origem quando aparece
    this.friends.on('cache', (cache) => this.offline.adopt(cache));
    this.friends.on('left', (src) => this.offline.forget(src));

    // Pedidos de obras a quem administra o acervo
    this.requests = new RequestsClient({ dir: this.dataDir, telegram: this.telegram, getChannelId: () => this.settings.get('channelId'), getWorks: () => this.catalog.state.catalog?.works || [] });
    this.requests.on('state', (st) => this.send('requests:state', st));
    this.requests.on('arrived', (list) => this.send('requests:arrived', list));
    this.requests.on('removed', (list) => this.send('requests:removed', list));

    this.catalog.on('state', (st) => { this.send('catalog:state', st); this.requests.onCatalog(st); });
    this.catalog.on('updated', (c) => this.send('catalog:updated', { works: c.works.length }));
    this.cache.on('fetch', (p) => this.send('book:fetch', p));
    this.opener.on('pages', (p) => this.send('book:pages', p));
    this.on('channel-ready', () => { this.catalog.loadCached(); this.catalog.refresh(); this.shelf.open(); this.friends.refresh().catch(() => {}); for (const s of [this.progressSync, this.favoritesSync]) { s.sync(); s.start(); } });
    this.on('channel-changed', () => { this.opener.closeAll(); this.catalog.reset(); });
    this.on('logged-out', () => { this.catalog.reset(); this.shelf.reset(); this.friends.reset(); this.progressSync.reset(); this.favoritesSync.reset(); });

    // Atualização pelo próprio app (apk-updater.js). Na demonstração e no APK de teste não há o
    // que procurar no GitHub, a não ser com um servidor local fazendo o papel dele (testes)
    this.updater = new ApkUpdater({
      version: this.version, dir: path.join(this.dataDir, 'atualizacao'), feed: this.o.updateFeed || null,
      enabled: !!this.o.updateFeed || (!this.demoDir && !/-teste$/.test(String(this.version))),
    });
    this.updater.on('status', (st) => this.send('update', st));
    this.updater.on('up-to-date', (st) => this.toast('success', `Você está na versão mais recente (v${st.current}).`));
    this.updater.on('failed', (st) => this.toast('error', st.error));

    this.registerHandlers();
  }

  async start() {
    await this.stream.start();
    // Fontes, mapas de caracteres e decodificadores do PDF.js (o leitor de PDF busca com fetch)
    this.stream.addStatic('pdfjs', this.pdfjsDir);
    await this.listen();
    this.cleanImageCache();
    this.clearTemp();
    this.catalog.loadCached(); // mostra o acervo mesmo antes de conectar
    this.catalog.startPolling();
    this.friends.start();
    this.updater.start();
    this.ensureConnected().catch(() => {});
    return this.port;
  }

  async shutdown() {
    clearTimeout(this.reconnectTimer);
    this.updater?.stop();
    this.progress?.flush();
    this.progressSync?.stop();
    this.progressSync?.flush();
    this.favorites?.flush();
    this.favoritesSync?.stop();
    this.favoritesSync?.flush();
    this.shelf?.flush();
    this.catalog?.stop();
    this.friends?.stop();
    this.friends?.closeAll();
    this.opener?.closeAll();
    for (const res of this.clients) { try { res.end(); } catch { /* fechando */ } }
    try { await this.stream.stop(); } catch { /* fechando */ }
    try { this.server?.closeAllConnections?.(); await new Promise((r) => (this.server ? this.server.close(() => r()) : r())); } catch { /* fechando */ }
    try { await this.telegram.disconnect(); } catch { /* fechando */ }
  }

  /** Sobras de uma abertura anterior que foi interrompida (o app pode ser fechado a qualquer hora). */
  clearTemp() {
    const tmp = path.join(this.dataDir, 'tmp');
    try { for (const f of fs.readdirSync(tmp)) fs.rm(path.join(tmp, f), { recursive: true, force: true }, () => {}); } catch { /* vazia */ }
  }

  // ── Telegram ─────────────────────────────────────────────────────────────

  /** Conecta, abre o canal salvo e avisa as telas. Em caso de falha de rede, tenta de novo sozinho. */
  async ensureConnected() {
    clearTimeout(this.reconnectTimer);
    try {
      const st = await this.telegram.connect();
      if (st.state === 'ready' && this.settings.get('channelId')) await this.openChannel(this.settings.get('channelId'));
    } catch {
      this.sendTelegramStatus();
      // Uma só espera por vez: várias chamadas juntas (voltar ao app, a rede voltar) não se somam
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.ensureConnected(), this.retryMs);
      return false;
    }
    return true;
  }

  /**
   * O app voltou para a frente ou a internet voltou: sem conexão (ou sem o canal aberto), tenta
   * agora em vez de esperar a próxima tentativa; com tudo no lugar, só confere o catálogo.
   */
  wake() {
    if (this.telegram.status.state !== 'ready' || (this.settings.get('channelId') && !this.telegram.channel)) this.ensureConnected().catch(() => {});
    else { this.catalog.refresh(); this.progressSync.check(); this.favoritesSync.check(); }
  }

  async openChannel(channelId) {
    try {
      const info = await this.telegram.useChannel(channelId);
      if (info.title !== this.settings.get('channelTitle')) this.settings.set({ channelTitle: info.title });
      this.channelError = null;
      this.sendTelegramStatus();
      this.emit('channel-ready', info);
      return info;
    } catch (err) {
      this.channelError = friendlyError(err);
      this.sendTelegramStatus();
      throw err;
    }
  }

  /** Espera o canal abrir (no máximo `ms`): as capas são pedidas antes de a conexão terminar. */
  waitForChannel(ms = 20000) {
    if (this.telegram.channel) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.off('channel-ready', done); resolve(); };
      const timer = setTimeout(done, ms);
      this.on('channel-ready', done);
    });
  }

  telegramStatus() {
    const st = this.telegram.status;
    return {
      state: st.state,
      user: st.user,
      error: st.error ? friendlyError(st.error) : null,
      channel: this.telegram.channelInfo && this.telegram.channel ? this.telegram.channelInfo : null,
      channelId: this.settings.get('channelId'),
      channelTitle: this.settings.get('channelTitle'),
      channelError: this.channelError || null,
      hasCredentials: !!(this.settings.get('apiId') && this.settings.hasSecret('apiHash')),
      demo: !!this.demoDir,
    };
  }

  sendTelegramStatus() { this.send('tg:status', this.telegramStatus()); }

  askPassword(hint) {
    return new Promise((resolve) => {
      if (this.passwordWaiter) this.passwordWaiter(null);
      this.passwordWaiter = resolve;
      this.send('tg:password-needed', { hint });
    });
  }

  /** Arquivo de configuração gerado pelo Admin (o conteúdo chega das telas, que abrem o seletor de arquivos). */
  async importSetup(text) {
    let data;
    try { data = SetupFile.parse(JSON.parse(String(text || ''))); } catch {
      return { ok: false, error: 'Este arquivo não é uma configuração válida do Alexandria. Gere um novo no Alexandria Admin.' };
    }
    const changed = Number(this.settings.get('apiId')) !== data.apiId || this.settings.get('apiHash') !== data.apiHash;
    this.settings.set({ apiId: data.apiId, apiHash: data.apiHash, channelId: data.channelId, channelTitle: data.channelTitle });
    if (changed) { this.settings.set({ session: '' }); await this.telegram.reset(); }
    this.ensureConnected();
    return { ok: true, channelTitle: data.channelTitle };
  }

  // ── Capas com cache em disco ─────────────────────────────────────────────

  imageCachePath(id) { return path.join(this.cacheDir, 'images', `${this.settings.get('channelId') || 'x'}-${Number(id)}.jpg`); }

  /** A mesma capa pedida duas vezes ao mesmo tempo (grade + destaque) é baixada uma vez só. */
  resolveImage(id) {
    const key = Number(id);
    if (!this.imageLoads.has(key)) this.imageLoads.set(key, this._loadImage(key).finally(() => this.imageLoads.delete(key)));
    return this.imageLoads.get(key);
  }

  async _loadImage(id) {
    const file = this.imageCachePath(id);
    try {
      const buffer = await fs.promises.readFile(file);
      const now = new Date();
      fs.utimes(file, now, now, () => {});
      return { buffer, mimeType: 'image/jpeg' };
    } catch { /* não está no cache */ }
    await this.waitForChannel();
    const buffer = await this.telegram.downloadImage(id).catch((err) => { if (err.code === 'FLOOD_PAUSE') return null; throw err; });
    if (!buffer?.length) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFile(file, buffer, () => {});
    return { buffer, mimeType: 'image/jpeg' };
  }

  imageCacheSize() {
    const dir = path.join(this.cacheDir, 'images');
    try { return fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0); } catch { return 0; }
  }

  /** Mantém o cache de capas abaixo de 300 MB (apaga as menos usadas). */
  cleanImageCache(limit = 300 * 1024 * 1024) {
    const dir = path.join(this.cacheDir, 'images');
    let files;
    try { files = fs.readdirSync(dir).map((f) => { const p = path.join(dir, f); const s = fs.statSync(p); return { p, size: s.size, t: s.mtimeMs }; }); } catch { return; }
    let total = files.reduce((n, f) => n + f.size, 0);
    files.sort((a, b) => a.t - b.t);
    for (const f of files) {
      if (total <= limit) break;
      fs.rmSync(f.p, { force: true });
      total -= f.size;
    }
  }

  // ── Diagnóstico ──────────────────────────────────────────────────────────

  async diagnostics() {
    const checks = [];
    const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix });

    const online = this.demoDir ? true : await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 4000);
      dns.lookup('telegram.org', (err) => { clearTimeout(t); resolve(!err); });
    });
    add('Conexão', 'internet', 'Internet', online ? 'ok' : 'error', online ? 'Conectado.' : 'Sem acesso à internet (não foi possível encontrar telegram.org).', online ? null : { id: 'retry', label: 'Testar de novo' });

    const st = this.telegramStatus();
    add('Telegram', 'credentials', 'Credenciais do Telegram (api_id e api_hash)', st.hasCredentials ? 'ok' : 'error',
      st.hasCredentials ? `api_id ${this.settings.get('apiId')} configurado.` : 'Ainda não configuradas. Elas são criadas uma vez em my.telegram.org.',
      st.hasCredentials ? null : { id: 'settings:telegram', label: 'Configurar' });
    const loginState = {
      ready: ['ok', `Conectado como ${st.user?.name || ''}.`, null],
      'logged-out': ['error', 'Nenhuma conta conectada.', { id: 'login', label: 'Entrar' }],
      connecting: ['busy', 'Conectando…', null],
      'no-credentials': ['warn', 'Configure as credenciais primeiro.', null],
      error: ['error', st.error || 'Falha ao conectar.', { id: 'reconnect', label: 'Reconectar' }],
      idle: ['warn', 'Ainda não conectado.', { id: 'reconnect', label: 'Conectar' }],
    }[st.state] || ['warn', st.state, null];
    add('Telegram', 'account', 'Conta do Telegram', ...loginState);
    if (st.state === 'ready') {
      if (!st.channelId) add('Telegram', 'channel', 'Canal do acervo', 'error', 'Nenhum canal escolhido.', { id: 'settings:channel', label: 'Escolher canal' });
      else if (st.channelError) add('Telegram', 'channel', 'Canal do acervo', 'error', st.channelError, { id: 'settings:channel', label: 'Escolher outro' });
      else add('Telegram', 'channel', 'Canal do acervo', st.channel ? 'ok' : 'busy', st.channel ? `"${st.channel.title}"${st.channel.isAdmin ? ' · você é administrador' : ''}.` : 'Abrindo…', null);
    }

    const cs = this.catalog.state;
    if (cs.status === 'ready') {
      const s = catalogStats(cs.catalog);
      add('Acervo', 'catalog', 'Catálogo', cs.warnings.length ? 'warn' : 'ok',
        `${plural(s.works, 'obra', 'obras')} (${plural(s.comics + s.manga, 'HQ', 'HQs')}, ${plural(s.books, 'livro', 'livros')}) em ${plural(s.series, 'série', 'séries')}.`
          + (cs.warnings.length ? ` ${plural(cs.warnings.length, 'obra ignorada', 'obras ignoradas')} por estar com problema.` : '')
          + (cs.error ? ` Usando a cópia salva: ${cs.error}` : ''),
        { id: 'reload-catalog', label: 'Atualizar' });
    } else if (cs.status === 'no-catalog') {
      add('Acervo', 'catalog', 'Catálogo', 'warn', 'O canal ainda não tem um catálogo publicado. Ele é criado pelo Alexandria Admin.', { id: 'reload-catalog', label: 'Procurar de novo' });
    } else if (cs.status === 'error') {
      add('Acervo', 'catalog', 'Catálogo', 'error', cs.error, { id: 'reload-catalog', label: 'Tentar de novo' });
    } else {
      add('Acervo', 'catalog', 'Catálogo', 'busy', 'Carregando…', null);
    }

    const limit = this.settings.get('cacheLimitGb') * GB;
    const used = this.cache.size();
    add(DEVICE, 'reading-cache', 'Obras guardadas para leitura', used > limit * 0.95 ? 'warn' : 'ok',
      `${formatBytes(used)} de ${formatBytes(limit)} (as lidas há mais tempo saem sozinhas). Mais ${formatBytes(this.opener.pagesSize())} em páginas de HQ já preparadas.`,
      used ? { id: 'clear-library', label: 'Limpar' } : null);
    add(DEVICE, 'storage', 'Armazenamento seguro das senhas', !this.secrets.available() ? 'error' : this.secureStorage ? 'ok' : 'warn',
      !this.secrets.available() ? 'Não foi possível criar a chave que protege as credenciais.'
        : this.secureStorage ? 'As credenciais e a sessão ficam criptografadas com uma chave guardada no cofre do Android.'
          : 'O cofre do Android não respondeu: a chave das credenciais fica só na pasta do app, que os outros apps não leem.', null);
    add(DEVICE, 'stream', 'Servidor local de leitura', this.stream.port ? 'ok' : 'error', this.stream.port ? `Ativo (porta ${this.stream.port}, só neste aparelho).` : 'Não iniciou.', null);
    add(DEVICE, 'cache', 'Cache de capas', 'ok', `${formatBytes(this.imageCacheSize())} de capas (limite de 300 MB, limpo automaticamente).`, { id: 'clear-cache', label: 'Limpar' });
    return checks;
  }

  // ── Funções chamadas pelas telas ─────────────────────────────────────────

  handle(channel, fn) { this.handlers.set(channel, fn); }

  async invoke(channel, args) {
    const fn = this.handlers.get(channel);
    if (!fn) return { ok: false, error: `Função desconhecida: ${channel}` };
    try { return await fn(...(Array.isArray(args) ? args : [])); } catch (err) {
      if (isCancel(err)) return { ok: false, canceled: true };
      return { ok: false, error: friendlyError(err) };
    }
  }

  /** Aviso para as telas abertas. */
  send(channel, data) {
    if (!this.clients.size) return;
    const line = `data: ${JSON.stringify({ channel, data })}\n\n`;
    for (const res of this.clients) { try { res.write(line); } catch { this.clients.delete(res); } }
  }

  toast(kind, message) { this.send('toast', { kind, message }); }

  registerHandlers() {
    const s = this.settings;
    const works = () => this.catalog.state.catalog?.works || [];
    const workById = (id) => works().find((w) => w.id === id) || null;
    const rules = {
      theme: oneOf(['system', 'light', 'dark'], 'Tema'),
      welcomeDone: (v) => !!v,
      textSize: oneOf(['normal', 'large', 'xlarge'], 'Tamanho'),
      comicMode: oneOf(['single', 'double', 'scroll'], 'Modo'),
      comicFit: oneOf(['height', 'width', 'page'], 'Ajuste'),
      comicDirection: oneOf(['auto', 'ltr', 'rtl'], 'Sentido'),
      comicGap: (v) => !!v,
      pdfMode: oneOf(['single', 'double', 'scroll'], 'Modo'),
      pdfFit: oneOf(['height', 'width', 'page'], 'Ajuste'),
      bookFont: oneOf(['serif', 'sans', 'mono', 'publisher'], 'Fonte'),
      bookSize: (v) => { const n = Number(v); if (!(n >= 12 && n <= 34)) throw new Error('Tamanho inválido'); return Math.round(n); },
      bookTheme: oneOf(['paper', 'white', 'sepia', 'night'], 'Tema'),
      bookLayout: oneOf(['paginated', 'scrolled'], 'Layout'),
      bookSpacing: (v) => { const n = Number(v); if (!(n >= 1.1 && n <= 2.2)) throw new Error('Espaçamento inválido'); return Math.round(n * 100) / 100; },
      bookWidth: (v) => { const n = Number(v); if (!(n >= 480 && n <= 1200)) throw new Error('Largura inválida'); return Math.round(n); },
      libraryView: oneOf(['grid', 'list'], 'Visualização'),
      librarySort: oneOf(['recent', 'title', 'year', 'series'], 'Ordem'),
      cacheLimitGb: (v) => { const n = Number(v); if (![1, 2, 4, 8, 16, 32].includes(n)) throw new Error('Limite inválido'); setImmediate(() => this.cache.trim()); return n; },
    };

    this.handle('app:info', () => ({
      name: this.appName, version: this.version, platform: 'android', mobile: true, demo: !!this.demoDir, dev: !!this.demoDir,
      streamBase: this.stream.base(), imageBase: `${this.stream.base()}/img/${this.stream.token}/`, fileBase: `${this.stream.base()}/f/${this.stream.token}/`,
    }));
    this.handle('settings:get', () => s.publicView());
    this.handle('settings:set', (patch) => {
      const clean = {};
      for (const [k, v] of Object.entries(patch || {})) {
        if (!rules[k]) throw new Error(`Configuração desconhecida: ${k}`);
        clean[k] = rules[k](v);
      }
      s.set(clean);
      return { ok: true, settings: s.publicView() };
    });

    this.handle('tg:status', () => this.telegramStatus());
    this.handle('tg:setCredentials', async ({ apiId, apiHash } = {}) => {
      const id = Number(String(apiId || '').trim());
      const hash = apiHash == null ? s.get('apiHash') : String(apiHash).trim().toLowerCase(); // null = manter o salvo
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'O api_id é um número (ex.: 1234567).' };
      if (!/^[0-9a-f]{32}$/.test(hash)) return { ok: false, error: 'O api_hash tem 32 caracteres (letras de a até f e números).' };
      const changed = Number(s.get('apiId')) !== id || s.get('apiHash') !== hash;
      if (changed) {
        s.set({ apiId: id, apiHash: hash, session: '' });
        await this.telegram.reset();
      }
      try { await this.telegram.connect(); } catch (err) { return { ok: false, error: friendlyError(err), status: this.telegramStatus() }; }
      return { ok: true, status: this.telegramStatus() };
    });
    this.handle('tg:connect', async () => { const ok = await this.ensureConnected(); return { ok, status: this.telegramStatus() }; });
    const passwordHooks = {
      onPassword: (hint) => this.askPassword(hint),
      onPasswordError: (err) => this.send('tg:password-error', { message: friendlyError(err) }),
    };
    this.handle('tg:loginQr', async () => {
      const user = await this.telegram.loginWithQr({
        onQr: async (url, expiresAt) => {
          const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, errorCorrectionLevel: 'M', color: { dark: '#1B1A16', light: '#ffffff' } });
          this.send('tg:qr', { url, dataUrl, expiresAt });
        },
        ...passwordHooks,
      });
      if (s.get('channelId')) this.openChannel(s.get('channelId')).catch(() => {});
      return { ok: true, user };
    });
    this.handle('tg:cancelLogin', () => {
      this.telegram.cancelLogin();
      if (this.passwordWaiter) { this.passwordWaiter(null); this.passwordWaiter = null; }
      return { ok: true };
    });
    this.handle('tg:sendCode', async (phone) => ({ ok: true, ...(await this.telegram.sendPhoneCode(phone)) }));
    this.handle('tg:signIn', async (code) => {
      const user = await this.telegram.signInWithCode(code, passwordHooks);
      if (s.get('channelId')) this.openChannel(s.get('channelId')).catch(() => {});
      return { ok: true, user };
    });
    this.handle('tg:password', (pw) => {
      if (this.passwordWaiter) { this.passwordWaiter(pw || null); this.passwordWaiter = null; }
      return { ok: true };
    });
    this.handle('tg:logout', async () => {
      await this.telegram.logout();
      this.emit('logged-out');
      return { ok: true };
    });
    this.handle('tg:channels', async () => ({ ok: true, channels: await this.telegram.listChannels() }));
    this.handle('tg:selectChannel', async (id) => {
      const info = await this.telegram.useChannel(id);
      const changed = s.get('channelId') !== String(id);
      s.set({ channelId: String(id), channelTitle: info.title });
      if (changed) this.emit('channel-changed', info);
      this.channelError = null;
      this.sendTelegramStatus();
      this.emit('channel-ready', info);
      return { ok: true, channel: info };
    });

    this.handle('update:status', () => this.updater.status);
    this.handle('update:check', () => this.updater.check(true));
    this.handle('update:download', () => { this.updater.download(); return this.updater.status; }); // o andamento segue pelos avisos
    this.handle('update:cancel', () => this.updater.cancel());
    this.handle('update:permission', (needed) => this.updater.setNeedsPermission(needed));
    this.handle('update:installFailed', (why) => this.updater.installFailed(String(why || '')));

    this.handle('setup:importData', (text) => this.importSetup(text));
    this.handle('diag:run', () => this.diagnostics());
    this.handle('cache:clear', () => { fs.rmSync(path.join(this.cacheDir, 'images'), { recursive: true, force: true, maxRetries: 3 }); return { ok: true }; });
    // O app voltou para a frente (o sistema pode ter derrubado a conexão enquanto estava guardado)
    // ou a internet voltou (android/web/api.js avisa nos dois casos)
    this.handle('app:resume', () => { this.wake(); return { ok: true }; });

    this.handle('catalog:get', () => {
      if (this.catalog.state.status === 'empty') this.catalog.loadCached();
      return this.catalog.state;
    });
    this.handle('catalog:refresh', async () => this.catalog.refresh({ force: true }));

    this.handle('progress:all', () => this.progress.all());
    this.handle('progress:update', (workId, pos) => this.progress.update(workId, pos));
    this.handle('progress:finished', (workId, finished) => { const r = this.progress.setFinished(workId, finished); this.progressSync.flushSoon(); return r; });
    for (const [channel, fn] of Object.entries({ ...this.progressSync.handlers(), ...this.favoritesSync.handlers() })) this.handle(channel, fn);

    this.handle('book:open', async (workId) => {
      const mine = this.shelf.getWork(workId);
      if (!mine && this.friends.getWork(workId)) return { ok: true, book: await this.friends.openWork(workId) };
      const w = mine || workById(workId);
      if (!w) return { ok: false, error: 'Esta obra não está mais no acervo.' };
      return { ok: true, book: await (mine ? this.shelf.openWork(w) : this.opener.open(w)) };
    });
    this.handle('book:close', (key) => { this.opener.close(key); this.shelf.opener.close(key); this.friends.closeBook(key); return { ok: true }; });
    this.handle('book:assets', () => ({ ok: true, pdfjs: `${this.stream.base()}/s/${this.stream.token}/pdfjs/` }));
    this.handle('book:cancel', (workId) => { this.cache.cancel(workId); this.shelf.cache.cancel(workId); this.friends.cancel(workId); return { ok: true }; });

    this.handle('library:status', () => ({
      ok: true, cacheBytes: this.cache.size(), pagesBytes: this.opener.pagesSize(), limitBytes: this.settings.get('cacheLimitGb') * GB,
      cached: [...[...works().filter((w) => this.cache.isCached(w)), ...this.shelf.works().filter((w) => this.shelf.isCached(w))].map((w) => w.id), ...this.friends.cachedIds()], downloadsDir: '',
    }));
    this.handle('library:clear', () => { this.opener.closeAll(); this.shelf.opener.closeAll(); this.friends.closeAll(); this.cache.clear(); this.opener.clearPages(); return { ok: true }; });
    this.handle('library:remove', (workId) => {
      const mine = this.shelf.getWork(workId);
      if (!mine && this.friends.getWork(workId)) { this.friends.removeCached(workId); return { ok: true }; }
      const w = mine || workById(workId);
      if (w) (mine ? this.shelf.cache : this.cache).remove(w);
      return { ok: true };
    });
    for (const [channel, fn] of Object.entries({ ...this.shelf.handlers(), ...this.friends.handlers(), ...this.offline.handlers(), ...this.requests.handlers() })) this.handle(channel, fn);
  }

  // ── Arquivos recebidos da tela (estante pessoal) ─────────────────────────

  /** Grava o arquivo em "recebidos" e o registra na estante. Devolve { ok, file: { token, name, size } }. */
  async receiveFile(req, rawName) {
    const name = path.basename(String(rawName).replace(/[\\/]+/g, '/')).replace(/[<>:"|?*\x00-\x1f]+/g, '_').slice(0, 180) || 'arquivo';
    if (this.shelf.status !== 'ready') throw Object.assign(new Error('A sua estante ainda não está aberta.'), { friendly: true });
    fs.mkdirSync(this.stagingDir, { recursive: true });
    const target = path.join(this.stagingDir, `${crypto.randomUUID()}-${name}`);
    const out = fs.createWriteStream(target);
    try {
      await new Promise((resolve, reject) => {
        req.on('error', reject);
        req.on('aborted', () => reject(Object.assign(new Error('O envio do arquivo foi interrompido.'), { friendly: true })));
        out.on('error', reject);
        out.on('finish', resolve);
        req.pipe(out);
      });
      const size = fs.statSync(target).size;
      if (!size) throw Object.assign(new Error('O arquivo chegou vazio.'), { friendly: true });
      return { ok: true, file: this.shelf.offer([{ path: target, name, size }])[0] };
    } catch (err) {
      out.destroy();
      fs.rm(target, { force: true }, () => {});
      throw err;
    }
  }

  // ── Servidor das telas ───────────────────────────────────────────────────

  async listen() {
    this.server = http.createServer((req, res) => this._handle(req, res).catch((err) => {
      console.error('[alexandria] erro ao responder:', err);
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('erro'); } else res.destroy();
    }));
    this.server.keepAliveTimeout = 5000;
    const tryPort = (port) => new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
    });
    try { await tryPort(this.o.port || 0); } catch (err) {
      if (err.code !== 'EADDRINUSE' || !this.o.port) throw err;
      await tryPort(0); // a porta de sempre está ocupada: qualquer uma livre
    }
    this.port = this.server.address().port;
    return this.port;
  }

  _tokenOk(token) {
    return !!token && token.length === this.token.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.token));
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/'); // ['', token, área, ...]
    const host = String(req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) { res.writeHead(404); res.end(); return; }
    // O app pergunta se o núcleo já subiu antes de abrir as telas
    if (parts[1] === 'health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
    if (!this._tokenOk(parts[1])) { res.writeHead(404); res.end(); return; }
    const area = parts[2];
    const rest = parts.slice(3).map((p) => decodeURIComponent(p));

    if (area === 'api' && rest[0] === 'rpc' && req.method === 'POST') {
      const body = await readBody(req, 2 * 1024 * 1024);
      let args = [];
      try { args = JSON.parse(body || '{}').args || []; } catch { args = []; }
      const result = await this.invoke(rest.slice(1).join('/'), args);
      const out = JSON.stringify(result === undefined ? null : result);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(out);
      return;
    }
    // Arquivo escolhido na tela para a estante: o corpo do pedido é o próprio arquivo, gravado
    // em "recebidos" sem passar pela memória
    if (area === 'api' && rest[0] === 'upload' && req.method === 'POST') {
      const result = await this.receiveFile(req, url.searchParams.get('name') || 'arquivo').catch((err) => ({ ok: false, error: friendlyError(err) }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    if (area === 'api' && rest[0] === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': alexandria\n\n');
      this.clients.add(res);
      const beat = setInterval(() => { try { res.write(': .\n\n'); } catch { /* fechou */ } }, 25000);
      req.on('close', () => { clearInterval(beat); this.clients.delete(res); });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    // Só as telas e o PDF.js; nada de caminhos livres do aparelho. Os endereços imitam as pastas
    // do leitor de desktop (src/renderer e node_modules), de onde as telas pedem o PDF.js
    let root = null;
    let rel = [];
    if (area === 'src' && rest[0] === 'web') { root = this.webDir; rel = rest.slice(1); }
    else if (area === 'node_modules' && rest[0] === 'pdfjs-dist') { root = this.pdfjsDir; rel = rest.slice(1); }
    if (!root || rel.some((p) => !p || p === '..' || p.includes('\0') || /[\\/]/.test(p))) { res.writeHead(404); res.end(); return; }
    const file = path.join(root, ...rel);
    let st;
    try { st = fs.statSync(file); } catch { st = null; }
    if (!st || !st.isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > max) { reject(Object.assign(new Error('Pedido grande demais.'), { friendly: true })); req.destroy(); return; }
      parts.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

module.exports = { AndroidCore };
