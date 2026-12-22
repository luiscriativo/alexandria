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

const { PendingCovers, keepFoundCovers, undoFields, undoneWork, COVERS_ASKED, COVERS_ASKED_ONE, COVERS_SHOWN } = require('./research-kit');

const { MODELS } = claude;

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
    // As capas achadas que ainda esperam a escolha, por obra (research-kit.js)
    this.pending = o.picks ? new PendingCovers({
      file: () => path.join(o.dir, 'capas-pendentes.json'), picks: o.picks, urlOf: o.fileUrl || null,
      getWork: (id) => this.shelf.getWork(id), titleOf: displayTitle, ready: () => this.shelf.status === 'ready',
    }).open() : null;
    this.ac = null;
  }

  // ── Capas achadas, guardadas até a pessoa decidir ────────────────────────

  _pendingIds() { return this.pending ? this.pending.ids() : []; }

  /**
   * As capas que esperam a escolha: [{ id, title, set, items: [{ name, url, width, height, label, source }] }].
   * ids: só destas obras.
   */
  pendingCovers(ids = null) { return this.pending && this.o.fileUrl ? this.pending.list(ids) : []; }

  /** Exclui uma das imagens guardadas para uma obra (a pessoa viu que não serve). Devolve as que ficaram. */
  dropCover(workId, name) {
    this.pending?.drop(workId, name);
    return { ok: true, covers: this.pendingCovers([workId]), pendingIds: this._pendingIds() };
  }

  /**
   * A escolha foi feita (ou dispensada) para estas obras: as imagens delas saem do disco.
   * Sem ids: todas as que esperavam.
   */
  coversDone(ids = null) {
    this.pending?.done(ids);
    return { ok: true, pendingIds: this._pendingIds() };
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
    return { ok: true, total: works.length, reviewed: works.filter((w) => w.claudeReview).length, batch: s.batch, batchMax: review.BATCH_MAX, model: s.model || '', models: MODELS, last: this.last, busy: !!this.ac, pendingIds: this._pendingIds() };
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

  /** Baixa as capas que o Claude achou e as guarda até a pessoa escolher. Devolve as das obras em que alguma serviu. */
  async _fetchCovers(works, answer, { signal, say }) {
    const got = await keepFoundCovers({ picks: this.o.picks, pending: this.pending, works, covers: answer.covers, signal, say, titleOf: displayTitle });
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
      this.pending.open();
      const r = await picks.fromUrls(ans, { signal, limit: COVERS_SHOWN });
      if (signal.aborted) { picks.drop(r.set); throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); }
      if (!r.items.length) throw userError('O Claude achou endereços de capas, mas nenhum deixou baixar a imagem (alguns sites bloqueiam). Tente de novo ou envie uma imagem do computador.', 'NOT_FOUND');
      this.pending.set(w.id, r);
      this.pending.save();
      return { ok: true, covers: this.pendingCovers([w.id]), summary: ans.summary || '', pendingIds: this._pendingIds() };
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
        return { ...saved, busy: false, covers, pendingIds: this._pendingIds() };
      },
    });
  }

  /** Grava o que o Claude achou em cada ficha e guarda o relatório. */
  _save(works, { answer, stats, all }) {
    const at = new Date().toISOString();
    const items = [];
    const undo = {};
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
        const back = undoFields(w, rows, saved); // para dar para desfazer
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
    const { next, back, kept, cleared } = undoneWork(w, fields);
    if (back.length) {
      // saveWork junta com o que está gravado: campo que estava vazio precisa sair de lá também
      if (cleared.length) this.shelf.store.mutate((cat) => { const x = cat.works.find((y) => y.id === workId); if (x) for (const k of cleared) delete x[k]; });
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
