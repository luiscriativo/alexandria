const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { tmpDir } = require('../../scripts/test-tmp');
const { pdfOf, fakeJpeg } = require('../../scripts/quality-fixtures');
const { pdfPageImages, readPdfImage } = require('../main/pdf-images');

const dir = tmpDir('alexandria-pdf-');
let serial = 0;
const save = (buf) => { const file = path.join(dir, `t${++serial}.pdf`); fs.writeFileSync(file, buf); return file; };
const L = (s) => Buffer.from(s, 'latin1');

/**
 * Monta um PDF objeto por objeto. No modo "moderno" (PDF 1.5) os objetos sem stream vão para
 * dentro de um stream de objetos e a tabela é um stream compactado; no clássico, tudo solto e
 * uma tabela "xref" por trecho (um trecho novo a cada table(), como numa atualização incremental).
 */
class PdfMaker {
  constructor({ modern = false } = {}) {
    this.modern = modern;
    this.chunks = [];
    this.len = 0;
    this.offsets = new Map();
    this.fresh = new Set(); // objetos escritos desde a última tabela
    this.packed = new Map(); // objetos que vão para o stream de objetos
    this.next = 3; // 1 é o catálogo e 2 a raiz das páginas
    this.kids = [];
    this.lastXref = -1;
    this.push(`%PDF-${modern ? '1.5' : '1.4'}\n%\xE2\xE3\xCF\xD3\n`);
  }

  id() { return this.next++; }

  push(b) { const buf = Buffer.isBuffer(b) ? b : L(b); this.chunks.push(buf); this.len += buf.length; }

  obj(id, body, { plain = false } = {}) {
    if (this.modern && !plain) { this.packed.set(id, body); return id; }
    this.offsets.set(id, this.len);
    this.fresh.add(id);
    this.push(`${id} 0 obj\n`);
    this.push(body);
    this.push('\nendobj\n');
    return id;
  }

  /** length: o texto que vai no lugar de "/Length n" (uma referência, um valor errado, ou nada). */
  stream(id, dict, data, { length } = {}) {
    const buf = Buffer.isBuffer(data) ? data : L(data);
    return this.obj(id, Buffer.concat([L(`<< ${dict} ${length === undefined ? `/Length ${buf.length}` : length} >>\nstream\n`), buf, L('\nendstream')]), { plain: true });
  }

  /** Tabela clássica com os objetos escritos desde a última. free: números marcados como livres. */
  table(trailer = '', { free = [] } = {}) {
    const at = this.len;
    const lines = new Map([...this.fresh].map((id) => [id, `${String(this.offsets.get(id)).padStart(10, '0')} 00000 n \n`]));
    for (const id of free) lines.set(id, '0000000000 00000 f \n');
    if (this.lastXref < 0) lines.set(0, '0000000000 65535 f \n');
    this.push('xref\n');
    for (const id of [...lines.keys()].sort((a, b) => a - b)) this.push(`${id} 1\n${lines.get(id)}`);
    this.push(`trailer\n<< /Size ${this.next} /Root 1 0 R ${this.lastXref < 0 ? '' : `/Prev ${this.lastXref}`} ${trailer} >>\nstartxref\n${at}\n%%EOF\n`);
    this.fresh.clear();
    this.lastXref = at;
  }

  /** Catálogo e raiz das páginas. */
  tree(pagesExtra = '') {
    this.obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    this.obj(2, `<< /Type /Pages /Kids [${this.kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${this.count ?? this.kids.length} ${pagesExtra} >>`);
  }

