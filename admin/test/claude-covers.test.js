const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const zlib = require('zlib');
const claude = require('../src/main/claude');
const covers = require('../src/main/covers');
const { zipFolder } = require('../src/main/zip');

const tmp = () => tmpDir('alexandria-t-');

const drafts = [
  { name: 'Tex 012 (1975).cbz', format: 'cbz', pages: 98, meta: { kind: 'comic', title: 'Tex', series: 'Tex', number: '12', volume: null, authors: [], artists: [], publisher: '', year: 1975 } },
  { name: 'alencar - o guarani.epub', format: 'epub', pages: 0, meta: { kind: 'book', title: 'O Guarani', series: '', number: '', authors: ['José de Alencar'], isbn: '9788508040000' } },
];

test('prompt do Claude: uma linha por obra, com o que já se sabe, e as grafias do acervo', () => {
  const p = claude.buildPrompt(drafts, { categories: ['Faroeste', 'Romance'], tags: ['bonelli'], publishers: ['Editora Vecchi'], series: ['Tex', 'Zagor'], descriptionMax: 300, instructions: 'prefira edições brasileiras' });
  assert.match(p, /W1 · arquivo "Tex 012 \(1975\)\.cbz" · CBZ · 98 páginas · parece HQ · já sei: título "Tex"; série "Tex"; nº 12; ano 1975/);
  assert.match(p, /W2 · arquivo "alencar - o guarani\.epub" · EPUB · parece livro · já sei: título "O Guarani"; autoria: José de Alencar; ISBN 9788508040000/);
  assert.match(p, /NO MÁXIMO 300 caracteres/);
  assert.match(p, /Faroeste, Romance/);
  assert.match(p, /Reaproveite estas.*bonelli/);
  assert.match(p, /Editora Vecchi/);
  assert.match(p, /Tex, Zagor/);
  assert.match(p, /prefira edições brasileiras/);
  assert.match(p, /Nunca invente/);
});

