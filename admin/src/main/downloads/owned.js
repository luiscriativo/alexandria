// "Já tenho?": compara um resultado das fontes com as obras do acervo, antes de baixar. Só pelo
// nome (o arquivo ainda não existe aqui): título e autor, tolerando acento, pontuação, título
// cortado (o BJ-Share corta em ~30 letras) e a ordem "Autor - Título" ou "Título - Autor".
// Depois de baixado, a importação confere de novo pelo conteúdo do arquivo.
// Quem sabe o tamanho exato do arquivo (as fontes do Telegram) confere também por ele: o nome pode
// ser outro e o arquivo, o mesmo. E o arquivo que entrou no acervo com este mesmo nome e este mesmo
// tamanho é o mesmo arquivo, qualquer que seja o tamanho e o que o nome pareça: é o caso do que foi
// baixado das próprias fontes ("Amigo.pdf", de título curto demais para convencer só pelo nome).
'use strict';

const { key, issueKey, parseRelease } = require('./release-title');
const { EXT_FORMAT } = require('../shared/formats');

const MIN_PREFIX = 12; // o acervo guarda o título sem o subtítulo: só vale a partir deste tamanho
const MIN_CUT = 22; // título cortado no site (o BJ-Share corta em ~31 letras): só com bastante texto igual
// Tamanho idêntico em bytes só vale como "o mesmo arquivo" a partir daqui: entre arquivos pequenos
// (livros em EPUB) dois tamanhos iguais por acaso são comuns; de 5 MB para cima, raros.
const SAME_SIZE_MIN = 5 * 1024 * 1024;

/** Sobrenomes e nomes de um autor, para comparar sem depender da ordem ("Tolkien, J.R.R."). */
const nameTokens = (s) => key(s).split(' ').filter((w) => w.length > 2);

/**
 * Índice do acervo. Refaça quando o catálogo mudar.
 * @param {Array} works  obras do catálogo ({ id, title, originalTitle, series, number, authors, format, alternates, file })
 */
function indexWorks(works) {
  const byWord = new Map(); // primeira palavra do título → obras
  const exact = new Map(); // título inteiro → obras com esse título, na ordem em que entraram
  const issues = new Map(); // HQs e revistas: "série número", título e nome do arquivo → obra
  const sizes = new Map(); // tamanho em bytes (de SAME_SIZE_MIN para cima) → [{ format, entry }]
  const named = new Map(); // "nome do arquivo|tamanho em bytes" → obra (o arquivo que entrou no acervo com este nome e este tamanho)
  const addNamed = (name, size, entry) => { const k = name && size > 0 ? `${String(name).toLowerCase()}|${size}` : ''; if (k && !named.has(k)) named.set(k, entry); };
  const authors = new Set();
  let pos = 0;
  const addSize = (size, format, entry) => {
    if (!(size >= SAME_SIZE_MIN) || !format) return;
    if (!sizes.has(size)) sizes.set(size, []);
    sizes.get(size).push({ format: String(format).toLowerCase(), entry });
  };
  const add = (k, entry) => {
    const w = k.split(' ')[0];
    if (!w) return;
    const item = { k, entry, pos: pos++ };
    if (!byWord.has(w)) byWord.set(w, []);
    byWord.get(w).push(item);
    if (!exact.has(k)) exact.set(k, []);
    exact.get(k).push(item);
  };
  for (const w of works || []) {
    if (!w?.id || !w.title) continue;
    const entry = {
      id: w.id, title: w.title, authors: (w.authors || []).map(nameTokens).filter((t) => t.length),
      formats: [...new Set([w.format, ...(w.alternates || []).map((a) => a.format)].filter(Boolean))], size: w.file?.size || 0,
    };
    const titles = new Set([key(w.title), key(String(w.title).split(/[:–—]| - /)[0]), key(w.originalTitle)]);
    if (w.series && w.title && !key(w.title).startsWith(key(w.series))) titles.add(key(`${w.series} ${w.title}`));
    // Título e autor, com tolerância, é regra de livro. HQ, mangá e revista só valem pelo nome
    // igual (série e número, abaixo) ou pelo mesmo arquivo: no acervo há HQs com o título curto ou
    // genérico ("Tio Patinhas", "Editora Abril"), e pela semelhança qualquer "Tio Patinhas 35" ou
    // "Pica-Pau nº 80 - Editora Abril" das fontes aparecia como já no acervo.
    if (!w.kind || w.kind === 'book') for (const k of titles) if (k) add(k, entry);
    for (const a of w.authors || []) if (key(a)) authors.add(key(a));
    addSize(w.file?.size, w.format, entry);
    addNamed(w.sourceName, w.file?.size, entry);
    for (const a of w.alternates || []) { addSize(a.size, a.format, entry); addNamed(a.sourceName, a.size, entry); }
    if (w.kind && w.kind !== 'book') {
      const names = [w.sourceName, w.file?.name, w.title, w.series && w.number ? `${w.series} ${w.number}` : '', w.series && w.number && w.title && !key(w.title).startsWith(key(w.series)) ? `${w.series} ${w.number} ${w.title}` : ''];
      for (const n of names) { const k = issueKey(n); if (k && k.split(' ').length >= 2 && !issues.has(k)) issues.set(k, entry); }
    }
  }
  return { byWord, exact, sorted: null, authors, issues, sizes, named, size: (works || []).length };
}

