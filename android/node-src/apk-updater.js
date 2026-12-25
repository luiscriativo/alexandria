// Atualização do app de Android pelo próprio app, sem loja.
//
// O Android não deixa um app se substituir em silêncio, mas deixa ele baixar a própria versão
// nova e pedir a instalação ao sistema. Então, como no computador (shared/main/updater.js):
// o app confere no GitHub se saiu versão, pergunta, baixa mostrando o andamento (dá para
// cancelar) e, no fim, chama a tela de instalação do Android, onde a pessoa confirma com um
// toque. A conta, o progresso e as obras baixadas continuam: a versão nova tem a mesma
// assinatura.
//
// Esta parte confere a versão e baixa o arquivo. Quem confere o arquivo de novo e chama a
// instalação é o app (MainActivity.kt), a pedido das telas (android/web/api.js).
//
// Nada fica sobrando no aparelho: o pedaço de um download cancelado ou que falhou sai na hora, e
// a versão baixada sai depois de instalada. Só fica guardada a versão já baixada que a pessoa
// deixou para instalar depois (não é baixada de novo).
//
// A versão de teste (-teste) não se atualiza com a versão publicada: é outro app para o Android,
// com outra assinatura. Para testar o caminho inteiro nela, um servidor local faz o papel do
// GitHub: --update-feed=http://10.0.2.2:<porta>/ (android/README.md).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const REPO = 'luiscriativo/alexandria';
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_URL = `https://github.com/${REPO}/releases`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
const FIRST_CHECK_MS = 10 * 1000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 20 * 1000;
const STALL_MS = 45 * 1000;   // download parado por este tempo: desiste (a pessoa tenta de novo)
const PROGRESS_MS = 200;      // o andamento vai para as telas no máximo 5 vezes por segundo
const BUSY = ['checking', 'downloading'];

/** Só um servidor do próprio computador ou do emulador pode fazer o papel do GitHub (testes). */
const LOCAL_FEED = /^http:\/\/(127\.0\.0\.1|localhost|10\.0\.2\.2)(:\d+)?\//;

const parts = (v) => String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
/** a é mais nova que b? ("0.10.0" é mais nova que "0.9.3") */
function newer(a, b) {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

function friendlyError(err) {
  const m = `${err?.message || err || ''} ${err?.cause?.code || err?.cause?.message || ''}`;
  if (err?.friendly) return String(err.message);
  if (/ENOSPC/i.test(m)) return 'Não há espaço livre no aparelho para baixar a atualização.';
  if (/rate limit|\b403\b|\b429\b/i.test(m)) return 'O GitHub limitou as consultas por agora. Tente mais tarde.';
  if (/\b404\b/.test(m)) return 'Não foi possível ver as versões no GitHub: ainda não há versão publicada.';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|network|timeout|aborted|socket|terminated/i.test(m)) return 'Sem conexão com o GitHub para a atualização. Confira a internet e tente de novo.';
  return `Não foi possível atualizar: ${String(err?.message || err).split('\n')[0].slice(0, 160)}`;
}
const fail = (message) => Object.assign(new Error(message), { friendly: true });

/** Por que o Android não abriu a instalação (o motivo vem de MainActivity.installUpdate). */
const INSTALL_ERRORS = {
  missing: 'A versão baixada não está mais no aparelho. Baixe de novo.',
  invalid: 'O arquivo baixado não é uma versão válida do Alexandria. Baixe de novo.',
  'other-app': 'Esta é a versão de teste do Alexandria: ela não se atualiza com a versão publicada.',
  'not-newer': 'A versão baixada não é mais nova que a instalada.',
  signature: 'A versão baixada não tem a mesma assinatura deste app, e o Android não deixa instalar por cima.',
};

