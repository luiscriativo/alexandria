// Consultas sobre o catálogo usadas pelas duas interfaces (sem require: também vira módulo ES
// para o renderer, por scripts/sync-shared.js).
'use strict';

// ── Textos e ordenação ───────────────────────────────────────────────────

/** Sem acento e em minúsculas: "Coração" → "coracao". */
function normalize(s) {
  const text = String(s ?? '');
  // Séries, editoras, autores e títulos se repetem milhares de vezes num acervo grande: o
  // resultado de cada texto curto fica guardado (tirar os acentos é o que mais pesa)
  if (text.length > 200) return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  let v = normalized.get(text);
  if (v === undefined) {
    if (normalized.size >= 200000) normalized.clear();
    v = text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    normalized.set(text, v);
  }
  return v;
}
const normalized = new Map();

// Comparadores prontos: localeCompare com opções monta um comparador novo a cada chamada, e a
// ordenação de um acervo de milhares de obras faz centenas de milhares de comparações
const NATURAL = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
const ALPHA = new Intl.Collator('pt-BR');

/**
 * Guarda o resultado de fn para esta lista/objeto. Só para onde a lista é TROCADA por outra a
 * cada mudança (a tela do Admin recebe um catálogo novo a cada aviso); onde ela é alterada no
 * lugar, o resultado ficaria velho.
 */
const kept = new WeakMap();
function cachedFor(obj, key, fn) {
  if (!obj || typeof obj !== 'object') return fn();
  let m = kept.get(obj);
  if (!m) { m = new Map(); kept.set(obj, m); }
  if (!m.has(key)) m.set(key, fn());
  return m.get(key);
}

/** Ordenação alfabética que ignora artigos ("O Fantasma" fica no F). */
function sortKey(title) {
  return normalize(title).replace(/^(o|a|os|as|um|uma|the|el|la|los|las|le|les)\s+/, '');
}

/** Ordenação natural: "nº 2" antes de "nº 10". */
function naturalCompare(a, b) {
  if (a === b) return 0;
  return NATURAL.compare(String(a ?? ''), String(b ?? ''));
}

const KIND_LABEL = { comic: 'HQ', manga: 'Mangá', book: 'Livro', magazine: 'Revista' };
const KIND_PLURAL = { comic: 'HQs', manga: 'Mangás', book: 'Livros', magazine: 'Revistas' };
const KIND_CODE = { comic: 'HQ', manga: 'MG', book: 'LV', magazine: 'RV' };

/** "Tex nº 12" / "Vol. 3" / "" — a posição da obra na série. */
function numberLabel(work) {
  const parts = [];
  if (work?.volume != null && work.volume !== '') parts.push(`Vol. ${work.volume}`);
  if (work?.number) parts.push(/^\d/.test(work.number) ? `nº ${work.number}` : work.number);
  return parts.join(' · ');
}

/** Título para mostrar: o título, ou "Série nº X" quando o título é só a série. */
function displayTitle(work) {
  if (!work) return '';
  const t = String(work.title || '').trim();
  if (work.series && normalize(t) === normalize(work.series) && work.number) return `${work.series} ${numberLabel(work)}`;
  return t || work.series || 'Sem título';
}

/** Linha curta embaixo do título: série e número, ou autoria. */
function subtitleOf(work) {
  if (!work) return '';
  // Título diferente da série: "Tex nº 12"; senão (o título já diz a série) autoria e ano
  if (work.series && !normalize(displayTitle(work)).startsWith(normalize(work.series))) return [work.series, numberLabel(work)].filter(Boolean).join(' ');
  return [(work.authors || [])[0] || work.publisher, work.year].filter(Boolean).join(' · ');
}

const isAvailable = (work) => !!work?.file;

// ── Números ──────────────────────────────────────────────────────────────

