// Estante pessoal no desktop: pastas e vários arquivos de uma vez, ficha editada à mão e a
// pesquisa com o Claude (com um "claude" de mentira, que responde como o de verdade).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Shelf } = require('../src/main/shared/shelf');
const { ShelfResearch, MODELS } = require('../src/main/shared/shelf-research');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { StreamServer } = require('../src/main/shared/stream-server');
const { zipFolder } = require('../src/main/shared/zip');
const { ReadingCache } = require('../src/main/library');
const http = require('http');
const { CoverPicks } = require('../src/main/shared/cover-picks');
const { keepAsIs, imageSize } = require('../src/main/shared/image-size');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('não aconteceu a tempo'); await new Promise((r) => setTimeout(r, 40)); } };

/** "claude" falso: lê o prompt e responde em stream-json; registra os argumentos de cada chamada. */
function fakeClaude(dir, body) {
  const js = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(js, `let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'chamadas.jsonl'))}, JSON.stringify({ args: process.argv.slice(2), refs: (input.match(/W\\d+ ·/g) || []).length }) + '\\n');const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');${body}});`);
  if (process.platform === 'win32') { const cmd = path.join(dir, 'claude.cmd'); fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`); return cmd; }
  const sh = path.join(dir, 'claude');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
  fs.chmodSync(sh, 0o755);
  return sh;
}

async function setup(t, claudeBody, { withCovers = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-estante-claude-'));
  const settings = { shelfChannelId: '', model: '', batch: 2 };
  const telegram = new FakeTelegramService({ dir: path.join(root, 'conta'), getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await telegram.connect();
  await telegram.useChannel('1001');
  const stream = new StreamServer({ resolveFile: async () => { throw new Error('não usado'); }, resolveImage: async () => null });
  await stream.start();
  const cache = new ReadingCache({ dir: path.join(root, 'obras'), telegram, getChannelId: () => '1001' });
  const shelf = new Shelf({ dir: path.join(root, 'estante'), telegram, stream, ReadingCache, cache, pagesDir: path.join(root, 'paginas'), getChannelId: () => settings.shelfChannelId, setChannelId: (id) => { settings.shelfChannelId = id; }, store: { publishDelayMs: 20, confirmDelayMs: 20 } });
  const exe = claudeBody ? fakeClaude(root, claudeBody) : '';
  // Como no leitor: as capas achadas ficam numa pasta temporária, do jeito que vieram da internet
  const picks = withCovers ? new CoverPicks({ dir: () => path.join(root, 'estante', 'capas-achadas'), imaging: keepAsIs, exposeFiles: true, keep: 52 }) : null;
  const research = new ShelfResearch({ shelf, dir: path.join(root, 'estante'), getSettings: () => ({ model: settings.model, batch: settings.batch, path: exe }), ...(picks ? { picks, fileUrl: (file) => stream.registerLocal(file, 'image/*') } : {}) });
  t.after(async () => { shelf.flush(); await stream.stop(); await new Promise((r) => setTimeout(r, 150)); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  await shelf.create();
  return { root, shelf, research, settings };
}

async function comic(dir, name) {
  const pages = path.join(dir, `tmp-${name}`);
  fs.mkdirSync(pages, { recursive: true });
  for (const p of ['01.png', '02.png']) fs.writeFileSync(path.join(pages, p), Buffer.concat([PNG, Buffer.from(name)]));
  const out = path.join(dir, `${name}.cbz`);
  await zipFolder(pages, out, { withRoot: false });
  fs.rmSync(pages, { recursive: true, force: true });
  return out;
}

async function addAll(shelf, files, metaOf = () => ({})) {
  const ids = [];
  for (const f of files) {
    const d = await shelf.analyze(f.token);
    assert.equal(d.error, null, d.error);
    ids.push((await shelf.add(d.id, { meta: metaOf(d) })).workId);
  }
  await until(() => shelf.publicState().works.every((w) => w.file) && !shelf.publicState().jobs.length);
  return ids;
}

test('soltar uma pasta: acha as obras lá dentro, e uma pasta só de imagens vira uma HQ', async (t) => {
  const { root, shelf } = await setup(t);
  const drop = path.join(root, 'solto');
  fs.mkdirSync(path.join(drop, 'sub', 'Capitulo 3'), { recursive: true });
  fs.copyFileSync(await comic(root, 'Tex 010 (1975)'), path.join(drop, 'Tex 010 (1975).cbz'));
  fs.copyFileSync(await comic(root, 'Tex 011 (1975)'), path.join(drop, 'sub', 'Tex 011 (1975).cbz'));
  for (const p of ['pag 1.png', 'pag 2.png', 'pag 3.png']) fs.writeFileSync(path.join(drop, 'sub', 'Capitulo 3', p), Buffer.concat([PNG, Buffer.from(p)]));
  fs.writeFileSync(path.join(drop, 'leia-me.txt'), 'nada');

  const r = await shelf.offerPaths([drop]);
  assert.deepEqual(r.files.map((f) => f.name).sort(), ['Capitulo 3', 'Tex 010 (1975).cbz', 'Tex 011 (1975).cbz']);
  assert.ok(r.skipped.some((s) => s.name === 'leia-me.txt'), 'o que não é obra fica de fora, com o motivo');
  assert.ok(r.files.every((f) => !('path' in f)));

  const ids = await addAll(shelf, r.files);
  const works = shelf.publicState().works;
  assert.equal(works.length, 3);
  const folder = works.find((w) => w.id === ids[r.files.findIndex((f) => f.name === 'Capitulo 3')]);
  assert.equal(folder.format, 'cbz', 'a pasta de imagens foi compactada no envio');
  assert.equal(folder.pages, 3);
  assert.ok(fs.existsSync(path.join(drop, 'sub', 'Capitulo 3', 'pag 1.png')), 'as imagens originais continuam no lugar');
});

test('ficha: o que a pessoa muda fica marcado como "à mão", na hora de adicionar e depois', async (t) => {
  const { root, shelf } = await setup(t);
  const [f] = shelf.offer([{ path: await comic(root, 'Zagor 012 (1980)') }]);
  const [id] = await addAll(shelf, [f], (d) => ({ ...d.meta, title: 'O Vale Perdido' }));
  let w = shelf.getWork(id);
  assert.equal(w.title, 'O Vale Perdido');
  assert.equal(w.sources.title, 'manual');
  assert.notEqual(w.sources.series, 'manual', 'o que não foi tocado continua com a origem do arquivo');

  const r = shelf.update(id, { publisher: 'Editora Vecchi', year: 1980 });
  assert.equal(r.work.publisher, 'Editora Vecchi');
  w = shelf.getWork(id);
  assert.equal(w.sources.publisher, 'manual');
  assert.throws(() => shelf.update('nao-existe', { title: 'x' }), /não existe mais/);
});

test('Claude numa obra: devolve as sugestões para escolher e não mexe no que foi editado à mão', async (t) => {
  const { root, shelf, research, settings } = await setup(t, `
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'zagor 12' } }] } });
    out({ type: 'result', is_error: false, structured_output: { summary: 'Achei no Guia dos Quadrinhos.', works: [{ ref: 'W1', kind: 'comic', title: 'Outro Título', series: 'Zagor', number: '12', authors: ['Guido Nolitta'], publisher: 'Vecchi', year: 1980, confidence: 'alta', note: 'edição brasileira' }] } });
  `);
  const [f] = shelf.offer([{ path: await comic(root, 'Zagor 012') }]);
  const [id] = await addAll(shelf, [f], (d) => ({ ...d.meta, title: 'O Vale Perdido' }));
  assert.equal(research.find().path.includes('claude'), true);

  settings.model = 'sonnet';
  const busy = [];
  research.on('busy', (b) => busy.push(b));
  const r = await research.suggest(id);
  assert.equal(r.confidence, 'alta');
  const fields = Object.fromEntries(r.rows.map((x) => [x.field, x]));
  assert.equal('title' in fields, false, 'o título editado à mão nem aparece');
  assert.deepEqual(fields.authors.next, ['Guido Nolitta']);
  assert.equal(fields.authors.checked, true, 'campo vazio com confiança alta vem marcado');
  assert.equal(fields.year.next, 1980);
  assert.equal(shelf.getWork(id).publisher, '', 'nada é gravado antes de a pessoa escolher');
  assert.ok(busy.some((b) => b && /Pesquisando "O Vale Perdido"/.test(b.message)) && busy[busy.length - 1] === null, 'avisa o andamento e avisa quando termina');
  const call = JSON.parse(fs.readFileSync(path.join(root, 'chamadas.jsonl'), 'utf8').trim().split('\n').pop());
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet', 'o modelo escolhido vai para o Claude');

  shelf.update(id, { authors: fields.authors.next, year: fields.year.next }, { source: 'claude' });
  assert.equal(shelf.getWork(id).sources.authors, 'claude');
});

test('Claude em lotes: pesquisa N por vez, grava o que achou e marca como revisadas', async (t) => {
  const { root, shelf, research, settings } = await setup(t, `
    const n = (input.match(/W\\d+ ·/g) || []).length;
    out({ type: 'result', is_error: false, structured_output: { summary: 'lote', works: Array.from({ length: n }, (_, i) => ({ ref: 'W' + (i + 1), publisher: 'Editora Vecchi', year: 1975, confidence: i === 0 ? 'alta' : 'baixa', note: '' })) } });
  `);
  const files = shelf.offer([{ path: await comic(root, 'Tex 001') }, { path: await comic(root, 'Tex 002') }, { path: await comic(root, 'Tex 003') }]);
  await addAll(shelf, files);
  assert.deepEqual(MODELS, ['', 'opus', 'sonnet', 'haiku']);
  assert.equal(research.state().reviewed, 0);

  settings.batch = 2;
  const first = await research.run();
  assert.equal(first.count, 2);
  assert.equal(first.reviewed, 2);
  assert.equal(first.total, 3);
  assert.equal(first.last.count, 2);
  const reviewed = shelf.works().filter((w) => w.claudeReview);
  assert.equal(reviewed.length, 2);
  assert.ok(reviewed.every((w) => w.publisher === 'Editora Vecchi' && w.sources.publisher === 'claude'));
  const calls = () => fs.readFileSync(path.join(root, 'chamadas.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls()[0].refs, 2, 'o lote foi num pedido só');
  assert.equal(calls()[0].args.includes('--model'), false, 'sem modelo escolhido, vale o padrão do Claude Code');

  const second = await research.run();
  assert.equal(second.count, 1, 'o próximo lote pega só o que faltava');
  assert.equal(second.reviewed, 3);
  assert.equal((await research.run()).empty, true);
  assert.ok(fs.existsSync(path.join(root, 'estante', 'pesquisa-ultima.json')));

  // Obras escolhidas: pesquisa exatamente essas, mesmo já revisadas
  const [one] = shelf.works();
  const chosen = await research.run({ ids: [one.id] });
  assert.equal(chosen.count, 1);
  assert.equal(calls().pop().refs, 1);
  assert.equal((await research.run({ ids: ['nao-existe'] })).empty, true);
  await assert.rejects(() => research.run({ ids: Array.from({ length: 51 }, (_, i) => 'x' + i) }), /até 50/);

  settings.batch = 99;
  await assert.rejects(() => research.run(), /1 a 50/);
});

test('Claude não instalado ou pesquisa parada: explica e não deixa nada pendurado', async (t) => {
  const { root, shelf, research } = await setup(t, `setTimeout(() => {}, 60000);`);
  const [f] = shelf.offer([{ path: await comic(root, 'Tex 009') }]);
  const [id] = await addAll(shelf, [f]);
  const p = research.suggest(id);
  await until(() => research.state().busy);
  await assert.rejects(() => research.run(), /já está pesquisando/);
  research.stop();
  await assert.rejects(() => p, (err) => err.name === 'AbortError');
  assert.equal(research.state().busy, false);

  const semClaude = new ShelfResearch({ shelf, dir: path.join(root, 'estante'), getSettings: () => ({ model: '', batch: 5, path: '' }) });
  semClaude.exe = () => '';
  assert.equal(semClaude.find().path, null);
  await assert.rejects(() => semClaude.suggest(id), /preciso ter o Claude Code neste computador/);
});

/** Um PNG "de mentira" com o tamanho dado no cabeçalho (o leitor só lê o cabeçalho; quem desenha é a tela). */
function pngOf(width, height, mark) {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(40, 7), Buffer.from(mark)]);
}

/** Um "site" local com capas: imagens soltas, uma página com a capa em og:image e um endereço que não existe. */
async function coverSite(t) {
  const routes = {
    '/tex-grande.png': ['image/png', pngOf(800, 1200, 'tex-grande')],
    '/tex-deitada.png': ['image/png', pngOf(900, 400, 'tex-deitada')],
    '/miniatura.png': ['image/png', pngOf(60, 90, 'miniatura')],
    '/zagor.png': ['image/png', pngOf(400, 600, 'zagor')],
    '/loja/zagor-12': ['text/html; charset=utf-8', Buffer.from('<html><head><meta property="og:image" content="/zagor.png"></head><body>Zagor 12</body></html>')],
  };
  const server = http.createServer((req, res) => {
    const r = routes[req.url];
    if (!r) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': r[0], 'Content-Length': r[1].length });
    res.end(r[1]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('tamanho da imagem pelo cabeçalho: PNG, JPEG, GIF e WebP; o que não é imagem dá null', () => {
  assert.deepEqual(imageSize(pngOf(640, 960, 'x')), { width: 640, height: 960, type: 'png' });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14), Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x84, 0x02, 0x58]), Buffer.alloc(20)]);
  assert.deepEqual(imageSize(jpeg), { width: 600, height: 900, type: 'jpeg' });
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x2c, 0x01, 0xc2, 0x01]), Buffer.alloc(20)]);
  assert.deepEqual(imageSize(gif), { width: 300, height: 450, type: 'gif' });
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(8), Buffer.from([0x1f, 0x03, 0x00, 0xaf, 0x04, 0x00])]);
  assert.deepEqual(imageSize(webp), { width: 800, height: 1200, type: 'webp' });
  assert.equal(imageSize(Buffer.from('<html><body>não é imagem</body></html>')), null);
  assert.equal(imageSize(Buffer.alloc(4)), null);
});

test('Claude acha capas junto com os dados: baixa as imagens e entrega para a pessoa escolher, sem trocar nada', async (t) => {
  const site = await coverSite(t);
  const { root, shelf, research } = await setup(t, `
    const site = ${JSON.stringify(site)};
    require('fs').writeFileSync(${JSON.stringify('PEDIDO')}, input);
    out({ type: 'result', is_error: false, structured_output: { summary: 'Achei as duas.', works: [
      { ref: 'W1', publisher: 'Editora Vecchi', year: 1975, confidence: 'alta', covers: [
        { url: site + '/tex-deitada.png', type: 'image', site: 'Loja' },
        { url: site + '/tex-grande.png', type: 'image', site: 'Editora' },
        { url: site + '/miniatura.png', type: 'image' },
        { url: site + '/nao-existe.png', type: 'image' },
        { url: 'javascript:alert(1)', type: 'image' },
      ] },
      { ref: 'W2', publisher: 'Editora Vecchi', year: 1980, confidence: 'media', covers: [{ url: site + '/loja/zagor-12', type: 'page', site: 'Loja' }] },
      { ref: 'W3', publisher: 'Editora Vecchi', year: 1981, confidence: 'baixa', covers: [] },
    ] } });
  `, { withCovers: true });
  const files = shelf.offer([{ path: await comic(root, 'Tex 001') }, { path: await comic(root, 'Zagor 012') }, { path: await comic(root, 'Mister No 003') }]);
  const ids = await addAll(shelf, files);
  const before = shelf.works().map((w) => w.cover);
  const busy = [];
  research.on('busy', (b) => busy.push(b));

  const r = await research.run({ ids });
  assert.equal(r.count, 3);
  assert.equal(r.busy, false);
  assert.ok(shelf.works().every((w) => w.publisher === 'Editora Vecchi' && w.claudeReview), 'os dados das fichas foram gravados como sempre');
  assert.deepEqual(shelf.works().map((w) => w.cover), before, 'nenhuma capa muda sozinha: quem escolhe é a pessoa');

  // O pedido ao Claude fala das capas, e o formato da resposta as exige
  const call = JSON.parse(fs.readFileSync(path.join(root, 'chamadas.jsonl'), 'utf8').trim().split('\n').pop());
  const schema = JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]);
  assert.ok(schema.properties.works.items.properties.covers, 'o formato pedido inclui as capas de cada obra');
  assert.ok(schema.properties.works.items.required.includes('covers'));
  assert.match(fs.readFileSync(path.join(root, 'estante', 'claude', 'PEDIDO'), 'utf8'), /covers: até 4 opções da IMAGEM DA CAPA/);

  // Tex: as duas que servem (em pé primeiro); a miniatura, a que não existe e o endereço inválido ficam de fora
  assert.deepEqual(r.covers.map((c) => c.id), [ids[0], ids[1]], 'só as obras para as quais alguma imagem serviu');
  const tex = r.covers[0];
  assert.equal(tex.title, 'Tex nº 1', 'o título como aparece na tela');
  assert.deepEqual(tex.items.map((i) => [i.width, i.height]), [[800, 1200], [900, 400]]);
  assert.ok(tex.items.every((i) => !('file' in i)), 'a tela recebe o endereço local, não o caminho no disco');
  const shown = await fetch(tex.items[0].url);
  assert.equal(shown.status, 200);
  assert.ok(Buffer.from(await shown.arrayBuffer()).includes(Buffer.from('tex-grande')), 'a imagem chega à tela como veio do site');
  // Zagor: a capa veio de uma página (og:image)
  assert.deepEqual(r.covers[1].items.map((i) => [i.width, i.height]), [[400, 600]]);
  assert.ok(busy.some((b) => b && /Baixando as capas que o Claude achou \(1 de 2\)/.test(b.message)), 'avisa que está baixando as capas');
  assert.equal(busy[busy.length - 1], null);

  // A pessoa escolheu (ou dispensou): as imagens baixadas somem do disco
  const tmp = path.join(root, 'estante', 'capas-achadas');
  assert.ok(fs.readdirSync(tmp).length >= 2);
  assert.deepEqual(research.handlers()['shelf:claude:coversDone'](), { ok: true });
  assert.equal(fs.existsSync(tmp) ? fs.readdirSync(tmp).length : 0, 0);
  assert.equal((await fetch(tex.items[0].url)).status, 404);
});

test('sem lugar para guardar as capas (Android), a pesquisa segue como antes e não pede capas', async (t) => {
  const { root, shelf, research } = await setup(t, `
    require('fs').writeFileSync('PEDIDO', input);
    out({ type: 'result', is_error: false, structured_output: { summary: 'ok', works: [{ ref: 'W1', publisher: 'Vecchi', confidence: 'alta' }] } });
  `);
  const [f] = shelf.offer([{ path: await comic(root, 'Tex 050') }]);
  const [id] = await addAll(shelf, [f]);
  const r = await research.run({ ids: [id] });
  assert.deepEqual(r.covers, []);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'estante', 'claude', 'PEDIDO'), 'utf8'), /IMAGEM DA CAPA/);
  const call = JSON.parse(fs.readFileSync(path.join(root, 'chamadas.jsonl'), 'utf8').trim().split('\n').pop());
  assert.equal('covers' in JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]).properties.works.items.properties, false);
});
