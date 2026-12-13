// Google Books: o gratuito primeiro; a chave própria só quando ele recusa por limite.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { googleJson, testGoogle } = require('../main/metadata');

const fake = (answer) => { const calls = []; return { calls, fetch: async (url) => { calls.push(url); const s = answer(url); return { ok: s === 200, status: s, json: async () => ({ items: [] }) }; } }; };

test('sem chave nada muda; com chave, ela só entra depois de o gratuito recusar', async () => {
  let t = 1e12;
  const now = () => t;
  const ok = fake(() => 200);
  await googleJson('https://g/x?q=1', 'MINHA', null, ok.fetch, now);
  assert.deepEqual(ok.calls, ['https://g/x?q=1'], 'o gratuito respondeu: a chave não foi gasta');

  const none = fake(() => 429);
  await assert.rejects(() => googleJson('https://g/x?q=1', '', null, none.fetch, now), /HTTP 429/);
  assert.equal(none.calls.length, 1, 'sem chave: um pedido, o erro de sempre');

  const full = fake((url) => (url.includes('key=') ? 200 : 429));
  await googleJson('https://g/x?q=2', 'MINHA', null, full.fetch, now);
  assert.deepEqual(full.calls, ['https://g/x?q=2', 'https://g/x?q=2&key=MINHA']);
  await googleJson('https://g/x?q=3', 'MINHA', null, full.fetch, now);
  assert.equal(full.calls.length, 3, 'por meia hora vai direto com a chave, sem um pedido recusado antes');
  t += 31 * 60000;
  await googleJson('https://g/x?q=4', 'MINHA', null, full.fetch, now);
  assert.equal(full.calls.length, 5, 'depois tenta o gratuito de novo');
});

test('testar: diz como está o gratuito e se a chave vale', async () => {
  const both = await testGoogle('MINHA', { fetchImpl: fake(() => 200).fetch });
  assert.deepEqual([both.ok, /só é usada quando o gratuito acabar/.test(both.message)], [true, true]);
  const out = await testGoogle('MINHA', { fetchImpl: fake((u) => (u.includes('key=') ? 200 : 429)).fetch });
  assert.deepEqual([out.ok, /cota gratuita acabou.*chave vale.*usada agora/.test(out.message)], [true, true]);
  const bad = await testGoogle('ERRADA', { fetchImpl: fake((u) => (u.includes('key=') ? 400 : 200)).fetch });
  assert.deepEqual([bad.ok, /não aceitou a sua chave/.test(bad.message)], [false, true]);
  const nokey = await testGoogle('', { fetchImpl: fake(() => 429).fetch });
  assert.deepEqual([nokey.ok, /cota gratuita acabou/.test(nokey.message)], [false, true]);
});
