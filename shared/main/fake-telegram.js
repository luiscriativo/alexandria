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
/** O segundo canal de mentira (a estante pessoal): só existe depois de criado. */
const SECOND_ID = '2002';

class FakeTelegramService extends EventEmitter {
  constructor({ dir, getConfig, saveSession, latencyMs = 60 }) {
    super();
    this.root = dir;
    this.dir = path.join(dir, 'channel');
    this.info = DEMO_CHANNEL;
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
    this._set({ state: 'connecting', error: null });
    await sleep(300);
    if (!this.getConfig().session) { this._set({ state: 'logged-out', user: null }); return this.status; }
    this._set({ state: 'ready', user: { id: '1', name: 'Luis (demonstração)', username: 'acervo_demo', phone: '+55 11 90000-0000', premium: process.argv.includes('--demo-premium') } });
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
    const second = readJson(path.join(this.root, 'channel-2', 'info.json'), null);
    return [DEMO_CHANNEL, ...(second ? [second] : []), ...others];
  }

  /** Outro canal com a mesma conta (ver TelegramService.secondary): fica em <pasta>/channel-2. */
  secondary() {
    const view = Object.create(this);
    view.parent = this;
    view.dir = path.join(this.root, 'channel-2');
    view.info = null;
    view.channel = null;
    view.channelInfo = null;
    return view;
  }

  async createChannel(title) {
    if (this.status.state !== 'ready') throw userError('O app não está conectado ao Telegram.', 'NOT_CONNECTED');
    await sleep(200);
    const dir = this.parent ? this.dir : path.join(this.root, 'channel-2');
    fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
    const info = { id: SECOND_ID, title: String(title), isBroadcast: true, isCreator: true, isAdmin: true, canPost: true, isPrivate: true };
    writeJsonAtomic(path.join(dir, 'info.json'), info);
    if (this.parent) { this.info = info; this.channel = { id: info.id }; this.channelInfo = info; }
    return info;
  }

