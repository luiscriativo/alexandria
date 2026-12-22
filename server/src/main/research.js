// Pesquisa dos dados das obras com o Claude, no servidor — as mesmas duas formas do Admin
// (a importação não pesquisa: o Claude trabalha só no acervo):
//
//  - Uma obra do acervo: a sugestão volta para a tela e você escolhe campo a campo.
//    (E a capa: o Claude acha imagens na internet, o servidor baixa e você escolhe uma.)
//  - Revisão do acervo em lotes (do tamanho que você escolher): as obras com menos dados
//    primeiro; tudo o que o Claude achar é gravado na ficha, e fica guardado o relatório do
//    último lote — quanto gastou (tokens, buscas, tempo) e o que mudou em cada obra.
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
const { friendlyError, userError } = require('./shared/errors');

const REVIEW_BATCH = review.BATCH_DEFAULT;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const { PendingCovers, keepFoundCovers, undoFields, undoneWork, COVERS_ASKED, COVERS_ASKED_ONE, COVERS_SHOWN } = require('./shared/research-kit');

class Research extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./claude-service').ClaudeService} o.claude
   * @param {import('./library-store').LibraryStore} o.store
   * @param {import('./cover-picks').CoverPicks} o.picks capas para escolher (a busca de capa)
   * @param {string} o.configDir
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ claude: service, store, picks, configDir, log = () => {} }) {
    super();
    this.claude = service;
    this.store = store;
    this.picks = picks;
    this.configDir = configDir;
    this.log = log;
    // As capas que o Claude achou, guardadas por obra até a pessoa decidir (uma lista por biblioteca)
    this.covers = new PendingCovers({
      file: () => (store.libraryId ? path.join(configDir, `capas-pendentes-${String(store.libraryId).slice(0, 8)}.json`) : null),
      picks, getWork: (id) => store.getWork(id), titleOf: displayTitle, ready: () => store.loaded,
    });
    this.undoData = undefined; // como estava cada ficha antes do último lote (undefined: ainda não lido do disco)
    this.undoFor = null;
    this.job = null;          // a pesquisa em andamento
    this.pending = undefined; // lote de revisão esperando a conferência (undefined: ainda não lido do disco)
    this.pendingFor = null;
  }

  // ── Andamento ────────────────────────────────────────────────────────────

  publicJob() {
    const j = this.job;
    return { job: j ? { id: j.id, kind: j.kind, title: j.title, count: j.count, workId: j.workId || null, startedAt: j.startedAt, log: j.log, searches: j.searches || 0, fetches: j.fetches || 0 } : null };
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
    this._emit();
    const onProgress = (text, n) => { job.log = [...job.log.slice(-30), text]; if (n) { job.searches = n.searches; job.fetches = n.fetches; } this._emit(); };
    try {
      return await fn((prompt, opts = {}) => this.claude.run({ prompt, onProgress, signal: job.ac.signal, ...opts }), { signal: job.ac.signal, progress: onProgress });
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

  /**
   * Procura a capa de uma obra do acervo: o Claude acha imagens e páginas na internet, o
   * servidor baixa e devolve as que abriram, para você escolher. Nada muda na obra aqui.
   * Devolve { ok, set, items, summary }.
   */
  async findCover(id) {
    this._assertFree();
    const w = this.store.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    return this._job({ kind: 'cover', title: `Procurando a capa de "${displayTitle(w)}"`, count: 1, workId: id }, async (run, { signal, progress }) => {
      const ans = claude.cleanCoverAnswer(await run(claude.buildCoverPrompt(this._asDraft(w), this.claude.options()), { schema: claude.COVER_SCHEMA, timeoutMs: 5 * 60 * 1000 }));
      const total = ans.images.length + ans.pages.length;
      if (!total) throw userError(`O Claude não achou a capa na internet.${ans.summary ? ` ${ans.summary}` : ''}`, 'NOT_FOUND');
      progress(`Baixando ${plural(total, 'capa encontrada', 'capas encontradas')}…`);
      this.covers.open();
      const r = await this.picks.fromUrls(ans, { signal, limit: COVERS_SHOWN });
      if (signal.aborted) { this.picks.drop(r.set); throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); }
      if (!r.items.length) throw userError('O Claude achou endereços de capas, mas nenhum deixou baixar a imagem (alguns sites bloqueiam). Tente de novo ou envie a imagem.', 'NOT_FOUND');
      // As imagens ficam guardadas até a pessoa escolher (ou dispensar)
      this.covers.set(id, r);
      this.covers.save();
      return { ok: true, ...r, summary: ans.summary, pendingIds: this.covers.ids() };
    });
  }

  // ── Revisão do acervo em lotes ───────────────────────────────────────────

  _reviewFile() { return path.join(this.configDir, `revisao-${String(this.store.libraryId).slice(0, 8)}.json`); }

  _lastFile() { return path.join(this.configDir, `revisao-ultima-${String(this.store.libraryId).slice(0, 8)}.json`); }

  _undoFile() { return path.join(this.configDir, `revisao-desfazer-${String(this.store.libraryId).slice(0, 8)}.json`); }

  /** Como estava cada ficha antes do último lote desta biblioteca: { obra: [{ field, now, next, source }] }. */
  _undo() {
    const id = this.store.libraryId || null;
    if (this.undoData === undefined || this.undoFor !== id) {
      this.undoFor = id;
      this.undoData = (id ? readJson(this._undoFile(), {}) : {}) || {};
    }
    return this.undoData;
  }

  _saveLast() {
    try { writeJsonAtomic(this._lastFile(), this.last); writeJsonAtomic(this._undoFile(), this.undoData || {}); } catch (err) { this.log(`revisão: o relatório do lote não pôde ser gravado: ${friendlyError(err)}`); }
  }

  // ── Capas achadas, guardadas até a pessoa decidir ────────────────────────

  /** As capas que esperam a escolha: [{ id, title, set, items }]. ids: só destas obras. */
  pendingCovers(ids = null) { return { ok: true, covers: this.covers.list(Array.isArray(ids) ? ids.map(String) : null) }; }

  /** Exclui uma das imagens guardadas para uma obra (a pessoa viu que não serve). */
  dropCover(id, name) { this.covers.drop(String(id), name); return { ok: true, pendingIds: this.covers.ids() }; }

  /** A escolha foi feita (ou dispensada) para estas obras: as imagens delas saem do disco. */
  coversDone(ids = null) { this.covers.done(Array.isArray(ids) ? ids : null); return { ok: true, pendingIds: this.covers.ids() }; }

  /**
   * Desfaz o que o último lote gravou na ficha de uma obra: cada campo volta ao valor (e à origem)
   * de antes. Um campo que a pessoa mudou depois da pesquisa fica como ela deixou.
   * Devolve { ok, last, back, kept, saved (a obra de volta) }.
   */
  undoReview(id) {
    if (this.job) throw userError('O Claude está pesquisando. Espere terminar ou pare a pesquisa.', 'BUSY');
    const fields = this._undo()[id];
    const item = this._last()?.items.find((it) => it.id === id);
    if (!fields?.length || !item || item.undone) throw userError('Não há o que desfazer nesta ficha.', 'INVALID');
    const w = this.store.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    const { next, back, kept } = undoneWork(w, fields);
    const saved = back.length ? this.store.restoreMeta(id, next) : w;
    item.undone = true;
    delete item.canUndo;
    delete this.undoData[id];
    this._saveLast();
    return { ok: true, last: this.last, back, kept, saved };
  }

  /** Relatório do último lote desta biblioteca. */
  _last() {
    const id = this.store.libraryId || null;
    if (this.last === undefined || this.lastFor !== id) {
      this.lastFor = id;
      const raw = id ? readJson(this._lastFile(), null) : null;
      this.last = raw && Array.isArray(raw.items) ? raw : null;
    }
    return this.last;
  }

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
    return { ok: true, total: all.length, reviewed: all.filter((w) => w.claudeReview).length, batch: this.claude.reviewBatch(), batchMax: review.BATCH_MAX, pending: this._pending(), last: this._last(), pendingIds: this.covers.ids() };
  }

  /** Sem ids: as próximas obras ainda não revisadas. Com ids: exatamente as obras marcadas. */
  async runReview(onlyIds = null) {
    this._assertFree();
    if (!this.store.loaded) throw userError('O acervo ainda não foi aberto.', 'NO_CATALOG');
    this.store.library.assertWritable();
    // Lote guardado por uma versão anterior (quando ainda era preciso conferir): é gravado agora
    const before = this._pending() ? this.applyReview(null, { all: true }).saved : [];
    const all = this.store.works;
    const chosen = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds.map(String)) : null;
    if (chosen && chosen.size > review.BATCH_MAX) throw userError(`Marque até ${review.BATCH_MAX} obras por vez.`, 'INVALID');
    const targets = chosen ? all.filter((w) => chosen.has(w.id)) : review.pickForReview(all, this.claude.reviewBatch());
    if (!targets.length) return { ...this.reviewState(), empty: true, saved: before };
    const ids = new Set(targets.map((w) => w.id));
    const others = all.filter((x) => !ids.has(x.id));
    return this._job({ kind: 'review', title: `Pesquisando ${plural(targets.length, 'obra', 'obras')} do acervo`, count: targets.length }, async (run, { signal, progress }) => {
      let stats = null;
      // Na mesma pesquisa ele procura a capa de cada obra (por isso o tempo limite maior)
      const sug = this._clean(await run(claude.buildPrompt(targets.map((w) => this._asDraft(w)), { ...this._context(others), covers: targets.length === 1 ? COVERS_ASKED_ONE : COVERS_ASKED }),
        { schema: claude.schemaFor({ covers: true }), timeoutMs: Math.round(review.batchTimeout(targets.length) * 1.5), onStats: (s) => { stats = s; } }));
      const items = targets.map((w, i) => {
        const data = sug.works.get(`W${i + 1}`);
        const confidence = data?.confidence || 'baixa';
        return { id: w.id, confidence, note: data ? data.note : 'O Claude não devolveu esta obra.', rows: data ? review.reviewRows(w, wm.canonicalMeta({ ...data }, others), confidence) : [] };
      });
      this.pending = { at: new Date().toISOString(), summary: sug.summary, items };
      this.pendingFor = this.store.libraryId;
      // Tudo o que o Claude achou entra na ficha, sem passar por uma janela de conferência
      const titles = new Map(targets.map((w) => [w.id, displayTitle(w)]));
      const done = this.applyReview(null, { all: true });
      this.last = review.buildReport({ at: new Date().toISOString(), summary: sug.summary, stats, items, titleOf: (id) => titles.get(id) || '', applied: done.applied });
      this.lastFor = this.store.libraryId || null;
      // Para dar para desfazer: como estava cada ficha (targets guarda as obras de antes de gravar)
      this.undoData = {};
      this.undoFor = this.store.libraryId || null;
      for (const [i, item] of items.entries()) {
        const saved = this.store.getWork(item.id);
        const back = saved ? undoFields(targets[i], item.rows, saved) : [];
        if (back.length) { this.undoData[item.id] = back; this.last.items[i].canUndo = true; }
      }
      this._saveLast();
      // As capas que ele achou: baixadas e guardadas, para a pessoa escolher (nada é trocado aqui)
      const got = await keepFoundCovers({ picks: this.picks, pending: this.covers, works: targets, covers: sug.covers, signal, titleOf: displayTitle, say: (message, detail) => progress(detail ? `${message} ${detail}` : message) });
      return { ...done, ...this.reviewState(), last: this.last, saved: [...before, ...done.saved], count: items.length, summary: sug.summary, covers: this.covers.list(got) };
    });
  }

  /**
   * Grava o lote e marca todas as obras dele como revisadas. all: tudo o que o Claude achou
   * (campo editado à mão nunca entra no lote); senão, choices: { [obra]: [campos marcados] }.
   */
  applyReview(choices = {}, { all = false } = {}) {
    const pending = this._pending();
    if (!pending) return { ...this.reviewState(), applied: 0, saved: [] };
    this.store.library.assertWritable();
    let applied = 0;
    const saved = [];
    for (const item of pending.items) {
      if (!this.store.getWork(item.id)) continue; // foi para a lixeira enquanto isso
      const picked = new Set(Array.isArray(choices?.[item.id]) ? choices[item.id] : []);
      const patch = {};
      for (const r of item.rows) if (all || picked.has(r.field)) patch[r.field] = r.next;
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

module.exports = { Research, REVIEW_BATCH };
