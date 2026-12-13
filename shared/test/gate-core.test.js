// Trava de ações: o núcleo, com relógio de mentira (não espera 15 s de verdade).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGate, gateApi } = require('../main/gate-core');

/** Relógio, internet e marcações de mentira. */
function world({ online = true } = {}) {
  let now = 0; let seq = 0;
  const timers = new Map();
  const marks = new Map(); // elemento → { el: n, box: n }
  const env = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    online: () => online,
    mark: (el, kind, on) => { const m = marks.get(el) || { el: 0, box: 0 }; m[kind] += on ? 1 : -1; marks.set(el, m); },
  };
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at; timers.delete(next[0]); next[1].fn();
    }
    now = end;
  };
  return { env, advance, marks, timers, setOnline: (v) => { online = v; } };
}
/** Uma promessa que o teste termina quando quiser. */
function pending() { let ok; let fail; const p = new Promise((a, b) => { ok = a; fail = b; }); return { p, ok, fail }; }
const tick = () => new Promise((r) => { setImmediate(r); });

test('sem gesto, a ação segue sem travar nada', () => {
  const w = world(); const gate = createGate(w.env);
  gate.track('Publicando o catálogo', pending().p);
  assert.equal(gate.snapshot().busy, false);
  assert.equal(gate.pending(), 0);
});

test('gesto velho (mais de 150 ms) não conta', () => {
  const w = world(); const gate = createGate(w.env);
  gate.gesture('botão', 'janela'); w.advance(151);
  gate.track('Apagando', pending().p);
  assert.equal(gate.snapshot().busy, false);
});

test('com gesto: ocupa na hora, cobre aos 400 ms e libera ao terminar', async () => {
  const w = world(); const gate = createGate(w.env);
  const job = pending();
  gate.gesture('botão', 'janela');
  const out = gate.track('Apagando 12 obras', job.p);
  assert.deepEqual(w.marks.get('botão'), { el: 1, box: 0 });
  assert.deepEqual(w.marks.get('janela'), { el: 0, box: 1 });
  assert.equal(gate.snapshot().busy, true);
  assert.equal(gate.snapshot().covering, false);
  w.advance(399); assert.equal(gate.snapshot().covering, false);
  w.advance(1); assert.equal(gate.snapshot().covering, true);
  assert.equal(gate.snapshot().label, 'Apagando 12 obras');
  job.ok('pronto');
  assert.equal(await out, 'pronto');
  assert.equal(gate.snapshot().busy, false);
  assert.deepEqual(w.marks.get('botão'), { el: 0, box: 0 });
  assert.deepEqual(w.marks.get('janela'), { el: 0, box: 0 });
  assert.equal(w.timers.size, 0);
});

test('ação rápida (menos de 400 ms) não chega a cobrir a tela', async () => {
  const w = world(); const gate = createGate(w.env);
  const seen = []; gate.subscribe(() => seen.push(gate.snapshot().covering));
  const job = pending();
  gate.gesture('botão', null); const out = gate.track('Salvando', job.p);
  w.advance(200); job.ok(); await out;
  w.advance(1000);
  assert.equal(seen.includes(true), false);
});

test('aos 15 s deixa de cobrir e oferece continuar; liberar não desconta duas vezes', async () => {
  const w = world(); const gate = createGate(w.env);
  const job = pending();
  gate.gesture('botão', 'janela'); const out = gate.track('Apagando', job.p);
  w.advance(15000);
  assert.equal(gate.snapshot().covering, false);
  assert.equal(gate.snapshot().stuck, true);
  gate.release();
  assert.equal(gate.snapshot().busy, false);
  assert.deepEqual(w.marks.get('botão'), { el: 0, box: 0 });
  job.ok(); await out;
  assert.deepEqual(w.marks.get('botão'), { el: 0, box: 0 }); // não ficou negativo
  assert.deepEqual(w.marks.get('janela'), { el: 0, box: 0 });
});

test('erro libera a trava e chega a quem chamou', async () => {
  const w = world(); const gate = createGate(w.env);
  const job = pending();
  gate.gesture('botão', null); const out = gate.track('Apagando', job.p);
  w.advance(500); job.fail(new Error('sem conexão'));
  await assert.rejects(out, /sem conexão/);
  assert.equal(gate.snapshot().busy, false);
});

test('sem internet não cobre a tela, mas o botão fica ocupado', () => {
  const w = world({ online: false }); const gate = createGate(w.env);
  gate.gesture('botão', null); gate.track('Salvando', pending().p);
  w.advance(1000);
  assert.equal(gate.snapshot().busy, true);
  assert.equal(gate.snapshot().covering, false);
});

test('duas ações no mesmo painel: a primeira que termina não destrava a outra', async () => {
  const w = world(); const gate = createGate(w.env);
  const a = pending(); const b = pending();
  gate.gesture('botão', 'janela'); const outA = gate.track('A', a.p);
  gate.gesture('botão', 'janela'); const outB = gate.track('B', b.p);
  assert.deepEqual(w.marks.get('janela'), { el: 0, box: 2 });
  a.ok(); await outA;
  assert.deepEqual(w.marks.get('janela'), { el: 0, box: 1 });
  assert.equal(gate.snapshot().busy, true);
  b.ok(); await outB;
  assert.equal(gate.snapshot().busy, false);
});

