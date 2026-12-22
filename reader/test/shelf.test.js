// Estante pessoal (shared/main/shelf.js) com o Telegram de mentira: criar o canal, adicionar
// uma obra, ler, achar a estante em "outro aparelho" e remover.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Shelf, SHELF_TITLE } = require('../src/main/shared/shelf');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { StreamServer } = require('../src/main/shared/stream-server');
const { zipFolder } = require('../src/main/shared/zip');
const { ReadingCache } = require('../src/main/library');

// PNG de 1×1 (o menor arquivo de imagem válido)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('não aconteceu a tempo');
    await new Promise((r) => setTimeout(r, 40));
  }
};

/** Um "aparelho": perfil próprio, mesma conta (a pasta do canal de mentira é a conta). */
async function device(t, account, name) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `alx-estante-${name}-`));
  const settings = { shelfChannelId: '' };
  const telegram = new FakeTelegramService({ dir: account, getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await telegram.connect();
  await telegram.useChannel('1001');
  const stream = new StreamServer({ resolveFile: async () => { throw new Error('não usado'); }, resolveImage: async () => null });
  await stream.start();
  const cache = new ReadingCache({ dir: path.join(profile, 'obras'), telegram, getChannelId: () => '1001' });
  const shelf = new Shelf({
    dir: path.join(profile, 'estante'), telegram, stream, ReadingCache, cache, pagesDir: path.join(profile, 'paginas'),
    getChannelId: () => settings.shelfChannelId, setChannelId: (id) => { settings.shelfChannelId = id; },
    stagingDir: path.join(profile, 'recebidos'), store: { publishDelayMs: 20, confirmDelayMs: 20 },
  });
  t.after(async () => {
    shelf.opener.closeAll();
    shelf.flush();
    await stream.stop();
    await new Promise((r) => setTimeout(r, 120));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  return { shelf, settings, profile, telegram };
}

async function makeComic(dir, name) {
  const pages = path.join(dir, `paginas-${name}`);
  fs.mkdirSync(pages, { recursive: true });
  for (const p of ['pag 1.png', 'pag 2.png', 'pag 10.png']) fs.writeFileSync(path.join(pages, p), PNG);
  const out = path.join(dir, `${name}.cbz`);
  await zipFolder(pages, out, { withRoot: false });
  fs.rmSync(pages, { recursive: true, force: true });
  return out;
}

test('estante pessoal: criar, adicionar, ler em outro aparelho e remover', async (t) => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-estante-conta-'));
  t.after(() => fs.rmSync(account, { recursive: true, force: true, maxRetries: 5 }));
  const a = await device(t, account, 'a');

  // Sem estante ainda: nada é criado sem a pessoa pedir
  assert.equal((await a.shelf.open()).status, 'none');
  assert.equal(fs.existsSync(path.join(account, 'channel-2')), false);
  await assert.rejects(() => a.shelf.analyze('qualquer'), /ainda não está aberta/);

  const created = await a.shelf.create();
  assert.equal(created.status, 'ready');
  assert.equal(created.title, SHELF_TITLE);
  assert.equal(a.settings.shelfChannelId, '2002');
  assert.deepEqual(created.works, []);

  // Adicionar: a tela só conhece o código do arquivo, nunca o caminho
  const file = await makeComic(a.profile, 'Zagor 012 (1980)');
  const [offer] = a.shelf.offer([{ path: file }]);
  assert.equal('path' in offer, false);
  const draft = await a.shelf.analyze(offer.token);
  assert.equal(draft.error, null);
  assert.equal(draft.format, 'cbz');
  assert.equal(draft.pages, 3);
  assert.match(draft.coverUrl, /^http:\/\/127\.0\.0\.1:\d+\/l\//);
  assert.equal((await fetch(draft.coverUrl)).status, 200);

  const added = await a.shelf.add(draft.id, { meta: { title: 'O Vale Perdido', series: 'Zagor', number: '12', kind: 'comic' }, cover: PNG, width: 1, height: 1 });
  assert.equal(added.ok, true);
  const sending = a.shelf.publicState();
  assert.equal(sending.works.length, 1);
  assert.equal(sending.works[0].mine, true);
  assert.equal(sending.works[0].file, null, 'a obra aparece na hora; o arquivo chega pela fila');
  assert.match(String(sending.works[0].cover.messageId), /^e\d+$/, 'a capa aponta para o canal da estante');

  const ready = await until(() => { const s = a.shelf.publicState(); return s.works[0]?.file && !s.jobs.length ? s : null; });
  assert.equal(ready.works[0].title, 'O Vale Perdido');
  assert.equal(ready.works[0].file.size, fs.statSync(file).size);
  assert.equal(fs.existsSync(file), true, 'o arquivo original da pessoa nunca é apagado');
  assert.equal(fs.existsSync(path.join(a.profile, 'estante', 'rascunhos')) && fs.readdirSync(path.join(a.profile, 'estante', 'rascunhos')).length > 0, false, 'a capa provisória do rascunho não fica sobrando');

  // O mesmo arquivo de novo: avisa em vez de duplicar
  const [again] = a.shelf.offer([{ path: file }]);
  assert.match((await a.shelf.analyze(again.token)).error, /já está na sua estante/);

  // Capa e arquivo saem pelo canal da estante
  const coverId = ready.works[0].cover.messageId;
  assert.equal(a.shelf.ownsId(coverId), true);
  assert.equal(a.shelf.ownsId('123'), false);
  assert.deepEqual(await a.shelf.image(coverId), PNG);
  const book = await a.shelf.openWork(a.shelf.getWork(added.workId));
  assert.equal(book.type, 'pages');
  assert.equal(book.count, 3);
  assert.deepEqual(book.names, ['pag 1.png', 'pag 2.png', 'pag 10.png']);
  a.shelf.opener.close(book.key);

  // Espera o catálogo chegar ao canal e abre em "outro aparelho" (mesma conta, perfil vazio)
  await until(() => fs.existsSync(path.join(account, 'channel-2', 'catalog.json.gz')) && !a.shelf.store.publicStatus().dirty);
  const b = await device(t, account, 'b');
  const found = await b.shelf.open();
  assert.equal(found.status, 'ready', 'o segundo aparelho acha a estante sozinho');
  assert.equal(b.settings.shelfChannelId, '2002');
  assert.equal(found.works.length, 1);
  assert.equal(found.works[0].title, 'O Vale Perdido');
  assert.equal((await b.shelf.openWork(b.shelf.getWork(added.workId))).count, 3);
  b.shelf.opener.closeAll();

  // Remover: sai do catálogo e do canal (arquivo e capa), e o acervo não é tocado
  const before = JSON.parse(fs.readFileSync(path.join(account, 'channel-2', 'messages.json'), 'utf8'));
  assert.equal(before.filter((m) => m.type !== 'catalog').length, 2);
  const removed = await a.shelf.remove(added.workId);
  assert.equal(removed.title, 'O Vale Perdido');
  assert.equal(a.shelf.publicState().works.length, 0);
  const after = JSON.parse(fs.readFileSync(path.join(account, 'channel-2', 'messages.json'), 'utf8'));
  assert.equal(after.filter((m) => m.type !== 'catalog').length, 0);
  assert.equal(fs.existsSync(path.join(account, 'channel', 'messages.json')), false, 'nada foi escrito no canal do acervo');
});

test('estante pessoal: arquivo recebido da tela (Android) é apagado depois do envio ou da desistência', async (t) => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-estante-conta-'));
  t.after(() => fs.rmSync(account, { recursive: true, force: true, maxRetries: 5 }));
  const a = await device(t, account, 'c');
  await a.shelf.create();
  const staging = path.join(a.profile, 'recebidos');
  fs.mkdirSync(staging, { recursive: true });

  const sent = path.join(staging, 'enviado.cbz');
  fs.copyFileSync(await makeComic(a.profile, 'Tex 001'), sent);
  const [o1] = a.shelf.offer([{ path: sent, name: 'Tex 001.cbz' }]);
  const d1 = await a.shelf.analyze(o1.token);
  await a.shelf.add(d1.id, { meta: {} });
  await until(() => a.shelf.publicState().works[0]?.file && !fs.existsSync(sent));

  const dropped = path.join(staging, 'desistiu.cbz');
  fs.copyFileSync(await makeComic(a.profile, 'Tex 002'), dropped);
  const [o2] = a.shelf.offer([{ path: dropped, name: 'Tex 002.cbz' }]);
  const d2 = await a.shelf.analyze(o2.token);
  a.shelf.discard(d2.id);
  await until(() => !fs.existsSync(dropped));
  await assert.rejects(() => a.shelf.add(d2.id, {}), /não está mais aberta/);
});

test('estante pessoal: sem conta conectada fica desligada e não cria nada', async (t) => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-estante-conta-'));
  t.after(() => fs.rmSync(account, { recursive: true, force: true, maxRetries: 5 }));
  const a = await device(t, account, 'd');
  await a.telegram.logout();
  assert.equal((await a.shelf.open()).status, 'off');
  await assert.rejects(() => a.shelf.create(), /Entre na sua conta/);
});

// JPEG mínimo para os testes (a estante só confere que é JPEG e o tamanho em bytes)
const jpeg = (mark) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(120, 1), Buffer.from(mark), Buffer.from([0xff, 0xd9])]);
const channelMessages = (account) => JSON.parse(fs.readFileSync(path.join(account, 'channel-2', 'messages.json'), 'utf8'));

