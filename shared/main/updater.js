// Atualização automática pelas releases do GitHub (electron-updater):
//  - Windows (instalador) e Linux (AppImage): o app pergunta, baixa mostrando o andamento (dá
//    para cancelar) e instala sozinho, SEM abrir o assistente do instalador: "Reiniciar agora"
//    fecha, atualiza e reabre; "mais tarde" instala quando o app for fechado;
//  - macOS sem certificado da Apple, Windows portátil e Linux .deb/.rpm: o sistema não
//    deixa o app se substituir sozinho, então o aviso abre a página da release ("manual").
//
// Nada fica sobrando no computador: o instalador baixado sai depois de usado, o pedaço de um
// download cancelado sai na hora, e a cópia do instalador que o Windows guardaria para baixar
// "só a diferença" também (por isso, no Windows, o download é sempre o instalador inteiro).
// A faxina está em update-cache.js.
//
// Para ver o fluxo inteiro sem publicar uma versão (só em desenvolvimento): --update-sim
// (update-sim.js). Com o app empacotado e um servidor local: --update-feed=http://127.0.0.1:<porta>/
const { spawnSync } = require('child_process');
const path = require('path');
const { EventEmitter } = require('events');
const { sweepUpdateCache } = require('./update-cache');

const RELEASES_URL = 'https://github.com/luiscriativo/alexandria/releases';
const FIRST_CHECK_MS = 10 * 1000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;
const SWEEP_AGAIN_MS = [5 * 1000, 30 * 1000, 3 * 60 * 1000]; // novas passadas da faxina depois de abrir

function manualReason() {
  if (process.platform === 'darwin') {
    // O instalador nativo do Mac só aceita atualizações de apps assinados com Team ID
    const bundle = path.resolve(process.execPath, '..', '..', '..');
    const r = spawnSync('codesign', ['-dv', bundle], { encoding: 'utf8' });
    return /TeamIdentifier=(?!not set)/.test(`${r.stdout || ''}${r.stderr || ''}`) ? null : 'mac';
  }
  if (process.platform === 'win32' && process.env.PORTABLE_EXECUTABLE_DIR) return 'portable';
  if (process.platform === 'linux' && !process.env.APPIMAGE) return 'linux-package';
  return null;
}

function friendlyError(err) {
  const m = String(err?.message || err || '');
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|net::ERR|socket hang up|network/i.test(m)) return 'Sem conexão com o GitHub para a atualização. Confira a internet e tente de novo.';
  // O GitHub responde 404 tanto sem versões publicadas quanto para repositório privado
  if (/404|Cannot find latest|No published versions|Cannot find .*\.yml/i.test(m)) return 'Não foi possível ver as versões no GitHub: ainda não há versão publicada, ou o repositório está privado (o app procura atualizações sem login).';
  if (/rate limit|403/i.test(m)) return 'O GitHub limitou as consultas por agora. Tente mais tarde.';
  if (/sha512 checksum mismatch/i.test(m)) return 'O download veio corrompido. Tente baixar de novo.';
  if (/ENOSPC/i.test(m)) return 'Não há espaço livre no disco para baixar a atualização.';
  return `Não foi possível atualizar: ${m.split('\n')[0].slice(0, 160)}`;
}

class Updater extends EventEmitter {
  /**
   * Sem argumentos no app. As opções existem para os testes, que rodam sem o Electron.
   * @param {object} [o]
   * @param {{ app: object, shell: object }} [o.electron]
   * @param {() => object} [o.loadUpdater]   devolve o autoUpdater (padrão: o do electron-updater)
   * @param {() => object} [o.newToken]      devolve um sinal de cancelamento (cancel(), cancelled)
   * @param {string | null} [o.manual]       força o modo manual ('mac', 'portable'…) ou o automático (null)
   * @param {string[]} [o.argv]
   * @param {boolean} [o.timers]             false: não agenda as verificações (testes)
   * @param {number} [o.installDelayMs]      quanto "Reiniciando…" fica na tela antes de o app fechar
   */
  constructor(o = {}) {
    super();
    this.o = o;
    const electron = o.electron || require('electron');
    this.app = electron.app;
    this.shell = electron.shell;
    this.argv = o.argv || process.argv;
    this.status = { state: 'idle', current: this.app.getVersion(), version: null, percent: 0, manual: false, error: null, checkedAt: null };
    this.updater = null;
    this.manual = null;
    this.userInitiated = false;
    this.cancelToken = null;
    this.pendingVersion = null; // versão mais nova já baixada numa abertura anterior ("reiniciar mais tarde")
    this.ready = Promise.resolve();
  }

