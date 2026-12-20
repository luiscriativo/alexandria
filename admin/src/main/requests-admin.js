// Pedidos no Admin: junta os pedidos de quem lê, vindos de dois lugares, e diz o que falta.
//
//  - Telegram: as mensagens que o leitor de desktop e o app de Android mandam no privado desta
//    conta (tag #pedidoalexandria). "Atendido" é quando a obra está no catálogo do canal.
//  - Zima: o arquivo pedidos/pedidos.json dentro da biblioteca do servidor, lido pela mesma pasta
//    de rede por onde o Admin entrega arquivos. "Atendido" é quando o servidor marcou que a obra
//    chegou ao HD. O que o Admin exclui vai para pedidos/admin.json (só o Admin escreve nele).
//
// Um pedido com gente dos dois lados só fica atendido quando a obra está nos dois. Excluir
// apaga as mensagens (para os dois lados da conversa) e tira o pedido do Zima; quem pediu é
// avisado no próprio app.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { REQUEST_TAG, groupRequests, findCatalogMatch } = require('./shared/requests');

const POLL_MS = 10 * 60 * 1000;
const NET_TIMEOUT = 5000;

/** Uma promessa com prazo: pasta de rede de um servidor desligado pode travar por minutos. */
const within = (p, ms, fallback) => Promise.race([p, new Promise((r) => { setTimeout(() => r(fallback), ms).unref?.(); })]);

