// Telegram "de mentira" para demonstração, prints do README e testes (só com --demo=<pasta>
// no modo de desenvolvimento). Simula um canal numa pasta local, com a mesma interface do
// TelegramService — inclusive latência e progresso.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { userError } = require('./errors');
const { readJson, writeJsonAtomic } = require('./store');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEMO_CHANNEL = { id: '1001', title: 'Biblioteca de Alexandria', isBroadcast: true, isCreator: true, isAdmin: true, canPost: true, isPrivate: true };

class FakeTelegramService extends EventEmitter {
  constructor({ dir, getConfig, saveSession, latencyMs = 60 }) {
    super();
    this.dir = path.join(dir, 'channel');
    this.getConfig = getConfig;
    this.saveSession = saveSession;
    this.latencyMs = latencyMs;
    this.status = { state: 'idle', user: null, error: null };
    this.channel = null;
    this.channelInfo = null;
    this.loginAbort = null;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _set(p) { this.status = { ...this.status, ...p }; this.emit('status', this.status); }
  _index() { return readJson(path.join(this.dir, 'messages.json'), []); }
  _save(list) { writeJsonAtomic(path.join(this.dir, 'messages.json'), list); }
  _nextId(list) { return list.reduce((m, x) => Math.max(m, x.id), 0) + 1; }

  hasCredentials() { const c = this.getConfig(); return !!(c.apiId && c.apiHash); }

  async connect() {
    if (!this.hasCredentials()) { this._set({ state: 'no-credentials' }); return this.status; }
    this._set({ state: 'connecting' });
    await sleep(300);
    if (!this.getConfig().session) { this._set({ state: 'logged-out', user: null }); return this.status; }
    this._set({ state: 'ready', user: { id: '1', name: 'Luis (demonstração)', username: '', phone: '+55 11 90000-0000', premium: process.argv.includes('--demo-premium') } });
    return this.status;
  }

  async refreshUser() { return this.status.user; }

  async reset() { this.cancelLogin(); this.channel = null; this._set({ state: 'idle', user: null }); }
  async disconnect() {}
  cancelLogin() { this.loginAbort?.abort(); this.loginAbort = null; }

  async loginWithQr({ onQr }) {
    await this.connect();
    if (this.status.state === 'ready') return this.status.user;
    const ac = new AbortController();
    this.loginAbort = ac;
    onQr('tg://login?token=demonstracao-do-alexandria', Date.now() + 30000);
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (ac.signal.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
    }
    this.saveSession('demo-session');
    return (await this.connect()).user;
  }

  async sendPhoneCode() { await sleep(400); return { viaApp: true }; }
  async signInWithCode(code) {
    await sleep(400);
    if (String(code).replace(/\D/g, '') !== '12345') throw new Error('PHONE_CODE_INVALID');
    this.saveSession('demo-session');
    return (await this.connect()).user;
  }

  async logout() { this.saveSession(''); this.channel = null; this._set({ state: 'logged-out', user: null }); }

  async listChannels() {
    await sleep(200);
    const others = [
      ['Grupo da Família', false, false, true], ['Notícias do Bairro', true, false, false], ['Filmes da Família', true, true, true], ['Cursos', true, true, true],
      ['Promoções Tech', true, false, false], ['Futebol de Várzea', false, false, true], ['Clube do Livro', false, true, true],
      ['Cinema Clássico (público)', true, false, false], ['Avisos do Condomínio', true, false, false], ['Backup de Fotos', true, true, true],
      ['Igreja Matriz', true, false, false], ['Turma 1985', false, false, true], ['Ofertas de Viagem', true, false, false],
    ].map(([title, isBroadcast, isAdmin, canPost], i) => ({ id: String(3000 + i), title, isBroadcast, isCreator: isAdmin && title !== 'Cursos', isAdmin, canPost, isPrivate: !/público/.test(title) }));
    return [DEMO_CHANNEL, ...others];
  }

  async useChannel(id) {
    if (String(id) !== DEMO_CHANNEL.id) throw userError('O canal não foi encontrado nesta conta.', 'CHANNEL_NOT_FOUND');
    this.channel = { id };
    this.channelInfo = DEMO_CHANNEL;
    return DEMO_CHANNEL;
  }

  _require() {
    if (this.status.state !== 'ready') throw userError('O app não está conectado ao Telegram.', 'NOT_CONNECTED');
    if (!this.channel) throw userError('Nenhum canal escolhido.', 'NO_CHANNEL');
  }

  async getMessage(id) {
    this._require();
    const m = this._index().find((x) => x.id === Number(id));
    if (!m) throw userError('A mensagem não existe mais no canal (pode ter sido apagada).', 'MESSAGE_NOT_FOUND');
    return m;
  }

  async fileSource(messageId) {
    const m = await this.getMessage(messageId);
    const file = path.join(this.dir, m.file);
    const size = fs.statSync(file).size;
    return {
      size,
      mimeType: m.mimeType || 'application/octet-stream',
      fetchChunk: async (offset, limit) => {
        await sleep(this.latencyMs);
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(Math.max(0, Math.min(limit, size - offset)));
          fs.readSync(fd, buf, 0, buf.length, offset);
          return buf;
        } finally { fs.closeSync(fd); }
      },
    };
  }

