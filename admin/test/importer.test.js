const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const zlib = require('zlib');
const md = require('../src/main/metadata');
const importer = require('../src/main/importer');

const tmp = () => tmpDir('alexandria-imp-');

/** ZIP sem compressão (para montar CBZ e EPUB de teste). */
function makeZip(file, entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const n = Buffer.from(name, 'utf8');
    const d = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = zlib.crc32(d);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(d.length, 18); local.writeUInt32LE(d.length, 22); local.writeUInt16LE(n.length, 26);
    parts.push(local, n, d);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, cd, end]));
}

const COMICINFO = `<?xml version="1.0"?><ComicInfo><Title>O Vale da Morte</Title><Series>Tex</Series><Number>012</Number><Volume>1</Volume><Year>1975</Year><Month>3</Month>
<Writer>G. L. Bonelli</Writer><Penciller>Galep, Muzzi</Penciller><Inker>Galep</Inker><Publisher>Editora Vecchi</Publisher><Genre>Faroeste, Aventura</Genre>
<Tags>Bonelli; western</Tags><Summary>Tex &amp; Carson no &lt;b&gt;deserto&lt;/b&gt;.</Summary><LanguageISO>pt</LanguageISO><PageCount>98</PageCount><Manga>No</Manga></ComicInfo>`;

const OPF2 = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf"><metadata>
<dc:title>Memórias Póstumas de Brás Cubas</dc:title><dc:creator opf:role="aut">Machado de Assis</dc:creator><dc:creator opf:role="ill">Candido Portinari</dc:creator>
<dc:publisher>Garnier</dc:publisher><dc:date>1881-01-01</dc:date><dc:language>pt-BR</dc:language><dc:identifier opf:scheme="ISBN">978-85-359-0277-1</dc:identifier>
<dc:description>&lt;p&gt;Um defunto autor.&lt;/p&gt;&lt;p&gt;Segundo parágrafo.&lt;/p&gt;</dc:description><dc:subject>Romance</dc:subject><dc:subject>Realismo</dc:subject>
<meta name="cover" content="capa-img"/><meta name="calibre:series" content="Trilogia Realista"/><meta name="calibre:series_index" content="1.0"/></metadata>
<manifest><item id="capa-img" href="imagens/capa%201.jpg" media-type="image/jpeg"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest></package>`;

const OPF3 = `<package version="3.0"><metadata><dc:title>Akira</dc:title><dc:creator id="a1">Katsuhiro Otomo</dc:creator><meta refines="#a1" property="role">aut</meta>
<meta property="belongs-to-collection" id="col">Akira</meta><meta refines="#col" property="group-position">3</meta></metadata>
<manifest><item id="x" href="cover.png" media-type="image/png" properties="cover-image"/></manifest></package>`;

test('nome do arquivo: série, número, volume, ano e título; livros com "autor - título"', () => {
  const p = (n, o) => md.parseFileName(n, o);
  assert.deepEqual(p('Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz'), { series: 'Patrulha Estelar', number: '4', volume: null, year: 1979, title: '', authors: [] });
  assert.equal(p('Cavaleiro.de.Prata.n10.[CRG].cbr').series, 'Cavaleiro de Prata');
  assert.equal(p('Cavaleiro.de.Prata.n10.[CRG].cbr').number, '10');
  assert.equal(p('cavaleiro_de_prata_09.pdf').number, '9');
  assert.deepEqual(p('Tex 012 - O Vale da Morte.cbr'), { series: 'Tex', number: '12', volume: null, year: null, title: 'O Vale da Morte', authors: [] });
  assert.equal(p('Akira Vol. 3.cbz').volume, 3);
  assert.equal(p('Batman #45 (2015).cbz').number, '45');
  assert.equal(p('Mônica nº 210.cbr').series, 'Mônica');
  assert.deepEqual(p('alencar - o guarani.epub', { book: true }), { series: '', number: '', volume: null, year: null, title: 'O Guarani', authors: ['Alencar'] });
  assert.equal(p('Almanaque do Riso 1983').year, 1983);
  assert.equal(p('Almanaque do Riso 1983').title, 'Almanaque do Riso');
  assert.equal(p('Dom Casmurro.epub', { book: true }).title, 'Dom Casmurro');
});

test('maiúsculas e minúsculas: só corrige o que está todo de um jeito', () => {
  assert.equal(md.titleCase('o GUARANI de josé'), 'O Guarani de José');
  assert.equal(md.titleCase('tex vol. iii'), 'Tex Vol. III');
  assert.equal(md.fixCase('Tex Willer'), 'Tex Willer');
  assert.equal(md.fixCase('A VOLTA DO MORCEGO'), 'A Volta do Morcego');
  assert.equal(md.fixCase('HQ'), 'HQ');
});

test('ComicInfo.xml: série, número sem zeros, pessoas, gênero, tags e sinopse limpa', () => {
  const c = md.parseComicInfo(COMICINFO);
  assert.equal(c.series, 'Tex');
  assert.equal(c.number, '12');
  assert.equal(c.year, 1975);
  assert.equal(c.month, 3);
  assert.deepEqual(c.authors, ['G. L. Bonelli']);
  assert.deepEqual(c.artists, ['Galep', 'Muzzi'], 'sem repetir quem fez lápis e arte-final');
  assert.equal(c.category, 'Faroeste');
  assert.deepEqual(c.tags, ['bonelli', 'western']);
  assert.equal(c.description, 'Tex & Carson no deserto.');
  assert.equal(c.pages, 98);
  assert.equal(c.manga, false);
  assert.equal(md.parseComicInfo('<ComicInfo><Manga>YesAndRightToLeft</Manga><Year>0</Year></ComicInfo>').rtl, true);
  assert.equal(md.parseComicInfo('<ComicInfo><Year>0</Year></ComicInfo>').year, null);
});

test('EPUB: OPF 2 (calibre) e 3 (coleção), papéis das pessoas, ISBN e capa', () => {
  assert.equal(md.opfPathFromContainer('<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'), 'OEBPS/content.opf');
  const a = md.parseOpf(OPF2);
  assert.equal(a.title, 'Memórias Póstumas de Brás Cubas');
  assert.deepEqual(a.authors, ['Machado de Assis']);
  assert.deepEqual(a.artists, ['Candido Portinari']);
  assert.equal(a.year, 1881);
  assert.equal(a.language, 'pt');
  assert.equal(a.isbn, '9788535902771');
  assert.equal(a.description, 'Um defunto autor.\nSegundo parágrafo.');
  assert.deepEqual(a.tags, ['romance', 'realismo']);
  assert.equal(a.series, 'Trilogia Realista');
  assert.equal(a.number, '1');
  assert.equal(a.coverHref, 'imagens/capa 1.jpg');
  const b = md.parseOpf(OPF3);
  assert.deepEqual(b.authors, ['Katsuhiro Otomo']);
  assert.equal(b.series, 'Akira');
  assert.equal(b.number, '3');
  assert.equal(b.coverHref, 'cover.png');
});

test('FB2 e MOBI: título, autores, série e capa', () => {
  const fb2 = `<?xml version="1.0"?><FictionBook><description><title-info><genre>sf_space</genre><author><first-name>Isaac</first-name><last-name>Asimov</last-name></author>
