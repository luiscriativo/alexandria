const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const imp = require('../src/main/importer');

/** Cria uma pasta de curso a partir de { 'caminho/arquivo.ext': conteúdo | tamanho }. */
function makeTree(name, files) {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pergamus-imp-')), name);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'number' ? Buffer.alloc(content) : content);
  }
  return root;
}
const titles = (d) => d.modules.map((m) => [m.title, m.lessons.map((l) => l.title)]);

test('títulos: numeração, maiúsculas, sublinhados, %20 e nomes de módulo', () => {
  assert.equal(imp.cleanTitle('1. Aula 1 - Boas Vindas'), 'Aula 1 · Boas Vindas');
  assert.equal(imp.cleanTitle('01 - Instalando o Python.mp4', { isFile: true }), 'Instalando o Python');
  assert.equal(imp.cleanTitle('10. EPISÓDIO 06 MOLLEJAS E FLAT IRON STEAK'), 'Episódio 06 Mollejas e Flat Iron Steak');
  assert.equal(imp.cleanTitle('DESMOLDANTE_CASEIRO'), 'Desmoldante Caseiro');
  assert.equal(imp.cleanTitle('Módulo 10-CARAMELO'), 'Módulo 10 · Caramelo');
  assert.equal(imp.cleanTitle('Arquivos%20'), 'Arquivos');
  assert.equal(imp.cleanTitle('2. Módulo 1 - LUZ NATURAL'), 'Módulo 1 · Luz Natural');
  assert.equal(imp.cleanTitle('01 Seja Bem Vinda(o)!'), 'Seja Bem Vinda(o)!');
});

test('nome da pasta vira título, autor e ano', () => {
  assert.deepEqual(imp.guessCourseMeta('Claude na Pratica - Lucas Lopes [2026]'), { title: 'Claude na Pratica', author: 'Lucas Lopes', year: 2026 });
  assert.deepEqual(imp.guessCourseMeta('Asimov Academy - Claude Code na prática - Daniel Alves [2026]'), { title: 'Asimov Academy - Claude Code na prática', author: 'Daniel Alves', year: 2026 });
  assert.equal(imp.guessCourseMeta('Curso de Ingles Mairo Vergara 5.0').author, '');
  assert.equal(imp.guessCourseMeta('PYTHON DO ZERO - Escola Code').title, 'Python do Zero');
});

test('tipos de arquivo e lixo de sistema', () => {
  assert.equal(imp.classify('aula.mp4'), 'video');
  assert.equal(imp.classify('aula.TS'), 'video');
  assert.equal(imp.classify('apostila.pdf'), 'pdf');
  assert.equal(imp.classify('Descrição.html'), 'text');
  assert.equal(imp.classify('planilha.xlsx'), 'file');
  assert.equal(imp.classify('.DS_Store'), null);
  assert.equal(imp.classify('desktop.ini'), null);
  assert.equal(imp.classify('Hotmart Club.url'), null);
});

