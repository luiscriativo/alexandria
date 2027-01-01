// Núcleo comum aos dois apps (Player e Admin), no processo principal do Electron:
// configurações com segredos criptografados, conexão com o Telegram, login, escolha do canal,
// servidor de streaming, cache de capas, diagnóstico, atualização automática, janela e
// ganchos de desenvolvimento.
'use strict';

const { app, BrowserWindow, ipcMain, nativeTheme, safeStorage, shell, Notification, dialog, powerMonitor, session } = require('electron');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const { EventEmitter } = require('events');
const QRCode = require('qrcode');

const { SettingsStore, readJson } = require('./store');
const { TelegramService } = require('./telegram');
const { FakeTelegramService } = require('./fake-telegram');
const { StreamServer } = require('./stream-server');
const { friendlyError, isCancel } = require('./errors');
const { parseCatalog } = require('./catalog');
const { SetupFile } = require('./schema');
const { Updater } = require('./updater');
const { formatBytes } = require('./format');
const { ensureStartMenuShortcut } = require('./win-shortcut');
const { Reconnector } = require('./reconnect');

/** Argumento de desenvolvimento (--nome=valor). Ignorado no app instalado. */
function devArg(name) {
  if (app.isPackaged) return null;
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
}

/** Perfil separado (testes/demonstração). Precisa rodar antes do requestSingleInstanceLock. */
function applyDevProfile() {
  const ud = devArg('user-data');
  if (ud) app.setPath('userData', path.resolve(ud));
}

const THEME_BG = { dark: '#12110E', light: '#E8E2D2' };

