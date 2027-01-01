// A qualidade de um livro de texto (EPUB, MOBI, AZW3, FB2), medida no próprio texto.
//
// Num livro de texto não há página em imagem para medir: o que separa uma edição boa de uma ruim
// é o texto estar inteiro e bem montado. O que dá para medir com segurança:
//
//   palavras     quanto texto há. Uma versão com bem menos palavras é amostra, está cortada ou
//                perdeu capítulos.
//   quebras      parágrafos que acabam no meio da frase (sem ponto, e o seguinte começa com
//                minúscula). É a marca de um livro convertido de PDF: cada linha da página virou
//                um parágrafo, e o texto não se ajusta mais à tela.
//   odd          palavras com número no meio ("c0m", "1he") e caracteres ilegíveis, por 10 mil
//                palavras: erro de reconhecimento de texto (OCR).
//   chapters     entradas do sumário (EPUB) ou capítulos marcados: sem sumário não dá para pular
//                de capítulo.
//
// O que NÃO dá para medir: erro de digitação, tradução, revisão. O veredito diz só o que mediu.
// (Números soltos no meio do texto pareciam marca de conversão de PDF, mas nos livros reais eram
// quase sempre capítulos numerados: não entram na conta.)
'use strict';

const { opfPathFromContainer, opfStructure } = require('./metadata');
const { isImageName } = require('./formats');

const MAX_TEXT = 60 * 1024 * 1024; // texto lido de um arquivo (um livro enorme tem uns 5 MB)

// As letras acentuadas que aparecem como nome em HTML antigo (MOBI): sem isso, "&eacute;" partia a palavra em duas
const NAMED = {
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', agrave: 'à', egrave: 'è', igrave: 'ì', ograve: 'ò', ugrave: 'ù',
  acirc: 'â', ecirc: 'ê', icirc: 'î', ocirc: 'ô', ucirc: 'û', atilde: 'ã', otilde: 'õ', ntilde: 'ñ', ccedil: 'ç', auml: 'ä', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü',
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', shy: '',
};
const decode = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch { return ' '; } })
  .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ' '; } })
  .replace(/&([a-z]+);/gi, (m, name) => {
    const low = name.toLowerCase();
    const v = NAMED[low];
    if (v == null) return m;
    return name[0] !== low[0] && v.length === 1 ? v.toUpperCase() : v;
  });