  async useChannel(id) {
    if (this.parent) this.info = readJson(path.join(this.dir, 'info.json'), null);
    if (!this.info || String(id) !== this.info.id) throw userError('O canal não foi encontrado nesta conta.', 'CHANNEL_NOT_FOUND');
    this.channel = { id: String(id) };
    this.channelInfo = this.info;
    return this.info;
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

  // ── Pedidos: a nota do canal e um "privado" simulado numa lista no disco (o Admin e o leitor
  //    de demonstração usam a mesma pasta) ──

  async findChannelNote(tag) {
    this._require();
    const m = this._index().filter((x) => x.type === 'note' && String(x.text).includes(tag)).pop();
    return m ? { messageId: m.id, text: m.text } : null;
  }

  async saveChannelNote(text, messageId = null) {
    this._require();
    const list = this._index();
    let m = messageId ? list.find((x) => x.id === Number(messageId) && x.type === 'note') : null;
    if (m) m.text = String(text); else { m = { id: this._nextId(list), type: 'note', text: String(text), date: Math.floor(Date.now() / 1000) }; list.push(m); }
    this._save(list);
    return { messageId: m.id };
  }

  _privateFile() { return path.join(this.root || path.dirname(this.dir), 'private.json'); }
  _private() { return readJson(this._privateFile(), []); }
  _savePrivate(list) { writeJsonAtomic(this._privateFile(), list); }
  _requireLogin() { if (this.status.state !== 'ready') throw userError('O app não está conectado ao Telegram.', 'NOT_CONNECTED'); }

  async sendPrivateMessage(username, text) {
    this._requireLogin();
    const to = String(username || '').replace(/^@/, '').trim();
    if (!to) throw userError('Ninguém está configurado para receber os pedidos.', 'NO_RECIPIENT');
    if (/^ninguem$/i.test(to)) throw new Error('USERNAME_NOT_OCCUPIED'); // para testar a mensagem de erro
    await sleep(120);
    const list = this._private();
    const id = this._nextId(list);
    const u = this.status.user || {};
    list.push({ id, to, text: String(text), date: Math.floor(Date.now() / 1000), from: { id: u.id || 'eu', name: u.name || 'Leitor de demonstração', username: u.username || '' } });
    this._savePrivate(list);
    return { messageId: id };
  }

  async deletePrivateMessage(_username, messageId) {
    this._requireLogin();
    this._savePrivate(this._private().filter((m) => m.id !== Number(messageId)));
  }

  async deleteRequestMessages(messages) {
    this._requireLogin();
    const ids = new Set((messages || []).map((m) => Number(m.messageId)));
    this._savePrivate(this._private().filter((m) => !ids.has(m.id)));
  }

  async privateMessagesExist(_username, ids) {
    this._requireLogin();
    const have = new Set(this._private().map((m) => m.id));
    return new Set((ids || []).map(Number).filter((id) => have.has(id)));
  }

  // ── Fontes do Telegram (Admin): pastas, canais e grupos de mentira ──
  // fontes.json: { folders: [{ id, title, chats: [chave] }], chats: { chave: { title, kind, username, protected, gone } } }
  // fontes/<chave>/messages.json: [{ id, name, caption, date, file }] com os arquivos ao lado.

  _sourcesFile() { return path.join(this.root || path.dirname(this.dir), 'fontes.json'); }
  _sources() { const d = readJson(this._sourcesFile(), null); return d && Array.isArray(d.folders) ? d : { folders: [], chats: {} }; }
  _sourceDir(key) { return path.join(this.root || path.dirname(this.dir), 'fontes', String(key).replace(/[^a-z0-9]/gi, '')); }
  _sourceMessages(key) {
    const c = this._sources().chats?.[key];
    if (!c || c.gone) throw userError('Esta fonte não está mais acessível.', 'SOURCE_GONE');
    return readJson(path.join(this._sourceDir(key), 'messages.json'), []);
  }

  async listFolders() {
    this._requireLogin();
    return this._sources().folders.map((f) => ({ id: Number(f.id), title: f.title, chats: (f.chats || []).length }));
  }

  async folderChats(folderId) {
    this._requireLogin();
    await sleep(60);
    const d = this._sources();
    const f = d.folders.find((x) => Number(x.id) === Number(folderId));
    if (!f) throw userError('Esta pasta não existe mais no Telegram.', 'NO_FOLDER');
    return (f.chats || []).map((key) => {
      const c = d.chats?.[key] || { gone: true };
      return { key, title: c.title || '', kind: c.kind === 'group' ? 'group' : 'channel', username: c.username || '', protected: !!c.protected, gone: !!c.gone, reason: c.gone ? 'sem acesso' : '' };
    });
  }

  async chatDocuments(key, { offsetId = 0, minId = 0, limit = 100 } = {}) {
    this._requireLogin();
    await sleep(20);
    const docs = this._sourceMessages(key).filter((m) => m.name);
    const all = docs.filter((m) => (!offsetId || m.id < offsetId) && m.id > minId).sort((a, b) => b.id - a.id);
    const page = all.slice(0, limit);
    const dir = this._sourceDir(key);
    const items = page.map((m) => ({ id: m.id, name: m.name, size: m.size ?? (m.file && fs.existsSync(path.join(dir, m.file)) ? fs.statSync(path.join(dir, m.file)).size : 0), mime: m.mime || '', caption: m.caption || '', date: (m.date || 0) * 1000 }));
    return { items, lowest: page.length ? page[page.length - 1].id : 0, end: page.length < limit, count: page.length, total: docs.length };
  }

  async chatMessagesExist(key, ids) {
    this._requireLogin();
    const have = new Set(this._sourceMessages(key).map((m) => m.id));
    return new Set((ids || []).map(Number).filter((id) => have.has(id)));
  }

  /** A capa: a miniatura do próprio arquivo ("thumb") ou a foto da mensagem logo antes ("photo"). */
  async chatCover(key, messageId) {
    this._requireLogin();
    await sleep(20);
    const all = this._sourceMessages(key);
    const dir = this._sourceDir(key);
    const id = Number(messageId);
    const doc = all.find((m) => m.id === id && m.name);
    if (!doc) return null;
    if (doc.thumb) return fs.readFileSync(path.join(dir, doc.thumb));
    for (const n of [id - 1, id - 2, id - 3]) {
      const m = all.find((x) => x.id === n);
      if (!m) continue;
      if (m.name) break;
      if (m.photo && (m.from || '') === (doc.from || '') && Math.abs((doc.date || 0) - (m.date || 0)) <= 15 * 60) return fs.readFileSync(path.join(dir, m.photo));
    }
    return null;
  }

  async chatFileSource(key, messageId) {
    this._requireLogin();
    const m = this._sourceMessages(key).find((x) => x.id === Number(messageId));
    if (!m || !m.file) throw userError('Este arquivo não está mais na fonte (a mensagem foi apagada).', 'NOT_FOUND');
    const file = path.join(this._sourceDir(key), m.file);
    const size = fs.statSync(file).size;
    return {
      size, name: m.name, mimeType: m.mime || 'application/octet-stream',
      fetchChunk: async (offset, limit) => {
        await sleep(this.latencyMs);
        const fd = fs.openSync(file, 'r');
        try { const buf = Buffer.alloc(Math.max(0, Math.min(limit, size - offset))); fs.readSync(fd, buf, 0, buf.length, offset); return buf; } finally { fs.closeSync(fd); }
      },
    };
  }

  async searchRequests(tag) {
    this._requireLogin();
    await sleep(120);
    return this._private().filter((m) => String(m.text).includes(tag))
      .map((m) => ({ messageId: m.id, chatId: String(m.from.id), date: m.date * 1000, text: m.text, from: m.from }))
      .sort((a, b) => b.date - a.date);
  }
}

module.exports = { FakeTelegramService, DEMO_CHANNEL };
