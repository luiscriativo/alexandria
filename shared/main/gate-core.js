// Trava de ações — o núcleo (sem tela, testável com relógio de mentira).
//
// Enquanto algo que você mandou fazer ainda está acontecendo (apagar obras, mover para a
// lixeira, aplicar escolhas), a tela não deixa repetir nem sair no meio.
//
// Como decide o que trava: só o que começa logo depois de um clique ou tecla seu (um "gesto",
// até 150 ms antes). O que o app faz sozinho (fila de envio, publicação do catálogo, gravação
// de um campo ao sair dele) segue sem travar nada.
//
// O que acontece com uma ação sua:
//  1. Na hora: o botão usado e o painel em volta (a janela, o formulário) ficam ocupados.
//     Enter/Espaço não repetem e nenhum clique vale até terminar. Digitar continua livre.
//  2. Passou de 400 ms: a tela inteira espera, com o nome da ação.
//  3. Passou de 15 s: deixa de cobrir e oferece "Continuar usando" (a ação segue sozinha).
//  Sem internet a tela não cobre; erro libera a trava e chega a quem chamou.
//
// A ligação com a página (ouvintes de clique e tecla, a espera na tela) fica em
// shared/renderer/action-gate.js. Este arquivo vira módulo da interface pelo sync-shared.
'use strict';

/**
 * env: { now(), setTimeout(fn, ms), clearTimeout(id), online(), mark(el, 'el' | 'box', on) }
 * opts: { gestureWindow, overlayAfter, stuckAfter } em ms.
 */
function createGate(env, opts = {}) {
  const gestureWindow = opts.gestureWindow ?? 150;
  const overlayAfter = opts.overlayAfter ?? 400;
  const stuckAfter = opts.stuckAfter ?? 15000;
  let gesture = null; // { el, box, at }
  let nextId = 1;
  const tasks = new Map();
  // Texto de uma ação sem gesto que começou DURANTE uma ação sua: é uma etapa dela
  let detail = null;
  const subs = new Set();
  // O retrato só muda de objeto quando algo muda
  let snap = { busy: false, covering: false, stuck: false, label: '', since: 0 };

  const emit = () => {
    // As ações leves (uma linha de uma lista) só ocupam o próprio botão: não entram na conta da tela
    const list = [...tasks.values()].filter((t) => !t.light);
    const covering = list.filter((t) => t.covering && !t.stuck);
    const named = [...list].reverse().find((t) => t.label);
    const next = {
      busy: list.length > 0,
      covering: covering.length > 0,
      stuck: list.some((t) => t.stuck) && !covering.length,
      label: detail ?? named?.label ?? '',
      since: list[0]?.started ?? 0,
    };
    if (next.busy !== snap.busy || next.covering !== snap.covering || next.stuck !== snap.stuck || next.label !== snap.label || next.since !== snap.since) {
      snap = next;
      subs.forEach((s) => s());
    }
  };

  const finish = (id) => {
    const t = tasks.get(id);
    if (!t) return; // já liberada por "Continuar usando": não desconta duas vezes
    tasks.delete(id);
    t.timers.forEach((x) => env.clearTimeout(x));
    if (t.el) env.mark(t.el, 'el', false);
    if (t.box) env.mark(t.box, 'box', false);
    if (![...tasks.values()].some((x) => !x.light)) detail = null;
    emit();
  };

  /** A ação começou logo depois de um gesto seu? */
  const fromGesture = () => Boolean(gesture && env.now() - gesture.at <= gestureWindow);

  return {
    /** Um clique ou tecla acabou de acontecer em `el` (dentro do painel `box`). */
    gesture(el, box) { gesture = { el, box, at: env.now() }; },
    fromGesture,
    /**
     * Acompanha uma ação. Se veio de um gesto, trava; senão, só segue (e, se você está esperando
     * outra ação, o texto desta aparece na espera como etapa). Devolve o mesmo resultado e o
     * mesmo erro a quem chamou.
     */
    track(label, task, o = {}) {
      if (o.background || !fromGesture()) {
        if (!o.background && label && [...tasks.values()].some((t) => !t.light)) { detail = label; emit(); }
        return task;
      }
      // Ação leve — o "Aceitar" de uma linha, numa lista em que você vai clicando uma depois da
      // outra: só o botão usado fica ocupado (não repete); as outras linhas e o resto da tela
      // continuam valendo, e a tela não é coberta.
      if (o.light) {
        const lid = nextId++;
        const lt = { id: lid, label, el: gesture.el, box: null, started: env.now(), covering: false, stuck: false, timers: [], light: true };
        tasks.set(lid, lt);
        if (lt.el) env.mark(lt.el, 'el', true);
        return task.finally(() => finish(lid));
      }
      const g = gesture;
      const id = nextId++;
      const offline = !env.online();
      const t = { id, label, el: g.el, box: g.box, started: env.now(), covering: false, stuck: false, timers: [] };
      tasks.set(id, t);
      if (t.el) env.mark(t.el, 'el', true);
      if (t.box) env.mark(t.box, 'box', true);
      if (!offline) t.timers.push(env.setTimeout(() => { t.covering = true; emit(); }, overlayAfter));
      t.timers.push(env.setTimeout(() => { t.stuck = true; t.covering = false; emit(); }, stuckAfter));
      emit();
      return task.finally(() => finish(id));
    },
    /** "Continuar usando": as ações que estão demorando seguem sozinhas, sem travar. */
    release() { for (const t of [...tasks.values()]) if (t.stuck || t.covering) finish(t.id); },
    snapshot: () => snap,
    subscribe(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    pending: () => tasks.size,
  };
}

/**
 * Passa pela trava só as gravações de uma camada de API em grupos (api.work.remove,
 * api.importer.resolve…) — o ponto único por onde elas saem da tela. O que não está em
 * `labels` segue igual (leituras, gravação de campo ao sair dele, o que tem espera própria).
 *
 * labels: { 'work.remove': 'Apagando as obras', 'work.setCover': (id, source) => texto | null,
 * 'importer.resolve': { label: 'Aplicando a escolha', light: true } }
 * (função: o nome depende do pedido; null = este pedido não trava; light: só o botão usado fica
 * ocupado — para ações de uma linha de lista, clicadas em sequência).
 * slowMs: atrasa as gravações travadas (só para testar a trava).
 */
function gateApi(gate, api, labels, { slowMs = 0 } = {}) {
  const out = {};
  for (const key of Object.keys(api)) out[key] = api[key];
  for (const full of Object.keys(labels)) {
    const [group, method] = full.split('.');
    const fn = api[group]?.[method];
    if (typeof fn !== 'function') continue;
    if (out[group] === api[group]) out[group] = { ...api[group] };
    const spec = labels[full];
    const light = !!(spec && typeof spec === 'object' && spec.light);
    const label = spec && typeof spec === 'object' ? spec.label : spec;
    out[group][method] = (...args) => {
      const text = typeof label === 'function' ? label(...args) : label;
      if (text == null) return fn(...args);
      const call = () => fn(...args);
      const r = slowMs ? new Promise((resolve) => { setTimeout(resolve, slowMs); }).then(call) : call();
      return r && typeof r.then === 'function' ? gate.track(text, r, light ? { light: true } : undefined) : r;
    };
  }
  return out;
}

module.exports = { createGate, gateApi };