test('resposta do Claude é limpa: refs, tipos, anos, URLs e tamanhos', () => {
  const s = claude.cleanSuggestion({
    works: [
      { ref: 'w1', kind: 'comic', title: '  O Vale  da Morte ', series: 'Tex', number: '12', volume: 3.5, authors: ['G. L. Bonelli', 'G. L. Bonelli', ''], artists: ['Galep'], publisher: 'Vecchi', year: 1975, month: 13,
        language: 'PT-br', isbn: '978-85-1', category: 'Faroeste', tags: ['#Western', 'faroeste'], description: 'x'.repeat(2000), rtl: 'sim', links: ['https://guiadosquadrinhos.com/x', 'javascript:alert(1)'], confidence: 'alta', note: '' },
      { ref: 'X9', title: 'ignorado' },
      { ref: 'W2', kind: 'novela', title: 'O Guarani', year: 1200, confidence: 'talvez' },
    ],
    seriesNotes: [{ name: 'Tex', description: 'Faroeste italiano.', publisher: 'Bonelli' }, { name: '', description: 'x' }],
    summary: 'ok',
  }, { descriptionMax: 400 });
  const a = s.works.get('W1');
  assert.equal(a.title, 'O Vale da Morte');
  assert.equal(a.volume, null);
  assert.deepEqual(a.authors, ['G. L. Bonelli']);
  assert.equal(a.month, null);
  assert.equal(a.language, 'pt');
  assert.equal(a.isbn, '978851');
  assert.deepEqual(a.tags, ['western', 'faroeste']);
  assert.equal(a.description.length, 600);
  assert.equal(a.rtl, false);
  assert.deepEqual(a.links, ['https://guiadosquadrinhos.com/x']);
  assert.equal(s.works.has('X9'), false);
  const b = s.works.get('W2');
  assert.equal(b.kind, null);
  assert.equal(b.year, null);
  assert.equal(b.confidence, 'baixa');
  assert.deepEqual(s.seriesNotes, [{ name: 'Tex', description: 'Faroeste italiano.', publisher: 'Bonelli' }]);
  assert.equal(claude.cleanSuggestion(null).works.size, 0);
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
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'tex 12 vecchi' } }] } });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebFetch', input: { url: 'https://www.guiadosquadrinhos.com/x' } }] } });
    out({ type: 'result', is_error: false, structured_output: { title: 'T', echo: input.length > 10, args: process.argv.slice(2).includes('--json-schema') } });
  `);
  const steps = [];
  const r = await claude.runClaude({ exe, prompt: 'um prompt qualquer', workDir: path.join(dir, 'w'), onProgress: (t) => steps.push(t) });
  assert.deepEqual(steps, ['Pesquisando: tex 12 vecchi', 'Lendo guiadosquadrinhos.com']);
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
  await assert.rejects(claude.runClaude({ exe: '', prompt: 'x', workDir: dir }), /preciso ter o Claude Code neste computador/);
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

test('capas: baixa imagens (e as da página), descarta pequenas e repetidas', async (t) => {
  const dir = tmp();
  // "Conversor" falso: o tamanho vem no próprio arquivo (BIG/SMALL)
  const imaging = { async toJpegFile(input, out) { const s = input.toString(); fs.writeFileSync(out, 'jpg'); return s.includes('BIG') ? { width: 800, height: 1200 } : { width: 64, height: 64 }; } };
  const png = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]);
  const http = require('http');
  const server = http.createServer((req, res) => {
    if (req.url === '/pagina') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<meta property="og:image" content="/big2.png">'); return; }
    const body = { '/big.png': png('BIG'), '/big2.png': png('BIG'), '/small.png': png('SMALL') }[req.url];
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const found = [];
  const n = await covers.fetchCandidates({ images: [`${base}/big.png`, `${base}/small.png`, `${base}/404.png`], pages: [`${base}/pagina`], dir: path.join(dir, 'sug'), imaging, onFound: (c) => found.push(c) });
  assert.equal(n, 1, 'a pequena sai e a da página é a mesma imagem');
  assert.equal(found[0].width, 800);
  assert.ok(found[0].file.endsWith('.jpg'));
  const local = await covers.prepareImage(png('BIG'), path.join(dir, 'capas'), imaging);
  assert.equal(local.height, 1200);
  await assert.rejects(covers.prepareImage(png('x'), path.join(dir, 'capas'), { toJpegFile: async () => null }), /não pôde ser lida/);
  covers.cleanSuggestions(path.join(dir, 'capas'), []);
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

test('zip: só os arquivos escolhidos, na raiz e na ordem dada (pasta de páginas → CBZ)', async () => {
  const dir = tmp();
  const pages = path.join(dir, 'Almanaque');
  fs.mkdirSync(pages);
  for (const n of ['pag 2.jpg', 'pag 10.jpg', 'capa.jpg', 'nota.txt']) fs.writeFileSync(path.join(pages, n), n);
  const out = path.join(dir, 'a.cbz');
  const r = await zipFolder(pages, out, { withRoot: false, files: ['capa.jpg', 'pag 2.jpg', 'pag 10.jpg'].map((n) => path.join(pages, n)) });
  assert.equal(r.files, 3);
  assert.deepEqual(Object.keys(readZip(fs.readFileSync(out))), ['capa.jpg', 'pag 2.jpg', 'pag 10.jpg']);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(zipFolder(pages, path.join(dir, 'b.cbz'), { signal: ac.signal }), /CANCELED/);
  assert.equal(fs.existsSync(path.join(dir, 'b.cbz')), false, 'cancelado não deixa arquivo pela metade');
});

test('Claude instalado pelo npm no Windows: o caminho sem extensão vira o .cmd e a pesquisa roda', { skip: process.platform !== 'win32' }, async () => {
  // A pasta fica como a do npm/nvm: "claude" (para o Git Bash), "claude.cmd" e "claude.ps1"
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(dir, 'claude.ps1'), 'exit 0\r\n');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@echo off\r\necho {"type":"result","structured_output":{"works":[],"summary":"ok"}}\r\n');
  const cmd = path.join(dir, 'claude.cmd');
  assert.equal(claude.runnablePath(path.join(dir, 'claude')), cmd, 'o "where" devolve este, sem extensão');
  assert.equal(claude.runnablePath(path.join(dir, 'claude.ps1')), cmd);
  assert.equal(claude.runnablePath(cmd), cmd);
  assert.equal(claude.runnablePath(path.join(dir, 'outro')), '', 'nada para iniciar');
  // Antes: "spawn …\claude ENOENT". Agora roda pelo .cmd
  const data = await claude.runClaude({ exe: path.join(dir, 'claude'), prompt: 'teste', workDir: path.join(dir, 'trabalho'), timeoutMs: 20000 });
  assert.deepEqual(data, { works: [], summary: 'ok' });
  // Sem nada instalado: a mensagem diz o que fazer, sem "spawn" nem "ENOENT"
  await assert.rejects(claude.runClaude({ exe: path.join(dir, 'outro'), prompt: 'teste', workDir: path.join(dir, 'trabalho') }), (e) => e.code === 'NO_CLI' && /claude\.com\/claude-code/.test(e.message) && !/ENOENT|spawn/.test(e.message));
});
