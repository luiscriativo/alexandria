// Peças de interface comuns: criação de elementos, toasts, modais, banners.
import { icon } from './icons.js';

/**
 * h('div.card.pad', { onclick, style: {...}, dataset: {...} }, ...filhos)
 * Filhos: string, número, Node, arrays, null/false (ignorados).
 */
export function h(sel, props, ...children) {
  // Só um objeto simples é lista de propriedades; números (ano, páginas) também são conteúdo
  if (props == null || typeof props !== 'object' || props instanceof Node || Array.isArray(props)) {
    if (props != null) children.unshift(props);
    props = {};
  }
  const [tag, ...classes] = sel.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false || c === true) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el, ...children) { el.replaceChildren(); append(el, children); return el; }

export { icon };

// Listas com observador ligado. Quem redesenha a tela costuma criar um `container` novo, e o
// observador da lista antiga seguraria na memória todos os elementos dela: por isso cada
// lista nova desliga as que já saíram da página.
const liveLists = new Set();
const dropDetachedLists = () => { for (const l of liveLists) if (!l.sentinel.isConnected) l.stop(); };

/**
 * Preenche `container` com uma lista longa aos poucos: desenha `initial` itens e acrescenta
 * mais `batch` sempre que o fim da lista chega perto da tela. Com milhares de obras, só o
 * que está perto de aparecer vira elemento na página. `scrollRoot` é o seletor do elemento
 * que rola; `onGrow(n)` avisa quantos itens já estão desenhados (para voltar à mesma posição).
 */
export function lazyFill(container, list, render, { batch = 60, initial = batch, scrollRoot, onGrow } = {}) {
  container._lazy?.disconnect();
  container._lazy = null;
  dropDetachedLists();
  let shown = 0;
  let io = null;
  const token = {};
  const stop = () => { token.dead = true; io?.disconnect(); liveLists.delete(entry); };
  const sentinel = h('div.lazy-sentinel', { 'aria-hidden': 'true' });
  const entry = { sentinel, stop };
  const grow = (n) => {
    const next = list.slice(shown, shown + n);
    shown += next.length;
    sentinel.before(...next.map(render));
    onGrow?.(shown);
    if (shown >= list.length) { sentinel.remove(); stop(); return; }
    // Observa de novo: se o fim da lista continua visível, o observador avisa outra vez
    if (io) { io.unobserve(sentinel); io.observe(sentinel); }
  };
  container.replaceChildren(sentinel);
  grow(Math.max(initial, batch));
  if (shown >= list.length) return container;
  // O elemento que rola só é conhecido depois que a lista entra na página
  container._lazy = { disconnect: stop };
  requestAnimationFrame(() => {
    if (token.dead || !sentinel.isConnected) return;
    io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) grow(batch); },
      { root: scrollRoot ? container.closest(scrollRoot) : null, rootMargin: '1200px 0px' });
    io.observe(sentinel);
    dropDetachedLists();
    liveLists.add(entry);
  });
  return container;
}

export function button(label, { kind = '', iconName, onClick, title, disabled, size, type = 'button' } = {}) {
  const b = h(`button.btn${kind ? `.${kind.split(' ').join('.')}` : ''}${size ? `.${size}` : ''}${!label && iconName ? '.icon-only' : ''}`, { type, title: title || (typeof label === 'string' ? undefined : undefined), onclick: onClick, disabled });
  if (iconName) b.append(icon(iconName));
  if (label) b.append(h('span', label));
  if (title) b.title = title;
  return b;
}

/** Botão que mostra um spinner enquanto a ação roda (evita clique duplo). */
export function busyButton(label, opts, action) {
  const b = button(label, opts);
  b.addEventListener('click', async () => {
    if (b.disabled) return;
    const old = [...b.childNodes];
    b.disabled = true;
    b.replaceChildren(icon('loader', 'spin'), h('span', opts?.busyLabel || label));
    try { await action(b); } finally {
      if (b.isConnected) { b.disabled = false; b.replaceChildren(...old); }
    }
  });
  return b;
}

// ── Toasts ───────────────────────────────────────────────────────────────

const TOAST_ICON = { success: 'check-circle', info: 'info', warn: 'alert', error: 'x-circle' };
const TOAST_TIME = { success: 4000, info: 5000, warn: 7000, error: 10000 };

