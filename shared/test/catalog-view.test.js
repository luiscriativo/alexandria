const { test } = require('node:test');
const assert = require('node:assert/strict');
const v = require('../main/catalog-view');

const at = (d) => `2026-01-${String(d).padStart(2, '0')}T00:00:00Z`;
const file = (id) => ({ messageId: id, size: 1000, mimeType: 'application/zip', name: `${id}.cbz` });
const work = (id, extra = {}) => ({
  id, kind: 'comic', format: 'cbz', title: `Obra ${id}`, originalTitle: '', series: '', number: '', volume: null, authors: [], artists: [], translators: [],
  publisher: '', year: null, month: null, language: 'pt', isbn: '', category: '', tags: [], description: '', rtl: false, pages: 20,
  cover: null, file: file(Number(String(id).replace(/\D/g, '')) || 1), addedAt: at(1), updatedAt: at(1), ...extra,
});

const tex = (n, extra = {}) => work(`t${n}`, { title: 'Tex', series: 'Tex', number: String(n), publisher: 'Editora Vecchi', year: 1970 + n, authors: ['G. L. Bonelli'], artists: ['Galep'], category: 'Faroeste', tags: ['bonelli'], ...extra });
const works = [
  tex(10, { addedAt: at(3) }), tex(2, { addedAt: at(2), cover: { messageId: 50 } }), tex(1, { title: 'O Vale da Morte', addedAt: at(1) }),
  work('b1', { kind: 'book', format: 'epub', title: 'Dom Casmurro', authors: ['Machado de Assis'], year: 1899, category: 'romance', tags: ['clássico'], addedAt: at(5) }),
  work('m1', { kind: 'manga', title: 'Akira', series: 'Akira', volume: 1, rtl: true, year: 1984, category: 'Ficção científica', addedAt: at(4) }),
  work('p1', { kind: 'magazine', format: 'pdf', title: 'Almanaque 1979', series: 'Almanaque do Riso', number: '1', year: 1979, file: null, addedAt: at(6) }),
];
const catalog = { works };

test('títulos: série com número, sem artigo na ordenação e linha de baixo', () => {
  assert.equal(v.displayTitle(works[0]), 'Tex nº 10');
  assert.equal(v.displayTitle(works[2]), 'O Vale da Morte');
  assert.equal(v.subtitleOf(works[2]), 'Tex nº 1');
  assert.equal(v.subtitleOf(works[3]), 'Machado de Assis · 1899');
  assert.equal(v.numberLabel(works[4]), 'Vol. 1');
  assert.equal(v.numberLabel(work('x', { number: 'Anual 3' })), 'Anual 3');
  assert.equal(v.sortKey('O Fantasma'), 'fantasma');
  assert.ok(v.naturalCompare('nº 2', 'nº 10') < 0);
});

test('séries em ordem natural, com capa, editora, anos e vizinhas', () => {
  const list = v.seriesList(works);
  assert.deepEqual(list.map((s) => s.name), ['Akira', 'Almanaque do Riso', 'Tex']);
  const s = v.findSeries(works, 'tex');
  assert.deepEqual(s.works.map((w) => w.number), ['1', '2', '10']);
  assert.equal(s.cover.messageId, 50);
  assert.equal(s.publisher, 'Editora Vecchi');
  assert.deepEqual(s.years, [1971, 1980]);
  assert.equal(v.seriesNeighbor(works, works[2]).id, 't2');
  assert.equal(v.seriesNeighbor(works, works[0]), null);
  assert.equal(v.seriesNeighbor(works, works[2], -1), null);
});

test('números do acervo e mensagens usadas pelo catálogo', () => {
  const s = v.catalogStats(catalog);
  assert.equal(s.works, 6);
  assert.equal(s.comics, 3);
  assert.equal(s.books, 1);
  assert.equal(s.manga, 1);
  assert.equal(s.magazines, 1);
  assert.equal(s.series, 3);
  assert.equal(s.pending, 1);
  assert.deepEqual([...v.referencedMessageIds(catalog)].sort((a, b) => a - b), [1, 2, 10, 50]);
});

