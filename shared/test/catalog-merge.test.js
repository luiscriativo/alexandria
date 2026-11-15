const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeCatalogs, mergeWork, canon, contentKey } = require('../main/catalog-merge');
const { validateWork } = require('../main/catalog');

const T0 = '2026-01-01T10:00:00.000Z';
const T1 = '2026-01-02T10:00:00.000Z';
const T2 = '2026-01-03T10:00:00.000Z';
const file = (messageId, name = 'a.cbz') => ({ messageId, size: 100, mimeType: 'application/vnd.comicbook+zip', name });
/** Obra completa (com os padrões do formato), como sai do catálogo. */
const work = (id, extra = {}) => validateWork({ id, kind: 'comic', format: 'cbz', title: `Obra ${id}`, addedAt: T0, updatedAt: T0, file: file(10), ...extra }).work;
const cat = (works, extra = {}) => ({ schemaVersion: 1, revision: 1, updatedAt: T0, publishId: '', writer: '', works, series: [], ...extra });
const ids = (c) => c.works.map((w) => w.id);
const byId = (c, id) => c.works.find((w) => w.id === id);

test('canon: a ordem das chaves não muda o resultado; a das listas muda', () => {
  assert.equal(canon({ a: 1, b: [1, { x: 1, y: 2 }] }), canon({ b: [1, { y: 2, x: 1 }], a: 1 }));
  assert.notEqual(canon([1, 2]), canon([2, 1]));
  assert.equal(canon({ a: undefined, b: null }), canon({ b: null }));
  assert.equal(contentKey(cat([work('a')], { revision: 9, updatedAt: T2 })), contentKey(cat([work('a')])));
});

test('obras novas dos dois lados entram todas, sem conflito', () => {
  const base = cat([work('a')]);
  const local = cat([work('a'), work('meu')]);
  const remote = cat([work('a'), work('dele')], { revision: 2 });
  const m = mergeCatalogs(base, local, remote);
  assert.deepEqual(ids(m.catalog), ['a', 'dele', 'meu']);
  assert.equal(m.conflicts.length, 0);
  assert.equal(m.massRemoval, 0);
  assert.equal(m.stats.fromRemote, 1);
  assert.equal(m.catalog.revision, 2, 'a revisão é a do canal');
});

test('obra alterada só de um lado fica com a versão desse lado', () => {
  const base = cat([work('a'), work('b')]);
  const local = cat([work('a', { title: 'A daqui', updatedAt: T1 }), work('b')]);
  const remote = cat([work('a'), work('b', { publisher: 'Bonelli', updatedAt: T1 })]);
  const m = mergeCatalogs(base, local, remote);
  assert.equal(byId(m.catalog, 'a').title, 'A daqui');
  assert.equal(byId(m.catalog, 'b').publisher, 'Bonelli');
  assert.equal(m.conflicts.length, 0);
});

test('a mesma obra com campos diferentes mudados dos dois lados: os dois ficam', () => {
  const base = cat([work('a')]);
  const local = cat([work('a', { description: 'Sinopse daqui.', sources: { description: 'manual' }, updatedAt: T1 })]);
  const remote = cat([work('a', { publisher: 'Mythos', year: 1975, sources: { publisher: 'claude' }, updatedAt: T2 })]);
  const m = mergeCatalogs(base, local, remote);
  const w = byId(m.catalog, 'a');
  assert.equal(w.description, 'Sinopse daqui.');
  assert.equal(w.publisher, 'Mythos');
  assert.equal(w.year, 1975);
  assert.deepEqual(w.sources, { description: 'manual', publisher: 'claude' });
  assert.equal(w.updatedAt, T2, 'fica a data mais recente');
  assert.equal(m.conflicts.length, 0);
  assert.equal(validateWork(w).ok, true);
});

test('o mesmo campo mudado dos dois lados é conflito: lista a obra e respeita a escolha', () => {
  const base = cat([work('a'), work('b')]);
  const local = cat([work('a', { title: 'Título daqui', category: 'Faroeste', updatedAt: T1 }), work('b')]);
  const remote = cat([work('a', { title: 'Título de lá', year: 1980, updatedAt: T2 }), work('b', { title: 'B de lá', updatedAt: T1 })]);
  const open = mergeCatalogs(base, local, remote);
  assert.deepEqual(open.conflicts, [{ id: 'a', title: 'Título daqui', fields: ['title'] }]);
  const mine = mergeCatalogs(base, local, remote, { prefer: 'local' });
  assert.equal(byId(mine.catalog, 'a').title, 'Título daqui');
  assert.equal(byId(mine.catalog, 'a').year, 1980, 'o que não conflita vem do outro lado');
  assert.equal(byId(mine.catalog, 'b').title, 'B de lá');
  const theirs = mergeCatalogs(base, local, remote, { prefer: 'remote' });
  assert.equal(byId(theirs.catalog, 'a').title, 'Título de lá');
  assert.equal(byId(theirs.catalog, 'a').category, 'Faroeste');
});

test('arquivo, formato e outros formatos andam juntos (nunca o arquivo de um lado com o formato do outro)', () => {
  const b = work('a', { format: 'cbr', file: file(10, 'a.cbr'), pages: 30, fingerprint: 'f1' });
  // Aqui: chegou um PDF como outro formato. Lá: o arquivo principal foi trocado por um scan melhor (CBZ).
  const l = { ...b, alternates: [{ ...file(20, 'a.pdf'), format: 'pdf', pages: 30, sourceName: 'a.pdf', fingerprint: 'f2' }], updatedAt: T1 };
  const r = { ...b, format: 'cbz', file: file(30, 'a.cbz'), pages: 32, fingerprint: 'f3', updatedAt: T2 };
  const open = mergeWork(b, l, r, null);
  assert.deepEqual(open.fields, ['file']);
  assert.equal(open.work.format, 'cbz', 'sem escolha, fica o mais recente inteiro');
  assert.equal(open.work.file.messageId, 30);
  assert.deepEqual(open.work.alternates, []);
  const mine = mergeWork(b, l, r, 'local').work;
  assert.equal(mine.format, 'cbr');
  assert.equal(mine.file.messageId, 10);
  assert.equal(mine.pages, 30);
  assert.equal(mine.alternates[0].messageId, 20);
});

