// Converter e juntar (shared/main/convert.js): as páginas de um ou mais arquivos viram um arquivo
// só, em CBZ, CB7, CBT ou PDF, sem regravar as imagens (menos nos dois casos que o PDF obriga).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { rar4Of, rar5Of, zipOf, fakeJpeg, pdfOf, mobiOf } = require('../../scripts/quality-fixtures');

// A pasta temporária do sistema, só para este arquivo de teste: no fim, nada pode ter sobrado nela
const root = tmpDir('alexandria-converter-');
const TEMP = path.join(root, 'temp');
fs.mkdirSync(TEMP);
process.env.TEMP = TEMP;
process.env.TMP = TEMP;
process.env.TMPDIR = TEMP;

const archive = require('../src/main/shared/archive');
const { convert, describeResult, jpegInfo } = require('../src/main/shared/convert');
const { pdfPageImages, readPdfImage } = require('../src/main/shared/pdf-images');

const page = (n, opts = {}) => fakeJpeg(800, 1200, { bytes: 3000 + n, ...opts });
const pagesOf = (first, count) => Array.from({ length: count }, (_, i) => ({ name: `pag ${String(i + 1).padStart(2, '0')}.jpg`, data: page(first + i) }));
const put = (name, data) => { const f = path.join(root, name); fs.writeFileSync(f, data); return f; };
let seq = 0;
const work = () => path.join(root, 'trabalho', String(++seq));
const out = (name) => path.join(root, 'saida', `${++seq}-${name}`);
/** Os tamanhos das páginas de um arquivo gravado, na ordem de leitura (cada página de teste tem um tamanho só dela). */
async function sizesIn(file, format) {
  if (format === 'pdf') { const r = await pdfPageImages(file); assert.equal(r.ok, true); return r.images.map((im) => (im ? readPdfImage(file, im).length : null)); }
  const listing = await archive.listPages(file, format);
  const data = await archive.readEntries(file, listing.pages.map((p) => p.name), format);
  return listing.pages.map((p) => data.get(p.name).length);
}

test('CBR para CBZ, CB7, CBT e PDF: as mesmas páginas, na mesma ordem, sem regravar', async () => {
  const src = put('Tex 012.cbr', rar4Of([...pagesOf(10, 4).reverse(), { name: 'leia.txt', data: Buffer.from('scan') }]));
  for (const to of ['cbz', 'cb7', 'cbt', 'pdf']) {
    const dest = out(`Tex 012.${to}`);
    const seen = [];
    const r = await convert({ sources: [{ file: src, format: 'cbr' }], out: dest, to, workDir: work(), onProgress: (p) => seen.push(p.done) });
    assert.deepEqual([r.pages, r.redrawn, r.recoded, r.perSource], [4, 0, 0, [4]], to);
    assert.equal(r.bytes, fs.statSync(dest).size, to);
    assert.deepEqual(await sizesIn(dest, to), [3010, 3011, 3012, 3013], to);
    assert.deepEqual(seen, [1, 2, 3, 4], to);
    if (to !== 'pdf') assert.deepEqual((await archive.listPages(dest, to)).pages.map((p) => p.name), ['0001.jpg', '0002.jpg', '0003.jpg', '0004.jpg'], to);
    assert.match(describeResult(r, 'CBR'), /^CBR → 4 páginas em .*sem regravar\.$/);
  }
});

test('o mesmo arquivo convertido duas vezes dá o mesmo resultado, byte a byte (a importação reconhece o que já entrou)', async () => {
  const src = put('igual.cbr', rar5Of(pagesOf(20, 3)));
  for (const to of ['cbz', 'cbt', 'pdf']) {
    const a = out(`a.${to}`);
    const b = out(`b.${to}`);
    await convert({ sources: [{ file: src }], out: a, to, workDir: work() });
    await new Promise((r) => setTimeout(r, 1100)); // outro segundo no relógio
    await convert({ sources: [{ file: src }], out: b, to, workDir: work() });
    assert.ok(fs.readFileSync(a).equals(fs.readFileSync(b)), to);
  }
});

