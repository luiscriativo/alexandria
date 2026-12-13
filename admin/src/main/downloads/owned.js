// "Já tenho?": compara um resultado das fontes com as obras do acervo, antes de baixar. Só pelo
// nome (o arquivo ainda não existe aqui): título e autor, tolerando acento, pontuação, título
// cortado (o BJ-Share corta em ~30 letras) e a ordem "Autor - Título" ou "Título - Autor".
// Depois de baixado, a importação confere de novo pelo conteúdo do arquivo.
'use strict';

const { key, issueKey } = require('./release-title');

const MIN_PREFIX = 12; // o acervo guarda o título sem o subtítulo: só vale a partir deste tamanho
const MIN_CUT = 22; // título cortado no site (o BJ-Share corta em ~31 letras): só com bastante texto igual

/** Sobrenomes e nomes de um autor, para comparar sem depender da ordem ("Tolkien, J.R.R."). */
const nameTokens = (s) => key(s).split(' ').filter((w) => w.length > 2);

/**
 * Índice do acervo. Refaça quando o catálogo mudar.
 * @param {Array} works  obras do catálogo ({ id, title, originalTitle, series, number, authors, format, alternates, file })
 */
function indexWorks(works) {
  const byWord = new Map(); // primeira palavra do título → obras
  const issues = new Map(); // HQs e revistas: "série número", título e nome do arquivo → obra
  const authors = new Set();
  const add = (k, entry) => { const w = k.split(' ')[0]; if (!w) return; if (!byWord.has(w)) byWord.set(w, []); byWord.get(w).push({ k, entry }); };
  for (const w of works || []) {
    if (!w?.id || !w.title) continue;
    const entry = {
      id: w.id, title: w.title, authors: (w.authors || []).map(nameTokens).filter((t) => t.length),
      formats: [...new Set([w.format, ...(w.alternates || []).map((a) => a.format)].filter(Boolean))], size: w.file?.size || 0,
    };
    const titles = new Set([key(w.title), key(String(w.title).split(/[:–—]| - /)[0]), key(w.originalTitle)]);
    if (w.series && w.title && !key(w.title).startsWith(key(w.series))) titles.add(key(`${w.series} ${w.title}`));
    for (const k of titles) if (k) add(k, entry);
    for (const a of w.authors || []) if (key(a)) authors.add(key(a));
    if (w.kind && w.kind !== 'book') {
      const names = [w.sourceName, w.file?.name, w.title, w.series && w.number ? `${w.series} ${w.number}` : '', w.series && w.number && w.title && !key(w.title).startsWith(key(w.series)) ? `${w.series} ${w.number} ${w.title}` : ''];
      for (const n of names) { const k = issueKey(n); if (k && k.split(' ').length >= 2 && !issues.has(k)) issues.set(k, entry); }
    }
  }
  return { byWord, authors, issues, size: (works || []).length };
}

/** O texto é um autor do acervo? (para o palpite de quem é o autor no nome do torrent) */
const knownAuthor = (index) => (name) => index.authors.has(key(name)) || index.authors.has(key(String(name).split(',').reverse().join(' ')));

function authorMatches(entry, others) {
  if (!entry.authors.length) return true; // obra sem autor no acervo: vale o título
  const text = ` ${others.map(key).join(' ')} `;
  // Basta o sobrenome (a última palavra) de um dos autores aparecer no resto do nome
  return entry.authors.some((tokens) => text.includes(` ${tokens[tokens.length - 1]} `));
}

/**
 * A obra do acervo que este resultado parece ser, ou null.
 * @param {{ parts: string[], title: string, author: string }} parsed  de parseRelease
 */
function findOwned(parsed, index) {
  if (!index?.byWord?.size) return null;
  const parts = (parsed.parts?.length ? parsed.parts : [parsed.title]).filter(Boolean);
  let best = null;
  parts.forEach((part, i) => {
    const pk = key(part);
    if (!pk) return;
    const others = parts.filter((_, j) => j !== i);
    for (const { k, entry } of index.byWord.get(pk.split(' ')[0]) || []) {
      let score = 0;
      if (k === pk) score = 3;
      // Título cortado no site, ou o acervo guarda só o título sem o subtítulo
      // (só com bastante texto igual: "Sherlock Holmes" sozinho não é "Sherlock Holmes: Um Estudo em Vermelho")
      else if (pk.length >= MIN_CUT && k.startsWith(pk)) score = 2;
      else if (k.length >= MIN_PREFIX && pk.startsWith(`${k} `)) score = 2;
      if (!score) continue;
      // Sem autor no nome do torrent, só o título inteiro e comprido convence
      if (!others.length) { if (score < 3 || pk.split(' ').length < 2) continue; } else if (!authorMatches(entry, others)) continue;
      if (!best || score > best.score) best = { score, entry };
    }
  });
  return best ? { id: best.entry.id, title: best.entry.title, formats: best.entry.formats, size: best.entry.size, exact: best.score === 3 } : null;
}

/** HQ ou revista: a obra do acervo com o mesmo nome (série e número), ou null. Só igualdade: "Tex 12" não é "Tex 120". */
function findOwnedIssue(title, index) {
  const k = issueKey(title);
  const e = k && index?.issues?.get(k);
  return e ? { id: e.id, title: e.title, formats: e.formats, size: e.size, exact: true } : null;
}

module.exports = { indexWorks, findOwned, findOwnedIssue, knownAuthor };
