// Compactado dentro de compactado: o volume de mangá que vem como um .rar com um .rar por capítulo
// dentro, e a revista que vem como um ".cbz" embrulhado num .zip (os dois são comuns nos canais do
// Telegram). As páginas dos compactados de dentro valem como as páginas da obra, em sequência.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { rar4Of, rar5Of, zipOf, fakeJpeg, sourceOf } = require('../../scripts/quality-fixtures');

// A pasta temporária do sistema, só para este arquivo de teste: no fim, nada pode ter sobrado nela
const root = tmpDir('alexandria-aninhado-');
const TEMP = path.join(root, 'temp');
fs.mkdirSync(TEMP);
process.env.TEMP = TEMP;
process.env.TMP = TEMP;
process.env.TMPDIR = TEMP;

const archive = require('../src/main/shared/archive');
const importer = require('../src/main/shared/importer');
const fileCheck = require('../src/main/shared/file-check');
const { BookOpener } = require('../src/main/shared/books');

const page = (n) => fakeJpeg(800, 1200, { bytes: 2000 + n });
const chapter = (first, count) => Array.from({ length: count }, (_, i) => ({ name: `pag ${String(i + 1).padStart(2, '0')}.jpg`, data: page(first + i) }));
const put = (name, data) => { const f = path.join(root, name); fs.writeFileSync(f, data); return f; };

