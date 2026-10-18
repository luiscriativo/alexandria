const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const { spawnSync } = require('child_process');
const claude = require('../src/main/claude');
const { shortIds } = require('../src/main/plan-ops');
const covers = require('../src/main/covers');
const { zipFolder } = require('../src/main/zip');
const media = require('../src/main/media');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pergamus-t-'));

const draft = {
  sourceName: 'Brigadeiros Gourmet - Marcia Tozo', sourcePath: '/cursos/Culinária/Brigadeiros Gourmet - Marcia Tozo',
  modules: [
    { id: 'm1', title: 'Boas Vindas', lessons: [{ id: 'a', title: 'Vídeo de boas-vindas', rel: '1. Boas Vindas/1. Vídeo', text: 'Olá, seja bem-vinda ao curso de brigadeiros!', items: [{ kind: 'video', title: 'Vídeo de boas-vindas', durationSec: 252 }] }] },
    { id: 'm2', title: 'Bônus', lessons: [{ id: 'b', title: 'Cupom de desconto', rel: '13/2', text: '', items: [] }, { id: 'c', title: 'Projeto', rel: '13/3', text: '', items: [{ kind: 'file', title: 'Projeto', size: 2048, bundle: true }] }] },
  ],
  ignored: [{ rel: '.DS_Store', reason: 'arquivo de sistema' }],
};

test('prompt do Claude: estrutura com ids curtos, categorias existentes e instruções', () => {
  const ids = shortIds(draft.modules);
  const p = claude.buildPrompt(draft, ids.short, { categories: ['Culinária', 'IA'], tags: ['receitas', 'iniciante'], descriptionMax: 300, imageCount: 7, instructions: 'tom informal' });
  assert.match(p, /M1 "Boas Vindas" — 1 aula/);
  assert.match(p, /L1 "Vídeo de boas-vindas" — vídeo 4:12, descrição: "Olá, seja bem-vinda/);
  assert.match(p, /L3 "Projeto" — arquivo 2 KB \(pasta de código\/notas em \.zip\)/);
  assert.match(p, /\.DS_Store/);
  assert.match(p, /NO MÁXIMO 300 caracteres/);
  assert.match(p, /até 7 URLs/);
  assert.match(p, /Culinária, IA/);
  assert.match(p, /Reaproveite estas.*receitas, iniciante/);
  assert.match(p, /tom informal/);
  assert.match(p, /Culinária/, 'cita a pasta de cima');
});

test('resposta do Claude é limpa: URLs inválidas, operações desconhecidas e tamanhos', () => {
  const s = claude.cleanSuggestion({
    title: '  Curso  Brigadeiros  ', author: 'Márcia', description: 'x'.repeat(2000), category: 'Culinária', tags: ['doces', 'doces', ''],
    images: ['https://a.com/1.jpg', 'javascript:alert(1)', 'ftp://x', 'https://a.com/1.jpg'], pages: ['nada'],
    operations: [{ op: 'hideLesson', id: 'L2' }, { op: 'rm -rf' }, null],
    questions: [{ text: 'Juntar?', options: [{ label: 'Sim', operations: [{ op: 'mergeModules', ids: ['M1', 'M2'] }] }, { label: 'Não', operations: [] }] }, { text: '', options: [] }],
    summary: 'ok',
  }, { descriptionMax: 400 });
  assert.equal(s.title, 'Curso Brigadeiros');
  assert.equal(s.description.length, 500);
  assert.deepEqual(s.tags, ['doces']);
  assert.deepEqual(s.images, ['https://a.com/1.jpg']);
  assert.deepEqual(s.pages, []);
  assert.deepEqual(s.operations, [{ op: 'hideLesson', id: 'L2' }]);
  assert.equal(s.questions.length, 1);
});

/** "claude" falso: lê o prompt e responde em stream-json, como o de verdade. */
function fakeClaude(dir, body) {
  const js = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(js, `let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{${body}});`);
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'claude.cmd');
    fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, 'claude');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
  fs.chmodSync(sh, 0o755);
  return sh;
}

test('executa o Claude: progresso das ferramentas e resposta estruturada', async () => {
  const dir = tmp();
  const exe = fakeClaude(dir, `
    const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'brigadeiro curso' } }] } });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebFetch', input: { url: 'https://www.hotmart.com/x' } }] } });
    out({ type: 'result', is_error: false, structured_output: { title: 'T', echo: input.length > 10, args: process.argv.slice(2).includes('--json-schema') } });
  `);
  const steps = [];
  const r = await claude.runClaude({ exe, prompt: 'um prompt qualquer', workDir: path.join(dir, 'w'), onProgress: (t) => steps.push(t) });
  assert.deepEqual(steps, ['Pesquisando: brigadeiro curso', 'Lendo hotmart.com']);
  assert.equal(r.title, 'T');
  assert.equal(r.echo, true, 'o prompt chegou pela entrada');
  assert.equal(r.args, true, 'o esquema foi passado');
});

