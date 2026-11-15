const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { CatalogManager } = require('../src/main/catalog-manager');
const { ProgressStore } = require('../src/main/progress-store');
const { ReadingCache, DownloadQueue, downloadName, safeName, publicItem, asFormat } = require('../src/main/library');
const { serializeCatalog } = require('../src/main/shared/catalog');

// Pastas na Temp que somem no fim do arquivo de teste (scripts/test-tmp.js)
const tmp = () => tmpDir('alexandria-reader-');
const now = new Date().toISOString();
const catalog = (titles) => ({ schemaVersion: 1, revision: 1, updatedAt: now, works: titles.map((t, i) => ({ id: `w${i}`, kind: 'book', format: 'epub', title: t, addedAt: now, updatedAt: now })) });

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
  assert.equal(st.catalog.works[0].title, 'Pão');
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
  assert.equal(st.catalog.works.length, 2);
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

test('progresso: página, fração e livro; concluída; dias de leitura; tudo volta do disco', () => {
  const dir = tmp();
  const p = new ProgressStore(dir);
  const r = p.update('w1', { page: 4, pages: 20, fraction: 0.25, label: 'Pág. 5' });
  assert.equal(r.page, 4);
  assert.equal(r.finished, false);
  assert.equal(r.days.length, 1);
  p.update('w2', { fraction: 0.4, cfi: 'epubcfi(/6/8!/4/2)' });
  p.update('w1', { page: 19, pages: 20, fraction: 1 });
  p.setFinished('w3', true);
  p.flush();
  const back = new ProgressStore(dir).all();
  assert.equal(back.w1.finished, true);
  assert.equal(back.w2.cfi, 'epubcfi(/6/8!/4/2)');
  assert.equal(back.w3.finished, true);
  assert.equal(p.setFinished('w1', false), null, 'não lida recomeça do início');
  assert.equal(p.update('', { page: 1 }), null);
});

const work = (id, extra = {}) => ({ id, kind: 'comic', format: 'cbz', title: 'O Vale da Morte', series: 'Tex', number: '12', year: 1975, file: { messageId: Number(id.replace(/\D/g, '')) || 1, size: 1300 * 1024 }, ...extra });

function fakeSource(content, delay = 0) {
  let fetches = 0;
  return {
    get fetches() { return fetches; },
    async fileSource() {
      return { size: content.length, mimeType: 'application/zip', fetchChunk: async (o, l) => { fetches++; if (delay) await new Promise((r) => setTimeout(r, delay)); return content.subarray(o, o + l); } };
    },
  };
}

test('nomes legíveis e seguros para os downloads', () => {
  assert.equal(downloadName(work('w1')), 'Tex nº 012 - O Vale da Morte (1975).cbz');
  assert.equal(downloadName(work('w1', { title: 'Tex', number: '3', year: null })), 'Tex nº 3.cbz');
  assert.equal(downloadName({ id: 'b', kind: 'book', format: 'epub', title: 'Dom Casmurro', series: '', number: '', year: 1899 }), 'Dom Casmurro (1899).epub');
  assert.equal(safeName('a/b\\c: d?'), 'a_b_c_ d_');
});

test('cache de leitura: baixa uma vez só, reaproveita e respeita o limite', async () => {
  const dir = tmp();
  const content = Buffer.alloc(1300 * 1024, 7);
  const tg = fakeSource(content);
  const cache = new ReadingCache({ dir, telegram: tg, getChannelId: () => '-100123', getLimitBytes: () => 2 * 1024 * 1024 });
  const events = [];
  cache.on('fetch', (e) => events.push(e));
  const w = work('w1');
  const [a, b] = await Promise.all([cache.ensure(w), cache.ensure(w)]);
  assert.equal(a, b, 'dois cliques, um download só');
  assert.ok(a.endsWith('100123-1.cbz'));
  assert.deepEqual(fs.readFileSync(a), content);
  assert.ok(events.at(-1).finished);
  const before = tg.fetches;
  await cache.ensure(w);
  assert.equal(tg.fetches, before, 'já no cache não baixa de novo');
  // Segunda obra passa do limite: sai a lida há mais tempo
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(a, old, old);
  await cache.ensure(work('w2'));
  assert.equal(cache.isCached(w), false);
  assert.equal(cache.isCached(work('w2')), true);
  await assert.rejects(cache.ensure(work('w9', { file: null })), /ainda não chegou/);
});

