// Pesquisa dos dados das obras com o Claude, no servidor — as mesmas três formas do Admin:
//
//  - Importação: as obras da lista (todas ou as marcadas) são pesquisadas e os dados entram
//    direto nas fichas, sem trocar o que você editou à mão.
//  - Uma obra do acervo: a sugestão volta para a tela e você escolhe campo a campo.
//  - Revisão do acervo em lotes: as obras com menos dados primeiro; o resultado fica guardado
//    (sobrevive a fechar a aba e a reiniciar o app) até você aplicar ou descartar.
//
// Uma pesquisa por vez no servidor inteiro. O andamento vai para todas as abas (aviso
// "claude:job"), então dá para acompanhar e parar de qualquer navegador.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const claude = require('./shared/claude');
const review = require('./shared/review');
const wm = require('./shared/work-meta');
const { displayTitle, categories, tagsOf, publishers, seriesList } = require('./shared/catalog-view');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, userError, isCancel } = require('./shared/errors');

const REVIEW_BATCH = 10;
const MAX_PER_RUN = 40;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

class Research extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./claude-service').ClaudeService} o.claude
   * @param {import('./library-store').LibraryStore} o.store
   * @param {import('./inbox').Inbox} o.inbox
   * @param {string} o.configDir
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ claude: service, store, inbox, configDir, log = () => {} }) {
    super();
    this.claude = service;
    this.store = store;
    this.inbox = inbox;
    this.configDir = configDir;
    this.log = log;
    this.job = null;          // a pesquisa em andamento
    this.last = null;         // como terminou a última pesquisa da importação (para a faixa da tela)
    this.pending = undefined; // lote de revisão esperando a conferência (undefined: ainda não lido do disco)
    this.pendingFor = null;
  }

  // ── Andamento ────────────────────────────────────────────────────────────

  publicJob() {
    const j = this.job;
    return { job: j ? { id: j.id, kind: j.kind, title: j.title, count: j.count, workId: j.workId || null, startedAt: j.startedAt, log: j.log } : null, last: this.last };
  }

  _emit() { this.emit('job', this.publicJob()); }

  stop() {
    this.job?.ac.abort();
    return { ok: true };
  }

  /** Dá para começar uma pesquisa agora? (o Claude ligado e com login, e nenhuma outra em andamento) */
  _assertFree() {
    this.claude.assertReady();
    if (this.job) throw userError('O Claude já está pesquisando. Espere terminar ou pare a pesquisa em andamento.', 'BUSY');
  }

  /** Roda uma pesquisa de cada vez, avisando o andamento. fn(run) recebe a função que chama o Claude. */
  async _job({ kind, title, count, workId = null }, fn) {
    this._assertFree();
    const job = { id: crypto.randomUUID(), kind, title, count, workId, startedAt: Date.now(), log: ['Abrindo o Claude Code…'], ac: new AbortController() };
    this.job = job;
    if (kind === 'import') this.last = null;
    this._emit();
    const onProgress = (text) => { job.log = [...job.log.slice(-30), text]; this._emit(); };
    try {
      return await fn((prompt) => this.claude.run({ prompt, onProgress, signal: job.ac.signal }));
    } finally {
      this.job = null;
      this._emit();
    }
  }

  /** O que o Claude precisa saber do acervo para usar as mesmas grafias (gêneros, tags, editoras, séries). */
  _context(works) {
    return {
      categories: categories(works).map((c) => c.name), tags: tagsOf(works).map((t) => t.name), publishers: publishers(works).map((p) => p.name),
      series: seriesList(works).map((s) => s.name), ...this.claude.options(),
    };
  }

  _clean(raw) { return claude.cleanSuggestion(raw, { descriptionMax: this.claude.options().descriptionMax }); }

  // ── Importação ───────────────────────────────────────────────────────────

  /** Pesquisa as obras da lista (as de `ids`, ou todas) e põe os dados nas fichas. */
  async suggestDrafts(ids) {
    this._assertFree();
    const pick = new Set(Array.isArray(ids) ? ids : []);
    const targets = this.inbox.drafts.filter((d) => (!pick.size || pick.has(d.id)) && !d.error);
    if (!targets.length) throw userError('Escolha as obras para pesquisar.', 'EMPTY');
    if (targets.length > MAX_PER_RUN) throw userError(`Peça ao Claude no máximo ${MAX_PER_RUN} obras por vez (marque algumas na lista).`, 'TOO_MANY');
    const targetIds = targets.map((d) => d.id);
    try {
      return await this._job({ kind: 'import', title: `Pesquisando ${plural(targets.length, 'obra', 'obras')} da importação`, count: targets.length }, async (run) => {
        const sug = this._clean(await run(claude.buildPrompt(targets, this._context(this.store.works))));
        let applied = 0;
        // A lista pode ter mudado enquanto o Claude pesquisava: cada dado vai para a obra pelo código dela
        targetIds.forEach((id, i) => { if (this.inbox.applySuggestion(id, sug.works.get(`W${i + 1}`))) applied++; });
        this.inbox.addSeriesNotes(sug.seriesNotes);
        this.inbox._emitState();
        this.last = { state: 'done', applied, count: targets.length, summary: sug.summary, at: Date.now() };
        return { ok: true, applied, count: targets.length, summary: sug.summary };
      });
    } catch (err) {
      if (isCancel(err)) { this.last = null; this._emit(); return { ok: false, canceled: true }; }
      if (!['BUSY', 'EMPTY', 'TOO_MANY'].includes(err?.code)) { this.last = { state: 'error', error: friendlyError(err), code: err?.code || null, at: Date.now() }; this._emit(); }
      throw err;
    }
  }

  // ── Uma obra do acervo ───────────────────────────────────────────────────

  _asDraft(w) { return { name: w.sourceName || `${displayTitle(w)}.${w.format}`, format: w.format, pages: w.pages, meta: w }; }

  async suggestWork(id) {
    this._assertFree();
    const w = this.store.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    const others = this.store.works.filter((x) => x.id !== id);
    return this._job({ kind: 'work', title: `Pesquisando "${displayTitle(w)}"`, count: 1, workId: id }, async (run) => {
      const sug = this._clean(await run(claude.buildPrompt([this._asDraft(w)], this._context(others))));
      const data = sug.works.get('W1');
      if (!data) throw userError('O Claude não encontrou esta obra.', 'NOT_FOUND');
      return { ok: true, suggestion: wm.canonicalMeta(data, others), summary: sug.summary };
    });
  }

  // ── Revisão do acervo em lotes ───────────────────────────────────────────

  _reviewFile() { return path.join(this.configDir, `revisao-${String(this.store.libraryId).slice(0, 8)}.json`); }

  _pending() {
    const id = this.store.libraryId || null;
    if (this.pending === undefined || this.pendingFor !== id) {
      this.pendingFor = id;
      const raw = id ? readJson(this._reviewFile(), null) : null;
      this.pending = raw && Array.isArray(raw.items) ? raw : null;
    }
    return this.pending;
  }

  reviewState() {
    const all = this.store.works;
    return { ok: true, total: all.length, reviewed: all.filter((w) => w.claudeReview).length, batch: REVIEW_BATCH, pending: this._pending() };
  }

  async runReview() {
    this._assertFree();
    if (!this.store.loaded) throw userError('O acervo ainda não foi aberto.', 'NO_CATALOG');
    if (this._pending()) throw userError('Confira o lote anterior antes de pedir outro.', 'PENDING');
    const all = this.store.works;
    const targets = review.pickForReview(all, REVIEW_BATCH);
    if (!targets.length) return { ...this.reviewState(), empty: true };
    const ids = new Set(targets.map((w) => w.id));
    const others = all.filter((x) => !ids.has(x.id));
    return this._job({ kind: 'review', title: `Revisando ${plural(targets.length, 'obra', 'obras')} do acervo`, count: targets.length }, async (run) => {
      const sug = this._clean(await run(claude.buildPrompt(targets.map((w) => this._asDraft(w)), this._context(others))));
      const items = targets.map((w, i) => {
        const data = sug.works.get(`W${i + 1}`);
        const confidence = data?.confidence || 'baixa';
        return { id: w.id, confidence, note: data ? data.note : 'O Claude não devolveu esta obra.', rows: data ? review.reviewRows(w, wm.canonicalMeta({ ...data }, others), confidence) : [] };
      });
      this.pending = { at: new Date().toISOString(), summary: sug.summary, items };
      this.pendingFor = this.store.libraryId;
      writeJsonAtomic(this._reviewFile(), this.pending);
      return this.reviewState();
    });
  }

  /** choices: { [obra]: [campos marcados] }. Grava o que foi marcado e marca todas do lote como revisadas. */
  applyReview(choices = {}) {
    const pending = this._pending();
    if (!pending) return { ...this.reviewState(), applied: 0, saved: [] };
    this.store.library.assertWritable();
    let applied = 0;
    const saved = [];
    for (const item of pending.items) {
      if (!this.store.getWork(item.id)) continue; // foi para a lixeira enquanto isso
      const picked = new Set(Array.isArray(choices?.[item.id]) ? choices[item.id] : []);
      const patch = {};
      for (const r of item.rows) if (picked.has(r.field)) patch[r.field] = r.next;
      // Uma obra que não aceitar os dados fica de fora (e volta num próximo lote), sem travar as outras
      try {
        const clean = wm.cleanMeta(patch, this.store.works);
        saved.push(this.store.updateWork(item.id, { ...clean, claudeReview: { at: pending.at, confidence: item.confidence } }, { source: 'claude' }));
        if (Object.keys(clean).length) applied++;
      } catch (err) {
        if (err?.code === 'LIBRARY_UNAVAILABLE') throw err;
        this.log(`revisão: "${item.id}" não pôde ser atualizada: ${friendlyError(err)}`);
      }
    }
    this.discardReview();
    return { ...this.reviewState(), applied, saved };
  }

  /** Joga fora o lote sem marcar as obras (elas voltam a entrar nos próximos). */
  discardReview() {
    try { if (this.store.libraryId) fs.rmSync(this._reviewFile(), { force: true }); } catch { /* já não existe */ }
    this.pending = null;
    this.pendingFor = this.store.libraryId || null;
    return this.reviewState();
  }

  shutdown() { this.job?.ac.abort(); }
}

module.exports = { Research, REVIEW_BATCH, MAX_PER_RUN };
