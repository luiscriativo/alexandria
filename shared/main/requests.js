// Pedidos de livros, HQs e revistas feitos por quem lê.
//
// No leitor de desktop e no app de Android, quem lê escolhe uma obra numa busca e o app manda
// uma mensagem de texto no privado de quem administra (o @usuário fica numa nota no canal). No
// visualizador do servidor (Zima), o pedido fica num arquivo na pasta da biblioteca. O Admin
// junta os dois, compara com o acervo e diz o que está pendente; quando a obra entra no
// acervo, o pedido de quem pediu vira "Chegou".
//
// Sem require(): funções puras, usadas no processo principal dos apps e nas telas (e testadas).
'use strict';

const REQUEST_TAG = '#pedidoalexandria';
/** Nota que o Admin deixa no canal dizendo para quem vão os pedidos. */
const NOTE_TAG = '#alexandriapedidos';
const REQUEST_KINDS = ['book', 'comic', 'magazine'];
const REQUEST_KIND_LABEL = { book: 'Livro', comic: 'HQ', magazine: 'Revista' };
const LABEL_KIND = { livro: 'book', hq: 'comic', revista: 'magazine' };

// Tirar acentos sem depender do ICU: o Node do Android (nodejs-mobile) vem sem ele, e lá o
// normalize('NFD') não separa os acentos nem existe \p{L} nas expressões regulares.
const ACCENTS = { a: 'àáâãäåā', c: 'çćč', e: 'èéêëēė', i: 'ìíîïī', n: 'ñń', o: 'òóôõöøō', u: 'ùúûüū', y: 'ýÿ' };
const FOLD = new Map(Object.entries(ACCENTS).flatMap(([base, chars]) => [...chars].flatMap((c) => [[c, base], [c.toUpperCase(), base.toUpperCase()]])));
const NFD_WORKS = 'é'.normalize('NFD').length === 2;
function stripAccents(s) {
  return NFD_WORKS ? s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : s.replace(/[^\u0000-\u007f]/g, (c) => FOLD.get(c) || c);
}
const NOT_WORD = /[^0-9a-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g;

/** Só letras e números, sem acento e em minúsculas: "O Ébrio!" → "o ebrio". */
function normalizeTitle(s) {
  return stripAccents(String(s ?? '')).toLowerCase().replace(NOT_WORD, ' ').trim();
}

const kindOf = (k) => (REQUEST_KINDS.includes(k) ? k : 'book');
const clip = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** O título sem o subtítulo: "Dom Casmurro: edição comentada" → "dom casmurro". */
const mainTitle = (t) => normalizeTitle(String(t ?? '').split(/:| - | – | — /)[0]) || normalizeTitle(t);
/** O sobrenome do primeiro autor, que é o que menos muda de uma base para outra. */
function authorKey(author) {
  const first = normalizeTitle(String(author ?? '').split(/,|;| e | & /)[0]);
  const words = first.split(' ').filter((w) => w.length >= 3);
  return words[words.length - 1] || '';
}

/**
 * Identidade de um pedido: o título inteiro e o autor (pedidos iguais de várias pessoas se juntam).
 * O subtítulo conta: "Ken Parker: Balada de Pat O'Shane" e "Ken Parker: Lily e o Caçador" são pedidos diferentes.
 */
function requestKey(r) { return `${normalizeTitle(r.title)}|${authorKey(r.author)}`; }

/** Confere e arruma o que veio da tela. Lança erro com texto para a pessoa. */
function cleanRequest(r) {
  const title = clip(r?.title, 200);
  if (title.length < 2) throw Object.assign(new Error('Diga o título do que você quer pedir.'), { friendly: true, code: 'INVALID' });
  const year = Number(r?.year);
  return { kind: kindOf(r?.kind), title, author: clip(r?.author, 160), year: year >= 1000 && year <= 2200 ? Math.round(year) : null };
}

/** Texto da mensagem que vai para o privado: legível por gente e pelo Admin. */
function formatRequestMessage(r) {
  const q = cleanRequest(r);
  const lines = [`📚 Pedido no Alexandria: ${q.title}${q.year ? ` (${q.year})` : ''}`];
  if (q.author) lines.push(`Autor: ${q.author}`);
  lines.push(`Tipo: ${REQUEST_KIND_LABEL[q.kind]}`, REQUEST_TAG);
  return lines.join('\n');
}

/** Lê um pedido de volta do texto da mensagem (null se não for um pedido). */
function parseRequestMessage(text) {
  const s = String(text || '');
  if (!s.includes(REQUEST_TAG)) return null;
  const first = /Pedido no Alexandria:[ \t]*(.+)/.exec(s);
  if (!first) return null;
  let title = first[1].trim();
  let year = null;
  const y = /\s\((\d{4})\)\s*$/.exec(title);
  if (y) { year = Number(y[1]); title = title.slice(0, y.index).trim(); }
  if (!title) return null;
  const a = /^Autor:[ \t]*(.+)$/m.exec(s);
  const k = /^Tipo:[ \t]*(.+)$/m.exec(s);
  return { kind: LABEL_KIND[normalizeTitle(k ? k[1] : '')] || 'book', title, author: a ? a[1].trim() : '', year };
}

/** A nota do canal: "Pedidos do Alexandria: @fulano". */
function formatNote(username) {
  return `📚 Pedidos do Alexandria: @${String(username || '').replace(/^@/, '').trim()}\nOs pedidos de quem lê chegam por mensagem a essa conta. Não apague esta mensagem.\n${NOTE_TAG}`;
}

/** → o @usuário (sem a arroba) ou '' se o texto não for a nota. */
function parseNote(text) {
  const s = String(text || '');
  if (!s.includes(NOTE_TAG)) return '';
  const m = /Pedidos do Alexandria:[ \t]*@([A-Za-z0-9_]{3,40})/.exec(s);
  return m ? m[1] : '';
}

/**
 * A obra do acervo que atende o pedido. Só conta obra que tem arquivo para ler.
 *  - Mesmo título inteiro (ou "Série número", para HQs e revistas) e, quando os dois lados têm
 *    autor, o mesmo sobrenome.
 *  - Título igual só até o subtítulo ("Dom Casmurro" e "Dom Casmurro: edição comentada"): vale
 *    apenas para obra avulsa (sem série) e com o mesmo autor. Numa série, o subtítulo é o que
 *    distingue uma edição da outra.
 */
function findCatalogMatch(works, req) {
  const want = mainTitle(req.title);
  const full = normalizeTitle(req.title);
  if (!want) return null;
  const who = authorKey(req.author);
  return (works || []).find((w) => {
    if (!w || !w.file) return false;
    const authors = (w.authors || []).map(normalizeTitle).filter(Boolean);
    const sameAuthor = !!who && authors.some((a) => a.split(' ').includes(who));
    const names = [w.title, w.series && w.number != null && w.number !== '' ? `${w.series} ${w.number}` : ''];
    if (names.some((n) => { const t = normalizeTitle(n); return t && t === full; })) return !who || !authors.length || sameAuthor;
    return !w.series && sameAuthor && mainTitle(w.title) === want;
  }) || null;
}

/**
 * Junta os pedidos por obra: quem pediu, quantas vezes, quando.
 * entries: [{ source: 'telegram' | 'zima', id, date (ms), from: { id, name, username }, text }]
 *          (ou, no lugar de text, request: { kind, title, author, year })
 * As do Telegram trazem messageId e chatId; as do Zima, o id do pedido no servidor.
 */
function groupRequests(entries) {
  const map = new Map();
  for (const m of entries || []) {
    const r = m.request ? m.request : parseRequestMessage(m.text);
    if (!r || !r.title) continue;
    const key = requestKey(r);
    let g = map.get(key);
    if (!g) { g = { key, kind: kindOf(r.kind), title: r.title, author: r.author || '', year: r.year || null, count: 0, firstAt: m.date, lastAt: m.date, requesters: [], messages: [] }; map.set(key, g); }
    g.count++;
    g.firstAt = Math.min(g.firstAt, m.date);
    g.lastAt = Math.max(g.lastAt, m.date);
    if (!g.author && r.author) g.author = r.author;
    if (!g.year && r.year) g.year = r.year;
    const source = m.source === 'zima' ? 'zima' : 'telegram';
    const who = `${source}:${m.from?.id ?? ''}`;
    if (m.from && !g.requesters.some((x) => x.who === who)) g.requesters.push({ who, source, id: String(m.from.id ?? ''), name: m.from.name || '', username: m.from.username || '' });
    g.messages.push(source === 'zima' ? { source, id: String(m.id), date: m.date } : { source, messageId: m.messageId, chatId: m.chatId, date: m.date });
  }
  return [...map.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** Situação de um pedido no Admin: atendido (a obra está no acervo) ou pendente. */
function requestStatus(group, works) {
  const w = findCatalogMatch(works, group);
  return w ? { status: 'done', workId: w.id, workTitle: w.title } : { status: 'pending' };
}

module.exports = {
  REQUEST_TAG, NOTE_TAG, REQUEST_KINDS, REQUEST_KIND_LABEL, normalizeTitle, requestKey, cleanRequest, formatRequestMessage,
  parseRequestMessage, formatNote, parseNote, findCatalogMatch, groupRequests, requestStatus,
};
