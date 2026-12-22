// Peças da pesquisa com o Claude que o leitor, o Admin e o servidor usam do mesmo jeito:
//
//   PendingCovers   as capas que o Claude achou, guardadas por obra até a pessoa decidir
//                   (inclusive depois de fechar e abrir o app);
//   keepFoundCovers baixa as capas achadas numa pesquisa de várias obras e as guarda;
//   undoFields / undoneWork  o que guardar de cada ficha para desfazer, e a ficha de volta.
//
// Quem roda o Claude e grava as fichas é cada app (shelf-research.js no leitor, index.js no
// Admin, research.js no servidor): aqui fica só o que é igual nos três.
'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeJsonAtomic } = require('./store');

const COVERS_ASKED = 4;     // capas pedidas ao Claude por obra, numa pesquisa de várias
const COVERS_ASKED_ONE = 6; // …e quando a pesquisa é de uma obra só
const COVERS_SHOWN = 8;     // no máximo, quantas imagens baixadas a tela mostra por obra
const COVERS_KEEP_MS = 30 * 24 * 60 * 60 * 1000; // por quanto tempo as capas achadas esperam a escolha

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

class PendingCovers {
  /**
   * @param {object} o
   * @param {() => string | null} o.file   onde a lista fica guardada (null: não dá para guardar agora)
   * @param {import('./cover-picks').CoverPicks} o.picks
   * @param {(id: string) => object | null} o.getWork
   * @param {(work: object) => string} o.titleOf
   * @param {() => boolean} [o.ready]      as obras já podem ser consultadas? (senão nada é descartado por "obra sumiu")
   * @param {(file: string) => string} [o.urlOf] endereço que a tela usa para mostrar a imagem (o leitor)
   * @param {boolean} [o.withFile]        devolver também o caminho de cada imagem (o Admin mostra direto do disco)
   */
  constructor(o) {
    this.o = o;
    this.map = new Map(); // obra → { set, at, items }
    this.loaded = undefined;
  }

  /** Lê a lista guardada (uma vez por arquivo): os lotes que ainda existem voltam a valer; o resto da pasta é apagado. */
  _ensure() {
    const file = this.o.file();
    if (this.loaded === file) return;
    this.loaded = file;
    this.map.clear();
    if (!file) return;
    const saved = readJson(file, {}) || {};
    try {
      const alive = new Map(this.o.picks.restore(Object.values(saved)).map((r) => [r.set, r.items]));
      for (const [id, p] of Object.entries(saved)) if (alive.has(p?.set)) this.map.set(id, { set: p.set, at: p.at, items: alive.get(p.set) });
    } catch { /* sem as capas de antes: a pesquisa seguinte acha de novo */ }
  }

  /**
   * Abre a lista guardada. Chame ANTES de baixar capas novas: abrir depois apagaria da pasta o
   * lote que acabou de chegar (ele ainda não está na lista).
   */
  open() { this._ensure(); return this; }

  save() {
    const file = this.o.file();
    if (!file) return;
    const out = {};
    for (const [id, p] of this.map) out[id] = { set: p.set, at: p.at, items: p.items.map(({ name, width, height, label, source }) => ({ name, width, height, label, source })) };
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); writeJsonAtomic(file, out); } catch { /* na pior das hipóteses, as capas não voltam depois de reabrir */ }
  }

  /** Guarda as capas achadas para uma obra, no lugar das que esperavam antes. r: { set, items } de CoverPicks. */
  set(workId, r) {
    this._ensure();
    const old = this.map.get(workId);
    if (old && old.set !== r.set) this.o.picks.drop(old.set);
    this.map.set(workId, { set: r.set, at: Date.now(), items: r.items });
  }

  /** As obras que têm capa esperando a escolha. */
  ids() { this._ensure(); return [...this.map.keys()]; }

  /**
   * As capas que esperam a escolha: [{ id, title, set, items: [{ name, width, height, label, source, url? }] }].
   * ids: só destas obras. O que não existe mais (obra removida, imagens apagadas) sai da lista.
   */
  list(ids = null) {
    this._ensure();
    const { picks } = this.o;
    const ready = this.o.ready ? this.o.ready() : true;
    let changed = false;
    const out = [];
    for (const [id, p] of [...this.map]) {
      const w = ready ? this.o.getWork(id) : null;
      const items = p.items.filter((it) => picks.file(p.set, it.name));
      if ((ready && !w) || !items.length) { picks.drop(p.set); this.map.delete(id); changed = true; continue; }
      if (!w || (ids && !ids.includes(id))) continue;
      out.push({
        id, title: this.o.titleOf(w), set: p.set,
        items: items.map(({ name, width, height, label, source }) => ({ name, width, height, label, source, ...(this.o.urlOf ? { url: this.o.urlOf(picks.file(p.set, name)) } : {}), ...(this.o.withFile ? { file: picks.file(p.set, name) } : {}) })),
      });
    }
    if (changed) this.save();
    return out;
  }

  /** Exclui uma das imagens guardadas para uma obra (a pessoa viu que não serve). */
  drop(workId, name) {
    this._ensure();
    const p = this.map.get(workId);
    if (!p) return;
    const left = this.o.picks.remove(p.set, String(name));
    if (left.length) p.items = p.items.filter((it) => it.name !== String(name)); else this.map.delete(workId);
    this.save();
  }

  /** A escolha foi feita (ou dispensada) para estas obras: as imagens delas saem do disco. Sem ids: todas. */
  done(ids = null) {
    this._ensure();
    for (const id of Array.isArray(ids) ? ids.map(String) : [...this.map.keys()]) {
      const p = this.map.get(id);
      if (!p) continue;
      this.o.picks.drop(p.set);
      this.map.delete(id);
    }
    this.save();
  }
}