test('apagar ganha: obra apagada de um lado sai, mesmo editada do outro', () => {
  const base = cat([work('a'), work('b'), work('c')]);
  const local = cat([work('a'), work('c', { title: 'C editada aqui', updatedAt: T1 })]); // apagou b
  const remote = cat([work('a'), work('b', { title: 'B editada lá', updatedAt: T1 })]); // apagou c
  const m = mergeCatalogs(base, local, remote);
  assert.deepEqual(ids(m.catalog), ['a']);
  assert.equal(m.stats.removedRemote, 1);
  assert.deepEqual(m.stats.removedTitles, ['C editada aqui']);
  assert.equal(m.conflicts.length, 0);
});

test('o canal perdeu muitas obras de uma vez: avisa e não apaga sem a escolha', () => {
  const all = Array.from({ length: 20 }, (_, i) => work(`w${i}`));
  const base = cat(all);
  const local = cat([...all, work('nova')]);
  const remote = cat(all.slice(0, 5), { revision: 2 });
  const open = mergeCatalogs(base, local, remote);
  assert.equal(open.massRemoval, 15);
  const keep = mergeCatalogs(base, local, remote, { prefer: 'local' });
  assert.equal(keep.catalog.works.length, 21);
  const drop = mergeCatalogs(base, local, remote, { prefer: 'remote' });
  assert.deepEqual(ids(drop.catalog), ['w0', 'w1', 'w2', 'w3', 'w4', 'nova']);
  // Poucas obras apagadas (ou uma fatia pequena do acervo) é o uso normal: não pergunta
  assert.equal(mergeCatalogs(base, local, cat(all.slice(0, 17))).massRemoval, 0);
});

test('sem base: nada é dado como apagado e toda obra diferente dos dois lados é conflito', () => {
  const local = cat([work('a', { title: 'A daqui', updatedAt: T2 }), work('b'), work('so-aqui')]);
  const remote = cat([work('a', { title: 'A de lá', updatedAt: T1 }), work('b'), work('so-la')]);
  const m = mergeCatalogs(null, local, remote);
  assert.deepEqual(ids(m.catalog), ['a', 'b', 'so-la', 'so-aqui']);
  assert.deepEqual(m.conflicts.map((c) => c.id), ['a']);
  assert.equal(byId(m.catalog, 'a').title, 'A daqui', 'sem escolha, a edição mais recente');
  assert.equal(m.massRemoval, 0);
});

test('revisão do Claude e data de entrada: a revisão mais recente e a entrada mais antiga', () => {
  const b = work('a');
  const l = { ...b, title: 'Aqui', claudeReview: { at: T1, confidence: 'media' }, updatedAt: T1 };
  const r = { ...b, publisher: 'Lá', claudeReview: { at: T2, confidence: 'alta' }, addedAt: '2025-06-01T00:00:00.000Z', updatedAt: T2 };
  const m = mergeWork(b, l, r, null);
  assert.deepEqual(m.fields, []);
  assert.equal(m.work.claudeReview.confidence, 'alta');
  assert.equal(m.work.addedAt, '2025-06-01T00:00:00.000Z');
});

test('descrições das séries: juntam como as obras', () => {
  const s = (name, description) => ({ name, description, publisher: '' });
  const base = cat([], { series: [s('Tex', 'Faroeste.'), s('Zagor', 'Aventura.'), s('Ken Parker', 'Western.')] });
  const local = cat([], { series: [s('Tex', 'Faroeste italiano.'), s('Zagor', 'Aventura.'), s('Nova daqui', 'x')] }); // apagou Ken Parker
  const remote = cat([], { series: [s('Tex', 'Faroeste.'), s('zagor', 'O espírito da machadinha.'), s('Ken Parker', 'Western.'), s('Nova de lá', 'y')] });
  const m = mergeCatalogs(base, local, remote);
  const d = Object.fromEntries(m.catalog.series.map((x) => [x.name.toLowerCase(), x.description]));
  assert.deepEqual(d, { tex: 'Faroeste italiano.', zagor: 'O espírito da machadinha.', 'nova de lá': 'y', 'nova daqui': 'x' });
  assert.equal(m.conflicts.length, 0);
  const both = mergeCatalogs(base, cat([], { series: [s('Tex', 'Daqui.')] }), cat([], { series: [s('Tex', 'De lá.')] }));
  assert.deepEqual(both.conflicts.map((c) => c.title), ['Série Tex']);
  assert.equal(mergeCatalogs(base, cat([], { series: [s('Tex', 'Daqui.')] }), cat([], { series: [s('Tex', 'De lá.')] }), { prefer: 'local' }).catalog.series[0].description, 'Daqui.');
});

test('obra gravada por uma versão antiga do app (sem os campos novos) não vira diferença', () => {
  const full = work('a');
  const old = { ...full };
  delete old.alternates;
  delete old.claudeReview;
  delete old.links;
  const m = mergeCatalogs(cat([old]), cat([old]), cat([full], { revision: 2 }));
  assert.equal(m.conflicts.length, 0);
  assert.equal(m.stats.fromRemote, 0);
  assert.equal(contentKey(m.catalog), contentKey(cat([full])));
});
