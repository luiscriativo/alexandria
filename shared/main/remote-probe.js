// Espiar um arquivo que está no Telegram sem baixá-lo: quantas páginas tem, de que tamanho (em
// pixels) elas são e com quanta compressão foram salvas. Lê só o índice do arquivo e o começo de
// algumas páginas, em pedaços pequenos.
//
//   CBZ e EPUB   são ZIP: o índice fica no fim e diz tudo (páginas e peso de cada uma, exatos).
//   MOBI e AZW3  a tabela de registros fica no começo; as imagens são registros inteiros.
//   CBR (RAR)    não tem índice: os cabeçalhos vêm um depois do outro, cada um antes do seu
//                arquivo. Na prática quase nenhum CBR deixa medir sem baixar (nos arquivos reais,
//                2 de 22: as páginas vêm compactadas, ou o arquivo nem é lido). Por isso lê-se só
//                o começo: se a primeira página está só guardada, mede-se; senão, "só baixando".
//   PDF          quem lê é o PDF.js, na janela escondida do Admin (o.pdf).
//
//   probeRemote(source, ext)          → a medida barata (ver abaixo)
//   samplePage(source, ext, index)    → uma página inteira, para olhar e medir pelos pixels
//
// source: { size, fetchChunk(offset, limit) → Promise<Buffer> } (o mesmo do leitor e dos downloads).
'use strict';

const zlib = require('zlib');
const { openRemoteZip } = require('./remote-zip');
const { probeImage } = require('./image-probe');
const { isImageName } = require('./formats');
const { isJunk, sortPages } = require('./archive');
const { userError } = require('./errors');

const PEEK = 64 * 1024;       // pedaço pedido à fonte ao espiar (o Telegram só aceita potências de 2 até 1 MB)
const FULL = 512 * 1024;      // pedaço para ler uma página inteira
const ZIP_EXT = ['cbz', 'epub', 'zip'];
const MOBI_EXT = ['mobi', 'azw3', 'azw', 'prc'];
const RAR_EXT = ['cbr', 'rar'];