function catalogStats(catalog) {
  const works = catalog?.works || [];
  const s = { works: works.length, comics: 0, books: 0, manga: 0, magazines: 0, series: 0, pages: 0, bytes: 0, pending: 0, publishers: 0, authors: 0 };
  for (const w of works) {
    if (w.kind === 'comic') s.comics++;
    else if (w.kind === 'book') s.books++;
    else if (w.kind === 'manga') s.manga++;
    else if (w.kind === 'magazine') s.magazines++;
    s.pages += w.pages || 0;
    s.bytes += w.file?.size || 0;
    if (!w.file) s.pending++;
  }
  s.series = seriesList(works).length;
  s.publishers = publishers(works).length;
  s.authors = people(works).length;
  return s;
}

/**
 * Código de arquivo de cada obra ("HQ-1987-0042"): tipo, ano da obra (ou de cadastro) e a
 * ordem de cadastro no acervo. Estável enquanto a obra existir.
 */
function catalogCodes(works) {
  const sorted = [...(works || [])].sort((a, b) => (Date.parse(a.addedAt) || 0) - (Date.parse(b.addedAt) || 0) || String(a.id).localeCompare(String(b.id)));
  const out = new Map();
  sorted.forEach((w, i) => {
    const year = w.year || new Date(w.addedAt || Date.now()).getFullYear();
    out.set(w.id, `${KIND_CODE[w.kind] || 'OB'}-${year}-${String(i + 1).padStart(4, '0')}`);
  });
  return out;
}

/** Mensagens do canal usadas pelo catálogo (capas e arquivos). */
function referencedMessageIds(catalogOrWorks) {
  const works = Array.isArray(catalogOrWorks) ? catalogOrWorks : (catalogOrWorks?.works || []);
  const ids = new Set();
  for (const w of works) {
    if (w.cover) ids.add(w.cover.messageId);
    if (w.coverOriginal) ids.add(w.coverOriginal.messageId);
    if (w.file) ids.add(w.file.messageId);
    for (const a of w.alternates || []) ids.add(a.messageId);
  }
  return ids;
}

// ── Séries ───────────────────────────────────────────────────────────────

/** Ordem dentro de uma série: volume, número (natural), ano, título. */
function compareInSeries(a, b) {
  return (a.volume ?? 0) - (b.volume ?? 0)
    || naturalCompare(a.number || '', b.number || '')
    || (a.year ?? 0) - (b.year ?? 0)
    || (a.month ?? 0) - (b.month ?? 0)
    || naturalCompare(a.title, b.title);
}

