const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyOps, shortIds } = require('../src/main/plan-ops');
const richtext = require('../src/main/richtext');

const draft = () => ({
  modules: [
    { id: 'm1', title: 'Boas-vindas', lessons: [{ id: 'a', title: 'A', items: [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }] }, { id: 'b', title: 'B', items: [] }] },
    { id: 'm2', title: 'Receitas 2019', lessons: [{ id: 'c', title: 'C', items: [] }] },
    { id: 'm3', title: 'Receitas', lessons: [{ id: 'd', title: 'D', items: [] }] },
  ],
});
const shape = (d) => d.modules.map((m) => `${m.title}:${m.lessons.map((l) => `${l.title}${l.hidden ? '(o)' : ''}`).join(',')}`).join(' | ');

test('renomear, ocultar e mostrar', () => {
  const d = draft();
  const r = applyOps(d, [{ op: 'renameLesson', id: 'a', title: '  Aula 1  ' }, { op: 'renameModule', id: 'm1', title: 'Início' }, { op: 'hideLesson', id: 'b' }]);
  assert.equal(r.applied, 3);
  assert.equal(shape(d), 'Início:Aula 1,B(o) | Receitas 2019:C | Receitas:D');
  applyOps(d, [{ op: 'hideLesson', id: 'b', hidden: false }]);
  assert.equal(d.modules[0].lessons[1].hidden, false);
});

test('operações inválidas são ignoradas e contadas, sem estragar as outras', () => {
  const d = draft();
  const r = applyOps(d, [{ op: 'renameLesson', id: 'nao-existe', title: 'x' }, { op: 'renameLesson', id: 'a', title: '   ' }, { op: 'voar' }, null, { op: 'renameLesson', id: 'b', title: 'Bom' }]);
  assert.equal(r.applied, 1);
  assert.equal(r.skipped, 4);
  assert.equal(d.modules[0].lessons[1].title, 'Bom');
});

test('mover aula entre módulos (com posição) e módulo vazio some', () => {
  const d = draft();
  applyOps(d, [{ op: 'moveLesson', id: 'c', to: 'm1', index: 0 }]);
  assert.equal(shape(d), 'Boas-vindas:C,A,B | Receitas:D', 'm2 ficou vazio e saiu');
  applyOps(d, [{ op: 'moveLesson', id: 'c', to: 'm1', index: 2 }]);
  assert.equal(shape(d), 'Boas-vindas:A,B,C | Receitas:D', 'mesmo módulo, mais para baixo');
});

test('juntar módulos (com título) e ordenar', () => {
  const d = draft();
  applyOps(d, [{ op: 'mergeModules', ids: ['m3', 'm2'], title: 'Receitas extras' }]);
  assert.equal(shape(d), 'Boas-vindas:A,B | Receitas extras:D,C');
  applyOps(d, [{ op: 'orderModules', ids: ['m3'] }]);
  assert.equal(shape(d), 'Receitas extras:D,C | Boas-vindas:A,B', 'os não citados vão para o fim');
  applyOps(d, [{ op: 'moveModule', id: 'm1', index: 0 }]);
  assert.equal(d.modules[0].id, 'm1');
});

test('módulo novo fica mesmo vazio; apagar só módulo vazio', () => {
  const d = draft();
  applyOps(d, [{ op: 'newModule', title: 'Extra', newId: 'mx' }]);
  assert.equal(d.modules.at(-1).id, 'mx');
  applyOps(d, [{ op: 'deleteModule', id: 'm1' }, { op: 'deleteModule', id: 'mx' }]);
  assert.deepEqual(d.modules.map((m) => m.id), ['m1', 'm2', 'm3']);
});

test('itens: renomear, mover, tirar; texto da aula; remover aula', () => {
  const d = draft();
  applyOps(d, [{ op: 'renameItem', lessonId: 'a', itemId: 'y', title: 'Apostila' }, { op: 'moveItem', lessonId: 'a', itemId: 'y', index: 0 }, { op: 'setLessonText', id: 'b', text: 'Olá' }]);
  assert.deepEqual(d.modules[0].lessons[0].items.map((i) => i.title), ['Apostila', 'X']);
  assert.equal(d.modules[0].lessons[1].text, 'Olá');
  applyOps(d, [{ op: 'removeItem', lessonId: 'a', itemId: 'x' }, { op: 'removeLesson', id: 'b' }]);
  assert.equal(d.modules[0].lessons[0].items.length, 1);
  assert.equal(shape(d), 'Boas-vindas:A | Receitas 2019:C | Receitas:D');
});

test('ids curtos para o Claude e tradução de volta', () => {
  const d = draft();
  const ids = shortIds(d.modules);
  assert.equal(ids.short('m2'), 'M2');
  assert.equal(ids.short('c'), 'L3');
  const ops = ids.translate([{ op: 'moveLesson', id: 'l3', to: 'M1' }, { op: 'mergeModules', ids: ['M2', 'M3', 'M9'] }, 'lixo']);
  assert.deepEqual(ops, [{ op: 'moveLesson', id: 'c', to: 'm1' }, { op: 'mergeModules', ids: ['m2', 'm3'] }]);
});

test('HTML de plataforma vira Markdown simples (listas, títulos, links, entidades)', () => {
  const md = richtext.htmlToMarkdown('<html><head><style>p{}</style></head><body><h2>Exercício</h2><ul><li>Faça&nbsp;10 fotos</li><li>Escolha as &aacute;s</li></ul><p>Veja <a href="https://site.com/x">o guia</a> e <a href="javascript:alert(1)">isto</a>.<script>alert(1)</script></p><img src="x.png"></body></html>');
  assert.equal(md, '## Exercício\n\n- Faça 10 fotos\n- Escolha as ás\n\nVeja [o guia](https://site.com/x) e isto.');
});

test('textos: Windows-1252, BOM e Markdown do Obsidian', () => {
  assert.equal(richtext.decodeBuffer(Buffer.from([0x43, 0x61, 0x66, 0xe9])), 'Café');
  assert.equal(richtext.decodeBuffer(Buffer.from('﻿olá', 'utf8')), 'olá');
  assert.equal(richtext.cleanMarkdown('---\ntags: x\n---\n# Título\n\nVeja [[Outra nota|a outra]] e ![[img.png]] [[Nota]]'), '## Título\n\nVeja a outra e  Nota');
});
