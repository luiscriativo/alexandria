// Atualização do app de Android pelo próprio app (android/node-src/apk-updater.js), com um
// servidor local fazendo o papel do GitHub: conferir a versão, baixar com andamento, cancelar,
// recusar arquivo errado e não deixar sobras na pasta.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { tmpDir } = require('../../scripts/test-tmp');
const { ApkUpdater, newer } = require('../node-src/apk-updater');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('não aconteceu a tempo');
    await sleep(20);
  }
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * O "GitHub" dos testes: /latest.json (a última versão, como a API devolve) e /baixar/<nome>.
 * release: { version, files: { nome: Buffer }, digest?: false, size?: n, url?: (nome) => string, slow?: ms por pedaço }
 */
async function feed(t, release) {
  const state = { release, hits: { latest: 0, download: 0 }, fail: 0 };
  const server = http.createServer(async (req, res) => {
    const r = state.release;
    if (state.fail) { res.writeHead(state.fail); res.end('{}'); return; }
    if (req.url === '/latest.json') {
      state.hits.latest++;
      if (!r) { res.writeHead(404); res.end('{}'); return; }
      const assets = Object.entries(r.files || {}).map(([name, buf]) => ({
        name, size: r.size ?? buf.length, digest: r.digest === false ? null : `sha256:${r.digest || sha(buf)}`,
        browser_download_url: r.url ? r.url(name) : `${state.base}baixar/${name}`,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag_name: `v${r.version}`, html_url: 'https://exemplo.invalid/pagina', assets }));
      return;
    }
    const m = /^\/baixar\/(.+)$/.exec(req.url);
    const buf = m && r?.files?.[decodeURIComponent(m[1])];
    if (!buf) { res.writeHead(404); res.end(); return; }
    state.hits.download++;
    res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': buf.length });
    const step = Math.ceil(buf.length / 8);
    for (let i = 0; i < buf.length; i += step) {
      if (res.destroyed) return;
      res.write(buf.subarray(i, i + step));
      if (r.slow) await sleep(r.slow);
    }
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.base = `http://127.0.0.1:${server.address().port}/`;
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return state;
}

function updater(t, { version = '0.9.0', feedUrl, dir, enabled } = {}) {
  const folder = dir || path.join(tmpDir('alx-apk-'), 'atualizacao');
  const u = new ApkUpdater({ version, dir: folder, feed: feedUrl, enabled, timers: false });
  const seen = [];
  u.on('status', (st) => seen.push(st));
  t.after(() => { u.stop(); fs.rmSync(path.dirname(folder), { recursive: true, force: true, maxRetries: 5 }); });
  return { u, dir: folder, seen, files: () => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []) };
}

const APK = crypto.randomBytes(300 * 1024);

test('qual versão é mais nova', () => {
  assert.equal(newer('0.10.0', '0.9.3'), true);
  assert.equal(newer('0.9.1', '0.9.0'), true);
  assert.equal(newer('1.0.0', '0.99.99'), true);
  assert.equal(newer('0.9.0', '0.9.0'), false);
  assert.equal(newer('0.8.9', '0.9.0'), false);
  assert.equal(newer('v0.9.1', '0.9.0'), true);
});

test('demonstração e APK de teste sem servidor local: não procura nada e limpa a pasta', async (t) => {
  const { u, dir, files } = updater(t, { enabled: false });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Alexandria-9.9.9-android.apk'), 'sobra');
  fs.writeFileSync(path.join(dir, 'Alexandria-9.9.9-android.apk.part'), 'sobra');
  u.start();
  assert.equal(u.status.state, 'dev');
  assert.equal(u.status.mobile, true);
  assert.deepEqual(files(), []);
  assert.equal((await u.check(true)).state, 'dev');
  assert.equal((await u.download()).state, 'dev');
});

test('só um servidor local pode fazer o papel do GitHub', (t) => {
  assert.equal(updater(t, { feedUrl: 'http://10.0.2.2:8600/' }).u.feed, 'http://10.0.2.2:8600/');
  assert.equal(updater(t, { feedUrl: 'http://127.0.0.1:8600/' }).u.feed, 'http://127.0.0.1:8600/');
  assert.equal(updater(t, { feedUrl: 'https://outro-lugar.example/' }).u.feed, null);
  assert.equal(updater(t, { feedUrl: 'http://192.168.0.5:8600/' }).u.feed, null);
});

test('já está na versão mais recente', async (t) => {
  const f = await feed(t, { version: '0.9.0', files: { 'Alexandria-0.9.0-android.apk': APK } });
  const { u } = updater(t, { feedUrl: f.base });
  let upToDate = 0;
  u.on('up-to-date', () => upToDate++);
  u.start();
  assert.equal((await u.check(true)).state, 'not-available');
  assert.equal(upToDate, 1);
  assert.ok(u.status.checkedAt > 0);
  await u.check(false); // a conferência sozinha não avisa
  assert.equal(upToDate, 1);
});

test('acha a versão nova, baixa com andamento e deixa pronta para instalar', async (t) => {
  const f = await feed(t, { version: '0.10.0', slow: 60, files: { 'Alexandria-0.10.0-android.apk': APK, 'Alexandria-0.10.0-win-x64-setup.exe': Buffer.from('outro') } });
  const { u, dir, seen, files } = updater(t, { feedUrl: f.base });
  u.start();
  const st = await u.check(true);
  assert.equal(st.state, 'available');
  assert.equal(st.version, '0.10.0');
  assert.equal(st.current, '0.9.0');
  assert.equal(st.total, APK.length);
  assert.equal(st.notesUrl, 'https://github.com/luiscriativo/alexandria/releases/tag/v0.10.0');
  assert.deepEqual(files(), []); // nada é baixado sem a pessoa pedir

  const done = await u.download();
  assert.equal(done.state, 'downloaded');
  assert.equal(done.percent, 100);
  assert.deepEqual(files(), ['Alexandria-0.10.0-android.apk']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'Alexandria-0.10.0-android.apk')), APK);
  const during = seen.filter((s) => s.state === 'downloading');
  assert.ok(during.length >= 3, 'o andamento chega várias vezes');
  assert.ok(during.some((s) => s.percent > 0 && s.percent < 100 && s.transferred > 0 && s.bytesPerSecond > 0));
  assert.ok(during.every((s) => s.total === APK.length));
});

