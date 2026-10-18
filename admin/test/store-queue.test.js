const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CatalogStore } = require('../src/main/catalog-store');
const { UploadQueue, uploadLimit } = require('../src/main/upload-queue');
const { parseCatalog, serializeCatalog } = require('../src/main/shared/catalog');
const { messagesToDelete, deleteInBatches } = require('../src/main/channel-cleanup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'alexandria-admin-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('tempo esgotado'); await wait(10); } };

/** Canal falso em memória: catálogo + mensagens. */
function fakeChannel({ slow = 5 } = {}) {
  return {
    catalog: null, // { data, messageId }
    writes: 0,
    failWrite: false,
    nextId: 100,
    files: [],
    deleted: [],
    async readCatalog() { return this.catalog ? { ...this.catalog, editDate: 1 } : null; },
    async writeCatalog(data, caption, prev) {
      if (this.failWrite) throw new Error('getaddrinfo ENOTFOUND');
      this.writes++;
      const id = prev || ++this.nextId;
      this.catalog = { data, messageId: id, caption };
      return id;
    },
    async sendFile(file, { fileName, mimeType, caption, onProgress, signal }) {
      for (let i = 1; i <= 3; i++) { if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); await wait(slow); onProgress?.({ fraction: i / 3 }); }
      const id = ++this.nextId;
      this.files.push({ id, file, fileName, mimeType, caption, bytes: fs.readFileSync(file) });
      return { messageId: id, size: fs.statSync(file).size, mimeType, name: fileName };
    },
    async deleteMessages(ids) { this.deleted.push(...ids); },
  };
}

const remote = (ch) => parseCatalog(ch.catalog.data).catalog;
const newWork = (title = 'Tex', extra = {}) => ({ kind: 'comic', format: 'cbz', title, series: 'Tex', number: '1', ...extra });

test('catálogo: canal vazio, a primeira obra publica a revisão 1 (compactado)', async () => {
  const ch = fakeChannel();
  const s = new CatalogStore({ dir: tmp(), telegram: ch, getChannelId: () => '1', publishDelayMs: 10 });
  assert.equal((await s.load()).state, 'empty');
  const w = s.saveWork(newWork('O Vale da Morte', { year: 1975 }));
  assert.ok(w.id && w.addedAt);
  assert.equal(w.file, null);
  await until(() => ch.writes === 1);
  await s.publishing;
  const c = remote(ch);
  assert.equal(c.revision, 1);
  assert.equal(c.works[0].title, 'O Vale da Morte');
  assert.equal(ch.catalog.data[0], 0x1f, 'gzip');
  assert.match(ch.catalog.caption, /Catálogo do Alexandria — não apague/);
  assert.match(ch.catalog.caption, /1 obra/);
});

test('catálogo: validação recusa obra sem título sem gravar nada', async () => {
  const s = new CatalogStore({ dir: tmp(), telegram: fakeChannel(), getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  assert.throws(() => s.saveWork(newWork('')), /título é obrigatório/);
  assert.throws(() => s.saveWorks([newWork('ok'), newWork('', { format: 'doc' })]), /não pôde ser salva/);
  assert.equal(s.catalog.works.length, 0);
});

test('catálogo: várias obras de uma vez, edição de campos, arquivo ligado e descrição da série', async () => {
  const s = new CatalogStore({ dir: tmp(), telegram: fakeChannel(), getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  const [a, b] = s.saveWorks([newWork('A'), newWork('B', { number: '2' })]);
  assert.equal(s.catalog.works.length, 2);
  const u = s.updateWork(a.id, { title: 'A nova', file: { messageId: 9 }, cover: { messageId: 3, width: 0, height: 0 } });
  assert.equal(u.title, 'A nova');
  assert.equal(u.file, null, 'updateWork não mexe no arquivo');
  assert.equal(u.cover.messageId, 3);
  assert.equal(s.attachFile(b.id, { messageId: 50, size: 10, mimeType: 'application/vnd.comicbook+zip', name: 'b.cbz' }, { pages: 22 }), true);
  assert.equal(s.getWork(b.id).file.messageId, 50);
  assert.equal(s.getWork(b.id).pages, 22);
  assert.equal(s.attachFile('sumiu', { messageId: 1 }), false);
  s.setSeriesInfo('Tex', { description: 'Faroeste italiano.', publisher: 'Bonelli' });
  s.setSeriesInfo('tex', { description: 'Ranger do Texas.' });
  assert.deepEqual(s.catalog.series.map((x) => x.description), ['Ranger do Texas.']);
  s.removeWork(a.id);
  assert.equal(s.catalog.works.length, 1);
  assert.throws(() => s.updateWork(a.id, { title: 'x' }), /não existe mais/);
});

test('catálogo: outro computador publicou → conflito, e as duas saídas funcionam', async () => {
  const ch = fakeChannel();
  const s = new CatalogStore({ dir: tmp(), telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  const mine = s.saveWork(newWork('Meu'));
  ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision: 5, updatedAt: new Date().toISOString(), works: [] }), messageId: 7 };
  const st = await s.publish();
  assert.equal(st.state, 'conflict');
  assert.throws(() => s.saveWork(newWork('x')), /conflito/);
  s.resolveConflict('local');
  await s.publish();
  assert.equal(remote(ch).revision, 6);
  assert.equal(remote(ch).works[0].id, mine.id);
  ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision: 9, updatedAt: new Date().toISOString(), works: [] }), messageId: 7 };
  s.saveWork(newWork('Outro'));
  await s.publish();
  s.resolveConflict('remote');
  assert.equal(s.catalog.works.length, 0);
});

