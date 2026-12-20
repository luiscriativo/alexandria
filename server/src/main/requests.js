// Pedidos de obras feitos no visualizador do servidor (/ler/), por quem entrou com um usuário.
//
// Aqui não há Telegram: o pedido fica num arquivo dentro da biblioteca, na pasta "pedidos", que
// o Admin de desktop lê pela mesma pasta de rede por onde entrega os arquivos:
//
//   pedidos/pedidos.json   escrito só pelo servidor: os pedidos de cada usuário
//   pedidos/admin.json     escrito só pelo Admin: { enabled, removed: [ids] }
//
// Cada arquivo tem um dono só, então os dois lados nunca gravam por cima um do outro. Os
// pedidos só ficam ligados quando o Admin diz que está olhando (admin.json com enabled).
// "Chegou" é quando a obra aparece no acervo do HD; excluído pelo Admin, o pedido sai e a
// pessoa é avisada.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { userError } = require('./shared/errors');
const { requestKey, cleanRequest, findCatalogMatch } = require('./shared/requests');
const { searchBooks } = require('./shared/book-search');

const KEEP_ARRIVED_MS = 7 * 24 * 3600 * 1000;
const MAX_OPEN = 30;
const THUMB_MAX = 120 * 1024;
const ADMIN = { id: 'admin', name: 'Administrador' };

class ReaderRequests {
  /**
   * @param {object} o
   * @param {string} o.libraryDir        a raiz da biblioteca (HD)
   * @param {() => boolean} o.isReady    a biblioteca está ligada?
   * @param {() => object[]} o.getWorks  as obras do acervo do HD, como o leitor as recebe
   */
  constructor({ libraryDir, isReady, getWorks, search = searchBooks, googleKey = () => '', now = Date.now }) {
    this.dir = path.join(libraryDir, 'pedidos');
    this.file = path.join(this.dir, 'pedidos.json');
    this.adminFile = path.join(this.dir, 'admin.json');
    this.isReady = isReady;
    this.getWorks = getWorks;
    this.search = search;
    this.googleKey = googleKey;
    this.now = now;
  }

  _read() {
    const d = readJson(this.file, null);
    return d && Array.isArray(d.requests) ? d : { version: 1, requests: [] };
  }

  _write(d) {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.file, { version: 1, requests: d.requests });
  }

  _admin() {
    const a = this.isReady() ? readJson(this.adminFile, null) : null;
    return { enabled: !!a?.enabled, removed: new Set(Array.isArray(a?.removed) ? a.removed.map(String) : []) };
  }

  enabled() { return this.isReady() && this._admin().enabled; }

  /**
   * Acerta a lista com o acervo e com o que o Admin excluiu. Devolve { data, removed } onde
   * removed são os pedidos deste usuário que o Admin excluiu (saem da lista agora).
   */
  _sync(userId) {
    const d = this._read();
    const admin = this._admin();
    const works = this.getWorks() || [];
    const t = this.now();
    const removed = [];
    let dirty = false;
    const keep = [];
    for (const r of d.requests) {
      if (!r.arrived) {
        const w = findCatalogMatch(works, r);
        if (w) { r.arrived = { workId: w.id, title: w.title, at: t }; dirty = true; }
      }
      // Excluído pelo Admin: fica até a pessoa que pediu abrir a lista (para o aviso)
      if (!r.arrived && admin.removed.has(String(r.id))) {
        if (r.user?.id === userId) { removed.push({ key: r.key, title: r.title }); dirty = true; continue; }
      }
      if (r.arrived && t - r.arrived.at >= KEEP_ARRIVED_MS) { dirty = true; continue; }
      keep.push(r);
    }
    d.requests = keep;
    if (dirty) this._write(d);
    return { data: d, removed, admin };
  }

  _mine(d, userId, admin) {
    return d.requests.filter((r) => r.user?.id === userId && (r.arrived || !admin.removed.has(String(r.id))))
      .map((r) => ({ key: r.key, kind: r.kind, title: r.title, author: r.author, year: r.year, thumb: r.thumb || '', at: r.at, arrived: r.arrived || null, notified: !!r.notified }));
  }

  state(user = ADMIN) {
    if (!this.enabled()) return { ok: true, enabled: false, to: '', list: [], removed: [] };
    const { data, removed, admin } = this._sync(user.id);
    return { ok: true, enabled: true, to: 'servidor', list: this._mine(data, user.id, admin), removed };
  }

  async find(query) { return { ok: true, ...(await this.search(query, { googleKey: this.googleKey() })) }; }

  send(pick, user = ADMIN) {
    if (!this.enabled()) throw userError('Os pedidos não estão ligados nesta biblioteca.', 'NO_RECIPIENT');
    const req = cleanRequest(pick);
    const key = requestKey(req);
    const have = findCatalogMatch(this.getWorks() || [], req);
    if (have) throw Object.assign(userError(`"${have.title}" já está no acervo.`, 'EXISTS'), { workId: have.id });
    const { data, admin } = this._sync(user.id);
    const mine = data.requests.filter((r) => r.user?.id === user.id && !r.arrived && !admin.removed.has(String(r.id)));
    if (mine.some((r) => r.key === key)) throw userError('Você já pediu esta obra. Ela aparece em Minha estante › Pedidos.', 'DUPLICATE');
    if (mine.length >= MAX_OPEN) throw userError(`Você já tem ${MAX_OPEN} pedidos esperando. Cancele algum para pedir outro.`, 'TOO_MANY');
    const thumb = typeof pick?.thumb === 'string' && /^data:image\/(jpeg|png|webp|gif);base64,/.test(pick.thumb) && pick.thumb.length < THUMB_MAX ? pick.thumb : '';
    data.requests = data.requests.filter((r) => !(r.user?.id === user.id && r.key === key));
    data.requests.push({ id: crypto.randomBytes(8).toString('hex'), key, ...req, thumb, user: { id: user.id, name: String(user.name || '').slice(0, 60) }, at: this.now(), arrived: null, notified: false });
    this._write(data);
    return this.state(user);
  }

  cancel(key, user = ADMIN) {
    const d = this._read();
    const before = d.requests.length;
    d.requests = d.requests.filter((r) => !(r.user?.id === user.id && r.key === String(key)));
    if (d.requests.length !== before) this._write(d);
    return this.state(user);
  }

  markNotified(keys, user = ADMIN) {
    const set = new Set(keys || []);
    const d = this._read();
    let dirty = false;
    for (const r of d.requests) if (r.user?.id === user.id && set.has(r.key) && !r.notified) { r.notified = true; dirty = true; }
    if (dirty) this._write(d);
    return this.state(user);
  }

  /** O usuário foi removido: os pedidos dele saem junto. */
  forgetUser(userId) {
    if (!this.isReady()) return;
    const d = this._read();
    const before = d.requests.length;
    d.requests = d.requests.filter((r) => r.user?.id !== String(userId));
    if (d.requests.length !== before) this._write(d);
  }
}

module.exports = { ReaderRequests };
