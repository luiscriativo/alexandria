// Usuários do visualizador: o administrador cadastra pessoas com nome e senha; elas entram só
// para ler (/ler/), não alcançam o Gerenciar e cada uma tem o próprio progresso de leitura.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { ServerCore } = require('../src/main/server-core');
const { Auth } = require('../src/main/auth');
const { WebServer } = require('../src/main/http-server');

const SENHA = 'biblioteca-de-teste';
const SENHA_ANA = 'senha-da-ana-123';
const WEB = path.join(__dirname, '..', 'src', 'web');

async function boot(t) {
  const configDir = tmpDir('alexandria-usr-cfg-');
  const libraryDir = tmpDir('alexandria-usr-hd-');
  const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir, manageTmp: false, volume: { inContainer: false } });
  core.init();
  const auth = new Auth({ file: path.join(configDir, 'auth.json') });
  const web = new WebServer({ core, auth, webDir: WEB, port: 0, host: '127.0.0.1' });
  core.start();
  await web.start();
  t.after(async () => { core.shutdown(); await web.stop(); });
  const base = `http://127.0.0.1:${web.port}`;
  const post = async (url, body, cookie) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body || {}) });
    return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], body: await res.json() };
  };
  const get = (url, cookie) => fetch(base + url, { headers: cookie ? { Cookie: cookie } : {} });
  const admin = (await post('/api/auth/setup', { password: SENHA })).cookie;
  const rpc = async (cookie, channel, ...args) => post(`/api/rpc/${channel}`, { args }, cookie);
  return { core, auth, base, post, get, admin, rpc, configDir };
}

test('contas: cadastrar, nomes repetidos, senha curta, entrar com nome e senha e nunca guardar a senha', async () => {
  const file = path.join(tmpDir('alexandria-usr-'), 'auth.json');
  const auth = new Auth({ file });
  const adminToken = await auth.setup(SENHA);
  assert.equal(auth.hasUsers(), false);
  await assert.rejects(auth.addUser('A', SENHA_ANA), /pelo menos 2/);
  await assert.rejects(auth.addUser('Ana', 'curta'), /pelo menos 8/);
  const ana = await auth.addUser('  Ana   Maria ', SENHA_ANA);
  assert.equal(ana.name, 'Ana Maria');
  await assert.rejects(auth.addUser('ana maria', 'outra-senha-123'), /Já existe/);
  assert.equal(auth.hasUsers(), true);
  assert.equal(fs.readFileSync(file, 'utf8').includes(SENHA_ANA), false, 'a senha do usuário não aparece no arquivo');

  await assert.rejects(auth.login('errada-errada', {}, 'Ana Maria'), /Usuário ou senha incorretos/);
  await assert.rejects(auth.login(SENHA_ANA, {}, 'Ninguém'), /Usuário ou senha incorretos/);
  await assert.rejects(auth.login(SENHA, {}, 'Ana Maria'), /Usuário ou senha incorretos/, 'a senha do administrador não serve para um usuário');
  await assert.rejects(auth.login(SENHA_ANA), /Senha incorreta/, 'a senha de um usuário não entra como administrador');
  const token = await auth.login(SENHA_ANA, {}, 'ANA MARIA');
  assert.deepEqual(auth.who(token), { admin: false, userId: ana.id, name: 'Ana Maria' });
  assert.deepEqual(auth.who(adminToken), { admin: true });
  assert.deepEqual(auth.users().map((u) => [u.name, u.sessions]), [['Ana Maria', 1]]);
  assert.equal(auth.sessionCount(), 1, 'a conta de sessões do administrador não inclui as dos usuários');

  // "Sair dos outros navegadores" e trocar a senha do administrador não derrubam os usuários
  auth.logoutAll(adminToken);
  assert.equal(auth.check(token), true);
  // Outro processo (servidor reiniciado) reconhece o usuário e a sessão dele
  assert.equal(new Auth({ file }).who(token).name, 'Ana Maria');

  // Senha nova dada pelo administrador: a sessão antiga cai, a senha antiga não vale mais
  await auth.setUserPassword(ana.id, 'senha-nova-da-ana');
  assert.equal(auth.check(token), false);
  await assert.rejects(auth.login(SENHA_ANA, {}, 'Ana Maria'), /incorretos/);
  const again = await auth.login('senha-nova-da-ana', {}, 'Ana Maria');
  auth.removeUser(ana.id);
  assert.equal(auth.check(again), false, 'usuário removido: a sessão não vale mais');
  await assert.rejects(auth.login('senha-nova-da-ana', {}, 'Ana Maria'), /incorretos/);
  assert.throws(() => auth.removeUser(ana.id), /não existe mais/);

  // Esqueci a senha (do administrador): os usuários continuam cadastrados
  await auth.addUser('Beto', SENHA_ANA);
  auth.reset();
  assert.equal(auth.needsSetup(), true);
  assert.deepEqual(auth.users().map((u) => u.name), ['Beto']);
});

