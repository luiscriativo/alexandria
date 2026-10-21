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

module.exports = { REVIEW_FIELDS, missingScore, pickForReview, reviewRows };