/** O texto é um autor do acervo? (para o palpite de quem é o autor no nome do torrent) */
const knownAuthor = (index) => (name) => index.authors.has(key(name)) || index.authors.has(key(String(name).split(',').reverse().join(' ')));

function authorMatches(entry, others) {
  if (!entry.authors.length) return true; // obra sem autor no acervo: vale o título
  const text = ` ${others.join(' ')} `;
  // Basta o sobrenome (a última palavra) de um dos autores aparecer no resto do nome
  return entry.authors.some((tokens) => text.includes(` ${tokens[tokens.length - 1]} `));
}

/**
 * Os pedaços do nome ("Título", "Autor") já prontos para comparar. Não dependem do acervo: quem
 * compara muitos nomes muitas vezes (as fontes do Telegram) guarda isto e não lê o nome de novo.
 * @param {{ parts: string[], title: string }} parsed  de parseRelease
 */
const ownedKeys = (parsed) => (parsed.parts?.length ? parsed.parts : [parsed.title]).filter(Boolean).map(key);

/**
 * As obras cujo título combina com este pedaço do nome, na ordem em que entraram no índice.
 * Vai direto nas que podem combinar (o acervo tem milhares de títulos e a pergunta é feita para
 * centenas de milhares de nomes): o título igual, os começos do pedaço e os títulos que começam por ele.
 */
function candidates(pk, index) {
  const out = [];
  const take = (list, score) => { if (list) for (const c of list) out.push({ score, pos: c.pos, entry: c.entry }); };
  take(index.exact.get(pk), 3);
  // O acervo guarda só o título sem o subtítulo: vale um começo do pedaço que termine numa palavra
  // (só com bastante texto igual: "Sherlock Holmes" sozinho não é "Sherlock Holmes: Um Estudo em Vermelho")
  for (let i = pk.indexOf(' ', MIN_PREFIX); i > 0; i = pk.indexOf(' ', i + 1)) take(index.exact.get(pk.slice(0, i)), 2);
  // Título cortado no site: os títulos do acervo que começam por ele
  if (pk.length >= MIN_CUT) {
    const sorted = index.sorted || (index.sorted = [...index.exact.keys()].sort());
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < pk) lo = mid + 1; else hi = mid; }
    const oneWord = !pk.includes(' ');
    for (let i = lo; i < sorted.length && sorted[i].startsWith(pk); i++) {
      const k = sorted[i];
      // Uma palavra só: vale se for a primeira palavra inteira do título, não um pedaço dela
      if (k === pk || (oneWord && k[pk.length] !== ' ')) continue;
      take(index.exact.get(k), 2);
    }
  }
  if (out.length > 1) out.sort((x, y) => x.pos - y.pos);
  return out;
}

/**
 * A obra do acervo que estes pedaços (de ownedKeys) parecem ser, ou null.
 */
