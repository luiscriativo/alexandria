// Telegram "de mentira" para demonstração, prints do README e testes (só com --demo=<pasta>
// no modo de desenvolvimento). Simula um canal numa pasta local, com a mesma interface do
// TelegramService — inclusive latência e progresso.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { userError } = require('./errors');
const { coverPhotoAt, LOOK_BACK } = require('./cover-guess');
const { readJson, writeJsonAtomic } = require('./store');
const { inviteHash } = require('./telegram');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEMO_CHANNEL = { id: '1001', title: 'Biblioteca de Alexandria', isBroadcast: true, isCreator: true, isAdmin: true, canPost: true, isPrivate: true };
/**
 * Os outros canais de mentira desta conta, cada um numa pasta; só existem depois de criados:
 * channel-2 é a estante pessoal e channel-3 guarda o progresso de leitura e os favoritos.
 */
const OWN_CHANNELS = { 'channel-2': '2002', 'channel-3': '2003' };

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
    const own = Object.keys(OWN_CHANNELS).map((folder) => readJson(path.join(this.root, folder, 'info.json'), null)).filter(Boolean);
    return [DEMO_CHANNEL, ...own, ...this._friends().filter((f) => f.joined && !this._friendChannel(f).gone).map((f) => this._friendInfo(f)), ...others];
  }

  // ── Estantes de amigos: canais de outra conta em que esta entrou por convite ──
  // <pasta>/amigos/<id>/info.json: { id, title, about, invite, joined, dir? }. As mensagens ficam
  // na própria pasta ou, com "dir", na pasta do canal de outra conta de mentira (testes).

  _friendsDir() { return path.join(this.root, 'amigos'); }
  _friends() {
    let names = [];
    try { names = fs.readdirSync(this._friendsDir()); } catch { return []; }
    return names.map((n) => { const f = readJson(path.join(this._friendsDir(), n, 'info.json'), null); return f && f.id ? { ...f, folder: path.join(this._friendsDir(), n) } : null; }).filter(Boolean);
  }
  _friendInfo(f) { return { id: String(f.id), title: f.title, isBroadcast: true, isCreator: false, isAdmin: false, canPost: false, isPrivate: true }; }
  _saveFriend(f, patch) { const { folder, ...rest } = f; writeJsonAtomic(path.join(folder, 'info.json'), { ...rest, ...patch }); }
  /** A pasta das mensagens de uma estante de amigo; a descrição vem do canal de verdade quando há "dir". */
  _friendChannel(f) {
    const dir = f.dir || f.folder;
    const live = f.dir ? readJson(path.join(f.dir, 'info.json'), null) : null;
    return { dir, about: live ? live.about || '' : f.about || '', gone: !!f.dir && (!live || (live.banned || []).includes(String(this.status.user?.id || ''))) };
  }
  _ownDir() { return path.join(this.root, this.own || 'channel-2'); }
  _ownInfoFile() { return path.join(this._ownDir(), 'info.json'); }

  /** Outro canal com a mesma conta (ver TelegramService.secondary): fica em <pasta>/<folder>. */
  secondary(folder = 'channel-2') {
    if (!OWN_CHANNELS[folder]) throw new Error(`Canal de mentira desconhecido: ${folder}`);
    const view = Object.create(this);
    view.parent = this;
    view.own = folder;
    view.dir = path.join(this.root, folder);
    view.info = null;
    view.channel = null;
    view.channelInfo = null;
    return view;
  }

  async createChannel(title) {
    if (this.status.state !== 'ready') throw userError('O app não está conectado ao Telegram.', 'NOT_CONNECTED');
    await sleep(200);
    const dir = this._ownDir();
    fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
    if (this.parent) this.dir = dir;
    const info = { id: OWN_CHANNELS[this.own || 'channel-2'], title: String(title), isBroadcast: true, isCreator: true, isAdmin: true, canPost: true, isPrivate: true };
    writeJsonAtomic(path.join(dir, 'info.json'), info);
    if (this.parent) { this.info = info; this.channel = { id: info.id }; this.channelInfo = info; }
    return info;
  }

  async useChannel(id) {
    if (this.parent) {
      const own = readJson(this._ownInfoFile(), null);
      const friend = own && String(id) === own.id ? null : this._friends().find((f) => String(f.id) === String(id) && f.joined);
      if (friend && !this._friendChannel(friend).gone) { this.dir = this._friendChannel(friend).dir; this.info = this._friendInfo(friend); this.friend = friend; } else { this.dir = this._ownDir(); this.info = own; this.friend = null; }
    }
    if (!this.info || String(id) !== this.info.id) throw userError('O canal não foi encontrado nesta conta.', 'CHANNEL_NOT_FOUND');
    this.channel = { id: String(id) };
    this.channelInfo = this.info;
    return this.info;
  }

  // ── Compartilhar o canal por convite (a mesma interface do TelegramService) ──

  async channelAbout() {
    this._require();
    await sleep(60);
    if (this.friend) return this._friendChannel(this.friend).about;
    return readJson(path.join(this.dir, 'info.json'), {})?.about || '';
  }

  async setChannelAbout(about) {
    this._require();
    const info = readJson(path.join(this.dir, 'info.json'), null);
    if (info) writeJsonAtomic(path.join(this.dir, 'info.json'), { ...info, about: String(about) });
  }

  async shareLink() {
    this._require();
    await sleep(250);
    const file = path.join(this.dir, 'info.json');
    const info = readJson(file, null);
    if (!info?.isCreator) throw new Error('CHAT_ADMIN_REQUIRED');
    if (!info.invite) { info.invite = `Demo${info.id}x${Date.now().toString(36)}`; writeJsonAtomic(file, info); }
    return `https://t.me/+${info.invite}`;
  }

  async revokeShareLink() {
    this._require();
    await sleep(200);
    const file = path.join(this.dir, 'info.json');
    const info = readJson(file, null);
    if (info) writeJsonAtomic(file, { ...info, invite: '' });
  }

  async channelMembers() {
    this._require();
    await sleep(200);
    const info = readJson(path.join(this.dir, 'info.json'), {});
    return (info.members || []).map((m) => ({ id: String(m.id), name: m.name, username: m.username || '' }));
  }

  async removeChannelMember(userId) {
    this._require();
    await sleep(250);
    const file = path.join(this.dir, 'info.json');
    const info = readJson(file, null);
    if (info) writeJsonAtomic(file, { ...info, members: (info.members || []).filter((m) => String(m.id) !== String(userId)), banned: [...(info.banned || []), String(userId)] });
  }

  /** O convite de uma estante de amigo (ou da própria estante desta conta). */
  _invite(link) {
    const hash = inviteHash(link);
    if (!hash) throw userError('Isto não parece um link de convite do Telegram. Ele começa com https://t.me/+', 'BAD_INVITE');
    const own = readJson(this._ownInfoFile(), null);
    if (own?.invite && own.invite === hash) return { own };
    for (const f of this._friends()) {
      const live = f.dir ? readJson(path.join(f.dir, 'info.json'), null) : null;
      if ((live ? live.invite : f.invite) !== hash) continue;
      if (live && (live.banned || []).includes(String(this.status.user?.id || ''))) throw userError('Quem compartilhou tirou o acesso desta conta.', 'INVITE_BLOCKED');
      return { friend: f, live };
    }
    throw userError('Este link de convite não vale mais. Peça um link novo a quem compartilhou.', 'INVITE_EXPIRED');
  }

  async checkInvite(link) {
    this._requireLogin();
    await sleep(250);
    const { own, friend } = this._invite(link);
    if (own) return { title: own.title, about: own.about || '', isBroadcast: true, joined: true, isCreator: true, id: String(own.id) };
    return { title: friend.title, about: this._friendChannel(friend).about, isBroadcast: friend.isBroadcast !== false, joined: !!friend.joined, isCreator: false, id: friend.joined ? String(friend.id) : null };
  }

  async joinInvite(link) {
    this._requireLogin();
    await sleep(400);
    const { own, friend, live } = this._invite(link);
    if (own) return own;
    this._saveFriend(friend, { joined: true });
    if (this.parent) { this.dir = this._friendChannel(friend).dir; this.info = this._friendInfo(friend); this.friend = { ...friend, joined: true }; this.channel = { id: String(friend.id) }; this.channelInfo = this.info; }
    // A conta de mentira que compartilhou passa a ver esta entre os participantes
    if (live) {
      const u = this.status.user || {};
      if (!(live.members || []).some((m) => String(m.id) === String(u.id))) writeJsonAtomic(path.join(friend.dir, 'info.json'), { ...live, members: [...(live.members || []), { id: String(u.id || 'eu'), name: u.name || 'Leitor de demonstração', username: u.username || '' }] });
    }
    return this._friendInfo(friend);
  }

  async leaveChannel() {
    this._require();
    await sleep(250);
    const f = this.friend;
    if (f) {
      this._saveFriend({ ...f, ...readJson(path.join(f.folder, 'info.json'), {}), folder: f.folder }, { joined: false });
      const live = f.dir ? readJson(path.join(f.dir, 'info.json'), null) : null;
      if (live) writeJsonAtomic(path.join(f.dir, 'info.json'), { ...live, members: (live.members || []).filter((m) => String(m.id) !== String(this.status.user?.id || '')) });
    }
    this.channel = null;
    this.channelInfo = null;
    this.friend = null;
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

  /** O arquivo deste serviço no canal (ver TelegramService): o segundo arquivo leva o nome em "doc". */
  _isDoc(m) { return m.type === 'catalog' && (m.doc || null) === (this.secondDoc ? this.docName : null); }

  async readCatalog() {
    this._require();
    await sleep(250);
    const m = this._index().find((x) => this._isDoc(x));
    if (!m) return null;
    return { data: fs.readFileSync(path.join(this.dir, m.file)), messageId: m.id, editDate: m.editDate || m.date, stamp: this._docStampOf(m) };
  }

  /** A marca do arquivo da mensagem (ver TelegramService): a data mais o número da gravação. */
  _docStampOf(m) { return `${m.editDate || m.date}:${m.rev || 0}`; }

  async docStamp(messageId) {
    const m = this._index().find((x) => x.id === Number(messageId) && this._isDoc(x));
    return m ? this._docStampOf(m) : null;
  }

  async catalogStamp(messageId) {
    const m = this._index().find((x) => x.id === Number(messageId) && x.type === 'catalog');
    return m ? m.editDate || m.date : null;
  }

  async writeCatalog(data, caption, previousMessageId) {
    this._require();
    await sleep(300);
    const list = this._index();
    let m = list.find((x) => x.id === Number(previousMessageId) && this._isDoc(x));
    const now = Math.floor(Date.now() / 1000);
    if (!m) { m = { id: this._nextId(list), type: 'catalog', file: this.secondDoc ? this.docName : 'catalog.json.gz', ...(this.secondDoc ? { doc: this.docName } : {}), date: now }; list.push(m); }
    m.caption = caption;
    m.editDate = now;
    m.rev = (m.rev || 0) + 1;
    fs.writeFileSync(path.join(this.dir, m.file), data);
    this._save(list);
    this.lastDocStamp = this._docStampOf(m);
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

  /** A capa: a miniatura do próprio arquivo ("thumb") ou a foto postada antes dele (a da mesma posição, se for um álbum de capas: cover-guess.js). */
  async chatCover(key, messageId) {
    this._requireLogin();
    await sleep(20);
    const all = this._sourceMessages(key);
    const dir = this._sourceDir(key);
    const id = Number(messageId);
    const doc = all.find((m) => m.id === id && m.name);
    if (!doc) return null;
    if (doc.thumb) return fs.readFileSync(path.join(dir, doc.thumb));
    const before = Array.from({ length: LOOK_BACK }, (_, k) => all.find((x) => x.id === id - 1 - k) || null);
    const kind = (m) => (!m ? null : m.name ? 'doc' : m.photo && (m.from || '') === (doc.from || '') && Math.abs((doc.date || 0) - (m.date || 0)) <= 15 * 60 ? 'photo' : null);
    const pos = coverPhotoAt(before.map(kind));
    return pos < 0 ? null : fs.readFileSync(path.join(dir, before[pos].photo));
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
