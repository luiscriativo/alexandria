// Favoritos nos outros aparelhos da mesma conta (shared/main/favorites-sync.js), com o Telegram de
// mentira: dois "aparelhos" (dois perfis) na mesma conta. Como no app, cada aparelho tem também o
// progresso de leitura, que usa o mesmo canal.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { tmpDir } = require('../../scripts/test-tmp');
const { ProgressSync, PROGRESS_TITLE } = require('../main/progress-sync');
const { ProgressStore } = require('../main/progress-store');
const { FavoritesSync, FAVORITES_DOC } = require('../main/favorites-sync');
const { FavoritesStore } = require('../main/favorites-store');
const { FakeTelegramService } = require('../main/fake-telegram');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function folder(t, name) {
  const dir = tmpDir(`alx-fav-${name}-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function device(t, acc, name, opts = {}) {
  const profile = opts.profile || folder(t, name);
  const telegram = new FakeTelegramService({ dir: acc, getConfig: () => ({ apiId: 1, apiHash: 'x', session: opts.loggedOut ? '' : 's' }), saveSession: () => {}, latencyMs: 0 });
  await telegram.connect();
  if (!opts.loggedOut) await telegram.useChannel('1001');
  const waits = { pushMs: 60000, soonMs: opts.soonMs ?? 60000, pollMs: 600000, retryMs: 60000 };
  const progress = new ProgressStore(profile);
  const reading = new ProgressSync({ dir: profile, store: progress, telegram, ...waits });
  const store = new FavoritesStore(profile);
  const sync = new FavoritesSync({ dir: profile, store, telegram, channel: reading.channel, ...waits });
  const arrived = [];
  sync.on('favorites', (all) => arrived.push(all));
  t.after(async () => {
    for (const s of [reading, sync]) { s.stop(); if (s.running) await s.running.catch(() => {}); clearTimeout(s.saveTimer); clearTimeout(s.store.saveTimer); }
  });
  return { profile, telegram, progress, reading, store, sync, arrived, ids: () => Object.keys(store.all()).sort() };
}

const messages = (acc) => JSON.parse(fs.readFileSync(path.join(acc, 'channel-3', 'messages.json'), 'utf8'));
const doc = (acc, name = null) => {
  const m = messages(acc).find((x) => x.type === 'catalog' && (x.doc || null) === name);
  return m ? JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(acc, 'channel-3', m.file))).toString('utf8')) : null;
};
const channels = async (d) => (await d.telegram.listChannels()).filter((c) => c.title === PROGRESS_TITLE).length;

test('canal ainda não criado: o primeiro favorito cria o canal, e o outro aparelho o acha', async (t) => {
  const acc = folder(t, 'conta');
  const phone = await device(t, acc, 'celular');
  assert.equal((await phone.sync.sync()).status, 'idle'); // sem favoritos, nada é criado
  assert.equal(fs.existsSync(path.join(acc, 'channel-3')), false);

  phone.store.set('hq-1', true);
  assert.equal((await phone.sync.sync()).status, 'ok');
  assert.deepEqual(Object.keys(doc(acc, FAVORITES_DOC).favorites), ['hq-1']);
  assert.equal(fs.existsSync(path.join(acc, 'channel-2')), false); // não mexe no canal de "Minhas obras"

  const pc = await device(t, acc, 'pc');
  await pc.sync.sync();
  assert.deepEqual(pc.ids(), ['hq-1']);
  assert.equal(pc.arrived.length, 1);
  assert.equal(await channels(pc), 1);
});

test('canal já criado (quem já lia): é usado, e o progresso fica intacto', async (t) => {
  const acc = folder(t, 'conta');
  const phone = await device(t, acc, 'celular');
  phone.progress.update('hq-1', { page: 4, pages: 10, fraction: 0.5 });
  await phone.reading.sync();

  phone.store.set('livro-9', true);
  await phone.sync.sync();
  assert.equal(await channels(phone), 1);
  assert.equal(messages(acc).length, 2);
  assert.equal(doc(acc).progress['hq-1'].page, 4);
  assert.equal(doc(acc).favorites, undefined);

  // O aparelho na versão 0.10.0 só conhece o arquivo do progresso: grava o dele e os favoritos continuam
  const old = await device(t, acc, 'antigo');
  old.progress.update('hq-2', { page: 1, pages: 10, fraction: 0.2 });
  await old.reading.sync();
  assert.deepEqual(Object.keys(doc(acc).progress).sort(), ['hq-1', 'hq-2']);
  assert.deepEqual(Object.keys(doc(acc, FAVORITES_DOC).favorites), ['livro-9']);
});

test('ler e favoritar pela primeira vez ao mesmo tempo: um canal só', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a');
  let created = 0;
  for (const s of [a.reading, a.sync]) { const make = s.tg.createChannel; s.tg.createChannel = function (...x) { created++; return make.apply(this, x); }; }
  a.progress.update('hq-1', { page: 1, pages: 10, fraction: 0.2 });
  a.store.set('hq-1', true);
  await Promise.all([a.reading.sync(), a.sync.sync()]);
  assert.equal(created, 1);
  assert.equal(doc(acc).progress['hq-1'].page, 1);
  assert.ok(doc(acc, FAVORITES_DOC).favorites['hq-1']);
});

test('canal apagado no Telegram: é criado de novo com os favoritos deste aparelho', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a');
  a.store.set('hq-1', true);
  await a.sync.sync();
  fs.rmSync(path.join(acc, 'channel-3'), { recursive: true, force: true });
  assert.equal((await a.sync.sync()).status, 'ok');
  assert.deepEqual(Object.keys(doc(acc, FAVORITES_DOC).favorites), ['hq-1']);
});

test('sem conexão: fica no aparelho e sobe na próxima abertura; os dois lados se juntam', async (t) => {
  const acc = folder(t, 'conta');
  const profile = folder(t, 'perfil');
  const off = await device(t, acc, 'a', { profile, loggedOut: true });
  off.store.set('hq-1', true);
  assert.equal((await off.sync.sync()).status, 'off');
  off.store.flush();
  off.sync.flush();

  const pc = await device(t, acc, 'pc');
  pc.store.set('hq-2', true);
  await pc.sync.sync();

  const on = await device(t, acc, 'a', { profile });
  assert.deepEqual(on.ids(), ['hq-1']);
  await on.sync.sync();
  await pc.sync.sync();
  assert.deepEqual(on.ids(), ['hq-1', 'hq-2']);
  assert.deepEqual(pc.ids(), ['hq-1', 'hq-2']);
});

test('tirar dos favoritos vale no outro aparelho, e favoritar de novo traz de volta', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a');
  const b = await device(t, acc, 'b');
  a.store.set('hq-1', true);
  await a.sync.sync();
  await b.sync.sync();
  await sleep(5);
  b.store.set('hq-1', false);
  await b.sync.sync();
  await a.sync.sync();
  assert.deepEqual(a.ids(), []);

  a.store.set('hq-1', true);
  await a.sync.sync();
  await b.sync.sync();
  assert.deepEqual(b.ids(), ['hq-1']);
});

test('relógio adiantado no outro aparelho: o que a pessoa acabou de fazer aqui vale', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a');
  const later = Date.now() + 3600e3;
  a.store.replaceAll({ 'hq-1': { updatedAt: later } });
  a.store.set('hq-1', false);
  assert.ok(a.sync.s.removed['hq-1'] >= later);
  a.store.set('hq-1', true);
  assert.ok(a.store.all()['hq-1'].updatedAt > later);
  assert.equal(a.sync.s.removed['hq-1'], undefined);
});

test('favoritar grava sozinho, e várias seguidas viram uma gravação; repetir o pedido não muda nada', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a', { soonMs: 300 });
  let writes = 0;
  const write = a.sync.tg.writeCatalog;
  a.sync.tg.writeCatalog = function (...x) { writes++; return write.apply(this, x); };
  for (const id of ['hq-1', 'hq-2', 'hq-3']) a.store.set(id, true);
  const { changes } = a.sync;
  a.store.set('hq-1', true);
  a.store.set('', true);
  assert.equal(a.sync.changes, changes);
  const end = Date.now() + 8000;
  while ((a.sync.status !== 'ok' || a.sync.s.dirty) && Date.now() < end) await sleep(30);
  assert.equal(writes, 1);
  assert.equal(Object.keys(doc(acc, FAVORITES_DOC).favorites).length, 3);
});

test('favoritou e tirou antes de haver canal: não cria um canal à toa', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a');
  a.store.set('hq-1', true);
  a.store.set('hq-1', false);
  assert.equal((await a.sync.sync()).status, 'idle');
  assert.equal(fs.existsSync(path.join(acc, 'channel-3')), false);
});

test('série favorita: segue para o outro aparelho junto com as obras, e sai de lá também', async (t) => {
  const acc = folder(t, 'conta');
  const a = await device(t, acc, 'a');
  const b = await device(t, acc, 'b');
  a.store.set('serie:tex', true);
  a.store.set('hq-1', true);
  await a.sync.sync();
  await b.sync.sync();
  assert.deepEqual(b.ids(), ['hq-1', 'serie:tex']);
  await sleep(5);
  b.store.set('serie:tex', false);
  await b.sync.sync();
  await a.sync.sync();
  assert.deepEqual(a.ids(), ['hq-1']);
});
