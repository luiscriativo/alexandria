// Alterações na proposta de curso (e nos cursos já cadastrados): renomear, mover, ocultar,
// juntar módulos… Tanto as sugestões do Claude quanto as edições feitas na tela chegam aqui
// como "operações", aplicadas de um jeito só e testadas (test/plan-ops.test.js).
'use strict';

const crypto = require('crypto');

const newId = () => crypto.randomUUID();
const clampTitle = (t, max = 300) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function findLessonIn(modules, id) {
  for (const m of modules) {
    const i = m.lessons.findIndex((l) => l.id === id);
    if (i >= 0) return { module: m, index: i, lesson: m.lessons[i] };
  }
  return null;
}

/**
 * Aplica operações a { modules } (muda o objeto). Operações inválidas (id que não existe,
 * título vazio) são ignoradas e contadas em `skipped` — uma sugestão ruim não estraga as outras.
 *
 *   { op: 'renameModule', id, title }        { op: 'renameLesson', id, title }
 *   { op: 'hideLesson', id, hidden = true }   { op: 'moveLesson', id, to, index? }
 *   { op: 'mergeModules', ids: [...], title? } (as aulas vão para o primeiro)
 *   { op: 'orderModules', ids: [...] }        { op: 'moveModule', id, index }
 *   { op: 'newModule', title, index? }        { op: 'deleteModule', id } (só vazio)
 *   { op: 'removeLesson', id }                { op: 'renameItem', lessonId, itemId, title }
 *   { op: 'removeItem', lessonId, itemId }    { op: 'moveItem', lessonId, itemId, index }
 */
