const { test } = require('node:test');
const assert = require('node:assert/strict');
const v = require('../main/catalog-view');

const file = (id, extra = {}) => ({ messageId: id, size: 1000, mimeType: 'video/mp4', name: `${id}.mp4`, ...extra });
const item = (id, kind, extra = {}) => ({ id, kind, title: '', file: kind === 'text' ? null : file(Number(id.replace(/\D/g, '')) || 1), text: kind === 'text' ? 'texto' : '', durationSec: 0, subtitles: [], ...extra });
const lesson = (id, items, extra = {}) => ({ id, title: `Aula ${id}`, text: '', hidden: false, items, ...extra });
const course = (id, modules, extra = {}) => ({ id, title: `Curso ${id}`, author: '', category: '', tags: [], cover: null, modules, addedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra });

const c1 = course('c1', [
  { id: 'm1', title: 'Começo', lessons: [lesson('l1', [item('i1', 'video', { durationSec: 600 }), item('i2', 'pdf')]), lesson('l2', [], { text: 'só texto' }), lesson('lx', [item('i9', 'video')], { hidden: true })] },
  { id: 'm2', title: 'Fim', lessons: [lesson('l3', [item('i3', 'file')]), lesson('l4', [item('i4', 'audio', { durationSec: 120 })])] },
  { id: 'm3', title: 'Só oculta', lessons: [lesson('ly', [], { hidden: true, text: 'x' })] },
], { cover: { messageId: 99 } });

test('item principal: vídeo antes de PDF; aula só de arquivo não tem principal', () => {
  assert.equal(v.mainItem(c1.modules[0].lessons[0]).id, 'i1');
  assert.deepEqual(v.attachments(c1.modules[0].lessons[0]).map((i) => i.id), ['i2']);
  assert.equal(v.mainItem(c1.modules[1].lessons[0]), null);
  assert.equal(v.lessonKind(c1.modules[1].lessons[0]), 'file');
  assert.equal(v.lessonKind(c1.modules[0].lessons[1]), 'text');
});

test('aulas ocultas ficam de fora da ordem, da navegação e dos números', () => {
  assert.deepEqual(v.lessonsInOrder(c1).map((x) => x.lesson.id), ['l1', 'l2', 'l3', 'l4']);
  assert.deepEqual(v.visibleModules(c1).map((m) => m.id), ['m1', 'm2']);
  assert.equal(v.nextLesson(c1, 'l2').id, 'l3');
  assert.equal(v.prevLesson(c1, 'l3').id, 'l2');
  assert.equal(v.nextLesson(c1, 'l4'), null);
  assert.deepEqual(v.lessonPosition(c1, 'l3'), { module: 2, lesson: 1, modules: 2, moduleTitle: 'Fim' });
  const s = v.courseStats(c1);
  assert.equal(s.lessons, 4);
  assert.equal(s.hidden, 2);
  assert.equal(s.modules, 2);
  assert.equal(s.durationSec, 720);
  assert.equal(s.pdfs, 1);
});

test('itens sem arquivo contam como pendentes (menos os textos)', () => {
  const c = course('p', [{ id: 'm', title: '', lessons: [lesson('a', [item('i1', 'video', { file: null }), item('i2', 'text')])] }]);
  assert.equal(v.courseStats(c).pending, 1);
  assert.equal(v.isPending(c.modules[0].lessons[0].items[1]), false);
});

test('mensagens referenciadas: capa, arquivos e legendas', () => {
  const c = course('r', [{ id: 'm', title: '', lessons: [lesson('a', [item('i5', 'video', { subtitles: [{ messageId: 77 }] })])] }], { cover: { messageId: 1 } });
  assert.deepEqual([...v.referencedMessageIds({ courses: [c] })].sort((a, b) => a - b), [1, 5, 77]);
});

test('busca ignora acentos e procura em autor, categoria e tags; categorias somam grafias', () => {
  const list = [course('a', [], { title: 'Programação Python', author: 'Ana', category: 'Tecnologia' }), course('b', [], { title: 'Pão', category: 'tecnologia', tags: ['fermentação'] }), course('c', [], { title: 'Violão', category: 'Música' })];
  assert.deepEqual(v.searchCourses(list, 'programacao ana').map((c) => c.id), ['a']);
  assert.deepEqual(v.searchCourses(list, 'FERMENTACAO').map((c) => c.id), ['b']);
  assert.deepEqual(v.categories(list), [{ name: 'Tecnologia', count: 2 }, { name: 'Música', count: 1 }]);
  assert.deepEqual(v.filterByCategory(list, 'TECNOLOGIA').map((c) => c.id), ['a', 'b']);
});

