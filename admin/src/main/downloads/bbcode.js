// Descrição de um torrent (BBCode) → árvore simples, que a tela desenha como elementos. Nunca vira
// HTML: nada que venha do site é executado. Etiqueta desconhecida fica como texto.
//
// Nó: texto (string) ou { tag, arg?, kids }. Imagens e links só com endereço https/http.
'use strict';

const MAX_TEXT = 200000;
const MAX_NODES = 6000;
const MAX_DEPTH = 40;

// [tag]…[/tag] que a tela conhece → nome usado na árvore
const TAGS = {
  b: 'b', i: 'i', u: 'u', s: 's', h1: 'h', h2: 'h', h3: 'h', h4: 'h', h5: 'h', h6: 'h',
  center: 'center', quote: 'quote', note: 'quote', alert: 'quote', code: 'code', pre: 'code',
  spoiler: 'spoiler', hide: 'spoiler', list: 'list', ul: 'list', ol: 'list', li: 'li',
  img: 'img', url: 'url', youtube: 'video', video: 'video',
  // Só formatação: o conteúdo fica, a etiqueta some
  size: 'span', color: 'span', font: 'span', left: 'span', right: 'span', justify: 'span', align: 'span', small: 'span', sub: 'span', sup: 'span', highlight: 'span',
  table: 'span', tbody: 'span', thead: 'span', tr: 'line', td: 'span', th: 'span', comparison: 'span', indent: 'span', sup_: 'span',
};
const ALONE = { hr: 'hr', br: 'br' };
const RAW = new Set(['img', 'video', 'code']); // o que está dentro é um endereço ou texto puro

const decode = (s) => s.replace(/&(amp|lt|gt|quot|#0?39|nbsp);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' }[e] || "'"));

function webUrl(s) {
  try { const u = new URL(String(s || '').trim()); return /^https?:$/.test(u.protocol) ? u.toString() : ''; } catch { return ''; }
}

function parseBBCode(source) {
  const text = decode(String(source || '').replace(/\r/g, '').slice(0, MAX_TEXT));
  const root = { tag: 'root', kids: [] };
  const stack = [root];
  const lower = text.replace(/[A-Z]/g, (c) => c.toLowerCase()); // só ASCII: as posições continuam as mesmas
  const unclosed = new Set();
  let nodes = 0;
  const top = () => stack[stack.length - 1];
  const add = (n) => { if (nodes++ < MAX_NODES && n !== '') top().kids.push(n); };
  const re = /\[(\/?)([a-z][a-z0-9]{0,11}|\*)(?:=([^\]\n]{0,500}))?[^\]\n[]{0,200}\]/gi;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    const name = m[2].toLowerCase();
    const tag = name === '*' ? 'li' : TAGS[name];
    if (!tag && !ALONE[name]) continue; // [iNside33]: é texto
    add(text.slice(last, m.index));
    last = re.lastIndex;
    if (ALONE[name]) { if (!m[1]) add({ tag: ALONE[name], kids: [] }); continue; }
    if (m[1]) { // fecha: até a etiqueta aberta de mesmo nome (o que ficou aberto no meio fecha junto)
      let i = stack.length - 1;
      while (i > 0 && stack[i].name !== name && !(name === 'list' && stack[i].tag === 'list')) i--;
      if (i > 0) stack.length = i;
      continue;
    }
    if (tag === 'li') { // [*] fecha o item anterior da mesma lista
      let i = stack.length - 1;
      while (i > 0 && stack[i].tag !== 'li' && stack[i].tag !== 'list') i--;
      if (i > 0 && stack[i].tag === 'li') stack.length = i;
    }
    const arg = (m[3] || '').trim().replace(/^["']|["']$/g, '');
    if (RAW.has(tag)) {
      // Sem fechamento daqui para a frente: não procura de novo (milhares de [img] soltos travariam)
      const end = unclosed.has(name) ? -1 : lower.indexOf(`[/${name}]`, re.lastIndex);
      if (end < 0) unclosed.add(name);
      const body = end < 0 ? '' : text.slice(re.lastIndex, end);
      if (end >= 0) { last = end + name.length + 3; re.lastIndex = last; }
      if (tag === 'code') add({ tag, kids: [body] });
      else if (tag === 'img') { const u = webUrl(body); if (u) add({ tag, arg: u, kids: [] }); } else {
        const id = /^[\w-]{6,20}$/.test(body.trim()) ? `https://www.youtube.com/watch?v=${body.trim()}` : webUrl(body);
        if (id) add({ tag, arg: id, kids: [] });
      }
      continue;
    }
    if (stack.length >= MAX_DEPTH || nodes >= MAX_NODES) continue;
    const n = { tag, kids: [] };
    if (tag === 'url' && arg) n.arg = webUrl(arg);
    if (tag === 'spoiler' && arg) n.arg = arg.slice(0, 120);
    add(n);
    n.name = name;
    stack.push(n);
  }
  add(text.slice(last));
  const clean = (n) => { if (typeof n === 'string') return n; const { name, ...r } = n; r.kids = r.kids.map(clean); return r; };
  return clean(root).kids;
}

/** Endereços das imagens da árvore, na ordem. */
function imagesOf(kids, out = []) {
  for (const n of kids) { if (typeof n === 'string') continue; if (n.tag === 'img' && !out.includes(n.arg)) out.push(n.arg); imagesOf(n.kids, out); }
  return out;
}

/**
 * Só os endereços das imagens, direto do texto: para a lista, com 100 descrições de uma vez. Algumas
 * trazem a lista inteira de arquivos antes das imagens, então lê a descrição toda.
 */
function quickImages(source, max = 12) {
  const s = String(source || '').slice(0, 1000000);
  const out = [];
  const re = /\[img[^\]\n[]{0,200}\]([^[]{1,600})\[\/img\]/gi;
  for (let m; out.length < max && (m = re.exec(s));) { const u = webUrl(decode(m[1])); if (u && !out.includes(u)) out.push(u); }
  return out;
}

module.exports = { parseBBCode, imagesOf, quickImages, webUrl };