  /** Fecha o PDF. hybrid (só no moderno): tabela clássica + tabela compactada apontada por /XRefStm. */
  end({ trailer = '', pagesExtra = '', hybrid = false } = {}) {
    this.tree(pagesExtra);
    if (!this.modern) { this.table(trailer); return Buffer.concat(this.chunks); }
    // o stream de objetos: "número posição" de cada um e, depois, os objetos
    const ids = [...this.packed.keys()];
    const bodies = ids.map((id) => L(String(this.packed.get(id))));
    let off = 0;
    const head = `${ids.map((id, i) => { const s = `${id} ${off}`; off += bodies[i].length + 1; return s; }).join(' ')}\n`;
    const stm = this.id();
    this.stream(stm, `/Type /ObjStm /N ${ids.length} /First ${head.length} /Filter /FlateDecode`, zlib.deflateSync(Buffer.concat([L(head), ...bodies.flatMap((b) => [b, L('\n')])])));
    // a tabela compactada: linhas de 7 bytes (tipo, 4 de posição, 2 de geração/índice), com o "predictor" 12 do PNG
    const xrefId = this.id();
    const at = this.len;
    const rows = new Map();
    ids.forEach((id, i) => rows.set(id, [2, stm, i]));
    if (!hybrid) {
      for (const [id, pos] of this.offsets) rows.set(id, [1, pos, 0]);
      rows.set(xrefId, [1, at, 0]);
      for (let id = 0; id < this.next; id++) if (!rows.has(id)) rows.set(id, [0, 0, id ? 0 : 65535]);
    }
    const order = [...rows.keys()].sort((a, b) => a - b);
    let prev = Buffer.alloc(7);
    const lines = order.map((id) => {
      const [type, a, b] = rows.get(id);
      const row = Buffer.alloc(7);
      row[0] = type;
      row.writeUInt32BE(a, 1);
      row.writeUInt16BE(b, 5);
      const line = Buffer.from([2, ...row.map((v, i) => (v - prev[i]) & 255)]);
      prev = row;
      return line;
    });
    const index = hybrid ? `/Index [${order.map((id) => `${id} 1`).join(' ')}]` : '';
    this.stream(xrefId, `/Type /XRef /Size ${this.next} /W [1 4 2] ${index} /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> ${hybrid ? '' : trailer}`, zlib.deflateSync(Buffer.concat(lines)));
    if (hybrid) this.table(`/XRefStm ${at} ${trailer}`, { free: ids });
    else this.push(`startxref\n${at}\n%%EOF\n`);
    return Buffer.concat(this.chunks);
  }
}

/**
 * Acrescenta uma página de imagem. Sem opções é uma página boa (JPEG 800×1200 numa página 400×600);
 * cada opção troca um pedaço: o desenho (content: texto ou lista de textos, flate), o tamanho do
 * stream da imagem (length: 'ref', 'wrong', 'none'), pedaços a mais nos dicionários (page, res,
 * xobjects, image), o /Contents inteiro (contents), o filtro e a cor da imagem.
 */
function addPage(pdf, o = {}) {
  const width = o.width || 800;
  const height = o.height || 1200;
  const gray = !!o.gray;
  const jpg = o.jpg || fakeJpeg(width, height, { bytes: 700 + pdf.next, gray });
  const media = o.media || [0, 0, 400, 600];
  const page = pdf.id();
  const image = pdf.id();
  const texts = [].concat(o.content ?? `q ${media[2] - media[0]} 0 0 ${media[3] - media[1]} ${media[0]} ${media[1]} cm /Im0 Do Q`);
  const contents = texts.map((t) => pdf.stream(pdf.id(), o.flate ? '/Filter /FlateDecode' : '', o.flate ? zlib.deflateSync(L(t)) : t));
  let length;
  if (o.length === 'ref') length = `/Length ${pdf.obj(pdf.id(), String(jpg.length))} 0 R`;
  else if (o.length === 'wrong') length = '/Length 10';
  else if (o.length === 'none') length = '';
  const xobjects = typeof o.xobjects === 'function' ? o.xobjects(image) : o.xobjects || '';
  pdf.obj(page, `<< /Type /Page /Parent ${o.parent || 2} 0 R ${o.noMedia ? '' : `/MediaBox [${media.join(' ')}]`} ${o.page || ''} `
    + `/Contents ${o.contents || (contents.length === 1 && !o.contentsArray ? `${contents[0]} 0 R` : `[${contents.map((c) => `${c} 0 R`).join(' ')}]`)} `
    + `${o.noRes ? '' : `/Resources << /XObject << /Im0 ${image} 0 R ${xobjects} >> ${o.res || ''} >>`} >>`);
  pdf.stream(image, `/Type /XObject /Subtype ${o.subtype || '/Image'} /Width ${width} /Height ${height} /ColorSpace ${o.cs || (gray ? '/DeviceGray' : '/DeviceRGB')} `
    + `/BitsPerComponent ${o.bpc ?? 8} /Filter ${o.filter || '/DCTDecode'} ${o.image || ''}`, jpg, { length });
  pdf.kids.push(page);
  return { page, image, jpg, width, height, gray };
}