test('fila de downloads: copia do cache, pula repetidas e o que já existe na pasta', async () => {
  const dir = tmp();
  const out = path.join(dir, 'Downloads');
  const content = Buffer.alloc(1300 * 1024, 3);
  const tg = fakeSource(content);
  const cache = new ReadingCache({ dir: path.join(dir, 'cache'), telegram: tg, getChannelId: () => '1' });
  await cache.ensure(work('w1'));
  const q = new DownloadQueue({ telegram: tg, cache, getDir: () => out });
  const done = [];
  q.on('done', (i) => done.push(i));
  const idle = new Promise((r) => q.on('idle', r));
  assert.equal(q.add([work('w1'), work('w1'), work('w2', { title: 'Outra' }), work('w3', { file: null })]), 2);
  await idle;
  assert.deepEqual(done.map((i) => i.stage), ['done', 'done']);
  assert.deepEqual(fs.readdirSync(out).sort(), ['Tex nº 012 - O Vale da Morte (1975).cbz', 'Tex nº 012 - Outra (1975).cbz']);
  assert.equal(publicItem(done[0]).work, undefined);
  // De novo: o arquivo igual já está na pasta
  const again = new Promise((r) => q.once('done', r));
  q.add([work('w1')]);
  assert.equal((await again).already, true);
  q.clearFinished();
  assert.equal(q.list().length, 0);
});

test('fila de downloads: outro formato da mesma obra baixa à parte, com a extensão dele', async () => {
  const dir = tmp();
  const out = path.join(dir, 'Downloads');
  const content = Buffer.alloc(64 * 1024, 5);
  const tg = fakeSource(content);
  const cache = new ReadingCache({ dir: path.join(dir, 'cache'), telegram: tg, getChannelId: () => '1' });
  const q = new DownloadQueue({ telegram: tg, cache, getDir: () => out });
  const w = work('w1', { file: { messageId: 1, size: content.length }, alternates: [{ messageId: 2, size: content.length, mimeType: 'application/pdf', name: 'Tex.pdf', format: 'pdf', pages: 40 }] });
  const pdf = asFormat(w, 'pdf');
  assert.deepEqual([pdf.format, pdf.file.messageId, pdf.pages, pdf.id], ['pdf', 2, 40, 'w1']);
  assert.equal(asFormat(w, 'cbz'), w);
  assert.equal(asFormat(w, 'epub'), null, 'formato que a obra não tem');
  const idle = new Promise((r) => q.on('idle', r));
  assert.equal(q.add([w, pdf, pdf]), 2, 'os dois formatos entram; o repetido não');
  await idle;
  assert.deepEqual(fs.readdirSync(out).sort(), ['Tex nº 012 - O Vale da Morte (1975).cbz', 'Tex nº 012 - O Vale da Morte (1975).pdf']);
});

test('fila de downloads: cancelar no meio não deixa arquivo pela metade', async () => {
  const dir = tmp();
  const big = Buffer.alloc(5 * 1024 * 1024);
  const tg = fakeSource(big, 30);
  const cache = new ReadingCache({ dir: path.join(dir, 'cache'), telegram: tg, getChannelId: () => '1' });
  const q = new DownloadQueue({ telegram: tg, cache, getDir: () => path.join(dir, 'out') });
  const idle = new Promise((r) => q.on('idle', r));
  q.add([work('w1', { file: { messageId: 1, size: big.length } })]);
  setTimeout(() => q.cancelAll(), 60);
  await idle;
  assert.equal(q.list()[0].stage, 'canceled');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'out')), []);
});
