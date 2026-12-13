// O canal do Telegram no servidor: a conexão (login por QR, canal escolhido), a cópia de
// trabalho do catálogo do canal e a fila de envio — as mesmas peças do Admin de desktop
// (shared/telegram.js, shared/catalog-store.js, shared/upload-queue.js).
//
// O acervo do servidor fica no HD; o canal é um destino opcional. Nada vai para o Telegram
// sozinho: só quando você pede (ver channel-sync.js). Como o Admin de desktop continua
// publicando no mesmo canal, o catálogo é sempre JUNTADO ao que está lá, obra por obra, com a
// conferência depois de gravar — é o CatalogStore do Admin, sem mudanças.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { TelegramService } = require('./shared/telegram');
const { FakeTelegramService } = require('./shared/fake-telegram');
const { CatalogStore } = require('./shared/catalog-store');
const { UploadQueue, uploadLimit } = require('./shared/upload-queue');
const { SetupFile } = require('./shared/schema');
const { displayTitle, numberLabel } = require('./shared/catalog-view');
const { friendlyError, userError } = require('./shared/errors');
const { plural } = require('./shared/format');

const KIND_EMOJI = { comic: '💬', manga: '🎎', book: '📖', magazine: '📰' };
const RECHECK_MS = 5 * 60 * 1000;
const IMAGE_CACHE_LIMIT = 300 * 1024 * 1024;

/** Legenda da mensagem no canal (para quem abrir o canal no Telegram), igual à do Admin. */
function captionOf(w) {
  const num = numberLabel(w);
  const head = `${KIND_EMOJI[w.kind] || '📚'} ${displayTitle(w)}`;
  const sub = [w.series && !displayTitle(w).startsWith(w.series) ? `${w.series}${num ? ` ${num}` : ''}` : '', (w.authors || []).join(', '), w.publisher, w.year].filter(Boolean).join(' · ');
  return sub ? `${head}\n${sub}` : head;
}

