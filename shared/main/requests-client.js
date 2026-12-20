// Pedidos do lado de quem lê (leitor de desktop e app de Android): procurar a obra, mandar o
// pedido no privado de quem administra e acompanhar até ela chegar ao acervo.
//
//  - Para quem mandar: o @usuário fica numa nota no canal (requests.js, NOTE_TAG). Sem a nota, os
//    pedidos estão desligados e a tela não mostra nada disso.
//  - Os pedidos feitos ficam só neste aparelho (pedidos.json), cada um com a mensagem mandada.
//  - Acervo novo: pedido cuja obra chegou ganha `arrived`; a pessoa é avisada uma vez e o pedido
//    sai da lista uma semana depois.
//  - Quem administra excluiu o pedido: a mensagem some dos dois lados; ao abrir o canal o app
//    percebe e tira o pedido (um erro de rede nunca tira nada).
'use strict';

const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { userError, rawMessage } = require('./errors');
const { NOTE_TAG, requestKey, cleanRequest, formatRequestMessage, parseNote, findCatalogMatch } = require('./requests');
const { searchBooks } = require('./book-search');

const KEEP_ARRIVED_MS = 7 * 24 * 3600 * 1000;
const MAX_OPEN = 30;
const THUMB_MAX = 400 * 1024;