test('tags: contagem sem repetir grafias, filtro estreita e fileiras do Início por categoria', () => {
  const list = [
    course('a', [], { title: 'A', category: 'Tecnologia', tags: ['Python', 'iniciante', '#python'], addedAt: '2026-01-01T00:00:00Z' }),
    course('b', [], { title: 'B', category: 'tecnologia', tags: ['python', 'Dados'], addedAt: '2026-03-01T00:00:00Z' }),
    course('c', [], { title: 'C', category: 'Música', tags: ['Iniciante'], addedAt: '2026-02-01T00:00:00Z' }),
    course('d', [], { title: 'D' }),
  ];
  assert.deepEqual(v.tagsOf(list), [{ name: 'iniciante', count: 2 }, { name: 'Python', count: 2 }, { name: 'Dados', count: 1 }]);
  assert.deepEqual(v.filterByTags(list, ['PYTHON']).map((c) => c.id), ['a', 'b']);
  assert.deepEqual(v.filterByTags(list, ['python', 'iniciante']).map((c) => c.id), ['a']);
  assert.equal(v.filterByTags(list, []), list);
  const rows = v.categoryRows(list);
  assert.deepEqual(rows.map((r) => [r.name, r.courses.map((c) => c.id)]), [['Tecnologia', ['b', 'a']]], 'Música tem um curso só');
  assert.deepEqual(v.categoryRows(list, { minCourses: 1 }).map((r) => r.name), ['Tecnologia', 'Música']);
  assert.deepEqual(v.categoryRows([list[0], list[1]]), [], 'uma categoria só não vira fileira');
});

test('ordenação natural e por título sem artigo', () => {
  assert.deepEqual(['Aula 10', 'Aula 2', 'aula 1'].sort(v.naturalCompare), ['aula 1', 'Aula 2', 'Aula 10']);
  assert.equal(v.sortKey('O Curso de Pão'), 'curso de pao');
});

test('vídeo terminado: margem proporcional (vídeos curtos não terminam no começo)', () => {
  assert.equal(v.isFinished(4, 24), false);
  assert.equal(v.isFinished(22, 24), true);
  assert.equal(v.isFinished(3500, 3600), true);
  assert.equal(v.isFinished(3000, 3600), false);
  assert.equal(v.isFinished(0, 0), false);
  const p = v.applyProgress(null, 22, 24);
  assert.equal(p.watched, true);
  assert.equal(p.position, 0);
  assert.equal(v.resumePosition({ position: 300, duration: 3600 }), 300);
  assert.equal(v.resumePosition({ position: 5, duration: 3600 }), 0);
});

test('progresso do curso e aula para continuar', () => {
  const prog = {};
  assert.equal(v.resumeLesson(c1, prog).id, 'l1');
  assert.deepEqual(v.courseProgress(c1, prog), { done: 0, total: 4, percent: 0, started: false });
  prog.l1 = { done: true, updatedAt: 10 };
  assert.equal(v.resumeLesson(c1, prog).id, 'l2', 'depois da última concluída');
  prog.l3 = { done: false, updatedAt: 20 };
  assert.equal(v.resumeLesson(c1, prog).id, 'l3', 'a última mexida, se não terminou');
  prog.l3 = { done: true, updatedAt: 20 };
  assert.equal(v.resumeLesson(c1, prog).id, 'l4');
  prog[v.mediaKey('i4')] = { position: 50, duration: 120, updatedAt: 30 };
  assert.equal(v.lastStudied(c1, prog), 30);
  assert.equal(v.courseProgress(c1, prog).percent, 50);
});

test('continuar estudando: só cursos começados e não terminados, mais recentes primeiro', () => {
  const c2 = course('c2', [{ id: 'mm', title: '', lessons: [lesson('z1', [item('i7', 'video')])] }]);
  const prog = { l1: { done: true, updatedAt: 5 }, z1: { done: false, updatedAt: 50 } };
  const list = v.continueLearning({ courses: [c1, c2] }, prog);
  assert.deepEqual(list.map((x) => x.course.id), ['c2', 'c1']);
  prog.z1.done = true;
  assert.deepEqual(v.continueLearning({ courses: [c1, c2] }, prog).map((x) => x.course.id), ['c1'], 'curso terminado sai');
});