test('catálogo: sem internet guarda local e publica ao reabrir', async () => {
  const ch = fakeChannel();
  const dir = tmp();
  const s = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  s.saveWork(newWork('Offline'));
  ch.failWrite = true;
  const st = await s.publish();
  assert.equal(st.state, 'error');
  assert.match(st.error, /internet/);
  clearTimeout(s.timer);
  ch.failWrite = false;
  const s2 = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 5 });
  await s2.load();
  await wait(30);
  await s2.publishing;
  assert.equal(remote(ch).works[0].title, 'Offline');
});

test('limpeza do canal: apaga o que só a obra removida usava', async () => {
  const keep = { id: 'k', cover: { messageId: 1 }, file: { messageId: 20 } };
  const gone = { id: 'g', cover: { messageId: 1 }, file: { messageId: 10 } };
  const r = messagesToDelete([gone], { works: [keep] });
  assert.deepEqual(r.ids, [10]);
  assert.equal(r.kept, 1, 'a capa é a mesma da outra edição');
  assert.deepEqual(messagesToDelete([{ id: 'x', cover: null, file: null }], { works: [] }).ids, []);
  const ch = fakeChannel();
  const out = await deleteInBatches(ch, Array.from({ length: 250 }, (_, i) => i + 1));
  assert.equal(out.deleted, 250);
  const bad = { deleteMessages: async (ids) => { if (ids[0] === 101) throw new Error('FLOOD'); } };
  const part = await deleteInBatches(bad, Array.from({ length: 250 }, (_, i) => i + 1));
  assert.equal(part.deleted, 150);
  assert.equal(part.failed, 100);
});

// ── Fila ─────────────────────────────────────────────────────────────────

async function setup({ slow = 5 } = {}) {
  const dir = tmp();
  const ch = fakeChannel({ slow });
  const store = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await store.load();
  const q = new UploadQueue({ dir, telegram: ch, store, captionFor: (job) => `💬 ${job.label}`, isPremium: () => false });
  const [comic, folderWork] = store.saveWorks([newWork('Tex nº 1'), newWork('Almanaque', { kind: 'magazine' })]);
  const file = path.join(dir, 'tex.cbz');
  fs.writeFileSync(file, Buffer.alloc(4096, 1));
  const folder = path.join(dir, 'Almanaque 1983');
  fs.mkdirSync(folder);
  for (const n of ['pag 2.jpg', 'pag 10.jpg', '00 capa.jpg']) fs.writeFileSync(path.join(folder, n), n);
  fs.writeFileSync(path.join(folder, 'leia.txt'), 'scan by x');
  return { dir, ch, store, q, comic, folderWork, file, folder };
}

test('fila: obra vai como documento, com nome, tipo e legenda, e é ligada ao catálogo', async () => {
  const { ch, store, q, comic, file } = await setup();
  q.setPaused(false);
  q.add([{ file, name: 'Tex nº 001 - O Vale (1975).cbz', mimeType: 'application/vnd.comicbook+zip', workId: comic.id, label: 'Tex nº 1' }]);
  await until(() => q.list()[0].stage === 'done');
  assert.equal(ch.files[0].fileName, 'Tex nº 001 - O Vale (1975).cbz');
  assert.equal(ch.files[0].mimeType, 'application/vnd.comicbook+zip');
  assert.equal(ch.files[0].caption, '💬 Tex nº 1');
  assert.equal(store.getWork(comic.id).file.messageId, ch.files[0].id);
  assert.match(q.list()[0].detail, /publicado/);
});

