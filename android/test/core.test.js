// Núcleo do app de Android (android/node-src/android-core.js), com o canal de mentira:
// quem pode chamar, o que as telas recebem e o caminho de uma obra até abrir.
'use strict';

const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
// As dependências são as do leitor de desktop (no APK, vão empacotadas junto do núcleo)
process.env.NODE_PATH = path.join(__dirname, '..', '..', 'reader', 'node_modules');
require('module').Module._initPaths();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const zlib = require('zlib');
const { AndroidCore } = require('../node-src/android-core');

const TOKEN = 'codigo-de-teste-0123456789';
const WORK = '11111111-1111-4111-8111-111111111111';

/** Um canal de mentira com uma obra (EPUB) e o catálogo fixado. */
function makeChannel(dir) {
  const channel = path.join(dir, 'channel');
  fs.mkdirSync(path.join(channel, 'media'), { recursive: true });
  const book = Buffer.from('conteúdo de um livro de teste');
  fs.writeFileSync(path.join(channel, 'media', 'livro.epub'), book);
  const catalog = {
    schemaVersion: 1, revision: 1, updatedAt: new Date().toISOString(),
    works: [{ id: WORK, title: 'Livro de teste', kind: 'book', format: 'epub', addedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), file: { messageId: 2, size: book.length, mimeType: 'application/epub+zip', name: 'livro.epub' } }],
    series: [],
  };
  fs.writeFileSync(path.join(channel, 'catalog.json.gz'), zlib.gzipSync(JSON.stringify(catalog)));
  fs.writeFileSync(path.join(channel, 'messages.json'), JSON.stringify([
    { id: 1, type: 'catalog', file: 'catalog.json.gz', date: 1, editDate: 1 },
    { id: 2, type: 'document', file: 'media/livro.epub', fileName: 'livro.epub', size: book.length, date: 2 },
  ]));
}

async function startCore(t, { demo = true, beforeStart = null } = {}) {
  const tmp = tmpDir('alx-android-');
  if (demo) makeChannel(tmp);
  const web = path.join(tmp, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>teste</title>');
  const pdfjs = path.join(tmp, 'pdfjs');
  fs.mkdirSync(path.join(pdfjs, 'build'), { recursive: true });
  fs.writeFileSync(path.join(pdfjs, 'build', 'pdf.mjs'), 'export {};');
  const core = new AndroidCore({ appName: 'Alexandria', version: '9.9.9', dataDir: path.join(tmp, 'data'), webDir: web, pdfjsDir: pdfjs, token: TOKEN, device: 'teste', demoDir: demo ? tmp : null, key: Buffer.alloc(32, 7), keySecure: true });
  core.init();
  beforeStart?.(core);
  const port = await core.start();
  t.after(async () => { await core.shutdown(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); });
  const base = `http://127.0.0.1:${port}`;
  const rpc = async (channel, ...args) => (await fetch(`${base}/${TOKEN}/api/rpc/${encodeURIComponent(channel)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }) })).json();
  return { core, base, rpc, tmp };
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('não aconteceu a tempo');
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('só responde a quem traz o código do app', async (t) => {
  const { base } = await startCore(t);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/${TOKEN}/src/web/index.html`)).status, 200);
  assert.equal((await fetch(`${base}/outro-codigo/src/web/index.html`)).status, 404);
  assert.equal((await fetch(`${base}/src/web/index.html`)).status, 404);
  assert.equal((await fetch(`${base}/outro-codigo/api/rpc/app:info`, { method: 'POST', body: '{}' })).status, 404);
});

test('entrega só as telas e o PDF.js, nunca outros arquivos do aparelho', async (t) => {
  const { base } = await startCore(t);
  assert.equal((await fetch(`${base}/${TOKEN}/node_modules/pdfjs-dist/build/pdf.mjs`)).status, 200);
  for (const p of ['src/web/..%2Fdata%2Fsettings.json', 'src/web/%2e%2e/data/settings.json', 'src/main/android-core.js', 'node_modules/telegram/index.js', 'data/settings.json']) {
    assert.equal((await fetch(`${base}/${TOKEN}/${p}`)).status, 404, p);
  }
});