test('capa: trocar por outra imagem, trocar de novo, voltar à inicial e remover a obra', async (t) => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-estante-conta-'));
  t.after(() => fs.rmSync(account, { recursive: true, force: true, maxRetries: 5 }));
  const a = await device(t, account, 'a');
  await a.shelf.create();
  const [offer] = a.shelf.offer([{ path: await makeComic(a.profile, 'Tex 100') }]);
  const draft = await a.shelf.analyze(offer.token);
  const { workId } = await a.shelf.add(draft.id, { meta: { title: 'Tex 100', kind: 'comic' }, cover: jpeg('inicial'), width: 600, height: 900 });
  await until(() => { const s = a.shelf.publicState(); return s.works[0]?.file && !s.jobs.length; });
  const first = a.shelf.getWork(workId).cover.messageId;
  const photos = () => channelMessages(account).filter((m) => m.type === 'photo').map((m) => m.id).sort((x, y) => x - y);
  assert.deepEqual(photos(), [first]);

  // Trocar: a capa nova vale e a inicial continua guardada no canal
  const r1 = await a.shelf.handlers()['shelf:cover:set'](workId, { cover: jpeg('do computador').toString('base64'), width: 800, height: 1200 });
  assert.equal(r1.ok, true);
  assert.match(String(r1.work.cover.messageId), /^e\d+$/, 'para a tela, a capa aponta para o canal da estante');
  assert.equal(r1.work.coverOriginal.messageId, `e${first}`);
  let w = a.shelf.getWork(workId);
  const second = w.cover.messageId;
  assert.notEqual(second, first);
  assert.deepEqual(w.cover, { messageId: second, width: 800, height: 1200 });
  assert.equal(w.coverOriginal.messageId, first);
  assert.equal(w.sources.cover, undefined, 'a capa não é um "dado da ficha"');
  assert.deepEqual(photos(), [first, second]);
  assert.equal(String(await a.shelf.image(`e${second}`)).includes('do computador'), true);

  // Trocar de novo: a do meio sai do canal, a inicial continua lá
  await a.shelf.setCover(workId, { cover: jpeg('achada pelo Claude'), width: 500, height: 750 });
  w = a.shelf.getWork(workId);
  const third = w.cover.messageId;
  assert.equal(w.coverOriginal.messageId, first);
  await until(() => photos().length === 2);
  assert.deepEqual(photos(), [first, third]);

  // Outro aparelho, mesma conta: vê a capa nova e sabe voltar à inicial
  const b = await device(t, account, 'b');
  await until(async () => { const s = await b.shelf.open(); return s.status === 'ready' && s.works[0]?.cover?.messageId === `e${third}`; });
  assert.equal(b.shelf.getWork(workId).coverOriginal.messageId, first);

  // Voltar à inicial: a trocada sai do canal
  const back = await a.shelf.handlers()['shelf:cover:reset'](workId);
  assert.equal(back.work.cover.messageId, `e${first}`);
  assert.equal(back.work.coverOriginal, null);
  w = a.shelf.getWork(workId);
  assert.deepEqual(w.cover, { messageId: first, width: 600, height: 900 });
  await until(() => photos().length === 1);
  assert.deepEqual(photos(), [first]);
  assert.throws(() => a.shelf.resetCover(workId), /já está com a capa inicial/);

  // O que não serve de capa é recusado sem mexer em nada
  await assert.rejects(() => a.shelf.setCover(workId, { cover: PNG }), /não pôde ser usada como capa/);
  await assert.rejects(() => a.shelf.setCover('nao-existe', { cover: jpeg('x') }), /não está mais na sua estante/);
  assert.deepEqual(photos(), [first]);

  // Remover a obra com a capa trocada: não fica nenhuma imagem sobrando no canal
  await a.shelf.setCover(workId, { cover: jpeg('outra'), width: 500, height: 750 });
  assert.equal(photos().length, 2);
  await a.shelf.remove(workId);
  assert.deepEqual(photos(), []);
});
