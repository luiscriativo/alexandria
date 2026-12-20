// Pedidos de obras: o texto da mensagem, a nota do canal, a comparação com o acervo e a junção
// dos pedidos de várias pessoas (Telegram e Zima).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const r = require('../main/requests');
const { thumbUrl, searchBooks } = require('../main/book-search');

test('mensagem do pedido: vai e volta sem perder nada, e texto qualquer não é pedido', () => {
  const text = r.formatRequestMessage({ kind: 'comic', title: '  Tex:   O Vale da Morte ', author: 'Gian Luigi Bonelli', year: 1975 });
  assert.equal(text, '📚 Pedido no Alexandria: Tex: O Vale da Morte (1975)\nAutor: Gian Luigi Bonelli\nTipo: HQ\n#pedidoalexandria');
  assert.deepEqual(r.parseRequestMessage(text), { kind: 'comic', title: 'Tex: O Vale da Morte', author: 'Gian Luigi Bonelli', year: 1975 });
  assert.deepEqual(r.parseRequestMessage(r.formatRequestMessage({ title: 'Dom Casmurro' })), { kind: 'book', title: 'Dom Casmurro', author: '', year: null });
  assert.equal(r.parseRequestMessage('oi, tudo bem? #pedidoalexandria'), null);
  assert.equal(r.parseRequestMessage('📚 Pedido no Alexandria: Dom Casmurro'), null, 'sem a tag não é pedido');
  assert.throws(() => r.formatRequestMessage({ title: ' ' }), /título/);
  assert.equal(r.cleanRequest({ title: 'x'.repeat(500), kind: 'filme', year: 3 }).title.length, 200);
  assert.deepEqual([r.cleanRequest({ title: 'Ab', kind: 'filme', year: 3 }).kind, r.cleanRequest({ title: 'Ab', year: 3 }).year], ['book', null]);
});

test('nota do canal: diz para quem vão os pedidos', () => {
  assert.equal(r.parseNote(r.formatNote('@acervo_demo')), 'acervo_demo');
  assert.equal(r.parseNote('Pedidos do Alexandria: @alguem'), '', 'sem a tag não vale');
  assert.equal(r.parseNote(`qualquer coisa ${r.NOTE_TAG}`), '');
});

test('o mesmo pedido de pessoas e bases diferentes tem a mesma identidade', () => {
  const a = r.requestKey({ title: 'Dom Casmurro', author: 'Machado de Assis' });
  assert.equal(r.requestKey({ title: 'DOM  CASMURRO!', author: 'Joaquim Maria Machado de Assis' }), a);
  assert.notEqual(r.requestKey({ title: 'Ken Parker: Balada de Pat O\'Shane', author: 'Berardi' }), r.requestKey({ title: 'Ken Parker: Lily e o Caçador', author: 'Berardi' }), 'o subtítulo distingue as edições de uma série');
  assert.notEqual(r.requestKey({ title: 'Dom Casmurro', author: 'Outro Autor' }), a);
  assert.equal(r.normalizeTitle('O Ébrio — Ação!'), 'o ebrio acao');
});

test('acervo: acha a obra pelo título (com ou sem subtítulo, ou série e número) e pelo sobrenome do autor', () => {
  const works = [
    { id: 'a', title: 'Dom Casmurro', authors: ['Machado de Assis'], file: { messageId: 1 } },
    { id: 'b', title: 'O Vale da Morte', series: 'Tex', number: 12, authors: [], file: { messageId: 2 } },
    { id: 'c', title: 'Memórias Póstumas de Brás Cubas', authors: ['Machado de Assis'], file: null },
    { id: 'd', title: 'Quincas Borba: romance', authors: ['Machado de Assis'], file: { messageId: 4 } },
    { id: 'e', title: 'Ken Parker', series: 'Ken Parker', number: 2, authors: ['Giancarlo Berardi'], file: { messageId: 5 } },
  ];
  assert.equal(r.findCatalogMatch(works, { title: 'dom casmurro', author: 'Joaquim Maria Machado de Assis' }).id, 'a');
  assert.equal(r.findCatalogMatch(works, { title: 'Dom Casmurro', author: 'José de Alencar' }), null, 'outro autor não atende');
  assert.equal(r.findCatalogMatch(works, { title: 'Tex 12', author: '' }).id, 'b');
  assert.equal(r.findCatalogMatch(works, { title: 'Memórias Póstumas de Brás Cubas', author: '' }), null, 'obra sem arquivo ainda não chegou');
  assert.equal(r.findCatalogMatch(works, { title: 'Quincas Borba', author: 'Machado de Assis' }).id, 'd');
  assert.equal(r.findCatalogMatch(works, { title: 'Quincas Borba', author: '' }), null, 'sem autor, só o título inteiro vale');
  assert.equal(r.findCatalogMatch(works, { title: 'Dom Casmurro: edição comentada', author: 'Machado de Assis' }).id, 'a');
  assert.equal(r.findCatalogMatch(works, { title: 'Ken Parker: Balada de Pat O\'Shane', author: 'Giancarlo Berardi' }), null, 'outra edição da série não atende');
  assert.equal(r.findCatalogMatch(works, { title: 'Ken Parker 2', author: '' }).id, 'e');
  assert.equal(r.findCatalogMatch(works, { title: 'Dom', author: '' }), null);
});

