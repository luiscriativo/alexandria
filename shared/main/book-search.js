// Busca de obras para pedir: quem lê digita e escolhe um resultado. Usa as mesmas bases que a
// importação (Google Books e Open Library, em metadata.js). As capas vêm já como "data:" porque
// as telas não carregam imagens da internet (nem no desktop, nem no Android, nem no servidor).
'use strict';

const { lookup, anySignal } = require('./metadata');

const THUMB_MAX = 300 * 1024;
const THUMB_TIMEOUT = 6000;

/** A capa pequena de um resultado: zoom 1 no Google Books, tamanho M na Open Library. */
function thumbUrl(coverUrl) {
  const u = String(coverUrl || '');
  if (!/^https:\/\/(books\.google\.[a-z.]+|covers\.openlibrary\.org)\//.test(u)) return '';
  return u.replace(/zoom=\d/, 'zoom=1').replace(/-L\.jpg$/, '-M.jpg');
}

async function thumbData(coverUrl, { signal, fetchImpl = fetch } = {}) {
  const url = thumbUrl(coverUrl);
  if (!url) return '';
  try {
    const res = await fetchImpl(url, { signal: anySignal([AbortSignal.timeout(THUMB_TIMEOUT), signal]) });
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
    if (!res.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type)) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    // A Open Library responde uma imagem de 1 pixel quando não tem a capa
    if (buf.length < 800 || buf.length > THUMB_MAX) return '';
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch { return ''; }
}

/**
 * Procura obras pelo que a pessoa digitou. → { results: [{ title, author, year, thumb }], error }
 * `error` só vem quando nenhuma das duas bases respondeu.
 */
async function searchBooks(query, { signal, limit = 10, googleKey = '', fetchImpl = fetch } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (q.length < 2) return { results: [], error: null };
  const { results, errors } = await lookup({ title: q, language: 'pt' }, { signal, limit, googleKey, fetchImpl });
  const thumbs = await Promise.all(results.map((r) => thumbData(r.coverUrl, { signal, fetchImpl })));
  return {
    results: results.map((r, i) => ({ title: r.title, author: (r.authors || []).slice(0, 2).join(', '), year: r.year || null, thumb: thumbs[i] })),
    error: !results.length && errors.length >= 2 ? 'A busca de livros não respondeu. Confira a internet ou peça pelo texto que você digitou.' : null,
  };
}

/** A capa pequena de um pedido (para a lista do Admin): o primeiro resultado com capa. */
async function thumbFor({ title, author }, { signal, googleKey = '', fetchImpl = fetch } = {}) {
  try {
    const { results } = await lookup({ title, authors: author ? [author] : [], language: 'pt' }, { signal, limit: 4, googleKey, fetchImpl });
    for (const r of results) { const t = await thumbData(r.coverUrl, { signal, fetchImpl }); if (t) return t; }
  } catch { /* sem capa */ }
  return '';
}

module.exports = { searchBooks, thumbFor, thumbUrl };
