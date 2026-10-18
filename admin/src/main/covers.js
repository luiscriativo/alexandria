// Capas: a imagem que veio do arquivo (primeira página, capa do EPUB…), uma escolhida no
// computador ou as encontradas na internet (Google Books, Open Library, páginas citadas). Tudo
// vira JPEG de até 1400 px na pasta de capas, sem repetir a mesma imagem em tamanhos diferentes.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const MAX_BYTES = 15 * 1024 * 1024;
const MIN_SIDE = 200;
const NOISE = /logo|icon|avatar|sprite|favicon|badge|emoji|button|spacer|1x1|pixel|tracking|\/\d{2}x\d{2}[/._]|[?&](w|width)=\d{1,2}\b/i;
const SIZE_RE = /[_-]?(\d{2,4})x(\d{2,4})|\/(\d{2,4})px-[^/]*$/gi;

/** Chave que junta variantes de tamanho da mesma imagem, e o maior lado declarado no endereço. */
function variant(url) {
  const p = String(url).split('?')[0].split('#')[0];
  let size = 0;
  for (const m of p.matchAll(SIZE_RE)) size = Math.max(size, ...[m[1], m[2], m[3]].filter(Boolean).map(Number));
  const key = p.replace(SIZE_RE, '').replace(/\/thumb(?=\/)/i, '').replace(/^https?:\/\/[^/]*?([^./]+\.[^./]+)\//, '$1/').toLowerCase();
  return { key, size };
}

/** og:image, twitter:image e image_src de uma página (e algumas outras imagens grandes). */
function imagesFromHtml(html, base, extras = 6) {
  const found = [];
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = {};
    for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[m[1].toLowerCase()] = m[3] ?? m[4];
    const k = (attrs.property || attrs.name || '').toLowerCase();
    if (/^(og:image(:url|:secure_url)?|twitter:image(:src)?)$/.test(k) && attrs.content) found.push(attrs.content.trim());
  }
  const link = /<link\b[^>]*rel=["']image_src["'][^>]*href=["']([^"']+)/i.exec(html);
  if (link) found.push(link[1]);
  const others = [];
  if (extras) {
    for (const m of html.replace(/\\\//g, '/').matchAll(/(?:https?:)?\/\/[^\s"'<>()\\]+?\.(?:jpe?g|png|webp)(?:\?[^\s"'<>()\\]*)?/gi)) {
      if (!NOISE.test(m[0])) others.push(m[0].startsWith('//') ? `https:${m[0]}` : m[0]);
    }
  }
  const abs = (u) => { try { return new URL(u.replace(/&amp;/g, '&'), base).href; } catch { return null; } };
  const main = found.map(abs);
  const rest = others.map(abs).filter((u) => u && !main.includes(u));
  return [...new Set([...main, ...rest.slice(0, extras)])].filter((u) => u && /^https?:/.test(u));
}

async function download(url, signal) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'image/*,text/html;q=0.8,*/*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw new Error('grande demais');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('grande demais');
  return { buf, type: (res.headers.get('content-type') || '').toLowerCase(), finalUrl: res.url || url };
}

const looksLikeImage = (b) => (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50) || b.subarray(0, 4).toString() === 'RIFF' || b.subarray(0, 3).toString() === 'GIF' || b.subarray(4, 12).toString().includes('ftypavif');

/**
 * Baixa e prepara as candidatas. onFound({ file, width, height, source, url, hash }) para cada
 * imagem válida, assim que fica pronta. Devolve quantas encontrou.
 */
async function fetchCandidates({ images = [], pages = [], dir, imaging, signal, onFound, seenHashes = new Set(), log }) {
  fs.mkdirSync(dir, { recursive: true });
  const seenUrl = new Set();
  const seenKey = new Set();
  let found = 0;

  async function handle(url, depth = 0) {
    if (signal?.aborted || seenUrl.has(url)) return;
    const { key } = variant(url);
    if (seenKey.has(key)) return;
    seenUrl.add(url);
    let r;
    try { r = await download(url, signal); } catch (err) { log?.(`capa: falha ao baixar ${url}: ${err.message}`); return; }
    if (/html/.test(r.type) || /^\s*(<!doctype|<html)/i.test(r.buf.subarray(0, 200).toString())) {
      if (depth > 0) return;
      for (const u of imagesFromHtml(r.buf.toString('utf8'), r.finalUrl).slice(0, 10)) await handle(u, depth + 1);
      return;
    }
    if (!looksLikeImage(r.buf)) return;
    const hash = crypto.createHash('sha1').update(r.buf).digest('hex').slice(0, 20);
    if (seenHashes.has(hash) || seenKey.has(key)) return;
    const out = path.join(dir, `${hash}.jpg`);
    let dims = null;
    try { dims = await imaging.toJpegFile(r.buf, out, { maxSide: 1400 }); } catch { dims = null; }
    if (!dims || Math.min(dims.width, dims.height) < MIN_SIDE || Math.max(dims.width, dims.height) / Math.max(1, Math.min(dims.width, dims.height)) > 6) {
      fs.rm(out, { force: true }, () => {});
      return;
    }
    if (seenHashes.has(hash) || seenKey.has(key)) return;
    seenHashes.add(hash);
    seenKey.add(key);
    found++;
    let source = '';
    try { source = new URL(url).hostname.replace(/^www\./, ''); } catch { /* sem origem */ }
    onFound?.({ file: out, width: dims.width, height: dims.height, source, url, hash });
  }

  // Variantes da mesma imagem: tenta a maior (ou a original, sem tamanho) primeiro
  const groups = new Map();
  for (const u of images) {
    const { key, size } = variant(u);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ u, size: size || 1e6 });
  }
  const tasks = [...groups.values()].map((g) => async () => {
    for (const { u } of g.sort((a, b) => b.size - a.size)) {
      if (signal?.aborted || seenKey.has(variant(u).key)) return;
      await handle(u);
    }
  });
  for (const p of pages) tasks.push(() => handle(p));
  // Seis downloads ao mesmo tempo
  const queue = [...tasks];
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length && !signal?.aborted) {
      const t = queue.shift();
      try { await t(); } catch (err) { log?.(`capa: ${err.message}`); }
    }
  }));
  return found;
}

/**
 * Prepara uma imagem (caminho no computador ou Buffer, qualquer formato) como capa JPEG na
 * pasta `dir`. Devolve { file, width, height, source, url, hash }.
 */
async function prepareImage(input, dir, imaging, { source = 'seu computador' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const hash = Buffer.isBuffer(input)
    ? crypto.createHash('sha1').update(input).digest('hex').slice(0, 20)
    : crypto.createHash('sha1').update(`${input}:${fs.statSync(input).size}:${fs.statSync(input).mtimeMs}`).digest('hex').slice(0, 20);
  const out = path.join(dir, `${hash}.jpg`);
  const dims = await imaging.toJpegFile(input, out, { maxSide: 1400 });
  if (!dims) throw Object.assign(new Error('Esta imagem não pôde ser lida. Tente um JPG ou PNG.'), { friendly: true });
  return { file: out, width: dims.width, height: dims.height, source, url: '', hash };
}

/** Apaga as sugestões que não são mais usadas (todas, se keep vier vazio). */
function cleanSuggestions(dir, keep = []) {
  const k = new Set(keep.map((f) => path.resolve(f).toLowerCase()));
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = path.join(dir, n);
    if (!k.has(path.resolve(p).toLowerCase())) fs.rm(p, { force: true }, () => {});
  }
}

module.exports = { variant, imagesFromHtml, fetchCandidates, prepareImage, cleanSuggestions };