test('códigos de arquivo: tipo, ano e ordem de cadastro, estáveis', () => {
  const codes = v.catalogCodes(works);
  assert.equal(codes.get('t1'), 'HQ-1971-0001');
  assert.equal(codes.get('b1'), 'LV-1899-0005');
  assert.equal(codes.get('m1'), 'MG-1984-0004');
  assert.equal(v.catalogCodes([...works].reverse()).get('t1'), 'HQ-1971-0001');
});

test('busca ignora acentos, junta palavras e entende "nº"', () => {
  assert.deepEqual(v.searchWorks(works, 'machado casmurro').map((w) => w.id), ['b1']);
  assert.deepEqual(v.searchWorks(works, 'classico').map((w) => w.id), ['b1']);
  assert.deepEqual(v.searchWorks(works, 'tex nº 10').map((w) => w.id), ['t10']);
  assert.deepEqual(v.searchWorks(works, 'galep vale').map((w) => w.id), ['t1']);
  assert.equal(v.searchWorks(works, '').length, works.length);
});

test('facetas somam grafias diferentes; filtros combinam', () => {
  const cats = v.categories([...works, work('z', { category: 'Romance' })]);
  assert.deepEqual(cats.find((c) => v.normalize(c.name) === 'romance').count, 2);
  assert.deepEqual(v.decades(works).map((d) => d.name), ['1890', '1970', '1980']);
  // "HQs" inclui mangás
  assert.equal(v.filterWorks(works, { kind: 'comic' }).length, 4);
  assert.deepEqual(v.filterWorks(works, { kind: 'comic', decade: 1980 }).map((w) => w.id), ['t10', 'm1']);
  assert.deepEqual(v.filterWorks(works, { tags: ['#Bonelli'], person: 'galep' }).length, 3);
  assert.deepEqual(v.filterWorks(works, { availableOnly: true, series: 'almanaque do riso' }), []);
  const progress = { b1: { fraction: 0.5, updatedAt: 1 } };
  assert.deepEqual(v.filterWorks(works, { status: 'reading' }, progress).map((w) => w.id), ['b1']);
});

test('ordenações', () => {
  assert.equal(v.sortWorks(works, 'recent')[0].id, 'p1');
  assert.deepEqual(v.sortWorks(works, 'title').slice(0, 2).map((w) => w.id), ['m1', 'p1']);
  assert.equal(v.sortWorks(works, 'year')[0].id, 'b1');
  assert.deepEqual(v.sortWorks(works.filter((w) => w.series === 'Tex'), 'series').map((w) => w.number), ['1', '2', '10']);
});

test('progresso: última página conclui; livro de texto a 98%; concluída continua concluída', () => {
  const p1 = v.applyReadProgress(null, { page: 5, pages: 20, fraction: 0.3 }, 1000);
  assert.equal(p1.finished, false);
  assert.equal(p1.startedAt, 1000);
  assert.equal(v.readingState(p1), 'reading');
  const p2 = v.applyReadProgress(p1, { page: 19, pages: 20, fraction: 1 }, 2000);
  assert.equal(p2.finished, true);
  assert.equal(p2.startedAt, 1000);
  assert.equal(v.applyReadProgress(p2, { page: 0, pages: 20, fraction: 0 }, 3000).finished, true);
  assert.equal(v.applyReadProgress(null, { fraction: 0.985, cfi: 'epubcfi(/6/4)' }).finished, true);
  assert.equal(v.applyReadProgress(null, { fraction: 0.5, cfi: 'x' }).cfi, 'x');
  assert.equal(v.readingState(undefined), 'unread');
});

test('continuar lendo e próximas da série', () => {
  const progress = {
    t1: { fraction: 1, finished: true, updatedAt: 50 },
    b1: { fraction: 0.4, updatedAt: 30 },
    m1: { fraction: 0.2, page: 3, updatedAt: 40 },
    p1: { fraction: 0.2, updatedAt: 60 }, // sem arquivo: não entra
  };
  assert.deepEqual(v.continueReading(catalog, progress).map((x) => x.work.id), ['m1', 'b1']);
  assert.deepEqual(v.nextUp(catalog, progress).map((x) => x.work.id), ['t2']);
  const st = v.readingStats(catalog, progress, 100);
  assert.equal(st.reading, 3);
  assert.equal(st.finished, 1);
  assert.equal(st.unread, 2);
});

