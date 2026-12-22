// Pesquisa dos dados das obras da estante pessoal com o Claude Code (só no leitor de desktop).
//
// É o mesmo trabalho que o Admin faz no acervo, com as mesmas peças (claude.js e review.js):
//   uma obra    → o Claude pesquisa e a pessoa escolhe, campo a campo, o que aproveitar;
//   em lotes    → o Claude pesquisa as próximas N obras ainda não revisadas (as com menos dados
//                 primeiro) e grava o que achou; o que foi editado à mão nunca é trocado.
// Na mesma pesquisa o Claude procura a capa de cada obra. As imagens que ele acha são baixadas
// para uma pasta temporária e a tela mostra para a pessoa escolher: a capa só muda se ela quiser.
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
    this.ac = null;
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
    return { ok: true, total: works.length, reviewed: works.filter((w) => w.claudeReview).length, batch: s.batch, batchMax: review.BATCH_MAX, model: s.model || '', models: MODELS, last: this.last, busy: !!this.ac };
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
   * Roda o Claude para estas obras. covers: quantas capas pedir por obra (0 = não pedir).
   * after(resultado, { signal, say }): o que fazer com a resposta ainda com a tela de espera
   * aberta (say(mensagem, detalhe) troca o aviso; signal avisa se a pessoa mandou parar).
   */
  async _run(works, message, { timeoutMs, covers = 0, after = null } = {}) {
    if (this.ac) throw userError('O Claude já está pesquisando. Espere terminar ou pare a pesquisa.', 'BUSY');
    if (this.shelf.status !== 'ready') throw userError('A sua estante ainda não está aberta.', 'SHELF_NOT_READY');
    const exe = this.exe();
    const ac = new AbortController();
    this.ac = ac;
    let stats = null;
    const { all, context } = this._known(works);
    const tell = (detail = '', counts = null) => this.emit('busy', { message, detail: [counts && (counts.searches || counts.fetches) ? `${plural(counts.searches, 'busca', 'buscas')}, ${plural(counts.fetches, 'página lida', 'páginas lidas')}` : '', detail].filter(Boolean).join(' · ') });
    tell('Começando…');
    try {
      const data = await claude.runClaude({
        exe, prompt: claude.buildPrompt(works.map((w) => this._draft(w)), { ...context, covers }), schema: claude.schemaFor({ covers: covers > 0 }), model: this.o.getSettings().model || '',
        workDir: path.join(this.dir, 'claude'), signal: ac.signal, timeoutMs, onProgress: (text, counts) => tell(text, counts), onStats: (s) => { stats = s; },
      });
      const result = { answer: claude.cleanSuggestion(data, { descriptionMax: 600 }), stats, all };
      return after ? await after(result, { signal: ac.signal, say: (m, detail = '') => this.emit('busy', { message: m, detail }) }) : result;
    } finally {
      this.ac = null;
      this.emit('busy', null);
    }
  }

  /**
   * Baixa as capas que o Claude achou, uma obra por vez, para a pasta temporária. Devolve
   * [{ id, title, set, items: [{ name, url, width, height, label, source }] }] só das obras em
   * que alguma imagem serviu. Se a pessoa mandar parar, devolve o que já tinha baixado.
   */
  async _fetchCovers(works, answer, { signal, say }) {
    const picks = this.o.picks;
    const wanted = works.map((w, i) => ({ w, found: answer.covers.get(`W${i + 1}`) })).filter((x) => x.found);
    const out = [];
    for (let i = 0; i < wanted.length && !signal.aborted; i++) {
      const { w, found } = wanted[i];
      say(wanted.length === 1 ? 'Baixando as capas que o Claude achou…' : `Baixando as capas que o Claude achou (${i + 1} de ${wanted.length})…`, displayTitle(w));
      try {
        const r = await picks.fromUrls(found, { signal, limit: COVERS_SHOWN });
        if (signal.aborted) { picks.drop(r.set); break; }
        if (r.items.length) out.push({ id: w.id, title: displayTitle(w), set: r.set, items: r.items.map(({ name, file, width, height, label, source }) => ({ name, url: this.o.fileUrl(file), width, height, label, source })) });
      } catch { /* sem capas para esta obra: os dados dela já foram gravados */ }
    }
    return out;
  }

  /** As capas mostradas já foram escolhidas (ou dispensadas): a pasta temporária é esvaziada. */
  coversDone() { this.o.picks?.clear(); return { ok: true }; }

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
    this.o.picks?.clear(); // capas de uma pesquisa anterior que ninguém escolheu
    const message = `Pesquisando ${works.length === 1 ? '1 obra' : `${works.length} obras`} com o Claude…`;
    return this._run(works, message, {
      // Procurar as capas junto leva mais tempo: metade a mais do limite
      timeoutMs: Math.round(review.batchTimeout(works.length) * (withCovers ? 1.5 : 1)),
      covers: withCovers ? (works.length === 1 ? COVERS_ASKED_ONE : COVERS_ASKED) : 0,
      after: async (result, busy) => {
        const saved = this._save(works, result);
        const covers = withCovers ? await this._fetchCovers(works, result.answer, busy) : [];
        return { ...saved, busy: false, covers };
      },
    });
  }

  /** Grava o que o Claude achou em cada ficha e guarda o relatório. */
  _save(works, { answer, stats, all }) {
    const at = new Date().toISOString();
    const items = [];
    let applied = 0;
    works.forEach((w, i) => {
      const data = answer.works.get(`W${i + 1}`);
      const confidence = data?.confidence || 'baixa';
      const rows = data ? review.reviewRows(w, wm.canonicalMeta({ ...data }, all), confidence) : [];
      const patch = Object.fromEntries(rows.map((r) => [r.field, r.next]));
      try {
        // Mesmo sem nada para mudar, a obra fica marcada como revisada (não entra no próximo lote)
        this.shelf.store.updateWork(w.id, { ...wm.cleanMeta(patch, all), claudeReview: { at, confidence } }, { source: 'claude' });
        if (rows.length) applied++;
        items.push({ id: w.id, confidence, note: data?.note || '', rows });
      } catch (err) {
        items.push({ id: w.id, confidence, note: `Não foi possível gravar: ${err.message}`, rows: [] });
      }
    });
    this.shelf._changed(0);
    this.last = review.buildReport({ at, summary: answer.summary || '', stats, items, titleOf: (id) => { const w = this.shelf.getWork(id); return w ? displayTitle(w) : 'Obra'; }, applied });
    try { fs.mkdirSync(this.dir, { recursive: true }); writeJsonAtomic(this.lastFile, this.last); } catch { /* o relatório é só para consulta */ }
    return { ...this.state(), applied, count: works.length, summary: answer.summary || '' };
  }

  handlers() {
    return {
      'shelf:claude:find': () => this.find(),
      'shelf:claude:state': () => this.state(),
      'shelf:claude:suggest': (workId) => this.suggest(String(workId)),
      'shelf:claude:run': (opts) => this.run({ ids: opts?.ids }),
      'shelf:claude:stop': () => this.stop(),
      'shelf:claude:coversDone': () => this.coversDone(),
    };
  }
}

module.exports = { ShelfResearch, MODELS };
