// Metadados das obras: o que dá para tirar do nome do arquivo, do que vem dentro dele
// (ComicInfo.xml das HQs, OPF do EPUB, FB2, cabeçalho EXTH do MOBI, informações do PDF) e
// das bases públicas de livros (Google Books e Open Library, sem chave).
//
// Tudo aqui é só texto → dados; nada lê disco nem abre janela (fácil de testar).
'use strict';

// ── Textos ───────────────────────────────────────────────────────────────

const SMALL = new Set(['a', 'o', 'as', 'os', 'e', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas', 'um', 'uma', 'por', 'para', 'com', 'ao', 'à', 'of', 'the', 'and', 'in', 'on', 'to', 'y', 'del', 'la', 'el', 'les', 'le', 'des', 'du', 'et']);
const ROMAN = /^(?=[ivxlcdm]+$)m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;

/** "o GUARANI" → "O Guarani"; mantém siglas e números romanos ("Tex", "HQ", "Vol. III"). */
function titleCase(s) {
  const words = String(s || '').trim().split(/\s+/).filter(Boolean);
  return words.map((w, i) => {
    if (ROMAN.test(w) && w.length > 1) return w.toUpperCase();
    const lower = w.toLocaleLowerCase('pt-BR');
    if (i > 0 && SMALL.has(lower)) return lower;
    return lower.charAt(0).toLocaleUpperCase('pt-BR') + lower.slice(1);
  }).join(' ');
}

/** Só corrige a caixa quando o texto está todo em minúsculas ou todo em maiúsculas. */
function fixCase(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  // Só as letras que têm maiúscula e minúscula. (Sem \p{L}: o Node embutido no app de Android não
  // tem o suporte a idiomas, e uma expressão com \p{…} impede o arquivo inteiro de carregar.)
  const letters = [...t].filter((c) => c.toLowerCase() !== c.toUpperCase()).join('');
  if (letters && (letters === letters.toLowerCase() || (letters === letters.toUpperCase() && letters.length > 3))) return titleCase(t);
  return t;
}

const decodeEntities = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&');

/** HTML/texto de sinopse → texto simples com parágrafos. */
function plainText(html) {
  let s = String(html || '');
  // HTML guardado como texto escapado (comum no OPF): "&lt;p&gt;…" vira tags de verdade antes de limpar
  if (/&lt;\/?[a-z]/i.test(s)) s = decodeEntities(s);
  return decodeEntities(s
    .replace(/<\s*(br|\/p|\/div|\/li|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const splitNames = (s) => String(s || '').split(/\s*[,;&]\s*|\s+e\s+|\s+and\s+/).map((x) => x.trim()).filter(Boolean);
const uniq = (list) => { const seen = new Set(); return list.filter((x) => { const k = String(x).toLowerCase(); if (!x || seen.has(k)) return false; seen.add(k); return true; }); };
const yearOf = (s) => { const m = /\b(1[4-9]\d\d|20\d\d|2100)\b/.exec(String(s || '')); return m ? Number(m[1]) : null; };
const cleanIsbn = (s) => { const d = String(s || '').replace(/[^0-9xX]/g, '').toUpperCase(); return d.length === 10 || d.length === 13 ? d : ''; };

// ── Nome do arquivo ──────────────────────────────────────────────────────

const NOISE = /\b(c2c|digital|scan(?:eado|ned)?|ocr|hq|cbr|cbz|pdf|epub|mobi|retail|repack|hd|fixed|completo|complete|edit(?:ado|ed)?|br|pt-?br|ptbr)\b/gi;

/**
 * O que o nome do arquivo diz: { series, number, volume, year, title, authors }.
 * "Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz" → série "Patrulha Estelar", nº "4", 1979.
 * "Cavaleiro.de.Prata.n10.[CRG].cbr" → série "Cavaleiro de Prata", nº "10".
 * "alencar - o guarani.epub" (livro) → autor "Alencar", título "O Guarani".
 */
function parseFileName(fileName, { book = false } = {}) {
  let s = String(fileName || '').replace(/\.[a-z0-9]{2,4}$/i, '');
  const out = { series: '', number: '', volume: null, year: null, title: '', authors: [] };
  // Ano entre parênteses (antes de tirar os grupos)
  const py = /[([](1[89]\d\d|20\d\d)[)\]]/.exec(s);
  if (py) out.year = Number(py[1]);
  // Grupos entre colchetes/parênteses/chaves: quem escaneou, qualidade, ano
  s = s.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ');
  // Pontos e sublinhados como espaço (quando o nome não tem espaços de verdade)
  if (!/\s/.test(s.trim()) || /[._]\S+[._]/.test(s)) s = s.replace(/[._]+/g, ' ');
  s = s.replace(NOISE, ' ').replace(/\s+/g, ' ').trim();
  if (!out.year) {
    const y = /(?:^|\s)(19[3-9]\d|20[0-4]\d)(?=\s|$)/.exec(s);
    // Ano solto no fim ("Almanaque do Riso 1983") — mas não se for o único número
    if (y && /\D/.test(s.replace(y[1], '').trim())) { out.year = Number(y[1]); s = (s.slice(0, y.index) + s.slice(y.index + y[0].length)).trim(); }
  }
  // Volume: "Vol. 3", "v03", "Volume 2", "Tomo 1", "Livro 2"
  const vm = /(?:^|\s)(?:vol(?:ume)?\.?|v|tomo|t\.)\s*0*(\d{1,4})\b/i.exec(s);
  if (vm) { out.volume = Number(vm[1]); s = (s.slice(0, vm.index) + s.slice(vm.index + vm[0].length)).trim(); }
  if (book && / - /.test(s) && !out.volume) {
    const [left, ...rest] = s.split(' - ');
    out.authors = splitNames(fixCase(left));
    out.title = fixCase(rest.join(' - '));
    return out;
  }
  // Capítulo (mangás): "Cap. 12", "Capítulo 12", "Ch 12", "c012", também colado num traço
  // ("Vol.01-Cap.03"); "cap 101 ao 110" fica com o primeiro. O que vem depois é o título do capítulo.
  const cm = /(?:^|[\s\-–])(?:cap(?:[ií]tulo)?\.?|ch(?:apter)?\.?|c(?=\d))\s*0*(\d{1,5}[a-z]?)\b(?:\s*(?:ao?|até|-|–)\s*\d{1,5}\b)?/i.exec(s);
  // Número: "nº 10", "n10", "#10", "No. 10", "Edição 10", "Ed 10" ou o último número solto
  const nm = cm || /(?:^|\s)(?:n[º°o]?\.?|#|no\.|num\.?|número|numero|edição|edicao|ed\.?)\s*0*(\d{1,5}[a-z]?)\b/i.exec(s) || /(?:^|\s)0*(\d{1,4}[a-z]?)(?=\s*(?:-\s|$))/i.exec(s);
  let rest = s;
  if (nm) {
    out.number = nm[1].toUpperCase();
    if (cm) {
      const before = s.slice(0, nm.index).replace(/[-–\s]+$/, '');
      const after = s.slice(nm.index + nm[0].length).replace(/^[-–:\s]+/, '');
      rest = before && after ? `${before} - ${after}` : `${before} ${after}`.trim();
    } else rest = `${s.slice(0, nm.index)} ${s.slice(nm.index + nm[0].length)}`.trim();
  }
  const [series, ...title] = rest.split(/\s+-\s+|\s*:\s+/);
  if (out.number || out.volume) {
    out.series = fixCase(series.replace(/[-\s]+$/, ''));
    out.title = fixCase(title.join(' - '));
  } else {
    out.title = fixCase(rest);
  }
  return out;
}

// ── XML simples (sem dependências) ───────────────────────────────────────

/** Texto da primeira tag `name` (ignora namespace: "dc:title" ou "title"). */
function tag(xml, name, { all = false } = {}) {
  const local = name.replace(/^.*:/, '');
  const re = new RegExp(`<(?:[\\w-]+:)?${local}\\b([^>]*)>([\\s\\S]*?)</(?:[\\w-]+:)?${local}>`, 'gi');
  const out = [];
  for (const m of String(xml || '').matchAll(re)) {
    out.push({ attrs: attrsOf(m[1]), text: decodeEntities(m[2].replace(/<[^>]+>/g, (t) => (all === 'raw' ? t : ''))).trim(), raw: m[2] });
    if (!all) break;
  }
  return all ? out : out[0] || null;
}

function attrsOf(s) {
  const a = {};
  for (const m of String(s || '').matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) a[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4]);
  return a;
}

/** Tags vazias com atributos (<meta name="cover" content="x"/>, <item .../>). */
function emptyTags(xml, name) {
  const local = name.replace(/^.*:/, '');
  const re = new RegExp(`<(?:[\\w-]+:)?${local}\\b([^>]*?)/?>`, 'gi');
  return [...String(xml || '').matchAll(re)].map((m) => attrsOf(m[1]));
}

// ── ComicInfo.xml (padrão do ComicRack) ──────────────────────────────────

function parseComicInfo(xml) {
  const t = (n) => tag(xml, n)?.text || '';
  const num = (n) => { const v = Number(t(n)); return Number.isFinite(v) && v > 0 ? v : null; };
  const people = (...names) => uniq(names.flatMap((n) => splitNames(t(n))));
  const manga = /^yes/i.test(t('Manga'));
  const out = {
    title: t('Title'),
    series: t('Series'),
    number: t('Number').replace(/^0+(?=\d)/, ''),
    volume: num('Volume'),
    year: num('Year'),
    month: num('Month'),
    authors: people('Writer'),
    artists: people('Penciller', 'Inker', 'Colorist', 'CoverArtist', 'Letterer'),
    translators: people('Translator'),
    publisher: t('Publisher') || t('Imprint'),
    category: splitNames(t('Genre'))[0] || '',
    tags: uniq(splitNames(t('Tags')).map((x) => x.toLowerCase())).slice(0, 12),
    description: plainText(t('Summary')),
    language: t('LanguageISO').toLowerCase().slice(0, 2),
    pages: num('PageCount') || 0,
    links: splitNames(t('Web')).filter((u) => /^https?:\/\//.test(u)),
    rtl: /righttoleft/i.test(t('Manga')),
    manga,
  };
  if (out.year && (out.year < 1450 || out.year > 2100)) out.year = null;
  if (out.month && (out.month < 1 || out.month > 12)) out.month = null;
  return out;
}

// ── EPUB (OPF) ───────────────────────────────────────────────────────────

/** Caminho do .opf dentro do EPUB (META-INF/container.xml). */
function opfPathFromContainer(xml) {
  return emptyTags(xml, 'rootfile').map((a) => a['full-path']).find(Boolean) || null;
}

/** Metadados do OPF e o caminho da capa (relativo ao OPF). */
function parseOpf(xml) {
  const meta = tag(xml, 'metadata', { all: 'raw' })?.[0]?.raw || xml;
  const creators = tag(meta, 'dc:creator', { all: true }) || [];
  const roleOf = (c) => (c.attrs['opf:role'] || c.attrs.role || '').toLowerCase();
  // EPUB 3: <meta refines="#id" property="role">aut</meta>
  const refined = {};
  for (const m of tag(meta, 'meta', { all: true }) || []) {
    if (m.attrs.refines && m.attrs.property === 'role') refined[m.attrs.refines.replace(/^#/, '')] = m.text.toLowerCase();
  }
  const byRole = (roles) => creators.filter((c) => roles.includes(roleOf(c) || refined[c.attrs.id] || 'aut')).map((c) => c.text);
  const ids = (tag(meta, 'dc:identifier', { all: true }) || []).map((x) => x.text);
  const isbn = ids.map((x) => cleanIsbn(x.replace(/^urn:isbn:/i, ''))).find(Boolean) || '';
  const metas = emptyTags(meta, 'meta');
  const metaContent = (name) => metas.find((m) => m.name === name)?.content || '';
  // Série: calibre:series ou belongs-to-collection (EPUB 3)
  let series = metaContent('calibre:series');
  let number = metaContent('calibre:series_index');
  const coll = (tag(meta, 'meta', { all: true }) || []).find((m) => m.attrs.property === 'belongs-to-collection');
  if (!series && coll) {
    series = coll.text;
    const pos = (tag(meta, 'meta', { all: true }) || []).find((m) => m.attrs.property === 'group-position' && m.attrs.refines === `#${coll.attrs.id}`);
    if (pos) number = pos.text;
  }
  if (number) number = String(Number(number) % 1 === 0 ? Number(number) : number);

  // Capa: <meta name="cover" content="id"> → item; ou item properties="cover-image"
  const items = emptyTags(xml, 'item');
  const coverId = metaContent('cover');
  const cover = items.find((i) => /\bcover-image\b/.test(i.properties || ''))
    || (coverId && items.find((i) => i.id === coverId && /^image\//.test(i['media-type'] || '')))
    || items.find((i) => /^image\//.test(i['media-type'] || '') && /cover|capa/i.test(`${i.id} ${i.href}`));

  const date = tag(meta, 'dc:date')?.text || '';
  return {
    title: tag(meta, 'dc:title')?.text || '',
    authors: uniq(byRole(['aut', 'author', 'wri'])),
    artists: uniq(byRole(['ill', 'art', 'pbl-ill', 'cov'])),
    translators: uniq(byRole(['trl', 'tra'])),
    publisher: tag(meta, 'dc:publisher')?.text || '',
    year: yearOf(date),
    language: (tag(meta, 'dc:language')?.text || '').toLowerCase().slice(0, 2),
    description: plainText(tag(meta, 'dc:description')?.text ? tag(meta, 'dc:description').raw : ''),
    isbn,
    tags: uniq((tag(meta, 'dc:subject', { all: true }) || []).map((x) => x.text.toLowerCase()).filter((x) => x.length < 40)).slice(0, 12),
    series,
    number,
    coverHref: cover?.href ? decodeURIComponent(cover.href) : null,
  };
}

/**
 * O esqueleto de um OPF: os itens do manifesto ({ id, href, type, properties }) e a ordem de
 * leitura (spine, como lista de href). Serve para achar a capa quando o EPUB não a marca.
 */
function opfStructure(xml) {
  const items = emptyTags(xml, 'item').filter((i) => i.href).map((i) => ({ id: i.id || '', href: decodeURIComponent(i.href), type: (i['media-type'] || '').toLowerCase(), properties: i.properties || '' }));
  const byId = new Map(items.map((i) => [i.id, i]));
  const spine = emptyTags(xml, 'itemref').map((r) => byId.get(r.idref)?.href).filter(Boolean);
  return { items, spine };
}

/** Imagens citadas num capítulo (XHTML/SVG), na ordem em que aparecem: <img src>, <image href>. */
function imageRefs(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<(?:[\w-]+:)?(?:img|image)(\s[^>]*)?>/gi)) {
    const a = attrsOf(m[1]);
    const ref = a.src || a['xlink:href'] || a.href;
    if (ref && !/^(data:|https?:)/i.test(ref)) out.push(decodeURIComponent(ref.split('#')[0]));
  }
  return out;
}

// ── FB2 ──────────────────────────────────────────────────────────────────

function parseFb2(xml) {
  const ti = tag(xml, 'title-info', { all: 'raw' })?.[0]?.raw || '';
  const pi = tag(xml, 'publish-info', { all: 'raw' })?.[0]?.raw || '';
  const names = (raw, t) => (tag(raw, t, { all: 'raw' }) || []).map((a) => [tag(a.raw, 'first-name')?.text, tag(a.raw, 'middle-name')?.text, tag(a.raw, 'last-name')?.text].filter(Boolean).join(' ')).filter(Boolean);
  const seq = emptyTags(ti, 'sequence')[0];
  const coverRef = (emptyTags(tag(ti, 'coverpage', { all: 'raw' })?.[0]?.raw || '', 'image')[0] || {});
  const href = (coverRef['l:href'] || coverRef['xlink:href'] || coverRef.href || '').replace(/^#/, '');
  let coverBase64 = null;
  if (href) {
    const bin = (tag(xml, 'binary', { all: 'raw' }) || []).find((b) => b.attrs.id === href);
    if (bin) coverBase64 = bin.raw.replace(/\s+/g, '');
  }
  return {
    title: tag(ti, 'book-title')?.text || '',
    authors: uniq(names(ti, 'author')),
    translators: uniq(names(ti, 'translator')),
    language: (tag(ti, 'lang')?.text || '').toLowerCase().slice(0, 2),
    description: plainText(tag(ti, 'annotation', { all: 'raw' })?.[0]?.raw || ''),
    tags: uniq((tag(ti, 'genre', { all: true }) || []).map((g) => g.text.replace(/_/g, ' ').toLowerCase())).slice(0, 8),
    year: yearOf(tag(pi, 'year')?.text) || yearOf(tag(ti, 'date')?.text),
    publisher: tag(pi, 'publisher')?.text || '',
    isbn: cleanIsbn(tag(pi, 'isbn')?.text),
    series: seq?.name || '',
    number: seq?.number || '',
    coverBase64,
  };
}

// ── MOBI / AZW3 (cabeçalho EXTH) ─────────────────────────────────────────

/**
 * Metadados de um MOBI/AZW3 a partir do começo do arquivo (alguns KB bastam). Devolve
 * também coverRecord (índice do registro PalmDB da capa) quando o EXTH informa.
 */
function parseMobi(buf) {
  const out = { title: '', authors: [], publisher: '', description: '', isbn: '', year: null, language: '', tags: [], coverRecord: null, records: [] };
  if (!Buffer.isBuffer(buf) || buf.length < 100) return out;
  const n = buf.readUInt16BE(76);
  for (let i = 0; i < n && 78 + i * 8 + 4 <= buf.length; i++) out.records.push(buf.readUInt32BE(78 + i * 8));
  const r0 = out.records[0];
  if (r0 == null || r0 + 132 > buf.length || buf.toString('latin1', r0 + 16, r0 + 20) !== 'MOBI') {
    out.title = buf.toString('latin1', 0, 32).replace(/\0.*$/, '').replace(/_/g, ' ');
    return out;
  }
  const mobi = r0 + 16;
  const headerLen = buf.readUInt32BE(mobi + 4);
  const encoding = buf.readUInt32BE(mobi + 12) === 65001 ? 'utf8' : 'latin1';
  const firstImage = buf.readUInt32BE(mobi + 92);
  const nameOff = buf.readUInt32BE(r0 + 84);
  const nameLen = buf.readUInt32BE(r0 + 88);
  if (r0 + nameOff + nameLen <= buf.length) out.title = buf.toString(encoding, r0 + nameOff, r0 + nameOff + nameLen);
  const hasExth = buf.readUInt32BE(mobi + 112) & 0x40;
  const exth = mobi + headerLen;
  if (hasExth && exth + 12 <= buf.length && buf.toString('latin1', exth, exth + 4) === 'EXTH') {
    const count = buf.readUInt32BE(exth + 8);
    let p = exth + 12;
    for (let i = 0; i < count && p + 8 <= buf.length; i++) {
      const type = buf.readUInt32BE(p);
      const len = buf.readUInt32BE(p + 4);
      if (len < 8 || p + len > buf.length) break;
      const data = buf.subarray(p + 8, p + len);
      const str = () => data.toString(encoding).replace(/\0+$/, '').trim();
      if (type === 100) out.authors.push(...splitNames(str()));
      else if (type === 101) out.publisher = str();
      else if (type === 103) out.description = plainText(str());
      else if (type === 104) out.isbn = cleanIsbn(str());
      else if (type === 105) out.tags.push(str().toLowerCase());
      else if (type === 106) out.year = yearOf(str());
      else if (type === 503) out.title = str();
      else if (type === 524) out.language = str().toLowerCase().slice(0, 2);
      else if (type === 201 && data.length >= 4 && firstImage !== 0xffffffff) out.coverRecord = firstImage + data.readUInt32BE(0);
      p += len;
    }
  }
  out.authors = uniq(out.authors);
  out.tags = uniq(out.tags).slice(0, 8);
  return out;
}

// ── Informações do PDF ───────────────────────────────────────────────────

/** Info do PDF (do pdf.js) → campos. Títulos genéricos ("Microsoft Word - doc1") são ignorados. */
function fromPdfInfo(info = {}) {
  const bad = /^(untitled|sem título|microsoft word|documento|document|scan|img|image|\d+)\b|\.(docx?|pdf|indd|tmp)$/i;
  const title = String(info.Title || '').trim();
  const author = String(info.Author || '').trim();
  return {
    title: title && !bad.test(title) ? title : '',
    authors: author && !/^(admin|user|usuario|usuário|owner|unknown)$/i.test(author) ? splitNames(author) : [],
    tags: uniq(splitNames(String(info.Keywords || '')).map((x) => x.toLowerCase())).slice(0, 8),
    description: String(info.Subject || '').trim().length > 30 ? String(info.Subject).trim() : '',
  };
}

// ── Juntar fontes ────────────────────────────────────────────────────────

const FIELDS = ['title', 'originalTitle', 'series', 'number', 'volume', 'authors', 'artists', 'translators', 'publisher', 'year', 'month', 'language', 'isbn', 'category', 'tags', 'description', 'rtl', 'links'];
const empty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length) || v === false;

/**
 * Aplica `data` (de uma fonte) em `meta`, sem apagar o que já existe — a não ser que
 * `override` (a fonte é mais confiável que a que preencheu antes). Marca a origem em sources.
 */
function merge(meta, sources, data, source, { override = false, onlyEmpty = false } = {}) {
  for (const k of FIELDS) {
    const v = data?.[k];
    if (empty(v)) continue;
    if (!empty(meta[k]) && (onlyEmpty || !override)) continue;
    meta[k] = Array.isArray(v) ? [...v] : v;
    sources[k] = source;
  }
  return meta;
}

// ── Bases públicas (Google Books, Open Library) ──────────────────────────

const UA = 'Alexandria-Admin/0.1 (+https://github.com/luiscriativo/alexandria)';

/**
 * Um sinal que cancela quando qualquer um dos sinais cancelar. O Node do Android (18) ainda não
 * tem AbortSignal.any.
 */
function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const ac = new AbortController();
  for (const s of list) {
    if (s.aborted) { ac.abort(s.reason); break; }
    s.addEventListener('abort', () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}

async function getJson(url, signal, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: anySignal([AbortSignal.timeout(15000), signal]) });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

function fromGoogle(item) {
  const v = item?.volumeInfo || {};
  const ids = v.industryIdentifiers || [];
  const isbn = cleanIsbn((ids.find((i) => i.type === 'ISBN_13') || ids.find((i) => i.type === 'ISBN_10') || {}).identifier);
  const img = v.imageLinks?.extraLarge || v.imageLinks?.large || v.imageLinks?.medium || v.imageLinks?.thumbnail || '';
  return {
    source: 'googlebooks',
    title: [v.title, v.subtitle].filter(Boolean).join(': '),
    authors: v.authors || [],
    publisher: v.publisher || '',
    year: yearOf(v.publishedDate),
    isbn,
    language: (v.language || '').slice(0, 2),
    description: plainText(v.description || ''),
    pages: v.pageCount || 0,
    category: (v.categories || [])[0] || '',
    coverUrl: img ? img.replace(/^http:/, 'https:').replace(/&edge=curl/, '').replace(/zoom=\d/, 'zoom=0') : '',
    link: v.infoLink || v.canonicalVolumeLink || '',
  };
}

function fromOpenLibrary(doc) {
  const isbn = cleanIsbn((doc.isbn || []).find((x) => String(x).length === 13) || (doc.isbn || [])[0]);
  return {
    source: 'openlibrary',
    title: [doc.title, doc.subtitle].filter(Boolean).join(': '),
    authors: doc.author_name || [],
    publisher: (doc.publisher || [])[0] || '',
    year: doc.first_publish_year || null,
    isbn,
    language: { por: 'pt', eng: 'en', spa: 'es', fre: 'fr', ita: 'it', ger: 'de', jpn: 'ja' }[(doc.language || [])[0]] || '',
    description: '',
    pages: doc.number_of_pages_median || 0,
    category: '',
    tags: (doc.subject || []).slice(0, 6).map((s) => String(s).toLowerCase()),
    coverUrl: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : '',
    link: doc.key ? `https://openlibrary.org${doc.key}` : '',
  };
}

// A cota gratuita do Google acabou (HTTP 429): por meia hora os pedidos vão direto com a chave,
// sem gastar um pedido recusado antes de cada um. Depois disso, tenta o gratuito de novo.
let freeBlockedUntil = 0;
const FREE_RETRY_MS = 30 * 60000;

/** Google Books: primeiro de graça; a sua chave só entra se o gratuito recusar por limite. */
async function googleJson(url, googleKey, signal, fetchImpl, now = Date.now) {
  const withKey = () => getJson(`${url}&key=${encodeURIComponent(googleKey)}`, signal, fetchImpl);
  if (googleKey && now() < freeBlockedUntil) return withKey();
  try {
    return await getJson(url, signal, fetchImpl);
  } catch (err) {
    if (err?.status !== 429 || !googleKey) throw err;
    freeBlockedUntil = now() + FREE_RETRY_MS;
    return withKey();
  }
}

/**
 * Procura a obra nas duas bases. q: { isbn, title, authors[], language }. Devolve até `limit`
 * candidatos, os do mesmo idioma primeiro. Uma base fora do ar não impede a outra.
 * googleKey: a sua chave do Google Books, usada só quando a cota gratuita (anônima, de todo mundo)
 * acaba: "HTTP 429". Enquanto o gratuito responde, a chave não é gasta.
 */
async function lookup(q, { signal, limit = 8, fetchImpl = fetch, googleKey = '' } = {}) {
  const isbn = cleanIsbn(q.isbn);
  const title = String(q.title || '').trim();
  const author = (q.authors || [])[0] || '';
  if (!isbn && !title) return { results: [], errors: [] };
  const errors = [];
  const g = isbn ? `isbn:${isbn}` : `intitle:${title}${author ? `+inauthor:${author}` : ''}`;
  const googleUrl = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(g)}&maxResults=8&printType=books`;
  const olParams = isbn ? `isbn=${isbn}` : `title=${encodeURIComponent(title)}${author ? `&author=${encodeURIComponent(author)}` : ''}`;
  const olUrl = `https://openlibrary.org/search.json?${olParams}&limit=6&fields=key,title,subtitle,author_name,publisher,first_publish_year,isbn,language,number_of_pages_median,subject,cover_i`;
  const [google, ol] = await Promise.all([
    googleJson(googleUrl, googleKey, signal, fetchImpl).then((d) => (d.items || []).map(fromGoogle)).catch((err) => { errors.push(`Google Books: ${err.message}`); return []; }),
    getJson(olUrl, signal, fetchImpl).then((d) => (d.docs || []).map(fromOpenLibrary)).catch((err) => { errors.push(`Open Library: ${err.message}`); return []; }),
  ]);
  // Intercala as duas bases e tira repetidos (mesmo ISBN ou mesmo título + ano)
  const all = [];
  for (let i = 0; i < Math.max(google.length, ol.length); i++) { if (google[i]) all.push(google[i]); if (ol[i]) all.push(ol[i]); }
  const seen = new Set();
  const lang = String(q.language || '').slice(0, 2);
  const results = all.filter((r) => {
    const k = r.isbn || `${r.title.toLowerCase()}|${r.year || ''}`;
    if (!r.title || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => (lang ? (b.language === lang) - (a.language === lang) : 0)).slice(0, limit);
  return { results, errors };
}

/**
 * Confere o Google Books: como está o gratuito agora e, se houver chave, se ela vale. { ok, usingKey, message }
 */
async function testGoogle(googleKey = '', { fetchImpl = fetch } = {}) {
  const base = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent('intitle:Dom Casmurro')}&maxResults=1`;
  const ask = (url) => getJson(url, null, fetchImpl).then(() => 0, (err) => err?.status || -1);
  const free = await ask(base);
  const freeText = free === 0 ? 'O gratuito está respondendo agora' : free === 429 ? 'A cota gratuita acabou por hoje' : free > 0 ? `O gratuito respondeu com erro ${free}` : 'Sem conexão com o Google Books agora';
  if (!googleKey) return { ok: free === 0, usingKey: false, message: `${freeText}${free === 429 ? '. Com uma chave sua, a busca continua quando isso acontece.' : '.'}` };
  if (free < 0) return { ok: false, usingKey: true, message: `${freeText}.` };
  const mine = await ask(`${base}&key=${encodeURIComponent(googleKey)}`);
  const keyText = mine === 0 ? 'a sua chave vale' : mine === 429 ? 'a cota de hoje da sua chave também acabou' : mine === 400 || mine === 403 ? 'o Google não aceitou a sua chave (confira se foi copiada inteira e se a "Books API" está ativada no projeto dela)' : `a sua chave deu erro ${mine}`;
  return { ok: mine === 0, usingKey: true, message: `${freeText}; ${keyText}.${mine === 0 ? (free === 0 ? ' Ela só é usada quando o gratuito acabar.' : ' Ela está sendo usada agora.') : ''}` };
}

module.exports = {
  anySignal,
  titleCase, fixCase, plainText, decodeEntities, splitNames, cleanIsbn, yearOf,
  parseFileName, parseComicInfo, opfPathFromContainer, parseOpf, opfStructure, imageRefs, parseFb2, parseMobi, fromPdfInfo,
  FIELDS, merge, fromGoogle, fromOpenLibrary, lookup, testGoogle, googleJson,
};
