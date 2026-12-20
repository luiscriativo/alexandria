// Pedidos de obras no visualizador do servidor: ficam na pasta pedidos/ da biblioteca, só ligam
// quando o Admin de desktop diz que está olhando, e cada usuário vê os seus.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { ReaderRequests } = require('../src/main/requests');
const { ServerCore } = require('../src/main/server-core');
const { Auth } = require('../src/main/auth');
const { WebServer } = require('../src/main/http-server');

const ANA = { id: 'aaaa', name: 'Ana' };
const BETO = { id: 'bbbb', name: 'Beto' };

function setup({ ready = true } = {}) {
  const lib = tmpDir('alexandria-pedidos-hd-');
  const works = [];
  let now = Date.UTC(2026, 11, 20);
  const rq = new ReaderRequests({ libraryDir: lib, isReady: () => ready, getWorks: () => works, search: async (q) => ({ results: [{ title: q }], error: null }), now: () => now });
  const admin = (data) => { fs.mkdirSync(path.join(lib, 'pedidos'), { recursive: true }); fs.writeFileSync(path.join(lib, 'pedidos', 'admin.json'), JSON.stringify(data)); };
  const file = () => JSON.parse(fs.readFileSync(path.join(lib, 'pedidos', 'pedidos.json'), 'utf8'));
  return { lib, rq, works, admin, file, tick: (ms) => { now += ms; } };
}

test('só liga quando o Admin diz que está olhando; cada usuário tem os seus pedidos', () => {
  const s = setup();
  assert.deepEqual(s.rq.state(ANA), { ok: true, enabled: false, to: '', list: [], removed: [] });
  assert.throws(() => s.rq.send({ title: 'Dom Casmurro' }, ANA), /não estão ligados/);
  s.admin({ enabled: true, removed: [] });
  assert.equal(s.rq.state(ANA).enabled, true);

  const st = s.rq.send({ kind: 'book', title: 'Dom Casmurro', author: 'Machado de Assis', year: 1899, thumb: 'data:image/png;base64,AAAA' }, ANA);
  assert.deepEqual(st.list.map((r) => [r.title, r.thumb, r.arrived]), [['Dom Casmurro', 'data:image/png;base64,AAAA', null]]);
  assert.throws(() => s.rq.send({ title: 'DOM CASMURRO', author: 'J. Machado de Assis' }, ANA), /já pediu/);
  s.rq.send({ title: 'Dom Casmurro', author: 'Machado de Assis' }, BETO); // outra pessoa pode pedir a mesma obra
  s.rq.send({ title: 'Tex 12', kind: 'comic' }, BETO);
  assert.deepEqual(s.rq.state(ANA).list.map((r) => r.title), ['Dom Casmurro']);
  assert.deepEqual(s.rq.state(BETO).list.map((r) => r.title), ['Dom Casmurro', 'Tex 12']);
  assert.deepEqual(s.file().requests.map((r) => [r.user.name, r.title]), [['Ana', 'Dom Casmurro'], ['Beto', 'Dom Casmurro'], ['Beto', 'Tex 12']]);
  assert.equal(s.rq.state().list.length, 0, 'o administrador tem a lista dele');

  s.rq.cancel(s.rq.state(BETO).list[1].key, BETO);
  assert.deepEqual(s.rq.state(BETO).list.map((r) => r.title), ['Dom Casmurro']);
  s.rq.forgetUser('bbbb');
  assert.deepEqual(s.file().requests.map((r) => r.user.name), ['Ana']);
});

