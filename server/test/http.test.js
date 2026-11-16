// O servidor inteiro, pelo lado de fora: entrada com senha, proteção das chamadas, ponte com
// o núcleo, avisos para a aba aberta, arquivos da interface e o diagnóstico.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { ServerCore } = require('../src/main/server-core');
const { Auth } = require('../src/main/auth');
const { WebServer, COOKIE } = require('../src/main/http-server');

const SENHA = 'biblioteca-de-teste';
const WEB = path.join(__dirname, '..', 'src', 'web');

async function boot(t, { password = SENHA } = {}) {
  const configDir = tmpDir('alexandria-srv-cfg-');
  const libraryDir = tmpDir('alexandria-srv-hd-');
  const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir, manageTmp: false, volume: { inContainer: false } });
  core.init();
  const auth = new Auth({ file: path.join(configDir, 'auth.json') });
  const web = new WebServer({ core, auth, webDir: WEB, port: 0, host: '127.0.0.1' });
  core.start();
  await web.start();
  t.after(async () => { core.shutdown(); await web.stop(); });
  const base = `http://127.0.0.1:${web.port}`;
  const post = (url, body, { cookie, headers = {} } = {}) => fetch(base + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body || {}),
  });
  const get = (url, { cookie } = {}) => fetch(base + url, { headers: cookie ? { Cookie: cookie } : {} });
  const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
  let cookie = '';
  if (password) cookie = cookieOf(await post('/api/auth/setup', { password }));
  const rpc = async (channel, ...args) => (await post(`/api/rpc/${channel}`, { args }, { cookie })).json();
  return { core, auth, web, base, post, get, cookieOf, cookie, rpc, configDir, libraryDir };
}

test('capas para escolher: /media/escolha/<lote>/<n>.jpg só com a sessão e só o que está no lote', async (t) => {
  const s = await boot(t);
  await s.rpc('library:init', {});
  const dir = tmpDir('alexandria-srv-imgs-');
  fs.writeFileSync(path.join(dir, '01.jpg'), await require('sharp')({ create: { width: 300, height: 450, channels: 3, background: '#a33' } }).jpeg().toBuffer());
  const r = await s.core.picks.fromFiles([{ file: dir, format: 'cbz', folder: true }]);
  assert.equal(r.items.length, 1);
  const url = `/media/escolha/${r.set}/${r.items[0].name}`;
  const ok = await s.get(url, { cookie: s.cookie });
  assert.deepEqual([ok.status, ok.headers.get('content-type')], [200, 'image/jpeg']);
  assert.ok((await ok.arrayBuffer()).byteLength > 500);
  assert.equal((await s.get(url)).status, 401);
  for (const bad of [`/media/escolha/${r.set}/9.jpg`, `/media/escolha/${r.set}/..%2F..%2Fsettings.json`, `/media/escolha/${r.set}`, '/media/escolha/0123456789abcdef/1.jpg']) {
    assert.equal((await s.get(bad, { cookie: s.cookie })).status, 404, bad);
  }
});

test('primeiro acesso → criar a senha → entrar e sair; o cookie não é legível por scripts', async (t) => {
  const s = await boot(t, { password: null });
  assert.deepEqual(await (await s.get('/api/health')).json(), { ok: true });
  let st = await (await s.get('/api/auth/state')).json();
  assert.equal(st.needsSetup, true);
  assert.equal(st.authenticated, false);
  assert.equal(st.app.version, '9.9.9');

  assert.match((await (await s.post('/api/auth/setup', { password: 'curta' })).json()).error, /pelo menos 8/);
  const res = await s.post('/api/auth/setup', { password: SENHA });
  assert.equal((await res.json()).ok, true);
  const setCookie = res.headers.get('set-cookie');
  assert.match(setCookie, new RegExp(`^${COOKIE}=[\\w-]{40,}; Path=/; HttpOnly; SameSite=Strict; Max-Age=\\d+$`));
  const cookie = s.cookieOf(res);
  assert.equal((await (await s.get('/api/auth/state', { cookie })).json()).authenticated, true);
  assert.equal((await (await s.post('/api/auth/setup', { password: 'outra-senha-123' })).json()).code, 'ALREADY_SETUP');

  const wrong = await (await s.post('/api/auth/login', { password: 'senha-errada-1' })).json();
  assert.deepEqual([wrong.ok, wrong.error], [false, 'Senha incorreta.']);
  const other = s.cookieOf(await s.post('/api/auth/login', { password: SENHA }));
  assert.notEqual(other, cookie);
  assert.equal((await (await s.post('/api/auth/sessions', {}, { cookie })).json()).sessions, 2);

  const out = await s.post('/api/auth/logout', {}, { cookie });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  st = await (await s.get('/api/auth/state', { cookie })).json();
  assert.equal(st.authenticated, false);
  assert.equal((await (await s.get('/api/auth/state', { cookie: other })).json()).authenticated, true, 'o outro navegador continua');
});