class ApkUpdater extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.version        a versão do app ("0.9.0", ou "0.9.0-teste" no APK de teste)
   * @param {string} o.dir            pasta do download (files/data/atualizacao: é dela que o app instala)
   * @param {boolean} [o.enabled]     false: sem atualização (demonstração, APK de teste sem servidor local)
   * @param {string} [o.feed]         endereço de um servidor local no lugar do GitHub (testes)
   * @param {Function} [o.fetchImpl]
   * @param {boolean} [o.timers]      false: não agenda as verificações (testes)
   */
  constructor(o) {
    super();
    this.o = o;
    this.test = /-teste$/.test(String(o.version));
    this.current = String(o.version).replace(/-teste$/, '');
    this.dir = path.resolve(o.dir);
    this.feed = o.feed && LOCAL_FEED.test(o.feed) ? o.feed : null;
    this.enabled = o.enabled !== false;
    this.fetch = o.fetchImpl || ((...a) => fetch(...a));
    this.status = { state: 'idle', current: this.current, version: null, percent: 0, manual: false, mobile: true, needsPermission: false, error: null, checkedAt: null };
    this.asset = null;   // o arquivo da versão achada: { name, size, url, sha256 }
    this.pending = null; // versão já baixada, esperando a pessoa instalar: { version, file }
    this.abort = null;
    this.userInitiated = false;
    this.timers = [];
  }

  _set(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  /** O nome do arquivo de uma versão, como sai do release (e do APK de teste). */
  assetName(version) { return `Alexandria-${version}-android${this.test ? '-teste' : ''}.apk`; }

  start() {
    this.sweep();
    if (!this.enabled) { this._set({ state: 'dev' }); return; }
    // Baixada numa abertura anterior e deixada para depois: já está pronta para instalar
    if (this.pending) this._set({ state: 'downloaded', version: this.pending.version, percent: 100, notesUrl: `${RELEASES_URL}/tag/v${this.pending.version}`, resumed: true });
    if (this.o.timers === false) return;
    const first = setTimeout(() => this.check(false), FIRST_CHECK_MS);
    const every = setInterval(() => { if (!BUSY.includes(this.status.state)) this.check(false); }, INTERVAL_MS);
    first.unref?.();
    every.unref?.();
    this.timers = [first, every];
  }

  stop() {
    for (const t of this.timers) { clearTimeout(t); clearInterval(t); }
    this.timers = [];
    this.abort?.abort();
  }

  /**
   * Faxina da pasta: sai tudo, menos a versão mais nova que a instalada, já baixada inteira
   * (os pedaços de download têm outro nome, .part). Depois de instalar, ela também sai.
   */
  sweep({ keepPending = true } = {}) {
    this.pending = null;
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    const ready = [];
    for (const name of names) {
      const m = /^Alexandria-(\d+\.\d+\.\d+)-android(-teste)?\.apk$/.exec(name);
      if (keepPending && this.enabled && m && !!m[2] === this.test && newer(m[1], this.current)) ready.push({ version: m[1], file: path.join(this.dir, name) });
      else fs.rmSync(path.join(this.dir, name), { recursive: true, force: true });
    }
    ready.sort((a, b) => (newer(a.version, b.version) ? -1 : 1));
    for (const old of ready.slice(1)) fs.rmSync(old.file, { force: true });
    this.pending = ready[0] || null;
  }

  // ── Procurar ─────────────────────────────────────────────────────────────

  async check(userInitiated = true) {
    if (!this.enabled || BUSY.includes(this.status.state)) return this.status;
    this.userInitiated = userInitiated;
    const before = this.status;
    // Com o aviso de versão nova já na tela, a procura automática (a cada 6 horas) não mexe nele
    const quiet = !userInitiated && before.state === 'available';
    if (!quiet) this._set({ state: 'checking', error: null });
    try {
      const latest = await this._latest();
      const checkedAt = Date.now();
      if (!latest) {
        // Não há versão mais nova. Se havia uma guardada, ela saiu do ar
        if (this.pending) this.sweep({ keepPending: false });
        this.asset = null;
        this._set({ state: 'not-available', version: null, checkedAt, needsPermission: false });
        if (userInitiated) this.emit('up-to-date', this.status);
        return this.status;
      }
      this.asset = latest.asset;
      const found = { version: latest.version, notesUrl: latest.notesUrl, total: latest.asset.size, checkedAt, error: null };
      // Esta versão já está baixada (a pessoa deixou para instalar depois): não baixa de novo
      if (this.pending && this.pending.version === latest.version) {
        this._set({ state: 'downloaded', percent: 100, resumed: true, ...found });
        return this.status;
      }
      if (this.pending) this.sweep({ keepPending: false }); // guardada estava uma versão mais antiga
      this._set({ state: 'available', percent: 0, resumed: false, needsPermission: false, ...found });
      if (!(quiet && before.version === latest.version)) this.emit('available', this.status);
    } catch (err) {
      // A conferência sozinha, em segundo plano, não incomoda: fica como estava
      if (!userInitiated) { this._set({ ...before, state: before.state === 'checking' ? 'idle' : before.state, checkedAt: Date.now() }); return this.status; }
      // Com uma versão pronta para instalar, a falha da conferência não a tira da tela
      if (before.state === 'downloaded' && this.pending) { this._set({ ...before }); this.emit('failed', { ...this.status, error: friendlyError(err) }); return this.status; }
      this._set({ state: 'error', error: friendlyError(err) });
      this.emit('failed', this.status);
    }
    return this.status;
  }

  /** A versão mais nova publicada, se for mais nova que a instalada e tiver o APK: { version, notesUrl, asset }. */
  async _latest() {
    const res = await this.fetch(this.feed ? `${this.feed}latest.json` : LATEST_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Alexandria-Android' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rel = await res.json();
    const version = parts(rel?.tag_name).join('.');
    if (!rel?.tag_name || !newer(version, this.current)) return null;
    const name = this.assetName(version);
    const a = (Array.isArray(rel.assets) ? rel.assets : []).find((x) => x?.name === name);
    // Versão publicada sem o APK (o release avisa quando isso acontece): nada a oferecer
    if (!a || !(Number(a.size) > 0)) return null;
    const url = String(a.browser_download_url || '');
    // O arquivo só é aceito do próprio repositório (ou do servidor local dos testes)
    if (!(this.feed ? url.startsWith(this.feed) : url.startsWith(DOWNLOAD_PREFIX))) throw fail('A versão nova aponta para um endereço que não é o do Alexandria. Nada foi baixado.');
    const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest || ''))?.[1]?.toLowerCase() || null;
    return { version, notesUrl: !this.feed && rel.html_url ? String(rel.html_url) : `${RELEASES_URL}/tag/v${version}`, asset: { name, size: Number(a.size), url, sha256 } };
  }

  // ── Baixar ───────────────────────────────────────────────────────────────

  /** "Atualizar": baixa a versão achada, mostrando o andamento. */
  async download() {
    if (!this.enabled || !this.asset || !['available', 'error'].includes(this.status.state)) return this.status;
    this.userInitiated = true;
    const asset = this.asset;
    const version = this.status.version;
    const file = path.join(this.dir, asset.name);
    const part = `${file}.part`;
    const ac = new AbortController();
    this.abort = ac;
    this._set({ state: 'downloading', percent: 0, transferred: 0, total: asset.size, bytesPerSecond: 0, error: null, resumed: false, needsPermission: false });
    let out = null;
    let stall = null;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.rmSync(part, { force: true });
      const res = await this.fetch(asset.url, { headers: { 'User-Agent': 'Alexandria-Android' }, signal: ac.signal, redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      out = fs.createWriteStream(part);
      const failed = new Promise((_, reject) => out.on('error', reject));
      failed.catch(() => {});
      const hash = crypto.createHash('sha256');
      const started = Date.now();
      let done = 0;
      let lastSent = 0;
      const alive = () => { clearTimeout(stall); stall = setTimeout(() => ac.abort(fail('O download parou de receber dados. Confira a internet e tente de novo.')), STALL_MS); };
      alive();
      for await (const chunk of res.body) {
        alive();
        const buf = Buffer.from(chunk);
        hash.update(buf);
        done += buf.length;
        if (!out.write(buf)) await Promise.race([new Promise((r) => out.once('drain', r)), failed]);
        const now = Date.now();
        if (now - lastSent >= PROGRESS_MS && this.status.state === 'downloading') {
          lastSent = now;
          this._set({ transferred: done, percent: Math.min(99, Math.floor((done / asset.size) * 100)), bytesPerSecond: Math.round(done / Math.max(0.2, (now - started) / 1000)) });
        }
      }
      clearTimeout(stall);
      await Promise.race([new Promise((r) => out.end(r)), failed]);
      out = null;
      // O arquivo tem de ser exatamente o que o release publicou
      if (done !== asset.size || (asset.sha256 && hash.digest('hex') !== asset.sha256)) throw fail('O download veio incompleto ou corrompido. Tente baixar de novo.');
      fs.rmSync(file, { force: true });
      fs.renameSync(part, file);
      this.abort = null;
      this.pending = { version, file };
      this._set({ state: 'downloaded', percent: 100, transferred: done });
      this.emit('downloaded', this.status);
    } catch (err) {
      clearTimeout(stall);
      if (out) await new Promise((r) => { out.once('close', r); out.destroy(); });
      fs.rmSync(part, { force: true }); // o pedaço baixado não fica no aparelho
      const canceled = ac.signal.aborted && !ac.signal.reason?.friendly;
      this.abort = null;
      if (canceled) {
        this._set({ state: 'available', percent: 0, transferred: 0, bytesPerSecond: 0 });
        this.emit('canceled', this.status);
      } else {
        this._set({ state: 'error', error: friendlyError(ac.signal.reason?.friendly ? ac.signal.reason : err) });
        this.emit('failed', this.status);
      }
    }
    return this.status;
  }

  /** Cancela o download em andamento (o resto acontece em download(), quando ele parar). */
  cancel() {
    if (this.status.state === 'downloading') this.abort?.abort();
    return this.status;
  }

  // ── Instalar (quem instala é o Android; aqui fica só o que as telas precisam saber) ──

  /** O Android ainda não deixa este app instalar atualizações: as telas explicam como permitir. */
  setNeedsPermission(on) {
    if (this.status.needsPermission !== !!on) this._set({ needsPermission: !!on });
    return this.status;
  }

  /** O app não abriu a instalação: diz o motivo e apaga o arquivo que não serve. */
  installFailed(why) {
    const error = INSTALL_ERRORS[why] || 'O Android não abriu a instalação. Tente de novo.';
    if (INSTALL_ERRORS[why]) {
      this.sweep({ keepPending: false });
      this._set({ state: 'error', error, needsPermission: false });
      this.emit('failed', this.status);
    }
    return { ok: false, error };
  }
}

module.exports = { ApkUpdater, newer, friendlyError, INSTALL_ERRORS };