class RequestsAdmin extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                 pasta de dados do Admin
   * @param {object} o.telegram
   * @param {() => object[]} o.getWorks    as obras do catálogo do canal
   * @param {() => string} o.getZimaInbox  a pasta entrada/ da biblioteca do Zima ('' = não configurada)
   * @param {() => boolean} o.isEnabled    os pedidos estão ligados?
   * @param {(req: object) => Promise<string>} [o.thumbFor]  capa pequena de um pedido (data:)
   */
  constructor({ dir, telegram, getWorks, getZimaInbox = () => '', isEnabled = () => true, thumbFor = async () => '', tag = REQUEST_TAG }) {
    super();
    this.file = path.join(dir, 'requests-admin.json');
    this.telegram = telegram;
    this.getWorks = getWorks;
    this.getZimaInbox = getZimaInbox;
    this.isEnabled = isEnabled;
    this.thumbFor = thumbFor;
    this.tag = tag;
    const data = readJson(this.file, null);
    // seen = null: ainda não olhou nenhuma vez (a primeira busca não avisa nada, só anota)
    this.data = { seen: data && Array.isArray(data.seen) ? data.seen : null };
    this.groups = [];
    this.zimaArrived = new Set(); // ids dos pedidos do Zima cuja obra já chegou ao HD
    this.thumbs = new Map();      // chave do pedido → capa (data:) ou '' (não achou)
    this.fetchedAt = null;
    this.error = null;            // o Telegram não respondeu
    this.zimaError = null;        // a pasta do Zima não respondeu
    this.loading = null;
    this.timer = null;
  }

  _save() { writeJsonAtomic(this.file, this.data); }

  // ── Zima (arquivos na biblioteca) ────────────────────────────────────────

  _zimaDir() { const inbox = this.getZimaInbox(); return inbox ? path.join(path.dirname(inbox), 'pedidos') : ''; }

  async _readJson(file) {
    const raw = await within(fs.promises.readFile(file, 'utf8').then((s) => s, (err) => (err.code === 'ENOENT' ? '' : null)), NET_TIMEOUT, null);
    if (raw == null) throw new Error('A pasta da biblioteca do Zima não respondeu (desligado ou fora da rede).');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  async _zimaAdmin() {
    const dir = this._zimaDir();
    const a = dir ? await this._readJson(path.join(dir, 'admin.json')) : null;
    return { enabled: !!a?.enabled, removed: Array.isArray(a?.removed) ? a.removed.map(String) : [] };
  }

  async _writeZimaAdmin(next) {
    const dir = this._zimaDir();
    if (!dir) return;
    // A biblioteca tem de estar lá (a marca do HD): sem ela, a pasta seria criada no disco errado
    const mark = await within(fs.promises.stat(path.join(path.dirname(dir), '.alexandria-volume')).then(() => true, () => false), NET_TIMEOUT, null);
    if (mark == null) throw new Error('A pasta da biblioteca do Zima não respondeu (desligado ou fora da rede).');
    if (!mark) throw new Error('A biblioteca do Zima não está montada (a marca do HD não foi encontrada).');
    await fs.promises.mkdir(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, 'admin.json'), { version: 1, enabled: !!next.enabled, removed: next.removed });
  }

  /** Diz ao servidor do Zima se os pedidos estão ligados (ele só aceita pedidos quando o Admin está olhando). */
  async syncZima() {
    if (!this._zimaDir()) return;
    const a = await this._zimaAdmin();
    const want = !!this.isEnabled();
    if (a.enabled !== want) await this._writeZimaAdmin({ enabled: want, removed: a.removed });
  }

  async _zimaEntries() {
    const dir = this._zimaDir();
    if (!dir) return [];
    const [data, admin] = [await this._readJson(path.join(dir, 'pedidos.json')), await this._zimaAdmin()];
    const removed = new Set(admin.removed);
    const list = Array.isArray(data?.requests) ? data.requests : [];
    this.zimaArrived = new Set(list.filter((r) => r.arrived).map((r) => String(r.id)));
    // Limpa de admin.json os excluídos que o servidor já tirou da lista dele
    const alive = new Set(list.map((r) => String(r.id)));
    const still = admin.removed.filter((id) => alive.has(id));
    if (still.length !== admin.removed.length) await this._writeZimaAdmin({ enabled: admin.enabled, removed: still }).catch(() => {});
    return list.filter((r) => r && r.title && !removed.has(String(r.id))).map((r) => {
      if (r.thumb && !this.thumbs.get(String(r.key || ''))) this._zimaThumb = (this._zimaThumb || new Map()).set(String(r.id), r.thumb);
      return { source: 'zima', id: String(r.id), date: Number(r.at) || 0, from: { id: String(r.user?.id || ''), name: r.user?.name || 'Usuário do Zima', username: '' }, request: { kind: r.kind, title: r.title, author: r.author || '', year: r.year || null } };
    });
  }

  // ── Lista ────────────────────────────────────────────────────────────────

  /** Pedidos com a situação atual (o catálogo pode ter mudado desde a última busca). */
  list() {
    const works = this.getWorks() || [];
    return this.groups.map((g) => {
      const tg = g.messages.filter((m) => m.source === 'telegram');
      const zima = g.messages.filter((m) => m.source === 'zima');
      const w = findCatalogMatch(works, g);
      const need = { desktop: tg.length > 0 && !w, zima: zima.length > 0 && !zima.every((m) => this.zimaArrived.has(m.id)) };
      return { ...g, status: need.desktop || need.zima ? 'pending' : 'done', need, workId: w?.id || null, workTitle: w?.title || '', from: { telegram: tg.length, zima: zima.length } };
    });
  }

  pendingCount() { return this.list().filter((r) => r.status === 'pending').length; }

  summary() {
    return { fetchedAt: this.fetchedAt, error: this.error ? String(this.error.message || this.error) : null, zimaError: this.zimaError ? String(this.zimaError.message || this.zimaError) : null, pending: this.pendingCount(), total: this.groups.length };
  }

  /** Busca no Telegram e no Zima. Avisa ('new') os pedidos pendentes que nunca tinham aparecido. */
  refresh() {
    if (this.loading) return this.loading;
    this.loading = this._refresh().finally(() => { this.loading = null; });
    return this.loading;
  }

  async _refresh() {
    if (!this.isEnabled()) { this.groups = []; this.error = null; this.zimaError = null; this.emit('list', this.list()); return this.list(); }
    const before = new Map(this.groups.map((g) => [g.key, g]));
    let tg = null;
    let zima = null;
    try { tg = (await this.telegram.searchRequests(this.tag)).map((m) => ({ ...m, source: 'telegram', id: m.messageId })); this.error = null; } catch (err) { this.error = err; }
    try { await this.syncZima(); zima = await this._zimaEntries(); this.zimaError = null; } catch (err) { this.zimaError = err; }
    // Uma fonte que não respondeu mantém o que já se sabia dela (não some da tela por um erro de rede)
    const keep = (source) => [...before.values()].flatMap((g) => g.messages.filter((m) => m.source === source).map((m) => ({ ...m, id: m.id ?? m.messageId, from: g.requesters.find((r) => r.source === source) || { id: '', name: '' }, request: { kind: g.kind, title: g.title, author: g.author, year: g.year } })));
    this.groups = groupRequests([...(tg || keep('telegram')), ...(zima || keep('zima'))]);
    // A capa que veio com o pedido do Zima serve para o grupo inteiro
    for (const g of this.groups) {
      if (this.thumbs.get(g.key)) continue;
      const id = g.messages.find((m) => m.source === 'zima' && this._zimaThumb?.has(m.id))?.id;
      if (id) this.thumbs.set(g.key, this._zimaThumb.get(id));
    }
    this.fetchedAt = Date.now();
    const list = this.list();
    const first = this.data.seen == null;
    const seen = new Set(this.data.seen || []);
    const fresh = list.filter((r) => !seen.has(r.key));
    this.data.seen = [...new Set([...seen, ...list.map((r) => r.key)])].slice(-2000);
    this._save();
    this.emit('list', list);
    const news = first ? [] : fresh.filter((r) => r.status === 'pending');
    if (news.length) this.emit('new', news);
    if (this.error && this.zimaError) throw this.error;
    return list;
  }

  /** A capa pequena de um pedido (data:), ou '' se não houver. Procurada uma vez só. */
  async cover(key) {
    const k = String(key);
    if (this.thumbs.has(k)) return this.thumbs.get(k);
    const g = this.groups.find((x) => x.key === k);
    if (!g) return '';
    this.thumbs.set(k, '');
    const t = await this.thumbFor({ title: g.title, author: g.author }).catch(() => '');
    this.thumbs.set(k, t || '');
    return t || '';
  }

  /** Exclui um pedido: apaga as mensagens dele (de todos que pediram) e o tira do Zima. */
  async remove(key) {
    const g = this.groups.find((x) => x.key === String(key));
    if (!g) return this.list();
    const tg = g.messages.filter((m) => m.source === 'telegram');
    const zima = g.messages.filter((m) => m.source === 'zima').map((m) => m.id);
    if (tg.length) await this.telegram.deleteRequestMessages(tg);
    if (zima.length) {
      const a = await this._zimaAdmin();
      await this._writeZimaAdmin({ enabled: a.enabled, removed: [...new Set([...a.removed, ...zima])] });
    }
    this.groups = this.groups.filter((x) => x !== g);
    this.emit('list', this.list());
    return this.list();
  }

  startPolling(ms = POLL_MS) {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.refresh().catch(() => {}), ms);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }
}

module.exports = { RequestsAdmin, POLL_MS };