test('as telas recebem os dados do app e do aparelho', async (t) => {
  const { rpc } = await startCore(t);
  const info = await rpc('app:info');
  assert.equal(info.mobile, true);
  assert.equal(info.platform, 'android');
  assert.equal(info.version, '9.9.9');
  assert.match(info.imageBase, /^http:\/\/127\.0\.0\.1:\d+\/img\/[0-9a-f]+\/$/);
  const unknown = await rpc('nao:existe');
  assert.equal(unknown.ok, false);
});

test('configurações: grava o que é válido e recusa o resto', async (t) => {
  const { rpc } = await startCore(t);
  const ok = await rpc('settings:set', { comicMode: 'scroll', bookSize: 22, theme: 'dark' });
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.comicMode, 'scroll');
  assert.equal((await rpc('settings:get')).bookSize, 22);
  assert.equal((await rpc('settings:set', { comicMode: 'de-lado' })).ok, false);
  assert.equal((await rpc('settings:set', { downloadsDir: 'C:/' })).ok, false, 'no Android não há pasta de downloads');
  // Segredos nunca voltam para as telas, só "preenchido"
  const s = await rpc('settings:get');
  assert.equal(s.has_apiHash, true);
  assert.equal('apiHash' in s, false);
  assert.equal('session' in s, false);
});

test('os segredos ficam cifrados no arquivo, com a chave entregue pelo app', async (t) => {
  const { tmp } = await startCore(t);
  const raw = fs.readFileSync(path.join(tmp, 'data', 'settings.json'), 'utf8');
  assert.ok(!raw.includes('0123456789abcdef0123456789abcdef'), 'o api_hash não aparece em texto puro');
  assert.match(JSON.parse(raw).secrets.apiHash, /^v1:/);
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'chave.bin')), false, 'com a chave do app, nenhuma chave vai para um arquivo');
});

test('do canal até abrir: catálogo, obra guardada no aparelho e progresso', async (t) => {
  const { rpc, base } = await startCore(t);
  const st = await until(async () => { const s = await rpc('catalog:get'); return s.status === 'ready' ? s : null; });
  assert.equal(st.catalog.works.length, 1);
  assert.equal((await rpc('tg:status')).state, 'ready');

  const opened = await rpc('book:open', WORK);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.book.type, 'ebook');
  const res = await fetch(opened.book.url);
  assert.equal(await res.text(), 'conteúdo de um livro de teste');
  assert.deepEqual((await rpc('library:status')).cached, [WORK]);
  await rpc('book:close', opened.book.key);

  const p = await rpc('progress:update', WORK, { fraction: 0.4, label: 'Capítulo 2' });
  assert.equal(p.fraction, 0.4);
  assert.equal((await rpc('progress:all'))[WORK].label, 'Capítulo 2');

  // Favoritar: fica no aparelho e vai sozinho para o canal da conta
  assert.ok((await rpc('favorites:set', WORK, true))[WORK].updatedAt > 0);
  assert.deepEqual(Object.keys(await rpc('favorites:all')), [WORK]);
  await until(async () => (await rpc('favorites:syncState')).status === 'ok');
  assert.deepEqual(await rpc('favorites:set', WORK, false), {});

  await rpc('library:clear');
  assert.deepEqual((await rpc('library:status')).cached, []);
  assert.equal((await rpc('book:open', 'nao-existe')).ok, false);
  assert.equal(base.startsWith('http://127.0.0.1:'), true);
});

