// Pedidos no Admin: junta os que chegam pelo Telegram com os da biblioteca do Zima, diz o que
// falta em cada lugar, avisa os novos e exclui dos dois lados.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { RequestsAdmin } = require('../src/main/requests-admin');
const { REQUEST_TAG, formatRequestMessage } = require('../src/main/shared/requests');

async function setup({ zima = true } = {}) {
  const root = tmpDir('alexandria-pedidos-admin-');
  fs.mkdirSync(path.join(root, 'conta', 'channel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'conta', 'channel', 'messages.json'), '[]');
  const tg = new FakeTelegramService({ dir: path.join(root, 'conta'), getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await tg.connect();
  await tg.useChannel('1001');
  // A biblioteca do Zima, como o Admin a enxerga pela rede
  const lib = path.join(root, 'zima');
  fs.mkdirSync(path.join(lib, 'entrada'), { recursive: true });
  fs.writeFileSync(path.join(lib, '.alexandria-volume'), '{}');
  const works = [];
  let enabled = true;
  const admin = new RequestsAdmin({ dir: root, telegram: tg, getWorks: () => works, getZimaInbox: () => (zima ? path.join(lib, 'entrada') : ''), isEnabled: () => enabled, thumbFor: async (r) => `data:image/png;base64,${Buffer.from(r.title).toString('base64')}` });
  const zimaFile = (name) => path.join(lib, 'pedidos', name);
  const writeZima = (requests) => { fs.mkdirSync(path.join(lib, 'pedidos'), { recursive: true }); fs.writeFileSync(zimaFile('pedidos.json'), JSON.stringify({ version: 1, requests })); };
  const readAdmin = () => JSON.parse(fs.readFileSync(zimaFile('admin.json'), 'utf8'));
  const zreq = (id, user, title, extra = {}) => ({ id, key: title, kind: 'book', title, author: 'Machado de Assis', year: null, thumb: '', user: { id: user, name: user }, at: 4000, arrived: null, ...extra });
  return { root, tg, admin, works, lib, writeZima, readAdmin, zreq, setEnabled: (v) => { enabled = v; } };
}

test('junta Telegram e Zima, diz o que falta em cada lugar e avisa só os pedidos novos', async () => {
  const s = await setup();
  await s.tg.sendPrivateMessage('acervo_demo', formatRequestMessage({ title: 'Dom Casmurro', author: 'Machado de Assis' }));
  await s.tg.sendPrivateMessage('acervo_demo', formatRequestMessage({ title: 'Tex 12', kind: 'comic' }));
  s.writeZima([s.zreq('z1', 'Ana', 'Dom Casmurro'), s.zreq('z2', 'Beto', 'Quincas Borba', { thumb: 'data:image/png;base64,ZZZZ' })]);
  const news = [];
  s.admin.on('new', (list) => news.push(...list.map((r) => r.title)));

  let list = await s.admin.refresh();
  assert.deepEqual(news, [], 'a primeira leitura só anota');
  assert.deepEqual(s.readAdmin(), { version: 1, enabled: true, removed: [] }, 'o Admin avisa o Zima de que está olhando');
  const by = (title) => list.find((r) => r.title === title);
  assert.deepEqual(list.map((r) => r.title).sort(), ['Dom Casmurro', 'Quincas Borba', 'Tex 12']);
  assert.deepEqual([by('Dom Casmurro').need, by('Dom Casmurro').from], [{ desktop: true, zima: true }, { telegram: 1, zima: 1 }]);
  assert.deepEqual(by('Tex 12').need, { desktop: true, zima: false });
  assert.deepEqual(by('Quincas Borba').need, { desktop: false, zima: true });
  assert.equal(s.admin.pendingCount(), 3);
  assert.equal(await s.admin.cover(by('Quincas Borba').key), 'data:image/png;base64,ZZZZ', 'a capa que veio com o pedido do Zima');
  assert.match(await s.admin.cover(by('Tex 12').key), /^data:image\/png/);

  // Chegou ao canal: o pedido do Telegram está atendido; o do Zima só quando o servidor marcar
  s.works.push({ id: 'w1', title: 'Dom Casmurro', authors: ['Machado de Assis'], file: { messageId: 3 } });
  assert.deepEqual([s.admin.list().find((r) => r.title === 'Dom Casmurro').status, s.admin.list().find((r) => r.title === 'Dom Casmurro').need], ['pending', { desktop: false, zima: true }]);
  s.writeZima([s.zreq('z1', 'Ana', 'Dom Casmurro', { arrived: { workId: 'x', at: 1 } }), s.zreq('z2', 'Beto', 'Quincas Borba'), s.zreq('z3', 'Ana', 'Helena')]);
  list = await s.admin.refresh();
  assert.equal(list.find((r) => r.title === 'Dom Casmurro').status, 'done');
  assert.deepEqual(news, ['Helena'], 'só o que apareceu depois');
  assert.equal(s.admin.summary().pending, 3);
});

test('excluir: apaga as mensagens dos dois lados e manda o Zima tirar o pedido', async () => {
  const s = await setup();
  await s.tg.sendPrivateMessage('acervo_demo', formatRequestMessage({ title: 'Dom Casmurro', author: 'Machado de Assis' }));
  await s.tg.sendPrivateMessage('acervo_demo', formatRequestMessage({ title: 'Tex 12', kind: 'comic' }));
  s.writeZima([s.zreq('z1', 'Ana', 'Dom Casmurro')]);
  const list = await s.admin.refresh();
  await s.admin.remove(list.find((r) => r.title === 'Dom Casmurro').key);
  assert.deepEqual(s.admin.list().map((r) => r.title), ['Tex 12']);
  assert.deepEqual((await s.tg.searchRequests(REQUEST_TAG)).map((m) => m.text.split('\n')[0]), ['📚 Pedido no Alexandria: Tex 12']);
  assert.deepEqual(s.readAdmin().removed, ['z1']);
  // Enquanto o servidor não tira o pedido da lista dele, ele não volta a aparecer aqui
  assert.deepEqual((await s.admin.refresh()).map((r) => r.title), ['Tex 12']);
  // O servidor tirou: o Admin limpa a anotação
  s.writeZima([]);
  await s.admin.refresh();
  assert.deepEqual(s.readAdmin().removed, []);
});

test('uma fonte fora do ar não apaga o que já se sabia dela; desligado, a lista fica vazia e o Zima é avisado', async () => {
  const s = await setup();
  await s.tg.sendPrivateMessage('acervo_demo', formatRequestMessage({ title: 'Tex 12', kind: 'comic' }));
  s.writeZima([s.zreq('z1', 'Ana', 'Dom Casmurro')]);
  await s.admin.refresh();
  const real = s.tg.searchRequests.bind(s.tg);
  s.tg.searchRequests = async () => { throw new Error('sem rede'); };
  const list = await s.admin.refresh();
  assert.deepEqual(list.map((r) => r.title).sort(), ['Dom Casmurro', 'Tex 12']);
  assert.match(s.admin.summary().error, /sem rede/);
  s.tg.searchRequests = real;

  s.setEnabled(false);
  assert.deepEqual(await s.admin.refresh(), []);
  await s.admin.syncZima();
  assert.equal(s.readAdmin().enabled, false);

  // Sem a pasta do Zima configurada: só o Telegram
  const only = await setup({ zima: false });
  await only.tg.sendPrivateMessage('acervo_demo', formatRequestMessage({ title: 'Helena' }));
  assert.deepEqual((await only.admin.refresh()).map((r) => [r.title, r.need]), [['Helena', { desktop: true, zima: false }]]);
});