/**
 * Baixa as capas que o Claude achou numa pesquisa de várias obras, uma obra por vez, e as guarda
 * até a pessoa escolher. Devolve os ids das obras em que alguma imagem serviu. Se a pessoa
 * mandar parar, fica com o que já tinha baixado.
 *   works: as obras pesquisadas, na ordem do pedido (W1, W2…); covers: Map(ref → { images, pages })
 *   say(mensagem, detalhe): o aviso na tela de espera
 */
async function keepFoundCovers({ picks, pending, works, covers, signal, say = () => {}, titleOf }) {
  pending.open();
  const wanted = works.map((w, i) => ({ w, found: covers.get(`W${i + 1}`) })).filter((x) => x.found);
  const got = [];
  for (let i = 0; i < wanted.length && !signal?.aborted; i++) {
    const { w, found } = wanted[i];
    say(wanted.length === 1 ? 'Baixando as capas que o Claude achou…' : `Baixando as capas que o Claude achou (${i + 1} de ${wanted.length})…`, titleOf(w));
    try {
      const r = await picks.fromUrls(found, { signal, limit: COVERS_SHOWN });
      if (signal?.aborted) { picks.drop(r.set); break; }
      if (r.items.length) { pending.set(w.id, r); got.push(w.id); }
    } catch { /* sem capas para esta obra: os dados dela já foram gravados */ }
  }
  pending.save();
  return got;
}

/**
 * O que guardar de uma ficha para dar para desfazer a pesquisa: de cada campo que mudou, o valor
 * de antes, o que ficou gravado de verdade (já arrumado) e de onde vinha o dado.
 *   before: a obra antes de gravar; rows: [{ field, now }] (review.reviewRows); saved: a obra gravada
 */
function undoFields(before, rows, saved) {
  return rows.map((r) => ({ field: r.field, now: r.now ?? null, next: saved[r.field] ?? null, source: before.sources?.[r.field] ?? null })).filter((r) => !same(r.now, r.next));
}

/**
 * A ficha com os campos de volta ao que eram antes da pesquisa. Um campo que a pessoa mudou
 * depois da pesquisa fica como ela deixou.
 * Devolve { next (a obra inteira), back (campos que voltaram), kept (campos mantidos), cleared (campos que estavam vazios) }.
 */
function undoneWork(w, fields) {
  const next = { ...w, sources: { ...w.sources } };
  const back = [];
  const kept = [];
  const cleared = [];
  for (const f of fields) {
    if (!same(w[f.field], f.next)) { kept.push(f.field); continue; }
    if (f.now == null) { delete next[f.field]; cleared.push(f.field); } else next[f.field] = f.now;
    if (f.source) next.sources[f.field] = f.source; else delete next.sources[f.field];
    back.push(f.field);
  }
  return { next, back, kept, cleared };
}

module.exports = { PendingCovers, keepFoundCovers, undoFields, undoneWork, COVERS_ASKED, COVERS_ASKED_ONE, COVERS_SHOWN, COVERS_KEEP_MS };