test('gravação sem gesto durante uma ação sua vira a etapa mostrada; a de segundo plano não', async () => {
  const w = world(); const gate = createGate(w.env);
  const whole = pending();
  gate.gesture('botão', null); const out = gate.track('', whole.p);
  w.advance(1000);
  gate.track('Apagando as mensagens do canal', pending().p);
  assert.equal(gate.snapshot().label, 'Apagando as mensagens do canal');
  gate.track('Publicando o catálogo', pending().p, { background: true });
  assert.equal(gate.snapshot().label, 'Apagando as mensagens do canal');
  whole.ok(); await out;
  assert.equal(gate.snapshot().label, '');
});

test('ação leve (uma linha de lista): só o botão fica ocupado; a tela não trava nem cobre', async () => {
  const w = world(); const gate = createGate(w.env);
  const a = pending(); const b = pending();
  gate.gesture('aceitar-1', 'lista'); const outA = gate.track('Aplicando a escolha', a.p, { light: true });
  assert.deepEqual(w.marks.get('aceitar-1'), { el: 1, box: 0 });
  assert.equal(w.marks.get('lista'), undefined); // o painel em volta não espera
  assert.equal(gate.snapshot().busy, false); // o clique na linha seguinte vale
  w.advance(100);
  gate.gesture('aceitar-2', 'lista'); const outB = gate.track('Aplicando a escolha', b.p, { light: true });
  assert.deepEqual(w.marks.get('aceitar-2'), { el: 1, box: 0 });
  w.advance(20000);
  assert.equal(gate.snapshot().covering, false);
  assert.equal(gate.snapshot().stuck, false);
  a.ok(); await outA;
  assert.deepEqual(w.marks.get('aceitar-1'), { el: 0, box: 0 });
  assert.deepEqual(w.marks.get('aceitar-2'), { el: 1, box: 0 });
  b.ok(); await outB;
  assert.equal(gate.pending(), 0);
});

test('gateApi: { label, light } passa a ação como leve', async () => {
  const w = world(); const gate = createGate(w.env);
  const job = pending();
  const api = gateApi(gate, { importer: { resolve: () => job.p } }, { 'importer.resolve': { label: 'Aplicando a escolha', light: true } });
  gate.gesture('aceitar', null);
  const out = api.importer.resolve('x', 'keep');
  assert.equal(gate.snapshot().busy, false);
  assert.deepEqual(w.marks.get('aceitar'), { el: 1, box: 0 });
  job.ok({ ok: true }); assert.deepEqual(await out, { ok: true });
  assert.deepEqual(w.marks.get('aceitar'), { el: 0, box: 0 });
});

test('o retrato só muda de objeto quando algo muda', () => {
  const w = world(); const gate = createGate(w.env);
  const a = gate.snapshot();
  gate.track('sem gesto', pending().p);
  assert.equal(gate.snapshot(), a);
  gate.gesture('botão', null); gate.track('Apagando', pending().p);
  assert.notEqual(gate.snapshot(), a);
});

test('gateApi: trava só as gravações listadas; leituras e o resto ficam iguais', async () => {
  const w = world(); const gate = createGate(w.env);
  const calls = [];
  const raw = {
    on: () => 'ouvinte',
    work: {
      list: async () => { calls.push('list'); return [1, 2]; },
      remove: async (ids) => { calls.push(['remove', ids]); return { ok: true, removed: ids.length }; },
      setCover: async (id, source) => { calls.push(['cover', source.kind]); return { ok: true }; },
    },
  };
  const api = gateApi(gate, raw, {
    'work.remove': 'Apagando as obras',
    'work.setCover': (id, source) => (source.kind === 'file' ? null : 'Trocando a capa'),
    'work.naoExiste': 'Nada',
  });
  assert.equal(api.on, raw.on);
  assert.equal(api.work.list, raw.work.list);
  assert.equal(raw.work.remove.name, 'remove'); // o original não foi tocado
  assert.notEqual(api.work.remove, raw.work.remove);

  gate.gesture('botão', null);
  const p = api.work.remove(['a', 'b']);
  assert.equal(gate.snapshot().busy, true);
  assert.equal(gate.snapshot().label, 'Apagando as obras');
  assert.deepEqual(await p, { ok: true, removed: 2 });
  assert.equal(gate.snapshot().busy, false);

  gate.gesture('botão', null);
  const q = api.work.setCover('a', { kind: 'file' }); // abre a janela do sistema: não trava
  assert.equal(gate.snapshot().busy, false);
  await q;
  gate.gesture('botão', null);
  const r = api.work.setCover('a', { kind: 'remove' });
  assert.equal(gate.snapshot().label, 'Trocando a capa');
  await r; await tick();
  assert.deepEqual(calls, [['remove', ['a', 'b']], ['cover', 'file'], ['cover', 'remove']]);
});