/** Séries do acervo: [{ key, name, works (em ordem), count, cover, publisher, kind, years }]. */
function seriesList(works) {
  const byKey = new Map();
  for (const w of works || []) {
    const name = String(w.series || '').trim();
    if (!name) continue;
    const key = normalize(name);
    if (!byKey.has(key)) byKey.set(key, { key, name, works: [] });
    byKey.get(key).works.push(w);
  }
  return [...byKey.values()].map((s) => {
    s.works.sort(compareInSeries);
    const years = s.works.map((w) => w.year).filter(Boolean);
    const kinds = new Map();
    for (const w of s.works) kinds.set(w.kind, (kinds.get(w.kind) || 0) + 1);
    return {
      ...s,
      count: s.works.length,
      cover: (s.works.find((w) => w.cover) || {}).cover || null,
      coverWork: s.works.find((w) => w.cover) || s.works[0],
      publisher: mostCommon(s.works.map((w) => w.publisher)),
      kind: [...kinds.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'comic',
      years: years.length ? [Math.min(...years), Math.max(...years)] : null,
      lastAdded: Math.max(...s.works.map((w) => Date.parse(w.addedAt) || 0)),
    };
  }).map((s) => ({ s, k: sortKey(s.name) })).sort((a, b) => ALPHA.compare(a.k, b.k)).map((x) => x.s);
}

function mostCommon(list) {
  const m = new Map();
  for (const v of list) { const t = String(v || '').trim(); if (t) m.set(t, (m.get(t) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

function findSeries(works, nameOrKey) {
  const k = normalize(nameOrKey);
  return seriesList(works).find((s) => s.key === k) || null;
}

/** Obra seguinte (ou anterior, step = -1) da mesma série. */
function seriesNeighbor(works, work, step = 1) {
  if (!work?.series) return null;
  const s = findSeries(works, work.series);
  if (!s) return null;
  const i = s.works.findIndex((w) => w.id === work.id);
  return i >= 0 ? s.works[i + step] || null : null;
}

/**
 * Como uma série entra nos favoritos: "serie:tex". As obras entram com o próprio id, e os dois
 * ficam na mesma lista (favorites[chave] = { updatedAt }). Um app mais antigo só não mostra as séries.
 */
const seriesFavKey = (nameOrKey) => `serie:${normalize(nameOrKey)}`;

/** Onde a pessoa está numa série: 'unread' (nada começado), 'reading' ou 'finished' (tudo lido). */
function seriesState(s, progress) {
  let done = 0;
  let touched = 0;
  for (const w of s?.works || []) {
    const st = readingState(progress?.[w.id]);
    if (st === 'finished') done++;
    if (st !== 'unread') touched++;
  }
  if (done && done === s.works.length) return 'finished';
  return touched ? 'reading' : 'unread';
}

/**
 * Filtra as séries (as de seriesList). f: { kind, category, publisher, decade, status }.
 * O tipo é o da série; gênero, editora e década valem quando alguma edição dela combina com
 * todos os escolhidos; status é o de seriesState (precisa de progress).
 */
function filterSeries(list, f = {}, progress = null) {
  const inWorks = { category: f.category, publisher: f.publisher, decade: f.decade };
  const byWorks = !!(f.category || f.publisher || f.decade);
  return (list || []).filter((s) => {
    if (f.kind && (f.kind === 'comic' ? !['comic', 'manga'].includes(s.kind) : s.kind !== f.kind)) return false;
    if (byWorks && !filterWorks(s.works, inWorks).length) return false;
    if (f.status && seriesState(s, progress) !== f.status) return false;
    return true;
  });
}

const SERIES_SORTS = {
  name: null, // a ordem em que seriesList já entrega
  recent: (a, b) => b.lastAdded - a.lastAdded,
  count: (a, b) => b.count - a.count,
  year: (a, b) => (a.years?.[0] ?? 9999) - (b.years?.[0] ?? 9999),
};

/** Ordena as séries: 'name' (A–Z), 'recent' (com edição mais nova primeiro), 'count' (mais edições) ou 'year'. */
function sortSeries(list, mode = 'name') {
  const by = SERIES_SORTS[mode];
  return by ? [...(list || [])].sort(by) : [...(list || [])];
}

/** As facetas da página de séries: em quantas séries cada gênero, editora e década aparece. */
const seriesFacets = (list) => ({
  categories: facet(list, (s) => s.works.map((w) => w.category)),
  publishers: facet(list, (s) => s.works.map((w) => w.publisher)),
  decades: facet(list, (s) => s.works.map((w) => (w.year ? `${Math.floor(w.year / 10) * 10}` : ''))).sort((a, b) => Number(a.name) - Number(b.name)),
});

// ── Busca, facetas e filtros ─────────────────────────────────────────────

function haystack(w) {
  return normalize([w.title, w.originalTitle, w.series, w.number && `n${w.number} #${w.number} ${w.number}`, ...(w.authors || []), ...(w.artists || []), ...(w.translators || []),
    w.publisher, w.year, w.category, w.isbn, w.format, KIND_LABEL[w.kind], ...(w.tags || [])].filter(Boolean).join(' '));
}

/** Busca por título, série, autores, editora, ano, gênero, ISBN e tags — todas as palavras precisam aparecer. */
function searchWorks(works, query) {
  const q = normalize(query).replace(/[º°]/g, '').replace(/#/g, ' ');
  if (!q) return works;
  const words = q.split(/\s+/).filter(Boolean);
  return works.filter((w) => { const hay = haystack(w); return words.every((x) => hay.includes(x)); });
}

/** Contagem por valor (grafias diferentes do mesmo nome viram uma só), os mais comuns primeiro. */
function facet(works, pick) {
  const byKey = new Map();
  for (const w of works || []) {
    const seen = new Set();
    for (const v of [].concat(pick(w) || [])) {
      const name = String(v || '').trim().replace(/^#/, '');
      const k = normalize(name);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const cur = byKey.get(k);
      if (cur) cur.count++; else byKey.set(k, { name, count: 1 });
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || ALPHA.compare(a.name, b.name));
}

const categories = (works) => facet(works, (w) => w.category);
const tagsOf = (works) => facet(works, (w) => w.tags);
const publishers = (works) => facet(works, (w) => w.publisher);
const people = (works) => facet(works, (w) => [...(w.authors || []), ...(w.artists || [])]);
const languages = (works) => facet(works, (w) => w.language);
const decades = (works) => facet(works, (w) => (w.year ? `${Math.floor(w.year / 10) * 10}` : '')).sort((a, b) => Number(a.name) - Number(b.name));

const same = (a, b) => normalize(a) === normalize(b);

/**
 * Filtra as obras. f: { kind, category, tags[], publisher, person, language, decade, series,
 * status ('unread'|'reading'|'finished'), availableOnly } — progress é necessário para status.
 */
function filterWorks(works, f = {}, progress = null) {
  const want = (f.tags || []).map((t) => normalize(String(t).replace(/^#/, ''))).filter(Boolean);
  return (works || []).filter((w) => {
    if (f.kind && (f.kind === 'comic' ? !['comic', 'manga'].includes(w.kind) : w.kind !== f.kind)) return false;
    if (f.category && !same(w.category, f.category)) return false;
    if (f.publisher && !same(w.publisher, f.publisher)) return false;
    if (f.series && !same(w.series, f.series)) return false;
    if (f.language && !same(w.language, f.language)) return false;
    if (f.decade && !(w.year && Math.floor(w.year / 10) * 10 === Number(f.decade))) return false;
    if (f.person && ![...(w.authors || []), ...(w.artists || [])].some((p) => same(p, f.person))) return false;
    if (want.length) {
      const have = new Set((w.tags || []).map((t) => normalize(String(t).replace(/^#/, ''))));
      if (!want.every((t) => have.has(t))) return false;
    }
    if (f.availableOnly && !w.file) return false;
    if (f.status && readingState(progress?.[w.id]) !== f.status) return false;
    return true;
  });
}

const SORTS = {
  recent: (a, b) => (Date.parse(b.addedAt) || 0) - (Date.parse(a.addedAt) || 0),
  title: (a, b) => sortKey(displayTitle(a)).localeCompare(sortKey(displayTitle(b)), 'pt-BR', { numeric: true }),
  year: (a, b) => (a.year ?? 9999) - (b.year ?? 9999) || compareInSeries(a, b),
  series: (a, b) => sortKey(a.series || displayTitle(a)).localeCompare(sortKey(b.series || displayTitle(b)), 'pt-BR') || compareInSeries(a, b),
};

function sortWorks(works, mode = 'recent') {
  return [...(works || [])].sort(SORTS[mode] || SORTS.recent);
}

// ── Progresso de leitura ─────────────────────────────────────────────────
// progress[workId] = { fraction (0..1), page, pages, cfi, finished, startedAt, updatedAt }

/** Considera lida quando chega à última página (ou a 98% de um livro de texto corrido). */
function isFinishedReading({ fraction = 0, page = null, pages = 0 } = {}) {
  if (pages > 1 && page != null) return page >= pages - 1;
  return fraction >= 0.98;
}

function applyReadProgress(prev, { fraction, page, pages, cfi, label }, now = Date.now()) {
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  const finished = isFinishedReading({ fraction: f, page, pages });
  return {
    fraction: f,
    page: page == null ? prev?.page ?? null : Math.max(0, Math.floor(page)),
    pages: pages || prev?.pages || 0,
    cfi: cfi ?? prev?.cfi ?? null,
    label: label ?? prev?.label ?? '',
    finished: finished || !!prev?.finished,
    startedAt: prev?.startedAt || now,
    updatedAt: now,
  };
}

/** 'unread' | 'reading' | 'finished' */
function readingState(entry) {
  if (!entry) return 'unread';
  if (entry.finished) return 'finished';
  return entry.fraction > 0 || entry.page > 0 || entry.cfi ? 'reading' : 'unread';
}

/** "Continuar lendo": obras começadas e não terminadas, as mais recentes primeiro. */
function continueReading(catalog, progress, limit = 10) {
  const out = [];
  for (const w of catalog?.works || []) {
    const p = progress?.[w.id];
    if (!p || p.finished || readingState(p) !== 'reading' || !w.file) continue;
    out.push({ work: w, progress: p, at: p.updatedAt || 0 });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Próximas da série: obras lidas cuja seguinte na série ainda não foi começada. */
function nextUp(catalog, progress, limit = 10) {
  const works = catalog?.works || [];
  const out = [];
  const seen = new Set();
  const finished = works.filter((w) => progress?.[w.id]?.finished && w.series)
    .sort((a, b) => (progress[b.id].updatedAt || 0) - (progress[a.id].updatedAt || 0));
  for (const w of finished) {
    const n = seriesNeighbor(works, w, 1);
    if (!n || !n.file || seen.has(n.id) || readingState(progress?.[n.id]) !== 'unread') continue;
    seen.add(n.id);
    out.push({ work: n, after: w });
  }
  return out.slice(0, limit);
}

/** Resumo de leitura (para o painel). */
function readingStats(catalog, progress, now = Date.now()) {
  const works = catalog?.works || [];
  const weekAgo = now - 7 * 24 * 3600 * 1000;
  let reading = 0;
  let finished = 0;
  let weekFinished = 0;
  let weekTouched = 0;
  for (const w of works) {
    const p = progress?.[w.id];
    const st = readingState(p);
    if (st === 'reading') reading++;
    if (st === 'finished') { finished++; if ((p.updatedAt || 0) >= weekAgo) weekFinished++; }
    if (p && (p.updatedAt || 0) >= weekAgo) weekTouched++;
  }
  return { reading, finished, weekFinished, weekTouched, unread: works.length - reading - finished };
}

/** Obras abertas por dia nos últimos 7 dias (para o gráfico de barras do painel). */
function weekActivity(progress, now = Date.now()) {
  const days = [];
  const d0 = new Date(now);
  d0.setHours(0, 0, 0, 0);
  for (let i = 6; i >= 0; i--) days.push({ start: d0.getTime() - i * 86400000, count: 0 });
  for (const p of Object.values(progress || {})) {
    for (const t of [].concat(p?.days || [], p?.updatedAt || [])) {
      const day = days.find((d) => t >= d.start && t < d.start + 86400000);
      if (day) day.count++;
    }
  }
  return days;
}

module.exports = {
  normalize, sortKey, naturalCompare, KIND_LABEL, KIND_PLURAL, KIND_CODE, numberLabel, displayTitle, subtitleOf, isAvailable,
  catalogStats, catalogCodes, referencedMessageIds,
  compareInSeries, seriesList, findSeries, seriesNeighbor, seriesFavKey, seriesState, filterSeries, sortSeries, seriesFacets,
  cachedFor, searchWorks, facet, categories, tagsOf, publishers, people, languages, decades, filterWorks, SORTS, sortWorks,
  isFinishedReading, applyReadProgress, readingState, continueReading, nextUp, readingStats, weekActivity,
};