test('cancelar o download apaga o que já veio e a versão continua disponível', async (t) => {
  const f = await feed(t, { version: '0.10.0', slow: 150, files: { 'Alexandria-0.10.0-android.apk': APK } });
  const { u, files } = updater(t, { feedUrl: f.base });
  u.start();
  await u.check(true);
  let canceled = 0;
  u.on('canceled', () => canceled++);
  const running = u.download();
  await until(() => u.status.transferred > 0);
  assert.deepEqual(files(), ['Alexandria-0.10.0-android.apk.part']);
  u.cancel();
  const st = await running;
  assert.equal(st.state, 'available');
  assert.equal(st.percent, 0);
  assert.equal(canceled, 1);
  assert.deepEqual(files(), []);
  // Dá para baixar de novo em seguida
  f.release.slow = 0;
  assert.equal((await u.download()).state, 'downloaded');
});

test('arquivo corrompido ou cortado é recusado e não fica no aparelho', async (t) => {
  // O conteúdo não confere com a assinatura de conferência publicada
  let f = await feed(t, { version: '0.10.0', digest: sha(Buffer.from('outro arquivo')), files: { 'Alexandria-0.10.0-android.apk': APK } });
  let x = updater(t, { feedUrl: f.base });
  let failed = 0;
  x.u.on('failed', () => failed++);
  x.u.start();
  await x.u.check(true);
  let st = await x.u.download();
  assert.equal(st.state, 'error');
  assert.match(st.error, /incompleto ou corrompido/);
  assert.equal(failed, 1);
  assert.deepEqual(x.files(), []);

  // Chegou menos do que o release diz que o arquivo tem (sem assinatura de conferência)
  f = await feed(t, { version: '0.10.0', digest: false, size: APK.length + 10, files: { 'Alexandria-0.10.0-android.apk': APK } });
  x = updater(t, { feedUrl: f.base });
  x.u.start();
  await x.u.check(true);
  st = await x.u.download();
  assert.equal(st.state, 'error');
  assert.deepEqual(x.files(), []);
  // "Tentar de novo": confere outra vez e a versão volta a ser oferecida
  f.release.size = undefined;
  assert.equal((await x.u.check(true)).state, 'available');
  assert.equal((await x.u.download()).state, 'downloaded');
});

test('versão publicada sem o APK não é oferecida; endereço de fora é recusado', async (t) => {
  let f = await feed(t, { version: '0.10.0', files: { 'Alexandria-0.10.0-win-x64-setup.exe': Buffer.from('só o do computador') } });
  let x = updater(t, { feedUrl: f.base });
  x.u.start();
  assert.equal((await x.u.check(true)).state, 'not-available');

  f = await feed(t, { version: '0.10.0', files: { 'Alexandria-0.10.0-android.apk': APK }, url: (name) => `http://outro-lugar.example/${name}` });
  x = updater(t, { feedUrl: f.base });
  x.u.start();
  const st = await x.u.check(true);
  assert.equal(st.state, 'error');
  assert.match(st.error, /não é o do Alexandria/);
  assert.equal(f.hits.download, 0);
  assert.equal((await x.u.download()).state, 'error'); // nada para baixar
  assert.deepEqual(x.files(), []);
});

