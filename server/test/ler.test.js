// Ler no navegador: o acervo no formato das telas do leitor, abrir HQ / PDF / livro pelas rotas
// de leitura (sempre atrás da sessão), progresso guardado no servidor, baixar com nome legível
// e as telas servidas em /ler/. No fim, o fuso horário do servidor.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { Auth } = require('../src/main/auth');
const { WebServer } = require('../src/main/http-server');
const { ServerCore } = require('../src/main/server-core');
const { MAX_OPEN } = require('../src/main/reading');
const { makeCbz, makePdf, makeEpub, boot, wait } = require('./helpers');

const SENHA = 'biblioteca-de-teste';

/** Servidor web por cima de uma biblioteca de teste, já com a sessão aberta. */
async function web(t) {
  const s = boot();
  const auth = new Auth({ file: path.join(s.configDir, 'auth.json') });
  const server = new WebServer({ core: s.core, auth, webDir: path.join(__dirname, '..', 'src', 'web'), port: 0, host: '127.0.0.1' });
  await server.start();
  t.after(async () => { s.core.shutdown(); await server.stop(); });
  const base = `http://127.0.0.1:${server.port}`;
  const cookie = `alx_sessao=${await auth.setup(SENHA)}`;
  const get = (url, headers = {}) => fetch(base + url, { headers: { Cookie: cookie, ...headers }, redirect: 'manual' });
  const anon = (url, init = {}) => fetch(base + url, { redirect: 'manual', ...init });
  const rpc = async (channel, ...args) => (await fetch(`${base}/api/rpc/${channel}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1', Cookie: cookie }, body: JSON.stringify({ args }) })).json();
  const events = [];
  s.core.on('event', (channel, data) => events.push({ channel, data }));
  return { ...s, base, cookie, get, anon, rpc, events };
}

/** Guarda na biblioteca o que estiver na entrada e devolve as obras novas. */
async function saveAll(s) {
  await s.core.inbox.scan();
  const before = new Set(s.core.store.works.map((w) => w.id));
  await s.core.inbox.commit([]);
  return s.core.store.works.filter((w) => !before.has(w.id));
}

const until = async (fn, what = 'a condição') => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > 5000) throw new Error(`${what} não aconteceu`); await wait(10); } };

test('acervo para as telas do leitor: vazio, pronto, sem caminhos do disco e obra sem arquivo', async (t) => {
  const s = await web(t);
  const info = await s.rpc('app:info');
  assert.equal(info.server, true);
  assert.equal(info.imageBase, '/media/capa/');
  assert.equal((await s.rpc('reader:catalog')).status, 'no-catalog');

  await makeCbz(path.join(s.entrada, 'Patrulha 004.cbz'), { pages: 4 });
  await makeEpub(path.join(s.entrada, 'autora - o livro.epub'), { title: 'O Livro' });
  const [hq, livro] = (await saveAll(s)).sort((a, b) => a.format.localeCompare(b.format));
  assert.deepEqual([hq.format, livro.format], ['cbz', 'epub']);

  const st = await s.rpc('reader:catalog');
  assert.equal(st.status, 'ready');
  assert.equal(st.catalog.works.length, 2);
  const w = st.catalog.works.find((x) => x.id === hq.id);
  assert.equal(w.file.messageId, hq.id, 'o identificador do arquivo é o da obra');
  assert.equal(w.file.size, hq.local.size);
  assert.equal(w.file.mimeType, 'application/vnd.comicbook+zip');
  assert.equal(w.cover.messageId, hq.id);
  assert.ok(w.cover.width > 0 && w.cover.height > 0);
  assert.equal(w.pages, 4);
  assert.deepEqual(w.alternates, []);
  assert.equal('local' in w, false, 'nada de pastas do servidor para o navegador');
  assert.equal(JSON.stringify(st).includes(s.libraryDir.split(path.sep).pop()), false);

  // Arquivo que sumiu do HD: a obra continua na estante, mas sem o botão de ler
  fs.rmSync(path.join(s.core.store.dirOf(hq), hq.local.file));
  await s.core.store.reconcile();
  const gone = (await s.rpc('reader:catalog')).catalog.works.find((x) => x.id === hq.id);
  assert.equal(gone.file, null);
  const open = await s.rpc('reader:book:open', hq.id);
  assert.equal(open.ok, false);
  assert.match(open.error, /não foi encontrado no HD/);
  assert.equal((await s.rpc('reader:book:open', 'nao-existe')).code, 'NOT_FOUND');
});

test('HQ: páginas pelas rotas de leitura, só com a sessão, e a mesma obra aberta em duas abas', async (t) => {
  const s = await web(t);
  await makeCbz(path.join(s.entrada, 'Patrulha 004.cbz'), { pages: 5 });
  const [hq] = await saveAll(s);

  const a = await s.rpc('reader:book:open', hq.id);
  assert.equal(a.ok, true);
  assert.equal(a.book.type, 'pages');
  assert.equal(a.book.count, 5);
  assert.match(a.book.base, /^\/stream\/pg\/[0-9a-f]{36}\/[^/]+\/$/, 'endereço do próprio servidor, sem porta à parte');
  assert.equal(a.book.names.length, 5);

  const p0 = await s.get(`${a.book.base}0`);
  assert.equal(p0.status, 200);
  assert.equal(p0.headers.get('content-type'), 'image/jpeg');
  assert.equal(p0.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(p0.headers.get('access-control-allow-origin'), null, 'outro site não lê as páginas');
  const bytes = Buffer.from(await p0.arrayBuffer());
  assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xd8]);
  assert.equal((await s.get(`${a.book.base}4`)).status, 200);
  assert.equal((await s.get(`${a.book.base}5`)).status, 404, 'página que não existe');
  assert.equal((await s.anon(`${a.book.base}0`)).status, 401, 'sem a sessão, nada');
  assert.equal((await s.get(a.book.base.replace(/pg\/[0-9a-f]+/, `pg/${'0'.repeat(36)}`) + '0')).status, 404, 'código errado no endereço');
  await until(() => s.events.some((e) => e.channel === 'book:pages' && e.data.key === a.book.key && e.data.ready === 5), 'o aviso de páginas prontas');

  // Segunda aba: recebe o mesmo livro (não recomeça a extração) e o aviso do que já está pronto
  const seen = s.events.length;
  const b = await s.rpc('reader:book:open', hq.id);
  assert.deepEqual(b.book, a.book);
  await until(() => s.events.slice(seen).some((e) => e.channel === 'book:pages' && e.data.ready === 5), 'o aviso repetido para a segunda aba');
  // Uma aba fecha: a outra continua lendo
  await s.rpc('reader:book:close', a.book.key);
  assert.equal((await s.get(`${a.book.base}2`)).status, 200);
  // A última fecha: as páginas deixam de ser servidas
  await s.rpc('reader:book:close', a.book.key);
  assert.equal((await s.get(`${a.book.base}2`)).status, 404);
});

test('abas fechadas sem avisar: só as obras usadas por último continuam abertas', async (t) => {
  const s = await web(t);
  const total = MAX_OPEN + 2;
  for (let i = 1; i <= total; i++) await makeCbz(path.join(s.entrada, `Serie ${String(i).padStart(3, '0')}.cbz`), { pages: 2, color: { r: 20 * i, g: 80, b: 120 } });
  const works = (await saveAll(s)).sort((x, y) => Number(x.number) - Number(y.number));
  assert.equal(works.length, total);
  const books = [];
  for (const w of works) {
    const r = await s.rpc('reader:book:open', w.id);
    assert.equal(r.ok, true, r.error);
    books.push(r.book);
    assert.equal((await s.get(`${r.book.base}0`)).status, 200);
    await wait(5);
    // A primeira continua sendo lida enquanto as outras são abertas e largadas
    assert.equal((await s.get(`${books[0].base}1`)).status, 200);
  }
  assert.equal(s.core.reading.opened.size, MAX_OPEN);
  assert.equal(s.core.reading.opener.open_.size, MAX_OPEN);
  assert.equal((await s.get(`${books[0].base}0`)).status, 200, 'a que está em uso fica');
  assert.equal((await s.get(`${books[total - 1].base}0`)).status, 200, 'a mais recente fica');
  assert.equal((await s.get(`${books[1].base}0`)).status, 404, 'a largada há mais tempo fechou');

  // Desligar apaga as páginas extraídas (ficam na pasta de configurações, não no HD)
  const pagesDir = s.core.reading.pagesDir;
  assert.ok(pagesDir.startsWith(s.configDir));
  assert.ok(fs.readdirSync(pagesDir).length > 0);
  s.core.shutdown();
  assert.equal(fs.existsSync(pagesDir), false);
});

test('PDF por trechos e livro inteiro; os arquivos do PDF.js vêm do servidor', async (t) => {
  const s = await web(t);
  makePdf(path.join(s.entrada, 'Manual do Teste.pdf'), { pages: 3 });
  await makeEpub(path.join(s.entrada, 'autora - o livro.epub'), { title: 'O Livro' });
  const works = await saveAll(s);
  const pdf = works.find((w) => w.format === 'pdf');
  const livro = works.find((w) => w.format === 'epub');
  assert.ok(pdf, 'o PDF de teste foi aceito na importação');
  assert.equal(pdf.pages, 3);
  assert.ok(pdf.local.cover, 'a capa do PDF foi gerada no servidor');

  const a = await s.rpc('reader:book:open', pdf.id);
  assert.equal(a.book.type, 'pdf');
  assert.match(a.book.url, /^\/stream\/l\/[0-9a-f]{36}\/[0-9a-f]{16}$/);
  const disk = fs.readFileSync(path.join(s.core.store.dirOf(pdf), pdf.local.file));
  const part = await s.get(a.book.url, { Range: 'bytes=0-7' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'application/pdf');
  assert.equal(part.headers.get('content-range'), `bytes 0-7/${disk.length}`);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString('latin1'), '%PDF-1.4');
  const tail = await s.get(a.book.url, { Range: 'bytes=-6' });
  assert.equal(Buffer.from(await tail.arrayBuffer()).toString('latin1'), '%%EOF\n');
  assert.equal((await s.get(a.book.url, { Range: `bytes=${disk.length}-` })).status, 416);
  assert.equal((await s.anon(a.book.url)).status, 401);

  const b = await s.rpc('reader:book:open', livro.id);
  assert.equal(b.book.type, 'ebook');
  assert.equal(b.book.format, 'epub');
  const whole = await s.get(b.book.url);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), 'application/epub+zip');
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(fs.readFileSync(path.join(s.core.store.dirOf(livro), livro.local.file))));

  // O leitor de PDF: o programa vem como arquivo da interface; fontes e mapas, pelas rotas de leitura
  const assets = await s.rpc('reader:book:assets');
  assert.match(assets.pdfjs, /^\/stream\/s\/[0-9a-f]{36}\/pdfjs\/$/);
  const lib = await s.anon('/node_modules/pdfjs-dist/build/pdf.mjs');
  assert.equal(lib.status, 200);
  assert.ok(lib.headers.get('content-type').startsWith('text/javascript'));
  assert.equal((await s.anon('/node_modules/pdfjs-dist/build/pdf.worker.mjs', { method: 'HEAD' })).status, 200);
  const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const font = fs.readdirSync(path.join(pdfjsDir, 'standard_fonts')).find((f) => /\.(pfb|ttf)$/.test(f));
  assert.equal((await s.get(`${assets.pdfjs}standard_fonts/${font}`)).status, 200);
  assert.equal((await s.anon(`${assets.pdfjs}standard_fonts/${font}`)).status, 401);
  for (const bad of ['/node_modules/pdfjs-dist/%2e%2e/%2e%2e/package.json', '/node_modules/pdfjs-dist/..%2f..%2fpackage.json', '/node_modules/sharp/package.json', `${assets.pdfjs}%2e%2e/%2e%2e/package.json`]) {
    const r = await s.get(bad);
    assert.equal(r.status, 404, bad);
    assert.equal((await r.text()).includes('"dependencies"'), false, bad);
  }
});

test('progresso de leitura fica no servidor, por biblioteca, e sobrevive a religar', async (t) => {
  const s = await web(t);
  await makeCbz(path.join(s.entrada, 'Patrulha 004.cbz'), { pages: 8 });
  const [hq] = await saveAll(s);
  assert.deepEqual(await s.rpc('reader:progress:all'), {});

  const p = await s.rpc('reader:progress:update', hq.id, { page: 3, pages: 8, fraction: 0.5, label: 'Pág. 4' });
  assert.equal(p.page, 3);
  assert.equal(p.finished, false);
  assert.equal(p.days.length, 1);
  assert.equal((await s.rpc('reader:progress:all'))[hq.id].fraction, 0.5);
  assert.equal(await s.rpc('reader:progress:update', '', { page: 1 }), null);

  const file = path.join(s.configDir, `leitura-${s.core.store.libraryId.slice(0, 8)}.json`);
  s.core.reading.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[hq.id].page, 3);
  assert.equal(fs.existsSync(path.join(s.libraryDir, path.basename(file))), false, 'o progresso não vai para o HD');

  const done = await s.rpc('reader:progress:finished', hq.id, true);
  assert.equal(done.finished, true);
  assert.equal(done.fraction, 1);
  s.core.shutdown();

  const again = s.reopen();
  t.after(() => again.shutdown());
  assert.equal(again.reading.progressAll()[hq.id].finished, true);
  assert.equal(again.reading.progressFinished(hq.id, false), null, 'marcar como não lida recomeça do início');
  assert.deepEqual(again.reading.progressAll(), {});
});

test('baixar: nome legível, retomar pela metade, outro formato e só com a sessão', async (t) => {
  const s = await web(t);
  await makeCbz(path.join(s.entrada, 'Ação Total 007.cbz'), { pages: 3 });
  const [hq] = await saveAll(s);
  const disk = fs.readFileSync(path.join(s.core.store.dirOf(hq), hq.local.file));

  assert.equal((await s.anon(`/baixar/${hq.id}`)).status, 401);
  const all = await s.get(`/baixar/${hq.id}`);
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('content-type'), 'application/vnd.comicbook+zip');
  assert.equal(Number(all.headers.get('content-length')), disk.length);
  const cd = all.headers.get('content-disposition');
  assert.match(cd, /^attachment; filename="Acao Total n 7\.cbz"; filename\*=UTF-8''/, cd);
  assert.equal(decodeURIComponent(cd.split("filename*=UTF-8''")[1]), 'Ação Total nº 7.cbz');
  assert.ok(Buffer.from(await all.arrayBuffer()).equals(disk));

  const part = await s.get(`/baixar/${hq.id}`, { Range: 'bytes=10-19' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 10-19/${disk.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(disk.subarray(10, 20)));
  const tail = await s.get(`/baixar/${hq.id}`, { Range: 'bytes=-5' });
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(disk.subarray(disk.length - 5)));
  assert.equal((await s.get(`/baixar/${hq.id}`, { Range: `bytes=${disk.length}-` })).status, 416);
  const head = await fetch(`${s.base}/baixar/${hq.id}`, { method: 'HEAD', headers: { Cookie: s.cookie } });
  assert.deepEqual([head.status, Number(head.headers.get('content-length'))], [200, disk.length]);
  assert.equal((await fetch(`${s.base}/baixar/${hq.id}`, { method: 'POST', headers: { Cookie: s.cookie } })).status, 405);

  // Quem baixava desistiu no meio (o leitor de PDF faz isso sempre): a leitura do arquivo fecha junto
  fs.writeFileSync(path.join(s.core.store.dirOf(hq), hq.local.file), Buffer.alloc(24 * 1024 * 1024, 7));
  const opened = [];
  const real = fs.createReadStream;
  fs.createReadStream = (...a) => { const rs = real(...a); opened.push(rs); return rs; };
  t.after(() => { fs.createReadStream = real; });
  await new Promise((resolve) => {
    const req = require('http').get(`${s.base}/baixar/${hq.id}`, { headers: { Cookie: s.cookie } }, (res) => res.once('data', () => { req.destroy(); resolve(); }));
    req.on('error', () => {});
  });
  const end = Date.now() + 4000;
  while (!opened[0]?.closed && Date.now() < end) await wait(20);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].closed, true, 'a leitura fechou sem ter chegado ao fim');
  assert.ok(opened[0].bytesRead < 24 * 1024 * 1024);

  assert.equal((await s.get(`/baixar/${hq.id}?formato=pdf`)).status, 404, 'formato que a obra não tem');
  assert.equal((await s.get('/baixar/nao-existe')).status, 404);
  assert.equal((await s.get('/baixar/..%2f..%2fauth.json')).status, 404);

  // Capa pelo endereço que as telas do leitor montam
  const capa = await s.get(`/media/capa/${hq.id}`);
  assert.equal(capa.status, 200);
  assert.equal(capa.headers.get('content-type'), 'image/jpeg');
  assert.equal((await s.get(`/media/capa/${hq.id}`, { 'If-None-Match': capa.headers.get('etag') })).status, 304);
  assert.equal((await s.anon(`/media/capa/${hq.id}`)).status, 401);
  assert.equal((await s.get('/media/capa/nao-existe')).status, 404);
});

test('telas em /ler/: os arquivos do leitor, a pasta comum e uma política de segurança sem scripts soltos', async (t) => {
  const s = await web(t);
  const bare = await s.anon('/ler');
  assert.deepEqual([bare.status, bare.headers.get('location')], [302, '/ler/']);
  const page = await s.anon('/ler/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/, 'scripts só do próprio servidor (os de dentro de um livro não rodam)');
  assert.equal(/script-src[^;]*(unsafe-inline|unsafe-eval'|blob:|data:)/.test(csp.replace("'wasm-unsafe-eval'", '')), false);
  assert.match(csp, /base-uri 'none'/);
  const html = await page.text();
  assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, 'nenhum script escrito dentro da página');
  // Tudo o que a página pede existe e vem com o tipo certo
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(https?:|data:|#)/.test(u));
  assert.ok(refs.includes('app.js') && refs.some((u) => u.endsWith('theme.js')) && refs.includes('api.js'));
  for (const ref of [...refs, 'viewer.js', 'shared/ui.js', 'shared/fonts/geist-latin.woff2']) {
    const r = await s.anon(new URL(ref, `${s.base}/ler/`).pathname);
    assert.equal(r.status, 200, ref);
    const type = r.headers.get('content-type');
    if (ref.endsWith('.js')) assert.ok(type.startsWith('text/javascript'), ref);
    if (ref.endsWith('.css')) assert.ok(type.startsWith('text/css'), ref);
  }
  assert.ok(html.indexOf('api.js') < html.indexOf('app.js'), 'a ponte com o servidor carrega antes das telas');
  // O cadastro continua com a política dele
  assert.equal(/wasm-unsafe-eval/.test((await s.anon('/')).headers.get('content-security-policy')), false);
  for (const bad of ['/ler/shared/../../main/auth.js', '/ler/%2e%2e/%2e%2e/main/auth.js', '/ler/nao-existe.js']) assert.equal((await s.anon(bad)).status, 404, bad);
});

test('fuso horário: sem TZ no servidor adota o do navegador; com TZ, respeita; relógio em UTC vira aviso', async () => {
  const saved = process.env.TZ;
  const make = () => {
    const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir: tmpDir('alexandria-tz-hd-'), manageTmp: false, volume: { inContainer: false } });
    core.init();
    return core;
  };
  const configDir = tmpDir('alexandria-tz-cfg-');
  const clock = async (core, opts) => (await core.diagnostics(opts)).find((c) => c.id === 'clock');
  try {
    // O Zima não informou o fuso (TZ vazio): o navegador informa e fica guardado
    delete process.env.TZ;
    let core = make();
    const bad = await core.invoke('app:timezone', ['Marte/Olympus']);
    assert.deepEqual([bad.ok, bad.error], [false, 'Fuso horário desconhecido.']);
    assert.equal(process.env.TZ, undefined);
    assert.deepEqual(await core.invoke('app:timezone', ['America/Sao_Paulo']), { ok: true, applied: true, timezone: 'America/Sao_Paulo' });
    assert.equal(process.env.TZ, 'America/Sao_Paulo');
    assert.equal(core.settings.get('timezone'), 'America/Sao_Paulo');
    const ok = await clock(core, { clientTz: 'America/Sao_Paulo' });
    assert.equal(ok.state, 'ok');
    assert.match(ok.detail, /America\/Sao_Paulo, o fuso do seu navegador/);
    core.shutdown();

    // Religou sem TZ: volta a usar o fuso guardado
    delete process.env.TZ;
    core = make();
    assert.equal(process.env.TZ, 'America/Sao_Paulo');
    core.shutdown();

    // O Zima informou um fuso: ele manda, e o do navegador não troca nada
    process.env.TZ = 'America/Manaus';
    core = make();
    assert.deepEqual(await core.invoke('app:timezone', ['Asia/Tokyo']), { ok: true, applied: false, timezone: 'America/Manaus' });
    assert.equal(process.env.TZ, 'America/Manaus');
    core.shutdown();

    // Servidor em UTC e a pessoa em outro fuso: o Diagnóstico explica o que fazer
    process.env.TZ = 'UTC';
    core = make();
    const warn = await clock(core, { clientTz: 'America/Sao_Paulo' });
    assert.equal(warn.state, 'warn');
    assert.match(warn.detail, /variável TZ com o valor America\/Sao_Paulo/);
    assert.equal((await clock(core, {})).state, 'ok', 'sem saber o fuso de quem olha, não há o que avisar');
    core.shutdown();
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
});

test('endereço http (sem crypto.subtle no navegador): o SHA-1 de reserva dá o mesmo resultado e não troca o do navegador', async () => {
  const vm = require('vm');
  const crypto = require('crypto');
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'ler', 'subtle.js'), 'utf8');
  // Navegador em http://192.168…: existe "crypto", mas sem "subtle"
  const plain = vm.createContext({ crypto: {} });
  vm.runInContext(code, plain);
  const hex = (buf) => Buffer.from(buf).toString('hex');
  for (const size of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 1000, 70000]) {
    const data = crypto.randomBytes(size);
    const want = crypto.createHash('sha1').update(data).digest('hex');
    assert.equal(hex(await plain.crypto.subtle.digest('SHA-1', new Uint8Array(data))), want, `${size} bytes`);
    assert.equal(hex(await plain.crypto.subtle.digest({ name: 'sha-1' }, data.buffer.slice(data.byteOffset, data.byteOffset + size))), want, `${size} bytes (ArrayBuffer)`);
  }
  assert.equal(hex(await plain.crypto.subtle.digest('SHA-1', new TextEncoder().encode('abc'))), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  await assert.rejects(plain.crypto.subtle.digest('SHA-256', new Uint8Array(1)), /https/);
  // Navegador em https ou localhost: fica o dele
  const own = { digest: () => 'do navegador' };
  const secure = vm.createContext({ crypto: { subtle: own } });
  vm.runInContext(code, secure);
  assert.equal(secure.crypto.subtle, own);
  // E a página do leitor carrega isso antes de tudo
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'ler', 'index.html'), 'utf8');
  assert.ok(html.indexOf('subtle.js') > 0 && html.indexOf('subtle.js') < html.indexOf('api.js'));
});