test('estrutura de plataforma: módulo/aula/arquivos, descrição, Materiais e legenda', async () => {
  const root = makeTree('Fotografia - Ana [2025]', {
    '.DS_Store': 'x',
    '1. Boas-vindas/1. Aula 1 - Apresentação/1. Aula.mp4': 100,
    '1. Boas-vindas/1. Aula 1 - Apresentação/1. Aula.srt': '1\n00:00:01,000 --> 00:00:02,000\nOi\n',
    '1. Boas-vindas/1. Aula 1 - Apresentação/Descrição.html': '<p>Seja <b>bem-vindo</b>! <a href="https://x.com/a">https://x.com/a...</a></p>',
    '1. Boas-vindas/2. Grupo/Descrição.html': '<p>Entre no grupo</p>',
    '10. Bônus/1. Apostila/Materiais/Apostila.pdf': 50,
    '2. Módulo 1 - Luz/1. Aula 2 - Hora dourada/1. Aula.mp4': 100,
    '2. Módulo 1 - Luz/1. Aula 2 - Hora dourada/Materiais/Guia.pdf': 10,
  });
  const d = await imp.importFolder(root, { parentName: 'Fotografia' });
  assert.equal(d.title, 'Fotografia');
  assert.equal(d.author, 'Ana');
  assert.equal(d.year, 2025);
  assert.deepEqual(titles(d), [
    ['Boas-vindas', ['Aula 1 · Apresentação', 'Grupo']],
    ['Módulo 1 · Luz', ['Aula 2 · Hora dourada']],
    ['Bônus', ['Apostila']],
  ], 'ordem natural: 2 antes de 10');
  const l1 = d.modules[0].lessons[0];
  assert.equal(l1.items.length, 1, 'descrição não vira item');
  assert.equal(l1.items[0].kind, 'video');
  assert.equal(l1.items[0].title, 'Aula 1 · Apresentação', 'nome genérico usa o título da aula');
  assert.equal(l1.items[0].subtitles.length, 1);
  assert.match(l1.text, /\*\*bem-vindo\*\*/);
  assert.match(l1.text, /https:\/\/x\.com\/a(?!\.)/, 'link encurtado vira o endereço completo');
  assert.equal(d.modules[0].lessons[1].items.length, 0);
  assert.equal(d.modules[0].lessons[1].text, 'Entre no grupo', 'aula só com texto continua');
  assert.deepEqual(d.modules[1].lessons[0].items.map((i) => i.kind), ['video', 'pdf'], 'Materiais entram na aula');
  assert.ok(d.ignored.some((i) => i.rel === '.DS_Store'));
});

