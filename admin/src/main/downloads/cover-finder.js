// Capa para um resultado cujo site não manda imagem (BJ-Share; CapybaraBR sem a chave): procura
// pelo título e autor nas mesmas bases que a importação já usa (Google Books e Open Library).
// Só o ENDEREÇO da capa é guardado (um arquivo pequeno, com limite), nunca a imagem: quem mostra é
// a tela, direto da internet. O que não achou também fica anotado, para não perguntar de novo.
'use strict';

const { readJson, writeJsonAtomic } = require('../shared/store');
const { key } = require('./release-title');

const MAX = 4000; // endereços guardados
const MISS_DAYS = 30; // "não achei" vale por um mês
const PARALLEL = 2;
const PAUSE_MS = 30 * 60000; // uma base recusou por limite de pedidos: para de perguntar por meia hora

class CoverFinder {
  /**
   * @param {object} o
   * @param {string} o.file    onde guardar (JSON)
   * @param {(q: { title, authors }, opts) => Promise<{ results }>} o.lookup
   */
  constructor({ file, lookup, now = () => Date.now() }) {
    this.file = file;
    this.lookup = lookup;
    this.now = now;
    const saved = readJson(file, {});
    // Só vale "não achei" anotado quando as bases responderam (ok: 1); os antigos, gravados com uma base fora do ar, saem
    this.map = new Map(Object.entries(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}).filter(([, v]) => v && (v.u || v.ok)));
    this.pausedUntil = 0;
    this.pending = new Map();
    this.queue = [];
    this.active = 0;
    this.timer = null;
  }

  _key(title, author) { return `${key(title)}|${key(String(author || '').split(',')[0])}`.slice(0, 200); }

  /** O que já se sabe, sem perguntar a ninguém: endereço, ou '' (não achou ou ainda não procurou). */
  cached(title, author) { return this.map.get(this._key(title, author))?.u || ''; }

  /** Procura (uma vez por livro). Devolve o endereço https da capa, ou ''. */
  find(title, author) {
    const k = this._key(title, author);
    if (key(title).length < 3) return Promise.resolve('');
    const hit = this.map.get(k);
    if (hit && (hit.u || this.now() - hit.t < MISS_DAYS * 86400000)) return Promise.resolve(hit.u || '');
    if (this.pending.has(k)) return this.pending.get(k);
    if (this.now() < this.pausedUntil) return Promise.resolve(''); // tenta de novo mais tarde, sem anotar nada
    const p = new Promise((resolve) => { this.queue.push({ k, title, author, resolve }); this._next(); });
    this.pending.set(k, p);
    return p;
  }

  /** A cota mudou (chave nova): volta a perguntar já. */
  resume() { this.pausedUntil = 0; }

  _next() {
    while (this.active < PARALLEL && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      this._run(job).then((u) => {
        this.active--;
        this.pending.delete(job.k);
        job.resolve(u);
        this._next();
      });
    }
  }

  async _run({ k, title, author }) {
    let url = '';
    let failed = false;
    try {
      const { results, errors } = await this.lookup({ title, authors: author ? [String(author).split(',')[0].trim()] : [], language: 'pt' }, { limit: 6 });
      // Uma base que não respondeu pode ser justamente a que tinha a capa: só anota "não achei" quando as duas responderam
      failed = (errors || []).length > 0;
      if ((errors || []).some((e) => /429/.test(e))) this.pausedUntil = this.now() + PAUSE_MS; // limite diário: insistir só gasta o que sobra
      const want = key(title);
      const first = want.split(' ')[0];
      // Só aceita capa de um livro cujo título comece igual (a busca devolve parecidos)
      const ok = results.find((r) => /^https:\/\//.test(r.coverUrl || '') && (key(r.title).startsWith(want) || want.startsWith(key(r.title).split(' ').slice(0, 4).join(' ')) && key(r.title).split(' ')[0] === first));
      url = ok ? String(ok.coverUrl).slice(0, 500) : '';
    } catch { failed = true; }
    if (!failed || url) {
      this.map.set(k, { u: url, t: this.now(), ok: 1 });
      if (this.map.size > MAX) for (const old of [...this.map.keys()].slice(0, this.map.size - MAX)) this.map.delete(old);
      this._saveSoon();
    }
    return url;
  }

  _saveSoon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; try { writeJsonAtomic(this.file, Object.fromEntries(this.map)); } catch { /* fica para a próxima */ } }, 5000);
    this.timer.unref?.();
  }
}

module.exports = { CoverFinder };
