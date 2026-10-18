// Marcas dos dois apps em SVG (as mesmas dos ícones gerados por scripts/make-icons.js).
// Alexandria: livro aberto com balão de gibi — tinta sobre papel (no tema escuro, papel sobre
// tinta). Alexandria Admin: gaveta de fichas com a seta de envio — sempre papel sobre tinta.
const NS = 'http://www.w3.org/2000/svg';

export const READER_SVG = (bg, fg, signal, line = fg) => `<rect x="1" y="1" width="62" height="62" rx="6" fill="${bg}" stroke="${line}" stroke-width="2"/>
<path d="M10 24c7-3 15-3 22 2v26c-7-5-15-5-22-2z" fill="none" stroke="${fg}" stroke-width="2.6" stroke-linejoin="round"/>
<path d="M54 24c-7-3-15-3-22 2v26c7-5 15-5 22-2z" fill="${fg}"/>
<path d="M38 8h16a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-7l-5 4v-4h-4a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3z" fill="${signal}"/>
<path d="M41 14h12M41 18h8" stroke="${bg}" stroke-width="2" stroke-linecap="round"/>`;

export const ADMIN_SVG = (bg = '#1B1A16', fg = '#E8E2D2', signal = '#D9774B', line = '#4A463C') => `<rect x="1" y="1" width="62" height="62" rx="6" fill="${bg}" stroke="${line}" stroke-width="2"/>
<rect x="10" y="14" width="44" height="36" rx="2" fill="none" stroke="${fg}" stroke-width="2.4"/>
<path d="M10 26h44M10 38h44" stroke="${fg}" stroke-width="2"/>
<rect x="26" y="18" width="12" height="4" rx="1" fill="${fg}"/><rect x="26" y="30" width="12" height="4" rx="1" fill="${fg}"/><rect x="26" y="42" width="12" height="4" rx="1" fill="${signal}"/>
<circle cx="50" cy="50" r="10" fill="${signal}" stroke="${bg}" stroke-width="2.5"/>
<path d="M50 55v-9m-3.5 3.5L50 46l3.5 3.5" stroke="${bg}" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;

function svg(inner, cls) {
  const el = document.createElementNS(NS, 'svg');
  el.setAttribute('viewBox', '0 0 64 64');
  el.setAttribute('class', `app-mark${cls ? ` ${cls}` : ''}`);
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = inner;
  return el;
}

/** Marca do leitor, nas cores do tema atual. */
export function readerMark(cls = '') {
  return svg(READER_SVG('var(--mark-bg)', 'var(--mark-fg)', 'var(--mark-signal)'), cls);
}

export function adminMark(cls = '') {
  return svg(ADMIN_SVG(), cls);
}
