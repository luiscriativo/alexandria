// Medir a qualidade de um arquivo e comparar duas versões da mesma obra (usado na importação,
// quando o arquivo novo é a mesma obra, no mesmo formato, de um que já está no acervo).
//
//   HQ (CBZ, CBR, CB7, CBT, EPUB e MOBI de imagens, PDF)
//       páginas, tamanho em pixels e compressão (shared/remote-probe.js) e até três páginas do
//       miolo medidas pelos pixels (shared/image-quality.js): foi ampliada? foi regravada? A nota
//       do arquivo vale pela página que mostrou mais detalhe.
//   Livro de texto (EPUB, MOBI, AZW3, FB2)
//       o texto: quanto há, se os parágrafos estão inteiros, se tem sumário (shared/text-quality.js).
//
// O arquivo que está no computador é lido do disco (de graça). O que só está no canal é lido por
// trechos: a medida barata e uma página só. CBR que só está no canal não dá para medir sem
// baixar (as páginas vêm compactadas): fica 'packed', e quem chama decide se baixa.
//
//   measureFile(target, hooks) → a medida
//   compareMeasures(old, fresh) → { better: 'old' | 'new' | 'same' | null, why, caution }
//   present(measure)            → o que a tela mostra: { kind, lines, warnings }
//   pickPair(old, fresh)        → as duas páginas para pôr lado a lado
//   findPage(target, look, …)   → procura num arquivo do disco a página com a "cara" de outra
//   QualityStore                → as medidas guardadas (pela impressão digital do arquivo) e as
//                                 páginas de amostra, com limite
//   compareVersions({ … })      → mede as duas versões e devolve o que a tela mostra
'use strict';

const fs = require('fs');
const path = require('path');
const archive = require('./archive');
const { openRemoteZip } = require('./remote-zip');
const { probeRemote, samplePage, summarize, spread } = require('./remote-probe');
const { probeImage } = require('./image-probe');
const { judgePage, SOFT_SCALE } = require('./image-quality');
const coverCompare = require('./cover-compare');
const tq = require('./text-quality');
const { isCancel } = require('./errors');
const { readJson, writeJsonAtomic } = require('./store');

const LOCAL_ARCHIVES = ['cbr', 'rar', 'cb7', '7z', 'cbt', 'tar'];
const MOBI_EXT = ['mobi', 'azw3', 'azw', 'prc'];
const SAME_PAGE_MAX = 12;               // até quantos dos 64 pontos da "cara" podem diferir para ser a mesma página
const MAX_BOOK_LOCAL = 300 * 1024 * 1024; // livro de texto lido inteiro para a memória
const MAX_BOOK_REMOTE = 60 * 1024 * 1024;
const PDF_BUDGET = 48;                   // pedidos ao canal para abrir uma página de PDF; passando disso, fica sem medida

/** Um arquivo do disco lido por trechos, do jeito que os leitores de arquivo remoto esperam. */
function localSource(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  return {
    size,
    fetchChunk: async (offset, limit) => {
      const buf = Buffer.allocUnsafe(Math.max(0, Math.min(limit, size - offset)));
      let got = 0;
      while (got < buf.length) { const n = fs.readSync(fd, buf, got, buf.length - got, offset + got); if (!n) break; got += n; }
      return buf.subarray(0, got);
    },
    close: () => { try { fs.closeSync(fd); } catch { /* já fechado */ } },
  };
}

async function readAll(source, max) {
  if (source.size > max) return null;
  const parts = [];
  const step = 512 * 1024;
  for (let off = 0; off < source.size; off += step) {
    const buf = await source.fetchChunk(off, step);
    if (!buf.length) break;
    parts.push(buf);
  }
  return Buffer.concat(parts);
}

/**
 * A nota de um arquivo a partir das páginas medidas ({ posição: nota }). Uma página de texto ou de
 * cor chapada mostra menos detalhe do que o arquivo tem: vale a página que mostrou mais (ela prova
 * que o detalhe existe). Os degraus de compressão contam se aparecerem em qualquer página.
 */