test('pelo servidor: só o administrador cadastra; o usuário entra, lê e não alcança o Gerenciar', async (t) => {
  const s = await boot(t);
  let st = await (await s.get('/api/auth/state')).json();
  assert.equal(st.hasUsers, false);

  assert.equal((await s.post('/api/auth/user-add', { name: 'Ana', password: SENHA_ANA })).status, 401, 'sem sessão não cadastra');
  const added = await s.post('/api/auth/user-add', { name: 'Ana', password: SENHA_ANA }, s.admin);
  assert.equal(added.body.ok, true);
  assert.deepEqual(added.body.users.map((u) => u.name), ['Ana']);
  assert.equal(JSON.stringify(added.body).includes('hash'), false, 'a lista não traz nada da senha');
  assert.match((await s.post('/api/auth/user-add', { name: 'ana', password: SENHA_ANA }, s.admin)).body.error, /Já existe/);
  st = await (await s.get('/api/auth/state')).json();
  assert.equal(st.hasUsers, true);

  const bad = await s.post('/api/auth/login', { user: 'Ana', password: 'errada-errada' });
  assert.deepEqual([bad.body.ok, bad.body.code], [false, 'WRONG_PASSWORD']);
  const login = await s.post('/api/auth/login', { user: 'Ana', password: SENHA_ANA });
  assert.deepEqual([login.body.ok, login.body.role], [true, 'user']);
  const ana = login.cookie;
  st = await (await s.get('/api/auth/state', ana)).json();
  assert.deepEqual([st.authenticated, st.role, st.user], [true, 'user', 'Ana']);
  st = await (await s.get('/api/auth/state', s.admin)).json();
  assert.deepEqual([st.role, st.user], ['admin', null]);

  // O que as telas de leitura usam responde
  assert.equal((await s.rpc(ana, 'app:info')).body.version, '9.9.9');
  assert.equal((await s.rpc(ana, 'reader:catalog')).status, 200);
  assert.equal((await s.rpc(ana, 'reader:book:assets')).body.ok, true);
  assert.equal((await s.get('/ler/', ana)).status, 200);
  // O resto é só do administrador
  for (const channel of ['settings:get', 'library:init', 'library:status', 'channel:bring', 'diag:run', 'preview:close']) {
    const r = await s.rpc(ana, channel);
    assert.deepEqual([r.status, r.body.code], [403, 'FORBIDDEN'], channel);
  }
  for (const action of ['users', 'user-add', 'user-remove', 'user-password', 'change', 'logout-all', 'sessions']) {
    assert.equal((await s.post(`/api/auth/${action}`, { name: 'Outro', password: SENHA_ANA, id: 'x' }, ana)).status, 403, action);
  }
  const up = await fetch(`${s.base}/api/upload?path=x.cbz`, { method: 'PUT', headers: { Cookie: ana, 'X-Alexandria': '1' }, body: 'abc' });
  assert.equal(up.status, 403, 'um usuário não envia arquivos');
  assert.deepEqual((await s.post('/api/auth/users', {}, s.admin)).body.users.map((u) => [u.name, u.sessions]), [['Ana', 1]]);

  // Remover: a sessão cai na hora
  const id = added.body.user.id;
  assert.equal((await s.post('/api/auth/user-remove', { id }, s.admin)).body.ok, true);
  assert.equal((await s.rpc(ana, 'reader:catalog')).status, 401);
  assert.equal((await (await s.get('/api/auth/state')).json()).hasUsers, false);
});

