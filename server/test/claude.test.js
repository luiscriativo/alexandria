// Claude no servidor: o código de login (limpeza, guarda criptografada, só o processo do Claude
// o recebe), o teste do login, e as duas pesquisas — uma obra do acervo e revisão em lotes.
// A importação não pesquisa com o Claude (o pedido import:suggest não existe mais).
// O "claude" aqui é um programa de mentira que responde como o de verdade (stream-json).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { cleanToken } = require('../src/main/claude-service');
const { REVIEW_BATCH } = require('../src/main/research');
const { makeCbz, boot, wait } = require('./helpers');

const TOKEN = `sk-ant-oat01-${'Ab3_'.repeat(24)}fim9`;

const BASE = { kind: 'comic', title: 'O Vale da Morte', series: 'Tex', number: '12', authors: ['G. L. Bonelli'], artists: ['Galep'], publisher: 'Editora Vecchi', year: 1975, language: 'pt', category: 'Faroeste', tags: ['bonelli'], description: 'Tex persegue um bando pelo deserto.', confidence: 'alta', note: '' };

/** "claude" de mentira. O comportamento vem de modo.json, ao lado dele; cada chamada fica em chamadas.jsonl. */
function fakeClaude(mode = {}) {
  const dir = tmpDir('alexandria-claude-');
  const js = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(js, `
    const fs = require('fs'), path = require('path');
    const mode = JSON.parse(fs.readFileSync(path.join(__dirname, 'modo.json'), 'utf8'));
    const args = process.argv.slice(2);
    if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
    let input = '';
    process.stdin.on('data', (d) => { input += d; });
    process.stdin.on('end', () => {
      const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      const e = process.env;
      fs.appendFileSync(path.join(__dirname, 'chamadas.jsonl'), JSON.stringify({ args, token: e.CLAUDE_CODE_OAUTH_TOKEN || null, apiKey: e.ANTHROPIC_API_KEY || null, authToken: e.ANTHROPIC_AUTH_TOKEN || null, configDir: e.CLAUDE_CONFIG_DIR || null, home: e.HOME || null, noUpdates: e.DISABLE_UPDATES || null, cwd: process.cwd(), prompt: input }) + '\\n');
      if (mode.mode === 'auth') { out({ type: 'result', is_error: true, result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' }); return; }
      if (mode.mode === 'mute') { process.stderr.write('falhou feio\\n'); process.exit(3); }
      const run = () => {
        if (!args.includes('--json-schema')) {
          if (mode.mode !== 'nosearch') {
            out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'Biblioteca de Alexandria' } }] } });
            out({ type: 'user', message: { content: [{ type: 'tool_result', is_error: false }] } });
          }
          out({ type: 'result', is_error: false, result: 'ok' });
          return;
        }
        if (mode.covers) {
          out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'capa de teste' } }] } });
          out({ type: 'result', is_error: false, structured_output: { covers: mode.covers, summary: mode.summary || 'Achei a capa.' } });
          return;
        }
        const refs = [...input.matchAll(/^(W\\d+) · arquivo "([^"]*)"/gm)];
        out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'busca de teste' } }] } });
        const works = refs.map(([, ref, name]) => ({ ref, ...mode.base, ...((mode.byName || {})[name] || {}) })).filter((w) => !w.skip);
        out({ type: 'result', is_error: false, num_turns: 4, total_cost_usd: 0.42, usage: { input_tokens: 100, cache_creation_input_tokens: 20000, cache_read_input_tokens: 5000, output_tokens: 900 }, modelUsage: { 'claude-teste': {} }, structured_output: { works, seriesNotes: mode.seriesNotes || [], summary: mode.summary || 'Encontrei tudo.' } });
      };
      if (mode.mode === 'slow') setTimeout(run, mode.delay || 60000); else run();
    });
  `);
  const set = (m) => fs.writeFileSync(path.join(dir, 'modo.json'), JSON.stringify({ base: BASE, ...m }));
  set(mode);
  const calls = () => { try { return fs.readFileSync(path.join(dir, 'chamadas.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  let exe;
  if (process.platform === 'win32') {
    exe = path.join(dir, 'claude.cmd');
    fs.writeFileSync(exe, `@"${process.execPath}" "${js}" %*\r\n`);
  } else {
    exe = path.join(dir, 'claude');
    fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
    fs.chmodSync(exe, 0o755);
  }
  return { exe, set, calls };
}

/** Servidor de teste com o Claude de mentira e (se pedido) o login já guardado. */
function server(t, { mode = {}, token = true, exe } = {}) {
  const fake = fakeClaude(mode);
  const s = boot({ core: { claude: { exe: exe === undefined ? fake.exe : exe } } });
  t.after(() => s.core.shutdown());
  const events = [];
  s.core.on('event', (channel, data) => events.push({ channel, data }));
  const rpc = (channel, ...args) => s.core.invoke(channel, args);
  if (token) s.core.claude.setToken(TOKEN);
  return { ...s, fake, events, rpc };
}

async function draftsFrom(s, names, opts = {}) {
  // Cada arquivo com páginas de outra cor, para não serem "o mesmo arquivo"
  for (const [i, n] of names.entries()) await makeCbz(path.join(s.entrada, n), { pages: 2, color: { r: (20 + i * 37) % 255, g: (90 + i * 11) % 255, b: 160 }, ...opts });
  await s.core.inbox.scan();
  return s.core.inbox.drafts;
}

const until = async (fn, what = 'a condição') => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > 8000) throw new Error(`${what} não aconteceu`); await wait(15); } };

test('código de login: aceita o que o terminal mostra (quebrado em linhas, com export) e recusa o resto', () => {
  assert.equal(cleanToken(`  ${TOKEN}\n`), TOKEN);
  assert.equal(cleanToken(`${TOKEN.slice(0, 40)}\r\n${TOKEN.slice(40, 80)}\n  ${TOKEN.slice(80)}`), TOKEN, 'código quebrado em várias linhas');
  assert.equal(cleanToken(`export CLAUDE_CODE_OAUTH_TOKEN="${TOKEN}"`), TOKEN);
  assert.equal(cleanToken(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`), TOKEN);
  assert.throws(() => cleanToken(''), /Cole o código/);
  assert.throws(() => cleanToken('   \n '), /Cole o código/);
  assert.throws(() => cleanToken(`sk-ant-api03-${'x'.repeat(80)}`), /chave de API/);
  assert.throws(() => cleanToken('claude setup-token'), /não parece o código/);
  assert.throws(() => cleanToken(`sk-ant-oat01-${'ç'.repeat(60)}`), /não parece o código/);
  assert.throws(() => cleanToken('x'.repeat(900)), /não parece o código/);
});

test('login: guardado criptografado, nunca devolvido à interface, entregue só ao processo do Claude', async (t) => {
  const saved = { key: process.env.ANTHROPIC_API_KEY, auth: process.env.ANTHROPIC_AUTH_TOKEN };
  process.env.ANTHROPIC_API_KEY = 'chave-que-nao-deve-passar';
  process.env.ANTHROPIC_AUTH_TOKEN = 'outro-login-que-nao-deve-passar';
  t.after(() => { for (const [k, v] of [['ANTHROPIC_API_KEY', saved.key], ['ANTHROPIC_AUTH_TOKEN', saved.auth]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const s = server(t, { token: false });

  let st = await s.rpc('claude:status');
  assert.deepEqual([st.ok, st.installed, st.version, st.hasToken, st.claudeOn, st.test, st.job], [true, true, '9.9.9', false, true, null, null]);
  assert.match((await s.rpc('work:suggest', 'qualquer')).error, /não tem o login da sua conta/);
  assert.equal((await s.rpc('import:suggest', [])).ok, false, 'a importação não pesquisa com o Claude');
  assert.match((await s.rpc('claude:test')).error, /Cole primeiro o código/);
  assert.match((await s.rpc('claude:setToken', 'sk-ant-api03-' + 'x'.repeat(80))).error, /chave de API/);
  assert.equal((await s.rpc('claude:status')).hasToken, false);

  st = await s.rpc('claude:setToken', `${TOKEN.slice(0, 50)}\n${TOKEN.slice(50)}`);
  assert.deepEqual([st.hasToken, st.tokenHint, st.test], [true, 'fim9', null]);
  assert.ok(Date.parse(st.tokenAt) > Date.now() - 5000);
  // Em lugar nenhum que vá para o navegador
  const settings = await s.rpc('settings:get');
  assert.equal(settings.has_claudeToken, true);
  for (const out of [st, settings, await s.rpc('claude:status')]) assert.equal(JSON.stringify(out).includes(TOKEN.slice(13, 40)), false);
  // Nem em texto puro no disco
  const disk = fs.readFileSync(path.join(s.configDir, 'settings.json'), 'utf8');
  assert.equal(disk.includes(TOKEN.slice(13, 40)), false);
  assert.match(JSON.parse(disk).secrets.claudeToken, /^v1:/);

  // O teste do login: um pedido de verdade, com busca na internet
  const r = await s.rpc('claude:test');
  assert.deepEqual([r.test.ok, r.test.search, r.test.error], [true, true, null]);
  assert.deepEqual((await s.rpc('claude:status')).test, r.test, 'o resultado fica guardado');
  const call = s.fake.calls().at(-1);
  assert.equal(call.token, TOKEN, 'o código chega inteiro, sem as quebras de linha');
  assert.equal(call.apiKey, null, 'uma chave de API do ambiente não passa na frente da conta');
  assert.equal(call.authToken, null);
  assert.equal(call.noUpdates, '1');
  assert.ok(call.configDir.startsWith(s.configDir) && call.cwd.startsWith(s.configDir), 'o Claude trabalha dentro da pasta de configurações');
  assert.equal(fs.readdirSync(call.cwd).length, 0, 'numa pasta vazia');
  if (process.platform !== 'win32') assert.ok(call.home.startsWith(s.configDir));
  assert.deepEqual(call.args.slice(call.args.indexOf('--tools'), call.args.indexOf('--tools') + 2), ['--tools', 'WebSearch']);
  assert.ok(call.args.includes('--permission-prompts') && call.args.includes('--no-session-persistence'));

  // Login aceito mas sem busca; depois, login recusado
  s.fake.set({ mode: 'nosearch' });
  const noSearch = (await s.rpc('claude:test')).test;
  assert.deepEqual([noSearch.ok, noSearch.search], [true, false]);
  assert.match(noSearch.error, /busca na internet não respondeu/);
  s.fake.set({ mode: 'auth' });
  const bad = (await s.rpc('claude:test')).test;
  assert.deepEqual([bad.ok, bad.search], [false, false]);
  assert.match(bad.error, /login não foi aceito: Failed to authenticate.*Configurações › Claude/);
  s.fake.set({ mode: 'mute' });
  assert.match((await s.rpc('claude:test')).test.error, /devolveu um erro: falhou feio/);

  st = await s.rpc('claude:clearToken');
  assert.deepEqual([st.hasToken, st.tokenHint, st.test], [false, '', null]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.configDir, 'settings.json'), 'utf8')).secrets.claudeToken, undefined);
});

test('configurações do Claude: desligar, modelo, sinopse e instruções vão no pedido', async (t) => {
  const s = server(t);
  assert.match((await s.rpc('claude:settings', { claudeModel: 'um modelo; rm -rf' })).error, /modelo inválido/);
  assert.match((await s.rpc('claude:settings', { descriptionMax: 5 })).error, /entre 100 e 2000/);
  const st = await s.rpc('claude:settings', { claudeModel: ' sonnet ', descriptionMax: 300, claudeInstructions: 'prefira edições brasileiras', claudeToken: 'tentativa', libraryId: 'x' });
  assert.deepEqual([st.claudeModel, st.descriptionMax, st.claudeInstructions, st.hasToken], ['sonnet', 300, 'prefira edições brasileiras', true]);
  assert.equal(s.core.settings.get('claudeToken'), TOKEN, 'o código não se troca por aqui');
  assert.notEqual(s.core.settings.get('libraryId'), 'x');

  const [d] = await draftsFrom(s, ['Tex 012.cbz']);
  await s.core.inbox.commit([d.id]);
  const [w] = s.core.store.works;
  assert.equal((await s.rpc('work:suggest', w.id)).ok, true);
  const call = s.fake.calls().at(-1);
  assert.deepEqual(call.args.slice(call.args.indexOf('--model')), ['--model', 'sonnet']);
  assert.match(call.prompt, /NO MÁXIMO 300 caracteres/);
  assert.match(call.prompt, /Instruções do usuário: prefira edições brasileiras/);
  assert.match(call.prompt, /W1 · arquivo "Tex 012\.cbz" · CBZ · 2 páginas/);
  assert.equal(call.prompt.includes(s.libraryDir), false, 'nenhum caminho do servidor vai para o Claude');
  assert.deepEqual(call.args.slice(call.args.indexOf('--tools'), call.args.indexOf('--tools') + 2), ['--tools', 'WebSearch,WebFetch']);

  await s.rpc('claude:settings', { claudeOn: false });
  assert.match((await s.rpc('work:suggest', w.id)).error, /desligada em Configurações/);
  assert.equal((await s.rpc('review:run')).ok, false);
});

test('uma pesquisa por vez; dá para parar; login recusado fica registrado', async (t) => {
  const s = server(t, { mode: { mode: 'slow', delay: 30000 } });
  await draftsFrom(s, ['Colecao 001.cbz', 'Colecao 002.cbz']);
  await s.core.inbox.commit([]);
  const [a, b] = s.core.store.works;

  const running = s.rpc('work:suggest', a.id);
  await until(() => s.fake.calls().length === 1, 'o Claude começar');
  assert.equal((await s.rpc('claude:status')).job.count, 1);
  const busy = await s.rpc('work:suggest', b.id);
  assert.deepEqual([busy.ok, busy.code], [false, 'BUSY']);
  assert.equal((await s.rpc('review:run')).code, 'BUSY');
  assert.deepEqual(await s.rpc('claude:stop'), { ok: true });
  assert.deepEqual(await running, { ok: false, canceled: true });
  const st = await s.rpc('claude:status');
  assert.equal(st.job, null);
  assert.equal('last' in st, false, 'a importação não guarda mais aviso de pesquisa');

  s.fake.set({ mode: 'auth' });
  const denied = await s.rpc('work:suggest', a.id);
  assert.deepEqual([denied.ok, denied.code], [false, 'AUTH']);
  assert.match(denied.error, /401.*confira o código de login em Configurações › Claude/);
  assert.equal((await s.rpc('claude:status')).test.ok, false);
  const diag = (await s.core.diagnostics()).find((c) => c.id === 'claude');
  assert.deepEqual([diag.state, diag.fix.id], ['error', 'open:settings']);
});

test('uma obra do acervo: a sugestão volta para você escolher; o que entra fica marcado como do Claude', async (t) => {
  const s = server(t, { mode: { base: { ...BASE, title: 'O Vale da Morte', note: 'Edição brasileira de 1975.' } } });
  const [d] = await draftsFrom(s, ['Tex 012.cbz']);
  await s.core.inbox.commit([d.id]);
  const [w] = s.core.store.works;

  const r = await s.rpc('work:suggest', w.id);
  assert.equal(r.ok, true);
  assert.deepEqual([r.suggestion.title, r.suggestion.publisher, r.suggestion.confidence, r.suggestion.note, r.summary], ['O Vale da Morte', 'Editora Vecchi', 'alta', 'Edição brasileira de 1975.', 'Encontrei tudo.']);
  assert.equal(s.core.store.getWork(w.id).publisher, '', 'nada muda sozinho');
  assert.match(s.fake.calls().at(-1).prompt, /W1 · arquivo "Tex 012\.cbz"/);
  assert.equal(s.events.find((e) => e.channel === 'claude:job').data.job.workId, w.id);

  const up = await s.rpc('work:update', w.id, { publisher: r.suggestion.publisher, year: r.suggestion.year }, { source: 'claude' });
  assert.deepEqual([up.work.publisher, up.work.sources.publisher, up.work.sources.year], ['Editora Vecchi', 'claude', 'claude']);
  const manual = await s.rpc('work:update', w.id, { category: 'Bangue-bangue' }, { source: 'qualquer coisa' });
  assert.equal(manual.work.sources.category, 'manual');

  s.fake.set({ byName: { 'Tex 012.cbz': { skip: true } } });
  assert.match((await s.rpc('work:suggest', w.id)).error, /não encontrou esta obra/);
  assert.equal((await s.rpc('work:suggest', 'nao-existe')).code, 'NOT_FOUND');
});

test('capa com o Claude: ele acha imagens e páginas, o servidor baixa e você escolhe', async (t) => {
  const sharp = require('sharp');
  const img = (w, h, c) => sharp({ create: { width: w, height: h, channels: 3, background: c } }).jpeg().toBuffer();
  const files = { '/capa.jpg': await img(300, 450, '#a33'), '/grande.jpg': await img(600, 900, '#3a3') };
  const site = http.createServer((req, res) => {
    if (files[req.url]) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(files[req.url]); return; }
    if (req.url === '/livro.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<html><head><meta property="og:image" content="http://127.0.0.1:${site.address().port}/grande.jpg"></head></html>`); return; }
    res.writeHead(403); res.end();
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => site.close());
  const base = `http://127.0.0.1:${site.address().port}`;
  const s = server(t, { mode: { covers: [{ url: `${base}/capa.jpg`, type: 'image', site: 'editora' }, { url: `${base}/livro.html`, type: 'page' }, { url: `${base}/bloqueada.jpg`, type: 'image' }, { url: 'javascript:alert(1)', type: 'image' }], summary: 'Achei duas capas.' } });
  const [d] = await draftsFrom(s, ['Rowley 2.cbz']);
  await s.core.inbox.commit([d.id]);
  const [w] = s.core.store.works;

  const r = await s.rpc('work:findCover', w.id);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.summary, 'Achei duas capas.');
  assert.deepEqual(r.items.map((x) => [x.width, x.height]).sort((a, b) => b[0] - a[0]), [[600, 900], [300, 450]], 'a bloqueada fica de fora');
  assert.ok(r.items.every((x) => x.label === '127.0.0.1' && x.source.startsWith(base)));
  assert.match(s.fake.calls().at(-1).prompt, /IMAGEM DA CAPA/);
  assert.match(s.fake.calls().at(-1).prompt, /W1 · arquivo "Rowley 2\.cbz"/);
  assert.equal(s.events.find((e) => e.channel === 'claude:job').data.job.kind, 'cover');
  assert.equal(s.core.store.getWork(w.id).local.cover === null || s.core.store.getWork(w.id).local.coverWidth !== 600, true, 'nada muda antes de escolher');

  const big = r.items.find((x) => x.width === 600);
  const up = await s.rpc('work:setCover', w.id, { kind: 'pick', set: r.set, name: big.name });
  assert.deepEqual([up.ok, up.work.local.coverWidth, up.work.local.coverHeight], [true, 600, 900]);

  // Nada que dê para baixar; nada achado
  s.fake.set({ covers: [{ url: `${base}/bloqueada.jpg`, type: 'image' }] });
  assert.match((await s.rpc('work:findCover', w.id)).error, /nenhum deixou baixar/);
  s.fake.set({ covers: [], summary: 'Não achei esta edição.' });
  assert.match((await s.rpc('work:findCover', w.id)).error, /não achou a capa na internet\. Não achei esta edição\./);
  assert.equal((await s.rpc('work:findCover', 'nao-existe')).code, 'NOT_FOUND');
  await s.rpc('claude:settings', { claudeOn: false });
  assert.match((await s.rpc('work:findCover', w.id)).error, /desligada em Configurações/);
});