/** Confere o resultado: expected tem, por página, o que addPage devolveu (ou null se a página não serve). */
async function check(buf, expected) {
  const file = save(buf);
  const r = await pdfPageImages(file);
  assert.equal(r.ok, true, `leu o PDF (${r.reason})`);
  assert.equal(r.pages, expected.length);
  assert.equal(r.images.length, expected.length);
  expected.forEach((e, i) => {
    const img = r.images[i];
    if (!e) { assert.equal(img, null, `página ${i + 1} não serve`); return; }
    assert.ok(img, `página ${i + 1} achada`);
    assert.deepEqual([img.width, img.height, img.gray, img.length], [e.width, e.height, e.gray, e.jpg.length], `página ${i + 1}`);
    assert.ok(readPdfImage(file, img).equals(e.jpg), `bytes da página ${i + 1} iguais aos originais`);
    assert.ok(fs.readFileSync(file).subarray(img.offset, img.offset + img.length).equals(e.jpg), `posição da página ${i + 1}`);
  });
  return r;
}

/** Uma página boa e, depois, a página com o defeito: a segunda tem de voltar null. */
async function rejects(o, prepare) {
  const pdf = new PdfMaker();
  const good = addPage(pdf);
  const extra = prepare ? prepare(pdf) : null;
  addPage(pdf, typeof o === 'function' ? o(extra) : o);
  await check(pdf.end(), [good, null]);
}

test('PDF de imagens (tabela clássica): todas as páginas achadas, com os bytes originais', async () => {
  const jpegs = [fakeJpeg(800, 1200, { bytes: 3000 }), fakeJpeg(1000, 1400, { bytes: 5000, gray: true }), fakeJpeg(1600, 1200, { bytes: 2500 })];
  const file = save(pdfOf(jpegs));
  const r = await pdfPageImages(file);
  assert.equal(r.ok, true);
  assert.equal(r.pages, 3);
  assert.deepEqual(r.images.map((i) => [i.width, i.height, i.gray, i.length]), [[800, 1200, false, 3000], [1000, 1400, true, 5000], [1600, 1200, false, 2500]]);
  r.images.forEach((img, i) => assert.ok(readPdfImage(file, img).equals(jpegs[i]), `página ${i + 1}`));
});

test('PDF 1.5: tabela compactada (Flate + predictor 12) e páginas dentro de um stream de objetos', async () => {
  const pdf = new PdfMaker({ modern: true });
  const pages = [addPage(pdf), addPage(pdf, { gray: true, width: 1000, height: 1500, length: 'ref' }), addPage(pdf, { flate: true })];
  const buf = pdf.end();
  assert.ok(!buf.includes('/Type /Page'), 'as páginas não aparecem soltas no arquivo');
  assert.ok(!buf.includes('trailer'), 'não há tabela clássica');
  await check(buf, pages);
});

test('PDF híbrido: tabela clássica com os objetos compactados marcados como livres e /XRefStm', async () => {
  const pdf = new PdfMaker({ modern: true });
  const pages = [addPage(pdf), addPage(pdf, { width: 900, height: 1350 })];
  const buf = pdf.end({ hybrid: true });
  assert.ok(buf.includes('/XRefStm'));
  await check(buf, pages);
});

