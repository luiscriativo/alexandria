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

test('revisão em lotes: tamanho do lote escolhido, tempo limite e relatório do que mudou', () => {
  const { cleanBatch, batchTimeout, buildReport, BATCH_MAX } = require('../src/main/review');
  assert.equal(cleanBatch('25'), 25);
  for (const bad of [0, -1, BATCH_MAX + 1, 'abc', null]) assert.throws(() => cleanBatch(bad), /de 1 a/);
  assert.equal(batchTimeout(1), 8 * 60000);
  assert.equal(batchTimeout(10), 8 * 60000);
  assert.equal(batchTimeout(30), 23 * 60000, 'lote maior ganha mais tempo');
  const r = buildReport({ at: '2026-12-12T10:00:00Z', summary: 'ok', stats: { inputTokens: 10 }, applied: 1, titleOf: (id) => `Obra ${id}`,
    items: [{ id: 'a', confidence: 'alta', note: 'edição de 1975', rows: [{ field: 'publisher', now: '', next: 'Vecchi' }, { field: 'year', now: 1975, next: 1977 }, { field: 'authors', now: ['A'], next: ['A', 'B'] }] }, { id: 'b', confidence: 'baixa', note: '', rows: [] }] });
  assert.deepEqual([r.count, r.applied, r.stats.inputTokens], [2, 1, 10]);
  assert.deepEqual(r.items, [{ id: 'a', title: 'Obra a', confidence: 'alta', note: 'edição de 1975', fields: ['publisher', 'year', 'authors'], changes: [{ field: 'publisher', now: '', next: 'Vecchi' }, { field: 'year', now: '1975', next: '1977' }, { field: 'authors', now: 'A', next: 'A, B' }] }, { id: 'b', title: 'Obra b', confidence: 'baixa', note: '', fields: [], changes: [] }]);
});

test('gasto de uma pesquisa: tokens lidos (com o cache), escritos, preço, buscas e modelo', () => {
  const { usageOf } = require('../src/main/claude');
  const u = usageOf({ total_cost_usd: 3.15, num_turns: 2, usage: { input_tokens: 2, cache_creation_input_tokens: 196762, cache_read_input_tokens: 1000, output_tokens: 93, server_tool_use: { web_search_requests: 7 } }, modelUsage: { 'claude-x': {} } }, { startedAt: Date.now() - 50, searches: 5, fetches: 2 });
  assert.deepEqual([u.inputTokens, u.cachedTokens, u.outputTokens, u.costUsd, u.turns, u.searches, u.fetches, u.model], [197764, 1000, 93, 3.15, 2, 7, 2, 'claude-x']);
  assert.ok(u.durationMs >= 50);
  // Um Claude Code que não informa nada: zeros, sem quebrar
  const empty = usageOf({});
  assert.deepEqual([empty.inputTokens, empty.outputTokens, empty.costUsd, empty.model], [0, 0, null, '']);
});