test('avisos: o usuário recebe só os do acervo; os do Gerenciar ficam com o administrador', async (t) => {
  const s = await boot(t);
  await s.post('/api/auth/user-add', { name: 'Ana', password: SENHA_ANA }, s.admin);
  const ana = (await s.post('/api/auth/login', { user: 'Ana', password: SENHA_ANA })).cookie;
  const listen = async (cookie) => {
    const ac = new AbortController();
    const res = await fetch(`${s.base}/api/events`, { headers: { Cookie: cookie }, signal: ac.signal });
    const seen = [];
    (async () => { try { const dec = new TextDecoder(); for await (const chunk of res.body) for (const m of dec.decode(chunk).matchAll(/data: (.*)\n/g)) seen.push(JSON.parse(m[1]).channel); } catch { /* fechado pelo teste */ } })();
    return { seen, stop: () => ac.abort() };
  };
  const a = await listen(s.admin);
  const u = await listen(ana);
  await new Promise((r) => setTimeout(r, 100));
  s.core.send('toast', { kind: 'info', message: 'recado do Gerenciar' });
  s.core.send('channel:state', { remote: [] });
  s.core.send('catalog:reload', null);
  await new Promise((r) => setTimeout(r, 200));
  a.stop(); u.stop();
  assert.deepEqual(a.seen, ['toast', 'channel:state', 'catalog:reload']);
  assert.deepEqual(u.seen, ['catalog:reload']);
});

test('progresso de leitura: cada pessoa tem o seu, e o do usuário removido é apagado', async (t) => {
  const s = await boot(t);
  await s.rpc(s.admin, 'library:init', {});
  const ana = await s.post('/api/auth/user-add', { name: 'Ana', password: SENHA_ANA }, s.admin);
  await s.post('/api/auth/user-add', { name: 'Beto', password: SENHA_ANA }, s.admin);
  const anaCookie = (await s.post('/api/auth/login', { user: 'Ana', password: SENHA_ANA })).cookie;
  const betoCookie = (await s.post('/api/auth/login', { user: 'Beto', password: SENHA_ANA })).cookie;

  await s.rpc(s.admin, 'reader:progress:update', 'obra-1', { page: 3, total: 10 });
  await s.rpc(anaCookie, 'reader:progress:update', 'obra-1', { page: 7, total: 10 });
  await s.rpc(anaCookie, 'reader:progress:finished', 'obra-2', true);
  const all = async (cookie) => (await s.rpc(cookie, 'reader:progress:all')).body;
  assert.equal((await all(s.admin))['obra-1'].page, 3);
  assert.equal((await all(anaCookie))['obra-1'].page, 7);
  assert.equal((await all(anaCookie))['obra-2'].finished, true);
  assert.equal((await all(s.admin))['obra-2'], undefined);
  assert.deepEqual(await all(betoCookie), {});

  s.core.reading.flush();
  const files = () => fs.readdirSync(s.configDir).filter((n) => n.startsWith('leitura-')).sort();
  assert.equal(files().length, 2, 'um arquivo do administrador e um da Ana');
  assert.ok(files().some((n) => n.endsWith(`-${ana.body.user.id}.json`)));
  await s.post('/api/auth/user-remove', { id: ana.body.user.id }, s.admin);
  assert.equal(files().length, 1);
  assert.equal((await all(s.admin))['obra-1'].page, 3, 'o do administrador continua');
});

test('favoritos: cada pessoa tem os seus, ficam no servidor e saem com o usuário', async (t) => {
  const s = await boot(t);
  await s.rpc(s.admin, 'library:init', {});
  const ana = await s.post('/api/auth/user-add', { name: 'Ana', password: SENHA_ANA }, s.admin);
  const anaCookie = (await s.post('/api/auth/login', { user: 'Ana', password: SENHA_ANA })).cookie;
  const ids = async (cookie) => Object.keys((await s.rpc(cookie, 'reader:favorites:all')).body).sort();
  assert.deepEqual(await ids(s.admin), []);

  await s.rpc(s.admin, 'reader:favorites:set', 'obra-1', true);
  await s.rpc(anaCookie, 'reader:favorites:set', 'obra-1', true);
  const r = await s.rpc(anaCookie, 'reader:favorites:set', 'obra-2', true);
  assert.deepEqual(Object.keys(r.body).sort(), ['obra-1', 'obra-2']);
  await s.rpc(anaCookie, 'reader:favorites:set', 'obra-1', false);
  assert.deepEqual(await ids(anaCookie), ['obra-2']);
  assert.deepEqual(await ids(s.admin), ['obra-1']);
  assert.notEqual((await s.post('/api/rpc/reader:favorites:all', { args: [] })).status, 200, 'sem entrar, nada');

  s.core.reading.flush();
  const files = () => fs.readdirSync(s.configDir).filter((n) => n.startsWith('favoritos-'));
  assert.equal(files().length, 2);
  await s.post('/api/auth/user-remove', { id: ana.body.user.id }, s.admin);
  assert.equal(files().length, 1);
  assert.deepEqual(await ids(s.admin), ['obra-1']);
});