function summarizeJudges(pages) {
  const known = Object.entries(pages).filter(([, j]) => j && !j.unknown);
  if (!known.length) return { scale: 1, soft: false, blocky: false, unknown: true, index: Number(Object.keys(pages)[0]) || 0 };
  const [index, top] = known.reduce((a, b) => (b[1].scale > a[1].scale ? b : a));
  return { scale: top.scale, soft: top.scale <= SOFT_SCALE, blocky: known.some(([, j]) => j.blocky), unknown: false, index: Number(index) };
}

/** A "cara" de uma página (64 bits em texto), a partir dos 72 tons de cinza dela; null se não deu. */
function lookOf(gray) {
  const bits = coverCompare.hashOf(gray);
  return bits ? Array.from(bits).join('') : null;
}
function lookDistance(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 64 || b.length !== 64) return null;
  let diff = 0;
  for (let k = 0; k < 64; k++) if (a[k] !== b[k]) diff++;
  return diff;
}

// ── Medir ────────────────────────────────────────────────────────────────

/** Mede as páginas de amostra e junta tudo na medida do arquivo. read(i) → { data, index }. */
async function withPages(base, read, indices, hooks) {
  const pxPages = {};
  const samples = [];
  const heads = [];
  for (const i of indices) {
    if (hooks.signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
    let s;
    try { s = await read(i); } catch (err) { if (isCancel(err)) throw err; continue; }
    const head = s?.data ? probeImage(s.data) : null;
    if (!head) continue;
    heads.push(head);
    const m = hooks.imageMetrics ? await hooks.imageMetrics(s.data).catch(() => null) : null;
    const judge = judgePage(m?.metrics || null);
    const look = hooks.pageGray ? lookOf(await hooks.pageGray(s.data).catch(() => null)) : null;
    const file = hooks.saveSample ? await hooks.saveSample(s.data, head.type, s.index).catch(() => null) : null;
    if (m?.metrics) pxPages[s.index] = judge;
    samples.push({ index: s.index, file, width: m?.width || head.width, height: m?.height || head.height, look });
  }
  const out = base.w ? { ...base } : summarize(base, heads);
  if (Object.keys(pxPages).length) { out.pxPages = pxPages; out.px = summarizeJudges(pxPages); }
  out.samples = samples;
  return out;
}

/** HQ em RAR, 7z ou tar que está no disco: as páginas são extraídas com as ferramentas do app. */
async function measureArchive(file, ext, hooks) {
  const { pages } = await archive.listPages(file, ext);
  if (!pages.length) return { kind: 'unknown', note: 'empty' };
  const sizes = pages.map((p) => p.size || 0).filter(Boolean).sort((a, b) => a - b);
  const base = { kind: 'pages', pages: pages.length, exact: true, pageBytes: sizes.length ? sizes[Math.floor((sizes.length - 1) / 2)] : null };
  const indices = spread(pages.length);
  const data = await archive.readEntries(file, indices.map((i) => pages[i].name), ext);
  return withPages(base, async (i) => ({ data: data.get(pages[i].name) || null, index: i }), indices, hooks);
}

async function measurePdf(source, t, hooks) {
  if (!hooks.pdfPage) return { kind: 'unknown', note: 'unsupported' };
  let requests = 0;
  const costly = () => t.remote && requests >= PDF_BUDGET;
  const src = {
    size: source.size, mimeType: 'application/pdf', chunkSize: 64 * 1024, file: t.source ? null : t.file || null,
    fetchChunk: (off, limit) => {
      // Recusa como um cancelamento: o servidor local não avisa a tela de um "erro de leitura"
      if (costly()) return Promise.reject(Object.assign(new Error('USER_CANCELED'), { name: 'AbortError', code: 'PDF_COSTLY' }));
      requests++;
      return source.fetchChunk(off, limit);
    },
  };
  let r;
  // No canal, uma das primeiras páginas (para chegar ao meio o PDF.js lê as anteriores, uma a uma)
  try { r = await hooks.pdfPage(src, t.remote ? 2 : null, true); } catch (err) {
    if (costly()) return { kind: 'unknown', note: 'costly' };
    throw err;
  }
  if (!r?.pages) return { kind: 'unknown', note: 'broken' };
  if (!r.w) return { kind: 'text', pdf: true, pages: r.pages, exact: true, textChars: r.text || 0 };
  const out = { kind: 'pages', pages: r.pages, exact: true, pageBytes: Math.round(source.size / Math.max(1, r.pages)), w: r.w, h: r.h, type: 'pdf', q: null, textLayer: (r.text || 0) > 80, samples: [] };
  if (r.image?.buffer) {
    const look = hooks.pageGray ? lookOf(await hooks.pageGray(r.image.buffer).catch(() => null)) : null;
    const file = hooks.saveSample ? await hooks.saveSample(r.image.buffer, 'jpeg', r.index).catch(() => null) : null;
    out.samples.push({ index: r.index, file, width: r.image.width, height: r.image.height, look });
    if (r.metrics) { out.pxPages = { [r.index]: judgePage(r.metrics) }; out.px = summarizeJudges(out.pxPages); }
  }
  return out;
}

async function measureText(source, ext, t) {
  const max = t.remote ? MAX_BOOK_REMOTE : MAX_BOOK_LOCAL;
  if (source.size > max) return { kind: 'unknown', note: 'big' };
  if (ext === 'epub') {
    const zip = await openRemoteZip(source);
    try { return await tq.epubText(zip); } finally { zip.close(); }
  }
  const buf = await readAll(source, max);
  if (!buf) return { kind: 'unknown', note: 'big' };
  return ext === 'fb2' ? tq.fb2Text(buf.toString('utf8')) : tq.mobiText(buf);
}

/**
 * A medida de um arquivo.
 * @param {object} t
 * @param {string} t.ext              o formato, em minúsculas
 * @param {string} [t.file]           o arquivo no disco; ou
 * @param {object} [t.source]         { size, fetchChunk } de um arquivo do canal
 * @param {boolean} [t.remote]        a fonte é o canal: lê o mínimo (uma página só)
 * @param {object} [hooks]
 * @param {(image: Buffer) => Promise<{ width, height, metrics }|null>} [hooks.imageMetrics]
 * @param {(image: Buffer) => Promise<Uint8Array|null>} [hooks.pageGray]   9×8 tons de cinza
 * @param {(source, index, withImage) => Promise<object>} [hooks.pdfPage]   quem lê PDF
 * @param {(data: Buffer, type: string, index: number) => Promise<string|null>} [hooks.saveSample]  guarda a página; devolve o caminho
 * @param {AbortSignal} [hooks.signal]
 * → { kind: 'pages', pages, exact, w, h, type, q, lossless, pageBytes, px, pxPages, samples }
 *   { kind: 'text', words, paragraphs, broken, odd, chapters, images } (PDF de texto: { pdf, pages })
 *   { kind: 'unknown', note }   note: 'packed' (CBR só no canal) | 'costly' (PDF pesado de ler) |
 *                               'locked' | 'broken' | 'big' | 'empty' | 'unsupported'
 */
async function measureFile(t, hooks = {}) {
  const ext = String(t.ext || '').toLowerCase();
  const own = !t.source && t.file ? localSource(t.file) : null;
  const source = t.source || own;
  if (!source) return { kind: 'unknown', note: 'broken' };
  try {
    if (ext === 'pdf') return await measurePdf(source, t, hooks);
    if (ext === 'fb2') return await measureText(source, ext, t);
    if (t.file && !t.source && LOCAL_ARCHIVES.includes(ext)) return await measureArchive(t.file, ext, hooks);
    const base = await probeRemote(source, ext, { signal: hooks.signal });
    delete base.requests;
    if (base.kind === 'pages') {
      const n = base.pages || 1;
      // No canal, uma página só: a do meio (no CBR, uma das primeiras: ele não tem índice e chegar ao meio custa caro)
      const one = ['cbr', 'rar'].includes(ext) ? Math.min(4, n - 1) : Math.floor(n / 2);
      return await withPages(base, (i) => samplePage(source, ext, i, { signal: hooks.signal }), t.remote ? [one] : spread(n), hooks);
    }
    if (base.kind === 'text' && (ext === 'epub' || MOBI_EXT.includes(ext))) return await measureText(source, ext, t);
    return { kind: 'unknown', note: base.note || (base.kind === 'text' ? 'empty' : 'broken') };
  } catch (err) {
    if (isCancel(err)) throw err;
    return { kind: 'unknown', note: 'broken' };
  } finally { own?.close(); }
}

/**
 * Procura num arquivo do disco a página que é a mesma de outra versão (look: a "cara" dela),
 * perto da mesma altura do arquivo (frac, de 0 a 1). As versões nem sempre têm as páginas na
 * mesma posição (capa dupla, créditos de quem escaneou): as vizinhas são olhadas, da mais próxima
 * para a mais distante. Só para arquivo do disco (no canal, cada vizinha custaria uma página baixada).
 * → a amostra ({ index, file, width, height, look, judge }) ou null se não achou.
 */
async function findPage(t, look, frac, pages, hooks = {}, { radius = 8 } = {}) {
  const ext = String(t.ext || '').toLowerCase();
  if (!t.file || !hooks.pageGray || typeof look !== 'string' || !pages || ext === 'pdf') return null;
  const center = Math.max(0, Math.min(pages - 1, Math.round(frac * pages)));
  const order = [center];
  for (let k = 1; k <= radius; k++) { if (center + k < pages) order.push(center + k); if (center - k >= 0) order.push(center - k); }
  let read;
  let own = null;
  if (LOCAL_ARCHIVES.includes(ext)) {
    const list = (await archive.listPages(t.file, ext)).pages;
    const data = await archive.readEntries(t.file, order.filter((i) => list[i]).map((i) => list[i].name), ext);
    read = async (i) => (list[i] ? data.get(list[i].name) || null : null);
  } else {
    own = localSource(t.file);
    read = async (i) => (await samplePage(own, ext, i, { signal: hooks.signal })).data;
  }
  try {
    let best = null;
    for (const i of order) {
      if (hooks.signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
      let data;
      try { data = await read(i); } catch (err) { if (isCancel(err)) throw err; continue; }
      if (!data) continue;
      const mine = lookOf(await hooks.pageGray(data).catch(() => null));
      const d = lookDistance(mine, look);
      if (d == null) continue;
      if (!best || d < best.d) best = { i, d, data, look: mine };
      if (d <= 4) break; // é ela
    }
    if (!best || best.d > SAME_PAGE_MAX) return null;
    const head = probeImage(best.data);
    if (!head) return null;
    const m = hooks.imageMetrics ? await hooks.imageMetrics(best.data).catch(() => null) : null;
    const file = hooks.saveSample ? await hooks.saveSample(best.data, head.type, best.i).catch(() => null) : null;
    return { index: best.i, file, width: m?.width || head.width, height: m?.height || head.height, look: best.look, judge: m?.metrics ? judgePage(m.metrics) : null };
  } catch (err) {
    if (isCancel(err)) throw err;
    return null;
  } finally { own?.close(); }
}

/** Acrescenta à medida uma página achada por findPage (a amostra e a nota dela). */
function addSample(q, s) {
  if (!q || q.kind !== 'pages' || !s) return q;
  const samples = [...(q.samples || []).filter((x) => x.index !== s.index), { index: s.index, file: s.file, width: s.width, height: s.height, look: s.look }];
  const pxPages = s.judge ? { ...(q.pxPages || {}), [s.index]: s.judge } : q.pxPages;
  return { ...q, samples, ...(pxPages ? { pxPages, px: summarizeJudges(pxPages) } : {}) };
}

// ── Comparar ─────────────────────────────────────────────────────────────

const num = (n) => Math.round(n).toLocaleString('pt-BR');
const IMG_TYPE = { jpeg: 'JPEG', png: 'PNG', webp: 'WebP', gif: 'GIF', bmp: 'BMP', pdf: 'PDF' };
const pxKnown = (q) => !!q?.px && !q.px.unknown;
/** A altura da página que é detalhe de verdade (depois de medida pelos pixels). */
const realHeight = (q) => (q?.h && pxKnown(q) ? Math.round((q.h * q.px.scale) / 10) * 10 : null);
const compressionFactor = (q) => (q.lossless ? 1 : q.q == null ? 0.95 : q.q >= 85 ? 1 : q.q >= 70 ? 0.93 : q.q >= 55 ? 0.82 : 0.65);

/** A nota de uma HQ: a altura com detalhe de verdade, descontada a compressão. usePx: só quando as duas têm a medida pelos pixels. */
function scoreOf(q, usePx) {
  if (!q || q.kind !== 'pages' || !q.h) return 0;
  let s = q.h * (usePx ? q.px.scale : 1) * compressionFactor(q);
  if (usePx && q.px.blocky) s *= 0.8;
  return s;
}

/** Com quanta compressão as páginas foram salvas, em palavras. */
function compressionText(q) {
  if (!q || q.kind !== 'pages' || !q.type) return '';
  if (q.type === 'pdf') return 'não aparece em PDF';
  const name = IMG_TYPE[q.type] || q.type;
  if (q.lossless) return `${name}, sem perda`;
  if (q.q == null) return name;
  return `${name}, qualidade ~${q.q} (${q.q >= 85 ? 'pouca compressão' : q.q >= 70 ? 'compressão moderada' : q.q >= 55 ? 'bem comprimida' : 'compressão forte'})`;
}

/** Os avisos de um arquivo: [{ kind, text, tip }] */
function warningsOf(q) {
  if (!q) return [];
  if (q.kind === 'text') return tq.textWarnings(q);
  if (q.kind !== 'pages') return [];
  const out = [];
  const strong = q.q != null && q.q < 55;
  if (q.px?.blocky && !strong) out.push(q.lossless || q.q == null || q.q >= 75
    ? { kind: 'warn', text: 'Regravada', tip: 'A página foi salva antes com compressão forte e regravada depois em qualidade alta: os quadradinhos da compressão ficaram na imagem.' }
    : { kind: 'warn', text: 'Muito comprimida', tip: 'A página mostra os quadradinhos de uma compressão forte.' });
  else if (strong) out.push({ kind: 'warn', text: 'Muito comprimida', tip: `As páginas foram salvas em JPEG de qualidade ~${q.q}: a compressão aparece na imagem.` });
  if (q.px?.soft) out.push({ kind: 'warn', text: 'Ampliada ou borrada', tip: `O detalhe da página equivale a uma de uns ${realHeight(q)} px de altura, não aos ${q.h} px do arquivo. Ou ela foi ampliada a partir de uma menor, ou o scan está borrado.` });
  return out;
}

const UNKNOWN_TEXT = {
  packed: 'As páginas estão compactadas dentro do arquivo: só dá para medir baixando.',
  costly: 'Este PDF obriga a ler muito do arquivo para abrir uma página.',
  locked: 'O arquivo está protegido (senha ou DRM).',
  big: 'O arquivo é grande demais para medir por aqui.',
  broken: 'Não deu para ler o arquivo por dentro.',
  empty: 'O arquivo não tem páginas nem texto para medir.',
  unsupported: 'Este formato não tem medida.',
};

/** O que a tela mostra de uma medida: { kind, note, lines: [[rótulo, valor]], warnings, text } */
function present(q) {
  if (!q) return null;
  if (q.kind === 'pages') {
    const real = realHeight(q);
    return {
      kind: 'pages', note: null, warnings: warningsOf(q),
      lines: [
        ['Páginas', q.pages ? `${q.exact ? '' : 'cerca de '}${num(q.pages)}` : ''],
        ['Página', q.w ? `${q.w} × ${q.h} px` : ''],
        ['Detalhe real', pxKnown(q) ? (q.px.scale >= 1 ? 'o tamanho todo' : `uns ${real} px de altura (${Math.round(q.px.scale * 100)}%)`) : ''],
        ['Compressão', compressionText(q)],
      ].filter((l) => l[1]),
    };
  }
  if (q.kind === 'text') {
    if (q.pdf) return { kind: 'text', note: null, warnings: [], lines: [['Páginas', num(q.pages)], ['Conteúdo', 'PDF de texto']] };
    return {
      kind: 'text', note: null, warnings: warningsOf(q),
      lines: [
        ['Texto', `${num(q.words)} palavras`],
        ['Parágrafos', q.broken >= 0.03 ? `${Math.round(q.broken * 100)}% quebrados no meio da frase` : 'inteiros'],
        ['Sumário', q.chapters ? `${num(q.chapters)} ${q.chapters === 1 ? 'entrada' : 'entradas'}` : 'não tem'],
        ['Imagens', q.images ? num(q.images) : ''],
      ].filter((l) => l[1]),
    };
  }
  return { kind: 'unknown', note: q.note || 'broken', warnings: [], lines: [], text: UNKNOWN_TEXT[q.note] || UNKNOWN_TEXT.broken };
}

/**
 * Qual das duas versões é a melhor. old: a que já estava; fresh: a nova.
 * → { better: 'old' | 'new' | 'same' | null, why, caution }
 *   better   null: não deu para comparar (why diz por quê)
 *   why      a razão, para completar "O novo…" / "O do acervo…" (ou a frase inteira, se não há melhor)
 *   caution  { side: 'old' | 'new', text }: a versão desse lado tem bem menos páginas (pode estar incompleta)
 */
function compareMeasures(old, fresh) {
  const none = (why) => ({ better: null, why, caution: null });
  if (!old || !fresh) return none('Ainda não há medida das duas versões.');
  if (old.kind === 'unknown' || fresh.kind === 'unknown') {
    const side = old.kind === 'unknown' ? old : fresh;
    return none(`${UNKNOWN_TEXT[side.note] || UNKNOWN_TEXT.broken} Sem a medida ${side === old ? 'do que já estava' : 'do novo'}, fica a sugestão pelo tamanho.`);
  }
  if (old.kind !== fresh.kind) return none('Uma é de páginas em imagem e a outra é de texto: não há medida em comum.');
  if (old.kind === 'text') {
    if (old.pdf || fresh.pdf) return none('PDF de texto não tem o que medir além das páginas.');
    const r = tq.compareText(old, fresh);
    return { better: r.better === 'a' ? 'old' : r.better === 'b' ? 'new' : 'same', why: r.why, caution: null };
  }
  // Bem menos páginas de um lado: pode ser um arquivo incompleto (ou páginas duplas juntas)
  let caution = null;
  if (old.pages && fresh.pages && Math.min(old.pages, fresh.pages) / Math.max(old.pages, fresh.pages) < 0.9) {
    const side = old.pages < fresh.pages ? 'old' : 'new';
    caution = { side, text: `tem ${num(Math.abs(old.pages - fresh.pages))} páginas a menos (${num(Math.min(old.pages, fresh.pages))} contra ${num(Math.max(old.pages, fresh.pages))}): pode estar incompleto` };
  }
  const usePx = pxKnown(old) && pxKnown(fresh);
  const a = scoreOf(old, usePx);
  const b = scoreOf(fresh, usePx);
  if (!a || !b) return { ...none('Não deu para ver o tamanho das páginas de uma das versões.'), caution };
  if (Math.min(a, b) / Math.max(a, b) >= 0.95) return { better: 'same', why: 'as duas têm a mesma qualidade de imagem, no que foi medido', caution };
  const [win, lose] = b > a ? [fresh, old] : [old, fresh];
  const why = [];
  const rw = usePx ? realHeight(win) : win.h;
  const rl = usePx ? realHeight(lose) : lose.h;
  if (usePx && lose.px.scale < 1 && rw > rl) why.push(`tem mais detalhe de verdade na página: uns ${rw} px de altura contra ${rl}${lose.h >= win.h ? ` (a outra tem ${lose.w} × ${lose.h}, mas foi ampliada ou está borrada)` : ''}`);
  else if (win.h > lose.h * 1.05) why.push(`tem a página maior: ${win.w} × ${win.h} contra ${lose.w} × ${lose.h}`);
  if (compressionFactor(win) > compressionFactor(lose)) why.push(win.lossless ? 'foi salva sem perda' : `tem menos compressão (JPEG ~${win.q} contra ~${lose.q})`);
  if (usePx && lose.px.blocky && !win.px.blocky) why.push('a outra mostra os quadradinhos de uma compressão forte');
  if (!usePx) why.push('pelos números do arquivo; não deu para conferir uma página das duas pelos pixels');
  return { better: win === fresh ? 'new' : 'old', why: why.join('; ') || 'é melhor no conjunto das medidas', caution };
}

/**
 * As duas páginas para pôr lado a lado: entre as amostras guardadas, o par mais parecido.
 * → { old, fresh, matched } (matched: é a mesma página? null = não deu para saber) ou null
 */
function pickPair(old, fresh) {
  const a = (old?.samples || []).filter((s) => s.file);
  const b = (fresh?.samples || []).filter((s) => s.file);
  if (!a.length || !b.length) return null;
  let best = null;
  for (const x of a) for (const y of b) {
    const d = lookDistance(x.look, y.look);
    if (d != null && (!best || d < best.d)) best = { old: x, fresh: y, d };
  }
  if (!best) return { old: a[Math.floor((a.length - 1) / 2)], fresh: b[Math.floor((b.length - 1) / 2)], matched: null };
  return { old: best.old, fresh: best.fresh, matched: best.d <= SAME_PAGE_MAX };
}

// ── Guardar as medidas e comparar duas versões ───────────────────────────

const SAMPLE_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp' };

/**
 * As medidas já feitas, guardadas em disco pela chave do arquivo (a impressão digital dele), e as
 * páginas de amostra, numa pasta com limite (saem as mais antigas). Uma medida cujas páginas de
 * amostra já saíram do disco não vale mais: o arquivo é medido de novo.
 */
class QualityStore {
  constructor(dir, { keep = 3000, samples = 600 } = {}) {
    this.dir = dir;
    this.keep = keep;
    this.maxSamples = samples;
    this.map = null;
    this.timer = null;
  }

  get samplesDir() { return path.join(this.dir, 'paginas'); }

  _data() {
    if (!this.map) {
      const d = readJson(path.join(this.dir, 'medidas.json'), null);
      this.map = new Map(Object.entries(d && d.items && typeof d.items === 'object' ? d.items : {}));
    }
    return this.map;
  }

  get(key) {
    const q = this._data().get(key);
    if (!q || (q.samples || []).some((s) => s.file && !fs.existsSync(s.file))) return null;
    return q;
  }

  put(key, q) {
    const map = this._data();
    map.delete(key);
    map.set(key, q);
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), 1500); this.timer.unref?.(); }
    this._trim();
    return q;
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.map) return;
    while (this.map.size > this.keep) this.map.delete(this.map.keys().next().value);
    try { fs.mkdirSync(this.dir, { recursive: true }); writeJsonAtomic(path.join(this.dir, 'medidas.json'), { items: Object.fromEntries(this.map) }); } catch { /* mede de novo na próxima vez */ }
  }

  _trim() {
    let names;
    try { names = fs.readdirSync(this.samplesDir); } catch { return; }
    if (names.length <= this.maxSamples) return;
    const aged = names.map((n) => { try { return { n, t: fs.statSync(path.join(this.samplesDir, n)).mtimeMs }; } catch { return null; } }).filter(Boolean).sort((a, b) => a.t - b.t);
    for (const x of aged.slice(0, aged.length - this.maxSamples)) fs.rm(path.join(this.samplesDir, x.n), { force: true }, () => {});
  }

  /** Os ganchos de quem mede, mais o de guardar a página de amostra nesta pasta. */
  hooks(key, base = {}) {
    return {
      ...base,
      saveSample: async (data, type, index) => {
        await fs.promises.mkdir(this.samplesDir, { recursive: true });
        const file = path.join(this.samplesDir, `${String(key).replace(/[^a-z0-9]/gi, '-').slice(0, 60)}-p${index}.${SAMPLE_EXT[type] || 'jpg'}`);
        await fs.promises.writeFile(file, data);
        return file;
      },
    };
  }
}