test('volume com um compactado por capítulo vira um CBZ só, com os capítulos em sequência', async () => {
  const volume = put('Volume 01.rar', rar4Of([
    { name: 'Ping Vol.01-Cap.10.rar', data: rar4Of(pagesOf(30, 2)) },
    { name: 'Ping Vol.01-Cap.01.rar', data: rar5Of(pagesOf(10, 3)) },
    { name: 'Ping Vol.01-Cap.02.rar', data: rar4Of(pagesOf(20, 2)) },
  ]));
  const dest = out('Volume 01.cbz');
  const r = await convert({ sources: [{ file: volume, format: 'cbr' }], out: dest, to: 'cbz', workDir: work() });
  assert.equal(r.pages, 7);
  assert.deepEqual(await sizesIn(dest, 'cbz'), [3010, 3011, 3012, 3020, 3021, 3030, 3031]);
  const listing = await archive.listPages(dest, 'cbz');
  assert.equal(listing.parts, 0, 'o resultado tem as páginas soltas, sem compactado dentro');
});

test('juntar: CBZ, CBR e uma pasta de imagens entram na ordem da lista, num arquivo só', async () => {
  const a = put('cap 1.cbz', zipOf(pagesOf(10, 2)));
  const b = put('cap 2.cbr', rar4Of(pagesOf(20, 3)));
  const dir = path.join(root, 'cap 3');
  fs.mkdirSync(dir);
  for (const p of pagesOf(30, 2)) fs.writeFileSync(path.join(dir, p.name), p.data);
  const before = fs.readdirSync(dir);
  for (const to of ['cbz', 'pdf']) {
    const dest = out(`juntos.${to}`);
    const r = await convert({ sources: [{ file: b, format: 'cbr' }, { file: dir, folder: true }, { file: a, format: 'cbz' }], out: dest, to, workDir: work() });
    assert.deepEqual([r.pages, r.perSource], [7, [3, 2, 2]], to);
    assert.deepEqual(await sizesIn(dest, to), [3020, 3021, 3022, 3030, 3031, 3010, 3011], to);
  }
  assert.deepEqual(fs.readdirSync(dir), before, 'a pasta de imagens do usuário fica como estava');
  assert.ok(fs.existsSync(a) && fs.existsSync(b), 'os originais continuam no lugar');
});

test('PDF de HQ para CBZ: a página que é um JPEG inteiro sai como está; a que não é, é desenhada', async () => {
  const jpgs = [page(1), page(2), page(3)];
  const pdf = put('scan.pdf', pdfOf(jpgs));
  const dest = out('scan.cbz');
  let drawn = 0;
  const r = await convert({ sources: [{ file: pdf, format: 'pdf' }], out: dest, to: 'cbz', workDir: work(), renderPdfPage: async () => { drawn++; return null; } });
  assert.deepEqual([r.pages, r.redrawn, drawn], [3, 0, 0]);
  assert.deepEqual(await sizesIn(dest, 'cbz'), [3001, 3002, 3003]);

  // Um PDF que este leitor não entende (ou com páginas que não são uma imagem só): tudo desenhado
  const odd = put('estranho.pdf', Buffer.from('%PDF-1.7\nnada que se leia aqui\n%%EOF'));
  const dest2 = out('estranho.cbz');
  const render = async (file, i) => ({ pages: 4, text: 0, image: { buffer: page(40 + i), width: 800, height: 1200 } });
  const r2 = await convert({ sources: [{ file: odd, format: 'pdf' }], out: dest2, to: 'cbz', workDir: work(), renderPdfPage: render });
  assert.deepEqual([r2.pages, r2.redrawn], [4, 4]);
  assert.deepEqual(await sizesIn(dest2, 'cbz'), [3040, 3041, 3042, 3043]);
  assert.match(describeResult(r2), /todas desenhadas de novo a partir do PDF/);

  // Sem quem desenhe, o PDF que precisa ser desenhado é recusado com um motivo que se entende
  await assert.rejects(convert({ sources: [{ file: odd, format: 'pdf' }], out: out('x.cbz'), to: 'cbz', workDir: work() }), (e) => e.friendly && /não pôde ser lido/.test(e.message));
});

