// Dados das obras, sem Electron e sem Telegram: limpar o que vem da ficha, usar as grafias que
// já existem no acervo (série, editora, gênero, tags), encaixar uma obra recém-analisada no
// acervo e transformar o rascunho da importação numa obra do catálogo.
//
// `works` é sempre a lista de obras do acervo de quem chama (o Admin passa a do canal; o
// servidor, a do HD).
'use strict';

const md = require('./metadata');
const { categories, tagsOf, publishers, seriesList, normalize, sortKey } = require('./catalog-view');
const { KINDS } = require('./schema');

const TEXT_FIELDS = { title: 300, originalTitle: 300, series: 200, number: 24, publisher: 160, language: 8, isbn: 20, category: 80, description: 5000 };
const LIST_FIELDS = { authors: 40, artists: 40, translators: 40 };

/** Patch vindo da interface → campos válidos (o resto é ignorado). */
function cleanMeta(patch, works = []) {
  const out = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (k in TEXT_FIELDS) {
      let t = String(v ?? '').trim().slice(0, TEXT_FIELDS[k]);
      if (k === 'description') t = t.replace(/\r\n/g, '\n');
      else t = t.replace(/\s+/g, ' ');
      if (k === 'language') t = t.toLowerCase().slice(0, 2);
      if (k === 'isbn') t = md.cleanIsbn(t) || t.replace(/[^0-9Xx-]/g, '');
      if (k === 'number') t = t.replace(/^(n[º°o]?\.?|#)\s*/i, '').replace(/^0+(?=\d)/, '');
      out[k] = t;
    } else if (k in LIST_FIELDS) {
      const list = Array.isArray(v) ? v : String(v || '').split(/[,;\n]/);
      out[k] = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))].slice(0, LIST_FIELDS[k]);
    } else if (k === 'tags') {
      // "#Faroeste, faroeste , bonelli" → ['Faroeste', 'bonelli']: sem # e sem repetir a mesma tag com outra grafia
      const seen = new Set();
      out.tags = (Array.isArray(v) ? v : String(v || '').split(/[,;\n]/)).map((t) => String(t).trim().replace(/^#+/, '').trim()).filter((t) => {
        const key = t.toLocaleLowerCase('pt-BR');
        if (!t || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 20);
    } else if (k === 'year') {
      const n = Number(v);
      out.year = v === '' || v == null ? null : (Number.isInteger(n) && n >= 1450 && n <= 2100 ? n : null);
    } else if (k === 'month') {
      const n = Number(v);
      out.month = v === '' || v == null ? null : (Number.isInteger(n) && n >= 1 && n <= 12 ? n : null);
    } else if (k === 'volume') {
      const n = Number(v);
      out.volume = v === '' || v == null ? null : (Number.isInteger(n) && n >= 0 && n <= 9999 ? n : null);
    } else if (k === 'kind') {
      if (KINDS.includes(v)) out.kind = v;
    } else if (k === 'rtl') {
      out.rtl = !!v;
    } else if (k === 'links') {
      out.links = (Array.isArray(v) ? v : String(v || '').split(/\s+/)).map((u) => String(u).trim()).filter((u) => /^https?:\/\/\S+$/i.test(u) && u.length <= 500).slice(0, 8);
    }
  }
  return canonicalMeta(out, works);
}

/**
 * As listas do acervo que a importação consulta a cada obra lida (séries, gêneros, editoras e
 * tags). Montá-las percorre o acervo inteiro: quem importa muitos arquivos calcula uma vez por
 * mudança do acervo e passa adiante (parâmetro `index` de fitToCatalog e canonicalMeta).
 */
function catalogIndex(works = []) {
  const series = seriesList(works);
  const bySeries = new Map();
  for (const s of series) { if (!bySeries.has(s.key)) bySeries.set(s.key, s); const k = `\u0000${sortKey(s.name)}`; if (!bySeries.has(k)) bySeries.set(k, s); }
  const names = (list) => new Map(list.map((x) => [normalize(x.name), x.name]).reverse()); // o mais comum ganha
  return { series, bySeries, categories: names(categories(works)), publishers: names(publishers(works)), tags: names(tagsOf(works)) };
}

/** Série do acervo com o mesmo nome (sem ligar para acentos, maiúsculas e artigo: "Cavaleiro de Prata" = "O Cavaleiro de Prata"). */
function knownSeries(name, list = [], index = null) {
  if (!name) return null;
  if (index) return (index.bySeries.get(normalize(name)) || index.bySeries.get(`\u0000${sortKey(name)}`))?.name || null;
  return seriesList(list).find((s) => s.key === normalize(name) || sortKey(s.name) === sortKey(name))?.name || null;
}

