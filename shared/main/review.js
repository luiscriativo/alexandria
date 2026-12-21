// Revisão do acervo em lotes com o Claude: qual obra vai no próximo lote e, da resposta, o que
// mostrar para você decidir (antes × depois de cada campo).
//
// Só dados → dados (fácil de testar); quem roda o Claude e grava é o index.js.
'use strict';

/** Campos que o Claude pode sugerir, na ordem em que aparecem na tela. */
const REVIEW_FIELDS = ['kind', 'title', 'originalTitle', 'series', 'number', 'volume', 'authors', 'artists', 'translators', 'publisher', 'year', 'month', 'language', 'isbn', 'category', 'tags', 'description', 'rtl', 'links'];

const isEmpty = (v) => v == null || v === '' || v === false || (Array.isArray(v) && !v.length);
const show = (v) => (Array.isArray(v) ? v.join(', ') : v == null || v === false ? '' : String(v));

/** Quanto falta numa obra: campos importantes vazios e dados que só vieram do nome do arquivo. */
function missingScore(w) {
  const gaps = ['authors', 'publisher', 'year', 'description', 'category'].filter((k) => isEmpty(w[k])).length
    + (w.kind !== 'book' && isEmpty(w.series) ? 1 : 0);
  const from = Object.values(w.sources || {});
  const onlyName = !from.length || from.every((s) => s === 'filename');
  return gaps + (onlyName ? 2 : 0);
}

/** As próximas `n` obras ainda não revisadas: primeiro as mais vazias, depois as mais antigas no acervo. */
function pickForReview(works, n = 10, { skip = [] } = {}) {
  const skipSet = new Set(skip);
  return works
    .filter((w) => !w.claudeReview && !skipSet.has(w.id))
    .map((w, i) => ({ w, i, score: missingScore(w) }))
    .sort((a, b) => b.score - a.score || String(a.w.addedAt || '').localeCompare(String(b.w.addedAt || '')) || a.i - b.i)
    .slice(0, n)
    .map((x) => x.w);
}

/**
 * O que o Claude mudaria numa obra. Campo editado à mão nunca entra. Já vem marcado só o que
 * preenche um campo vazio com confiança alta; trocar um dado que existe fica desmarcado.
 */
function reviewRows(work, suggestion, confidence) {
  if (!suggestion) return [];
  const sources = work.sources || {};
  return REVIEW_FIELDS
    .filter((k) => k in suggestion && !isEmpty(suggestion[k]) && sources[k] !== 'manual' && show(suggestion[k]) !== show(work[k]))
    .map((k) => {
      const fill = isEmpty(work[k]);
      return { field: k, now: work[k] ?? null, next: suggestion[k], fill, checked: fill && confidence === 'alta' };
    });
}

// ── Tamanho do lote e relatório ──────────────────────────────────────────

const BATCH_DEFAULT = 10;
const BATCH_MAX = 50;

/** Quantas obras por lote (você escolhe). Valor inválido lança erro com a faixa aceita. */
function cleanBatch(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1 || n > BATCH_MAX) throw Object.assign(new Error(`Escolha de 1 a ${BATCH_MAX} obras por vez.`), { friendly: true, code: 'INVALID' });
  return n;
}

/** Tempo limite da pesquisa: 8 minutos até 10 obras, mais 45 s por obra além disso. */
const batchTimeout = (n) => Math.round((8 + Math.max(0, n - 10) * 0.75) * 60 * 1000);

/**
 * O que ficou de um lote, para você ver depois: quanto gastou (stats: ver usageOf em claude.js)
 * e, obra a obra, a confiança, a observação do Claude e os campos que mudaram.
 */
/** Valor de um campo em texto curto, para o relatório ("antes → depois"). */
const brief = (v) => { const t = v == null || v === '' ? '' : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'sim' : 'não') : typeof v === 'object' ? JSON.stringify(v) : String(v); return t.length > 400 ? t.slice(0, 399).trimEnd() + '…' : t; };

function buildReport({ at, summary = '', stats = null, items = [], titleOf = () => '', applied = 0 }) {
  return {
    at, summary, stats, count: items.length, applied,
    items: items.map((it) => ({ id: it.id, title: titleOf(it.id), confidence: it.confidence, note: it.note || '', fields: (it.rows || []).map((r) => r.field), changes: (it.rows || []).map((r) => ({ field: r.field, now: brief(r.now), next: brief(r.next) })) })),
  };
}

module.exports = { REVIEW_FIELDS, missingScore, pickForReview, reviewRows, BATCH_DEFAULT, BATCH_MAX, cleanBatch, batchTimeout, buildReport };
