const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CatalogManager } = require('../src/main/catalog-manager');
const { ProgressStore, NotesStore } = require('../src/main/progress-store');
const { Downloads, safeName } = require('../src/main/downloads');
const { serializeCatalog } = require('../src/main/shared/catalog');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pergamus-player-'));
const now = new Date().toISOString();
const catalog = (titles) => ({ schemaVersion: 1, revision: 1, updatedAt: now, courses: titles.map((t, i) => ({ id: `c${i}`, title: t, addedAt: now, updatedAt: now, modules: [] })) });

function fakeTelegram() {
  return {
    remote: { data: serializeCatalog(catalog(['Pão'])), messageId: 9, editDate: 100 },
    downloads: 0,
    offline: false,
    async readCatalog() { if (this.offline) throw new Error('getaddrinfo ENOTFOUND'); this.downloads++; return this.remote; },
    async catalogStamp() { if (this.offline) throw new Error('getaddrinfo ENOTFOUND'); return this.remote?.editDate ?? null; },
  };
}

test('primeira carga baixa o catálogo (gzip) e guarda uma cópia', async () => {
  const dir = tmp();
  const tg = fakeTelegram();
  const m = new CatalogManager({ dir, telegram: tg, getChannelId: () => '1' });
  const st = await m.refresh();
  assert.equal(st.status, 'ready');
  assert.equal(st.catalog.courses[0].title, 'Pão');
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'catalog-cache.json'), 'utf8'));
  assert.equal(cache.channelId, '1');
  assert.ok(cache.data.length > 10);
});

test('sem mudança no canal não baixa de novo; com mudança avisa a novidade', async () => {
  const tg = fakeTelegram();
  const m = new CatalogManager({ dir: tmp(), telegram: tg, getChannelId: () => '1' });
  await m.refresh();
  await m.refresh();
  assert.equal(tg.downloads, 1);
  let updated = 0;
  m.on('updated', () => { updated++; });
  tg.remote = { data: serializeCatalog(catalog(['Pão', 'Violão'])), messageId: 9, editDate: 200 };
  const st = await m.refresh();
  assert.equal(st.catalog.courses.length, 2);
  assert.equal(updated, 1);
});

test('sem internet: abre com a cópia salva e mostra o aviso; cópia de outro canal não vale', async () => {
  const dir = tmp();
  const tg = fakeTelegram();
  await new CatalogManager({ dir, telegram: tg, getChannelId: () => '1' }).refresh();
  tg.offline = true;
  const m = new CatalogManager({ dir, telegram: tg, getChannelId: () => '1' });
  assert.equal(m.loadCached(), true);
  const st = await m.refresh({ force: true });
  assert.equal(st.status, 'ready');
  assert.match(st.error, /internet/);
  assert.equal(new CatalogManager({ dir, telegram: tg, getChannelId: () => '2' }).loadCached(), false);
});

test('canal sem catálogo publicado', async () => {
  const tg = fakeTelegram();
  tg.remote = null;
  const st = await new CatalogManager({ dir: tmp(), telegram: tg, getChannelId: () => '1' }).refresh();
  assert.equal(st.status, 'no-catalog');
});

test('progresso: posição do vídeo, aula concluída e em lote; tudo volta do disco', () => {
  const dir = tmp();
  const p = new ProgressStore(dir);
  const r = p.media('i1', 'l1', 300.7, 3600);
  assert.equal(r.media.position, 300);
  assert.equal(r.lesson.done, false);
  assert.ok(r.lesson.updatedAt > 0, 'mexer no vídeo conta como estudar a aula');
  p.setDone('l1', true);
  p.setDoneMany(['l2', 'l3', '', 5], true);
  p.media('i1', 'l1', 3590, 3600);
  p.flush();
  const back = new ProgressStore(dir).all();
  assert.equal(back.l1.done, true, 'continua concluída');
  assert.equal(back['m:i1'].watched, true);
  assert.equal(back['m:i1'].position, 0);
  assert.equal(back.l3.done, true);
  assert.ok(back.l3.updatedAt > back.l2.updatedAt, 'em lote mantém a ordem');
  assert.equal(p.media('', 'x', 1, 2), null);
});

test('anotações: salvam, apagam quando vazias e voltam do disco', () => {
  const dir = tmp();
  const n = new NotesStore(dir);
  n.set('l1', 'Revisar a parte 2');
  n.set('l2', 'apagar');
  n.set('l2', '   ');
  n.flush();
  assert.deepEqual(Object.keys(new NotesStore(dir).all()), ['l1']);
});

test('arquivos: baixa em pedaços com progresso, reaproveita e nomes seguros', async () => {
  const dir = tmp();
  const content = Buffer.alloc(1300 * 1024, 7);
  let fetches = 0;
  const telegram = {
    async videoSource() {
      return { size: content.length, mimeType: 'application/zip', fetchChunk: async (o, l) => { fetches++; return content.subarray(o, o + l); } };
    },
  };
  const d = new Downloads({ dir, telegram });
  const events = [];
  d.on('progress', (e) => events.push(e));
  const file = { messageId: 42, size: content.length, name: 'código: final?.zip' };
  const [a, b] = await Promise.all([d.ensure(file), d.ensure(file)]);
  assert.equal(a, b, 'dois cliques, um download só');
  assert.ok(a.endsWith('42-código_ final_.zip'));
  assert.deepEqual(fs.readFileSync(a), content);
  assert.ok(events.at(-1).finished);
  const before = fetches;
  await d.ensure(file);
  assert.equal(fetches, before, 'já baixado não baixa de novo');
  assert.equal(d.isReady(file), true);
  assert.ok(d.size() >= content.length);
  d.clear();
  assert.equal(d.isReady(file), false);
  assert.equal(safeName('a/b\\c'), 'a_b_c');
});

test('arquivos: cancelar no meio não deixa arquivo pela metade', async () => {
  const dir = tmp();
  const telegram = { async videoSource() { return { size: 5 * 1024 * 1024, mimeType: 'x', fetchChunk: async (o, l) => { await new Promise((r) => setTimeout(r, 30)); return Buffer.alloc(l); } }; } };
  const d = new Downloads({ dir, telegram });
  const file = { messageId: 1, size: 5 * 1024 * 1024, name: 'grande.bin' };
  const p = d.ensure(file);
  setTimeout(() => d.cancel(1), 50);
  await assert.rejects(p);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.readdirSync(dir).length, 0);
});