test('fila: pasta de imagens vira CBZ (só as imagens, em ordem) antes de enviar', async () => {
  const { ch, store, q, folderWork, folder } = await setup();
  q.setPaused(false);
  const stages = new Set();
  q.on('job', (j) => stages.add(j.stage));
  q.add([{ file: folder, pack: true, name: 'Almanaque (1983).cbz', mimeType: 'application/vnd.comicbook+zip', workId: folderWork.id, label: 'Almanaque' }]);
  await until(() => q.list()[0].stage === 'done');
  assert.ok(stages.has('packing'));
  const bytes = ch.files[0].bytes;
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'é um zip');
  const names = [...bytes.toString('latin1').matchAll(/(00 capa|pag \d+)\.jpg/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(names)], ['00 capa.jpg', 'pag 2.jpg', 'pag 10.jpg']);
  assert.ok(!bytes.toString('latin1').includes('leia.txt'));
  assert.ok(store.getWork(folderWork.id).file);
});

test('fila: cancelar no meio não liga nada; arquivo sumido → erro claro; retomar funciona', async () => {
  const { store, q, comic, folderWork, file } = await setup({ slow: 80 });
  q.setPaused(false);
  const [job] = q.add([{ file, name: 'a.cbz', workId: comic.id, label: 'A' }]);
  await until(() => job.stage === 'uploading');
  q.cancel(job.id);
  await until(() => job.stage === 'canceled');
  assert.equal(store.getWork(comic.id).file, null);
  const missing = path.join(path.dirname(file), 'sumiu.cbz');
  const [j2] = q.add([{ file: missing, size: 10, name: 'b.cbz', workId: folderWork.id, label: 'B' }]);
  await until(() => j2.stage === 'error');
  assert.match(j2.error, /não existe mais/);
  q.retry(job.id);
  await until(() => job.stage === 'done', 6000);
  assert.ok(store.getWork(comic.id).file);
});

test('fila: obra apagada no meio do envio → o arquivo enviado sai do canal', async () => {
  const { ch, store, q, comic, file } = await setup({ slow: 40 });
  q.setPaused(false);
  const [job] = q.add([{ file, name: 'a.cbz', workId: comic.id, label: 'A' }]);
  await until(() => job.stage === 'uploading');
  store.removeWork(comic.id);
  await until(() => job.stage === 'done');
  assert.match(job.detail, /apagada/);
  await until(() => ch.deleted.includes(job.messageId));
});

test('fila: o que estava no meio ao fechar volta como interrompido; pausa até o canal abrir', async () => {
  const { dir, ch, store, q, comic, file } = await setup();
  q.add([{ file, name: 'a.cbz', workId: comic.id, label: 'A' }]);
  await wait(30);
  assert.equal(q.list()[0].stage, 'waiting', 'começa pausada');
  q.list()[0].stage = 'uploading';
  q.flush();
  const q2 = new UploadQueue({ dir, telegram: ch, store, captionFor: () => '', isPremium: () => false });
  assert.equal(q2.list()[0].stage, 'interrupted');
  assert.equal(q2.summary().interrupted, 1);
});

test('fila: arquivo acima do limite do Telegram → erro explicado', async () => {
  const { q, comic, file } = await setup();
  assert.equal(uploadLimit(false), 2000 * 1024 * 1024);
  assert.equal(uploadLimit(true), 4000 * 1024 * 1024);
  const big = file.replace('tex', 'grande');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, uploadLimit(false) + 1);
  q.setPaused(false);
  const [job] = q.add([{ file: big, name: 'g.cbz', workId: comic.id, label: 'G' }]);
  await until(() => job.stage === 'error');
  assert.match(job.error, /acima do limite/);
  assert.match(job.error, /Premium/);
});

test('fila: conta Premium aceita até 4 GB e o erro passa a falar desse limite', async () => {
  const { q, comic, file } = await setup();
  let premium = false;
  q.isPremium = () => premium;
  const big = file.replace('tex', 'enorme');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, uploadLimit(true) + 1);
  premium = true; // assinou o Premium depois de abrir o app: a fila lê o status na hora do envio
  q.setPaused(false);
  const [job] = q.add([{ file: big, name: 'e.cbz', workId: comic.id, label: 'E' }]);
  await until(() => job.stage === 'error');
  assert.match(job.error, /limite de 4 GB/);
  assert.doesNotMatch(job.error, /com o Telegram Premium/);
});
