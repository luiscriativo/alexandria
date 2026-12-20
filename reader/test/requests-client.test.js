// Pedidos do lado de quem lê (leitor de desktop e Android), com o Telegram de mentira: descobrir
// para quem mandar, pedir, não pedir duas vezes, perceber que chegou e que foi excluído.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { RequestsClient, KEEP_ARRIVED_MS } = require('../src/main/shared/requests-client');
const { NOTE_TAG, REQUEST_TAG, formatNote, parseRequestMessage } = require('../src/main/shared/requests');

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-pedidos-'));
  fs.mkdirSync(path.join(root, 'conta', 'channel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'conta', 'channel', 'messages.json'), '[]');
  const tg = new FakeTelegramService({ dir: path.join(root, 'conta'), getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await tg.connect();
  await tg.useChannel('1001');
  const works = [];
  let now = Date.UTC(2026, 11, 20);
  const client = new RequestsClient({ dir: root, telegram: tg, getChannelId: () => '1001', getWorks: () => works, search: async (q) => ({ results: [{ title: q, author: '', year: null, thumb: '' }], error: null }), now: () => now });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, tg, client, works, tick: (ms) => { now += ms; } };
}

test('sem a nota no canal os pedidos ficam desligados; com ela, o pedido vai no privado de quem administra', async (t) => {
  const { tg, client, works } = await setup(t);
  await client.channelReady();
  assert.equal(client.state().enabled, false);
  await assert.rejects(client.send({ title: 'Dom Casmurro' }), /não estão ligados/);

  await tg.saveChannelNote(formatNote('acervo_demo'));
  assert.ok((await tg.findChannelNote(NOTE_TAG)).text.includes('@acervo_demo'));
  await client.channelReady();
  assert.deepEqual([client.state().enabled, client.state().to], [true, 'acervo_demo']);

  const states = [];
  client.on('state', (s) => states.push(s.list.length));
  const st = await client.send({ kind: 'book', title: 'Dom Casmurro', author: 'Machado de Assis', year: 1899, thumb: 'data:image/jpeg;base64,AAAA' });
  assert.equal(st.list.length, 1);
  assert.deepEqual([st.list[0].title, st.list[0].sentTo, st.list[0].thumb, st.list[0].arrived], ['Dom Casmurro', 'acervo_demo', 'data:image/jpeg;base64,AAAA', null]);
  assert.deepEqual(states, [1]);
  const inbox = await tg.searchRequests(REQUEST_TAG);
  assert.equal(inbox.length, 1);
  assert.deepEqual(parseRequestMessage(inbox[0].text), { kind: 'book', title: 'Dom Casmurro', author: 'Machado de Assis', year: 1899 });

  await assert.rejects(client.send({ title: 'DOM CASMURRO', author: 'J. M. Machado de Assis' }), /já pediu/);
  works.push({ id: 'w9', title: 'Quincas Borba', authors: ['Machado de Assis'], file: { messageId: 5 } });
  await assert.rejects(client.send({ title: 'Quincas Borba', author: 'Machado de Assis' }), /já está no acervo/);
  await assert.rejects(client.send({ title: 'x', thumb: 'javascript:alert(1)' }), /título/);
  assert.equal((await tg.searchRequests(REQUEST_TAG)).length, 1, 'os recusados não mandam mensagem');
  assert.equal((await client.find('tex')).results[0].title, 'tex');

  // Guardado no aparelho: outro início do app continua com o pedido
  const again = new RequestsClient({ dir: path.dirname(client.file), telegram: tg, getChannelId: () => '1001', getWorks: () => works });
  assert.equal(again.list().length, 1);
  assert.equal(new RequestsClient({ dir: path.dirname(client.file), telegram: tg, getChannelId: () => '2002', getWorks: () => works }).list().length, 0, 'outro canal, outra lista');
});

test('a obra chegou ao acervo: avisa uma vez e some da lista uma semana depois', async (t) => {
  const { tg, client, works, tick } = await setup(t);
  await tg.saveChannelNote(formatNote('acervo_demo'));
  await client.channelReady();
  await client.send({ title: 'Dom Casmurro', author: 'Machado de Assis' });
  const arrived = [];
  client.on('arrived', (list) => arrived.push(...list));
  client.onCatalog({ status: 'ready', fromCache: true });
  assert.deepEqual(arrived, []);
  works.push({ id: 'w1', title: 'Dom Casmurro', authors: ['Machado de Assis'], file: { messageId: 9 } });
  client.onCatalog({ status: 'ready', fromCache: true });
  assert.deepEqual(arrived.map((x) => [x.title, x.workId]), [['Dom Casmurro', 'w1']]);
  assert.equal(client.list()[0].arrived.workId, 'w1');
  client.onCatalog({ status: 'ready', fromCache: true });
  assert.equal(arrived.length, 1, 'não avisa de novo');
  assert.equal(client.markNotified([client.list()[0].key]).list[0].notified, true);
  tick(KEEP_ARRIVED_MS + 1000);
  client.catalogChanged();
  assert.deepEqual(client.list(), []);
});

test('excluído por quem administra: o pedido sai e a pessoa é avisada; cancelar apaga a mensagem', async (t) => {
  const { tg, client } = await setup(t);
  await tg.saveChannelNote(formatNote('acervo_demo'));
  await client.channelReady();
  await client.send({ title: 'Dom Casmurro' });
  await client.send({ title: 'Quincas Borba' });
  const removed = [];
  client.on('removed', (list) => removed.push(...list));

  // Erro de rede não tira nada da lista
  const real = tg.privateMessagesExist.bind(tg);
  tg.privateMessagesExist = async () => { throw new Error('sem rede'); };
  await client.channelReady();
  assert.equal(client.list().length, 2);
  tg.privateMessagesExist = real;

  const msgs = await tg.searchRequests(REQUEST_TAG);
  await tg.deleteRequestMessages([msgs.find((m) => m.text.includes('Dom Casmurro'))]);
  await client.channelReady();
  assert.deepEqual(removed.map((x) => x.title), ['Dom Casmurro']);
  assert.deepEqual(client.list().map((x) => x.title), ['Quincas Borba']);

  await client.cancel(client.list()[0].key);
  assert.deepEqual(client.list(), []);
  assert.equal((await tg.searchRequests(REQUEST_TAG)).length, 0, 'a mensagem do pedido cancelado some dos dois lados');
});

test('ao abrir o app o acervo guardado chega antes do canal: a nota é procurada de novo depois', async (t) => {
  const { tg, client } = await setup(t);
  await tg.saveChannelNote(formatNote('acervo_demo'));
  const real = tg.findChannelNote.bind(tg);
  tg.findChannelNote = async () => { throw new Error('Nenhum canal escolhido.'); };
  client.onCatalog({ status: 'ready', fromCache: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.state().enabled, false);
  tg.findChannelNote = real;
  client.onCatalog({ status: 'ready', fromCache: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([client.state().enabled, client.state().to], [true, 'acervo_demo']);
});