function findOwnedKeys(pks, index) {
  if (!index?.exact?.size) return null;
  let best = null;
  for (let i = 0; i < pks.length; i++) {
    const pk = pks[i];
    if (!pk) continue;
    const found = candidates(pk, index);
    if (!found.length) continue;
    const others = pks.filter((_, j) => j !== i);
    for (const c of found) {
      // Sem autor no nome do torrent, só o título inteiro e comprido convence
      if (!others.length) { if (c.score < 3 || !pk.includes(' ')) continue; } else if (!authorMatches(c.entry, others)) continue;
      if (!best || c.score > best.score) best = c;
    }
  }
  return best ? { id: best.entry.id, title: best.entry.title, formats: best.entry.formats, size: best.entry.size, exact: best.score === 3 } : null;
}

/**
 * A obra do acervo que este resultado parece ser, ou null.
 * @param {{ parts: string[], title: string, author: string }} parsed  de parseRelease
 */
const findOwned = (parsed, index) => findOwnedKeys(ownedKeys(parsed), index);

/** HQ ou revista: a obra do acervo com o mesmo nome (série e número), ou null. Só igualdade: "Tex 12" não é "Tex 120". */
const findOwnedIssue = (title, index) => findOwnedIssueKey(issueKey(title), index);

/** O mesmo, para quem já tem a chave do nome (issueKey) guardada. */
function findOwnedIssueKey(k, index) {
  const e = k && index?.issues?.get(k);
  return e ? { id: e.id, title: e.title, formats: e.formats, size: e.size, exact: true } : null;
}

/**
 * O nome de um arquivo (das fontes do Telegram) já lido para comparar: a chave de HQ primeiro,
 * depois os pedaços "Título" e "Autor". Não depende do acervo: dá para guardar e não ler de novo.
 * A chave de HQ vale para qualquer extensão: gibi e revista também vêm em PDF.
 */
const fileProbe = (name) => [issueKey(name), ...ownedKeys(parseRelease(name))];

/**
 * A obra do acervo que um arquivo com este nome parece ser, ou null. Primeiro como HQ ou revista
 * (o nome igual, série e número), depois como livro (título e autor).
 * comic: o arquivo é uma HQ compactada (CBZ, CBR, .zip, .rar…): não é comparado com os livros
 * ("A Fuga.cbr" não é o romance "A Fuga").
 * @param {string[]} probe  de fileProbe
 */
const findOwnedFile = ([issue, ...keys], index, { comic = false } = {}) => findOwnedIssueKey(issue, index) || (comic ? null : findOwnedKeys(keys, index));

/** O nome é de uma HQ compactada? (pela extensão: CBZ, CBR, CB7, CBT e as de origem .zip, .rar, .7z, .tar) */
const isComicName = (name) => { const ext = (/\.([a-z0-9]{2,5})$/i.exec(String(name || '')) || [])[1]?.toLowerCase(); return ['cbz', 'cbr', 'cb7', 'cbt'].includes(EXT_FORMAT[ext] || ext); };

/**
 * O mesmo arquivo, pelo tamanho exato em bytes: a obra do acervo cujo arquivo entrou com este
 * mesmo nome e este mesmo tamanho (qualquer tamanho); ou, com outro nome, a que tem um arquivo
 * deste formato com exatamente este tamanho (só de 5 MB para cima, SAME_SIZE_MIN). Ou null.
 * A extensão de origem vale pelo formato que ela é no acervo (.rar é CBR, .zip é CBZ, .7z é CB7).
 * @param {string} name  nome do arquivo (vale a extensão)
 * @param {number} size  tamanho em bytes
 */
function findOwnedSize(name, size, index) {
  const same = size > 0 ? index?.named?.get(`${String(name || '').toLowerCase()}|${size}`) : null;
  if (same) return { id: same.id, title: same.title, formats: same.formats, size: same.size, exact: true };
  const list = size >= SAME_SIZE_MIN ? index?.sizes?.get(size) : null;
  if (!list) return null;
  const ext = (/\.([a-z0-9]{2,5})$/i.exec(String(name || '')) || [])[1]?.toLowerCase();
  const e = ext && list.find((x) => x.format === ext || x.format === EXT_FORMAT[ext])?.entry;
  return e ? { id: e.id, title: e.title, formats: e.formats, size: e.size, exact: true } : null;
}

module.exports = { indexWorks, findOwned, findOwnedKeys, ownedKeys, findOwnedIssue, findOwnedIssueKey, fileProbe, findOwnedFile, findOwnedSize, isComicName, knownAuthor, SAME_SIZE_MIN };