export function toast(kind, message, { action, timeout } = {}) {
  let host = document.getElementById('toasts');
  if (!host) { host = h('div', { id: 'toasts' }); document.body.append(host); }
  // Não repete a mesma mensagem empilhada
  for (const t of host.children) if (t.dataset.msg === message && !t.classList.contains('out')) t.remove();
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 200); };
  const el = h(`div.toast.${kind}`, { dataset: { msg: message }, role: kind === 'error' ? 'alert' : 'status' },
    icon(TOAST_ICON[kind] || 'info'),
    h('div.msg', linkify(message), action ? h('div', { style: { marginTop: '8px' } }, button(action.label, { size: 'small', onClick: () => { close(); action.run(); } })) : null),
    h('button.close', { onclick: close, title: 'Fechar' }, icon('x')));
  host.append(el);
  let remaining = timeout || TOAST_TIME[kind] || 5000;
  let started = Date.now();
  let timer = setTimeout(close, remaining);
  el.addEventListener('mouseenter', () => { clearTimeout(timer); remaining -= Date.now() - started; });
  el.addEventListener('mouseleave', () => { started = Date.now(); timer = setTimeout(close, Math.max(1500, remaining)); });
  return close;
}

// ── Modais ───────────────────────────────────────────────────────────────

/**
 * Abre um modal. actions: [{ label, kind, value, iconName }]. Esc, clique fora e o X
 * resolvem com `dismissValue` (nunca deixa a promessa pendurada).
 * body pode ser Node ou função (close) => Node.
 */
export function modal({ title, iconName, body, actions = [], dismissValue = null, wide = false, onOpen }) {
  return new Promise((resolve) => {
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      resolve(value);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(dismissValue); } };
    const content = typeof body === 'function' ? body(close) : body;
    const box = h(`div.modal${wide ? '.wide' : ''}`, { role: 'dialog', 'aria-modal': 'true' },
      h('header', iconName ? icon(iconName) : null, h('h2.grow', title), button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Fechar', onClick: () => close(dismissValue) })),
      h('div.body', content),
      actions.length ? h('footer', actions.map((a) => {
        const b = button(a.label, { kind: a.kind, iconName: a.iconName, onClick: () => close(a.value) });
        if (a.autofocus) setTimeout(() => b.focus(), 30);
        return b;
      })) : null);
    const backdrop = h('div.modal-backdrop', { onmousedown: (e) => { if (e.target === backdrop) close(dismissValue); } }, box);
    document.addEventListener('keydown', onKey, true);
    document.body.append(backdrop);
    onOpen?.(box, close);
  });
}

export function confirmDialog({ title, message, confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', danger = false, iconName }) {
  return modal({
    title,
    iconName: iconName || (danger ? 'alert' : undefined),
    body: typeof message === 'string' ? h('p.muted', message) : message,
    actions: [
      { label: cancelLabel, value: false },
      { label: confirmLabel, kind: danger ? 'danger solid' : 'primary', value: true, autofocus: true },
    ],
    dismissValue: false,
  });
}

/** Pede um texto (ex.: senha da verificação em duas etapas). Devolve null se cancelar. */
export function promptDialog({ title, message, label, type = 'text', placeholder = '', confirmLabel = 'Continuar', errorText = '' }) {
  return new Promise((resolve) => {
    const input = h('input.input', { type, placeholder, autocomplete: 'off' });
    const err = h('div.error-text', errorText);
    modal({
      title,
      body: (close) => {
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value) close(input.value); });
        return h('div.col', message ? h('p.muted', message) : null, h('div.field', label ? h('label', label) : null, input, errorText ? err : null));
      },
      actions: [{ label: 'Cancelar', value: null }, { label: confirmLabel, kind: 'primary', value: '__submit__' }],
      dismissValue: null,
      onOpen: () => setTimeout(() => input.focus(), 40),
    }).then((v) => resolve(v === '__submit__' ? (input.value || null) : v));
  });
}

// ── Banners e estados vazios ─────────────────────────────────────────────

const BANNER_ICON = { info: 'info', ok: 'check-circle', warn: 'alert', error: 'x-circle' };

/** "12 min 05 s", "45 s", ou "instantes" quando o tempo já passou. */
export function remaining(until) {
  const s = Math.ceil((until - Date.now()) / 1000);
  if (!(s > 0)) return 'instantes';
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

/**
 * Contagem regressiva até `until` (data em ms): um texto que se atualiza sozinho a cada segundo,
 * para uma espera longa (a pausa pedida pelo Telegram) mostrar quanto falta em vez de parecer travada.
 */
export function countdown(until) {
  if (!ticking) {
    ticking = true;
    setInterval(() => document.querySelectorAll('[data-until]').forEach((el) => { el.textContent = remaining(Number(el.dataset.until)); }), 1000);
  }
  return h('b.mono', { dataset: { until: String(until) } }, remaining(until));
}
let ticking = false;

export function banner(kind, title, text, ...actions) {
  // O mesmo aviso refeito com ele ainda na tela (a tela foi redesenhada, ou o estado chegou de
  // novo) não repete a animação de entrada: sem isso ele piscava a cada redesenho
  const key = `${kind}|${typeof title === 'string' ? title : ''}`;
  const again = [...document.querySelectorAll('.banner')].some((b) => b.dataset.key === key);
  return h(`div.banner.${kind}${again ? '.still' : ''}`, { dataset: { key } }, icon(BANNER_ICON[kind] || 'info'), h('div.grow', title ? h('div.title', title) : null, text ? h('div.text', typeof text === 'string' ? linkify(text) : text) : null), ...actions);
}

export function emptyState(iconName, title, text, ...actions) {
  return h('div.empty', h('div.empty-icon', icon(iconName)), h('h2', title), text ? h('p', typeof text === 'string' ? linkify(text) : text) : null, actions.length ? h('div.row', ...actions) : null);
}

/** Cor estável a partir de um texto (avatares de canais, capas sem imagem). */
export function colorFor(text) {
  let n = 0;
  for (const ch of String(text)) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  const hues = [12, 28, 200, 262, 330, 160, 45, 222, 290, 140];
  return `hsl(${hues[n % hues.length]} 26% 36%)`;
}

export function initials(text) {
  const words = String(text || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] || '?') + (words[1]?.[0] || '')).toUpperCase();
}

