const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TelegramService } = require('../main/telegram');

const service = () => new TelegramService({ getConfig: () => ({}), saveSession: () => {}, appName: 'Teste', appVersion: '0' });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('capas: pedidos de mensagem que chegam juntos viram uma chamada só', async () => {
  const t = service();
  const calls = [];
  t._requireClient = () => ({ getMessages: async (_ch, { ids }) => { calls.push(ids); return ids.map((id) => ({ id })); } });
  t._requireChannel = () => ({});
  const msgs = await Promise.all([1, 2, 3, 2].map((id) => t.getMessage(id)));
  assert.deepEqual(msgs.map((m) => m.id), [1, 2, 3, 2]);
  assert.deepEqual(calls, [[1, 2, 3]]);
});

test('capas: no máximo 4 baixando ao mesmo tempo', async () => {
  const t = service();
  let active = 0;
  let peak = 0;
  t._download = async () => { active++; peak = Math.max(peak, active); await tick(5); active--; return Buffer.from('jpg'); };
  await Promise.all(Array.from({ length: 12 }, (_, i) => t.downloadImage(i)));
  assert.equal(peak, 4);
  assert.equal(t.imageSlots.free, 4);
});

test('capas: pausa longa do Telegram faz as próximas esperarem sem chamar o Telegram', async () => {
  const t = service();
  let calls = 0;
  t._download = async () => { calls++; throw Object.assign(new Error('A wait of 120 seconds is required'), { seconds: 120 }); };
  await assert.rejects(t.downloadImage(1), { code: 'FLOOD_PAUSE' });
  await assert.rejects(t.downloadImage(2), { code: 'FLOOD_PAUSE' });
  assert.equal(calls, 1);
  // Passada a pausa, volta a baixar
  t.floodUntil = Date.now() - 1;
  t._download = async () => Buffer.from('jpg');
  assert.equal(String(await t.downloadImage(3)), 'jpg');
  assert.equal(t.imageSlots.free, 4);
});