/** Os parágrafos de um capítulo em HTML (ou XML do FB2): texto simples, um por bloco. */
function blocksOf(html) {
  const s = String(html || '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|h[1-6]|li|blockquote|tr|section|title|subtitle|v|mbp:pagebreak)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decode(s).split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

const WORD = /\p{L}[\p{L}\p{M}'’-]*/gu;
const ODD = /\p{L}\d+\p{L}|\uFFFD/gu;
const ENDS_SENTENCE = /[.!?…:;"”»’')\]—–*]$/;

/**
 * As medidas do texto de um livro. chapters: o HTML de cada capítulo, na ordem de leitura.
 * → { words, paragraphs, broken (0 a 1), odd (por 10 mil palavras), headings }
 */
function textStats(chapters) {
  const blocks = [];
  let headings = 0;
  for (const c of chapters) {
    headings += (String(c).match(/<h[1-3]\b/gi) || []).length;
    for (const b of blocksOf(c)) blocks.push(b);
  }
  let words = 0;
  let paragraphs = 0;
  let broken = 0;
  let odd = 0;
  let prev = null; // o parágrafo anterior com texto, se era comprido e acabou sem pontuação
  for (const b of blocks) {
    const n = (b.match(WORD) || []).length;
    if (!n) continue;
    words += n;
    paragraphs++;
    odd += (b.match(ODD) || []).length;
    if (prev && /^\p{Ll}/u.test(b)) broken++;
    prev = n >= 4 && !ENDS_SENTENCE.test(b) ? b : null;
  }
  return { words, paragraphs, broken: paragraphs ? broken / paragraphs : 0, odd: words ? (odd * 10000) / words : 0, headings };
}

// ── EPUB ─────────────────────────────────────────────────────────────────

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
/** "OEBPS/" + "../Text/a.xhtml#x" → "Text/a.xhtml" */
function joinPath(base, href) {
  const out = [];
  for (const part of `${base}${String(href).split('#')[0]}`.split('/')) {
    if (part === '..') out.pop(); else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

/**
 * O texto e as medidas de um EPUB. zip: { entries: [{ name, size }], read(name) → Buffer } (o
 * arquivo aberto do disco ou por trechos).
 * → { kind: 'text', words, …, chapters, images } ou { kind: 'unknown', note }
 */
async function epubText(zip) {
  const names = new Map(zip.entries.map((e) => [e.name.toLowerCase(), e.name]));
  const find = (name) => names.get(String(name).toLowerCase()) || null;
  const readText = async (name) => { const real = find(name); return real ? (await zip.read(real)).toString('utf8') : ''; };
  const opfPath = opfPathFromContainer(await readText('META-INF/container.xml')) || zip.entries.find((e) => /\.opf$/i.test(e.name))?.name;
  if (!opfPath) return { kind: 'unknown', note: 'broken' };
  const opf = await readText(opfPath);
  const { items, spine } = opfStructure(opf);
  if (!spine.length) return { kind: 'unknown', note: 'broken' };
  const base = dirOf(find(opfPath) || opfPath);
  const chapters = [];
  let bytes = 0;
  for (const href of spine) {
    const real = find(joinPath(base, href));
    const e = real && zip.entries.find((x) => x.name === real);
    if (!e) continue;
    bytes += e.size;
    if (bytes > MAX_TEXT) break;
    chapters.push((await zip.read(real)).toString('utf8'));
  }
  const stats = textStats(chapters);
  // Sem texto e com a marca de arquivo protegido: o conteúdo está cifrado (DRM)
  if (!stats.words && find('META-INF/encryption.xml')) return { kind: 'unknown', note: 'locked' };
  // O sumário: a navegação do EPUB 3 ou o NCX do EPUB 2
  let toc = 0;
  const nav = items.find((i) => /\bnav\b/.test(i.properties));
  if (nav) {
    const html = await readText(joinPath(base, nav.href));
    const part = /<nav\b[^>]*\btoc\b[\s\S]*?<\/nav>/i.exec(html)?.[0] || html;
    toc = (part.match(/<li\b/gi) || []).length;
  }
  if (!toc) {
    const ncx = items.find((i) => i.type === 'application/x-dtbncx+xml' || /\.ncx$/i.test(i.href));
    if (ncx) toc = ((await readText(joinPath(base, ncx.href))).match(/<navPoint\b/gi) || []).length;
  }
  const images = zip.entries.filter((e) => isImageName(e.name) && e.size > 0).length;
  return { kind: 'text', ...stats, chapters: toc, images };
}

// ── MOBI e AZW3 ──────────────────────────────────────────────────────────

/** Descompacta um registro de texto PalmDOC (a compressão de quase todo MOBI). */
function palmdoc(data) {
  const out = Buffer.allocUnsafe(Math.max(8192, data.length * 8));
  let n = 0;
  let i = 0;
  while (i < data.length && n < out.length - 12) {
    const c = data[i++];
    if (c >= 1 && c <= 8) { for (let k = 0; k < c && i < data.length; k++) out[n++] = data[i++]; }
    else if (c < 0x80) out[n++] = c;
    else if (c >= 0xc0) { out[n++] = 0x20; out[n++] = c ^ 0x80; }
    else {
      if (i >= data.length) break;
      const v = ((c << 8) | data[i++]) & 0x3fff;
      const dist = v >> 3;
      const len = (v & 7) + 3;
      if (!dist || dist > n) break;
      for (let k = 0; k < len; k++) { out[n] = out[n - dist]; n++; }
    }
  }
  return out.subarray(0, n);
}

/** Quantos bytes do fim de um registro de texto não são texto (os dados extras que o MOBI cola em cada um). */
function trailingBytes(rec, flags) {
  let extra = 0;
  for (let f = flags >> 1; f; f >>= 1) {
    if (!(f & 1)) continue;
    let size = 0;
    let shift = 0;
    for (let pos = rec.length - extra - 1; pos >= 0 && shift < 28; pos--) {
      size |= (rec[pos] & 0x7f) << shift;
      shift += 7;
      if (rec[pos] & 0x80) break;
    }
    extra += size;
  }
  if (flags & 1 && rec.length - extra > 0) extra += (rec[rec.length - extra - 1] & 3) + 1;
  return Math.min(extra, rec.length);
}

/**
 * O texto e as medidas de um MOBI ou AZW3 inteiro na memória.
 * → { kind: 'text', words, …, chapters, images } ou { kind: 'unknown', note }
 */
function mobiText(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 100 || !['BOOKMOBI', 'TEXtREAd'].includes(buf.toString('latin1', 60, 68))) return { kind: 'unknown', note: 'broken' };
  const n = buf.readUInt16BE(76);
  if (78 + n * 8 > buf.length) return { kind: 'unknown', note: 'broken' };
  const offs = [];
  for (let i = 0; i < n; i++) offs.push(buf.readUInt32BE(78 + i * 8));
  const end = (i) => (i + 1 < n ? offs[i + 1] : buf.length);
  const r0 = offs[0];
  if (r0 + 16 > buf.length) return { kind: 'unknown', note: 'broken' };
  const compression = buf.readUInt16BE(r0);
  const textRecords = buf.readUInt16BE(r0 + 8);
  if (buf.readUInt16BE(r0 + 12)) return { kind: 'unknown', note: 'locked' }; // cifrado (DRM)
  if (compression !== 1 && compression !== 2) return { kind: 'unknown', note: 'packed' }; // HUFF/CDIC: compressão que o app não lê
  const isMobi = r0 + 20 <= buf.length && buf.toString('latin1', r0 + 16, r0 + 20) === 'MOBI';
  const headerLen = isMobi ? buf.readUInt32BE(r0 + 20) : 0;
  const utf8 = isMobi && r0 + 32 <= buf.length && buf.readUInt32BE(r0 + 28) === 65001;
  const flags = isMobi && headerLen >= 228 && r0 + 244 <= buf.length ? buf.readUInt16BE(r0 + 242) : 0;
  const firstImage = isMobi && r0 + 112 <= buf.length ? buf.readUInt32BE(r0 + 108) : 0xffffffff;
  const parts = [];
  let total = 0;
  for (let i = 1; i <= textRecords && i < n && total < MAX_TEXT; i++) {
    let rec = buf.subarray(offs[i], Math.min(buf.length, end(i)));
    if (flags) rec = rec.subarray(0, rec.length - trailingBytes(rec, flags));
    const text = compression === 2 ? palmdoc(rec) : rec;
    parts.push(text);
    total += text.length;
  }
  const html = Buffer.concat(parts).toString(utf8 ? 'utf8' : 'latin1');
  const stats = textStats([html]);
  if (!stats.words) return { kind: 'unknown', note: 'broken' };
  // Capítulos: as quebras de página do MOBI antigo ou os títulos marcados (o que houver mais)
  const breaks = (html.match(/<mbp:pagebreak\b/gi) || []).length;
  let images = 0;
  if (firstImage < n) for (let i = firstImage; i < n; i++) { const m = buf.toString('latin1', offs[i], Math.min(buf.length, offs[i] + 4)); if (m.startsWith('\xff\xd8') || m.startsWith('\x89PNG') || m.startsWith('GIF8')) images++; }
  return { kind: 'text', ...stats, chapters: Math.max(breaks, stats.headings), images };
}

// ── FB2 ──────────────────────────────────────────────────────────────────

function fb2Text(xml) {
  const s = String(xml || '');
  const body = s.replace(/<binary\b[\s\S]*?<\/binary>/gi, '').replace(/<description\b[\s\S]*?<\/description>/i, '');
  const stats = textStats([body]);
  if (!stats.words) return { kind: 'unknown', note: 'broken' };
  return { kind: 'text', ...stats, chapters: (body.match(/<section\b/gi) || []).length, images: (s.match(/<binary\b/gi) || []).length };
}

// ── Comparar duas versões ────────────────────────────────────────────────

const pct = (x) => `${Math.round(x * 100)}%`;
const num = (n) => Math.round(n).toLocaleString('pt-BR');

/** O que avisar de um livro de texto sozinho: [{ kind, text, tip }] */
function textWarnings(m) {
  const out = [];
  if (!m || m.kind !== 'text' || m.pdf) return out;
  if (m.broken >= 0.15) out.push({ kind: 'warn', text: 'Parágrafos quebrados', tip: `${pct(m.broken)} dos parágrafos acabam no meio da frase: o livro parece convertido de PDF (cada linha da página virou um parágrafo) e o texto não se ajusta bem à tela.` });
  if (m.odd >= 15) out.push({ kind: 'warn', text: 'Erros de reconhecimento', tip: `Cerca de ${num(m.odd)} palavras a cada 10 mil têm número no meio ou caractere ilegível: o texto veio de um reconhecimento automático (OCR) sem revisão.` });
  if (!m.chapters && m.words > 20000) out.push({ kind: 'info', text: 'Sem sumário', tip: 'O arquivo não traz sumário: não dá para pular de capítulo.' });
  return out;
}

/**
 * Qual das duas versões de um livro de texto é a melhor, pelo que dá para medir.
 * → { better: 'a' | 'b' | 'same', why } (same: equivalentes no que foi medido)
 */
function compareText(a, b) {
  const pick = (side, why) => ({ better: side, why });
  // 1. O texto inteiro: uma com bem menos palavras é amostra ou perdeu um pedaço
  const [small, big] = a.words <= b.words ? [a, b] : [b, a];
  if (big.words && small.words / big.words < 0.9) {
    return pick(big === a ? 'a' : 'b', `tem o texto mais completo: ${num(big.words)} palavras contra ${num(small.words)} (${pct(1 - small.words / big.words)} a menos)`);
  }
  // 2. A montagem: parágrafos quebrados no meio da frase
  if (Math.abs(a.broken - b.broken) >= 0.08 && Math.max(a.broken, b.broken) >= 0.1) {
    const clean = a.broken < b.broken ? a : b;
    const dirty = clean === a ? b : a;
    return pick(clean === a ? 'a' : 'b', `tem o texto bem montado; na outra, ${pct(dirty.broken)} dos parágrafos acabam no meio da frase (sinal de conversão de PDF)`);
  }
  // 3. Erros de reconhecimento
  if (Math.max(a.odd, b.odd) >= 15 && Math.min(a.odd, b.odd) <= Math.max(a.odd, b.odd) / 3) {
    return pick(a.odd < b.odd ? 'a' : 'b', 'tem bem menos erros de reconhecimento de texto (palavras com número no meio)');
  }
  // 4. O sumário
  if ((a.chapters >= 3) !== (b.chapters >= 3)) return pick(a.chapters >= 3 ? 'a' : 'b', 'tem sumário para pular de capítulo; a outra não');
  return { better: 'same', why: 'as duas têm o mesmo texto, montado do mesmo jeito, no que dá para medir' };
}

module.exports = { blocksOf, textStats, epubText, mobiText, fb2Text, palmdoc, textWarnings, compareText, MAX_TEXT };