test('Admin: junta os pedidos iguais do Telegram e do Zima e diz a situação', () => {
  const msg = (id, from, title, date) => ({ source: 'telegram', id, messageId: id, chatId: from, date, from: { id: from, name: `Pessoa ${from}`, username: `p${from}` }, text: r.formatRequestMessage({ title, author: 'Machado de Assis' }) });
  const groups = r.groupRequests([
    msg(10, '7', 'Dom Casmurro', 3000), msg(11, '8', 'dom casmurro', 5000), msg(12, '7', 'Quincas Borba', 1000),
    { source: 'zima', id: 'abc', date: 4000, from: { id: 'u1', name: 'Ana' }, request: { kind: 'book', title: 'Dom Casmurro', author: 'Machado de Assis', year: 1899 } },
    { source: 'telegram', id: 13, messageId: 13, chatId: '9', date: 1, from: { id: '9', name: 'x' }, text: 'bom dia #pedidoalexandria' },
  ]);
  assert.deepEqual(groups.map((g) => [g.title, g.count, g.requesters.length]), [['Dom Casmurro', 3, 3], ['Quincas Borba', 1, 1]]);
  const g = groups[0];
  assert.deepEqual([g.firstAt, g.lastAt, g.year], [3000, 5000, 1899]);
  assert.deepEqual(g.messages.map((m) => m.source === 'zima' ? m.id : m.messageId).sort(), [10, 11, 'abc'].sort());
  assert.deepEqual(g.requesters.map((x) => x.source).sort(), ['telegram', 'telegram', 'zima']);
  assert.deepEqual(r.requestStatus(g, []), { status: 'pending' });
  assert.equal(r.requestStatus(g, [{ id: 'w1', title: 'Dom Casmurro', authors: ['Machado de Assis'], file: {} }]).status, 'done');
});

test('busca para pedir: só aceita capas das bases conhecidas e devolve título, autor e ano', async () => {
  assert.equal(thumbUrl('https://books.google.com/books/content?id=X&zoom=0'), 'https://books.google.com/books/content?id=X&zoom=1');
  assert.equal(thumbUrl('https://covers.openlibrary.org/b/id/5-L.jpg'), 'https://covers.openlibrary.org/b/id/5-M.jpg');
  assert.equal(thumbUrl('https://exemplo.com/capa.jpg'), '');
  const img = Buffer.alloc(2000, 7);
  const fetchImpl = async (url) => {
    if (String(url).includes('googleapis')) return { ok: true, json: async () => ({ items: [{ volumeInfo: { title: 'Dom Casmurro', authors: ['Machado de Assis'], publishedDate: '1899', language: 'pt', imageLinks: { thumbnail: 'http://books.google.com/books/content?id=X&zoom=1' } } }] }) };
    if (String(url).includes('openlibrary.org/search')) return { ok: true, json: async () => ({ docs: [] }) };
    return { ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => img };
  };
  const out = await searchBooks('dom casmurro', { fetchImpl });
  assert.equal(out.error, null);
  assert.deepEqual(out.results.map((x) => [x.title, x.author, x.year]), [['Dom Casmurro', 'Machado de Assis', 1899]]);
  assert.ok(out.results[0].thumb.startsWith('data:image/jpeg;base64,'));
  assert.deepEqual(await searchBooks('a', { fetchImpl }), { results: [], error: null });
  const down = await searchBooks('qualquer', { fetchImpl: async () => { throw new Error('sem rede'); } });
  assert.match(down.error, /não respondeu/);
});