test('livro de texto não é convertido: PDF de texto, EPUB de texto e MOBI de texto', async () => {
  const pdf = put('livro.pdf', Buffer.from('%PDF-1.7\nsem imagens\n%%EOF'));
  const render = async (file, i) => ({ pages: 40, text: 1800, image: { buffer: page(i), width: 800, height: 1200 } });
  const dest = out('livro.cbz');
  await assert.rejects(convert({ sources: [{ file: pdf, format: 'pdf' }], out: dest, to: 'cbz', workDir: work(), renderPdfPage: render }), (e) => e.friendly && e.code === 'TEXT_BOOK');
  assert.equal(fs.existsSync(dest), false, 'o arquivo pela metade não fica');

  const epub = put('romance.epub', zipOf([
    { name: 'mimetype', data: Buffer.from('application/epub+zip') },
    { name: 'META-INF/container.xml', data: Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>') },
    { name: 'OEBPS/content.opf', data: Buffer.from('<package><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>') },
    { name: 'OEBPS/c1.xhtml', data: Buffer.from(`<html><body>${'<p>Era uma vez um livro só de texto.</p>'.repeat(400)}</body></html>`) },
  ]));
  await assert.rejects(convert({ sources: [{ file: epub, format: 'epub' }], out: out('romance.cbz'), to: 'cbz', workDir: work() }), (e) => e.friendly && e.code === 'TEXT_BOOK');
  const mobi = put('romance.mobi', mobiOf([], { text: 'Texto do livro. '.repeat(4000) }));
  await assert.rejects(convert({ sources: [{ file: mobi, format: 'mobi' }], out: out('romance2.cbz'), to: 'cbz', workDir: work() }), (e) => e.friendly && e.code === 'TEXT_BOOK');
});

test('EPUB e MOBI de imagens viram CBZ com as páginas na ordem de leitura', async () => {
  const imgs = Array.from({ length: 9 }, (_, i) => page(50 + i, { bytes: 9000 + i }));
  // Os nomes das imagens estão fora de ordem de propósito: vale a ordem dos capítulos
  const names = ['z9', 'a2', 'm5', 'b7', 'k1', 'c8', 'd3', 'y6', 'e4'];
  const opf = `<package><manifest>${names.map((n, i) => `<item id="p${i}" href="p${i}.xhtml" media-type="application/xhtml+xml"/><item id="i${i}" href="img/${n}.jpg" media-type="image/jpeg"/>`).join('')}</manifest><spine>${names.map((_, i) => `<itemref idref="p${i}"/>`).join('')}</spine></package>`;
  const epub = put('hq.epub', zipOf([
    { name: 'mimetype', data: Buffer.from('application/epub+zip') },
    { name: 'META-INF/container.xml', data: Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>') },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
    ...names.map((n, i) => ({ name: `OEBPS/p${i}.xhtml`, data: Buffer.from(`<html><body><img src="img/${n}.jpg"/></body></html>`) })),
    ...names.map((n, i) => ({ name: `OEBPS/img/${n}.jpg`, data: imgs[i] })),
  ]));
  const dest = out('hq.cbz');
  const r = await convert({ sources: [{ file: epub, format: 'epub' }], out: dest, to: 'cbz', workDir: work() });
  assert.equal(r.pages, 9);
  assert.deepEqual(await sizesIn(dest, 'cbz'), imgs.map((b) => b.length));

  const mobi = put('hq.mobi', mobiOf(imgs));
  const dest2 = out('hq-mobi.cbz');
  const r2 = await convert({ sources: [{ file: mobi, format: 'mobi' }], out: dest2, to: 'cbz', workDir: work() });
  assert.equal(r2.pages, 9);
  assert.deepEqual(await sizesIn(dest2, 'cbz'), imgs.map((b) => b.length));
});

test('para PDF: JPEG entra como está; PNG e JPEG em CMYK são regravados por quem souber; sem isso, o motivo aparece', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 1)]);
  const src = put('misto.cbz', zipOf([{ name: '01.jpg', data: page(1) }, { name: '02.png', data: png }, { name: '03.jpg', data: page(3, { gray: true }) }]));
  const dest = out('misto.pdf');
  const recoded = page(77);
  const asked = [];
  const r = await convert({ sources: [{ file: src, format: 'cbz' }], out: dest, to: 'pdf', workDir: work(), toJpeg: async (input, opts) => { asked.push([input.length, opts.quality]); return { buffer: recoded, width: 800, height: 1200 }; } });
  assert.deepEqual([r.pages, r.recoded, asked], [3, 1, [[608, 0.92]]]);
  const back = await pdfPageImages(dest);
  assert.deepEqual(back.images.map((im) => [readPdfImage(dest, im).length, im.gray]), [[3001, false], [3077, false], [3003, true]]);
  assert.match(describeResult(r), /1 regravadas em JPEG/);

  await assert.rejects(convert({ sources: [{ file: src, format: 'cbz' }], out: out('sem.pdf'), to: 'pdf', workDir: work() }), (e) => e.friendly && /página 2 não é JPEG/.test(e.message));
  assert.deepEqual(jpegInfo(page(1)), { width: 800, height: 1200, components: 3, bits: 8 });
});

