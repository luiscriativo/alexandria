// Ler no celular: HQ em CBZ por streaming (só as páginas pedidas vêm do canal) e obras baixadas
// para ler sem internet (ficam até a pessoa tirar). Com o Telegram de mentira.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { StreamServer } = require('../src/main/shared/stream-server');
const { BookOpener } = require('../src/main/shared/books');
const { OfflineShelf } = require('../src/main/shared/offline');
const { zipFolder } = require('../src/main/shared/zip');
const { ReadingCache } = require('../src/main/library');

const CHUNK = 512 * 1024;
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('não aconteceu a tempo'); await new Promise((r) => setTimeout(r, 30)); } };

/** Um canal de mentira com uma HQ grande (12 páginas de ~300 KB), um PDF e um livro. */
async function setup(t, { limitBytes = 64 * 1024 * 1024 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-offline-'));
  const media = path.join(root, 'conta', 'channel', 'media');
  fs.mkdirSync(media, { recursive: true });
  const pagesDir = path.join(root, 'tmp-paginas');
  fs.mkdirSync(pagesDir);
  const pageBytes = [];
  for (let i = 1; i <= 12; i++) {
    // Imagem "de verdade" no começo (o leitor só olha o nome) e bytes que não comprimem
    const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(300 * 1024)]);
    pageBytes.push(buf);
    fs.writeFileSync(path.join(pagesDir, `pag ${i}.jpg`), buf);
  }
  await zipFolder(pagesDir, path.join(media, 'hq.cbz'), { withRoot: false });
  fs.rmSync(pagesDir, { recursive: true, force: true });
  fs.writeFileSync(path.join(media, 'livro.pdf'), crypto.randomBytes(200 * 1024));
  fs.writeFileSync(path.join(media, 'livro.epub'), crypto.randomBytes(80 * 1024));
  const size = (f) => fs.statSync(path.join(media, f)).size;
  fs.writeFileSync(path.join(root, 'conta', 'channel', 'messages.json'), JSON.stringify([
    { id: 2, type: 'document', file: 'media/hq.cbz', size: size('hq.cbz'), date: 2 },
    { id: 3, type: 'document', file: 'media/livro.pdf', size: size('livro.pdf'), date: 3 },
    { id: 4, type: 'document', file: 'media/livro.epub', size: size('livro.epub'), date: 4 },
  ]));
  const works = [
    { id: 'hq', title: 'HQ grande', kind: 'comic', format: 'cbz', file: { messageId: 2, size: size('hq.cbz') } },
    { id: 'pdf', title: 'Um PDF', kind: 'book', format: 'pdf', file: { messageId: 3, size: size('livro.pdf') } },
    { id: 'epub', title: 'Um livro', kind: 'book', format: 'epub', file: { messageId: 4, size: size('livro.epub') } },
  ];
  const fake = new FakeTelegramService({ dir: path.join(root, 'conta'), getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await fake.connect();
  await fake.useChannel('1001');
  // Conta os blocos pedidos ao canal (para saber quanto do arquivo veio)
  const chunks = [];
  const telegram = { fileSource: async (id) => { const s = await fake.fileSource(id); return { ...s, fetchChunk: (off, limit) => { chunks.push(`${id}:${off}`); return s.fetchChunk(off, limit); } }; } };
  const stream = new StreamServer({ resolveFile: (id) => telegram.fileSource(Number(id)), resolveImage: async () => null });
  await stream.start();
  const cache = new ReadingCache({ dir: path.join(root, 'obras'), telegram, getChannelId: () => '1001', getLimitBytes: () => limitBytes });
  const opener = new BookOpener({ cache, stream, pagesDir: path.join(root, 'paginas'), streamComics: true });
  let ready = true;
  const offline = new OfflineShelf({ dir: root, sources: () => [{ name: 'acervo', works: () => works, cache, ready: () => ready }] });
  t.after(async () => { opener.closeAll(); await stream.stop(); await new Promise((r) => setTimeout(r, 100)); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  return { root, works, cache, opener, offline, chunks, pageBytes, setReady: (v) => { ready = v; } };
}

test('streaming: uma HQ em CBZ abre sem baixar o arquivo inteiro e cada página vem quando é pedida', async (t) => {
  const { works, cache, opener, chunks, pageBytes } = await setup(t);
  const hq = works[0];
  const total = Math.ceil(hq.file.size / CHUNK);
  assert.ok(total >= 7, 'a HQ de teste ocupa vários blocos');

  const book = await opener.open(hq);
  assert.equal(book.type, 'pages');
  assert.equal(book.streaming, true);
  assert.equal(book.count, 12);
  assert.deepEqual(book.names.slice(0, 3), ['pag 1.jpg', 'pag 2.jpg', 'pag 3.jpg'], 'na ordem natural (2 antes de 10)');
  assert.equal(book.names[11], 'pag 12.jpg');
  assert.equal(cache.isCached(hq), false, 'nada do arquivo inteiro fica guardado');

  const first = Buffer.from(await (await fetch(`${book.base}0`)).arrayBuffer());
  assert.deepEqual(first, pageBytes[0]);
  await new Promise((r) => setTimeout(r, 300)); // as páginas à frente que foram pedidas junto
  const afterFirst = new Set(chunks).size;
  assert.ok(afterFirst < total, `a primeira página buscou ${afterFirst} de ${total} blocos`);

  // Pular para o fim: vem só o trecho dessa página
  const last = Buffer.from(await (await fetch(`${book.base}11`)).arrayBuffer());
  assert.deepEqual(last, pageBytes[11]);
  // A mesma página de novo sai do que já foi preparado, sem ir ao canal
  const before = chunks.length;
  assert.deepEqual(Buffer.from(await (await fetch(`${book.base}0`)).arrayBuffer()), pageBytes[0]);
  assert.equal(chunks.length, before);
  assert.equal((await fetch(`${book.base}99`)).status, 404);

  opener.close(book.key);
  // Reabrir: as páginas já vistas continuam prontas
  const again = await opener.open(hq);
  const n = chunks.length;
  assert.deepEqual(Buffer.from(await (await fetch(`${again.base}11`)).arrayBuffer()), pageBytes[11]);
  assert.ok(chunks.length - n <= 2, 'só o índice é lido de novo');
});

test('offline: baixar deixa a obra no aparelho (inclusive PDF) e ela abre sem ir ao canal', async (t) => {
  const { works, cache, opener, offline, chunks, pageBytes } = await setup(t);
  const states = [];
  offline.on('state', (s) => states.push(s));
  assert.equal(offline.add(['hq', 'pdf', 'nao-existe']).queued, 2);
  assert.equal(offline.add(['hq']).queued, 0, 'o que já está na fila não entra de novo');
  await until(() => offline.state().items.length === 2 && !offline.state().queue.length);
  assert.ok(states.some((s) => s.queue.some((q) => q.stage === 'downloading' && q.total > 0)), 'a tela recebe o andamento');
  const st = offline.state();
  assert.deepEqual(st.items.map((i) => i.workId).sort(), ['hq', 'pdf']);
  assert.equal(st.bytes, works[0].file.size + works[1].file.size);
  assert.equal(offline.isPinned('hq'), true);
  assert.equal(offline.isPinned('epub'), false);

  // Sem internet (o canal não pode ser chamado): a baixada abre do aparelho
  const n = chunks.length;
  const hq = await opener.open(works[0]);
  assert.equal(hq.streaming, undefined, 'baixada: abre do arquivo local, não por streaming');
  assert.deepEqual(Buffer.from(await (await fetch(`${hq.base}4`)).arrayBuffer()), pageBytes[4]);
  const pdf = await opener.open(works[1]);
  assert.equal(pdf.local, true);
  assert.equal(chunks.length, n, 'nenhum pedido ao canal');
  opener.closeAll();

  // A marca vale depois de fechar e abrir o app
  const reopened = new OfflineShelf({ dir: path.dirname(offline.file), sources: () => [{ name: 'acervo', works: () => works, cache, ready: () => true }] });
  assert.equal(reopened.state().items.length, 2);
});

test('offline: o que foi baixado não some na limpeza das cópias de leitura, e remover tira só do aparelho', async (t) => {
  // Limite pequeno: cabe só o livro; a HQ baixada (bem maior) não pode ser levada pela limpeza
  const { works, cache, offline } = await setup(t, { limitBytes: 150 * 1024 });
  offline.add(['hq']);
  await until(() => offline.isPinned('hq'));
  await cache.ensure(works[2]); // uma cópia de leitura comum (livro aberto)
  assert.equal(cache.isCached(works[2]), true);
  assert.equal(cache.size(), works[2].file.size, 'a conta das cópias de leitura não inclui o que foi baixado');
  cache.trim();
  assert.equal(offline.isPinned('hq'), true);
  cache.clear(); // "Apagar cópias de leitura"
  assert.equal(cache.isCached(works[2]), false);
  assert.equal(cache.isCached(works[0]), true, 'a obra baixada fica');

  const r = offline.remove(['hq']);
  assert.equal(r.freed, works[0].file.size);
  assert.equal(cache.isCached(works[0]), false);
  assert.deepEqual(offline.state().items, []);
  assert.equal(works.length, 3, 'a obra continua no acervo');
});

test('offline: cancelar um download e obra que saiu do acervo', async (t) => {
  const { works, cache, offline, setReady } = await setup(t);
  offline.add(['hq', 'epub']);
  offline.cancel('epub'); // ainda na fila
  await until(() => offline.isPinned('hq') && !offline.state().queue.length);
  assert.equal(offline.isPinned('epub'), false);

  // O catálogo ainda não carregou (app abrindo): a marca não é jogada fora
  const gone = works.splice(0, 1)[0];
  setReady(false);
  assert.equal(Object.keys(offline.pins).length, 1);
  offline.state();
  assert.equal(Object.keys(offline.pins).length, 1);
  // Carregou e a obra não está mais nele: a marca sai (a cópia vira uma cópia de leitura comum)
  setReady(true);
  assert.deepEqual(offline.state().items, []);
  assert.equal(Object.keys(offline.pins).length, 0);
  assert.equal(cache.keep(path.basename(cache.pathFor(gone))), false);
});
