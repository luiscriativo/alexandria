// Trava de ações — a ligação com a página (o núcleo e as regras estão em gate-core.js).
//
// installActionGate() liga, uma vez, os ouvintes de clique e tecla (na fase de captura, no
// window, para chegar antes de qualquer botão do app) e a espera na tela ("Apagando as obras…
// Aguarde terminar."). actionGate() devolve a trava para quem precisa acompanhar uma ação.
import { createGate } from './gate-core.js';

const ACTIONABLE = 'button, a[href], [role="button"], [role="menuitem"], [role="option"], [role="switch"], [role="tab"], [role="checkbox"], input, select, textarea, label, summary';
// O painel em volta: tudo nele espera junto (o Enter num campo não pode repetir o que o botão está fazendo)
const BOX = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="toolbar"], form, dialog';
const ALLOW = '[data-gate-allow]';

/** Atributo contador: o mesmo elemento pode estar ocupado por duas ações ao mesmo tempo. */
function counter(el, attr, on) {
  const n = Number(el.getAttribute(attr) ?? '0') + (on ? 1 : -1);
  if (n > 0) el.setAttribute(attr, String(n)); else el.removeAttribute(attr);
  if (attr === 'data-gate-busy') { if (n > 0) el.setAttribute('aria-busy', 'true'); else el.removeAttribute('aria-busy'); }
}

let installed = null;

/**
 * Liga a trava na página (uma só para o app inteiro). o: { box (seletores a mais de painéis do
 * app), confirmUnload (perguntar antes de fechar/recarregar com ação pendente; no Electron fica
 * desligado e quem pergunta é o processo principal), onBusy(ocupado) }.
 */
export function installActionGate(o = {}) {
  if (installed) return installed;
  const box = o.box ? `${BOX}, ${o.box}` : BOX;
  const gate = createGate({
    now: () => performance.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    online: () => navigator.onLine,
    mark: (el, kind, on) => counter(el, kind === 'el' ? 'data-gate-busy' : 'data-gate-wait', on),
  }, o);
  installed = gate;

  const asEl = (t) => (t instanceof Element ? t : null);
  // Enquanto uma ação sua acontece, nenhum outro clique vale (nem trocar de tela), desde o
  // primeiro instante. Depois de "está demorando", só o que está ocupado segue travado.
  const blocked = (target) => {
    const el = asEl(target);
    if (el?.closest(ALLOW)) return false;
    const s = gate.snapshot();
    if (s.covering || (s.busy && !s.stuck)) return true;
    return Boolean(el?.closest('[data-gate-busy], [data-gate-wait]'));
  };
  // Enter e Espaço não repetem a ação no que está ocupado; digitar continua valendo até a tela cobrir
  const blockedKey = (target) => {
    const el = asEl(target);
    if (el?.closest(ALLOW)) return false;
    return Boolean(el?.closest('[data-gate-busy], [data-gate-wait]'));
  };
  const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  const remember = (target) => {
    const el = asEl(target);
    const hit = el?.closest(ACTIONABLE) ?? null;
    gate.gesture(hit, hit?.closest(box) ?? null);
  };

  for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'auxclick', 'contextmenu', 'submit', 'drop']) {
    window.addEventListener(type, (e) => {
      if (blocked(e.target)) { stop(e); return; }
      if (type === 'click' || type === 'submit' || type === 'drop' || type === 'dblclick') remember(e.target);
    }, true);
  }
  window.addEventListener('change', (e) => remember(e.target), true);
  window.addEventListener('keydown', (e) => {
    if (gate.snapshot().covering) { if (!asEl(e.target)?.closest(ALLOW)) stop(e); return; }
    if (e.key === 'Enter' || e.key === ' ') { if (blockedKey(e.target)) { stop(e); return; } remember(e.target); } else if ((e.ctrlKey || e.metaKey) && e.key.length === 1) remember(e.target);
  }, true);
  window.addEventListener('mouseup', (e) => { if ((e.button === 3 || e.button === 4) && gate.snapshot().busy) stop(e); }, true);
  if (o.confirmUnload !== false) {
    window.addEventListener('beforeunload', (e) => { if (!gate.snapshot().busy) return; e.preventDefault(); e.returnValue = ''; });
  }
  if (o.onBusy) { let was = false; gate.subscribe(() => { const now = gate.snapshot().busy; if (now !== was) { was = now; o.onBusy(now); } }); }
  mountWait(gate);
  return gate;
}

/** A trava da página (liga com o padrão se ninguém ligou antes). */
export function actionGate() { return installed ?? installActionGate(); }

/** A espera na tela: cobre depois de 400 ms; depois de 15 s vira a barra "Continuar usando". */
function mountWait(gate) {
  const root = document.createElement('div');
  root.className = 'gate-root';
  const attach = () => { if (!root.isConnected && document.body) document.body.append(root); };
  const el = (tag, cls, attrs = {}) => { const n = document.createElement(tag); if (cls) n.className = cls; for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
  function render() {
    attach();
    const s = gate.snapshot();
    const label = (s.label || 'Salvando').replace(/…$/, '');
    root.replaceChildren();
    if (s.stuck) {
      const bar = el('div', 'gate-stuck', { role: 'status', 'aria-live': 'polite', 'data-gate-allow': '' });
      const text = el('span', 'gate-stuck-text');
      const b = document.createElement('b'); b.textContent = 'Está demorando: ';
      text.append(b, `${label}. Continua sozinho, em segundo plano.`);
      const btn = el('button', '', { type: 'button' }); btn.textContent = 'Continuar usando'; btn.onclick = () => gate.release();
      bar.append(el('span', 'gate-spinner sm', { 'aria-hidden': 'true' }), text, btn);
      root.append(bar);
    } else if (s.covering) {
      const cover = el('div', 'gate-cover', { role: 'alertdialog', 'aria-modal': 'true', 'aria-busy': 'true', 'aria-label': `Aguarde: ${label}` });
      const card = el('div', 'gate-card', { role: 'status', 'aria-live': 'polite' });
      const text = el('span', 'gate-text');
      const b = document.createElement('b'); b.textContent = `${label}…`;
      const small = document.createElement('small'); small.textContent = 'Aguarde terminar. Não feche o programa.';
      text.append(b, small);
      card.append(el('span', 'gate-spinner', { 'aria-hidden': 'true' }), text);
      cover.append(card);
      root.append(cover);
    }
  }
  gate.subscribe(render);
}