/** Um 7z de verdade com os arquivos dados (feito pelo mesmo 7-Zip que o app usa para ler). */
async function sevenOf(name, entries) {
  const dir = fs.mkdtempSync(path.join(root, 'sete-'));
  for (const e of entries) fs.writeFileSync(path.join(dir, e.name), e.data);
  const sz = await require('7z-wasm')({ print() {}, printErr() {} });
  sz.FS.mkdir('/w');
  sz.FS.mount(sz.NODEFS, { root: dir }, '/w');
  sz.FS.chdir('/w');
  sz.callMain(['a', '-bsp0', 'saida.7z', ...entries.map((e) => e.name)]);
  const out = path.join(root, name);
  fs.renameSync(path.join(dir, 'saida.7z'), out);
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

// O caso real: "Volume 01.rar" com "Ping Vol.01-Cap.01.rar" … dentro (aqui, capítulos 1, 2 e 10)
const VOLUME = [
  { name: 'Ping Vol.01-Cap.10.rar', data: rar4Of(chapter(30, 2)) },
  { name: 'Ping Vol.01-Cap.01.rar', data: rar5Of(chapter(10, 3)) },
  { name: 'Ping Vol.01-Cap.02.rar', data: rar4Of(chapter(20, 2)) },
  { name: 'leia-me.txt', data: Buffer.from('scan') },
];
const NAMES = [
  'Ping Vol.01-Cap.01.rar/pag 01.jpg', 'Ping Vol.01-Cap.01.rar/pag 02.jpg', 'Ping Vol.01-Cap.01.rar/pag 03.jpg',
  'Ping Vol.01-Cap.02.rar/pag 01.jpg', 'Ping Vol.01-Cap.02.rar/pag 02.jpg',
  'Ping Vol.01-Cap.10.rar/pag 01.jpg', 'Ping Vol.01-Cap.10.rar/pag 02.jpg',
];
const SIZES = [2010, 2011, 2012, 2020, 2021, 2030, 2031];

test('volume com um compactado por capítulo: as páginas saem em sequência, capítulo 2 antes do 10', async () => {
  const files = [
    [put('volume-rar4.rar', rar4Of(VOLUME)), 'cbr'],
    [put('volume-rar5.rar', rar5Of(VOLUME)), 'cbr'],
    [put('volume.zip', zipOf(VOLUME)), 'cbz'],
    [await sevenOf('volume.7z', VOLUME), 'cb7'],
  ];
  for (const [file, format] of files) {
    const label = path.basename(file);
    const listing = await archive.listPages(file, format);
    assert.deepEqual(listing.pages.map((p) => p.name), NAMES, label);
    assert.deepEqual(listing.pages.map((p) => p.size), SIZES, label);
    assert.equal(listing.parts, 3, label);

    // Uma página pelo nome (a capa na importação) e várias de uma vez (a medida de qualidade)
    assert.equal((await archive.readEntry(file, NAMES[3], format)).length, 2020, label);
    assert.equal(await archive.readEntry(file, 'Ping Vol.01-Cap.02.rar/nao-existe.jpg', format), null, label);
    const some = await archive.readEntries(file, [NAMES[0], NAMES[6], 'leia-me.txt'], format);
    assert.deepEqual([...some.keys()].sort(), ['Ping Vol.01-Cap.01.rar/pag 01.jpg', 'Ping Vol.01-Cap.10.rar/pag 02.jpg', 'leia-me.txt'], label);
    assert.equal(some.get(NAMES[6]).length, 2031, label);

    // Todas as páginas para uma pasta, como o leitor pede
    const out = path.join(root, `paginas-${label}`);
    const ready = [];
    const made = await archive.extractPages(file, out, { format, pages: listing.pages, onPage: (i) => ready.push(i) });
    assert.deepEqual(made.map((f) => [path.basename(f), fs.statSync(f).size]), SIZES.map((s, i) => [`000${i + 1}.jpg`, s]), label);
    assert.deepEqual([...ready].sort(), [0, 1, 2, 3, 4, 5, 6], label);
    assert.deepEqual(fs.readdirSync(out).sort(), made.map((f) => path.basename(f)), `${label}: só as páginas ficam na pasta`);

    // De novo: o que já saiu é pulado (falta só um capítulo)
    fs.rmSync(made[4]);
    const again = [];
    await archive.extractPages(file, out, { format, pages: listing.pages, onPage: (i) => again.push(i) });
    assert.deepEqual([...again].sort(), [0, 1, 2, 3, 4, 5, 6], label);
    assert.equal(fs.statSync(made[4]).size, 2021, label);

    assert.deepEqual(await fileCheck.checkLocal(file, format), { ok: true }, `${label}: a conferência do acervo não acusa`);
  }
});

test('HQ embrulhada (um ".cbz" dentro de um .zip, um ".cbr" dentro de um .rar): abre como a HQ de dentro', async () => {
  const inner = chapter(50, 3);
  for (const [file, format] of [
    [put('Monica 002.cbz.zip', zipOf([{ name: 'Mônica (Panini) 002.cbz', data: zipOf(inner) }])), 'cbz'],
    [put('YummyFur12.cbr.rar', rar4Of([{ name: 'YummyFur12.cbr', data: rar4Of(inner) }])), 'cbr'],
    [put('Chico 010.cbr.zip', zipOf([{ name: 'pasta/Chico Bento 010.cbr', data: rar5Of(inner) }])), 'cbz'],
  ]) {
    const listing = await archive.listPages(file, format);
    assert.equal(listing.parts, 1, path.basename(file));
    assert.deepEqual(listing.pages.map((p) => p.size), [2050, 2051, 2052], path.basename(file));
    assert.equal((await archive.readEntry(file, listing.pages[0].name, format)).length, 2050, path.basename(file));
  }
});

test('o que não muda: páginas soltas têm a vez (os compactados de dentro ficam de fora) e capítulo estragado é erro, não página a menos', async () => {
  const mixed = put('misto.zip', zipOf([...chapter(70, 2), { name: 'extras.zip', data: zipOf(chapter(80, 5)) }]));
  const a = await archive.listPages(mixed, 'cbz');
  assert.deepEqual([a.pages.length, a.parts], [2, 0]);

  const broken = put('estragado.zip', zipOf([{ name: 'cap 1.zip', data: zipOf(chapter(1, 2)) }, { name: 'cap 2.zip', data: Buffer.from('PK\x03\x04 cortado no meio') }]));
  await assert.rejects(archive.listPages(broken, 'cbz'));

  // Um compactado de dentro que não é HQ (um EPUB, um pacote de PDFs) não vira páginas
  const books = put('livros.zip', zipOf([{ name: 'a.zip', data: zipOf([{ name: 'livro.pdf', data: Buffer.from('%PDF-1.4') }]) }]));
  const b = await archive.listPages(books, 'cbz');
  assert.equal(b.pages.length, 0);
  assert.match(archive.noPagesText(b), /embrulho/);
});

test('importação: o volume em capítulos entra como uma obra só, com a capa e o número de páginas', async () => {
  const file = put('Volume 01.rar', rar4Of(VOLUME));
  let cover = null;
  const draft = await importer.analyzeEntry({ path: file, name: 'Volume 01.rar', size: fs.statSync(file).size, folder: false }, { saveCover: async (input) => { cover = input; return { file: 'capa.jpg', width: 800, height: 1200 }; } });
  assert.equal(draft.error, null);
  assert.equal(draft.format, 'cbr');
  assert.equal(draft.pages, 7);
  assert.equal(cover.length, 2010, 'a capa é a primeira página do primeiro capítulo');
  assert.ok(draft.notes.some((n) => /3 arquivos compactados dentro/.test(n)), draft.notes.join(' | '));
});

test('leitor: abre o volume em capítulos; no celular, onde o CBZ abre página a página, este é baixado inteiro', async () => {
  const stream = () => {
    const ready = new Map();
    return { ready, openBook: () => ({ base: 'http://x/' }), pageReady: (key, i, p) => ready.set(i, p), bookFailed: (key, msg) => { ready.set('erro', msg); }, closeBook() {}, pageMissed() {} };
  };
  const wait = async (s, n) => { for (let i = 0; i < 200 && s.ready.size < n && !s.ready.has('erro'); i++) await new Promise((r) => setTimeout(r, 25)); };

  const file = put('leitor.rar', rar4Of(VOLUME));
  const s1 = stream();
  const cache = { inUse: new Set(), key: () => 'obra1', isCached: () => true, pathFor: () => file, ensure: async () => file, remove() {} };
  const opener = new BookOpener({ cache, stream: s1, pagesDir: path.join(root, 'lendo') });
  const book = await opener.open({ id: 'obra1', format: 'cbr', file: { messageId: 1, size: 1 } });
  assert.deepEqual([book.type, book.count, book.names[0], book.names[6]], ['pages', 7, 'pag 01.jpg', 'pag 02.jpg']);
  await wait(s1, 7);
  assert.equal(s1.ready.has('erro'), false, String(s1.ready.get('erro')));
  assert.deepEqual([0, 3, 6].map((i) => fs.statSync(s1.ready.get(i)).size), [2010, 2020, 2031]);
  opener.closeAll();

  // No celular: o ZIP do canal não tem páginas soltas, então nada de página a página — baixa e abre
  const zipped = put('celular.cbz', zipOf(VOLUME));
  const s2 = stream();
  let downloaded = 0;
  const remote = { inUse: new Set(), key: () => 'obra2', isCached: () => false, telegram: { fileSource: async () => sourceOf(fs.readFileSync(zipped)) }, ensure: async () => { downloaded++; return zipped; }, remove() {} };
  const phone = new BookOpener({ cache: remote, stream: s2, pagesDir: path.join(root, 'lendo-celular'), streamComics: true });
  const b2 = await phone.open({ id: 'obra2', format: 'cbz', file: { messageId: 2, size: fs.statSync(zipped).size } });
  assert.deepEqual([b2.type, b2.count, !!b2.streaming, downloaded], ['pages', 7, false, 1]);
  await wait(s2, 7);
  assert.equal(fs.statSync(s2.ready.get(6)).size, 2031);
  phone.closeAll();
});

test('pacote: os arquivos de obra de dentro são listados (bundle) e saem inteiros para uma pasta, um por obra', async () => {
  const caps = [
    { name: 'Colecao/Tex 002.cbr', data: rar4Of(chapter(20, 2)) },
    { name: 'Colecao/Tex 001.cbz', data: zipOf(chapter(10, 3)) },
    { name: 'Colecao/Tex 010.pdf', data: Buffer.from('%PDF-1.4 conteudo do pdf') },
    { name: 'Colecao/leia-me.txt', data: Buffer.from('scan') },
    { name: 'Outra/Tex 001.cbz', data: zipOf(chapter(40, 1)) },
  ];
  for (const [file, format] of [[put('pacote.rar', rar4Of(caps)), 'cbr'], [put('pacote.zip', zipOf(caps)), 'cbz'], [await sevenOf('pacote.7z', caps.map((c) => ({ ...c, name: c.name.replace('/', ' - ') }))), 'cb7']]) {
    const label = path.basename(file);
    const listing = await archive.listPages(file, format);
    const want = format === 'cb7' ? ['Colecao - Tex 001.cbz', 'Colecao - Tex 002.cbr', 'Colecao - Tex 010.pdf', 'Outra - Tex 001.cbz'] : ['Colecao/Tex 001.cbz', 'Colecao/Tex 002.cbr', 'Colecao/Tex 010.pdf', 'Outra/Tex 001.cbz'];
    assert.deepEqual(listing.bundle, want, label);
    const dir = path.join(root, `saiu-${label}`);
    const files = await archive.extractFiles(file, format, listing.bundle, dir);
    assert.deepEqual(files.map((f) => path.basename(f.file)), format === 'cb7' ? want : ['Tex 001.cbz', 'Tex 002.cbr', 'Tex 010.pdf', 'Tex 001 (2).cbz'], label);
    assert.deepEqual(fs.readdirSync(dir).sort(), files.map((f) => path.basename(f.file)).sort(), `${label}: só os arquivos ficam na pasta`);
    assert.equal(fs.readFileSync(files[2].file, 'latin1'), '%PDF-1.4 conteudo do pdf', label);
    assert.equal((await archive.listPages(files[0].file, 'cbz')).pages.length, 3, label);
    assert.equal((await archive.listPages(files[3].file, 'cbz')).pages.length, 1, label);
  }
  // HQ com as páginas soltas não é pacote, mesmo com um compactado de extras dentro
  assert.deepEqual((await archive.listPages(put('normal.zip', zipOf([...chapter(1, 2), { name: 'extras.zip', data: zipOf(chapter(5, 1)) }])), 'cbz')).bundle, []);
  // O rascunho da importação leva a lista: é por ela que o Admin e o Zima separam o pacote em obras
  const file = put('Volume 02.rar', rar4Of(VOLUME));
  const draft = await importer.analyzeEntry({ path: file, name: 'Volume 02.rar', size: fs.statSync(file).size, folder: false }, {});
  assert.deepEqual(draft.bundle, ['Ping Vol.01-Cap.01.rar', 'Ping Vol.01-Cap.02.rar', 'Ping Vol.01-Cap.10.rar']);
  const books = put('livros.rar', rar4Of([{ name: 'a.pdf', data: Buffer.from('%PDF-1.4') }, { name: 'b.epub', data: Buffer.from('PK') }]));
  const d2 = await importer.analyzeEntry({ path: books, name: 'livros.rar', size: fs.statSync(books).size, folder: false }, {});
  assert.deepEqual([d2.bundle, /pacote com 2 obras/.test(d2.error)], [['a.pdf', 'b.epub'], true]);
});

test('nada sobra na pasta temporária do sistema', async () => {
  await new Promise((r) => setTimeout(r, 400)); // as limpezas que não são esperadas (readEntry) terminam
  assert.equal(os.tmpdir(), TEMP);
  assert.deepEqual(fs.readdirSync(TEMP), []);
});