test('pasta bagunçada: arquivos soltos agrupados por nome, .ts para converter, código em .zip e capa solta', async () => {
  const root = makeTree('PYTHON DO ZERO - Escola Code', {
    '01 - Instalando.mp4': 100,
    '02 - Variáveis.ts': 100,
    '03 - Condicionais.mp4': 100,
    '03 - Condicionais.pdf': 10,
    'Resumo.mp3': 10,
    'cover.jpg': 10,
    'Anotações.md': '# Notas\n\n- item',
    'desktop.ini': 'x',
    'Projeto final/requirements.txt': 'rich',
    'Projeto final/main.py': 'print(1)',
    'Projeto final/util.py': 'x = 1',
  });
  const d = await imp.importFolder(root, { parentName: 'cursos' });
  assert.equal(d.modules.length, 1);
  assert.equal(d.modules[0].title, '');
  const ls = d.modules[0].lessons;
  assert.deepEqual(ls.map((l) => l.title), ['Instalando', 'Variáveis', 'Condicionais', 'Anotações', 'Projeto final', 'Resumo']);
  assert.equal(ls[1].items[0].needsConvert, true);
  assert.deepEqual(ls[2].items.map((i) => i.kind), ['video', 'pdf']);
  assert.equal(ls[3].items[0].kind, 'text');
  assert.match(ls[3].items[0].text, /## Notas/);
  assert.equal(ls[4].items[0].bundle, true);
  assert.equal(ls[4].items[0].kind, 'file');
  assert.ok(d.coverPath.endsWith('cover.jpg'), 'capa solta vira a capa do curso');
  assert.equal(d.stats.convert, 1);
  assert.equal(d.stats.bundles, 1);
});

test('pasta com vários vídeos de nomes próprios é módulo, não uma aula só', async () => {
  const root = makeTree('Inglês', {
    'Módulo 0 - Intro/AULA 1 - Como usar o curso.mp4': 10,
    'Módulo 0 - Intro/AULA 2 - Área de alunos.mp4': 10,
    'Módulo 0 - Intro/AULA 2 - Área de alunos.mp3': 10,
    'Módulo 1/Aula 1/Parte 1.mp4': 10,
    'Módulo 1/Aula 1/Parte 2.mp4': 10,
  });
  const d = await imp.importFolder(root, { parentName: '' });
  assert.deepEqual(titles(d), [['Módulo 0 · Intro', ['Aula 1 · Como usar o curso', 'Aula 2 · Área de alunos']], ['Módulo 1', ['Aula 1']]]);
  assert.deepEqual(d.modules[0].lessons[1].items.map((i) => i.kind), ['video', 'audio'], 'mesmo nome: vídeo + versão em áudio');
  assert.deepEqual(d.modules[1].lessons[0].items.map((i) => i.title), ['Parte 1', 'Parte 2'], 'partes genéricas ficam na mesma aula');
});

test('sufixo repetido de quem distribuiu sai dos títulos', async () => {
  const files = {};
  for (let i = 1; i <= 4; i++) files[`Iniciante - OInimigo.wtf/Lição ${i} - OInimigo.wtf/aula.mp4`] = 10;
  const d = await imp.importFolder(makeTree('Teclado', files), { parentName: '' });
  assert.equal(d.modules[0].title, 'Iniciante');
  assert.deepEqual(d.modules[0].lessons.map((l) => l.title), ['Lição 1', 'Lição 2', 'Lição 3', 'Lição 4']);
});

test('"Modo Plataforma" é ignorado e as durações do manifesto aproveitadas', async () => {
  const root = makeTree('Curso X', {
    '1. Mod/1. Aula/1. Aula.mp4': 10,
    'Modo Plataforma/index.html': '<html></html>',
    'Modo Plataforma/script.js': 'x',
    'Modo Plataforma/style.css': 'x',
    'Modo Plataforma/files_manifest.json': JSON.stringify({ modules: [{ name: '1. Mod', lessons: [{ name: '1. Aula', files: [{ path: '../1. Mod/1. Aula/1. Aula.mp4', duration: 61.4 }], lessons: [] }] }] }),
  });
  const d = await imp.importFolder(root, { parentName: '' });
  assert.deepEqual(titles(d), [['Mod', ['Aula']]]);
  assert.equal(d.modules[0].lessons[0].items[0].durationSec, 61);
  assert.ok(d.ignored.some((i) => i.rel === 'Modo Plataforma'));
});

test('página salva: a pasta "_arquivos" é ignorada e o .mhtml vira texto', async () => {
  const mhtml = ['MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="B"', '', '--B', 'Content-Type: text/html; charset="utf-8"', 'Content-Transfer-Encoding: quoted-printable', '', '<p>Receita de p=C3=A3o</p>', '--B--'].join('\r\n');
  const root = makeTree('Pão', {
    '1. Aula/1. ext.mp4': 10,
    '1. Aula/Hotmart Club.mhtml': mhtml,
    '1. Aula/Hotmart Club_arquivos/a.png': 10,
  });
  const d = await imp.importFolder(root, { parentName: '' });
  const items = d.modules[0].lessons[0].items;
  assert.deepEqual(items.map((i) => i.kind), ['video', 'text']);
  assert.equal(items[1].text, 'Receita de pão');
});

test('leitura da pasta avisa o progresso e pode ser cancelada', async () => {
  const files = {};
  for (let i = 0; i < 30; i++) files[`M/A${i}/v.mp4`] = 1;
  const root = makeTree('Grande', files);
  let calls = 0;
  const scan = await imp.scanFolder(root, { onProgress: () => { calls++; } });
  assert.equal(scan.files, 30);
  assert.ok(calls > 0);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(imp.scanFolder(root, { signal: ac.signal }), /CANCELED/);
});

test('categoria pela pasta-mãe só quando ela diz algo (não "Cursos", "Downloads", nome de plataforma)', () => {
  const { categoryFromParent } = require('../src/main/importer');
  assert.equal(categoryFromParent('Programação'), 'Programação');
  assert.equal(categoryFromParent('cursos'), '');
  assert.equal(categoryFromParent('Cloud Drive'), '');
  assert.equal(categoryFromParent('NerdAcademy'), '');
  assert.equal(categoryFromParent('Downloads'), '');
  assert.equal(categoryFromParent(''), '');
});