test('erros do Claude viram mensagens claras (login, sem resposta, sem programa)', async () => {
  const dir = tmp();
  const login = fakeClaude(dir, `process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Invalid API key · Please run /login' }) + '\\n');`);
  await assert.rejects(claude.runClaude({ exe: login, prompt: 'x', workDir: dir }), /rode "claude" para entrar/);
  const dir2 = tmp();
  const mute = fakeClaude(dir2, `process.stderr.write('falhou feio\\n'); process.exit(3);`);
  await assert.rejects(claude.runClaude({ exe: mute, prompt: 'x', workDir: dir2 }), /não respondeu: falhou feio/);
  await assert.rejects(claude.runClaude({ exe: '', prompt: 'x', workDir: dir }), /Não encontrei o Claude Code/);
});

test('Claude pode ser cancelado e tem tempo limite', async () => {
  const dir = tmp();
  const slow = fakeClaude(dir, 'setTimeout(() => {}, 60000);');
  const ac = new AbortController();
  const p = claude.runClaude({ exe: slow, prompt: 'x', workDir: dir, signal: ac.signal });
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(p, /CANCELED/);
  await assert.rejects(claude.runClaude({ exe: slow, prompt: 'x', workDir: dir, timeoutMs: 400 }), /demorou mais de/);
});

test('capas: variantes de tamanho viram uma só e og:image é lida das páginas', () => {
  assert.equal(covers.variant('https://cdn1.site.com/img/capa_1366x655.jpg').key, covers.variant('https://cdn2.site.com/img/capa_640x320.jpg').key);
  assert.equal(covers.variant('https://site.com/a_1366x655.jpg').size, 1366);
  const html = '<meta property="og:image" content="/img/capa.jpg"><meta name="twitter:image" content="https://cdn.com/t.png"><img src="https://cdn.com/logo.png"><img src="https://cdn.com/foto-grande.jpg">';
  assert.deepEqual(covers.imagesFromHtml(html, 'https://site.com/curso'), ['https://site.com/img/capa.jpg', 'https://cdn.com/t.png', 'https://cdn.com/foto-grande.jpg']);
});

const hasFfmpeg = (() => { try { return spawnSync(media.ffmpegPath(), ['-version']).status === 0; } catch { return false; } })();

test('capas: baixa imagens (e as da página), descarta pequenas e repetidas', { skip: !hasFfmpeg && 'sem ffmpeg' }, async (t) => {
  const dir = tmp();
  const big = path.join(dir, 'big.png');
  const small = path.join(dir, 'small.png');
  spawnSync(media.ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=800x600', '-frames:v', '1', big]);
  spawnSync(media.ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', small]);
  const server = http.createServer((req, res) => {
    if (req.url === '/pagina') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<meta property="og:image" content="/big2.png">'); return; }
    const f = { '/big.png': big, '/big2.png': big, '/small.png': small }[req.url];
    if (!f) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const found = [];
  const n = await covers.fetchCandidates({ images: [`${base}/big.png`, `${base}/small.png`, `${base}/404.png`], pages: [`${base}/pagina`], dir: path.join(dir, 'sug'), onFound: (c) => found.push(c) });
  assert.equal(n, 1, 'a pequena sai e a da página é a mesma imagem');
  assert.equal(found[0].width, 800);
  assert.ok(fs.existsSync(found[0].file) && found[0].file.endsWith('.jpg'));
});

/** Lê um .zip (diretório central) e devolve { nome: conteúdo }. */
function readZip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(off + 26);
    const lelen = buf.readUInt16LE(off + 28);
    const data = buf.subarray(off + 30 + lnlen + lelen, off + 30 + lnlen + lelen + csize);
    out[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    p += 46 + nlen + elen + clen;
  }
  return out;
}

test('zip: pasta inteira com nomes acentuados; pula node_modules e .git', async () => {
  const dir = tmp();
  const proj = path.join(dir, 'Projeto Ação');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'node_modules', 'x'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'main.py'), 'print("olá")\n'.repeat(50));
  fs.writeFileSync(path.join(proj, 'src', 'função.js'), 'export {}');
  fs.writeFileSync(path.join(proj, 'node_modules', 'x', 'i.js'), 'x');
  fs.writeFileSync(path.join(proj, '.git', 'HEAD'), 'x');
  const out = path.join(dir, 'p.zip');
  let last = 0;
  const r = await zipFolder(proj, out, { onProgress: ({ fraction }) => { last = fraction; } });
  assert.equal(r.files, 2);
  assert.equal(last, 1);
  const files = readZip(fs.readFileSync(out));
  assert.deepEqual(Object.keys(files).sort(), ['Projeto Ação/main.py', 'Projeto Ação/src/função.js']);
  assert.equal(files['Projeto Ação/main.py'], 'print("olá")\n'.repeat(50));
});