/** Série, editora, gênero e tags com a grafia que já existe no acervo ("bonelli" vira "Bonelli"). */
function canonicalMeta(meta, list = [], index = null) {
  const pick = (facetList, value) => facetList.find((x) => normalize(x.name) === normalize(value))?.name || value;
  if (meta.category) meta.category = index ? index.categories.get(normalize(meta.category)) || meta.category : pick(categories(list), meta.category);
  if (meta.publisher) meta.publisher = index ? index.publishers.get(normalize(meta.publisher)) || meta.publisher : pick(publishers(list), meta.publisher);
  if (meta.series) meta.series = knownSeries(meta.series, list, index) || meta.series;
  if (Array.isArray(meta.tags) && meta.tags.length) {
    const known = index ? index.tags : new Map(tagsOf(list).map((t) => [normalize(t.name), t.name]));
    meta.tags = meta.tags.map((t) => known.get(normalize(t)) || t);
  }
  return meta;
}

/**
 * Acerta a obra recém-analisada com o que já existe no acervo: série e editora com a mesma
 * grafia; "Almanaque do Riso 1983" sem série, mas com o nome de uma série do acervo, entra nela
 * (com a editora e o tipo das outras edições, se faltarem).
 */
function fitToCatalog(d, works = [], index = null) {
  const m = d.meta;
  if (!m.series && m.title) {
    const s = knownSeries(m.title, works, index);
    if (s) { m.series = s; d.sources.series = d.sources.title || 'filename'; }
  }
  const before = m.series;
  canonicalMeta(m, works, index);
  const series = m.series && (index ? index.series : seriesList(works)).find((x) => x.name === m.series);
  if (series) {
    if (!m.publisher && series.publisher) { m.publisher = series.publisher; d.sources.publisher = 'catalog'; }
    if (!d.sources.kind && series.kind && d.format && !['epub', 'mobi', 'azw3', 'fb2'].includes(d.format)) m.kind = series.kind;
    if (before !== m.series) d.notes.push(`Entrou na série "${m.series}", que já está no acervo.`);
    // Título igual à série: "Série nº X" já basta
    if (normalize(m.title) === normalize(before) || sortKey(m.title) === sortKey(m.series)) m.title = m.series;
  }
}

// Limites do catálogo (shared/schema.js). O que vem de dentro dos arquivos às vezes passa deles —
// um EPUB com a sinopse de 8 mil caracteres, 60 "autores", ano 0 — e a obra seria recusada.
const TEXT_MAX = { title: 300, originalTitle: 300, series: 200, number: 24, publisher: 160, language: 16, isbn: 20, category: 80, description: 5000 };

/** Corta um texto no limite, na última palavra inteira, com reticências. */
function clip(v, max) {
  const t = String(v ?? '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.8 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/**
 * Ajusta a obra aos limites do catálogo em vez de deixá-la ser recusada: textos cortados,
 * listas encurtadas, número fora da faixa vira vazio, link inválido sai.
 */
function fitLimits(w) {
  for (const [k, max] of Object.entries(TEXT_MAX)) if (typeof w[k] === 'string') w[k] = clip(w[k], max);
  const names = (v) => (Array.isArray(v) ? v : []).map((x) => clip(x, 160)).filter(Boolean).slice(0, 40);
  w.authors = names(w.authors); w.artists = names(w.artists); w.translators = names(w.translators);
  w.tags = (Array.isArray(w.tags) ? w.tags : []).map((x) => clip(x, 60)).filter(Boolean).slice(0, 20);
  const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
  w.volume = int(w.volume, 0, 9999); w.year = int(w.year, 1450, 2100); w.month = int(w.month, 1, 12);
  w.links = (Array.isArray(w.links) ? w.links : []).filter((u) => typeof u === 'string' && u.length <= 500 && /^https?:\/\/\S+$/i.test(u)).slice(0, 8);
  w.pages = Number.isInteger(w.pages) && w.pages > 0 ? w.pages : 0;
  return w;
}

/** Obra pronta para o catálogo a partir do rascunho (já dentro dos limites do catálogo). */
function workFromDraft(d) {
  const m = d.meta;
  return fitLimits({
    kind: m.kind, format: d.format, title: (m.title || m.series || d.name).trim(), originalTitle: m.originalTitle || '', series: m.series || '', number: m.number || '',
    volume: m.volume ?? null, authors: m.authors || [], artists: m.artists || [], translators: m.translators || [], publisher: m.publisher || '', year: m.year ?? null,
    month: m.month ?? null, language: m.language || '', isbn: m.isbn || '', category: m.category || '', tags: m.tags || [], description: m.description || '',
    rtl: !!m.rtl, pages: d.pages || 0, cover: null, file: null, links: m.links || [], sources: { ...d.sources }, sourceName: d.name, fingerprint: d.fingerprint || '',
  });
}

module.exports = { cleanMeta, knownSeries, canonicalMeta, catalogIndex, fitToCatalog, workFromDraft, fitLimits, TEXT_FIELDS, LIST_FIELDS };