const abortError = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0; };
const mostCommon = (list) => { const m = new Map(); for (const v of list) if (v != null) m.set(v, (m.get(v) || 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; };

/**
 * Leitor de trechos com os pedaços guardados: pedir duas vezes o mesmo pedaço (o índice e o
 * começo de uma página costumam cair juntos) custa um pedido só.
 */
function peeker(source, { signal, chunk = PEEK } = {}) {
  const cache = new Map();
  let requests = 0;
  const get = (off) => {
    let p = cache.get(off);
    if (!p) {
      if (signal?.aborted) return Promise.reject(abortError());
      requests++;
      p = Promise.resolve().then(() => source.fetchChunk(off, chunk));
      p.catch(() => cache.delete(off));
      cache.set(off, p);
      if (cache.size > 48) cache.delete(cache.keys().next().value);
    }
    return p;
  };
  return {
    size: source.size,
    requests: () => requests,
    /** Os bytes de start até start + length (menos, se o arquivo acabar antes). */
    async read(start, length) {
      const from = Math.max(0, start);
      const end = Math.min(source.size, from + length);
      const parts = [];
      for (let off = Math.floor(from / chunk) * chunk; off < end; off += chunk) {
        const buf = await get(off);
        parts.push(buf.subarray(Math.max(from, off) - off, Math.min(Math.min(end, off + chunk) - off, buf.length)));
        if (buf.length < chunk) break;
      }
      return Buffer.concat(parts);
    },
    /** A mesma fonte, para quem pede pedaços por conta própria (o leitor de ZIP), passando por aqui. */
    source: { size: source.size, fetchChunk: (off, limit) => (limit === chunk ? get(off) : source.fetchChunk(off, limit)) },
  };
}

/**
 * O que o começo de uma imagem guardada em `start` diz (ver image-probe.js). method: 0 = guardada
 * como está; 8 = deflate (o começo é descompactado). Lê pouco; se o cabeçalho for comprido, mais.
 */
async function imageHead(peek, start, packed, method) {
  let best = null;
  for (const len of [24 * 1024, 256 * 1024]) {
    let raw = await peek.read(start, Math.min(packed || len, len));
    if (method === 8) { try { raw = zlib.inflateRawSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { return best; } } else if (method !== 0) return null;
    const p = probeImage(raw);
    if (p && !p.partial) return p;
    best = p || best;
    if (packed && packed <= len) break;
  }
  return best;
}

/** Junta o que foi lido das páginas de amostra numa medida só. */
function summarize(base, heads) {
  const ok = heads.filter(Boolean);
  if (!ok.length) return base;
  const byH = [...ok].sort((a, b) => a.height - b.height);
  const mid = byH[Math.floor((byH.length - 1) / 2)];
  const q = ok.map((h) => h.quality).filter((x) => x != null);
  return {
    ...base, w: mid.width, h: mid.height, type: mostCommon(ok.map((h) => h.type)),
    q: q.length ? median(q) : null, sub: mostCommon(ok.map((h) => h.sub || null)),
    gray: ok.every((h) => h.gray), lossless: ok.every((h) => h.lossless === true),
  };
}

/** Três posições espalhadas pelo miolo (30%, 50% e 70%): a capa e os créditos costumam ser diferentes. */
const spread = (n) => [...new Set([0.3, 0.5, 0.7].map((f) => Math.min(n - 1, Math.floor(n * f))))];

// ── ZIP (CBZ e EPUB) ─────────────────────────────────────────────────────

const zipPages = (zip) => {
  const images = zip.entries.filter((e) => isImageName(e.name) && !isJunk(e.name) && e.size > 0);
  const by = new Map(images.map((e) => [e.name, e]));
  return sortPages(images.map((e) => e.name)).map((n) => by.get(n));
};

/** EPUB de texto (poucas imagens perto do tamanho do arquivo) não tem "páginas" para medir. */
const looksLikePages = (count, bytes, size) => count >= 8 && bytes >= size * 0.5;

async function probeZip(peek, ext, signal) {
  const zip = await openRemoteZip(peek.source, { signal, chunkSize: PEEK });
  try {
    const pages = zipPages(zip);
    const bytes = pages.reduce((n, e) => n + e.packed, 0);
    if (!pages.length || (ext === 'epub' && !looksLikePages(pages.length, bytes, peek.size))) return { kind: 'text' };
    const heads = [];
    for (const i of spread(pages.length)) {
      const e = pages[i];
      const local = await peek.read(e.offset, 30);
      if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) continue;
      heads.push(await imageHead(peek, e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), e.packed, e.method));
    }
    return summarize({ kind: 'pages', pages: pages.length, exact: ext !== 'epub', pageBytes: median(pages.map((e) => e.packed)) }, heads);
  } finally { zip.close(); }
}

// ── MOBI e AZW3 ──────────────────────────────────────────────────────────

/** A tabela de registros e quais deles parecem páginas (imagens grandes, sem as cópias repetidas). */
async function mobiRecords(peek) {
  let head = await peek.read(0, PEEK);
  if (head.length < 86 || !['BOOKMOBI', 'TEXtREAd'].includes(head.toString('latin1', 60, 68))) return null;
  const n = head.readUInt16BE(76);
  if (78 + n * 8 > head.length) head = await peek.read(0, 78 + n * 8);
  if (78 + n * 8 > head.length) return null;
  const offs = [];
  for (let i = 0; i < n; i++) offs.push(head.readUInt32BE(78 + i * 8));
  const sizeOf = (i) => (i + 1 < n ? offs[i + 1] : peek.size) - offs[i];
  const rec0 = await peek.read(offs[0], Math.min(sizeOf(0), PEEK));
  const first = rec0.length >= 112 && rec0.toString('latin1', 16, 20) === 'MOBI' ? rec0.readUInt32BE(108) : 0xffffffff;
  if (first >= n) return { offs, sizeOf, pages: [], cover: null };
  // A capa: os dados extras do cabeçalho (EXTH, item 201) dizem qual imagem é, contando da primeira
  let cover = null;
  if (rec0.length >= 132 && (rec0.readUInt32BE(128) & 0x40)) {
    const at = 16 + rec0.readUInt32BE(20);
    if (at + 12 <= rec0.length && rec0.toString('latin1', at, at + 4) === 'EXTH') {
      const count = rec0.readUInt32BE(at + 8);
      for (let k = 0, p = at + 12; k < count && p + 8 <= rec0.length; k++) {
        const len = rec0.readUInt32BE(p + 4);
        if (len < 8) break;
        if (rec0.readUInt32BE(p) === 201 && len >= 12) { const off = rec0.readUInt32BE(p + 8); if (first + off < n) cover = first + off; }
        p += len;
      }
    }
  }
  // O arquivo "duplo" (MOBI antigo + KF8) traz cada imagem duas vezes: a cópia tem o mesmo tamanho exato
  const seen = new Set();
  const pages = [];
  for (let i = first; i < n; i++) {
    const s = sizeOf(i);
    if (s < 8 * 1024 || seen.has(s)) continue;
    seen.add(s);
    pages.push(i);
  }
  return { offs, sizeOf, pages, cover };
}

async function probeMobi(peek) {
  const r = await mobiRecords(peek);
  if (!r) return { kind: 'unknown' };
  const sizes = r.pages.map((i) => r.sizeOf(i));
  if (!looksLikePages(r.pages.length, sizes.reduce((a, b) => a + b, 0), peek.size * 0.5)) return { kind: 'text' };
  const heads = [];
  for (const k of spread(r.pages.length)) {
    // Nem todo registro grande é imagem (há o arquivo de origem, fontes…): tenta os vizinhos
    for (let j = k; j < Math.min(k + 3, r.pages.length); j++) {
      const h = await imageHead(peek, r.offs[r.pages[j]], r.sizeOf(r.pages[j]), 0);
      if (h) { heads.push(h); break; }
    }
  }
  if (!heads.length) return { kind: 'text' };
  return summarize({ kind: 'pages', pages: r.pages.length, exact: false, pageBytes: median(sizes) }, heads);
}

// ── RAR (CBR) ────────────────────────────────────────────────────────────

/** Número de tamanho variável do RAR 5 (7 bits por byte). → [valor, posição seguinte] */
function vint(buf, pos) {
  let v = 0;
  let mul = 1;
  for (let i = 0; i < 10 && pos < buf.length; i++) {
    const b = buf[pos++];
    v += (b & 0x7f) * mul;
    if (!(b & 0x80)) return [v, pos];
    mul *= 128;
  }
  return [v, pos];
}

/**
 * Percorre os cabeçalhos de um RAR a partir do começo, até `max` arquivos.
 * → { files: [{ name, packed, stored, start, locked }], end (chegou ao fim), next (onde parou), solid, locked }
 */
async function rarWalk(peek, max) {
  const sig = await peek.read(0, 8);
  const v5 = sig.length >= 8 && sig.toString('latin1', 0, 4) === 'Rar!' && sig[6] === 1;
  if (!(sig.length >= 7 && sig.toString('latin1', 0, 4) === 'Rar!' && sig[4] === 0x1a && sig[5] === 0x07)) return null;
  const out = { files: [], end: false, next: 0, solid: false, locked: false };
  let pos = v5 ? 8 : 7;
  for (let guard = 0; guard < max * 3 + 8 && out.files.length < max; guard++) {
    if (pos >= peek.size - 7) { out.end = true; break; }
    const hd = await peek.read(pos, 1024);
    if (hd.length < 7) { out.end = true; break; }
    if (v5) {
      let p = 4;
      let hsize; let type; let flags; let extra = 0; let data = 0;
      [hsize, p] = vint(hd, p);
      const body = p;
      [type, p] = vint(hd, p);
      [flags, p] = vint(hd, p);
      if (flags & 1) [extra, p] = vint(hd, p);
      if (flags & 2) [data, p] = vint(hd, p);
      const total = body + hsize;
      if (!hsize || total > 2 * 1024 * 1024) break;
      if (type === 4) { out.locked = true; break; } // cabeçalhos cifrados
      if (type === 5) { out.end = true; break; }
      if (type === 1) { let af; [af] = vint(hd, p); out.solid = !!(af & 4); }
      if (type === 2) {
        let ff; let comp; let nameLen;
        [ff, p] = vint(hd, p);
        [, p] = vint(hd, p); // tamanho descompactado
        [, p] = vint(hd, p); // atributos
        if (ff & 2) p += 4;
        if (ff & 4) p += 4;
        [comp, p] = vint(hd, p);
        [, p] = vint(hd, p); // sistema
        [nameLen, p] = vint(hd, p);
        const name = hd.toString('utf8', p, Math.min(hd.length, p + nameLen));
        if (!(ff & 1)) out.files.push({ name, packed: data, stored: ((comp >> 7) & 7) === 0, start: pos + total, locked: false });
      }
      pos += total + data;
    } else {
      const type = hd[2];
      const flags = hd.readUInt16LE(3);
      const hsize = hd.readUInt16LE(5);
      if (hsize < 7) break;
      if (type === 0x7b) { out.end = true; break; }
      if (type === 0x73) { out.solid = !!(flags & 0x0008); if (flags & 0x0080) { out.locked = true; break; } }
      if (type === 0x74 && hd.length >= 32) {
        const big = flags & 0x100 ? hd.readUInt32LE(32) * 4294967296 : 0;
        const packed = hd.readUInt32LE(7) + big;
        const nameSize = hd.readUInt16LE(26);
        const at = 32 + (flags & 0x100 ? 8 : 0);
        let name = hd.subarray(at, Math.min(hd.length, at + nameSize));
        const zero = name.indexOf(0); // nome em duas partes (a segunda, Unicode compactado): fica a primeira
        if (zero >= 0) name = name.subarray(0, zero);
        const dir = (flags & 0xe0) === 0xe0;
        if (!dir) out.files.push({ name: name.toString('utf8'), packed, stored: hd[25] === 0x30, start: pos + hsize, locked: !!(flags & 0x04) });
        pos += hsize + packed;
      } else pos += hsize + (flags & 0x8000 && hd.length >= 11 ? hd.readUInt32LE(7) : 0);
    }
    out.next = pos;
  }
  if (pos >= peek.size - 7) out.end = true;
  return out;
}

const rarImages = (walk) => walk.files.filter((f) => isImageName(f.name) && !isJunk(f.name) && f.packed > 0);

async function probeRar(peek) {
  // O começo do arquivo já diz se vale continuar (um pedido, quase sempre; mais um ou dois se o
  // primeiro arquivo de dentro não for uma página)
  let start = await rarWalk(peek, 1);
  if (!start) return { kind: 'unknown' };
  if (start.locked) return { kind: 'unknown', note: 'locked' };
  if (!rarImages(start).length && !start.end) start = await rarWalk(peek, 3);
  const head = rarImages(start)[0];
  if (!head || start.solid || !head.stored || head.locked) return { kind: 'unknown', note: 'packed' };
  const walk = await rarWalk(peek, 6);
  const images = rarImages(walk);
  const sizes = images.map((f) => f.packed);
  // Sem índice, o total de páginas sai do peso médio das primeiras (menos a capa, se houver outras)
  const inner = sizes.length > 2 ? sizes.slice(1) : sizes;
  const mean = inner.reduce((a, b) => a + b, 0) / inner.length;
  const pages = walk.end ? images.length : Math.max(images.length, Math.round(peek.size / (mean + 60)));
  const base = { kind: 'pages', pages, exact: walk.end, pageBytes: median(inner) };
  const heads = [];
  for (const f of (images.length > 3 ? images.slice(1) : images).filter((x) => x.stored && !x.locked).slice(0, 3)) heads.push(await imageHead(peek, f.start, f.packed, 0));
  const out = summarize(base, heads);
  return out.w ? out : { kind: 'unknown', note: 'packed' };
}

// ── Para quem chama ──────────────────────────────────────────────────────

/**
 * A medida barata de um arquivo da fonte. ext: a extensão, em minúsculas.
 * → { kind, pages, exact, pageBytes, w, h, type, q, sub, gray, lossless, note, requests }
 *   kind       'pages' (tem páginas para medir) | 'text' (livro de texto) | 'unknown' (não deu para ler)
 *   pages      quantas páginas; exact diz se a conta é exata ou uma estimativa
 *   pageBytes  o peso de uma página típica (a mediana)
 *   w, h       o tamanho em pixels de uma página do miolo (ausente se não deu para ver)
 *   type, q    o formato da página e, no JPEG, a qualidade aproximada com que foi salva
 *   note       'packed' (CBR com as páginas compactadas: só dá para medir baixando) | 'locked' (arquivo com senha)
 *   requests   quantos pedidos foram feitos à fonte
 * o.pdf(source, { signal }): quem lê PDF (a janela escondida do Admin); sem ele, PDF fica 'unknown'.
 */
async function probeRemote(source, ext, { signal, pdf } = {}) {
  const peek = peeker(source, { signal });
  let out;
  if (ZIP_EXT.includes(ext)) out = await probeZip(peek, ext, signal);
  else if (MOBI_EXT.includes(ext)) out = await probeMobi(peek);
  else if (RAR_EXT.includes(ext)) out = await probeRar(peek);
  else if (ext === 'pdf' && pdf) return { requests: 0, ...(await pdf(source, { signal })) };
  else out = { kind: 'unknown' };
  return { ...out, requests: peek.requests() };
}

/**
 * Uma página inteira do arquivo, como está guardada. index: a posição (0 = a primeira); se passar
 * do fim, vem a última.
 * → { data: Buffer, index, pages, exact } | lança um erro amigável quando o formato não deixa.
 * (PDF não passa por aqui: a página é desenhada pelo PDF.js.)
 */
async function samplePage(source, ext, index, { signal } = {}) {
  const want = Math.max(0, Math.floor(index) || 0);
  if (ZIP_EXT.includes(ext)) {
    const zip = await openRemoteZip(source, { signal });
    try {
      const pages = zipPages(zip);
      if (!pages.length) throw userError('Este arquivo não tem páginas em imagem.', 'NO_PAGES');
      const i = Math.min(want, pages.length - 1);
      return { data: await zip.read(pages[i].name), index: i, pages: pages.length, exact: ext !== 'epub' };
    } finally { zip.close(); }
  }
  const big = peeker(source, { signal, chunk: FULL });
  if (MOBI_EXT.includes(ext)) {
    const r = await mobiRecords(peeker(source, { signal }));
    if (!r || !r.pages.length) throw userError('Este arquivo não tem páginas em imagem.', 'NO_PAGES');
    for (let i = Math.min(want, r.pages.length - 1); i < r.pages.length; i++) {
      const data = await big.read(r.offs[r.pages[i]], r.sizeOf(r.pages[i]));
      if (probeImage(data)) return { data, index: i, pages: r.pages.length, exact: false };
    }
    throw userError('Não achei uma página em imagem neste arquivo.', 'NO_PAGES');
  }
  if (RAR_EXT.includes(ext)) {
    const walk = await rarWalk(peeker(source, { signal }), want + 6);
    const images = walk ? rarImages(walk) : [];
    if (!images.length) throw userError('Não foi possível ler as páginas deste CBR sem baixar.', 'NO_PAGES');
    const i = Math.min(want, images.length - 1);
    const f = images[i];
    if (walk.solid || !f.stored || f.locked) throw userError('As páginas deste CBR estão compactadas: só dá para ver baixando o arquivo.', 'PACKED');
    return { data: await big.read(f.start, f.packed), index: i, pages: walk.end ? images.length : null, exact: walk.end };
  }
  throw userError('Não dá para ver uma página deste formato sem baixar.', 'UNSUPPORTED');
}

/**
 * A capa tirada de dentro do arquivo, para quando a fonte não tem uma. Só quando é certa: nos
 * arquivos reais, a "primeira imagem" de um MOBI ou EPUB convertido era uma página qualquer ou a
 * capa genérica do conversor, e uma capa errada é pior do que nenhuma.
 *   CBZ    a primeira página;
 *   EPUB   a imagem chamada "cover", se não for a genérica (bem mais leve que as páginas);
 *   MOBI   a imagem que o cabeçalho diz ser a capa.
 * → Buffer, ou null se o arquivo não diz qual é a capa ou ela passa de maxBytes. (CBR fica de
 * fora; PDF não passa por aqui: a primeira página é desenhada pelo PDF.js.)
 */
async function coverPage(source, ext, { signal, maxBytes = Infinity } = {}) {
  if (ZIP_EXT.includes(ext)) {
    // Pedaços médios: o índice cabe num pedido e a página vem em poucos
    const zip = await openRemoteZip(source, { signal, chunkSize: 128 * 1024 });
    try {
      const pages = zipPages(zip);
      let pick = pages[0];
      if (ext === 'epub') {
        // A imagem chamada "cover" é a capa, a não ser num EPUB de HQ em que ela é bem mais leve que
        // as páginas: aí é a capa genérica que o conversor gera (um título num fundo liso)
        const named = pages.find((e) => /(^|\/)(cover|capa)[^/]*$/i.test(e.name));
        const comic = looksLikePages(pages.length, pages.reduce((n, e) => n + e.packed, 0), source.size);
        pick = named && !(comic && named.packed < 0.25 * median(pages.map((e) => e.packed))) ? named : null;
      }
      return pick && pick.size <= maxBytes ? await zip.read(pick.name) : null;
    } finally { zip.close(); }
  }
  if (!MOBI_EXT.includes(ext)) return null;
  const r = await mobiRecords(peeker(source, { signal }));
  if (r?.cover == null || !(r.sizeOf(r.cover) > 0) || r.sizeOf(r.cover) > maxBytes) return null;
  const data = await peeker(source, { signal, chunk: FULL }).read(r.offs[r.cover], r.sizeOf(r.cover));
  return probeImage(data) ? data : null;
}

module.exports = { probeRemote, samplePage, coverPage, peeker, rarWalk, mobiRecords, summarize, spread, PEEK };