class Channel extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./shared/store').SettingsStore} o.settings
   * @param {string} o.configDir
   * @param {string} o.appName
   * @param {string} o.version
   * @param {object} [o.telegram]      serviço pronto (testes)
   * @param {string} [o.fakeDir]       pasta de um canal de mentira (demonstração local)
   * @param {object} [o.catalog]       opções extras do CatalogStore (testes)
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ settings, configDir, appName, version, telegram = null, fakeDir = '', catalog = {}, log = () => {} }) {
    super();
    this.settings = settings;
    this.dir = path.join(configDir, 'telegram');
    this.cacheDir = path.join(configDir, 'cache', 'capas-do-canal');
    this.log = log;
    fs.mkdirSync(this.dir, { recursive: true });
    const opts = {
      getConfig: () => ({ apiId: settings.get('apiId'), apiHash: settings.get('apiHash'), session: settings.get('session') }),
      saveSession: (s) => settings.set({ session: s }),
      appName: `${appName} (servidor)`, appVersion: version,
    };
    this.fake = !telegram && !!fakeDir;
    this.telegram = telegram || (fakeDir ? new FakeTelegramService({ dir: fakeDir, ...opts }) : new TelegramService(opts));
    this.telegram.on('status', () => this._emitStatus());
    this.catalog = new CatalogStore({
      dir: this.dir, telegram: this.telegram, getChannelId: () => settings.get('channelId'), writer: `Alexandria Servidor · ${os.hostname()}`,
      // Cada publicação baixa o catálogo inteiro do canal, confere e envia tudo de novo. Num envio
      // grande ele muda a cada obra; publicar em seguida disputa a conexão com os arquivos e faz o
      // Telegram pedir pausa. Muita coisa na fila: uma publicação a cada 5 minutos; pouca: a cada
      // minuto; fila vazia: na hora (o mesmo do Admin).
      minPublishGapMs: () => { const n = this.queue?.activeCount() || 0; return n > 20 ? 5 * 60 * 1000 : n > 1 ? 60 * 1000 : 0; },
      ...catalog,
    });
    this.queue = new UploadQueue({ dir: this.dir, telegram: this.telegram, store: this.catalog, isPremium: () => this.isPremium(), captionFor: (job) => { const w = this.catalog.getWork(job.target?.workId); return w ? captionOf(w) : job.label; } });
    // A fila esvaziou: o que ficou esperando o intervalo mínimo é publicado agora
    this.queue.on('idle', () => this.catalog.schedulePublish());
    this.channelError = null;
    this.passwordWaiter = null;
    this.reconnectTimer = null;
    this.recheckTimer = null;
    this.imageLoads = new Map();
    this.started = false;
    this.catalog.on('merged', (m) => {
      const parts = [m.fromRemote && plural(m.fromRemote, 'obra nova ou alterada', 'obras novas ou alteradas'), m.removedRemote && plural(m.removedRemote, 'obra removida', 'obras removidas')].filter(Boolean);
      if (parts.length) this.emit('toast', 'info', `O catálogo do canal mudou em outro app: ${parts.join(', ')}.`);
    });
    this.catalog.on('warnings', (w) => this.emit('toast', 'warn', `${plural(w.length, 'obra do catálogo do canal foi ignorada', 'obras do catálogo do canal foram ignoradas')} por estar com problema.`));
    this.catalog.on('conflict', () => this.emit('toast', 'warn', 'A mesma obra foi editada aqui e em outro app. Abra o Acervo para escolher qual versão fica.'));
    this.catalog.on('publish-error', (msg) => this.log(`telegram: o catálogo não pôde ser publicado: ${msg}`));
  }

  isPremium() { return !!this.telegram.status?.user?.premium; }
  uploadLimit() { return uploadLimit(this.isPremium()); }
  hasCredentials() { return !!(this.settings.get('apiId') && this.settings.hasSecret('apiHash')); }
  /** Dá para enviar e ler agora? (logado, canal aberto e catálogo carregado) */
  ready() { return this.telegram.status?.state === 'ready' && !!this.telegram.channel && !!this.catalog.catalog; }

  // ── Conexão ──────────────────────────────────────────────────────────────

  /** Ao ligar o servidor: se já há login guardado, conecta e abre o canal em segundo plano. */
  start() {
    this.started = true;
    if (this.hasCredentials()) this.ensureConnected();
    this.recheckTimer = setInterval(() => { if (this.ready()) this.catalog.publish({ check: true }).catch(() => {}); }, RECHECK_MS);
    this.recheckTimer.unref?.();
    this.cleanImageCache();
  }

  /** Conecta, abre o canal salvo e carrega o catálogo. Em falha de rede, tenta de novo sozinho. */
  async ensureConnected() {
    clearTimeout(this.reconnectTimer);
    try {
      const st = await this.telegram.connect();
      if (st.state === 'ready' && this.settings.get('channelId')) await this.openChannel(this.settings.get('channelId'));
    } catch (err) {
      this._emitStatus();
      if (this.started) { this.reconnectTimer = setTimeout(() => this.ensureConnected(), 20000); this.reconnectTimer.unref?.(); }
      return false;
    }
    return true;
  }

  async openChannel(channelId) {
    try {
      const info = await this.telegram.useChannel(channelId);
      if (info.title !== this.settings.get('channelTitle')) this.settings.set({ channelTitle: info.title });
      this.channelError = null;
      this._emitStatus();
      await this.catalog.load();
      this.queue.setPaused(false);
      this.emit('ready', info);
      return info;
    } catch (err) {
      this.channelError = friendlyError(err);
      this._emitStatus();
      throw err;
    }
  }

  status() {
    const st = this.telegram.status || {};
    return {
      state: st.state || 'idle',
      user: st.user || null,
      error: st.error ? friendlyError(st.error) : null,
      channel: this.telegram.channelInfo && this.telegram.channel ? this.telegram.channelInfo : null,
      channelId: this.settings.get('channelId') || null,
      channelTitle: this.settings.get('channelTitle') || '',
      channelError: this.channelError || null,
      hasCredentials: this.hasCredentials(),
      apiId: this.settings.get('apiId') || null,
      demo: this.fake,
    };
  }

  _emitStatus() { this.emit('status', this.status()); }

  // ── Login (as mesmas funções que as telas comuns de shared/setup.js chamam) ──

  async setCredentials({ apiId, apiHash } = {}) {
    const s = this.settings;
    const id = Number(String(apiId || '').trim());
    // apiHash null = manter o que já está salvo
    const hash = apiHash == null ? s.get('apiHash') : String(apiHash).trim().toLowerCase();
    if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'O api_id é um número (ex.: 1234567).' };
    if (!/^[0-9a-f]{32}$/.test(hash)) return { ok: false, error: 'O api_hash tem 32 caracteres (letras de a até f e números).' };
    if (Number(s.get('apiId')) !== id || s.get('apiHash') !== hash) {
      s.set({ apiId: id, apiHash: hash, session: '' });
      await this._forget();
    }
    try { await this.telegram.connect(); } catch (err) { return { ok: false, error: friendlyError(err), status: this.status() }; }
    return { ok: true, status: this.status() };
  }

  /** O arquivo configuracao.alexandria gerado pelo Admin (credenciais + canal), enviado pelo navegador. */
  async importSetup(data) {
    let cfg;
    try { cfg = SetupFile.parse(typeof data === 'string' ? JSON.parse(data) : data); } catch {
      return { ok: false, error: 'Este arquivo não é uma configuração válida do Alexandria. Gere um novo no Alexandria Admin.' };
    }
    const s = this.settings;
    const changed = Number(s.get('apiId')) !== cfg.apiId || s.get('apiHash') !== cfg.apiHash.toLowerCase();
    s.set({ apiId: cfg.apiId, apiHash: cfg.apiHash.toLowerCase(), channelId: cfg.channelId, channelTitle: cfg.channelTitle });
    if (changed) { s.set({ session: '' }); await this._forget(); }
    this.ensureConnected();
    return { ok: true, channelTitle: cfg.channelTitle };
  }

  async loginQr() {
    const QRCode = require('qrcode');
    const user = await this.telegram.loginWithQr({
      onQr: async (url, expiresAt) => {
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, errorCorrectionLevel: 'M', color: { dark: '#1B1A16', light: '#ffffff' } });
        this.emit('qr', { url, dataUrl, expiresAt });
      },
      onPassword: (hint) => this._askPassword(hint),
      onPasswordError: (err) => this.emit('password-error', { message: friendlyError(err) }),
    });
    this._afterLogin();
    return { ok: true, user };
  }

  cancelLogin() {
    this.telegram.cancelLogin();
    if (this.passwordWaiter) { this.passwordWaiter(null); this.passwordWaiter = null; }
    return { ok: true };
  }

  async sendCode(phone) { return { ok: true, ...(await this.telegram.sendPhoneCode(phone)) }; }

  async signIn(code) {
    const user = await this.telegram.signInWithCode(code, {
      onPassword: (hint) => this._askPassword(hint),
      onPasswordError: (err) => this.emit('password-error', { message: friendlyError(err) }),
    });
    this._afterLogin();
    return { ok: true, user };
  }

  password(pw) {
    if (this.passwordWaiter) { this.passwordWaiter(pw || null); this.passwordWaiter = null; }
    return { ok: true };
  }

  _askPassword(hint) {
    return new Promise((resolve) => {
      if (this.passwordWaiter) this.passwordWaiter(null);
      this.passwordWaiter = resolve;
      this.emit('password-needed', { hint });
    });
  }

  _afterLogin() {
    const id = this.settings.get('channelId');
    if (id) this.openChannel(id).catch(() => {});
  }

  async logout() {
    this.queue.setPaused(true);
    await this.telegram.logout();
    this.emit('changed');
    return { ok: true };
  }

  async channels() { return { ok: true, channels: await this.telegram.listChannels() }; }

  async selectChannel(id) {
    const changed = this.settings.get('channelId') !== String(id);
    const info = await this.telegram.useChannel(id);
    this.settings.set({ channelId: String(id), channelTitle: info.title });
    this.channelError = null;
    if (changed) { this.queue.setPaused(true); this.catalog.reset(); }
    this._emitStatus();
    await this.catalog.load();
    this.queue.setPaused(false);
    this.emit('ready', info);
    return { ok: true, channel: info };
  }

  /** Credenciais trocadas: a sessão anterior não vale mais. */
  async _forget() {
    this.queue.setPaused(true);
    this.catalog.reset();
    try { await this.telegram.reset(); } catch { /* já estava desconectado */ }
  }

  // ── Capas das obras que só existem no canal (cache em disco, como nos apps de desktop) ──

  _imagePath(messageId) { return path.join(this.cacheDir, `${this.settings.get('channelId') || 'x'}-${Number(messageId)}.jpg`); }

  /** Arquivo da capa (baixa na primeira vez). null se não deu. A mesma capa pedida duas vezes baixa uma vez só. */
  imageFile(messageId) {
    const key = Number(messageId);
    if (!Number.isInteger(key) || key <= 0) return Promise.resolve(null);
    if (!this.imageLoads.has(key)) this.imageLoads.set(key, this._loadImage(key).finally(() => this.imageLoads.delete(key)));
    return this.imageLoads.get(key);
  }

  async _loadImage(id) {
    const file = this._imagePath(id);
    try { await fs.promises.access(file); const now = new Date(); fs.utimes(file, now, now, () => {}); return file; } catch { /* não está no cache */ }
    if (!this.ready()) return null;
    const buffer = await this.telegram.downloadImage(id).catch(() => null);
    if (!buffer?.length) return null;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const part = `${file}.${process.pid}.part`;
    await fs.promises.writeFile(part, buffer);
    await fs.promises.rename(part, file);
    return file;
  }

  /** Mantém o cache de capas abaixo de 300 MB (apaga as menos usadas) e limpa downloads cortados. */
  cleanImageCache(limit = IMAGE_CACHE_LIMIT) {
    let files;
    try { files = fs.readdirSync(this.cacheDir).map((f) => { const p = path.join(this.cacheDir, f); const s = fs.statSync(p); return { p, size: s.size, t: s.mtimeMs, part: f.endsWith('.part') }; }); } catch { return; }
    for (const f of files.filter((x) => x.part)) fs.rm(f.p, { force: true }, () => {});
    files = files.filter((x) => !x.part).sort((a, b) => a.t - b.t);
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files) {
      if (total <= limit) break;
      try { fs.rmSync(f.p, { force: true }); total -= f.size; } catch { /* em uso: fica para a próxima */ }
    }
  }

  shutdown() {
    this.started = false;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.recheckTimer);
    clearTimeout(this.catalog.timer);
    clearTimeout(this.catalog.verifyTimer);
    this.queue.setPaused(true);
    this.queue.current?.ac.abort();
    try { this.queue.flush(); } catch { /* nada a gravar */ }
    if (this.passwordWaiter) { this.passwordWaiter(null); this.passwordWaiter = null; }
    try { this.telegram.cancelLogin(); } catch { /* sem login em andamento */ }
    Promise.resolve(this.telegram.disconnect?.()).catch(() => {});
  }
}

module.exports = { Channel, captionOf };