test('sem conexão: a conferência sozinha não incomoda; a pedida avisa', async (t) => {
  const f = await feed(t, { version: '0.10.0', files: { 'Alexandria-0.10.0-android.apk': APK } });
  const { u } = updater(t, { feedUrl: f.base });
  u.start();
  f.fail = 503;
  let failed = 0;
  u.on('failed', () => failed++);
  assert.equal((await u.check(false)).state, 'idle');
  assert.equal(failed, 0);
  const st = await u.check(true);
  assert.equal(st.state, 'error');
  assert.ok(st.error.length > 10);
  assert.equal(failed, 1);
  f.fail = 403;
  assert.match((await u.check(true)).error, /limitou as consultas/);
  f.fail = 0;
  assert.equal((await u.check(true)).state, 'available');
});

test('"mais tarde": a versão baixada fica guardada, não é baixada de novo e sai depois de instalada', async (t) => {
  const f = await feed(t, { version: '0.10.0', files: { 'Alexandria-0.10.0-android.apk': APK } });
  const first = updater(t, { feedUrl: f.base });
  first.u.start();
  await first.u.check(true);
  await first.u.download();
  assert.equal(f.hits.download, 1);
  first.u.stop();

  // Fechou e abriu o app: já aparece pronta, antes mesmo de conferir no GitHub
  const again = new ApkUpdater({ version: '0.9.0', dir: first.dir, feed: f.base, timers: false });
  again.start();
  assert.equal(again.status.state, 'downloaded');
  assert.equal(again.status.version, '0.10.0');
  assert.equal(again.status.resumed, true);
  assert.equal((await again.check(false)).state, 'downloaded');
  assert.equal(f.hits.download, 1);
  // Sem conexão, a conferência pedida não tira a versão pronta da tela
  f.fail = 503;
  assert.equal((await again.check(true)).state, 'downloaded');
  f.fail = 0;

  // Saiu uma mais nova nesse meio-tempo: a guardada não serve mais
  f.release = { version: '0.11.0', files: { 'Alexandria-0.11.0-android.apk': APK } };
  const st = await again.check(true);
  assert.equal(st.state, 'available');
  assert.equal(st.version, '0.11.0');
  assert.deepEqual(first.files(), []);
  await again.download();
  assert.deepEqual(first.files(), ['Alexandria-0.11.0-android.apk']);

  // Instalou (o app abre na versão nova): o arquivo sai do aparelho
  const updated = new ApkUpdater({ version: '0.11.0', dir: first.dir, feed: f.base, timers: false });
  updated.start();
  assert.equal(updated.status.state, 'idle');
  assert.deepEqual(first.files(), []);
});

test('APK de teste só aceita o APK de teste; o publicado não serve para ele', async (t) => {
  const f = await feed(t, { version: '0.10.0', files: { 'Alexandria-0.10.0-android.apk': APK } });
  const x = updater(t, { version: '0.9.0-teste', feedUrl: f.base });
  x.u.start();
  assert.equal(x.u.status.current, '0.9.0');
  assert.equal((await x.u.check(true)).state, 'not-available');
  f.release = { version: '0.10.0', files: { 'Alexandria-0.10.0-android-teste.apk': APK, 'Alexandria-0.10.0-android.apk': Buffer.from('publicado') } };
  assert.equal((await x.u.check(true)).state, 'available');
  await x.u.download();
  assert.deepEqual(x.files(), ['Alexandria-0.10.0-android-teste.apk']);
});

test('a permissão que falta e os motivos de o Android não abrir a instalação', async (t) => {
  const f = await feed(t, { version: '0.10.0', files: { 'Alexandria-0.10.0-android.apk': APK } });
  const { u, files, seen } = updater(t, { feedUrl: f.base });
  u.start();
  await u.check(true);
  await u.download();
  assert.equal(u.setNeedsPermission(true).needsPermission, true);
  const n = seen.length;
  u.setNeedsPermission(true); // sem mudança, sem aviso repetido
  assert.equal(seen.length, n);
  assert.equal(u.setNeedsPermission(false).needsPermission, false);

  // O Android só não abriu a tela: a versão continua pronta
  let r = u.installFailed('failed');
  assert.equal(r.ok, false);
  assert.equal(u.status.state, 'downloaded');
  assert.deepEqual(files(), ['Alexandria-0.10.0-android.apk']);
  // O arquivo não serve (outra assinatura): sai do aparelho e a tela diz por quê
  r = u.installFailed('signature');
  assert.match(r.error, /mesma assinatura/);
  assert.equal(u.status.state, 'error');
  assert.deepEqual(files(), []);
  assert.match(u.installFailed('other-app').error, /versão de teste/);
});
