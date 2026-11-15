// Claude no servidor: o código de login (limpeza, guarda criptografada, só o processo do Claude
// o recebe), o teste do login, e as três pesquisas — importação, uma obra e revisão em lotes.
// O "claude" aqui é um programa de mentira que responde como o de verdade (stream-json).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { cleanToken } = require('../src/main/claude-service');
const { REVIEW_BATCH, MAX_PER_RUN } = require('../src/main/research');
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
        const refs = [...input.matchAll(/^(W\\d+) · arquivo "([^"]*)"/gm)];
        out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'busca de teste' } }] } });
        const works = refs.map(([, ref, name]) => ({ ref, ...mode.base, ...((mode.byName || {})[name] || {}) })).filter((w) => !w.skip);
        out({ type: 'result', is_error: false, structured_output: { works, seriesNotes: mode.seriesNotes || [], summary: mode.summary || 'Encontrei tudo.' } });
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
  assert.match((await s.rpc('import:suggest', [])).error, /não tem o login da sua conta/);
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
  assert.equal((await s.rpc('import:suggest', [d.id])).ok, true);
  const call = s.fake.calls().at(-1);
  assert.deepEqual(call.args.slice(call.args.indexOf('--model')), ['--model', 'sonnet']);
  assert.match(call.prompt, /NO MÁXIMO 300 caracteres/);
  assert.match(call.prompt, /Instruções do usuário: prefira edições brasileiras/);
  assert.match(call.prompt, /W1 · arquivo "Tex 012\.cbz" · CBZ · 2 páginas/);
  assert.equal(call.prompt.includes(s.libraryDir), false, 'nenhum caminho do servidor vai para o Claude');
  assert.deepEqual(call.args.slice(call.args.indexOf('--tools'), call.args.indexOf('--tools') + 2), ['--tools', 'WebSearch,WebFetch']);

  await s.rpc('claude:settings', { claudeOn: false });
  assert.match((await s.rpc('import:suggest', [d.id])).error, /desligada em Configurações/);
  assert.equal((await s.rpc('work:suggest', 'qualquer')).ok, false);
});