function applyOps(target, ops) {
  const modules = target.modules;
  const hadLessons = new Set(modules.filter((m) => m.lessons.length).map((m) => m.id));
  let applied = 0;
  let skipped = 0;
  const done = (ok) => { if (ok) applied++; else skipped++; };

  for (const o of ops || []) {
    if (!o || typeof o !== 'object') { skipped++; continue; }
    switch (o.op) {
      case 'renameModule': {
        const m = modules.find((x) => x.id === o.id);
        const t = clampTitle(o.title);
        if (m) m.title = t; // módulo pode ficar sem nome (aulas soltas)
        done(!!m);
        break;
      }
      case 'renameLesson': {
        const f = findLessonIn(modules, o.id);
        const t = clampTitle(o.title);
        if (f && t) f.lesson.title = t;
        done(!!(f && t));
        break;
      }
      case 'hideLesson': {
        const f = findLessonIn(modules, o.id);
        if (f) f.lesson.hidden = o.hidden !== false;
        done(!!f);
        break;
      }
      case 'moveLesson': {
        const f = findLessonIn(modules, o.id);
        const to = modules.find((x) => x.id === o.to) || f?.module;
        if (!f || !to) { done(false); break; }
        f.module.lessons.splice(f.index, 1);
        const idx = Number.isInteger(o.index) ? Math.max(0, Math.min(o.index, to.lessons.length)) : to.lessons.length;
        to.lessons.splice(idx, 0, f.lesson);
        done(true);
        break;
      }
      case 'removeLesson': {
        const f = findLessonIn(modules, o.id);
        if (f) f.module.lessons.splice(f.index, 1);
        done(!!f);
        break;
      }
      case 'mergeModules': {
        const list = (o.ids || []).map((id) => modules.find((x) => x.id === id)).filter(Boolean);
        if (list.length < 2) { done(false); break; }
        const [first, ...rest] = list;
        for (const m of rest) {
          first.lessons.push(...m.lessons);
          modules.splice(modules.indexOf(m), 1);
        }
        if (o.title != null) first.title = clampTitle(o.title);
        done(true);
        break;
      }
      case 'orderModules': {
        const ids = (o.ids || []).filter((id) => modules.some((m) => m.id === id));
        if (!ids.length) { done(false); break; }
        const rank = new Map(ids.map((id, i) => [id, i]));
        // Os que não foram citados ficam no fim, na ordem em que estavam
        const sorted = [...modules].sort((a, b) => (rank.get(a.id) ?? 1e6 + modules.indexOf(a)) - (rank.get(b.id) ?? 1e6 + modules.indexOf(b)));
        modules.splice(0, modules.length, ...sorted);
        done(true);
        break;
      }
      case 'moveModule': {
        const i = modules.findIndex((x) => x.id === o.id);
        if (i < 0 || !Number.isInteger(o.index)) { done(false); break; }
        const [m] = modules.splice(i, 1);
        modules.splice(Math.max(0, Math.min(o.index, modules.length)), 0, m);
        done(true);
        break;
      }
      case 'newModule': {
        const m = { id: o.newId || newId(), title: clampTitle(o.title), lessons: [] };
        const idx = Number.isInteger(o.index) ? Math.max(0, Math.min(o.index, modules.length)) : modules.length;
        modules.splice(idx, 0, m);
        done(true);
        break;
      }
      case 'deleteModule': {
        const i = modules.findIndex((x) => x.id === o.id);
        if (i < 0 || modules[i].lessons.length) { done(false); break; }
        modules.splice(i, 1);
        done(true);
        break;
      }
      case 'setLessonText': {
        const f = findLessonIn(modules, o.id);
        if (f) f.lesson.text = String(o.text ?? '').slice(0, 200000);
        done(!!f);
        break;
      }
      case 'renameItem': {
        const f = findLessonIn(modules, o.lessonId);
        const it = f?.lesson.items.find((x) => x.id === o.itemId);
        const t = clampTitle(o.title);
        if (it && t) it.title = t;
        done(!!(it && t));
        break;
      }
      case 'removeItem': {
        const f = findLessonIn(modules, o.lessonId);
        const i = f ? f.lesson.items.findIndex((x) => x.id === o.itemId) : -1;
        if (i >= 0) f.lesson.items.splice(i, 1);
        done(i >= 0);
        break;
      }
      case 'moveItem': {
        const f = findLessonIn(modules, o.lessonId);
        const i = f ? f.lesson.items.findIndex((x) => x.id === o.itemId) : -1;
        if (i < 0 || !Number.isInteger(o.index)) { done(false); break; }
        const [it] = f.lesson.items.splice(i, 1);
        f.lesson.items.splice(Math.max(0, Math.min(o.index, f.lesson.items.length)), 0, it);
        done(true);
        break;
      }
      case 'addItems': {
        // Itens novos (arquivos adicionados, .zip/.pdf preparados) no fim da aula ou numa posição
        const f = findLessonIn(modules, o.lessonId);
        const items = (o.items || []).filter((it) => it && it.id && it.kind);
        if (!f || !items.length) { done(false); break; }
        const idx = Number.isInteger(o.index) ? Math.max(0, Math.min(o.index, f.lesson.items.length)) : f.lesson.items.length;
        f.lesson.items.splice(idx, 0, ...items);
        done(true);
        break;
      }
      case 'replaceItems': {
        // Troca vários itens por um (ex.: arquivos → um .zip; página HTML → PDF), no lugar do primeiro
        const f = findLessonIn(modules, o.lessonId);
        const ids = new Set(o.itemIds || []);
        const first = f ? f.lesson.items.findIndex((x) => ids.has(x.id)) : -1;
        if (first < 0 || !o.item?.id) { done(false); break; }
        f.lesson.items = f.lesson.items.filter((x, i) => i === first || !ids.has(x.id));
        f.lesson.items[first] = o.item;
        done(true);
        break;
      }
      case 'splitItem': {
        // Um item vira uma aula própria, logo depois da aula de origem
        const f = findLessonIn(modules, o.lessonId);
        const i = f ? f.lesson.items.findIndex((x) => x.id === o.itemId) : -1;
        if (i < 0) { done(false); break; }
        const [it] = f.lesson.items.splice(i, 1);
        f.module.lessons.splice(f.index + 1, 0, { id: o.newId || newId(), title: clampTitle(o.title) || it.title || f.lesson.title, text: '', hidden: false, rel: it.rel || '', source: it.source || '', items: [it] });
        done(true);
        break;
      }
      case 'mergeLessons': {
        // Junta as aulas na primeira: itens em ordem e descrições uma depois da outra
        const found = (o.ids || []).map((id) => findLessonIn(modules, id)).filter(Boolean);
        if (found.length < 2) { done(false); break; }
        const [first, ...rest] = found;
        for (const f of rest) {
          first.lesson.items.push(...f.lesson.items);
          if (f.lesson.text) first.lesson.text = [first.lesson.text, f.lesson.text].filter(Boolean).join('\n\n');
          const again = findLessonIn(modules, f.lesson.id);
          again.module.lessons.splice(again.index, 1);
        }
        if (o.title != null && clampTitle(o.title)) first.lesson.title = clampTitle(o.title);
        done(true);
        break;
      }
      case 'replaceTitles': {
        // Localizar e substituir nos nomes de módulos, aulas e itens (sem diferenciar maiúsculas)
        const find = String(o.find || '');
        if (!find) { done(false); break; }
        const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        const rep = String(o.replace ?? '');
        const fix = (t) => clampTitle(String(t || '').replace(re, rep).replace(/\s+([·\-–—])\s+(?=$|[·\-–—])/g, ' ').replace(/^[\s·\-–—]+|[\s·\-–—]+$/g, ''));
        let n = 0;
        for (const m of modules) {
          if (o.scope !== 'lessons') { const t = fix(m.title); if (t !== m.title) { m.title = t; n++; } }
          for (const l of m.lessons) {
            const t = fix(l.title);
            if (t && t !== l.title) { l.title = t; n++; }
            if (o.scope === 'all') for (const it of l.items) { const x = fix(it.title); if (x && x !== it.title) { it.title = x; n++; } }
          }
        }
        o.count = n;
        done(n > 0);
        break;
      }
      default:
        skipped++;
    }
  }
  // Módulos que tinham aulas e ficaram vazios agora (aulas movidas/apagadas) somem;
  // um módulo criado vazio de propósito fica
  for (let i = modules.length - 1; i >= 0; i--) if (!modules[i].lessons.length && hadLessons.has(modules[i].id)) modules.splice(i, 1);
  return { applied, skipped };
}

/**
 * Ids curtos para mandar ao Claude (M1, L12) — gastam menos texto que os UUIDs — e a
 * tradução de volta das operações que ele devolver.
 */
function shortIds(modules) {
  const toShort = new Map();
  const toLong = new Map();
  let lc = 0;
  modules.forEach((m, i) => {
    toShort.set(m.id, `M${i + 1}`); toLong.set(`M${i + 1}`, m.id);
    for (const l of m.lessons) { lc++; toShort.set(l.id, `L${lc}`); toLong.set(`L${lc}`, l.id); }
  });
  const long = (v) => toLong.get(String(v || '').trim().toUpperCase()) || null;
  const translate = (ops) => (ops || []).map((o) => {
    if (!o || typeof o !== 'object') return null;
    const out = { ...o };
    if ('id' in out) out.id = long(out.id);
    if ('to' in out) out.to = long(out.to);
    if (Array.isArray(out.ids)) out.ids = out.ids.map(long).filter(Boolean);
    return out;
  }).filter(Boolean);
  return { short: (id) => toShort.get(id), translate };
}

module.exports = { applyOps, shortIds, findLessonIn, clampTitle };
