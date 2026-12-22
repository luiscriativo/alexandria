// Pesquisa dos dados das obras da estante pessoal com o Claude Code (só no leitor de desktop).
//
// É o mesmo trabalho que o Admin faz no acervo, com as mesmas peças (claude.js e review.js):
//   uma obra    → o Claude pesquisa e a pessoa escolhe, campo a campo, o que aproveitar;
//   em lotes    → o Claude pesquisa as próximas N obras ainda não revisadas (as com menos dados
//                 primeiro) e grava o que achou; o que foi editado à mão nunca é trocado.
// Na mesma pesquisa o Claude procura a capa de cada obra (e dá para pedir só a capa de uma obra).
// As imagens que ele acha são baixadas para uma pasta do app e ficam guardadas, por obra, até a
// pessoa decidir: a capa só muda se ela quiser, e fechar a tela não joga fora o que foi achado.
// O que a pesquisa gravou numa ficha pode ser desfeito (o valor de antes fica guardado).
// Só os nomes dos arquivos e os dados já conhecidos vão para o Claude; nenhum arquivo sai do
// computador. O modelo e o tamanho do lote são escolhidos na própria tela.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const claude = require('./claude');
const review = require('./review');
const wm = require('./work-meta');
const { readJson, writeJsonAtomic } = require('./store');
const { displayTitle, categories, tagsOf, publishers, seriesList } = require('./catalog-view');
const { userError } = require('./errors');
const { plural } = require('./format');

const { MODELS } = claude;
const COVERS_ASKED = 4;     // capas pedidas ao Claude por obra, numa pesquisa de várias
const COVERS_ASKED_ONE = 6; // …e quando a pesquisa é de uma obra só
const COVERS_SHOWN = 8;     // no máximo, quantas imagens baixadas a tela mostra por obra