  _set(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  start() {
    const sim = !this.app.isPackaged && this.argv.find((a) => a === '--update-sim' || a.startsWith('--update-sim='));
    if (!this.app.isPackaged && !sim && !this.o.loadUpdater) {
      this._set({ state: 'dev' }); // em desenvolvimento não há o que atualizar
      return;
    }
    this.manual = 'manual' in this.o ? this.o.manual : sim ? null : manualReason();
    let autoUpdater;
    try {
      if (this.o.loadUpdater) autoUpdater = this.o.loadUpdater();
      else if (sim) autoUpdater = new (require('./update-sim').SimUpdater)({ app: this.app, mode: sim.split('=')[1] || '' });
      else ({ autoUpdater } = require('electron-updater'));
    } catch (e) {
      this._set({ state: 'error', error: friendlyError(e) });
      return;
    }
    this.updater = autoUpdater;
    autoUpdater.autoDownload = false;                // o usuário decide quando baixar
    autoUpdater.autoInstallOnAppQuit = !this.manual; // já baixada: instala (em silêncio) ao fechar o app
    autoUpdater.logger = null;
    // Windows: sempre o instalador inteiro. Baixar "só a diferença" exige deixar no computador uma
    // cópia do instalador da versão atual (mais de 100 MB por app), e a ideia é não deixar nada
    if (process.platform === 'win32') autoUpdater.disableDifferentialDownload = true;
    // Teste do fluxo de atualização com um servidor local: --update-feed=http://127.0.0.1:<porta>/
    const feed = this.argv.find((a) => a.startsWith('--update-feed='))?.slice('--update-feed='.length);
    if (feed && /^http:\/\/127\.0\.0\.1(:\d+)?\//.test(feed)) autoUpdater.setFeedURL({ provider: 'generic', url: feed });

    // Com o aviso de versão nova já na tela, a procura automática (a cada 6 horas) não mexe nele:
    // sem isto o aviso sumia e voltava a cada procura, e o aviso do sistema se repetia
    const quiet = () => !this.userInitiated && this.status.state === 'available';
    autoUpdater.on('checking-for-update', () => { if (!quiet() && !['downloading', 'downloaded', 'installing'].includes(this.status.state)) this._set({ state: 'checking', error: null }); });
    autoUpdater.on('update-available', (info) => {
      // O electron-updater repete este evento durante o download: não volta o estado
      if (['downloading', 'downloaded', 'installing'].includes(this.status.state)) return;
      const found = { version: info.version, manual: !!this.manual, checkedAt: Date.now(), notesUrl: `${RELEASES_URL}/tag/v${info.version}`, error: null };
      // Esta versão já foi baixada numa abertura anterior (a pessoa escolheu atualizar e deixou
      // para reiniciar depois): não pergunta nem baixa de novo, só confere o arquivo e avisa
      if (!this.manual && this.pendingVersion && this.pendingVersion === info.version) {
        this.status = { ...this.status, ...found, resumed: true };
        this._download();
        return;
      }
      // Guardada estava outra versão (saiu uma mais nova nesse meio-tempo): não serve mais
      if (this.pendingVersion) this._sweep({ keepPending: false });
      const again = quiet() && this.status.version === info.version; // a mesma versão, achada de novo
      this._set({ state: 'available', ...found, resumed: false });
      if (!again) this.emit('available', this.status);
    });
    autoUpdater.on('update-not-available', () => {
      if (this.pendingVersion) this._sweep({ keepPending: false }); // a versão guardada saiu do ar
      this._set({ state: 'not-available', checkedAt: Date.now() });
      if (this.userInitiated) this.emit('up-to-date', this.status);
    });
    autoUpdater.on('download-progress', (p) => {
      if (this.status.state !== 'downloading') return; // um aviso atrasado, depois de cancelar ou terminar
      this._set({ percent: Math.min(100, Math.round(p.percent || 0)), bytesPerSecond: p.bytesPerSecond, transferred: p.transferred, total: p.total });
    });
    autoUpdater.on('update-downloaded', (info) => {
      this.cancelToken = null;
      this.pendingVersion = null;
      this._set({ state: 'downloaded', version: info.version, percent: 100 });
      this.emit('downloaded', this.status);
    });
    autoUpdater.on('error', (err) => {
      if (this.cancelToken?.cancelled) return; // a pessoa cancelou: não é um erro
      const wasDownloading = this.status.state === 'downloading';
      // Falhas da verificação automática em segundo plano não incomodam o usuário
      if (!this.userInitiated && !wasDownloading) { this._set(quiet() ? { checkedAt: Date.now() } : { state: 'idle', checkedAt: Date.now() }); return; }
      this.cancelToken = null;
      this._set({ state: 'error', error: friendlyError(err) });
      if (wasDownloading) this._sweep({ keepPending: false }); // o pedaço baixado não fica no disco
      this.emit('failed', this.status);
    });

    // Antes de qualquer verificação: tira o que uma atualização anterior deixou
    this.ready = this._sweep();
    if (this.o.timers === false) return;
    // …e de novo logo depois. Quando é o instalador que reabre o app ("Reiniciar agora"), ele ainda
    // está terminando nesse instante: o arquivo dele está em uso e a cópia que ele grava pode chegar
    // depois da primeira passada
    for (const ms of SWEEP_AGAIN_MS) setTimeout(() => { if (!['downloading', 'downloaded', 'installing'].includes(this.status.state)) this._sweep(); }, ms).unref?.();
    setTimeout(() => this.check(false), FIRST_CHECK_MS).unref?.();
    setInterval(() => { if (!['downloading', 'downloaded', 'installing'].includes(this.status.state)) this.check(false); }, INTERVAL_MS).unref?.();
  }

  /** A pasta em que a biblioteca guarda os downloads (null se ela não informar). */
  async _cacheDir() {
    try { return (await this.updater.getOrCreateDownloadHelper?.())?.cacheDir || null; } catch { return null; }
  }

  /** Faxina da pasta da atualização (update-cache.js). Nunca com uma atualização pronta esperando o reinício. */
  async _sweep({ keepPending = true } = {}) {
    if (!this.updater || this.manual || ['downloaded', 'installing'].includes(this.status.state)) return;
    try {
      const r = sweepUpdateCache({ cacheDir: await this._cacheDir(), currentVersion: this.app.getVersion(), keepPending });
      this.pendingVersion = r.pendingVersion;
    } catch { this.pendingVersion = null; }
  }

  async check(userInitiated = true) {
    if (!this.updater) return this.status;
    if (['checking', 'downloading', 'installing'].includes(this.status.state)) return this.status;
    await this.ready;
    this.userInitiated = userInitiated;
    try { await this.updater.checkForUpdates(); } catch { /* tratado no evento 'error' */ }
    return this.status;
  }

  /** "Atualizar": baixa a versão nova (ou, no modo manual, abre a página dela). */
  async download() {
    if (!this.updater || (this.status.state !== 'available' && this.status.state !== 'error')) return this.status;
    if (this.manual) {
      await this.shell.openExternal(this.status.version ? `${RELEASES_URL}/tag/v${this.status.version}` : `${RELEASES_URL}/latest`);
      return this.status;
    }
    return this._download();
  }

  async _download() {
    this.userInitiated = true;
    const token = this.o.newToken ? this.o.newToken() : new (require('builder-util-runtime').CancellationToken)();
    this.cancelToken = token;
    this._set({ state: 'downloading', percent: 0, transferred: 0, total: 0, bytesPerSecond: 0, error: null });
    try { await this.updater.downloadUpdate(token); } catch { /* tratado no evento 'error' (ou foi cancelado) */ }
    if (token.cancelled && this.cancelToken === token) {
      // Cancelado: o que já tinha sido baixado sai do disco e a versão continua disponível
      this.cancelToken = null;
      await this._sweep({ keepPending: false });
      this._set({ state: 'available', percent: 0, transferred: 0, total: 0, bytesPerSecond: 0, resumed: false });
      this.emit('canceled', this.status);
    }
    return this.status;
  }

  /** Cancela o download em andamento. O resto acontece em _download(), quando a biblioteca parar. */
  cancel() {
    if (this.status.state === 'downloading' && this.cancelToken && !this.cancelToken.cancelled) this.cancelToken.cancel();
    return this.status;
  }

  /** "Reiniciar agora": fecha o app, instala em silêncio (sem o assistente) e abre de novo. */
  install() {
    if (this.status.state !== 'downloaded' || !this.updater) return false;
    this._set({ state: 'installing' });
    // Um instante com "Reiniciando…" na tela, para o app não sumir sem aviso
    setTimeout(() => {
      try {
        // isSilent=true (nada de janela do instalador), isForceRunAfter=true (reabre o app)
        this.updater.quitAndInstall(true, true);
      } catch (e) {
        this._set({ state: 'error', error: friendlyError(e) });
        this.emit('failed', this.status);
      }
    }, this.o.installDelayMs ?? 1200);
    return true;
  }
}

module.exports = { Updater, RELEASES_URL, friendlyError };
