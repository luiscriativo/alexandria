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

async function setup(t, claudeBody) {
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
  const research = new ShelfResearch({ shelf, dir: path.join(root, 'estante'), getSettings: () => ({ model: settings.model, batch: settings.batch, path: exe }) });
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
