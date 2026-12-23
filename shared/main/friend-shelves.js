// Estantes de amigos: as estantes pessoais que outras pessoas compartilharam com esta conta.
//
// Quem tem uma estante (shelf.js) gera um link de convite do canal dela. Quem recebe o link o
// cola aqui: o app entra no canal como participante e passa a ler o catálogo, as capas e os
// arquivos de lá — só leitura; quem publica é o dono. Nada é copiado: o que o dono adicionar
// depois aparece sozinho, e quando ele tira o acesso (ou a pessoa sai) a estante some.
//
// A lista não é guardada em configuração nenhuma: são os canais com o título de estante em que
// a conta participa sem ser a dona. Em outro aparelho, com a mesma conta, elas já aparecem.
//
// Como na estante pessoal, as capas e os arquivos saem pelo servidor local do acervo; o número
// da mensagem vai com "a<canal>_" na frente (ownsId).
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { parseCatalog } = require('./catalog');
const { BookOpener } = require('./books');
const { friendlyError, userError } = require('./errors');
const { SHELF_TITLE, ownerFromAbout } = require('./shelf');

const MARK = 'a';
const ID = /^a(\d+)_(\d+)$/;
const POLL_MS = 5 * 60 * 1000;

class FriendShelves extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                 pasta das estantes de amigos no perfil do app (cópia dos catálogos)
   * @param {object} o.telegram            o serviço do acervo (cada estante usa a mesma conexão)
   * @param {object} o.stream              StreamServer
   * @param {Function} o.ReadingCache      a classe do cache de leitura do leitor
   * @param {object} o.cache               o cache de leitura do acervo (as estantes dividem a pasta e o limite)
   * @param {string} o.pagesDir            páginas de HQ já preparadas
   * @param {string} [o.imageDir]          cache de capas em disco (o mesmo do acervo)
   * @param {boolean} [o.streamComics]     HQ em CBZ abre por streaming (Android)
   */
  constructor(o) {
    super();
    this.o = o;
    this.dir = o.dir;
    this.main = o.telegram;
    this.shelves = new Map(); // id do canal → { id, name, status, error, catalog, meta, tg, cache, opener }
    this.status = 'off';      // off (sem conta) | loading (primeira leitura) | ready
    this.error = null;
    this.refreshing = null;
    this.timer = null;
    this.account = null;      // a conta a que a lista guardada pertence
  }

  // ── Situação ─────────────────────────────────────────────────────────────

  _changed() { this.emit('state', this.publicState()); }

  _list() { return [...this.shelves.values()].sort((a, b) => this.label(a).localeCompare(this.label(b), 'pt-BR')); }

  /** "Estante de Marina" (ou "Estante compartilhada", enquanto o nome de quem compartilhou não chega). */
  label(s) { return s.name ? `Estante de ${s.name}` : 'Estante compartilhada'; }

  /** As obras de uma estante que dá para ler (as que ainda estão sendo enviadas pelo dono ficam de fora). */
  _works(s) { return (s.catalog?.works || []).filter((w) => w.file); }

  /** A obra como as telas a recebem: de quem é a estante e as capas apontando para o canal dela. */
  _publicWork(s, w) {
    const mark = (c) => (c ? { ...c, messageId: `${MARK}${s.id}_${c.messageId}` } : null);
    return { ...w, friend: { id: s.id, name: s.name, label: this.label(s) }, cover: mark(w.cover), coverOriginal: null, claudeReview: undefined };
  }

  publicState() {
    const list = this._list();
    return {
      status: this.status,
      error: this.error,
      shelves: list.map((s) => ({ id: s.id, name: s.name, label: this.label(s), status: s.status, error: s.error, count: this._works(s).length })),
      works: list.flatMap((s) => this._works(s).map((w) => this._publicWork(s, w))),
    };
  }

  works() { return this._list().flatMap((s) => this._works(s)); }

  /** A obra e a estante dela, pelo código da obra. */
  find(workId) {
    for (const s of this.shelves.values()) {
      const work = this._works(s).find((w) => w.id === workId);
      if (work) return { shelf: s, work };
    }
    return null;
  }

  getWork(workId) { return this.find(workId)?.work || null; }

  /** Para as obras baixadas no aparelho (offline.js): cada estante é uma origem, com o cache dela. */
  sources() { return this._list().map((s) => ({ name: `amigo-${s.id}`, works: () => this._works(s), cache: s.cache, ready: () => s.status === 'ready' || s.status === 'empty' })); }

  // ── Cópia guardada ───────────────────────────────────────────────────────

  _listFile() { return path.join(this.dir, 'estantes.json'); }
  _catalogFile(id) { return path.join(this.dir, `${String(id).replace(/\D/g, '')}.json`); }

  _saveList() {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this._listFile(), { account: this.account, shelves: this._list().map((s) => ({ id: s.id, name: s.name })) });
  }

  /** Mostra o que já estava guardado (se for da mesma conta), sem esperar a internet. */
  _loadCached() {
    const saved = readJson(this._listFile(), null);
    if (!saved || saved.account !== this.account) { if (saved) fs.rmSync(this.dir, { recursive: true, force: true }); return; }
    for (const x of saved.shelves || []) {
      if (!x?.id || this.shelves.has(String(x.id))) continue;
      const s = this._make(String(x.id), x.name || '');
      const c = readJson(this._catalogFile(s.id), null);
      if (c?.data) {
        try { s.catalog = parseCatalog(Buffer.from(c.data, 'base64')).catalog; s.meta = { messageId: c.messageId, editDate: c.editDate }; s.status = 'ready'; } catch { /* cópia estragada: lê de novo */ }
      }
      this.shelves.set(s.id, s);
    }
  }

  // ── Abrir ────────────────────────────────────────────────────────────────

  _make(id, name, tg = null) {
    const o = this.o;
    const view = tg || this.main.secondary();
    const cache = new o.ReadingCache({ dir: o.cache.dir, telegram: view, getChannelId: () => id, getLimitBytes: o.cache.getLimitBytes });
    cache.inUse = o.cache.inUse;
    cache.on('fetch', (p) => this.emit('fetch', p));
    const stream = Object.create(o.stream);
    stream.fileUrl = (messageId, mime) => o.stream.fileUrl(`${MARK}${id}_${messageId}`, mime);
    const opener = new BookOpener({ cache, stream, pagesDir: o.pagesDir, streamComics: !!o.streamComics });
    opener.on('pages', (p) => this.emit('pages', p));
    const s = { id, name, status: 'opening', error: null, catalog: null, meta: null, named: false, tg: view, cache, opener, loading: null };
    this.emit('cache', cache);
    return s;
  }

  /** Confere quais estantes a conta tem e lê o que mudou em cada uma. Uma conferência de cada vez. */
  refresh() {
    if (!this.refreshing) this.refreshing = this._refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async _refresh() {
    if (this.main.status.state !== 'ready') { this.status = 'off'; this._changed(); return this.publicState(); }
    const account = String(this.main.status.user?.id || '');
    if (this.account !== account) { this._forgetAll(); this.account = account; this._loadCached(); }
    if (this.status !== 'ready') { this.status = 'loading'; this._changed(); }
    let channels;
    try {
      channels = (await this.main.listChannels()).filter((c) => !c.isCreator && c.isBroadcast && c.isPrivate && c.title === SHELF_TITLE);
    } catch (err) {
      // Sem internet: continua mostrando o que já tinha
      this.error = friendlyError(err);
      this.status = 'ready';
      this._changed();
      return this.publicState();
    }
    this.error = null;
    const ids = new Set(channels.map((c) => String(c.id)));
    for (const s of [...this.shelves.values()]) {
      if (ids.has(s.id)) continue;
      // O dono tirou o acesso (ou a pessoa saiu pelo Telegram): some daqui também
      this.emit('toast', 'info', `Você não tem mais acesso à ${this.label(s).replace(/^E/, 'e')}.`);
      this._drop(s);
    }
    for (const id of ids) if (!this.shelves.has(id)) this.shelves.set(id, this._make(id, ''));
    this._saveList();
    this._changed();
    for (const s of [...this.shelves.values()]) { await this._load(s); this._changed(); }
    this.status = 'ready';
    this._saveList();
    this._changed();
    return this.publicState();
  }

  _load(s) {
    if (!s.loading) s.loading = this._loadOne(s).finally(() => { s.loading = null; });
    return s.loading;
  }

  async _loadOne(s) {
    try {
      await s.tg.useChannel(s.id);
      // De quem é: está na descrição do canal (o app de quem compartilha escreve lá)
      if (!s.named) {
        const about = await s.tg.channelAbout().catch(() => null);
        if (about != null) { s.named = true; s.name = ownerFromAbout(about) || s.name; }
      }
      // O catálogo só é baixado de novo se a mensagem dele mudou
      if (s.catalog && s.meta?.messageId) {
        const stamp = await s.tg.catalogStamp(s.meta.messageId).catch(() => null);
        if (stamp && stamp === s.meta.editDate) { s.status = 'ready'; s.error = null; return; }
      }
      const remote = await s.tg.readCatalog();
      if (!remote) { s.catalog = null; s.meta = null; s.status = 'empty'; s.error = null; fs.rmSync(this._catalogFile(s.id), { force: true }); return; }
      s.catalog = parseCatalog(remote.data).catalog;
      s.meta = { messageId: remote.messageId, editDate: remote.editDate };
      s.status = 'ready';
      s.error = null;
      fs.mkdirSync(this.dir, { recursive: true });
      writeJsonAtomic(this._catalogFile(s.id), { ...s.meta, data: Buffer.from(remote.data).toString('base64') });
    } catch (err) {
      // Sem resposta agora: continua com o que já tinha, e diz por quê
      s.error = friendlyError(err);
      s.status = s.catalog ? 'ready' : 'error';
    }
  }

  // ── Adicionar e sair ─────────────────────────────────────────────────────

  _requireAccount() {
    if (this.main.status.state !== 'ready') throw userError('Entre na sua conta do Telegram antes de adicionar a estante de um amigo.', 'NOT_CONNECTED');
  }

  /**
   * Adiciona a estante de um amigo pelo link de convite que ele mandou.
   * → { ok, id, name, label, works, already }
   */
  async join(link) {
    this._requireAccount();
    const account = String(this.main.status.user?.id || '');
    if (this.account !== account) { this._forgetAll(); this.account = account; this._loadCached(); }
    const info = await this.main.checkInvite(link);
    if (info.isCreator) throw userError('Este link é da sua própria estante. As suas obras já estão em "Minhas obras".', 'OWN_SHELF');
    if (info.title !== SHELF_TITLE || !info.isBroadcast) throw userError('Este link não é de uma estante do Alexandria. Peça ao seu amigo o link que aparece em Minhas obras › Compartilhar.', 'NOT_A_SHELF');
    const tg = this.main.secondary();
    const ch = await tg.joinInvite(link);
    const id = String(ch.id);
    let s = this.shelves.get(id);
    const already = !!s;
    if (!s) { s = this._make(id, ownerFromAbout(info.about), tg); this.shelves.set(id, s); }
    if (this.status === 'off') this.status = 'ready';
    this._saveList();
    this._changed();
    await this._load(s);
    this._saveList();
    this._changed();
    if (s.status === 'error') throw userError(`A estante foi adicionada, mas ainda não deu para ler as obras: ${s.error}`, 'SHELF_NOT_READ');
    return { ok: true, id, name: s.name, label: this.label(s), works: this._works(s).length, already };
  }

  /** Sai da estante de um amigo: o app deixa o canal e apaga as cópias que fez. */
  async leave(id) {
    this._requireAccount();
    const s = this.shelves.get(String(id));
    if (!s) return { ok: true };
    const label = this.label(s);
    try {
      await s.tg.useChannel(s.id);
      await s.tg.leaveChannel();
    } catch (err) {
      if (err.code !== 'CHANNEL_NOT_FOUND') throw err; // já não participava: só falta sumir daqui
    }
    this._drop(s);
    this._saveList();
    this._changed();
    return { ok: true, label };
  }

  /** A estante sai do app: obras abertas, cópias de leitura, capas e a cópia do catálogo. */
  _drop(s) {
    s.opener.closeAll();
    for (const w of this._works(s)) { try { s.cache.remove(w); } catch { /* a cópia já tinha saído */ } }
    fs.rmSync(this._catalogFile(s.id), { force: true });
    if (this.o.imageDir) {
      let names = [];
      try { names = fs.readdirSync(this.o.imageDir); } catch { /* sem cache de capas */ }
      for (const n of names) if (n.startsWith(`${s.id}-`)) fs.rm(path.join(this.o.imageDir, n), { force: true }, () => {});
    }
    this.shelves.delete(s.id);
    this.emit('left', `amigo-${s.id}`);
  }

  _forgetAll() {
    for (const s of this.shelves.values()) s.opener.closeAll();
    this.shelves.clear();
  }

  /** A conta saiu ou mudou: nada destas estantes vale para a próxima. */
  reset() {
    this._forgetAll();
    this.account = null;
    this.status = 'off';
    this.error = null;
    fs.rmSync(this.dir, { recursive: true, force: true });
    this._changed();
  }

  /** Confere de tempos em tempos se chegou obra nova (ou se uma estante saiu). */
  start() {
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (this.main.status.state === 'ready' && this.account) this.refresh().catch(() => {}); }, POLL_MS);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  // ── Ler ──────────────────────────────────────────────────────────────────

  /** Este número de mensagem (numa URL do servidor local) é de uma estante de amigo? */
  ownsId(id) { return typeof id === 'string' && ID.test(id); }

  _target(id) {
    const m = ID.exec(String(id));
    const s = m && this.shelves.get(m[1]);
    if (!s) throw userError('Esta estante não está mais disponível.', 'SHELF_GONE');
    return { s, messageId: Number(m[2]) };
  }

  async _ready(s, ms = 20000) {
    if (s.tg.channel) return;
    if (s.loading) await Promise.race([s.loading, new Promise((r) => setTimeout(r, ms))]);
    if (!s.tg.channel) await s.tg.useChannel(s.id);
  }

  async fileSource(id) {
    const { s, messageId } = this._target(id);
    await this._ready(s);
    return s.tg.fileSource(messageId);
  }

  /** Capa de uma obra, com a mesma cópia em disco que as do acervo têm. */
  async image(id) {
    const { s, messageId } = this._target(id);
    const file = this.o.imageDir ? path.join(this.o.imageDir, `${s.id}-${messageId}.jpg`) : null;
    if (file) { try { return await fs.promises.readFile(file); } catch { /* ainda não está no cache */ } }
    await this._ready(s);
    const buffer = await s.tg.downloadImage(messageId);
    if (file && buffer?.length) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFile(file, buffer, () => {}); }
    return buffer;
  }

  async openWork(workId) {
    const f = this.find(workId);
    if (!f) throw userError('Esta obra não está mais na estante do seu amigo.', 'NOT_FOUND');
    await this._ready(f.shelf);
    return f.shelf.opener.open(f.work);
  }

  cachedIds() { return this._list().flatMap((s) => this._works(s).filter((w) => s.cache.isCached(w)).map((w) => w.id)); }
  removeCached(workId) { const f = this.find(workId); if (f) f.shelf.cache.remove(f.work); }
  cancel(workId) { for (const s of this.shelves.values()) s.cache.cancel(workId); }
  closeBook(key) { for (const s of this.shelves.values()) s.opener.close(key); }
  closeAll() { for (const s of this.shelves.values()) s.opener.closeAll(); }

  // ── Chamadas das telas (as mesmas no desktop e no Android) ───────────────

  handlers() {
    return {
      'friends:state': () => this.publicState(),
      'friends:refresh': () => this.refresh(),
      'friends:join': (link) => this.join(String(link || '')),
      'friends:leave': (id) => this.leave(String(id)),
    };
  }
}

module.exports = { FriendShelves, FRIEND_MARK: MARK };
