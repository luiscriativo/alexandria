const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir } = require('../../scripts/test-tmp');
const { pickForReview, reviewRows, missingScore } = require('../src/main/review');
const { CatalogStore } = require('../src/main/catalog-store');
const { parseCatalog, serializeCatalog } = require('../src/main/shared/catalog');

const work = (id, extra = {}) => ({ id, kind: 'comic', title: id, series: '', authors: [], publisher: '', year: null, description: '', category: '', sources: {}, claudeReview: null, addedAt: '2026-01-01T00:00:00Z', ...extra });

test('revisão: o próximo lote pula as já revisadas e começa pelas mais vazias', () => {
  const full = work('cheia', { series: 'Tex', authors: ['Bonelli'], publisher: 'Globo', year: 1975, description: 'x', category: 'Faroeste', sources: { title: 'comicinfo' } });
  const empty = work('vazia', { addedAt: '2026-03-01T00:00:00Z' });
  const old = work('vazia-antiga', { addedAt: '2025-01-01T00:00:00Z' });
  const done = work('revisada', { claudeReview: { at: '2026-01-02T00:00:00Z', confidence: 'alta' } });
  assert.ok(missingScore(empty) > missingScore(full));
  assert.deepEqual(pickForReview([full, empty, done, old], 10).map((w) => w.id), ['vazia-antiga', 'vazia', 'cheia']);
  assert.deepEqual(pickForReview([full, empty, done, old], 2).map((w) => w.id), ['vazia-antiga', 'vazia']);
  assert.deepEqual(pickForReview([done], 10), []);
});

test('revisão: campo vazio com confiança alta vem marcado; trocar dado existente não; editado à mão nunca aparece', () => {
  const w = work('a', { title: 'Tex 1', publisher: 'Globo', year: 1975, sources: { year: 'manual' } });
  const sug = { title: 'Tex 1', publisher: 'Editora Globo', year: 1976, authors: ['Bonelli'], description: '', rtl: false };
  const rows = reviewRows(w, sug, 'alta');
  assert.deepEqual(rows.map((r) => [r.field, r.fill, r.checked]), [['authors', true, true], ['publisher', false, false]]);
  // Confiança média: nada marcado de antemão
  assert.ok(reviewRows(w, sug, 'media').every((r) => !r.checked));
  assert.deepEqual(reviewRows(w, null, 'alta'), []);
});

test('revisão: a marca de revisada e a origem dos campos ficam no catálogo publicado', async () => {
  const s = new CatalogStore({ dir: tmpDir('alexandria-admin-'), telegram: { readCatalog: async () => null }, getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  const w = s.saveWork({ kind: 'comic', format: 'cbz', title: 'Tex', series: 'Tex', number: '1' });
  s.updateWork(w.id, { publisher: 'Globo' }, { source: 'manual' });
  const u = s.updateWork(w.id, { authors: ['Bonelli'], claudeReview: { at: '2026-10-21T10:00:00Z', confidence: 'alta' } }, { source: 'claude' });
  assert.deepEqual(u.sources, { publisher: 'manual', authors: 'claude' });
  assert.equal(u.claudeReview.confidence, 'alta');
  const again = parseCatalog(serializeCatalog(s.catalog)).catalog.works[0];
  assert.deepEqual(again.claudeReview, { at: '2026-10-21T10:00:00Z', confidence: 'alta' });
  // Obra antiga, sem o campo: entra como não revisada
  assert.equal(s.saveWork({ kind: 'book', format: 'epub', title: 'Livro' }).claudeReview, null);
});