test('capa com o Claude: endereços da Amazon viram a imagem original, sem o tamanho', () => {
  const claude = require('../src/main/shared/claude');
  const r = claude.cleanCoverAnswer({ covers: [
    { url: 'https://m.media-amazon.com/images/I/81abcXYZ._AC_SY300_.jpg', type: 'image' },
    { url: 'https://m.media-amazon.com/images/I/81abcXYZ._SX331_BO1,204,203,200_.jpg', type: 'image' },
    { url: 'https://www.skoob.com.br/livro/123', type: 'page' },
    { url: 'ftp://x/y.jpg', type: 'image' },
  ], summary: ' ok ' });
  assert.deepEqual(r, { images: ['https://m.media-amazon.com/images/I/81abcXYZ.jpg'], pages: ['https://www.skoob.com.br/livro/123'], summary: 'ok' });
});

test('revisão do acervo em lotes: tudo o que o Claude achou é gravado direto, menos o que foi editado à mão', async (t) => {
  const s = server(t, { mode: { base: { ...BASE, series: '', number: '', title: '', confidence: 'alta' }, summary: 'Lote pesquisado.' } });
  const total = REVIEW_BATCH + 2;
  const names = Array.from({ length: total }, (_, i) => `Serie ${String(i + 1).padStart(3, '0')}.cbz`);
  await draftsFrom(s, names);
  await s.core.inbox.commit([]);
  assert.equal(s.core.store.works.length, total);
  // Uma já tem editora, escrita à mão: o Claude não troca
  const hand = s.core.store.works[0];
  s.core.store.updateWork(hand.id, { publisher: 'Editora Escolhida' }, { source: 'manual' });
  const events = [];
  s.core.on('event', (channel, data) => events.push({ channel, data }));

  let st = await s.rpc('review:state');
  assert.deepEqual([st.ok, st.total, st.reviewed, st.batch, st.pending, st.last], [true, total, 0, REVIEW_BATCH, null, null]);
  // O tamanho do lote é seu: fora da faixa é recusado, e o escolhido vale para o próximo lote
  assert.equal((await s.rpc('claude:settings', { reviewBatch: 0 })).ok, false);
  assert.equal((await s.rpc('claude:settings', { reviewBatch: 3 })).reviewBatch, 3);
  assert.equal((await s.rpc('review:state')).batch, 3);
  await s.rpc('claude:settings', { reviewBatch: REVIEW_BATCH });
  st = await s.rpc('review:run');
  assert.match(s.fake.calls().at(-1).prompt, new RegExp(`W${REVIEW_BATCH} · arquivo`));
  // Nada fica esperando conferência: o lote inteiro já está nas fichas
  assert.deepEqual([st.ok, st.count, st.applied, st.reviewed, st.pending, st.summary, 'saved' in st], [true, REVIEW_BATCH, REVIEW_BATCH, REVIEW_BATCH, null, 'Lote pesquisado.', false]);
  // O relatório do lote: quanto gastou e o que mudou em cada obra (fica guardado)
  assert.deepEqual([st.last.count, st.last.applied, st.last.items.length, st.last.summary], [REVIEW_BATCH, REVIEW_BATCH, REVIEW_BATCH, 'Lote pesquisado.']);
  assert.deepEqual([st.last.stats.inputTokens, st.last.stats.cachedTokens, st.last.stats.outputTokens, st.last.stats.costUsd, st.last.stats.turns, st.last.stats.model], [25100, 5000, 900, 0.42, 4, 'claude-teste']);
  assert.ok(st.last.stats.durationMs >= 0);
  const entry = st.last.items.find((x) => x.id !== hand.id);
  assert.ok(entry.title && entry.fields.includes('publisher') && entry.confidence === 'alta');
  assert.deepEqual((await s.rpc('review:state')).last.stats.costUsd, 0.42);
  const done = s.core.store.works.filter((w) => w.claudeReview);
  assert.equal(done.length, REVIEW_BATCH);
  const w = done.find((x) => x.id !== hand.id);
  assert.deepEqual([w.publisher, w.sources.publisher, w.claudeReview.confidence], ['Editora Vecchi', 'claude', 'alta']);
  assert.ok(w.year, 'todos os campos que o Claude achou entram, não só os marcados');
  assert.equal(s.core.store.getWork(hand.id).publisher, 'Editora Escolhida', 'campo editado à mão fica como está');
  assert.equal(events.filter((e) => e.channel === 'work:saved').length, REVIEW_BATCH, 'a tela recebe as fichas atualizadas');
  const file = path.join(s.configDir, `revisao-${s.core.store.libraryId.slice(0, 8)}.json`);
  assert.equal(fs.existsSync(file), false, 'nenhum lote guardado para depois');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.core.store.dirOf(w), 'obra.json'), 'utf8')).work.claudeReview.confidence, 'alta', 'a marca vai para a ficha no HD');

  // Lote que uma versão anterior deixou guardado para conferir: é gravado no próximo clique, junto com o novo
  const left = s.core.store.works.filter((x) => !x.claudeReview);
  assert.equal(left.length, 2);
  fs.writeFileSync(file, JSON.stringify({ at: '2026-11-01T00:00:00.000Z', summary: 'antigo', items: [{ id: left[0].id, confidence: 'media', note: '', rows: [{ field: 'category', now: '', next: 'Faroeste', fill: true, checked: false }] }] }));
  s.core.shutdown();
  const again = s.reopen();
  t.after(() => again.shutdown());
  const next = await again.invoke('review:run');
  assert.deepEqual([next.ok, next.count, next.reviewed, next.pending], [true, 1, total, null]);
  assert.deepEqual([again.store.getWork(left[0].id).category, again.store.getWork(left[0].id).claudeReview.confidence], ['Faroeste', 'media']);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await again.invoke('review:run')).empty, true);
});