const NEEDS_FILE = ['packed', 'costly', 'big'];

/** A medida de um dos lados: a guardada, a do disco (file) ou a do canal (t.source()). */
async function measureTarget(store, t, hooks, file = t.file) {
  const saved = store.get(t.key);
  // Uma medida "só baixando" deixa de valer quando o arquivo está no disco
  if (saved && !(file && saved.kind === 'unknown' && NEEDS_FILE.includes(saved.note))) return saved;
  if (file) return store.put(t.key, await measureFile({ ext: t.ext, file }, store.hooks(t.key, hooks)));
  if (!t.source) return { kind: 'unknown', note: 'broken' };
  const q = await measureFile({ ext: t.ext, source: await t.source(), remote: true }, store.hooks(t.key, hooks));
  // Uma falha de leitura no canal (rede, pausa) não fica guardada como "não abre"
  return q.kind === 'unknown' && q.note === 'broken' ? q : store.put(t.key, q);
}

/**
 * As páginas de amostra de cada arquivo (30%, 50% e 70% dele) quase nunca são as mesmas nas duas
 * versões (uma página a mais no começo já desencontra tudo). Para o trecho lado a lado ser o mesmo
 * desenho, a página de amostra de uma versão é procurada nas vizinhas da outra — só no arquivo
 * que está no disco, onde olhar as vizinhas não custa nada.
 */