test('sem a sessão nada do núcleo responde; pedidos de outro site são recusados', async (t) => {
  const s = await boot(t);
  assert.equal((await s.post('/api/rpc/app:info', { args: [] })).status, 401);
  assert.equal((await s.post('/api/rpc/library:init', { args: [{}] }, { cookie: `${COOKIE}=inventado` })).status, 401);
  assert.equal((await s.get('/api/events')).status, 401);
  assert.equal((await s.post('/api/auth/logout-all', {})).status, 401);
  assert.equal((await s.post('/api/auth/change', { current: SENHA, next: 'nova-senha-123' })).status, 401);

  // Com a sessão, mas sem o cabeçalho da interface (um formulário de outra página não consegue mandá-lo)
  const bare = await fetch(`${s.base}/api/rpc/library:init`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: s.cookie }, body: '{"args":[{}]}' });
  assert.equal(bare.status, 403);
  // Com o cabeçalho, mas vindo de outra origem
  const cross = await s.post('/api/rpc/library:init', { args: [{}] }, { cookie: s.cookie, headers: { Origin: 'http://site-malicioso.example' } });
  assert.equal(cross.status, 403);
  assert.equal((await s.rpc('library:status')).state, 'unset', 'nenhum dos pedidos recusados preparou a biblioteca');
  // A própria origem passa
  const same = await s.post('/api/rpc/app:info', { args: [] }, { cookie: s.cookie, headers: { Origin: s.base } });
  assert.equal((await same.json()).version, '9.9.9');

  assert.equal((await s.get('/api/rpc/app:info', { cookie: s.cookie })).status, 404, 'as funções só aceitam POST');
  const big = await s.post('/api/rpc/app:info', { args: ['x'.repeat(1024 * 1024 + 10)] }, { cookie: s.cookie });
  assert.equal(big.status, 413);
  const broken = await fetch(`${s.base}/api/rpc/app:info`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1', Cookie: s.cookie }, body: '{ quebrado' });
  assert.equal(broken.status, 400);
});

test('ponte com o núcleo: funções por nome, erro com texto para a pessoa e função desconhecida', async (t) => {
  const s = await boot(t);
  const info = await s.rpc('app:info');
  assert.equal(info.name, 'Alexandria');
  assert.equal(info.server, true);
  assert.equal((await s.rpc('nao:existe')).code, 'UNKNOWN_CHANNEL');
  const bad = await s.rpc('settings:set', { theme: 'rosa' });
  assert.deepEqual([bad.ok, bad.error], [false, 'Tema inválido.']);
  const ok = await s.rpc('settings:set', { theme: 'dark', libraryId: 'tentativa-de-trocar', session: 'x' });
  assert.equal(ok.settings.theme, 'dark');
  assert.equal(ok.settings.libraryId, null, 'a interface não troca o código da biblioteca');
  assert.equal(ok.settings.has_session, false, 'nem grava segredos por esse caminho');
  s.core.handle('teste:explode', () => { throw new Error('ENOSPC: no space left on device'); });
  assert.equal((await s.rpc('teste:explode')).error, 'Não há espaço livre no disco.');
});

