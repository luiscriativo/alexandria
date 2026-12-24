// Peças visuais do "arquivo": capa, anel de progresso, código de barras, medidor, ficha de
// metadados, datas no formato de registro. Comuns ao leitor e ao Admin.
import { h, icon } from './ui.js';
import { KIND_ICON } from './icons.js';
import { KIND_LABEL, displayTitle, numberLabel } from './catalog-view.js';

const SVGNS = 'http://www.w3.org/2000/svg';
// Endereços de capas que já carregaram nesta sessão (vêm do cache ao redesenhar)
const loadedCovers = new Set();

/**
 * Capa da obra. src: endereço da imagem (ou null). Sem imagem (ou se ela falhar), mostra uma
 * "ficha" listrada com o título — nunca um quadrado vazio.
 */
export function coverEl(work, src, { cls = '', lazy = true, label = true } = {}) {
  const ph = h('div.ph',
    h('span', `${KIND_LABEL[work?.kind] || 'Obra'}${work?.format ? ` · ${work.format.toUpperCase()}` : ''}`),
    h('span.t', displayTitle(work)),
    h('span', [numberLabel(work), work?.year].filter(Boolean).join(' · ')));
  const el = h(`div.cover${cls ? `.${cls}` : ''}`, ph);
  if (src) {
    // Já carregada antes (a grade foi redesenhada): entra pronta, sem o fade nem o placeholder
    const seen = loadedCovers.has(src);
    const img = h(`img${seen ? '.ready' : ''}`, { src, alt: label ? displayTitle(work) : '', loading: lazy && !seen ? 'lazy' : 'eager', decoding: seen ? 'sync' : 'async', draggable: false });
    if (seen) ph.remove();
    // Aparece suavemente: as capas chegam fora de ordem e assim não "pipocam" na grade
    img.addEventListener('load', () => { loadedCovers.add(src); if (!seen) { img.classList.add('ready'); setTimeout(() => ph.remove(), 250); } });
    img.addEventListener('error', () => { loadedCovers.delete(src); img.remove(); if (!ph.isConnected) el.prepend(ph); });
    el.append(img);
  }
  return el;
}

/** Anel de progresso (0..1) com o número no meio. */
/**
 * A linha de baixo do cartão de uma obra, em dois pedaços: quem publicou ou escreveu e os dados do
 * arquivo (formato, tamanho). Ficam na mesma linha se couberem; se não, os dados descem para a de baixo.
 */
export function bookSub(who, facts) {
  const tail = facts.filter(Boolean).join(' · ');
  return h('div.book-sub.two', who ? h('span.ellipsis', who) : null, tail ? h('span', tail) : null);
}

export function ring(fraction, { size = 96, stroke = 5, label, sub } = {}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  for (const [cls, dash] of [['track', 0], ['bar', c * (1 - f)]]) {
    const circle = document.createElementNS(SVGNS, 'circle');
    circle.setAttribute('class', cls);
    circle.setAttribute('cx', size / 2);
    circle.setAttribute('cy', size / 2);
    circle.setAttribute('r', r);
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke-width', stroke);
    if (cls === 'bar') { circle.setAttribute('stroke-dasharray', c); circle.setAttribute('stroke-dashoffset', dash); circle.setAttribute('stroke-linecap', 'butt'); }
    svg.append(circle);
  }
  return h('div.ring', { style: { width: `${size}px`, height: `${size}px` } }, svg,
    h('div.value', { style: { fontSize: `${Math.round(size / 4.2)}px`, textAlign: 'center', lineHeight: 1.05 } },
      label ?? `${Math.round(f * 100)}%`, sub ? h('div.label', { style: { fontSize: '8.5px', marginTop: '2px' } }, sub) : null));
}

/** Código de barras decorativo (estável para o mesmo texto). */
export function barcode(text, { width = 110 } = {}) {
  let n = 2166136261;
  const bars = [];
  let x = 0;
  const s = String(text || 'ALEXANDRIA');
  for (let i = 0; x < width; i++) {
    n = Math.imul(n ^ s.charCodeAt(i % s.length) ^ i, 16777619) >>> 0;
    const w = 1 + (n % 3);
    const gap = 1 + ((n >> 3) % 2);
    bars.push(h('i', { style: { width: `${w}px`, marginRight: `${gap}px` } }));
    x += w + gap;
  }
  return h('div.barcode', { style: { width: `${width}px` }, 'aria-hidden': 'true' }, bars);
}

/** Medidor em blocos (como "▮▮▮▮▮▯▯"). */
export function meter(fraction, n = 14) {
  const on = Math.round(Math.max(0, Math.min(1, fraction || 0)) * n);
  return h('div.meter', Array.from({ length: n }, (_, i) => h(`i${i < on ? '.on' : ''}`)));
}

/** Ficha chave → valor; linhas sem valor somem. rows: [[rótulo, valor (texto ou Node)]] */
export function kvTable(rows) {
  const dl = h('dl.kv');
  for (const [k, v] of rows) {
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    // Lista de textos vira "a, b"; lista com elementos (links) entra como está
    const value = Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(', ') : v;
    dl.append(h('dt', k), h('dd', value));
  }
  return dl;
}

export function kindIcon(kind) { return icon(KIND_ICON[kind] || 'book'); }

const MONTHS = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];

/** "18 OUT 2026" */
export function dateStamp(t = Date.now()) {
  const d = new Date(t);
  return `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** "18 OUT 2026 · 14:22" */
export function dateTimeStamp(t) {
  if (!t) return '—';
  const d = new Date(t);
  return `${dateStamp(d)} · ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
}

/** "há 5 min", "ontem", "3 dias atrás" */
export function relativeTime(t) {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'agora';
  if (s < 3600) return `há ${Math.floor(s / 60)} min`;
  if (s < 86400) return `há ${Math.floor(s / 3600)} h`;
  if (s < 172800) return 'ontem';
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} dias atrás`;
  return dateStamp(t);
}

/** Calendário do mês, com o dia de hoje marcado e os dias com leitura sublinhados. */
export function monthCalendar(now = new Date(), marked = new Set()) {
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const lead = (first.getDay() + 6) % 7; // semana começa na segunda
  const cells = [...'STQQSSD'].map((d) => h('span.cal-h', d));
  for (let i = 0; i < lead; i++) cells.push(h('span'));
  for (let d = 1; d <= days; d++) {
    const t = new Date(now.getFullYear(), now.getMonth(), d).getTime();
    cells.push(h(`span.cal-d${d === now.getDate() ? '.today' : ''}${marked.has(t) ? '.marked' : ''}`, String(d)));
  }
  return h('div.calendar', cells);
}

/** Barras verticais simples (atividade da semana). values: [{ label, value }] */
export function barChart(values, { height = 54 } = {}) {
  const max = Math.max(1, ...values.map((v) => v.value));
  return h('div.bars', { style: { height: `${height + 16}px` } }, values.map((v) => h('div.bar-col', { title: `${v.label}: ${v.value}` },
    h('div.bar', { style: { height: `${Math.max(2, (v.value / max) * height)}px` } }),
    h('span', v.label))));
}