  async downloadImage(messageId) {
    const m = await this.getMessage(messageId);
    await sleep(this.latencyMs);
    return fs.readFileSync(path.join(this.dir, m.file));
  }

  async downloadFile(messageId) { return this.downloadImage(messageId); }

  async sendDocument(buffer, fileName, caption) {
    this._require();
    await sleep(150);
    const list = this._index();
    const id = this._nextId(list);
    const file = `media/${id}-${fileName}`;
    fs.mkdirSync(path.join(this.dir, 'media'), { recursive: true });
    fs.writeFileSync(path.join(this.dir, file), buffer);
    list.push({ id, type: 'document', file, caption, fileName, date: Math.floor(Date.now() / 1000) });
    this._save(list);
    return { messageId: id };
  }

  async readCatalog() {
    this._require();
    await sleep(250);
    const m = this._index().find((x) => x.type === 'catalog');
    if (!m) return null;
    return { data: fs.readFileSync(path.join(this.dir, m.file)), messageId: m.id, editDate: m.editDate || m.date };
  }

  async catalogStamp(messageId) {
    const m = this._index().find((x) => x.id === Number(messageId) && x.type === 'catalog');
    return m ? m.editDate || m.date : null;
  }

  async writeCatalog(data, caption, previousMessageId) {
    this._require();
    await sleep(300);
    const list = this._index();
    let m = list.find((x) => x.id === Number(previousMessageId) && x.type === 'catalog');
    const now = Math.floor(Date.now() / 1000);
    if (!m) { m = { id: this._nextId(list), type: 'catalog', file: 'catalog.json.gz', date: now }; list.push(m); }
    m.caption = caption;
    m.editDate = now;
    fs.writeFileSync(path.join(this.dir, m.file), data);
    this._save(list);
    return m.id;
  }

  async sendFile(filePath, { caption, fileName, mimeType, onProgress, signal }) {
    this._require();
    const size = fs.statSync(filePath).size;
    const steps = Math.max(3, Math.min(20, Math.ceil(size / (2 * 1024 * 1024))));
    for (let i = 1; i <= steps; i++) {
      if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
      await sleep(80);
      onProgress?.({ fraction: i / steps });
    }
    const list = this._index();
    const id = this._nextId(list);
    const name = fileName || path.basename(filePath);
    const file = `media/${id}-${name.replace(/[^\w.-]+/g, '_')}`;
    fs.mkdirSync(path.join(this.dir, 'media'), { recursive: true });
    fs.copyFileSync(filePath, path.join(this.dir, file));
    const mime = mimeType || 'application/octet-stream';
    list.push({ id, type: 'document', file, caption, size, mimeType: mime, fileName: name, date: Math.floor(Date.now() / 1000) });
    this._save(list);
    return { messageId: id, size, mimeType: mime, name };
  }

  async sendPhoto(fileOrBuffer, caption) {
    this._require();
    await sleep(200);
    const list = this._index();
    const id = this._nextId(list);
    const file = `media/${id}.jpg`;
    fs.mkdirSync(path.join(this.dir, 'media'), { recursive: true });
    if (Buffer.isBuffer(fileOrBuffer)) fs.writeFileSync(path.join(this.dir, file), fileOrBuffer);
    else fs.copyFileSync(fileOrBuffer, path.join(this.dir, file));
    list.push({ id, type: 'photo', file, caption, date: Math.floor(Date.now() / 1000) });
    this._save(list);
    return { messageId: id };
  }

  async editCaption(messageId, caption) {
    const list = this._index();
    const m = list.find((x) => x.id === Number(messageId));
    if (m) { m.caption = caption; this._save(list); }
  }

  async deleteMessages(ids) {
    const set = new Set(ids.map(Number));
    this._save(this._index().filter((x) => !set.has(x.id)));
  }
}

module.exports = { FakeTelegramService, DEMO_CHANNEL };