test('o que é recusado diz por quê: CBR como destino, pacote de PDFs, arquivo estragado; e cancelar não deixa nada', async () => {
  const src = put('ok.cbz', zipOf(pagesOf(1, 2)));
  await assert.rejects(convert({ sources: [{ file: src }], out: out('x.cbr'), to: 'cbr', workDir: work() }), (e) => e.friendly && /formato RAR é fechado/.test(e.message));
  const pack = put('pacote.zip', zipOf([{ name: 'a.pdf', data: Buffer.from('%PDF-1.4') }, { name: 'b.pdf', data: Buffer.from('%PDF-1.4') }]));
  await assert.rejects(convert({ sources: [{ file: src }, { file: pack, format: 'cbz' }], out: out('y.cbz'), to: 'cbz', workDir: work() }), (e) => e.friendly && /"pacote\.zip": Este arquivo é um pacote com 2 obras/.test(e.message));
  const broken = put('cortado.cbz', Buffer.from('PK\x03\x04 cortado no meio do download'));
  await assert.rejects(convert({ sources: [{ file: broken, format: 'cbz' }], out: out('z.cbz'), to: 'cbz', workDir: work() }), (e) => e.friendly && /corrompido ou incompleto/.test(e.message));

  const ac = new AbortController();
  const dest = out('cancelado.cbz');
  const dir = work();
  await assert.rejects(convert({ sources: [{ file: put('grande.cbz', zipOf(pagesOf(1, 30))) }], out: dest, to: 'cbz', workDir: dir, signal: ac.signal, onProgress: (p) => { if (p.done === 5) ac.abort(); } }), (e) => e.name === 'AbortError');
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(dir), false);
});

test('nada sobra: a pasta de trabalho some e a pasta temporária do sistema fica vazia', async () => {
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(os.tmpdir(), TEMP);
  assert.deepEqual(fs.readdirSync(TEMP), []);
  assert.deepEqual(fs.existsSync(path.join(root, 'trabalho')) ? fs.readdirSync(path.join(root, 'trabalho')) : [], []);
});