/** Liga um atalho de teclado, ignorando quando o foco está num campo de texto. */
export function isTyping(e) {
  const t = e.target;
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

/** Tema claro/escuro vindo do processo principal (segue Configurações → Tema). */
export function watchTheme(initial) {
  document.documentElement.dataset.theme = initial;
  window.api.on('theme', (t) => { document.documentElement.dataset.theme = t; });
}

// ── Links ────────────────────────────────────────────────────────────────

const LINK_RE = /\b((?:https?:\/\/|tg:\/\/)[^\s<>"')]+|(?:my\.telegram\.org|(?:www\.)?themoviedb\.org|t\.me|github\.com)(?:\/[^\s<>"')]*)?)/gi;

/** Transforma endereços dentro de um texto em links clicáveis (abrem no navegador). */
export function linkify(text) {
  const out = [];
  let last = 0;
  const str = String(text ?? '');
  for (const m of str.matchAll(LINK_RE)) {
    let url = m[0].replace(/[.,;:!?]+$/, '');
    if (m.index > last) out.push(str.slice(last, m.index));
    const href = /^(https?|tg):/i.test(url) ? url : `https://${url}`;
    out.push(h('a', { href, title: href }, url));
    last = m.index + url.length;
  }
  if (last < str.length) out.push(str.slice(last));
  return out;
}

/** Link externo (abre no navegador / no Telegram). */
export function extLink(label, href, iconName = 'external') {
  return h('a.ext-link', { href, title: href }, label, iconName ? icon(iconName) : null);
}

/** Endereço de uma mensagem do canal privado (abre no Telegram de quem participa do canal). */
export const telegramMessageUrl = (channelId, messageId) => `https://t.me/c/${String(channelId).replace(/^-100/, '')}/${messageId}`;

// Qualquer link http(s)/tg abre fora do app (nunca navega a janela)
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]');
  if (!a) return;
  const href = a.getAttribute('href');
  if (/^(https?|tg):/i.test(href)) { e.preventDefault(); window.api.openExternal(href); }
});

/**
 * Sem pisca-pisca nas atualizações de andamento. As telas trocam pedaços inteiros por outros
 * recém-desenhados (uma faixa de leitura, uma linha de download, a lista); cada pedaço novo
 * recomeçava as animações: o aviso "entrava" de novo (some e aparece) e o ícone girando voltava ao
 * início. Aqui, uma vez só para o app todo:
 *  - o que gira ou pulsa sem parar acompanha um relógio único, então continua de onde estava;
 *  - a animação de entrada só toca no que é novo de verdade, não no que só foi redesenhado no lugar
 *    de outro igual (mesma etiqueta e mesmas classes, no mesmo lugar).
 */
export function steadyAnimations(rootEl = document.body) {
  if (!rootEl || typeof MutationObserver !== 'function' || typeof rootEl.getAnimations !== 'function') return () => {};
  const sig = (n) => `${n.tagName}.${typeof n.className === 'string' ? n.className : ''}`;
  const obs = new MutationObserver((records) => {
    const removed = new Map(); // onde → assinaturas do que saiu neste lote
    for (const r of records) for (const n of r.removedNodes) if (n.nodeType === 1) { let s = removed.get(r.target); if (!s) removed.set(r.target, s = new Set()); s.add(sig(n)); }
    for (const r of records) for (const n of r.addedNodes) {
      if (n.nodeType !== 1 || !n.isConnected) continue;
      const redrawn = removed.get(r.target)?.has(sig(n));
      let list;
      try { list = n.getAnimations({ subtree: true }); } catch { continue; }
      for (const a of list) {
        try {
          const endless = a.effect?.getComputedTiming?.().iterations === Infinity;
          if (endless) a.startTime = 0; // todos na mesma fase do relógio da página
          else if (redrawn && a.animationName) a.finish(); // só animação de CSS (entrada), não transições
        } catch { /* animação já encerrada */ }
      }
    }
  });
  obs.observe(rootEl, { childList: true, subtree: true });
  return () => obs.disconnect();
}