test('Diagnóstico: diz o que falta para o Claude funcionar', async (t) => {
  const check = async (core) => (await core.diagnostics()).find((c) => c.id === 'claude');
  const none = server(t, { token: false, exe: path.join(tmpDir('alexandria-sem-claude-'), 'nao-existe') });
  let c = await check(none.core);
  assert.deepEqual([c.group, c.state], ['Claude', 'warn']);
  assert.match(c.detail, /não está instalado neste servidor/);
  assert.equal((await none.rpc('claude:status')).installed, false);
  assert.equal((await none.rpc('claude:setToken', TOKEN)).hasToken, true, 'dá para guardar o código antes de o programa existir');
  assert.match((await none.rpc('work:suggest', 'qualquer')).error, /não está instalado/);
  assert.match((await none.rpc('claude:test')).error, /não está instalado/);

  const s = server(t, { token: false });
  c = await check(s.core);
  assert.equal(c.state, 'warn');
  assert.match(c.detail, /Claude Code 9\.9\.9 instalado, ainda sem o login/);
  assert.deepEqual(c.fix, { id: 'open:settings', label: 'Abrir Configurações' });
  await s.rpc('claude:setToken', TOKEN);
  assert.match((await check(s.core)).detail, /ainda não testado/);
  await s.rpc('claude:test');
  c = await check(s.core);
  assert.deepEqual([c.state, c.fix], ['ok', null]);
  assert.match(c.detail, /login conferido em .*, com pesquisa na internet/);
  // Código guardado há quase um ano: avisa antes de vencer
  s.core.settings.set({ claudeTokenAt: new Date(Date.now() - 340 * 86400000).toISOString() });
  c = await check(s.core);
  assert.equal(c.state, 'warn');
  assert.match(c.detail, /há 340 dias e vale por um ano/);
  await s.rpc('claude:settings', { claudeOn: false });
  assert.match((await check(s.core)).detail, /Desligada em Configurações/);
});

