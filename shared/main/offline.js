// Obras baixadas para ler sem internet (no app de Android).
//
// O leitor já guarda, sozinho, as obras abertas (as "cópias de leitura", com limite: as lidas
// há mais tempo saem). Aqui é o que a pessoa ESCOLHEU deixar no aparelho: fica até ela tirar,
// não entra no limite das cópias de leitura e vale para qualquer formato (inclusive PDF, que
// normalmente abre por trechos, sem cópia).
//
// "Remover do aparelho" apaga só a cópia local: a obra continua no acervo (ou na estante) e
// volta a abrir pela internet.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { friendlyError, isCancel } = require('./errors');

class OfflineShelf extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir   pasta de dados do app (guarda offline.json)
   * @param {() => Array<{ name: string, works: () => object[], cache: object, ready: () => boolean }>} o.sources
   *        de onde vêm as obras (acervo e estante pessoal), cada uma com o seu cache de leitura;
   *        ready() diz se o catálogo dela já carregou (antes disso, obra "não achada" só não chegou)
   */
  constructor({ dir, sources }) {
    super();
    this.file = path.join(dir, 'offline.json');
    this.sources = sources;
    this.pins = readJson(this.file, {}); // nome do arquivo no cache → { workId, at }
    this.queue = []; // { workId, title, stage: 'waiting' | 'downloading' | 'error', done, total, error }
    this.running = false;
    this.timer = null;
    // Os caches não apagam o que está aqui (nem na limpeza por limite, nem em "Apagar cópias")
    for (const s of this.sources()) this.adopt(s.cache);
  }

  /** Um cache de leitura passa a valer como origem (as estantes de amigos chegam depois de o app abrir). */
  adopt(cache) {
    cache.keep = (name) => !!this.pins[name];
    cache.on('fetch', (p) => this._progress(p));
  }

  /** Uma origem saiu de vez (a pessoa saiu da estante de um amigo): as marcas dela não valem mais. */
  forget(src) {
    let dirty = false;
    for (const [name, pin] of Object.entries(this.pins)) if (pin.src === src) { delete this.pins[name]; dirty = true; }
    this.queue = this.queue.filter((q) => { const f = this._find(q.workId); return !f || f.src !== src; });
    if (dirty) this._save();
    this._changed();
  }

  _find(workId) {
    for (const s of this.sources()) {
      const work = s.works().find((w) => w.id === workId);
      if (work) return { work, cache: s.cache, src: s.name };
    }
    return null;
  }

  _name(found) { return path.basename(found.cache.pathFor(found.work)); }
  _save() { writeJsonAtomic(this.file, this.pins); }

  _changed(delay = 0) {
    if (!delay) { clearTimeout(this.timer); this.timer = null; this.emit('state', this.state()); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emit('state', this.state()); }, delay);
    this.timer.unref?.();
  }

  isPinned(workId) {
    const f = this._find(workId);
    return !!f && !!f.work.file && !!this.pins[this._name(f)] && f.cache.isCached(f.work);
  }

  /** O que está no aparelho e o que está baixando. */
  state() {
    const items = [];
    let dirty = false;
    for (const [name, pin] of Object.entries(this.pins)) {
      const f = this._find(pin.workId);
      // A obra saiu do acervo, o arquivo foi trocado ou a cópia sumiu: a marca não vale mais
      const waiting = this.queue.some((q) => q.workId === pin.workId);
      if (f && f.work.file && this._name(f) === name && f.cache.isCached(f.work)) items.push({ workId: pin.workId, size: f.work.file.size || 0, at: pin.at });
      else if (!waiting && (f || this._ready(pin.src))) { delete this.pins[name]; dirty = true; }
    }
    if (dirty) this._save();
    items.sort((a, b) => (b.at || 0) - (a.at || 0));
    return { ok: true, items, queue: this.queue.map((q) => ({ ...q })), bytes: items.reduce((n, i) => n + i.size, 0) };
  }

  /** O catálogo de onde a obra veio já carregou? (sem ele, uma obra "não achada" pode só não ter chegado ainda.) */
  _ready(src) { const s = this.sources().find((x) => x.name === src); return !!s && s.ready(); }

  /** Põe obras na fila para baixar. Devolve quantas entraram. */
  add(ids) {
    let n = 0;
    for (const id of [...new Set((ids || []).map(String))]) {
      const f = this._find(id);
      if (!f || !f.work.file) continue;
      if (this.queue.some((q) => q.workId === id && q.stage !== 'error')) continue;
      if (this.isPinned(id)) continue;
      this.queue = this.queue.filter((q) => q.workId !== id);
      this.queue.push({ workId: id, title: f.work.title || '', stage: 'waiting', done: 0, total: f.work.file.size || 0, error: null });
      n++;
    }
    this._changed();
    this._next();
    return { ok: true, queued: n };
  }

  async _next() {
    if (this.running) return;
    const item = this.queue.find((q) => q.stage === 'waiting');
    if (!item) return;
    this.running = true;
    const f = this._find(item.workId);
    try {
      if (!f || !f.work.file) throw Object.assign(new Error('Esta obra não está mais no acervo.'), { friendly: true });
      const name = this._name(f);
      const had = !!this.pins[name];
      // Marca antes de baixar: a limpeza por limite roda ao fim do download e não pode levar esta cópia
      this.pins[name] = { workId: item.workId, at: Date.now(), src: f.src };
      item.stage = 'downloading';
      this._changed();
      try {
        await f.cache.ensure(f.work);
      } catch (err) {
        if (!had) delete this.pins[name];
        throw err;
      }
      this._save();
      this.queue = this.queue.filter((q) => q !== item);
    } catch (err) {
      if (isCancel(err) || item.canceled) this.queue = this.queue.filter((q) => q !== item);
      else Object.assign(item, { stage: 'error', error: friendlyError(err) });
    } finally {
      this.running = false;
      this._changed();
      setImmediate(() => this._next());
    }
  }

  _progress(p) {
    const item = this.queue.find((q) => q.workId === p.workId && q.stage === 'downloading');
    if (!item || p.failed) return;
    if (p.total) item.total = p.total;
    if (p.done != null) item.done = p.done;
    this._changed(350);
  }

  /** Desiste de um download (na fila, em andamento ou que falhou). */
  cancel(workId) {
    const item = this.queue.find((q) => q.workId === String(workId));
    if (!item) return { ok: true };
    if (item.stage === 'downloading') { item.canceled = true; this._find(item.workId)?.cache.cancel(item.workId); } else this.queue = this.queue.filter((q) => q !== item);
    this._changed();
    return { ok: true };
  }

  /** Tira do aparelho: apaga a cópia local. A obra continua no acervo. */
  remove(ids) {
    let freed = 0;
    for (const id of [...new Set((ids || []).map(String))]) {
      this.cancel(id);
      const f = this._find(id);
      if (!f || !f.work.file) continue;
      const name = this._name(f);
      if (!this.pins[name]) continue;
      delete this.pins[name];
      if (f.cache.isCached(f.work)) freed += f.work.file.size || 0;
      f.cache.remove(f.work);
    }
    this._save();
    this._changed();
    return { ok: true, freed };
  }

  removeAll() { return this.remove(Object.values(this.pins).map((p) => p.workId)); }

  handlers() {
    return {
      'offline:state': () => this.state(),
      'offline:add': (ids) => this.add(ids),
      'offline:remove': (ids) => this.remove(ids),
      'offline:removeAll': () => this.removeAll(),
      'offline:cancel': (workId) => this.cancel(workId),
    };
  }
}

module.exports = { OfflineShelf };