test('importação: o Claude preenche as fichas sem trocar o que foi editado à mão', async (t) => {
  const s = server(t, { mode: {
    byName: { 'Zagor 003.cbz': { title: 'A Floresta', series: 'Zagor', number: '3', publisher: 'Editora Achada', category: 'Aventura', confidence: 'baixa', note: 'Não achei a edição exata.' }, 'Sem Resposta 001.cbz': { skip: true } },
    seriesNotes: [{ name: 'Tex', description: 'O ranger mais famoso dos quadrinhos italianos.', publisher: 'Editora Vecchi' }],
    summary: 'Achei duas das três.',
  } });
  const drafts = await draftsFrom(s, ['Tex 012.cbz', 'Zagor 003.cbz', 'Sem Resposta 001.cbz']);
  const by = (name) => s.core.inbox.drafts.find((d) => d.name === name);
  assert.equal(drafts.length, 3);
  assert.match((await s.rpc('import:suggest', ['nao-existe'])).error, /Escolha as obras/);
  // Mexido à mão antes da pesquisa: fica como está
  await s.rpc('import:update', by('Tex 012.cbz').id, { publisher: 'Minha Editora' });
  await s.rpc('import:update', by('Zagor 003.cbz').id, { category: 'Meu Gênero' });

  const r = await s.rpc('import:suggest', []);
  assert.deepEqual([r.ok, r.applied, r.count, r.summary], [true, 2, 3, 'Achei duas das três.']);

  const tex = by('Tex 012.cbz');
  assert.deepEqual([tex.meta.title, tex.meta.series, tex.meta.number, tex.meta.year, tex.meta.category], ['O Vale da Morte', 'Tex', '12', 1975, 'Faroeste']);
  assert.equal(tex.meta.publisher, 'Minha Editora', 'o que foi editado à mão não muda');
  assert.deepEqual([tex.sources.title, tex.sources.publisher, tex.sources.authors], ['claude', 'manual', 'claude']);
  assert.deepEqual(tex.claude, { confidence: 'alta', note: '' });
  // Confiança baixa: só o que estava vazio
  const zagor = by('Zagor 003.cbz');
  assert.equal(zagor.meta.publisher, 'Editora Achada', 'campo vazio é preenchido');
  assert.equal(zagor.meta.category, 'Meu Gênero');
  assert.notEqual(zagor.sources.series, 'claude', 'o que já existia não é trocado com confiança baixa');
  assert.deepEqual(zagor.claude, { confidence: 'baixa', note: 'Não achei a edição exata.' });
  assert.equal(by('Sem Resposta 001.cbz').claude, undefined);

  // A tela recebe o andamento, o resultado e a lista atualizada
  const jobs = s.events.filter((e) => e.channel === 'claude:job').map((e) => e.data);
  assert.equal(jobs[0].job.kind, 'import');
  assert.match(jobs[0].job.title, /Pesquisando 3 obras/);
  assert.ok(jobs.some((j) => j.job?.log.includes('Pesquisando: busca de teste')));
  assert.deepEqual([jobs.at(-1).job, jobs.at(-1).last.state, jobs.at(-1).last.applied], [null, 'done', 2]);
  const lastState = s.events.filter((e) => e.channel === 'import:state').at(-1).data;
  assert.equal(lastState.drafts.find((d) => d.name === 'Tex 012.cbz').claude.confidence, 'alta');

  // A lista (com os dados do Claude) e a descrição da série sobrevivem a religar; a série entra ao guardar
  s.core.shutdown();
  const again = s.reopen();
  t.after(() => again.shutdown());
  assert.equal(again.inbox.drafts.find((d) => d.name === 'Tex 012.cbz').claude.confidence, 'alta');
  assert.deepEqual(again.store.data.series, []);
  await again.inbox.commit([again.inbox.drafts.find((d) => d.name === 'Tex 012.cbz').id]);
  const saved = again.store.works.find((w) => w.series === 'Tex');
  assert.equal(saved.sources.title, 'claude');
  assert.deepEqual(again.store.data.series, [{ name: 'Tex', description: 'O ranger mais famoso dos quadrinhos italianos.', publisher: 'Editora Vecchi' }]);
});