test('pesquisa em lotes: as capas achadas ficam guardadas por obra e cada ficha pode ser desfeita', async (t) => {
  const sharp = require('sharp');
  const jpg = await sharp({ create: { width: 400, height: 600, channels: 3, background: '#a33' } }).jpeg().toBuffer();
  const site = http.createServer((req, res) => { if (req.url === '/capa.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpg); } else { res.writeHead(404); res.end(); } });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => site.close());
  const url = `http://127.0.0.1:${site.address().port}/capa.jpg`;
  const s = server(t, { mode: { base: { ...BASE, series: '', number: '', title: '', confidence: 'alta', covers: [{ url, type: 'image', site: 'editora' }] }, summary: 'Lote com capas.' } });
  await draftsFrom(s, ['Serie 001.cbz', 'Serie 002.cbz']);
  await s.core.inbox.commit([]);
  const ids = s.core.store.works.map((w) => w.id);
  const before = JSON.parse(JSON.stringify(s.core.store.getWork(ids[1])));
  const covers = () => s.core.store.works.map((w) => JSON.stringify(w.local?.cover || null));
  const coversBefore = covers();
  const events = [];
  s.core.on('event', (channel, data) => events.push({ channel, data }));

  const st = await s.rpc('review:run', { ids });
  assert.equal(st.ok, true, st.error);
  assert.match(s.fake.calls().at(-1).prompt, /covers: até 4 opções da IMAGEM DA CAPA/, 'a mesma pesquisa pede as capas');
  assert.deepEqual(st.covers.map((c) => [c.id, c.items.map((i) => [i.width, i.height])]), ids.map((id) => [id, [[400, 600]]]));
  assert.deepEqual(st.pendingIds, ids, 'a tela sabe quais obras têm capa esperando a escolha');
  assert.deepEqual(covers(), coversBefore, 'nenhuma capa muda sozinha: quem escolhe é a pessoa');
  assert.ok(st.last.items.every((it) => it.canUndo), 'as fichas que mudaram podem ser desfeitas');
  assert.ok(s.core.picks.file(st.covers[0].set, st.covers[0].items[0].name), 'a imagem guardada está no disco, para a tela mostrar');

  // Uma imagem que não serve é excluída das guardadas; decidir a outra obra esvazia a lista
  assert.deepEqual((await s.rpc('review:coverDrop', ids[0], st.covers[0].items[0].name)).pendingIds, [ids[1]]);
  assert.equal(s.core.picks.file(st.covers[0].set, st.covers[0].items[0].name), null, 'a imagem excluída saiu do disco');
  assert.deepEqual((await s.rpc('review:covers')).covers.map((c) => c.id), [ids[1]]);
  assert.deepEqual((await s.rpc('review:coversDone', [ids[1]])).pendingIds, []);
  assert.deepEqual((await s.rpc('review:state')).pendingIds, []);

  // Desfazer: a ficha volta ao que era, menos o campo que a pessoa mudou depois da pesquisa
  assert.equal(s.core.store.getWork(ids[1]).publisher, BASE.publisher);
  s.core.store.updateWork(ids[1], { year: 1971 }, { source: 'manual' });
  events.length = 0;
  const u = await s.rpc('review:undo', ids[1]);
  assert.equal(u.ok, true, u.error);
  assert.ok(u.back.includes('publisher') && !u.back.includes('year'));
  assert.deepEqual(u.kept, ['year']);
  assert.equal('saved' in u, false);
  const w = s.core.store.getWork(ids[1]);
  assert.equal(w.publisher || '', before.publisher || '');
  assert.equal(w.sources?.publisher, before.sources?.publisher, 'a origem do dado também volta');
  assert.equal(w.year, 1971);
  assert.ok(w.claudeReview, 'continua marcada como pesquisada');
  assert.ok(events.some((e) => e.channel === 'work:saved' && e.data.id === ids[1]), 'as outras abas recebem a ficha de volta');
  assert.equal(u.last.items.find((it) => it.id === ids[1]).undone, true);
  assert.match((await s.rpc('review:undo', ids[1])).error, /Não há o que desfazer/);
});