test('atividade da semana conta os dias de leitura', () => {
  const now = Date.parse('2026-01-10T12:00:00');
  const today = new Date(now); today.setHours(1, 0, 0, 0);
  const days = v.weekActivity({ a: { days: [today.getTime(), today.getTime() - 86400000], updatedAt: today.getTime() } }, now);
  assert.equal(days.length, 7);
  assert.equal(days[6].count, 2);
  assert.equal(days[5].count, 1);
});

test('séries: filtros de tipo, gênero, editora, década e situação, ordem e favoritos', () => {
  const list = v.seriesList(works);
  const names = (l) => l.map((s) => s.name);
  // Tipo: HQs inclui os mangás, como no menu
  assert.deepEqual(names(v.filterSeries(list, { kind: 'comic' })), ['Akira', 'Tex']);
  assert.deepEqual(names(v.filterSeries(list, { kind: 'magazine' })), ['Almanaque do Riso']);
  assert.deepEqual(names(v.filterSeries(list, { kind: 'book' })), []);
  // Gênero, editora e década: vale a série em que alguma edição combina com todos os escolhidos
  assert.deepEqual(names(v.filterSeries(list, { category: 'faroeste' })), ['Tex']);
  assert.deepEqual(names(v.filterSeries(list, { publisher: 'editora vecchi', decade: '1980' })), ['Tex']);
  assert.deepEqual(names(v.filterSeries(list, { decade: '1970' })), ['Almanaque do Riso', 'Tex']);
  assert.deepEqual(names(v.filterSeries(list, { category: 'Faroeste', decade: '1990' })), []);
  assert.deepEqual(names(v.filterSeries(list, {})), ['Akira', 'Almanaque do Riso', 'Tex']);

  // Situação: nada começado, em andamento (algo lido ou começado) e tudo lido
  const progress = { t1: { finished: true, fraction: 1 }, m1: { finished: true, fraction: 1 } };
  const tex = list.find((s) => s.name === 'Tex');
  assert.equal(v.seriesState(tex, progress), 'reading');
  assert.equal(v.seriesState(tex, {}), 'unread');
  assert.equal(v.seriesState(list.find((s) => s.name === 'Akira'), progress), 'finished');
  assert.deepEqual(names(v.filterSeries(list, { status: 'reading' }, progress)), ['Tex']);
  assert.deepEqual(names(v.filterSeries(list, { status: 'finished' }, progress)), ['Akira']);
  assert.deepEqual(names(v.filterSeries(list, { status: 'unread' }, progress)), ['Almanaque do Riso']);
  assert.deepEqual(names(v.filterSeries(list, { kind: 'comic', status: 'unread' }, progress)), []);

  // As contagens dos filtros são por série (as três edições de Tex contam uma vez)
  const fac = v.seriesFacets(list);
  assert.deepEqual(fac.categories.map((c) => [c.name, c.count]), [['Faroeste', 1], ['Ficção científica', 1]]);
  assert.deepEqual(fac.publishers.map((c) => [c.name, c.count]), [['Editora Vecchi', 1]]);
  assert.deepEqual(fac.decades.map((c) => [c.name, c.count]), [['1970', 2], ['1980', 2]]);

  // Ordem: nome (a de sempre), a que recebeu edição por último, a com mais edições, a mais antiga
  assert.deepEqual(names(v.sortSeries(list)), ['Akira', 'Almanaque do Riso', 'Tex']);
  assert.deepEqual(names(v.sortSeries(list, 'recent')), ['Almanaque do Riso', 'Akira', 'Tex']);
  assert.deepEqual(names(v.sortSeries(list, 'count'))[0], 'Tex');
  assert.deepEqual(names(v.sortSeries(list, 'year')), ['Tex', 'Almanaque do Riso', 'Akira']);
  assert.deepEqual(names(list), ['Akira', 'Almanaque do Riso', 'Tex'], 'a lista recebida não é mexida');

  // Favoritar uma série: a chave não muda com maiúsculas ou acentos e nunca se confunde com o id de uma obra
  assert.equal(v.seriesFavKey('Turma da Mônica'), 'serie:turma da monica');
  assert.equal(v.seriesFavKey(tex.key), v.seriesFavKey('TEX'));
});