<book-title>Fundação</book-title><annotation><p>Psico-história.</p></annotation><lang>pt</lang><sequence name="Fundação" number="1"/><coverpage><image l:href="#c.jpg"/></coverpage></title-info>
<publish-info><publisher>Aleph</publisher><year>2009</year><isbn>978-85-7657-066-3</isbn></publish-info></description><binary id="c.jpg" content-type="image/jpeg">/9j/AA==</binary></FictionBook>`;
  const f = md.parseFb2(fb2);
  assert.equal(f.title, 'Fundação');
  assert.deepEqual(f.authors, ['Isaac Asimov']);
  assert.equal(f.series, 'Fundação');
  assert.equal(f.number, '1');
  assert.equal(f.year, 2009);
  assert.equal(f.isbn, '9788576570663');
  assert.deepEqual(f.tags, ['sf space']);
  assert.equal(f.coverBase64, '/9j/AA==');

  // MOBI mínimo: cabeçalho PalmDB, registro 0 com MOBI + EXTH (autor, título, capa)
  const exthRecs = [[100, 'Machado de Assis'], [503, 'Dom Casmurro'], [524, 'pt']].map(([t, v]) => { const d = Buffer.from(v); const b = Buffer.alloc(8); b.writeUInt32BE(t, 0); b.writeUInt32BE(8 + d.length, 4); return Buffer.concat([b, d]); });
  const cov = Buffer.alloc(12); cov.writeUInt32BE(201, 0); cov.writeUInt32BE(12, 4); cov.writeUInt32BE(1, 8);
  const exthBody = Buffer.concat([...exthRecs, cov]);
  const exthHead = Buffer.alloc(12); exthHead.write('EXTH', 0, 'latin1'); exthHead.writeUInt32BE(12 + exthBody.length, 4); exthHead.writeUInt32BE(4, 8);
  const rec0 = Buffer.alloc(16 + 232);
  rec0.write('MOBI', 16, 'latin1'); rec0.writeUInt32BE(232, 20); rec0.writeUInt32BE(65001, 28);
  rec0.writeUInt32BE(5, 16 + 92); // primeira imagem = registro 5
  rec0.writeUInt32BE(0x40, 16 + 112);
  const pdb = Buffer.alloc(78 + 8 * 8);
  pdb.write('Dom_Casmurro', 0, 'latin1');
  pdb.writeUInt16BE(8, 76);
  const r0 = pdb.length;
  for (let i = 0; i < 8; i++) pdb.writeUInt32BE(r0 + i * 10, 78 + i * 8);
  const m = md.parseMobi(Buffer.concat([pdb, rec0, exthHead, exthBody]));
  assert.equal(m.title, 'Dom Casmurro');
  assert.deepEqual(m.authors, ['Machado de Assis']);
  assert.equal(m.language, 'pt');
  assert.equal(m.coverRecord, 6);
  assert.equal(md.parseMobi(Buffer.from('curto')).title, '');
});

test('informações do PDF: títulos genéricos e autores de sistema ficam de fora', () => {
  assert.deepEqual(md.fromPdfInfo({ Title: 'Microsoft Word - capitulo1.docx', Author: 'Admin' }).title, '');
  assert.deepEqual(md.fromPdfInfo({ Title: 'Microsoft Word - capitulo1.docx', Author: 'Admin' }).authors, []);
  assert.deepEqual(md.fromPdfInfo({ Title: 'O Ateneu', Author: 'Raul Pompeia', Keywords: 'romance; colégio' }), { title: 'O Ateneu', authors: ['Raul Pompeia'], tags: ['romance', 'colégio'], description: '' });
});

test('juntar fontes: não apaga o que já existe, a mais confiável sobrescreve e a origem fica marcada', () => {
  const meta = { title: '', series: 'Tex', number: '', authors: [] };
  const src = {};
  md.merge(meta, src, { title: 'Tex', series: 'Tex Willer', number: '12' }, 'filename');
  assert.deepEqual([meta.title, meta.series, meta.number], ['Tex', 'Tex', '12']);
  md.merge(meta, src, { title: 'O Vale da Morte', authors: ['Bonelli'] }, 'comicinfo', { override: true });
  assert.equal(meta.title, 'O Vale da Morte');
  assert.equal(src.title, 'comicinfo');
  md.merge(meta, src, { title: 'Outro', number: '99' }, 'claude', { onlyEmpty: true });
  assert.equal(meta.title, 'O Vale da Morte');
  assert.equal(src.number, 'filename');
});

test('busca online: Google Books e Open Library juntas, sem repetidos, mesmo idioma primeiro; uma fora do ar não derruba a outra', async () => {
  const google = { items: [{ volumeInfo: { title: 'O Guarani', authors: ['José de Alencar'], publisher: 'Ática', publishedDate: '1996-05', language: 'pt', industryIdentifiers: [{ type: 'ISBN_13', identifier: '9788508040000' }], imageLinks: { thumbnail: 'http://books.google.com/x?zoom=1&edge=curl' }, description: '<b>Peri</b> e Ceci.' } },
    { volumeInfo: { title: 'The Guarani', language: 'en', authors: ['Alencar'] } }] };
  const ol = { docs: [{ key: '/works/OL1W', title: 'O Guarani', author_name: ['José de Alencar'], isbn: ['9788508040000'], cover_i: 7, language: ['por'] }, { key: '/works/OL2W', title: 'O guarani (edição escolar)', first_publish_year: 1857, language: ['por'] }] };
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { ok: true, json: async () => (url.includes('googleapis') ? google : ol) }; };
  const r = await md.lookup({ title: 'O Guarani', authors: ['José de Alencar'], language: 'pt' }, { fetchImpl });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /intitle%3AO%20Guarani%2Binauthor%3AJos/);
  assert.deepEqual(r.results.map((x) => [x.source, x.title]), [['googlebooks', 'O Guarani'], ['openlibrary', 'O guarani (edição escolar)'], ['googlebooks', 'The Guarani']]);
  assert.equal(r.results[0].description, 'Peri e Ceci.');
  assert.equal(r.results[0].coverUrl, 'https://books.google.com/x?zoom=0');
  assert.equal(r.results[0].year, 1996);
  const down = async (url) => (url.includes('googleapis') ? { ok: false, status: 429 } : { ok: true, json: async () => ol });
  const r2 = await md.lookup({ isbn: '978-85-08-04000-0' }, { fetchImpl: down });
  assert.equal(r2.results[0].source, 'openlibrary');
  assert.equal(r2.results[0].coverUrl, 'https://covers.openlibrary.org/b/id/7-L.jpg');
  assert.match(r2.errors[0], /Google Books: HTTP 429/);
  assert.deepEqual(await md.lookup({}), { results: [], errors: [] });
});

// ── Arquivos ─────────────────────────────────────────────────────────────

function library(dir) {
  const hq = path.join(dir, 'Tex 012 (1975).cbz');
  makeZip(hq, [{ name: 'tex/02.jpg', data: 'pag2' }, { name: 'tex/01.jpg', data: 'pag1' }, { name: 'tex/00 capa.jpg', data: 'capa' }, { name: '__MACOSX/._01.jpg', data: 'x' }, { name: 'ComicInfo.xml', data: COMICINFO }]);
  const fake = path.join(dir, 'Zagor.n5.cbr'); // ".cbr" que na verdade é ZIP
  makeZip(fake, [{ name: '1.jpg', data: 'a' }, { name: '2.jpg', data: 'b' }]);
  const epub = path.join(dir, 'machado - memorias postumas.epub');
  makeZip(epub, [{ name: 'mimetype', data: 'application/epub+zip' }, { name: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>' },
    { name: 'OEBPS/content.opf', data: OPF2 }, { name: 'OEBPS/imagens/capa 1.jpg', data: 'capa-do-livro' }]);
  const loose = path.join(dir, 'Pacote', 'Almanaque 1983');
  fs.mkdirSync(loose, { recursive: true });
  for (const n of ['pag 10.jpg', 'pag 2.jpg', 'capa.jpg', 'scan.nfo']) fs.writeFileSync(path.join(loose, n), n);
  fs.writeFileSync(path.join(dir, 'Pacote', 'leia-me.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'Thumbs.db'), 'x');
  const broken = path.join(dir, 'quebrado.cbz');
  fs.writeFileSync(broken, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100)]));
  return { hq, fake, epub, loose, broken };
}

test('procura obras: arquivos aceitos, pasta só de imagens vira uma obra, o resto fica listado', () => {
  const dir = tmp();
  const f = library(dir);
  const progress = [];
  const { entries, skipped } = importer.scanPaths([dir, f.hq, path.join(dir, 'nao-existe.cbz')], { onProgress: (p) => progress.push(p) });
  assert.deepEqual(entries.map((e) => e.name).sort(), ['Almanaque 1983', 'machado - memorias postumas.epub', 'quebrado.cbz', 'Tex 012 (1975).cbz', 'Zagor.n5.cbr'].sort());
  const folder = entries.find((e) => e.folder);
  assert.equal(folder.path, f.loose);
  assert.equal(folder.size, ['pag 10.jpg', 'pag 2.jpg', 'capa.jpg'].reduce((n, x) => n + x.length, 0));
  assert.ok(skipped.some((s) => s.path.endsWith('leia-me.txt') && /não aceito/.test(s.reason)));
  assert.ok(skipped.some((s) => /não encontrado/.test(s.reason)));
  assert.ok(!skipped.some((s) => s.path.endsWith('Thumbs.db')), 'lixo de sistema nem aparece');
  assert.ok(progress.length > 0);
  assert.deepEqual(importer.imagesIn(f.loose).map((p) => path.basename(p)), ['capa.jpg', 'pag 2.jpg', 'pag 10.jpg']);
  const ac = new AbortController(); ac.abort();
  assert.throws(() => importer.scanPaths([dir], { signal: ac.signal }), /CANCELED/);
});

test('analisa as obras: ComicInfo, EPUB, extensão errada, pasta de imagens e arquivo quebrado', async () => {
  const dir = tmp();
  const f = library(dir);
  const covers = [];
  const saveCover = async (input) => { covers.push(Buffer.isBuffer(input) ? input.toString() : path.basename(input)); return { file: `capa-${covers.length}.jpg`, width: 10, height: 15 }; };
  const one = (p, folder = false) => importer.analyzeEntry({ path: p, name: path.basename(p), size: folder ? 1 : fs.statSync(p).size, folder }, { saveCover });

  const hq = await one(f.hq);
  assert.equal(hq.format, 'cbz');
  assert.equal(hq.pages, 3);
  assert.equal(hq.meta.kind, 'comic');
  assert.equal(hq.meta.title, 'O Vale da Morte');
  assert.equal(hq.meta.series, 'Tex');
  assert.equal(hq.meta.number, '12');
  assert.equal(hq.meta.publisher, 'Editora Vecchi');
  assert.equal(hq.sources.title, 'comicinfo');
  assert.equal(covers.at(-1), 'capa', 'a página chamada "capa" é a capa');
  assert.match(hq.fingerprint, /^[0-9a-f]{24}$/);
  assert.equal(importer.fingerprint(f.hq), hq.fingerprint);

  const z = await one(f.fake);
  assert.equal(z.format, 'cbz');
  assert.equal(z.meta.series, 'Zagor');
  assert.equal(z.meta.number, '5');
  assert.equal(z.meta.title, 'Zagor', 'sem título, fica a série');
  assert.match(z.notes[0], /extensão diz \.cbr/);

  const bk = await one(f.epub);
  assert.equal(bk.format, 'epub');
  assert.equal(bk.meta.kind, 'book');
  assert.equal(bk.meta.title, 'Memórias Póstumas de Brás Cubas');
  assert.deepEqual(bk.meta.authors, ['Machado de Assis'], 'o de dentro do arquivo vale mais que o nome');
  assert.equal(bk.meta.isbn, '9788535902771');
  assert.equal(covers.at(-1), 'capa-do-livro');

  const loose = await one(f.loose, true);
  assert.equal(loose.pack, true);
  assert.equal(loose.format, 'cbz');
  assert.equal(loose.pages, 3);
  assert.equal(loose.meta.title, 'Almanaque');
  assert.equal(loose.meta.year, 1983);
  assert.equal(loose.meta.kind, 'magazine');
  assert.equal(covers.at(-1), 'capa.jpg');

  const bad = await one(f.broken);
  assert.match(bad.error, /corrompido|não é uma HQ|ler o arquivo/);
  assert.equal(bad.meta.title, 'Quebrado');
});

test('tipo da obra e nome do arquivo no canal', () => {
  assert.equal(importer.guessKind({ format: 'cbz', name: 'Almanaque Disney 120.cbz' }), 'magazine');
  assert.equal(importer.guessKind({ format: 'cbr', meta: { manga: true } }), 'manga');
  assert.equal(importer.guessKind({ format: 'epub' }), 'book');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 40 }), 'comic');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 1800 }), 'book');
  // PDF com texto e número de edição no nome é revista; "2ª edição" de um livro continua livro
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 1800, name: 'Guia.Curso.de.Desenho.para.Tattoo.Ed.02.2014.pdf' }), 'magazine');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 900, name: 'Mundo Estranho Edição 150.pdf' }), 'magazine');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 900, name: 'Superinteressante nº 312.pdf' }), 'magazine');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 1800, name: 'Dom Casmurro - 2ª edição.pdf' }), 'book');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 1800, name: 'Redes de Computadores 5 ed.pdf' }), 'book');
  assert.equal(importer.guessKind({ format: 'pdf', textPerPage: 40, name: 'Tex Ed. 12.pdf' }), 'comic', 'escaneado continua HQ');
  assert.equal(importer.guessKind({ format: 'epub', name: 'Coleção Ed. 3.epub' }), 'book', 'só vale para PDF');
  assert.equal(importer.uploadName({ title: 'O Vale da Morte', series: 'Tex', number: '12', year: 1975, format: 'cbz' }), 'Tex nº 012 - O Vale da Morte (1975).cbz');
  assert.equal(importer.uploadName({ title: 'Tex', series: 'Tex', number: '3', format: 'cbr' }), 'Tex nº 003.cbr');
  assert.equal(importer.uploadName({ title: 'Akira', series: 'Akira', volume: 2, format: 'cbz' }), 'Akira vol. 2.cbz');
  assert.equal(importer.uploadName({ title: 'Dom Casmurro: edição/crítica', year: 1899, format: 'epub' }), 'Dom Casmurro_ edição_crítica (1899).epub');
});