test('biblioteca pela interface: preparar, e os avisos chegam na aba aberta', async (t) => {
  const s = await boot(t);
  const res = await s.get('/api/events', { cookie: s.cookie });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const seen = [];
  let buf = '';
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      buf += Buffer.from(value).toString('utf8');
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const p of parts) { const line = p.split('\n').find((l) => l.startsWith('data: ')); if (line) seen.push(JSON.parse(line.slice(6))); }
    }
  })();
  const until = async (fn) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > 4000) throw new Error('o aviso não chegou'); await new Promise((r) => setTimeout(r, 10)); } };

  fs.writeFileSync(path.join(s.libraryDir, 'ja-estava-aqui.txt'), 'x');
  const needs = await s.rpc('library:init', {});
  assert.equal(needs.code, 'NOT_EMPTY');
  const done = await s.rpc('library:init', { confirmNotEmpty: true });
  assert.equal(done.status.state, 'ok');
  await until(() => seen.some((e) => e.channel === 'library:status' && e.data.state === 'ok'));
  assert.ok(fs.existsSync(path.join(s.libraryDir, '.alexandria-volume')));
  assert.equal(s.core.settings.get('libraryId'), done.status.id);

  s.core.toast('info', 'aviso de teste');
  await until(() => seen.some((e) => e.channel === 'toast' && e.data.message === 'aviso de teste'));

  // Sair de todos encerra também a conexão de avisos dos outros navegadores
  const other = s.cookieOf(await s.post('/api/auth/login', { password: SENHA }));
  await s.post('/api/auth/logout-all', {}, { cookie: other });
  await pump;
  assert.equal((await s.get('/api/auth/state', { cookie: s.cookie })).status, 200);
  assert.equal((await (await s.get('/api/auth/state', { cookie: s.cookie })).json()).authenticated, false);
});

test('arquivos da interface: tipos certos, sem cache teimoso e sem sair da pasta', async (t) => {
  const s = await boot(t, { password: null });
  const home = await s.get('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await home.text(), /<div id="app">/);
  for (const [file, type] of [['/app.js', 'text/javascript'], ['/api.js', 'text/javascript'], ['/theme.js', 'text/javascript'], ['/styles.css', 'text/css'], ['/icon.svg', 'image/svg+xml'], ['/shared/base.css', 'text/css'], ['/shared/ui.js', 'text/javascript'], ['/shared/fonts/geist-latin.woff2', 'font/woff2']]) {
    const r = await s.get(file);
    assert.equal(r.status, 200, file);
    assert.ok(r.headers.get('content-type').startsWith(type), file);
  }
  const first = await s.get('/styles.css');
  const again = await fetch(`${s.base}/styles.css`, { headers: { 'If-None-Match': first.headers.get('etag') } });
  assert.equal(again.status, 304);
  for (const bad of ['/../main/index.js', '/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/shared/../../main/auth.js', '/nao-existe.js', '/shared']) {
    const r = await fetch(`${s.base}${bad}`);
    assert.equal(r.status, 404, bad);
    assert.equal((await r.text()).includes('require('), false, bad);
  }
  assert.equal((await fetch(`${s.base}/app.js`, { method: 'DELETE' })).status, 405);
});

test('diagnóstico: mostra a situação do HD, do servidor e da rede, com onde corrigir', async (t) => {
  const s = await boot(t);
  let checks = await s.rpc('diag:run');
  const by = (id) => checks.find((c) => c.id === id);
  assert.ok(Array.isArray(checks));
  assert.equal(by('library').state, 'warn');
  assert.match(by('library').detail, /ainda não foi preparada/);
  assert.deepEqual(by('library').fix, { id: 'open:home', label: 'Abrir o Painel' });
  assert.equal(by('config').state, 'ok');
  assert.equal(by('secrets').state, 'ok');
  assert.match(by('version').detail, /Versão 9\.9\.9/);
  assert.ok(by('internet'));
  for (const c of checks) assert.ok(c.group && c.label && c.detail && ['ok', 'warn', 'error', 'busy'].includes(c.state), c.id);

  await s.rpc('library:init', {});
  checks = await s.rpc('diag:run');
  assert.equal(by('library').state, 'ok');
  assert.match(by('space').detail, /livres de/);

  fs.rmSync(path.join(s.libraryDir, '.alexandria-volume'));
  checks = await s.rpc('diag:run');
  assert.equal(by('library').state, 'error');
  assert.match(by('library').detail, /HD pode estar desligado/);
});

test('os temporários do processo vão para dentro da biblioteca quando ela está ligada', async () => {
  const configDir = tmpDir('alexandria-srv-cfg-');
  const libraryDir = tmpDir('alexandria-srv-hd-');
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir, volume: { inContainer: false } });
  try {
    core.init();
    core.start();
    assert.equal(process.env.TMPDIR, path.join(configDir, 'tmp'), 'sem biblioteca: na pasta de configurações');
    core.library.init();
    assert.equal(process.env.TMPDIR, path.join(libraryDir, '.tmp'));
    assert.equal(process.env.TEMP, path.join(libraryDir, '.tmp'));
    fs.rmSync(path.join(libraryDir, '.alexandria-volume'));
    core.library.inspect();
    assert.equal(process.env.TMPDIR, path.join(configDir, 'tmp'), 'HD saiu: volta para as configurações');
  } finally {
    core.shutdown();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
