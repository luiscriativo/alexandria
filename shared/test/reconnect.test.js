// A conexão que se refaz sozinha (shared/main/reconnect.js): quem abre o app sem internet não
// precisa fechar e abrir de novo quando ela volta.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Reconnector } = require('../main/reconnect');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('não aconteceu a tempo'); await sleep(5); }
}

/** Um Telegram de mentira: `offline` faz toda tentativa falhar; `hang` a deixa presa até ser largada. */
function fakeTelegram() {
  const tg = {
    status: { state: 'idle' }, connecting: null, offline: true, hang: false, attempts: 0, abandoned: 0, abort: null,
    connect() {
      if (tg.connecting) return tg.connecting;
      tg.attempts++;
      const p = (async () => {
        tg.status = { state: 'connecting' };
        if (tg.hang) await new Promise((_, reject) => { tg.abort = () => reject(new Error('sem rede')); });
        await sleep(5);
        if (tg.offline) { tg.status = { state: 'error' }; throw new Error('sem rede'); }
        tg.status = { state: 'ready' };
        return tg.status;
      })().finally(() => { if (tg.connecting === p) tg.connecting = null; });
      tg.connecting = p;
      return p;
    },
    abandonConnect() {
      if (!tg.abort) return false;
      const abort = tg.abort;
      tg.abort = null;
      tg.connecting = null;
      tg.abandoned++;
      abort();
      return true;
    },
  };
  return tg;
}

function setup(t, { steps = [20], afterReady } = {}) {
  const tg = fakeTelegram();
  const seen = { channel: false, fails: 0 };
  const link = new Reconnector({
    telegram: tg, steps,
    afterReady: afterReady || (async () => { seen.channel = true; }),
    settled: () => tg.status.state === 'ready' && seen.channel,
    onFail: () => { seen.fails++; },
  });
  t.after(() => link.stop());
  return { tg, link, seen };
}

test('aberto sem internet: tenta de novo sozinho, logo e depois mais espaçado, até conectar', async (t) => {
  const { tg, link, seen } = setup(t, { steps: [10, 30, 400] });
  assert.equal(await link.ensure(), false);
  assert.equal(seen.fails, 1, 'as telas são avisadas da falha');
  await until(() => tg.attempts >= 3); // as duas primeiras esperas são curtas
  await sleep(120);
  assert.equal(tg.attempts, 3, 'a terceira espera é a longa');

  tg.offline = false; // ninguém avisa: a próxima tentativa conecta
  await until(() => tg.status.state === 'ready' && seen.channel, 3000);
  const after = tg.attempts;
  await sleep(60);
  assert.equal(tg.attempts, after, 'conectado, para de tentar');
  assert.equal(link.fails, 0, 'e a próxima queda recomeça pelas esperas curtas');
});

test('a internet voltou com uma tentativa presa na rede antiga: larga e conecta na hora', async (t) => {
  const { tg, link, seen } = setup(t, { steps: [20] });
  tg.hang = true;
  const first = link.ensure();
  await sleep(15);
  assert.equal(tg.status.state, 'connecting');

  tg.hang = false;
  tg.offline = false;
  const t0 = Date.now();
  assert.equal(link.wake({ online: true }), false);
  await until(() => tg.status.state === 'ready' && seen.channel);
  assert.ok(Date.now() - t0 < 500, 'não espera o tempo limite da tentativa presa');
  assert.equal(await first, false);
  assert.equal(tg.abandoned, 1);
  assert.equal(tg.attempts, 2);
  await sleep(80);
  assert.equal(tg.attempts, 2, 'a tentativa largada não marca outra para depois');
});

test('sem conexão, entre duas tentativas: a internet voltar (ou a janela voltar) tenta agora', async (t) => {
  const { tg, link, seen } = setup(t, { steps: [60 * 1000] });
  await link.ensure();
  assert.equal(tg.attempts, 1);
  tg.offline = false;
  link.wake({ online: true });
  await until(() => tg.status.state === 'ready' && seen.channel);
  assert.equal(tg.attempts, 2);
});

test('voltar para a janela com uma tentativa em andamento não começa outra', async (t) => {
  const { tg, link } = setup(t, { steps: [60 * 1000] });
  tg.hang = true;
  const first = link.ensure();
  await sleep(10);
  link.wake();
  link.wake();
  assert.equal(tg.attempts, 1);
  assert.equal(tg.abandoned, 0, 'só a volta da internet larga a tentativa');
  tg.abort();
  assert.equal(await first, false);
});

test('sem login: voltar para a janela não mexe na conexão (não é falta de rede)', async (t) => {
  const { tg, link } = setup(t);
  for (const state of ['logged-out', 'no-credentials']) {
    tg.status = { state };
    assert.equal(link.wake(), false);
    assert.equal(link.wake({ online: true }), false);
  }
  assert.equal(tg.attempts, 0);
});

test('conta pronta mas o canal não abriu: tenta de novo até abrir', async (t) => {
  let tries = 0;
  const opened = { ok: false };
  const tg = fakeTelegram();
  tg.offline = false;
  const link = new Reconnector({
    telegram: tg, steps: [60 * 1000],
    afterReady: async () => { if (++tries === 1) throw new Error('o canal não respondeu'); opened.ok = true; },
    settled: () => tg.status.state === 'ready' && opened.ok,
  });
  t.after(() => link.stop());
  assert.equal(await link.ensure(), false);
  assert.equal(tg.status.state, 'ready');
  assert.equal(link.wake(), false); // a janela voltou para a frente
  await until(() => opened.ok);
  assert.equal(link.wake(), true, 'com tudo no lugar, não há o que refazer');
  const n = tg.attempts;
  link.wake({ online: true });
  assert.equal(tg.attempts, n);
});

test('o canal está abrindo: voltar para a janela não abre duas vezes; parado há muito tempo, tenta de novo', async (t) => {
  let opens = 0;
  let finish = null;
  const opened = { ok: false };
  const tg = fakeTelegram();
  tg.offline = false;
  const link = new Reconnector({
    telegram: tg, steps: [60 * 1000], openPatienceMs: 60,
    afterReady: () => { opens++; return opens === 1 ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve().then(() => { opened.ok = true; }); },
    settled: () => tg.status.state === 'ready' && opened.ok,
  });
  t.after(() => link.stop());
  const first = link.ensure();
  await until(() => opens === 1);
  link.wake(); // a janela ganhou o foco logo ao abrir o app
  link.wake();
  assert.equal(link.ensure(), first, 'pedidos juntos esperam a mesma tentativa');
  await sleep(20);
  assert.equal(opens, 1);

  await sleep(80); // o canal não respondeu (a rede caiu no meio): a próxima volta à janela tenta de novo
  link.wake();
  await until(() => opened.ok);
  assert.equal(opens, 2);
  finish();
  assert.equal(await first, true);
  assert.equal(link.wake(), true);
});