test('os avisos chegam às telas (canal de eventos)', async (t) => {
  const { core, base } = await startCore(t);
  const ac = new AbortController();
  t.after(() => ac.abort());
  const res = await fetch(`${base}/${TOKEN}/api/events`, { signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  await until(() => core.clients.size === 1);
  core.toast('info', 'olá');
  let text = '';
  await until(async () => { const { value } = await reader.read(); text += Buffer.from(value).toString('utf8'); return text.includes('"toast"'); });
  assert.match(text, /"message":"olá"/);
});

test('arquivo de configuração do Admin: aceita o válido e explica o inválido', async (t) => {
  const { rpc } = await startCore(t);
  const bad = await rpc('setup:importData', 'isto não é json');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /não é uma configuração válida/);
  assert.equal((await rpc('setup:importData', JSON.stringify({ kind: 'alexandria-setup', version: 1, apiId: 1, apiHash: 'curto', channelId: '1001' }))).ok, false);

  const good = await rpc('setup:importData', JSON.stringify({ kind: 'alexandria-setup', version: 1, apiId: 7654321, apiHash: 'abcdef0123456789abcdef0123456789', channelId: '1001', channelTitle: 'Biblioteca de Alexandria' }));
  assert.equal(good.ok, true);
  assert.equal(good.channelTitle, 'Biblioteca de Alexandria');
  const s = await rpc('settings:get');
  assert.equal(s.apiId, 7654321);
  assert.equal(s.channelId, '1001');
  assert.equal(s.has_session, false, 'credenciais novas pedem login de novo');
});

test('diagnóstico fala do aparelho, não do computador', async (t) => {
  const { rpc } = await startCore(t);
  const checks = await rpc('diag:run');
  const groups = new Set(checks.map((c) => c.group));
  assert.ok(groups.has('Este aparelho'));
  assert.ok(!groups.has('Este computador'));
  assert.equal(checks.find((c) => c.id === 'storage').state, 'ok');
  assert.ok(!checks.some((c) => c.id === 'downloads-dir'));
});

/** O aparelho sem internet: toda tentativa de conectar ao Telegram falha, como no app de verdade. */
function unplug(core) {
  const net = { offline: true, attempts: 0 };
  const real = core.telegram.connect.bind(core.telegram);
  core.telegram.connect = async () => {
    net.attempts++;
    if (!net.offline) return real();
    core.telegram._set({ state: 'connecting', error: null });
    await new Promise((r) => setTimeout(r, 15));
    const err = Object.assign(new Error('ENETUNREACH: sem conexão com o Telegram'), { code: 'ENETUNREACH' });
    core.telegram._set({ state: 'error', error: err });
    throw err;
  };
  return net;
}

test('aberto sem internet: quando a rede volta, conecta e sincroniza sem fechar o app', async (t) => {
  let net;
  const { rpc } = await startCore(t, { beforeStart: (core) => { net = unplug(core); core.link.steps = [60 * 1000]; } });
  const st = await until(async () => { const s = await rpc('tg:status'); return s.state === 'error' ? s : null; });
  assert.match(st.error, /Sem conexão com a internet/);
  assert.notEqual((await rpc('catalog:get')).status, 'ready');

  // O Wi-Fi conectou: as telas avisam (android/web/api.js) e o núcleo tenta na hora
  net.offline = false;
  assert.deepEqual(await rpc('app:resume'), { ok: true });
  const ready = await until(async () => { const s = await rpc('tg:status'); return s.state === 'ready' && s.channel ? s : null; });
  assert.equal(ready.error, null);
  const cat = await until(async () => { const s = await rpc('catalog:get'); return s.status === 'ready' ? s : null; });
  assert.equal(cat.catalog.works.length, 1, 'o acervo sincronizou depois que a rede voltou');
});

test('aberto sem internet: tenta de novo sozinho, numa cadeia só, até conectar', async (t) => {
  let net;
  const { core, rpc } = await startCore(t, { beforeStart: (c) => { net = unplug(c); c.link.steps = [50]; } });
  await until(() => net.attempts >= 3);
  // Vários avisos juntos (voltar ao app, a rede piscar) não multiplicam as tentativas
  await Promise.all([rpc('app:resume'), rpc('app:resume'), rpc('app:resume'), rpc('app:resume')]);
  await new Promise((r) => setTimeout(r, 120));
  const before = net.attempts;
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(net.attempts - before <= 9, `uma tentativa por vez (${net.attempts - before} em 400 ms)`);

  net.offline = false; // ninguém avisa: a próxima tentativa conecta
  await until(async () => (await rpc('tg:status')).state === 'ready');
  await until(async () => (await rpc('catalog:get')).status === 'ready');
  const after = net.attempts;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(net.attempts, after, 'conectado, para de tentar');
  assert.equal(core.telegram.status.state, 'ready');
});

test('atualização do app: as telas perguntam ao núcleo; na demonstração ele não procura nada', async (t) => {
  const { rpc, core } = await startCore(t);
  const st = await rpc('update:status');
  assert.equal(st.state, 'dev');
  assert.equal(st.mobile, true);
  assert.equal(st.current, '9.9.9');
  assert.equal((await rpc('update:check')).state, 'dev');
  assert.equal((await rpc('update:download')).state, 'dev');
  assert.equal((await rpc('update:permission', true)).needsPermission, true);
  assert.equal((await rpc('update:installFailed', 'failed')).ok, false);
  assert.equal(fs.existsSync(path.join(core.dataDir, 'atualizacao')), false);
});