test('a obra entrou no HD: o pedido vira "chegou"; excluído pelo Admin: sai e a pessoa é avisada uma vez', () => {
  const s = setup();
  s.admin({ enabled: true, removed: [] });
  s.rq.send({ title: 'Dom Casmurro', author: 'Machado de Assis' }, ANA);
  s.rq.send({ title: 'Quincas Borba' }, ANA);
  s.works.push({ id: 'w1', title: 'Dom Casmurro', authors: ['Machado de Assis'], file: 'w1' });
  assert.throws(() => s.rq.send({ title: 'Dom Casmurro', author: 'Machado de Assis' }, BETO), /já está no acervo/);
  let st = s.rq.state(ANA);
  assert.deepEqual(st.list.map((r) => [r.title, r.arrived?.workId || null, r.notified]), [['Dom Casmurro', 'w1', false], ['Quincas Borba', null, false]]);
  assert.equal(s.file().requests[0].arrived.workId, 'w1', 'o Admin lê no arquivo que chegou');
  assert.equal(s.rq.markNotified([st.list[0].key], ANA).list[0].notified, true);

  const id = s.file().requests.find((r) => r.title === 'Quincas Borba').id;
  s.admin({ enabled: true, removed: [id] });
  assert.deepEqual(s.rq.state(BETO).removed, [], 'o aviso é só para quem pediu');
  st = s.rq.state(ANA);
  assert.deepEqual(st.removed.map((r) => r.title), ['Quincas Borba']);
  assert.deepEqual(st.list.map((r) => r.title), ['Dom Casmurro']);
  assert.deepEqual(s.rq.state(ANA).removed, [], 'não avisa de novo');

  s.tick(8 * 24 * 3600 * 1000);
  assert.deepEqual(s.rq.state(ANA).list, [], 'o que chegou sai da lista uma semana depois');
});

test('pelo servidor: um usuário do visualizador pede, e só vê os pedidos dele', async (t) => {
  const configDir = tmpDir('alexandria-pedidos-cfg-');
  const libraryDir = tmpDir('alexandria-pedidos-lib-');
  const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir, manageTmp: false, volume: { inContainer: false } });
  core.init();
  const auth = new Auth({ file: path.join(configDir, 'auth.json') });
  const web = new WebServer({ core, auth, webDir: path.join(__dirname, '..', 'src', 'web'), port: 0, host: '127.0.0.1' });
  core.start();
  await web.start();
  t.after(async () => { core.shutdown(); await web.stop(); });
  const post = async (url, body, cookie) => {
    const res = await fetch(`http://127.0.0.1:${web.port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body || {}) });
    return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], body: await res.json() };
  };
  const admin = (await post('/api/auth/setup', { password: 'biblioteca-de-teste' })).cookie;
  await post('/api/rpc/library:init', { args: [{}] }, admin);
  const added = await post('/api/auth/user-add', { name: 'Ana', password: 'senha-da-ana-123' }, admin);
  const ana = (await post('/api/auth/login', { user: 'Ana', password: 'senha-da-ana-123' })).cookie;

  let info = (await post('/api/rpc/reader:requests:info', { args: [] }, ana)).body;
  assert.equal(info.enabled, false, 'o Admin de desktop ainda não ligou os pedidos');
  fs.mkdirSync(path.join(libraryDir, 'pedidos'), { recursive: true });
  fs.writeFileSync(path.join(libraryDir, 'pedidos', 'admin.json'), JSON.stringify({ enabled: true, removed: [] }));
  const sent = (await post('/api/rpc/reader:requests:send', { args: [{ title: 'Dom Casmurro', author: 'Machado de Assis', kind: 'book' }] }, ana)).body;
  assert.deepEqual([sent.ok, sent.list.length], [true, 1]);
  assert.match((await post('/api/rpc/reader:requests:send', { args: [{ title: 'Dom Casmurro', author: 'Machado de Assis' }] }, ana)).body.error, /já pediu/);
  const saved = JSON.parse(fs.readFileSync(path.join(libraryDir, 'pedidos', 'pedidos.json'), 'utf8')).requests;
  assert.deepEqual(saved.map((r) => [r.user.name, r.user.id, r.title]), [['Ana', added.body.user.id, 'Dom Casmurro']]);
  info = (await post('/api/rpc/reader:requests:info', { args: [] }, admin)).body;
  assert.deepEqual([info.enabled, info.list.length], [true, 0]);
  assert.equal((await post('/api/rpc/reader:requests:info', { args: [] })).status, 401);

  await post('/api/auth/user-remove', { id: added.body.user.id }, admin);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(libraryDir, 'pedidos', 'pedidos.json'), 'utf8')).requests, [], 'usuário removido: os pedidos dele saem junto');
});