test('atualização incremental (/Prev): a definição mais nova da página é a que vale', async () => {
  const pdf = new PdfMaker();
  const a = addPage(pdf);
  const b = addPage(pdf, { res: '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>' });
  pdf.tree();
  pdf.table();
  await check(Buffer.concat(pdf.chunks), [a, null]);
  // o trecho novo troca a página 2: sem fonte e com outra imagem
  const jpg = fakeJpeg(600, 900, { bytes: 1234 });
  const image = pdf.stream(pdf.id(), '/Type /XObject /Subtype /Image /Width 600 /Height 900 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpg);
  const content = pdf.stream(pdf.id(), '', 'q 400 0 0 600 0 0 cm /Nova Do Q');
  pdf.obj(b.page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Contents ${content} 0 R /Resources << /XObject << /Nova ${image} 0 R >> >> >>`);
  pdf.table();
  const buf = Buffer.concat(pdf.chunks);
  assert.ok(buf.includes('/Prev'));
  await check(buf, [a, { jpg, width: 600, height: 900, gray: false }]);
});

test('objeto apagado numa atualização deixa de valer', async () => {
  const pdf = new PdfMaker();
  const a = addPage(pdf);
  const b = addPage(pdf);
  pdf.tree();
  pdf.table();
  pdf.table('', { free: [b.image] }); // a imagem da página 2 foi apagada
  await check(Buffer.concat(pdf.chunks), [a, null]);
});

test('/Length por referência, /Contents em lista e desenho compactado', async () => {
  const pdf = new PdfMaker();
  const pages = [
    addPage(pdf, { length: 'ref' }),
    addPage(pdf, { content: ['q 400 0 0 600 0 0 cm', '/Im0 Do Q'] }),
    addPage(pdf, { flate: true }),
    addPage(pdf, { content: ['q 400 0 0 600 0 0', 'cm /Im0 Do', 'Q'], flate: true }),
    addPage(pdf, { contentsArray: true }),
  ];
  await check(pdf.end(), pages);
});

test('/Length errado ou ausente: o fim do stream é achado pelo endstream', async () => {
  const pdf = new PdfMaker();
  const pages = [addPage(pdf, { length: 'wrong' }), addPage(pdf, { length: 'none' }), addPage(pdf)];
  await check(pdf.end(), pages);
  // sem /Length e sem o fim de JPEG antes do endstream não dá para saber onde a imagem acaba
  const other = new PdfMaker();
  const jpg = fakeJpeg(800, 1200, { bytes: 500 });
  addPage(other, { jpg: jpg.subarray(0, jpg.length - 2), length: 'none' });
  await check(other.end(), [null]);
});

test('formas diferentes de escrever a mesma página boa', async () => {
  const pdf = new PdfMaker();
  const icc = pdf.stream(pdf.id(), '/N 3', 'perfil de cor');
  const iccGray = pdf.stream(pdf.id(), '/N 1', 'perfil de cor');
  const cs = pdf.obj(pdf.id(), '/DeviceRGB');
  const gs = pdf.obj(pdf.id(), '<< /Type /ExtGState /CA 1 /ca 1.0 /BM /Normal /SMask /None >>');
  const filter = pdf.obj(pdf.id(), '[/DCTDecode]');
  const pages = [
    addPage(pdf, { cs: `[/ICCBased ${icc} 0 R]` }),
    addPage(pdf, { cs: `[/ICCBased ${iccGray} 0 R]`, gray: true }),
    addPage(pdf, { cs: `${cs} 0 R`, filter: `${filter} 0 R` }),
    addPage(pdf, { filter: '[ /DCTDecode ]', bpc: 8, image: '/Interpolate true /Intent /Perceptual /DecodeParms null' }),
    // nomes com #xx, textos com parênteses e escapes, texto hexadecimal e comentários no meio
    addPage(pdf, { page: '/Nota (um \\) solto, (dois aninhados), \\\\ e \\101) % comentário com >> e ) dentro\n/Chave#20com#20espaço <48 65 6C6C6F> /Vazio <> /Lista [1 .5 -3. +7 true false null (x)]', image: '/Nom#65 /V#61lor' }),
    // recorte do tamanho da página, estado gráfico neutro, cor e marcação: nada disso pinta
    addPage(pdf, { content: '/GS0 gs q 0 0 400 600 re W n /Cs1 cs /Perceptual ri 0 g 1 w /Artifact BMC q 400 0 0 600 0 0 cm /Im0 Do Q EMC Q', res: `/ExtGState << /GS0 ${gs} 0 R >> /Font << >>` }),
    // página de cabeça para baixo no papel (origem em cima), como alguns programas escrevem
    addPage(pdf, { content: '1 0 0 -1 0 600 cm q 400 0 0 -600 0 600 cm /Im0 Do Q' }),
    // área visível menor que o papel: a imagem cobre o CropBox
    addPage(pdf, { media: [0, 0, 500, 700], page: '/CropBox [50 50 450 650]', content: 'q 400 0 0 600 50 50 cm /Im0 Do Q' }),
    addPage(pdf, { media: [10, 20, 410, 620] }),
    // bloco de texto vazio, sem nada escrito (o iText deixa um em cada página dos PDFs que monta a partir de imagens)
    addPage(pdf, { content: 'q\nq 400 0 0 600 0 0 cm /Im0 Do Q\nQ\nq\nBT\n0 600 Td\nET\nQ\n' }),
    addPage(pdf, { content: 'BT ET q 400 0 0 600 0 0 cm /Im0 Do Q BT 1 0 0 1 0 0 Tm 3 Tr T* ET' }),
  ];
  await check(pdf.end(), pages);
});

test('árvore de páginas em níveis: ordem de leitura e o que a página herda dos nós de cima', async () => {
  const pdf = new PdfMaker();
  const mid = pdf.id();
  const deep = pdf.id();
  const a = addPage(pdf);
  const b = addPage(pdf, { parent: mid, noMedia: true });
  const c = addPage(pdf, { parent: deep, noMedia: true, page: '/Rotate 0' });
  const d = addPage(pdf, { width: 1200, height: 800, media: [0, 0, 600, 400] });
  // os recursos da página e herda os do nó: aqui o nó traz uma fonte, então a página e não serve
  const e = addPage(pdf, { parent: deep, noMedia: true, noRes: true });
  pdf.obj(mid, `<< /Type /Pages /Parent 2 0 R /Kids [${b.page} 0 R ${deep} 0 R] /Count 3 /MediaBox [0 0 400 600] >>`);
  pdf.obj(deep, `<< /Type /Pages /Parent ${mid} 0 R /Kids [${c.page} 0 R ${e.page} 0 R] /Count 2 /Resources << /XObject << /Im0 ${e.image} 0 R >> /Font << /F1 << /Type /Font >> >> >> >>`);
  pdf.kids = [a.page, mid, d.page];
  pdf.count = 5;
  await check(pdf.end(), [a, b, c, null, d]);
  // e, sem a fonte no nó, a página herda os recursos e serve
  const ok = new PdfMaker();
  const node = ok.id();
  const p = addPage(ok, { parent: node, noMedia: true, noRes: true });
  ok.obj(node, `<< /Type /Pages /Parent 2 0 R /Kids [${p.page} 0 R] /Count 1 /MediaBox [0 0 400 600] /Resources << /XObject << /Im0 ${p.image} 0 R >> >> >>`);
  ok.kids = [node];
  ok.count = 1;
  await check(ok.end(), [p]);
});

test('página com fonte nos recursos não serve', () => rejects({ res: '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>' }));

test('página com dois XObjects, ou com um formulário, não serve', async () => {
  await rejects({ xobjects: (image) => `/Im1 ${image} 0 R` });
  await rejects({ subtype: '/Form' });
  await rejects((form) => ({ xobjects: `/Fm0 ${form} 0 R` }), (pdf) => pdf.stream(pdf.id(), '/Type /XObject /Subtype /Form /BBox [0 0 10 10]', '0 0 10 10 re f'));
});

test('imagem com máscara, troca de cores ou que não é JPEG puro não serve', async () => {
  const mask = (pdf) => pdf.stream(pdf.id(), '/Type /XObject /Subtype /Image /Width 800 /Height 1200 /ColorSpace /DeviceGray /BitsPerComponent 8', Buffer.alloc(16));
  await rejects((m) => ({ image: `/SMask ${m} 0 R` }), mask);
  await rejects((m) => ({ image: `/Mask ${m} 0 R` }), mask);
  await rejects({ image: '/Mask [250 255 250 255 250 255]' });
  await rejects({ image: '/Decode [1 0 1 0 1 0]' });
  await rejects({ image: '/ImageMask true' });
  await rejects({ bpc: 1 });
  await rejects({ filter: '/FlateDecode' });
  await rejects({ filter: '[/FlateDecode /DCTDecode]' });
  await rejects({ filter: '/JPXDecode' });
  await rejects({ image: '/DecodeParms << /ColorTransform 0 >>' });
  await rejects({ jpg: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(300, 1)]) }); // diz que é JPEG e não é
});

test('cor que não é RGB nem cinza não serve', async () => {
  await rejects({ cs: '/DeviceCMYK' });
  await rejects({ cs: '[/Indexed /DeviceRGB 255 <000000>]' });
  await rejects({ cs: '[/Lab << /WhitePoint [0.96 1 1.08] >>]' });
  await rejects((icc) => ({ cs: `[/ICCBased ${icc} 0 R]` }), (pdf) => pdf.stream(pdf.id(), '/N 4', 'perfil CMYK'));
  // o PDF diz RGB, mas o JPEG é de uma cor só (ou de outro tamanho)
  await rejects({ jpg: fakeJpeg(800, 1200, { bytes: 600, gray: true }) });
  await rejects({ jpg: fakeJpeg(640, 1200, { bytes: 600 }) });
});

test('desenho da página com texto, imagem embutida, traço ou comprido demais não serve', async () => {
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q BT /F1 12 Tf 10 10 Td (oi) Tj ET' });
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q BT 10 10 Td (oi) Tj ET' }); // escreve, mesmo sem escolher fonte
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q BT 10 10 Td [(o) 2 (i)] TJ ET' });
  await rejects({ content: 'BT q 400 0 0 600 0 0 cm /Im0 Do Q ET' }); // a imagem dentro do bloco de texto
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q BT 0 600 Td' }); // bloco de texto que não fecha
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q q 10 0 0 10 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G ID x EI Q' });
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q 0 0 400 600 re f' }); // um retângulo pintado por cima
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do Q 0 0 m 400 600 l S' });
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Im0 Do /Im0 Do Q' }); // a imagem duas vezes
  await rejects({ content: 'q 400 0 0 600 0 0 cm /Outra Do Q' });
  await rejects({ content: 'q 400 0 0 600 0 0 cm Q' }); // nenhuma imagem desenhada
  await rejects({ content: `q 400 0 0 600 0 0 cm /Im0 Do Q${' '.repeat(400)}` });
  await rejects({ content: `${'q Q '.repeat(120)}q 400 0 0 600 0 0 cm /Im0 Do Q`, flate: true }); // comprido depois de descompactar
  await rejects({ content: 'q 0 0 200 600 re W n 400 0 0 600 0 0 cm /Im0 Do Q' }); // recorte que esconde metade da página
  await rejects({ content: '/OC /MC0 BDC q 400 0 0 600 0 0 cm /Im0 Do Q EMC' });
  await rejects((gs) => ({ content: '/GS0 gs q 400 0 0 600 0 0 cm /Im0 Do Q', res: `/ExtGState << /GS0 ${gs} 0 R >>` }), (pdf) => pdf.obj(pdf.id(), '<< /ca 0.5 >>')); // imagem meio transparente
  await rejects((lzw) => ({ contents: `${lzw} 0 R` }), (pdf) => pdf.stream(pdf.id(), '/Filter /LZWDecode', 'q 400 0 0 600 0 0 cm /Im0 Do Q')); // desenho com outro filtro
});

test('imagem que não é a página inteira, de pé, não serve', async () => {
  await rejects({ content: 'q 200 0 0 100 50 50 cm /Im0 Do Q' }); // uma figura pequena numa página grande
  await rejects({ width: 1200, height: 800 }); // proporção diferente, esticada para caber
  await rejects({ content: 'q 200 0 0 300 100 150 cm /Im0 Do Q' }); // mesma proporção, mas pequena no meio da página
  await rejects({ content: 'q 800 0 0 1200 -200 -300 cm /Im0 Do Q' }); // só o meio da imagem aparece
  await rejects({ content: 'q -400 0 0 600 400 0 cm /Im0 Do Q' }); // espelhada
  await rejects({ content: 'q -400 0 0 -600 400 600 cm /Im0 Do Q' }); // de cabeça para baixo
  await rejects({ page: '/Rotate 180' });
  await rejects({ page: '/Rotate 90' }); // a página gira e a imagem fica deitada
  await rejects({ page: '/Rotate 45' });
  await rejects({ noMedia: true }); // sem o tamanho da página não há como conferir
});

test('/Rotate 90 e 270: serve quando a imagem aparece de pé na página girada', async () => {
  const pdf = new PdfMaker();
  // página em pé no papel (400×600) que aparece deitada (600×400); a imagem é deitada (1200×800)
  const a = addPage(pdf, { width: 1200, height: 800, page: '/Rotate 90', content: 'q 0 600 -400 0 400 0 cm /Im0 Do Q' });
  const b = addPage(pdf, { width: 1200, height: 800, page: '/Rotate 270', content: 'q 0 -600 400 0 0 600 cm /Im0 Do Q' });
  const c = addPage(pdf, { page: '/Rotate 180', content: 'q -400 0 0 -600 400 600 cm /Im0 Do Q' });
  const d = addPage(pdf, { page: '/Rotate 360' });
  addPage(pdf, { width: 1200, height: 800, page: '/Rotate 90', content: 'q 0 -600 400 0 0 600 cm /Im0 Do Q' }); // girada para o lado errado
  await check(pdf.end(), [a, b, c, d, null]);
});

test('PDF com senha volta ok: false', async () => {
  const pdf = new PdfMaker();
  addPage(pdf);
  const enc = pdf.obj(pdf.id(), '<< /Filter /Standard /V 1 /R 2 /O (x) /U (y) /P -44 >>');
  assert.deepEqual(await pdfPageImages(save(pdf.end({ trailer: `/Encrypt ${enc} 0 R /ID [<00> <00>]` }))), { ok: false, pages: 0, images: [], reason: 'encrypted' });
  const modern = new PdfMaker({ modern: true });
  addPage(modern);
  assert.deepEqual(await pdfPageImages(save(modern.end({ trailer: '/Encrypt << /Filter /Standard >>' }))), { ok: false, pages: 0, images: [], reason: 'encrypted' });
});

test('arquivo que não é PDF, cortado ou estragado volta ok: false sem lançar erro', async () => {
  const good = pdfOf([fakeJpeg(800, 1200, { bytes: 2000 }), fakeJpeg(800, 1200, { bytes: 2000 })]);
  const noise = Buffer.alloc(5000);
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 7919 + 13) % 256;
  const modern = new PdfMaker({ modern: true });
  addPage(modern);
  const m = modern.end();
  const broken = Buffer.from(good);
  broken.write('9999999999', broken.lastIndexOf('startxref') + 10, 'latin1'); // a tabela não está onde o fim do arquivo diz
  const moved = Buffer.concat([good.subarray(0, 20), L('% umas linhas a mais\n'), good.subarray(20)]); // as posições da tabela ficaram erradas
  const cases = {
    vazio: Buffer.alloc(0),
    texto: L('isto não é um PDF'),
    ruído: noise,
    'só o começo': good.subarray(0, 40),
    'cortado no meio': good.subarray(0, good.length >> 1),
    'cortado no fim': good.subarray(0, good.length - 30),
    'moderno cortado': m.subarray(0, m.length - 120),
    'tabela em lugar errado': broken,
    'posições erradas': moved,
    'ruído com cara de PDF': Buffer.concat([L('%PDF-1.4\n'), noise, L('\nstartxref\n12\n%%EOF\n')]),
  };
  for (const [name, buf] of Object.entries(cases)) {
    const r = await pdfPageImages(save(buf));
    assert.equal(r.ok, false, name);
    assert.deepEqual([r.pages, r.images], [0, []], name);
    assert.equal(typeof r.reason, 'string', name);
  }
  // contagem de páginas que não bate com a árvore: a numeração não é confiável
  const pdf = new PdfMaker();
  addPage(pdf);
  pdf.count = 3;
  assert.equal((await pdfPageImages(save(pdf.end()))).ok, false);
  // árvore de páginas em círculo
  const loop = new PdfMaker();
  addPage(loop);
  loop.kids.push(2);
  assert.equal((await pdfPageImages(save(loop.end()))).ok, false);
  // erro de disco de verdade passa adiante
  await assert.rejects(pdfPageImages(path.join(dir, 'não-existe.pdf')), { code: 'ENOENT' });
});

test('página estragada no meio de um PDF bom: só ela volta null', async () => {
  const pdf = new PdfMaker();
  const a = addPage(pdf);
  addPage(pdf, { xobjects: '/Quebrado 9999 0 R' });
  const bad = addPage(pdf);
  const c = addPage(pdf);
  const buf = pdf.end();
  const at = buf.indexOf(`${bad.image} 0 obj`);
  buf.write('XX', at + String(bad.image).length + 3, 'latin1'); // "N 0 XXj": o objeto da imagem não abre mais
  await check(buf, [a, null, null, c]);
});

test('PDF comprido: listas e tabela maiores que um pedaço de leitura', async () => {
  const jpegs = Array.from({ length: 3500 }, (_, i) => fakeJpeg(800, 1200, { bytes: 240 + (i % 7) }));
  const buf = pdfOf(jpegs);
  const file = save(buf);
  const r = await pdfPageImages(file);
  assert.equal(r.ok, true);
  assert.equal(r.pages, 3500);
  assert.ok(r.images.every((img, i) => img && img.length === jpegs[i].length && buf.subarray(img.offset, img.offset + img.length).equals(jpegs[i])));
  // e o mesmo com tabela compactada e centenas de páginas num stream de objetos
  const pdf = new PdfMaker({ modern: true });
  const pages = Array.from({ length: 400 }, () => addPage(pdf));
  await check(pdf.end(), pages);
});