async function alignPair(store, a, b, old, fresh, oldFile, hooks) {
  const pair = pickPair(a, b);
  if (!pair || pair.matched === true || a.kind !== 'pages' || b.kind !== 'pages') return [a, b];
  const middle = (q) => { const list = (q.samples || []).filter((s) => s.look && s.file); return list[Math.floor((list.length - 1) / 2)] || null; };
  let ref = middle(a);
  let found = ref && a.pages && fresh.file ? await findPage({ ext: fresh.ext, file: fresh.file }, ref.look, ref.index / a.pages, b.pages, store.hooks(fresh.key, hooks)) : null;
  if (found) return [a, store.put(fresh.key, addSample(b, found))];
  ref = middle(b);
  found = ref && b.pages && oldFile ? await findPage({ ext: old.ext, file: oldFile }, ref.look, ref.index / b.pages, a.pages, store.hooks(old.key, hooks)) : null;
  return found ? [store.put(old.key, addSample(a, found)), b] : [a, b];
}

/**
 * Mede as duas versões de uma obra e devolve o que a tela mostra.
 * @param {QualityStore} o.store
 * @param {object} o.hooks                 imageMetrics, pageGray, pdfPage, signal (ver measureFile)
 * @param {{ key, ext, file }} o.fresh     o arquivo novo (no disco)
 * @param {{ key, ext, file?, source?, size? }} o.old  o que já estava: no disco (file) ou no canal
 *                                         (source: () => Promise<{ size, fetchChunk }>)
 * @param {string} [o.oldFile]             onde o que já estava está no disco agora (acabou de ser baixado para medir)
 * → { state: 'done', old, fresh (o que present() devolve), verdict (compareMeasures),
 *     pair: { old, fresh: { file, index, width, height }, matched } | null,
 *     download: { size } | null }   download: sem medida por estar só no canal — dá para baixar e medir
 */
async function compareVersions({ store, hooks = {}, fresh, old, oldFile = null }) {
  const file = oldFile || old.file || null;
  const b0 = await measureTarget(store, fresh, hooks);
  const a0 = await measureTarget(store, old, hooks, file);
  const [a, b] = await alignPair(store, a0, b0, old, fresh, file, hooks);
  const pair = pickPair(a, b);
  const side = (s) => ({ file: s.file, index: s.index, width: s.width, height: s.height });
  return {
    state: 'done', old: present(a), fresh: present(b), verdict: compareMeasures(a, b),
    pair: pair ? { old: side(pair.old), fresh: side(pair.fresh), matched: pair.matched } : null,
    download: a.kind === 'unknown' && NEEDS_FILE.includes(a.note) && !file && old.source ? { size: old.size || 0 } : null,
  };
}

module.exports = { measureFile, compareMeasures, present, pickPair, findPage, addSample, summarizeJudges, QualityStore, compareVersions, lookOf, lookDistance, localSource, warningsOf, SAME_PAGE_MAX, PDF_BUDGET };