test('uma pesquisa por vez; dá para parar; login recusado fica registrado', async (t) => {
  const s = server(t, { mode: { mode: 'slow', delay: 30000 } });
  const names = Array.from({ length: MAX_PER_RUN + 1 }, (_, i) => `Colecao ${String(i + 1).padStart(3, '0')}.cbz`);
  const drafts = await draftsFrom(s, names);
  assert.match((await s.rpc('import:suggest', [])).error, new RegExp(`no máximo ${MAX_PER_RUN} obras por vez`));

  const running = s.rpc('import:suggest', [drafts[0].id]);
  await until(() => s.fake.calls().length === 1, 'o Claude começar');
  assert.equal((await s.rpc('claude:status')).job.count, 1);
  const busy = await s.rpc('import:suggest', [drafts[1].id]);
  assert.deepEqual([busy.ok, busy.code], [false, 'BUSY']);
  assert.equal((await s.rpc('review:run')).code, 'BUSY');
  assert.deepEqual(await s.rpc('claude:stop'), { ok: true });
  assert.deepEqual(await running, { ok: false, canceled: true });
  const st = await s.rpc('claude:status');
  assert.deepEqual([st.job, st.last], [null, null], 'parar não é erro');
  assert.equal(s.core.inbox.drafts[0].claude, undefined);

  s.fake.set({ mode: 'auth' });
  const denied = await s.rpc('import:suggest', [drafts[0].id]);
  assert.deepEqual([denied.ok, denied.code], [false, 'AUTH']);
  assert.match(denied.error, /401.*confira o código de login em Configurações › Claude/);
  const after = await s.rpc('claude:status');
  assert.deepEqual([after.last.state, after.last.code, after.test.ok], ['error', 'AUTH', false]);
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

test('revisão do acervo em lotes: o lote fica guardado até você aplicar ou descartar', async (t) => {
  const s = server(t, { mode: { base: { ...BASE, series: '', number: '', title: '', confidence: 'alta' }, summary: 'Lote pesquisado.' } });
  const total = REVIEW_BATCH + 2;
  const names = Array.from({ length: total }, (_, i) => `Serie ${String(i + 1).padStart(3, '0')}.cbz`);
  await draftsFrom(s, names);
  await s.core.inbox.commit([]);
  assert.equal(s.core.store.works.length, total);
  // Uma já tem editora, escrita à mão: o Claude não sugere por cima
  const hand = s.core.store.works[0];
  s.core.store.updateWork(hand.id, { publisher: 'Editora Escolhida' }, { source: 'manual' });

  let st = await s.rpc('review:state');
  assert.deepEqual([st.ok, st.total, st.reviewed, st.batch, st.pending], [true, total, 0, REVIEW_BATCH, null]);
  st = await s.rpc('review:run');
  assert.equal(st.pending.items.length, REVIEW_BATCH);
  assert.equal(st.pending.summary, 'Lote pesquisado.');
  assert.match(s.fake.calls().at(-1).prompt, new RegExp(`W${REVIEW_BATCH} · arquivo`));
  const item = st.pending.items.find((x) => x.id !== hand.id);
  const row = item.rows.find((x) => x.field === 'publisher');
  assert.deepEqual([row.now, row.next, row.fill, row.checked], ['', 'Editora Vecchi', true, true]);
  const handItem = st.pending.items.find((x) => x.id === hand.id);
  if (handItem) assert.equal(handItem.rows.some((x) => x.field === 'publisher'), false, 'campo editado à mão não entra');
  assert.equal(s.core.store.works.some((w) => w.claudeReview), false, 'nada muda antes de você conferir');
  assert.equal((await s.rpc('review:run')).code, 'PENDING');

  // Fechou o navegador, reiniciou o app: o lote continua lá
  const file = path.join(s.configDir, `revisao-${s.core.store.libraryId.slice(0, 8)}.json`);
  assert.ok(fs.existsSync(file));
  s.core.shutdown();
  const again = s.reopen();
  t.after(() => again.shutdown());
  const events = [];
  again.on('event', (channel, data) => events.push({ channel, data }));
  const pending = (await again.invoke('review:state')).pending;
  assert.equal(pending.items.length, REVIEW_BATCH);

  // Aplica só a editora da primeira; todas do lote ficam marcadas como revisadas
  const done = await again.invoke('review:apply', [{ [item.id]: ['publisher', 'campo-que-nao-existe'] }]);
  assert.deepEqual([done.ok, done.applied, done.reviewed, done.pending, 'saved' in done], [true, 1, REVIEW_BATCH, null, false]);
  const w = again.store.getWork(item.id);
  assert.deepEqual([w.publisher, w.sources.publisher, w.claudeReview.confidence, w.year], ['Editora Vecchi', 'claude', 'alta', null]);
  assert.equal(events.filter((e) => e.channel === 'work:saved').length, REVIEW_BATCH);
  assert.equal(fs.existsSync(file), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(again.store.dirOf(w), 'obra.json'), 'utf8')).work.claudeReview.confidence, 'alta', 'a marca vai para a ficha no HD');

  // O próximo lote traz só as que faltam; descartar não marca ninguém
  const next = await again.invoke('review:run');
  assert.equal(next.pending.items.length, 2);
  const gone = await again.invoke('review:discard');
  assert.deepEqual([gone.pending, gone.reviewed], [null, REVIEW_BATCH]);
  assert.equal((await again.invoke('review:apply', [{}])).applied, 0);
});

test('Diagnóstico: diz o que falta para o Claude funcionar', async (t) => {
  const check = async (core) => (await core.diagnostics()).find((c) => c.id === 'claude');
  const none = server(t, { token: false, exe: path.join(tmpDir('alexandria-sem-claude-'), 'nao-existe') });
  let c = await check(none.core);
  assert.deepEqual([c.group, c.state], ['Claude', 'warn']);
  assert.match(c.detail, /não está instalado neste servidor/);
  assert.equal((await none.rpc('claude:status')).installed, false);
  assert.equal((await none.rpc('claude:setToken', TOKEN)).hasToken, true, 'dá para guardar o código antes de o programa existir');
  assert.match((await none.rpc('import:suggest', [])).error, /não está instalado/);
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
