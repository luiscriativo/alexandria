// Conectar ao Telegram sem internet: a biblioteca não avisa a falha (o connect() dela volta sem
// erro e sem conexão). O serviço tem de transformar isso num erro de rede e ficar pronto para a
// próxima tentativa; antes, o app parava em "Conectando" até ser fechado e aberto.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TelegramService } = require('../main/telegram');
const { friendlyError } = require('../main/errors');

const service = () => new TelegramService({ getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, appName: 'Teste', appVersion: '0' });
/** Um cliente da biblioteca, de mentira: `online` diz se a conexão abre. */
function fakeClient({ online, hang = false }) {
  const c = {
    connected: false, destroyed: 0,
    connect: () => (hang ? new Promise(() => {}) : Promise.resolve().then(() => { c.connected = online; return online ? undefined : false; })),
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 7, firstName: 'Ana' }),
    session: { save: () => 'sessao' },
    destroy: async () => { c.destroyed++; c.connected = false; },
  };
  return c;
}

test('sem internet: connect() falha com erro de rede em vez de esperar para sempre', async () => {
  const t = service();
  const dead = fakeClient({ online: false });
  t.client = dead;
  const states = [];
  t.on('status', (s) => states.push(s.state));
  await assert.rejects(t.connect(), (err) => { assert.match(friendlyError(err), /Sem conexão com a internet/); return true; });
  assert.deepEqual(states, ['connecting', 'error']);
  assert.equal(t.client, null, 'o cliente que não conectou é descartado');
  assert.equal(t.connecting, null, 'nada fica pendurado: a próxima chamada começa do zero');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dead.destroyed, 1, 'e é fechado de vez');
});

test('a internet voltou: a tentativa seguinte conecta', async () => {
  const t = service();
  t.client = fakeClient({ online: false });
  await assert.rejects(t.connect());
  t.client = fakeClient({ online: true }); // no app, um cliente novo é criado aqui
  const st = await t.connect();
  assert.equal(st.state, 'ready');
  assert.equal(st.user.name, 'Ana');
  assert.equal(st.error, null);
});

test('conexão que não responde: desiste no tempo limite', async () => {
  const t = service();
  t.connectTimeoutMs = 40;
  const stuck = fakeClient({ online: false, hang: true });
  t.client = stuck;
  const t0 = Date.now();
  await assert.rejects(t.connect(), { code: 'ENETUNREACH' });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(t.status.state, 'error');
  assert.equal(t.client, null);
});

test('já conectado e sem login: connect() não trata como falha de rede', async () => {
  const t = service();
  const c = fakeClient({ online: true });
  c.checkAuthorization = async () => false;
  t.client = c;
  assert.equal((await t.connect()).state, 'logged-out');
  // A biblioteca devolve false quando já está conectada: continua valendo a conexão aberta
  c.connect = async () => false;
  assert.equal((await t.connect()).state, 'logged-out');
  assert.equal(t.client, c);
});

test('a internet voltou com uma tentativa presa: ela é largada e a seguinte conecta na hora', async () => {
  const t = service();
  t.client = fakeClient({ online: false, hang: true });
  const states = [];
  t.on('status', (s) => states.push(s.state));
  const stuck = t.connect();
  stuck.catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.abandonConnect(), true);
  assert.equal(t.client, null, 'o cliente preso na rede antiga sai de cena');
  assert.equal(t.connecting, null, 'e a próxima chamada começa do zero');
  t.client = fakeClient({ online: true }); // no app, um cliente novo é criado aqui
  const st = await t.connect();
  assert.equal(st.state, 'ready');
  await assert.rejects(stuck, { code: 'ENETUNREACH' });
  assert.deepEqual(states, ['connecting', 'connecting', 'ready'], 'a tentativa largada não põe "erro" por cima da nova');
  assert.equal(t.status.state, 'ready');
  assert.equal(t.abandonConnect(), false, 'sem tentativa em andamento, não há o que largar');
});

test('a rede cai logo depois de abrir a conexão: desiste em vez de esperar para sempre', async () => {
  const t = service();
  t.loginCheckTimeoutMs = 40;
  const c = fakeClient({ online: true });
  c.checkAuthorization = () => new Promise(() => {});
  t.client = c;
  await assert.rejects(t.connect(), { code: 'ENETUNREACH' });
  assert.equal(t.status.state, 'error');
  assert.equal(t.client, null);
  assert.equal(t.connecting, null);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.destroyed, 1);
});
