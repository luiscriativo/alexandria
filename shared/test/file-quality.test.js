// Medir um arquivo e comparar duas versões (file-quality.js) e a medida dos livros de texto
// (text-quality.js). As HQs de teste têm páginas desenhadas e salvas de verdade (sharp); os
// livros são EPUB e MOBI montados aqui.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { pageMetrics, grayOfRgba } = require('../main/image-quality');
const { measureFile, compareMeasures, present, pickPair, findPage, addSample, summarizeJudges, QualityStore, compareVersions } = require('../main/file-quality');
const { textStats, epubText, mobiText, fb2Text, palmdoc, compareText, textWarnings } = require('../main/text-quality');
const { openRemoteZip } = require('../main/remote-zip');
const { zipOf, mobiOf, rar4Of, fakeJpeg, sourceOf } = require('../../scripts/quality-fixtures');

const W = 1000;
const H = 1536;
function rnd(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

/** Uma página de HQ de mentira: quadros, traço, letras e retícula. */
function pageSvg(seed) {
  const r = rnd(seed);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#f5f0e2"/><defs><pattern id="d" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3.5" cy="3.5" r="1.7" fill="#2a2a2a"/></pattern></defs>`;
  for (let i = 0; i < 6; i++) {
    const x = 40 + (i % 2) * 480;
    const y = 40 + Math.floor(i / 2) * 498;
    s += `<rect x="${x}" y="${y}" width="440" height="458" fill="${['#e7d8ae', '#cfe3ea', '#f1c7bd', '#dcdcdc', '#ffffff', '#b9d3c2'][i]}" stroke="#111" stroke-width="4"/>`;
    if (i % 2 === 0) s += `<rect x="${x + 220}" y="${y + 40}" width="200" height="230" fill="url(#d)"/>`;
    for (let k = 0; k < 30; k++) s += `<path d="M${x + r() * 440} ${y + r() * 458} Q${x + r() * 440} ${y + r() * 458} ${x + r() * 440} ${y + r() * 458}" stroke="#111" stroke-width="${0.8 + r() * 2.2}" fill="none"/>`;
    for (let k = 0; k < 4; k++) s += `<text x="${x + 20}" y="${y + 50 + k * 26}" font-family="Arial, sans-serif" font-weight="700" font-size="17" fill="#111">A MARE SUBIU DE NOVO ${Math.floor(r() * 999)}</text>`;
  }
  return `${s}</svg>`;
}

const masters = new Map();
const master = async (seed) => { if (!masters.has(seed)) masters.set(seed, await sharp(Buffer.from(pageSvg(seed))).png().toBuffer()); return masters.get(seed); };

// Os ganchos que o Admin e o servidor dão (aqui, com o sharp)
const hooks = {
  imageMetrics: async (buf) => {
    const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { width: info.width, height: info.height, metrics: pageMetrics(grayOfRgba(data, info.width, info.height), info.width, info.height) };
  },
  pageGray: async (buf) => {
    const r = await sharp(buf).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    return Uint8Array.from({ length: 72 }, (_, i) => r.data[i * r.info.channels]);
  },
};

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-fq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Um CBZ de `count` páginas: render(mestre) → a página como o arquivo a guarda. */
async function cbz(dir, name, count, render) {
  const entries = [];
  for (let i = 0; i < count; i++) entries.push({ name: `p${String(i + 1).padStart(3, '0')}.jpg`, data: await render(await master(40 + i)) });
  const file = path.join(dir, name);
  fs.writeFileSync(file, zipOf(entries));
  return file;
}
const sharpPage = (m) => sharp(m).jpeg({ quality: 90 }).toBuffer();
const stretched = async (m) => sharp(await sharp(m).resize(W / 2).png().toBuffer()).resize(W * 2, H * 2, { kernel: 'cubic' }).jpeg({ quality: 92 }).toBuffer();

test('HQ no disco: páginas, tamanho, compressão e a nota das páginas do miolo', async (t) => {
  const dir = tmp(t);
  const saved = [];
  const q = await measureFile({ ext: 'cbz', file: await cbz(dir, 'boa.cbz', 10, sharpPage) }, { ...hooks, saveSample: async (data, type, index) => { saved.push([type, index]); return path.join(dir, `p${index}.jpg`); } });
  assert.equal(q.kind, 'pages');
  assert.deepEqual([q.pages, q.exact, q.w, q.h, q.type], [10, true, W, H, 'jpeg']);
  assert.ok(q.q >= 85 && q.q <= 95, `qualidade ${q.q}`);
  // Três páginas do miolo (30%, 50% e 70%), todas medidas e guardadas
  assert.deepEqual(saved, [['jpeg', 3], ['jpeg', 5], ['jpeg', 7]]);
  assert.deepEqual(Object.keys(q.pxPages), ['3', '5', '7']);
  assert.deepEqual([q.px.scale, q.px.soft, q.px.blocky, q.px.unknown], [1, false, false, false]);
  assert.equal(q.samples.length, 3);
  assert.ok(q.samples.every((s) => s.look?.length === 64 && s.file));
  const p = present(q);
  assert.deepEqual(p.lines.map((l) => l[0]), ['Páginas', 'Página', 'Detalhe real', 'Compressão']);
  assert.equal(p.lines[1][1], `${W} × ${H} px`);
  assert.deepEqual(p.warnings, []);
});

test('duas versões de uma HQ: ganha a de detalhe de verdade, não a de página maior', async (t) => {
  const dir = tmp(t);
  const good = await measureFile({ ext: 'cbz', file: await cbz(dir, 'boa.cbz', 10, sharpPage) }, hooks);
  const big = await measureFile({ ext: 'cbz', file: await cbz(dir, 'esticada.cbz', 10, stretched) }, hooks);
  assert.deepEqual([big.w, big.h], [W * 2, H * 2]);
  assert.equal(big.px.soft, true);
  assert.deepEqual(present(big).warnings.map((w) => w.text), ['Ampliada ou borrada']);
  // A esticada já estava no acervo e chega a boa: fica a nova
  const v = compareMeasures(big, good);
  assert.equal(v.better, 'new');
  assert.match(v.why, /mais detalhe de verdade/);
  assert.match(v.why, /ampliada ou está borrada/);
  assert.equal(v.caution, null);
  // Ao contrário, fica a que já estava
  assert.equal(compareMeasures(good, big).better, 'old');
  // A mesma versão dos dois lados: equivalentes
  assert.equal(compareMeasures(good, good).better, 'same');
});

test('comparação de HQ: menos páginas vira um aviso, e sem medida não há veredito', async (t) => {
  const dir = tmp(t);
  const full = await measureFile({ ext: 'cbz', file: await cbz(dir, 'inteira.cbz', 12, stretched) }, hooks);
  const short = await measureFile({ ext: 'cbz', file: await cbz(dir, 'curta.cbz', 9, sharpPage) }, hooks);
  const v = compareMeasures(full, short);
  assert.equal(v.better, 'new');
  assert.equal(v.caution.side, 'new');
  assert.match(v.caution.text, /3 páginas a menos \(9 contra 12\)/);
  // CBR que só está no canal: as páginas vêm compactadas
  const none = compareMeasures({ kind: 'unknown', note: 'packed' }, short);
  assert.equal(none.better, null);
  assert.match(none.why, /só dá para medir baixando/);
  assert.equal(present({ kind: 'unknown', note: 'packed' }).note, 'packed');
  // Sem a página conferida dos dois lados, a conta é pelos números e o texto diz isso
  const noPx = { ...short, px: undefined, pxPages: undefined };
  assert.match(compareMeasures(noPx, { ...full, px: undefined }).why, /pelos números do arquivo/);
});

test('as duas páginas para pôr lado a lado: a mesma página, procurada nas vizinhas do outro arquivo', async (t) => {
  const dir = tmp(t);
  const save = (tag) => async (data, type, index) => { const f = path.join(dir, `${tag}-${index}.jpg`); fs.writeFileSync(f, data); return f; };
  // Páginas bem diferentes entre si: faixas escuras de alto a baixo, num desenho próprio de cada uma
  const BARS = [0x35, 0x4a, 0x93, 0x2c, 0xa5, 0x59, 0x66, 0x1b, 0xc3, 0x78];
  const distinct = async (i) => sharp(await master(40 + i)).composite([...Array(8).keys()].filter((k) => BARS[i] & (1 << k)).map((k) => ({ input: { create: { width: W / 8, height: H, channels: 3, background: '#111111' } }, left: k * (W / 8), top: 0 }))).png().toBuffer();
  const make = async (name, first, render) => {
    const entries = first ? [{ name: 'p000.jpg', data: await sharpPage(await master(7)) }] : [];
    for (let i = 0; i < 10; i++) entries.push({ name: `p${String(i + 1).padStart(3, '0')}.jpg`, data: await render(await distinct(i)) });
    fs.writeFileSync(path.join(dir, name), zipOf(entries));
    return path.join(dir, name);
  };
  const a = await measureFile({ ext: 'cbz', file: await make('a.cbz', false, sharpPage) }, { ...hooks, saveSample: save('a') });
  // A outra versão tem uma página a mais no começo: as mesmas páginas caem uma posição adiante,
  // e as páginas de amostra (30%, 50% e 70% de cada arquivo) deixam de coincidir
  const fileB = await make('b.cbz', true, stretched);
  let b = await measureFile({ ext: 'cbz', file: fileB }, { ...hooks, saveSample: save('b') });
  assert.equal(pickPair(a, b).matched, false);
  const ref = a.samples[1];
  const found = await findPage({ ext: 'cbz', file: fileB }, ref.look, ref.index / a.pages, b.pages, { ...hooks, saveSample: save('b') });
  assert.equal(found.index, ref.index + 1);
  assert.equal(found.judge.soft, true);
  b = addSample(b, found);
  const pair = pickPair(a, b);
  assert.deepEqual([pair.matched, pair.old.index, pair.fresh.index], [true, ref.index, ref.index + 1]);
  assert.equal(Object.keys(b.pxPages).length, 4);
  // Sem amostras de um dos lados, não há par; e no canal não se procura
  assert.equal(pickPair(a, { kind: 'unknown' }), null);
  assert.equal(await findPage({ ext: 'cbz' }, ref.look, 0.5, 10, hooks), null);
});

test('arquivo do canal: a medida barata e uma página só', async () => {
  const entries = [];
  for (let i = 0; i < 10; i++) entries.push({ name: `p${i}.jpg`, data: await sharpPage(await master(40 + i)) });
  const src = sourceOf(zipOf(entries));
  const q = await measureFile({ ext: 'cbz', source: src, remote: true }, hooks);
  assert.deepEqual([q.kind, q.pages, q.w, q.h], ['pages', 10, W, H]);
  assert.deepEqual(Object.keys(q.pxPages), ['5']);
  assert.ok(src.bytes < src.size * 0.5, `leu ${src.bytes} de ${src.size}`);
});

test('a nota das páginas: vale a que mostrou mais detalhe; degraus de compressão em qualquer uma', () => {
  assert.deepEqual(summarizeJudges({ 3: { scale: 0.5, soft: true, blocky: false, unknown: false }, 5: { scale: 1, soft: false, blocky: true, unknown: false } }), { scale: 1, soft: false, blocky: true, unknown: false, index: 5 });
  assert.equal(summarizeJudges({ 2: { scale: 1, unknown: true } }).unknown, true);
});

test('comparar duas versões: mede as duas, guarda as medidas, e o CBR que só está no canal oferece baixar', async (t) => {
  const dir = tmp(t);
  const store = new QualityStore(path.join(dir, 'medidas'));
  const good = await cbz(dir, 'boa.cbz', 10, sharpPage);
  const big = await cbz(dir, 'esticada.cbz', 10, stretched);
  let calls = 0;
  const counting = { ...hooks, imageMetrics: (buf) => { calls++; return hooks.imageMetrics(buf); } };
  const fresh = { key: 'nova', ext: 'cbz', file: big };
  const r = await compareVersions({ store, hooks: counting, fresh, old: { key: 'antiga', ext: 'cbz', file: good } });
  assert.equal(r.state, 'done');
  assert.equal(r.verdict.better, 'old');
  assert.deepEqual(r.fresh.warnings.map((w) => w.text), ['Ampliada ou borrada']);
  assert.equal(r.pair.matched, true);
  assert.ok(fs.existsSync(r.pair.old.file) && fs.existsSync(r.pair.fresh.file));
  assert.equal(path.dirname(r.pair.old.file), store.samplesDir);
  assert.equal(r.download, null);
  // De novo: as medidas guardadas servem, nada é medido outra vez
  const before = calls;
  assert.equal((await compareVersions({ store, hooks: counting, fresh, old: { key: 'antiga', ext: 'cbz', file: good } })).verdict.better, 'old');
  assert.equal(calls, before);
  // E continuam valendo depois de fechar e abrir
  store.flush();
  assert.equal(new QualityStore(path.join(dir, 'medidas')).get('antiga').kind, 'pages');

  // O que já estava é um CBR com as páginas compactadas, só no canal: sem medida, com a oferta de baixar
  const packed = sourceOf(rar4Of(Array.from({ length: 6 }, (_, i) => ({ name: `p${i}.jpg`, data: fakeJpeg(1000, 1500) })), { method: 0x33 }));
  const remote = { key: 'cbr', ext: 'cbr', source: async () => packed, size: packed.size };
  const r2 = await compareVersions({ store, hooks, fresh, old: remote });
  assert.equal(r2.old.note, 'packed');
  assert.equal(r2.verdict.better, null);
  assert.match(r2.verdict.why, /só dá para medir baixando/);
  assert.deepEqual(r2.download, { size: packed.size });
  assert.ok(packed.requests <= 2, `${packed.requests} pedidos`);
  // Baixado para medir (aqui, um arquivo que abre): a medida "só baixando" deixa de valer
  const r3 = await compareVersions({ store, hooks, fresh, old: { ...remote, ext: 'cbz' }, oldFile: good });
  assert.equal(r3.verdict.better, 'old');
  assert.equal(r3.download, null);
  // As páginas de amostra saíram do disco: a medida não vale mais
  fs.rmSync(store.samplesDir, { recursive: true, force: true });
  assert.equal(store.get('antiga'), null);
});

// ── Livros de texto ──────────────────────────────────────────────────────

const PARA = 'Era uma vez um reino distante, onde os rios corriam devagar e as tardes demoravam a acabar.';
const chapter = (title, paras) => `<html><head><title>${title}</title><style>p { margin: 0 }</style></head><body><h1>${title}</h1>${paras.map((p) => `<p>${p}</p>`).join('\n')}</body></html>`;
/** As mesmas frases, cortadas em linhas como numa conversão de PDF (cada linha virou um parágrafo). */
const brokenParas = (paras) => paras.flatMap((p) => { const w = p.split(' '); const out = []; for (let i = 0; i < w.length; i += 6) out.push(w.slice(i, i + 6).join(' ')); return out; });

function epub({ chapters = 6, paras = 40, broken = false, toc = true } = {}) {
  const list = Array.from({ length: chapters }, (_, c) => Array.from({ length: paras }, (_, i) => `${PARA} Capítulo ${c + 1}, parágrafo ${i + 1}.`));
  const items = list.map((_, c) => `<item id="c${c}" href="Text/c${c}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Livro</dc:title></metadata><manifest>${items}${toc ? '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : ''}<item id="capa" href="Images/capa.jpg" media-type="image/jpeg"/></manifest><spine>${list.map((_, c) => `<itemref idref="c${c}"/>`).join('')}</spine></package>`;
  const ncx = `<ncx><navMap>${list.map((_, c) => `<navPoint id="n${c}"><navLabel><text>Capítulo ${c + 1}</text></navLabel><content src="Text/c${c}.xhtml"/></navPoint>`).join('')}</navMap></ncx>`;
  return zipOf([
    { name: 'mimetype', data: Buffer.from('application/epub+zip') },
    { name: 'META-INF/container.xml', data: Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>') },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
    ...(toc ? [{ name: 'OEBPS/toc.ncx', data: Buffer.from(ncx) }] : []),
    { name: 'OEBPS/Images/capa.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
    ...list.map((ps, c) => ({ name: `OEBPS/Text/c${c}.xhtml`, data: Buffer.from(chapter(`Capítulo ${c + 1}`, broken ? brokenParas(ps) : ps)) })),
  ], { deflate: true });
}
const measureEpub = async (buf) => { const zip = await openRemoteZip(sourceOf(buf)); try { return await epubText(zip); } finally { zip.close(); } };

test('texto: palavras, parágrafos quebrados no meio da frase e palavras com número no meio', () => {
  const whole = textStats([chapter('Um', [PARA, 'Ele disse: &ldquo;vou embora&rdquo;.', 'E foi.'])]);
  assert.equal(whole.broken, 0);
  assert.equal(whole.headings, 1);
  // O título da página (<head>) e o estilo não contam como texto
  assert.equal(whole.words, 1 + PARA.split(' ').length + 4 + 2);
  const cut = textStats([chapter('Um', brokenParas([PARA, PARA, PARA]))]);
  assert.ok(cut.broken > 0.5, `quebrados ${cut.broken}`);
  assert.ok(textStats(['<p>Ele c0m a m&atilde;o no b0lso, olhava o 1ago.</p>']).odd > 1000);
  // Entidade com nome não parte a palavra em duas
  assert.equal(textStats(['<p>Jo&atilde;o n&Atilde;O foi</p>']).words, 3);
});

test('EPUB de texto: conta o texto na ordem de leitura e as entradas do sumário', async () => {
  const q = await measureEpub(epub());
  assert.equal(q.kind, 'text');
  assert.equal(q.chapters, 6);
  assert.equal(q.images, 1);
  assert.equal(q.paragraphs, 6 * 41);
  assert.equal(q.broken, 0);
  assert.deepEqual(textWarnings(q), []);
  assert.deepEqual(present(q).lines.map((l) => l[0]), ['Texto', 'Parágrafos', 'Sumário', 'Imagens']);
  // Pelo arquivo inteiro: o EPUB de texto não tem páginas para medir e cai na medida do texto
  const byFile = await measureFile({ ext: 'epub', source: sourceOf(epub()) }, hooks);
  assert.deepEqual([byFile.kind, byFile.words], ['text', q.words]);
});

test('duas versões de um livro: completa, bem montada, com sumário', async () => {
  const good = await measureEpub(epub());
  const sample = await measureEpub(epub({ chapters: 2 }));
  const fromPdf = await measureEpub(epub({ broken: true }));
  const noToc = await measureEpub(epub({ toc: false }));
  // Amostra: bem menos texto
  let v = compareMeasures(sample, good);
  assert.equal(v.better, 'new');
  assert.match(v.why, /texto mais completo/);
  // Convertido de PDF: o mesmo texto, em linhas soltas
  assert.equal(fromPdf.words, good.words);
  assert.ok(fromPdf.broken > 0.4, `quebrados ${fromPdf.broken}`);
  assert.deepEqual(textWarnings(fromPdf).map((w) => w.text), ['Parágrafos quebrados']);
  v = compareMeasures(good, fromPdf);
  assert.equal(v.better, 'old');
  assert.match(v.why, /acabam no meio da frase/);
  // Sem sumário
  assert.equal(compareText(noToc, good).better, 'b');
  // Iguais no que dá para medir
  assert.equal(compareMeasures(good, good).better, 'same');
  // Texto contra páginas em imagem: não há medida em comum
  assert.equal(compareMeasures(good, { kind: 'pages', pages: 10, h: 1000, w: 700 }).better, null);
});

test('MOBI de texto: lê o texto dos registros; protegido e compressão desconhecida ficam sem medida', () => {
  const text = `<html><body><h2>Um</h2>${Array.from({ length: 30 }, () => `<p>${PARA}</p>`).join('')}<mbp:pagebreak/><h2>Dois</h2><p>${PARA}</p></body></html>`;
  const q = mobiText(mobiOf([], { text }));
  assert.equal(q.kind, 'text');
  assert.equal(q.words, 31 * PARA.split(' ').length + 2);
  assert.equal(q.chapters, 2);
  const locked = mobiOf([], { text });
  locked.writeUInt16BE(2, locked.readUInt32BE(78) + 12);
  assert.deepEqual(mobiText(locked), { kind: 'unknown', note: 'locked' });
  const huff = mobiOf([], { text });
  huff.writeUInt16BE(17480, huff.readUInt32BE(78));
  assert.deepEqual(mobiText(huff), { kind: 'unknown', note: 'packed' });
  assert.equal(mobiText(Buffer.from('nada')).kind, 'unknown');
});

test('compressão PalmDOC: letras, espaço + letra e repetição', () => {
  assert.equal(palmdoc(Buffer.from([0x61, 0x62, 0x63, 0x80, 0x1b])).toString('latin1'), 'abcabcabc');
  assert.equal(palmdoc(Buffer.from([0x6f, 0xe1])).toString('latin1'), 'o a');
  assert.equal(palmdoc(Buffer.from([0x02, 0xc3, 0xa9, 0x21])).toString('utf8'), 'é!');
});

test('FB2: o texto do corpo, sem a descrição nem as imagens embutidas', () => {
  const q = fb2Text(`<FictionBook><description><title-info><annotation><p>Resumo que não conta.</p></annotation></title-info></description><body><section><title><p>Um</p></title><p>${PARA}</p></section><section><p>${PARA}</p></section></body><binary id="c.jpg">QUJD</binary></FictionBook>`);
  assert.deepEqual([q.kind, q.chapters, q.images], ['text', 2, 1]);
  assert.equal(q.words, 1 + 2 * PARA.split(' ').length);
});