class ShelfResearch extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./shelf').Shelf} o.shelf
   * @param {string} o.dir                         pasta de trabalho (perfil do app)
   * @param {() => { model: string, batch: number, path: string }} o.getSettings
   * @param {() => object[]} [o.otherWorks]        obras do acervo (para usar as mesmas grafias de série, editora…)
   * @param {import('./cover-picks').CoverPicks} [o.picks]  onde ficam as capas achadas (sem ele, o Claude não procura capas)
   * @param {(file: string) => string} [o.fileUrl] endereço que a tela usa para mostrar uma imagem baixada
   */
  constructor(o) {
    super();
    this.o = o;
    this.shelf = o.shelf;
    this.dir = o.dir;
    this.lastFile = path.join(o.dir, 'pesquisa-ultima.json');
    this.last = readJson(this.lastFile, null);
    // Como estava cada ficha antes da última pesquisa, para dar para desfazer: { obra: [{ field, now, next, source }] }
    this.undoFile = path.join(o.dir, 'pesquisa-desfazer.json');
    this.undoData = readJson(this.undoFile, {}) || {};
    // As capas achadas que ainda esperam a escolha: { obra: { set, at, items } }
    this.pendingFile = path.join(o.dir, 'capas-pendentes.json');
    this.pending = new Map();
    this._restorePending();
    this.ac = null;
  }

  // ── Capas achadas, guardadas até a pessoa decidir ────────────────────────

  /** Ao abrir o app: as capas que esperavam a escolha voltam a valer; o resto da pasta é apagado. */
  _restorePending() {
    if (!this.o.picks) return;
    const saved = readJson(this.pendingFile, {}) || {};
    try {
      const alive = new Map(this.o.picks.restore(Object.values(saved)).map((r) => [r.set, r.items]));
      for (const [id, p] of Object.entries(saved)) if (alive.has(p?.set)) this.pending.set(id, { set: p.set, at: p.at, items: alive.get(p.set) });
    } catch { /* sem as capas de antes: a pesquisa seguinte acha de novo */ }
  }

  _savePending() {
    const out = {};
    for (const [id, p] of this.pending) out[id] = { set: p.set, at: p.at, items: p.items.map(({ name, width, height, label, source }) => ({ name, width, height, label, source })) };
    try { fs.mkdirSync(this.dir, { recursive: true }); writeJsonAtomic(this.pendingFile, out); } catch { /* na pior das hipóteses, as capas não voltam depois de reabrir */ }
  }

  /** Guarda as capas achadas para uma obra, no lugar das que esperavam antes. */
  _setPending(workId, r) {
    const old = this.pending.get(workId);
    if (old && old.set !== r.set) this.o.picks.drop(old.set);
    this.pending.set(workId, { set: r.set, at: Date.now(), items: r.items });
  }

  /**
   * As capas que esperam a escolha: [{ id, title, items: [{ name, url, width, height, label, source }] }].
   * ids: só destas obras. O que não existe mais (obra removida, imagens apagadas) sai da lista.
   */
  pendingCovers(ids = null) {
    const picks = this.o.picks;
    if (!picks || !this.o.fileUrl) return [];
    let changed = false;
    const out = [];
    for (const [id, p] of [...this.pending]) {
      const w = this.shelf.status === 'ready' ? this.shelf.getWork(id) : null;
      const items = p.items.filter((it) => picks.file(p.set, it.name));
      if ((this.shelf.status === 'ready' && !w) || !items.length) { picks.drop(p.set); this.pending.delete(id); changed = true; continue; }
      if (!w || (ids && !ids.includes(id))) continue;
      out.push({ id, title: displayTitle(w), items: items.map(({ name, file, width, height, label, source }) => ({ name, url: this.o.fileUrl(file), width, height, label, source })) });
    }
    if (changed) this._savePending();
    return out;
  }

  /** Exclui uma das imagens guardadas para uma obra (a pessoa viu que não serve). Devolve as que ficaram. */
  dropCover(workId, name) {
    const p = this.pending.get(workId);
    if (p) {
      const left = this.o.picks.remove(p.set, String(name));
      if (left.length) p.items = p.items.filter((it) => it.name !== String(name)); else this.pending.delete(workId);
      this._savePending();
    }
    return { ok: true, covers: this.pendingCovers([workId]), pendingIds: [...this.pending.keys()] };
  }

  /**
   * A escolha foi feita (ou dispensada) para estas obras: as imagens delas saem do disco.
   * Sem ids: todas as que esperavam.
   */
  coversDone(ids = null) {
    const list = Array.isArray(ids) ? ids.map(String) : [...this.pending.keys()];
    for (const id of list) {
      const p = this.pending.get(id);
      if (!p) continue;
      this.o.picks?.drop(p.set);
      this.pending.delete(id);
    }
    this._savePending();
    return { ok: true, pendingIds: [...this.pending.keys()] };
  }

  exe() { return claude.findClaude(this.o.getSettings().path || ''); }

  /** O Claude Code está instalado? { path, version } (nulos se não estiver). */
  find() {
    const exe = this.exe();
    return { ok: true, path: exe || null, version: exe ? claude.claudeVersion(exe) : null };
  }

  state() {
    const works = this.shelf.works();
    const s = this.o.getSettings();
    return { ok: true, total: works.length, reviewed: works.filter((w) => w.claudeReview).length, batch: s.batch, batchMax: review.BATCH_MAX, model: s.model || '', models: MODELS, last: this.last, busy: !!this.ac, pendingIds: [...this.pending.keys()] };
  }

  stop() { this.ac?.abort(); return { ok: true }; }

  _draft(w) { return { name: w.sourceName || `${displayTitle(w)}.${w.format}`, format: w.format, pages: w.pages, meta: w }; }

  /** As grafias que já existem (na estante e no acervo), para o Claude não criar variações. */
  _known(except = []) {
    const skip = new Set(except.map((w) => w.id));
    const all = [...this.shelf.works(), ...(this.o.otherWorks?.() || [])].filter((w) => !skip.has(w.id));
    return { all, context: { categories: categories(all).map((x) => x.name), tags: tagsOf(all).map((x) => x.name), publishers: publishers(all).map((x) => x.name), series: seriesList(all).map((x) => x.name), descriptionMax: 600 } };
  }

  /**
   * Uma conversa com o Claude, com a tela de espera aberta do começo ao fim.
   * after(resposta, { stats, signal, say }): o que fazer com a resposta ainda com a espera aberta
   * (say(mensagem, detalhe) troca o aviso; signal avisa se a pessoa mandou parar).
   */
  async _ask(message, { prompt, schema, timeoutMs }, after) {
    if (this.ac) throw userError('O Claude já está pesquisando. Espere terminar ou pare a pesquisa.', 'BUSY');
    if (this.shelf.status !== 'ready') throw userError('A sua estante ainda não está aberta.', 'SHELF_NOT_READY');
    const exe = this.exe();
    const ac = new AbortController();
    this.ac = ac;
    let stats = null;
    const tell = (detail = '', counts = null) => this.emit('busy', { message, detail: [counts && (counts.searches || counts.fetches) ? `${plural(counts.searches, 'busca', 'buscas')}, ${plural(counts.fetches, 'página lida', 'páginas lidas')}` : '', detail].filter(Boolean).join(' · ') });
    tell('Começando…');
    try {
      const data = await claude.runClaude({
        exe, prompt, schema, model: this.o.getSettings().model || '',
        workDir: path.join(this.dir, 'claude'), signal: ac.signal, timeoutMs, onProgress: (text, counts) => tell(text, counts), onStats: (st) => { stats = st; },
      });
      return await after(data, { stats, signal: ac.signal, say: (m, detail = '') => this.emit('busy', { message: m, detail }) });
    } finally {
      this.ac = null;
      this.emit('busy', null);
    }
  }

  /**
   * Roda o Claude para estas obras. covers: quantas capas pedir por obra (0 = não pedir).
   * after(resultado, { signal, say }): o que fazer com a resposta ainda com a tela de espera aberta.
   */
  async _run(works, message, { timeoutMs, covers = 0, after = null } = {}) {
    const { all, context } = this._known(works);
    return this._ask(message, { prompt: claude.buildPrompt(works.map((w) => this._draft(w)), { ...context, covers }), schema: claude.schemaFor({ covers: covers > 0 }), timeoutMs }, async (data, { stats, signal, say }) => {
      const result = { answer: claude.cleanSuggestion(data, { descriptionMax: 600 }), stats, all };
      return after ? after(result, { signal, say }) : result;
    });
  }

  /**
   * Baixa as capas que o Claude achou, uma obra por vez, e as guarda até a pessoa escolher.
   * Devolve [{ id, title, items: [{ name, url, width, height, label, source }] }] só das obras
   * em que alguma imagem serviu. Se a pessoa mandar parar, devolve o que já tinha baixado.
   */
  async _fetchCovers(works, answer, { signal, say }) {
    const picks = this.o.picks;
    const wanted = works.map((w, i) => ({ w, found: answer.covers.get(`W${i + 1}`) })).filter((x) => x.found);
    const got = [];
    for (let i = 0; i < wanted.length && !signal.aborted; i++) {
      const { w, found } = wanted[i];
      say(wanted.length === 1 ? 'Baixando as capas que o Claude achou…' : `Baixando as capas que o Claude achou (${i + 1} de ${wanted.length})…`, displayTitle(w));
      try {
        const r = await picks.fromUrls(found, { signal, limit: COVERS_SHOWN });
        if (signal.aborted) { picks.drop(r.set); break; }
        if (r.items.length) { this._setPending(w.id, r); got.push(w.id); }
      } catch { /* sem capas para esta obra: os dados dela já foram gravados */ }
    }
    this._savePending();
    return this.pendingCovers(got);
  }

  /**
   * Só a capa de uma obra: o Claude procura na internet, as imagens que abrirem ficam guardadas
   * e a tela mostra para escolher. Nada muda na obra aqui. Devolve { ok, covers, summary }.
   */
  async findCover(workId) {
    const picks = this.o.picks;
    if (!picks || !this.o.fileUrl) throw userError('Neste aparelho não dá para procurar capas com o Claude.', 'UNSUPPORTED');
    const w = this.shelf.getWork(workId);
    if (!w) throw userError('Esta obra não está mais na sua estante.', 'NOT_FOUND');
    return this._ask(`Procurando a capa de "${displayTitle(w)}" com o Claude…`, { prompt: claude.buildCoverPrompt(this._draft(w)), schema: claude.COVER_SCHEMA, timeoutMs: 5 * 60 * 1000 }, async (data, { signal, say }) => {
      const ans = claude.cleanCoverAnswer(data);
      if (!(ans.images.length + ans.pages.length)) throw userError(`O Claude não achou a capa na internet.${ans.summary ? ` ${ans.summary}` : ''}`, 'NOT_FOUND');
      say('Baixando as capas que o Claude achou…', displayTitle(w));
      const r = await picks.fromUrls(ans, { signal, limit: COVERS_SHOWN });
      if (signal.aborted) { picks.drop(r.set); throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); }
      if (!r.items.length) throw userError('O Claude achou endereços de capas, mas nenhum deixou baixar a imagem (alguns sites bloqueiam). Tente de novo ou envie uma imagem do computador.', 'NOT_FOUND');
      this._setPending(w.id, r);
      this._savePending();
      return { ok: true, covers: this.pendingCovers([w.id]), summary: ans.summary || '', pendingIds: [...this.pending.keys()] };
    });
  }

  /** Uma obra: devolve o que o Claude achou, para a pessoa escolher campo a campo. */
  async suggest(workId) {
    const w = this.shelf.getWork(workId);
    if (!w) throw userError('Esta obra não está mais na sua estante.', 'NOT_FOUND');
    const { answer, all } = await this._run([w], `Pesquisando "${displayTitle(w)}" com o Claude…`);
    const data = answer.works.get('W1');
    if (!data) throw userError('O Claude não devolveu dados para esta obra. Tente de novo.', 'NOT_FOUND');
    const confidence = data.confidence || 'baixa';
    const rows = review.reviewRows(w, wm.canonicalMeta({ ...data }, all), confidence);
    return { ok: true, rows, confidence, note: data.note || '', summary: answer.summary || '' };
  }

  /**
   * Pesquisa várias obras de uma vez, grava o que achou e guarda o relatório.
   * Sem ids: as próximas ainda não revisadas (quantas a pessoa definiu por vez, as com menos
   * dados primeiro). Com ids: exatamente as obras escolhidas (mesmo as já revisadas).
   * Devolve também `covers`: as capas achadas, por obra, para a pessoa escolher (nada é trocado aqui).
   */
  async run({ ids = null } = {}) {
    let works;
    if (Array.isArray(ids) && ids.length) {
      if (ids.length > review.BATCH_MAX) throw userError(`Escolha até ${review.BATCH_MAX} obras por vez.`, 'INVALID');
      works = [...new Set(ids.map(String))].map((id) => this.shelf.getWork(id)).filter(Boolean);
    } else {
      works = review.pickForReview(this.shelf.works(), review.cleanBatch(this.o.getSettings().batch));
    }
    if (!works.length) return { ...this.state(), empty: true };
    const withCovers = !!(this.o.picks && this.o.fileUrl);
    const message = `Pesquisando ${works.length === 1 ? '1 obra' : `${works.length} obras`} com o Claude…`;
    return this._run(works, message, {
      // Procurar as capas junto leva mais tempo: metade a mais do limite
      timeoutMs: Math.round(review.batchTimeout(works.length) * (withCovers ? 1.5 : 1)),
      covers: withCovers ? (works.length === 1 ? COVERS_ASKED_ONE : COVERS_ASKED) : 0,
      after: async (result, busy) => {
        const saved = this._save(works, result);
        const covers = withCovers ? await this._fetchCovers(works, result.answer, busy) : [];
        return { ...saved, busy: false, covers, pendingIds: [...this.pending.keys()] };
      },
    });
  }

  /** Grava o que o Claude achou em cada ficha e guarda o relatório. */
  _save(works, { answer, stats, all }) {
    const at = new Date().toISOString();
    const items = [];
    const undo = {};
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    let applied = 0;
    works.forEach((w, i) => {
      const data = answer.works.get(`W${i + 1}`);
      const confidence = data?.confidence || 'baixa';
      const rows = data ? review.reviewRows(w, wm.canonicalMeta({ ...data }, all), confidence) : [];
      const patch = Object.fromEntries(rows.map((r) => [r.field, r.next]));
      try {
        // Mesmo sem nada para mudar, a obra fica marcada como revisada (não entra no próximo lote)
        const saved = this.shelf.store.updateWork(w.id, { ...wm.cleanMeta(patch, all), claudeReview: { at, confidence } }, { source: 'claude' });
        if (rows.length) applied++;
        // Para desfazer: o valor de antes e o que ficou gravado de verdade (já arrumado), campo a campo
        const back = rows.map((r) => ({ field: r.field, now: r.now ?? null, next: saved[r.field] ?? null, source: w.sources?.[r.field] ?? null })).filter((r) => !same(r.now, r.next));
        if (back.length) undo[w.id] = back;
        items.push({ id: w.id, confidence, note: data?.note || '', rows });
      } catch (err) {
        items.push({ id: w.id, confidence, note: `Não foi possível gravar: ${err.message}`, rows: [] });
      }
    });
    this.shelf._changed(0);
    this.last = review.buildReport({ at, summary: answer.summary || '', stats, items, titleOf: (id) => { const w = this.shelf.getWork(id); return w ? displayTitle(w) : 'Obra'; }, applied });
    for (const it of this.last.items) if (undo[it.id]) it.canUndo = true;
    this.undoData = undo;
    this._saveLast();
    return { ...this.state(), applied, count: works.length, summary: answer.summary || '' };
  }

  _saveLast() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeJsonAtomic(this.lastFile, this.last);
      writeJsonAtomic(this.undoFile, this.undoData);
    } catch { /* o relatório é só para consulta */ }
  }

  /**
   * Desfaz o que a última pesquisa gravou na ficha de uma obra: cada campo volta ao valor (e à
   * origem) de antes. Um campo que a pessoa mudou depois da pesquisa fica como ela deixou.
   * Devolve { ok, last, back (campos que voltaram), kept (campos mantidos) }.
   */
  undo(workId) {
    if (this.ac) throw userError('O Claude está pesquisando. Espere terminar ou pare a pesquisa.', 'BUSY');
    if (this.shelf.status !== 'ready') throw userError('A sua estante ainda não está aberta.', 'SHELF_NOT_READY');
    const fields = this.undoData?.[workId];
    const item = this.last?.items.find((it) => it.id === workId);
    if (!fields?.length || !item || item.undone) throw userError('Não há o que desfazer nesta ficha.', 'INVALID');
    const w = this.shelf.getWork(workId);
    if (!w) throw userError('Esta obra não está mais na sua estante.', 'NOT_FOUND');
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const next = { ...w, sources: { ...w.sources } };
    const back = [];
    const kept = [];
    for (const f of fields) {
      if (!same(w[f.field], f.next)) { kept.push(f.field); continue; }
      if (f.now == null) delete next[f.field]; else next[f.field] = f.now;
      if (f.source) next.sources[f.field] = f.source; else delete next.sources[f.field];
      back.push(f.field);
    }
    if (back.length) {
      // saveWork junta com o que está gravado: campo que estava vazio precisa sair de lá também
      this.shelf.store.mutate((cat) => {
        const i = cat.works.findIndex((x) => x.id === workId);
        if (i >= 0) for (const f of fields) if (back.includes(f.field) && f.now == null) delete cat.works[i][f.field];
      });
      this.shelf.store.saveWork(next);
    }
    item.undone = true;
    delete item.canUndo;
    delete this.undoData[workId];
    this._saveLast();
    this.shelf._changed(0);
    return { ok: true, last: this.last, back, kept };
  }

  handlers() {
    return {
      'shelf:claude:find': () => this.find(),
      'shelf:claude:state': () => this.state(),
      'shelf:claude:suggest': (workId) => this.suggest(String(workId)),
      'shelf:claude:run': (opts) => this.run({ ids: opts?.ids }),
      'shelf:claude:stop': () => this.stop(),
      'shelf:claude:undo': (workId) => this.undo(String(workId)),
      'shelf:claude:findCover': (workId) => this.findCover(String(workId)),
      'shelf:claude:covers': (ids) => ({ ok: true, covers: this.pendingCovers(Array.isArray(ids) ? ids.map(String) : null) }),
      'shelf:claude:coverDrop': (workId, name) => this.dropCover(String(workId), name),
      'shelf:claude:coversDone': (ids) => this.coversDone(Array.isArray(ids) ? ids : null),
    };
  }
}

module.exports = { ShelfResearch, MODELS };