class AppCore extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.appName
   * @param {object} [o.defaults]          configurações padrão do app
   * @param {string[]} [o.secretKeys]      segredos extras (ex.: chave de algum serviço)
   * @param {object} [o.settingsRules]     { chave: (valor) => valor normalizado | lança erro }
   * @param {string} o.rendererDir         pasta do index.html
   * @param {string} o.preload
   * @param {object} [o.window]            tamanho da janela
   */
  constructor(o) {
    super();
    this.o = o;
    // Cache do navegador interno pequeno: as capas já ficam guardadas uma vez em cache/images.
    // O endereço delas leva um código que muda a cada abertura do app, então o Chromium
    // guardava uma cópia nova da mesma capa a cada vez (dezenas de cópias, centenas de MB).
    app.commandLine.appendSwitch('disk-cache-size', String(50 * 1024 * 1024));
    this.appName = o.appName;
    this.win = null;
    this.quitting = false;
    this.notifications = new Set();
    this.passwordWaiter = null;
    this.imageLoads = new Map(); // id da capa → download em andamento
    this.demoDir = devArg('demo') ? path.resolve(devArg('demo')) : null;
  }

  // ── Inicialização ────────────────────────────────────────────────────────

  init() {
    const ud = app.getPath('userData');
    this.cacheDir = path.join(ud, 'cache');
    // As cópias da sessão anterior não servem mais (o código do endereço mudou): apaga ao abrir
    session.defaultSession.clearCache().catch(() => {});
    const canEncrypt = safeStorage.isEncryptionAvailable();
    this.secureStorage = canEncrypt;
    this.settings = new SettingsStore(path.join(ud, 'settings.json'), {
      defaults: { theme: 'system', apiId: null, channelId: null, channelTitle: '', welcomeDone: false, ...this.o.defaults },
      secretKeys: ['apiHash', 'session', ...(this.o.secretKeys || [])],
      crypto: canEncrypt
        ? { encrypt: (t) => safeStorage.encryptString(t).toString('base64'), decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')) }
        : { encrypt: (t) => `plain:${Buffer.from(t).toString('base64')}`, decrypt: (s) => Buffer.from(s.replace(/^plain:/, ''), 'base64').toString() },
    });
    nativeTheme.themeSource = this.settings.get('theme');
    // Demonstração (só em desenvolvimento): já entra configurado, a menos que --demo-fresh
    if (this.demoDir && !this.settings.hasSecret('apiHash') && !process.argv.includes('--demo-fresh')) {
      this.settings.set({ apiId: 123456, apiHash: '0123456789abcdef0123456789abcdef', session: 'demo-session', channelId: '1001', channelTitle: 'Biblioteca de Alexandria', welcomeDone: true });
    }

    const telegramOpts = {
      getConfig: () => ({ apiId: this.settings.get('apiId'), apiHash: this.settings.get('apiHash'), session: this.settings.get('session') }),
      saveSession: (s) => this.settings.set({ session: s }),
      appName: this.appName,
      appVersion: app.getVersion(),
    };
    this.telegram = this.demoDir ? new FakeTelegramService({ dir: this.demoDir, ...telegramOpts }) : new TelegramService(telegramOpts);
    this.telegram.on('status', () => this.sendTelegramStatus());
    // Sem conexão, tenta de novo sozinho; com a internet de volta, na hora (shared/main/reconnect.js)
    this.link = new Reconnector({
      telegram: this.telegram,
      afterReady: async () => { if (this.settings.get('channelId')) await this.openChannel(this.settings.get('channelId')); },
      settled: () => this.telegram.status.state === 'ready' && (!this.settings.get('channelId') || !!this.telegram.channel),
      onFail: () => this.sendTelegramStatus(),
    });

    this.stream = new StreamServer({
      resolveFile: async (id) => { await this.waitForChannel(); return this.telegram.fileSource(Number(id)); },
      resolveImage: (id) => this.resolveImage(id),
      onError: (err) => { if (!isCancel(err)) this.send('stream:error', { message: friendlyError(err) }); },
    });
    this.stream.on('stats', (s) => this.send('stream:stats', s));

    this.registerIpc();
    this.updater = new Updater();
    this.updater.on('status', (st) => { this.send('update', st); this.emit('update', st); });
    // Com a janela na frente, quem pergunta e avisa é a própria tela (shared/renderer/update.js);
    // o aviso do sistema fica para quando o app está minimizado ou atrás de outra janela
    const away = () => !this.win || this.win.isDestroyed() || !this.win.isVisible() || this.win.isMinimized() || !this.win.isFocused();
    this.updater.on('available', (st) => { if (away()) this.notify(`Nova versão do ${this.appName}: ${st.version}`, st.manual ? 'Clique para ver e baixar.' : 'Clique para ver e atualizar.'); });
    this.updater.on('downloaded', (st) => { if (away()) this.notify('Atualização pronta', `A versão ${st.version} entra quando você reiniciar o ${this.appName} (ou na próxima vez que abrir).`); });
    this.updater.on('up-to-date', (st) => this.toast('success', `Você está na versão mais recente (v${st.current}).`));
    this.updater.on('failed', (st) => { this.quitting = false; this.toast('error', st.error); }); // se falhou ao reiniciar, o app continua aberto

    powerMonitor.on('resume', () => setTimeout(() => this.ensureConnected(), 3000));
    // Windows instalado: atalho do Menu Iniciar com ícone, antes de o Electron criar o dele (ver win-shortcut.js)
    ensureStartMenuShortcut();
  }

  async start() {
    await this.stream.start();
    this.updater.start();
    this.cleanImageCache();
    await this.ensureConnected();
  }

  /** Conecta, abre o canal salvo e avisa o app. Em caso de falha de rede, tenta de novo sozinho. */
  ensureConnected() { return this.link.ensure(); }

  /**
   * A janela voltou para a frente ou (online) a internet acabou de voltar: sem conexão, ou sem o
   * canal aberto, tenta agora em vez de esperar a próxima tentativa. Com tudo no lugar, nada muda.
   */
  wake(o) { return this.link.wake(o); }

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

  /**
   * Espera o canal abrir (no máximo `ms`). Ao abrir o app, as capas do catálogo guardado são
   * pedidas antes de a conexão terminar; sem isso falhariam todas de uma vez.
   */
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

  // ── Imagens (capas) com cache em disco ───────────────────────────────────

  imageCachePath(id) {
    return path.join(this.cacheDir, 'images', `${this.settings.get('channelId') || 'x'}-${Number(id)}.jpg`);
  }

  /** A mesma capa pedida duas vezes ao mesmo tempo (grade + destaque) é baixada uma vez só. */
  resolveImage(id) {
    const key = Number(id);
    if (!this.imageLoads.has(key)) {
      this.imageLoads.set(key, this._loadImage(key).finally(() => this.imageLoads.delete(key)));
    }
    return this.imageLoads.get(key);
  }

  async _loadImage(id) {
    const file = this.imageCachePath(id);
    try {
      // Leitura assíncrona: com muitas capas no cache, a síncrona segurava o processo principal
      const buffer = await fs.promises.readFile(file);
      const now = new Date();
      fs.utimes(file, now, now, () => {});
      return { buffer, mimeType: 'image/jpeg' };
    } catch { /* não está no cache */ }
    await this.waitForChannel();
    // Durante uma pausa pedida pelo Telegram a capa fica na ficha, sem aviso de erro a cada uma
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

  /** "Limpar capas": as capas guardadas e as cópias do navegador interno. */
  async clearImageCache() {
    fs.rmSync(path.join(this.cacheDir, 'images'), { recursive: true, force: true, maxRetries: 3 });
    await session.defaultSession.clearCache().catch(() => {});
  }

  // ── Janela ───────────────────────────────────────────────────────────────

  createWindow() {
    const w = this.o.window || {};
    const state = readJson(path.join(app.getPath('userData'), 'window.json'), {});
    const dark = nativeTheme.shouldUseDarkColors;
    this.win = new BrowserWindow({
      width: state.width || w.width || 1280,
      height: state.height || w.height || 800,
      x: state.x, y: state.y,
      minWidth: w.minWidth || 900,
      minHeight: w.minHeight || 600,
      show: false,
      backgroundColor: dark ? THEME_BG.dark : THEME_BG.light,
      title: this.appName,
      icon: this.o.icon,
      titleBarStyle: 'hidden',
      ...(process.platform === 'darwin'
        ? { trafficLightPosition: { x: 16, y: 18 } }
        : { titleBarOverlay: this.overlayColors() }),
      webPreferences: { preload: this.o.preload, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });
    if (state.maximized) this.win.maximize();
    this.win.once('ready-to-show', () => this.win.show());
    // macOS em desenvolvimento: ícone do app no Dock (senão aparece o do Electron)
    if (process.platform === 'darwin' && !app.isPackaged && this.o.icon) app.dock?.setIcon(this.o.icon);
    this.win.loadFile(path.join(this.o.rendererDir, 'index.html'));

    // Nunca navegar para fora do app (ex.: arquivo solto na janela); links abrem no navegador
    this.win.webContents.on('will-navigate', (e, url) => {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    });
    this.win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });

    const saveBounds = () => {
      if (!this.win || this.win.isDestroyed() || this.win.isFullScreen()) return;
      const b = this.win.getNormalBounds();
      try { fs.writeFileSync(path.join(app.getPath('userData'), 'window.json'), JSON.stringify({ ...b, maximized: this.win.isMaximized() })); } catch { /* sem problema */ }
    };
    this.win.on('resize', saveBounds);
    this.win.on('move', saveBounds);
    this.win.on('focus', () => this.wake());
    this.win.on('enter-full-screen', () => this.send('win:fullscreen', true));
    this.win.on('leave-full-screen', () => this.send('win:fullscreen', false));
    nativeTheme.on('updated', () => {
      if (process.platform !== 'darwin' && this.win && !this.win.isDestroyed()) this.win.setTitleBarOverlay(this.overlayColors());
      this.send('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
    });
    return this.win;
  }

  overlayColors() {
    const dark = nativeTheme.shouldUseDarkColors;
    return { color: '#00000000', symbolColor: dark ? '#E8E0CC' : '#1B1A16', height: 44 };
  }

  showMain() {
    if (!this.win || this.win.isDestroyed()) return;
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
  }

  send(channel, data) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(channel, data);
  }

  toast(kind, message, action) { this.send('toast', { kind, message, action }); }

  notify(title, body, onClick) {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: this.o.icon, silent: false });
    this.notifications.add(n); // sem a referência viva, o clique se perde no Windows
    const done = () => this.notifications.delete(n);
    n.on('click', () => { done(); this.showMain(); onClick?.(); });
    n.on('close', done);
    n.show();
    // O Electron grava o atalho do Menu Iniciar (sem ícone) na primeira notificação: confere depois
    if (!this.shortcutChecked) { this.shortcutChecked = true; setTimeout(() => ensureStartMenuShortcut(), 5000); }
  }

  // ── Diagnóstico ──────────────────────────────────────────────────────────

  async diagnostics(extra = []) {
    const checks = [];
    const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix });

    const online = await new Promise((resolve) => {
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

    add('Este computador', 'storage', 'Armazenamento seguro das senhas', this.secureStorage ? 'ok' : 'warn',
      this.secureStorage ? 'As credenciais e a sessão ficam criptografadas pelo sistema.' : 'O sistema não oferece cofre de senhas (comum em Linux sem chaveiro): os dados ficam só ofuscados.', null);
    add('Este computador', 'stream', 'Servidor local de leitura', this.stream.port ? 'ok' : 'error',
      this.stream.port ? `Ativo (porta ${this.stream.port}, só neste computador).` : 'Não iniciou.', null);
    const webCache = await session.defaultSession.getCacheSize().catch(() => 0);
    add('Este computador', 'cache', 'Cache de capas', 'ok', `${formatBytes(this.imageCacheSize())} de capas (limite de 300 MB, limpo automaticamente)${webCache > 1024 * 1024 ? ` + ${formatBytes(webCache)} de cópias temporárias (apagadas ao abrir o app)` : ''}.`, { id: 'clear-cache', label: 'Limpar' });

    for (const fn of extra) {
      try { checks.push(...(await fn(st))); } catch (err) { add('Outros', 'extra', 'Verificação', 'error', friendlyError(err), null); }
    }
    return checks;
  }

  // ── Arquivo de configuração (Admin exporta, Player importa) ─────────────

  async importSetup() {
    const r = await dialog.showOpenDialog(this.win, {
      title: 'Abrir arquivo de configuração do Alexandria',
      filters: [{ name: 'Configuração do Alexandria', extensions: ['alexandria', 'json'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    let data;
    try { data = SetupFile.parse(JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'))); } catch {
      return { ok: false, error: 'Este arquivo não é uma configuração válida do Alexandria. Gere um novo no Alexandria Admin.' };
    }
    const changed = Number(this.settings.get('apiId')) !== data.apiId || this.settings.get('apiHash') !== data.apiHash;
    this.settings.set({ apiId: data.apiId, apiHash: data.apiHash, channelId: data.channelId, channelTitle: data.channelTitle });
    if (changed) { this.settings.set({ session: '' }); await this.telegram.reset(); }
    this.ensureConnected();
    return { ok: true, channelTitle: data.channelTitle };
  }

  // ── IPC ──────────────────────────────────────────────────────────────────

  handle(channel, fn) {
    ipcMain.handle(channel, async (_e, ...args) => {
      try { return await fn(...args); } catch (err) {
        if (isCancel(err)) return { ok: false, canceled: true };
        return { ok: false, error: friendlyError(err) };
      }
    });
  }

  registerIpc() {
    const s = this.settings;
    const rules = {
      theme: (v) => { if (!['system', 'light', 'dark'].includes(v)) throw new Error('Tema inválido'); nativeTheme.themeSource = v; return v; },
      welcomeDone: (v) => !!v,
      ...(this.o.settingsRules || {}),
    };

    this.handle('app:info', () => ({
      name: this.appName, version: app.getVersion(), platform: process.platform, demo: !!this.demoDir, dev: !app.isPackaged,
      streamBase: this.stream.base(), imageBase: `${this.stream.base()}/img/${this.stream.token}/`, fileBase: `${this.stream.base()}/f/${this.stream.token}/`,
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    }));
    this.handle('settings:get', () => s.publicView());
    this.handle('settings:set', (patch) => {
      const clean = {};
      for (const [k, v] of Object.entries(patch || {})) {
        if (!rules[k]) throw new Error(`Configuração desconhecida: ${k}`);
        clean[k] = rules[k](v);
      }
      s.set(clean);
      this.emit('settings', clean);
      return { ok: true, settings: s.publicView() };
    });

    this.handle('tg:status', () => this.telegramStatus());
    this.handle('tg:setCredentials', async ({ apiId, apiHash }) => {
      const id = Number(String(apiId || '').trim());
      // apiHash null = manter o que já está salvo
      const hash = apiHash == null ? s.get('apiHash') : String(apiHash).trim().toLowerCase();
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'O api_id é um número (ex.: 1234567).' };
      if (!/^[0-9a-f]{32}$/.test(hash)) return { ok: false, error: 'O api_hash tem 32 caracteres (letras de a até f e números).' };
      const changed = Number(s.get('apiId')) !== id || s.get('apiHash') !== hash;
      if (changed) {
        s.set({ apiId: id, apiHash: hash, session: '' });
        await this.telegram.reset();
      }
      try {
        await this.telegram.connect();
      } catch (err) {
        return { ok: false, error: friendlyError(err), status: this.telegramStatus() };
      }
      return { ok: true, status: this.telegramStatus() };
    });
    this.handle('tg:connect', async () => { const ok = await this.ensureConnected(); return { ok, status: this.telegramStatus() }; });
    // A tela avisa que a internet voltou (o evento "online" do navegador interno, pelo preload)
    this.handle('app:resume', (o) => { this.wake({ online: !!o?.online }); return { ok: true }; });

    this.handle('tg:loginQr', async () => {
      const user = await this.telegram.loginWithQr({
        onQr: async (url, expiresAt) => {
          const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, errorCorrectionLevel: 'M', color: { dark: '#1B1A16', light: '#ffffff' } });
          this.send('tg:qr', { url, dataUrl, expiresAt });
        },
        onPassword: (hint) => this.askPassword(hint),
        onPasswordError: (err) => this.send('tg:password-error', { message: friendlyError(err) }),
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
      const user = await this.telegram.signInWithCode(code, {
        onPassword: (hint) => this.askPassword(hint),
        onPasswordError: (err) => this.send('tg:password-error', { message: friendlyError(err) }),
      });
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

    this.handle('setup:import', () => this.importSetup());
    this.handle('diag:run', () => this.diagnostics(this.o.extraChecks ? [this.o.extraChecks] : []));
    this.handle('cache:clear', async () => { await this.clearImageCache(); return { ok: true }; });
    this.handle('shell:open', (url) => {
      if (!/^(https?:\/\/|tg:\/\/)/.test(String(url))) return { ok: false };
      shell.openExternal(url);
      return { ok: true };
    });
    this.handle('win:setFullScreen', (on) => { this.win?.setFullScreen(!!on); return { ok: true }; });
    this.handle('win:isFullScreen', () => !!this.win?.isFullScreen());

    this.handle('update:status', () => this.updater.status);
    this.handle('update:check', () => this.updater.check(true));
    this.handle('update:download', () => this.updater.download());
    this.handle('update:cancel', () => this.updater.cancel());
    this.handle('update:install', () => this.installUpdate());

    if (!app.isPackaged) {
      this.handle('dev:capture', async (file) => {
        const img = await this.win.webContents.capturePage();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, img.toPNG());
        return { ok: true, file };
      });
      this.handle('dev:exec', (code) => this.win.webContents.executeJavaScript(code));
      this.handle('dev:emit', (channel, data) => { this.send(channel, data); return { ok: true }; });
    }
  }

  askPassword(hint) {
    return new Promise((resolve) => {
      if (this.passwordWaiter) this.passwordWaiter(null);
      this.passwordWaiter = resolve;
      this.send('tg:password-needed', { hint });
      this.showMain();
    });
  }

  installUpdate() {
    const busy = this.o.isBusy?.();
    if (busy) {
      this.toast('warn', `${busy} Termine antes de instalar a atualização.`);
      return { ok: false, error: 'busy' };
    }
    this.quitting = true;
    if (!this.updater.install()) { this.quitting = false; return { ok: false, error: 'not-ready' }; }
    return { ok: true };
  }

  async shutdown() {
    this.link?.stop();
    try { await this.stream.stop(); } catch { /* fechando */ }
    try { await this.telegram.disconnect(); } catch { /* fechando */ }
  }
}

/** Lê e valida o catálogo de um texto (atalho para os apps). */
function catalogFromText(text) { return parseCatalog(text); }

module.exports = { AppCore, applyDevProfile, devArg, catalogFromText };