class RequestsClient extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                 pasta de dados do app
   * @param {object} o.telegram            TelegramService (ou o de demonstração)
   * @param {() => string|null} o.getChannelId
   * @param {() => object[]} o.getWorks    as obras do acervo (para saber o que já chegou)
   * @param {(q: string, o: object) => Promise<object>} [o.search]  troca a busca (testes)
   */
  constructor({ dir, telegram, getChannelId, getWorks, search = searchBooks, now = Date.now }) {
    super();
    this.file = path.join(dir, 'pedidos.json');
    this.telegram = telegram;
    this.getChannelId = getChannelId;
    this.getWorks = getWorks;
    this.search = search;
    this.now = now;
    const data = readJson(this.file, null);
    this.data = data && typeof data === 'object' && Array.isArray(data.list) ? data : { channelId: null, list: [] };
    this.to = { channelId: null, username: '' }; // para quem vão os pedidos deste canal
    this.searching = null;
    this.checkedAt = 0;
  }

  /**
   * O estado do acervo mudou (catalog:state): confere o que chegou e, quando o acervo acabou de
   * vir do canal, relê a nota e os pedidos excluídos (no máximo uma vez a cada 15 segundos).
   */
  onCatalog(st) {
    if (!st || st.status !== 'ready') return;
    this.catalogChanged();
    const fresh = this.to.channelId !== this._channel() || (!st.fromCache && this.now() - this.checkedAt > 15000);
    if (!fresh || this.checking) return;
    this.checking = true;
    this.channelReady().catch(() => {}).finally(() => { this.checking = false; });
  }

  _save() { writeJsonAtomic(this.file, this.data); }
  _channel() { return this.getChannelId() ?? null; }

  /** Pedidos deste canal (outro canal escolhido = lista vazia). */
  list() { return (this.data.channelId ?? null) === this._channel() ? this.data.list : []; }

  recipient() { return this.to.channelId === this._channel() ? this.to.username : ''; }

  state() { return { ok: true, enabled: !!this.recipient(), to: this.recipient(), list: this.list() }; }

  _changed() { this.emit('state', this.state()); }

  /**
   * O canal abriu (ou o acervo foi relido): descobre para quem vão os pedidos e tira os que quem
   * administra excluiu. Devolve os excluídos (para o aviso).
   */
  async channelReady() {
    const ch = this._channel();
    if (!ch) return [];
    // Canal ainda não aberto (o acervo guardado aparece antes) ou sem rede: fica o que já se sabia
    // e a próxima mudança do acervo tenta de novo
    let note;
    try { note = await this.telegram.findChannelNote(NOTE_TAG); } catch { return []; }
    this.to = { channelId: ch, username: parseNote(note?.text) };
    this.checkedAt = this.now();
    const gone = await this._dropDeleted();
    this._changed();
    if (gone.length) this.emit('removed', gone.map((r) => ({ key: r.key, title: r.title })));
    return gone;
  }

  async _dropDeleted() {
    const waiting = this.list().filter((r) => !r.arrived && r.messageId && r.sentTo);
    if (!waiting.length) return [];
    const byTo = new Map();
    for (const r of waiting) byTo.set(r.sentTo, [...(byTo.get(r.sentTo) || []), r]);
    const gone = [];
    for (const [to, list] of byTo) {
      let alive;
      try { alive = await this.telegram.privateMessagesExist(to, list.map((r) => r.messageId)); } catch { continue; }
      for (const r of list) if (!alive.has(Number(r.messageId))) gone.push(r);
    }
    if (!gone.length) return [];
    const keys = new Set(gone.map((r) => r.key));
    this.data.list = this.data.list.filter((r) => !keys.has(r.key));
    this._save();
    return gone;
  }

  /** Acervo novo: marca os pedidos que chegaram e tira os que chegaram há mais de uma semana. */
  catalogChanged() {
    const list = this.list();
    if (!list.length) return [];
    const works = this.getWorks() || [];
    const t = this.now();
    const arrived = [];
    for (const r of list) {
      if (r.arrived) continue;
      const w = findCatalogMatch(works, r);
      if (w) { r.arrived = { workId: w.id, title: w.title, at: t }; arrived.push(r); }
    }
    const before = this.data.list.length;
    this.data.list = this.data.list.filter((r) => !r.arrived || t - r.arrived.at < KEEP_ARRIVED_MS);
    if (arrived.length || this.data.list.length !== before) { this._save(); this._changed(); }
    if (arrived.length) this.emit('arrived', arrived.map((r) => ({ key: r.key, title: r.title, workId: r.arrived.workId })));
    return arrived;
  }

  async find(query) {
    this.searching?.abort();
    const ac = new AbortController();
    this.searching = ac;
    try { return { ok: true, ...(await this.search(query, { signal: ac.signal })) }; } finally { if (this.searching === ac) this.searching = null; }
  }

  /** Manda o pedido. pick: { kind, title, author, year, thumb } */
  async send(pick) {
    const to = this.recipient();
    if (!to) throw userError('Os pedidos não estão ligados neste acervo.', 'NO_RECIPIENT');
    const req = cleanRequest(pick);
    const key = requestKey(req);
    const have = findCatalogMatch(this.getWorks() || [], req);
    if (have) throw Object.assign(userError(`"${have.title}" já está no acervo.`, 'EXISTS'), { workId: have.id });
    if (this.list().some((r) => r.key === key && !r.arrived)) throw userError('Você já pediu esta obra. Ela aparece em Minha estante › Pedidos.', 'DUPLICATE');
    if (this.list().filter((r) => !r.arrived).length >= MAX_OPEN) throw userError(`Você já tem ${MAX_OPEN} pedidos esperando. Cancele algum para pedir outro.`, 'TOO_MANY');
    let sent;
    try { sent = await this.telegram.sendPrivateMessage(to, formatRequestMessage(req)); } catch (err) {
      if (err?.friendly) throw err;
      const raw = rawMessage(err);
      if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID|No user has|Cannot find any entity/i.test(raw)) throw userError(`A conta @${to}, que recebe os pedidos, não foi encontrada. Avise quem cuida do acervo.`, 'NO_RECIPIENT');
      if (/PRIVACY|USER_IS_BLOCKED|CHAT_WRITE_FORBIDDEN|PEER_FLOOD/i.test(raw)) throw userError(`O Telegram não deixou mandar a mensagem para @${to}. Peça a quem cuida do acervo para adicionar você aos contatos.`, 'BLOCKED');
      throw err;
    }
    const ch = this._channel();
    if ((this.data.channelId ?? null) !== ch) this.data = { channelId: ch, list: [] };
    const thumb = typeof pick?.thumb === 'string' && /^data:image\/(jpeg|png|webp|gif);base64,/.test(pick.thumb) && pick.thumb.length < THUMB_MAX ? pick.thumb : '';
    this.data.list = this.data.list.filter((r) => r.key !== key);
    this.data.list.push({ key, ...req, thumb, sentTo: to, messageId: sent.messageId, at: this.now(), arrived: null, notified: false });
    this._save();
    this._changed();
    return this.state();
  }

  /** Cancela um pedido: apaga a mensagem (para os dois lados) e tira da lista. */
  async cancel(key) {
    const r = this.list().find((x) => x.key === String(key));
    if (!r) return this.state();
    if (!r.arrived && r.messageId && r.sentTo) await this.telegram.deletePrivateMessage(r.sentTo, r.messageId);
    this.data.list = this.data.list.filter((x) => x !== r);
    this._save();
    this._changed();
    return this.state();
  }

  /** A pessoa já viu o aviso "chegou" destes pedidos. */
  markNotified(keys) {
    const set = new Set(keys || []);
    for (const r of this.list()) if (set.has(r.key)) r.notified = true;
    this._save();
    return this.state();
  }

  handlers() {
    return {
      'requests:info': () => this.state(),
      'requests:search': (q) => this.find(q),
      'requests:send': (pick) => this.send(pick),
      'requests:cancel': (key) => this.cancel(key),
      'requests:notified': (keys) => this.markNotified(keys),
    };
  }
}

module.exports = { RequestsClient, KEEP_ARRIVED_MS };
