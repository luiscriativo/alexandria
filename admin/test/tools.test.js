const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { applyOps } = require('../src/main/plan-ops');
const tools = require('../src/main/tools');
const media = require('../src/main/media');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pergamus-tools-'));
const draft = () => ({
  modules: [
    { id: 'm1', title: 'Módulo 1 - OInimigo.wtf', lessons: [
      { id: 'a', title: 'Aula 1 - OInimigo.wtf', text: 'Texto A', items: [{ id: 'v', kind: 'video', title: 'V' }, { id: 'p', kind: 'pdf', title: 'P' }, { id: 'z', kind: 'file', title: 'Z' }] },
      { id: 'b', title: 'Aula 2 - OInimigo.wtf', text: 'Texto B', items: [{ id: 'x', kind: 'audio', title: 'X' }] },
    ] },
    { id: 'm2', title: 'Extra', lessons: [{ id: 'c', title: 'Sozinha', text: '', items: [{ id: 'y', kind: 'image', title: 'Y' }] }] },
  ],
});
const titles = (d) => d.modules.map((m) => `${m.title}:${m.lessons.map((l) => `${l.title}[${l.items.map((i) => i.id).join('')}]`).join(',')}`).join(' | ');

test('item vira aula própria logo abaixo; juntar aulas leva itens e textos', () => {
  const d = draft();
  applyOps(d, [{ op: 'splitItem', lessonId: 'a', itemId: 'p', newId: 'n' }]);
  assert.equal(titles(d), 'Módulo 1 - OInimigo.wtf:Aula 1 - OInimigo.wtf[vz],P[p],Aula 2 - OInimigo.wtf[x] | Extra:Sozinha[y]');
  applyOps(d, [{ op: 'mergeLessons', ids: ['a', 'b'] }]);
  assert.equal(titles(d), 'Módulo 1 - OInimigo.wtf:Aula 1 - OInimigo.wtf[vzx],P[p] | Extra:Sozinha[y]');
  assert.equal(d.modules[0].lessons[0].text, 'Texto A\n\nTexto B');
  applyOps(d, [{ op: 'mergeLessons', ids: ['a', 'c'], title: 'Tudo junto' }]);
  assert.equal(titles(d), 'Módulo 1 - OInimigo.wtf:Tudo junto[vzxy],P[p]', 'módulo que ficou vazio some');
});

test('adicionar e trocar itens (arquivos → um .zip no lugar do primeiro)', () => {
  const d = draft();
  applyOps(d, [{ op: 'addItems', lessonId: 'b', items: [{ id: 'k', kind: 'pdf' }] }, { op: 'addItems', lessonId: 'b', index: 0, items: [{ id: 'j', kind: 'pdf' }] }]);
  assert.deepEqual(d.modules[0].lessons[1].items.map((i) => i.id), ['j', 'x', 'k']);
  applyOps(d, [{ op: 'replaceItems', lessonId: 'a', itemIds: ['p', 'z'], item: { id: 'zip', kind: 'file' } }]);
  assert.deepEqual(d.modules[0].lessons[0].items.map((i) => i.id), ['v', 'zip']);
  const r = applyOps(d, [{ op: 'addItems', lessonId: 'a', items: [{ semId: true }] }, { op: 'replaceItems', lessonId: 'a', itemIds: ['nada'], item: { id: 'q', kind: 'pdf' } }]);
  assert.equal(r.skipped, 2);
});

test('localizar e substituir nos nomes: limpa separadores que sobram e conta as trocas', () => {
  const d = draft();
  const op = { op: 'replaceTitles', find: 'oinimigo.WTF', replace: '' };
  applyOps(d, [op]);
  assert.equal(op.count, 3);
  assert.equal(titles(d), 'Módulo 1:Aula 1[vpz],Aula 2[x] | Extra:Sozinha[y]');
  const d2 = draft();
  applyOps(d2, [{ op: 'replaceTitles', find: 'Aula', replace: 'Lição', scope: 'lessons' }]);
  assert.equal(d2.modules[0].lessons[0].title, 'Lição 1 - OInimigo.wtf');
  assert.equal(d2.modules[0].title, 'Módulo 1 - OInimigo.wtf', 'só as aulas');
});

test('compactar arquivos e pastas soltos num .zip (com as subpastas)', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'aula', 'codigo', 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'aula', 'apostila.pdf'), '%PDF');
  fs.writeFileSync(path.join(dir, 'aula', 'codigo', 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(dir, 'aula', 'codigo', 'main.py'), 'y');
  const out = path.join(dir, 'saida.zip');
  const r = await tools.zipPaths([path.join(dir, 'aula', 'apostila.pdf'), path.join(dir, 'aula', 'codigo')], out);
  assert.equal(r.files, 3);
  const buf = fs.readFileSync(out);
  const names = [];
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) { const n = buf.readUInt16LE(p + 28); names.push(buf.subarray(p + 46, p + 46 + n).toString()); p += 46 + n + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32); }
  assert.deepEqual(names.sort(), ['apostila.pdf', 'codigo/main.py', 'codigo/src/a.js']);
  await assert.rejects(tools.zipPaths([], out), /Não há arquivos|Cannot read/);
  assert.ok(zlib);
});

test('texto da aula vira HTML para o PDF (títulos, listas, links, negrito, escapes)', () => {
  const html = tools.markdownToHtml('## Exercício\n\n- **um**\n- dois\n\nVeja [o guia](https://x.com) e <script>.');
  assert.equal(html, '<h3>Exercício</h3>\n<ul><li><b>um</b></li><li>dois</li></ul>\n<p>Veja <a href="https://x.com">o guia</a> e &lt;script&gt;.</p>');
  assert.equal(tools.safeFile('a/b:c?'), 'a_b_c_');
  assert.equal(tools.commonDir(['/x/y/z', '/x/y/w']).replace(/\\/g, '/').replace(/^[A-Z]:/, ''), '/x/y');
});

const hasFfmpeg = (() => { try { return spawnSync(media.ffmpegPath(), ['-version']).status === 0; } catch { return false; } })();

test('áudio que o Player não toca (.wma) vira .m4a', { skip: !hasFfmpeg && 'sem ffmpeg' }, async () => {
  const dir = tmp();
  const wma = path.join(dir, 'aula.wma');
  spawnSync(media.ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2', '-c:a', 'wmav2', wma]);
  let last = 0;
  const out = await tools.audioToM4a(media, wma, path.join(dir, 'aula.m4a'), { onProgress: ({ fraction }) => { last = fraction; } });
  assert.ok(fs.statSync(out).size > 1000);
  assert.ok(last > 0.5);
  const { stderr } = await media.runFfmpeg(['-hide_banner', '-i', out]);
  assert.match(stderr, /Audio: aac/);
  assert.ok(tools.AUDIO_CONVERT.has('wma') && tools.IMAGE_CONVERT.has('heic'));
});
