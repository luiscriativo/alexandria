const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const f = require('../main/formats');
const a = require('../main/archive');

/** ZIP sem compressão (o bastante para os testes). */
function makeZip(file, entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const n = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    parts.push(local, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, cd, end]));
}

const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'alexandria-fmt-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('formato pelo conteúdo, não pela extensão', () => {
  assert.equal(f.sniff(Buffer.from('%PDF-1.7\n')), 'pdf');
  assert.equal(f.sniff(Buffer.concat([Buffer.alloc(200, 0x20), Buffer.from('%PDF-1.4')])), 'pdf');
  // Um .zip ou .rar com um PDF guardado dentro tem "%PDF" no primeiro KB, mas é um compactado (um pacote de PDFs)
  assert.equal(f.sniff(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 1), Buffer.from('livro.pdf%PDF-1.4')])), 'cbz');
  assert.equal(f.sniff(Buffer.concat([Buffer.from('Rar!\x1a\x07\x00', 'latin1'), Buffer.alloc(40, 1), Buffer.from('livro.pdf%PDF-1.4')])), 'cbr');
  assert.equal(f.sniff(Buffer.from('Rar!\x1a\x07\x00', 'latin1'), 'cbz'), 'cbr');
  assert.equal(f.sniff(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4])), 'cb7');
  assert.equal(f.sniff(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'cbr'), 'cbz');
  const mobi = Buffer.alloc(80); mobi.write('BOOKMOBI', 60, 'latin1');
  assert.equal(f.sniff(mobi, 'mobi'), 'mobi');
  assert.equal(f.sniff(mobi, 'azw3'), 'azw3');
  assert.equal(f.sniff(Buffer.from('<?xml version="1.0"?><FictionBook>')), 'fb2');
  assert.equal(f.sniff(Buffer.from('oi')), null);
});

test('EPUB é reconhecido pelo item "mimetype" do ZIP', (t) => {
  const dir = tmpDir(t);
  const epub = path.join(dir, 'livro.zip');
  makeZip(epub, [{ name: 'mimetype', data: Buffer.from('application/epub+zip') }, { name: 'OEBPS/a.xhtml', data: Buffer.from('<p/>') }]);
  assert.equal(f.detectFormat(epub), 'epub');
  const cbr = path.join(dir, 'hq.cbr'); // ".cbr" que na verdade é ZIP
  makeZip(cbr, [{ name: '01.jpg', data: Buffer.from('x') }]);
  assert.equal(f.detectFormat(cbr), 'cbz');
  assert.equal(f.fileNameFor('Tex: nº 1?', 'cbz'), 'Tex_ nº 1_.cbz');
  assert.equal(f.kindForFormat('cb7'), 'comic');
  assert.equal(f.kindForFormat('fb2'), 'book');
  assert.equal(f.kindForFormat('pdf'), null);
  assert.equal(f.isSupportedName('Revista.CBZ'), true);
  assert.equal(f.isSupportedName('nota.txt'), false);
});

test('páginas em ordem natural, sem lixo de sistema', () => {
  assert.equal(a.isJunk('__MACOSX/._01.jpg'), true);
  assert.equal(a.isJunk('hq/.DS_Store'), true);
  assert.equal(a.isJunk('hq/Thumbs.db'), true);
  assert.equal(a.isJunk('hq/01.jpg'), false);
  assert.deepEqual(a.sortPages(['p10.jpg', 'p2.jpg', 'p1.jpg', 'a/capa.jpg']), ['p1.jpg', 'p2.jpg', 'p10.jpg', 'a/capa.jpg']);
  assert.equal(a.pageFileName(0, 'x.jfif'), '0001.jpg');
  assert.equal(a.pageFileName(11, 'x.PNG'), '0012.png');
  assert.match(a.archiveError(new Error('end of central directory record signature not found')), /corrompido/);
  assert.match(a.archiveError({ reason: 'ERAR_MISSING_PASSWORD' }), /senha/);
  assert.equal(a.archiveError(new Error('outra coisa')), null);
});

test('CBZ: lista as páginas, lê o ComicInfo.xml e extrai na ordem de leitura', async (t) => {
  const dir = tmpDir(t);
  const cbz = path.join(dir, 'hq.cbz');
  makeZip(cbz, [
    { name: 'pag 10.jpg', data: Buffer.from('dez') },
    { name: 'pag 2.jpg', data: Buffer.from('dois') },
    { name: '__MACOSX/._pag 2.jpg', data: Buffer.from('lixo') },
    { name: 'ComicInfo.xml', data: Buffer.from('<ComicInfo><Series>Tex</Series></ComicInfo>') },
    { name: 'vazia.png', data: Buffer.alloc(0) },
  ]);
  const listing = await a.listPages(cbz);
  assert.equal(listing.type, 'zip');
  assert.deepEqual(listing.pages.map((p) => p.name), ['pag 2.jpg', 'pag 10.jpg']);
  assert.equal(listing.comicInfo, 'ComicInfo.xml');
  assert.match((await a.readEntry(cbz, 'ComicInfo.xml')).toString(), /Tex/);
  assert.equal(await a.readEntry(cbz, 'nao-existe.xml'), null);

  const seen = [];
  const out = path.join(dir, 'paginas');
  const files = await a.extractPages(cbz, out, { onPage: (i, p) => seen.push([i, path.basename(p)]) });
  assert.deepEqual(files.map((p) => path.basename(p)), ['0001.jpg', '0002.jpg']);
  assert.deepEqual(seen, [[0, '0001.jpg'], [1, '0002.jpg']]);
  assert.equal(fs.readFileSync(files[1], 'utf8'), 'dez');
  // Cancelar antes de começar não extrai nada
  const ac = new AbortController(); ac.abort();
  await assert.rejects(a.extractPages(cbz, path.join(dir, 'outra'), { signal: ac.signal }), /USER_CANCELED/);
});

test('arquivo que não é HQ compactada dá erro claro', async (t) => {
  const pdf = path.join(tmpDir(t), 'a.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 nada');
  await assert.rejects(a.listPages(pdf), /não é uma HQ compactada/);
});

test('a biblioteca de RAR não deixa no processo os ouvintes que fecham o app em qualquer erro solto', () => {
  // Os dois ouvintes, com o texto exato que a biblioteca pendura ao carregar
  const ExitStatus = class {};
  const onError = function(ex){if(!(ex instanceof ExitStatus)){throw ex}};
  const onReject = function(reason){throw reason};
  const mine = () => {};
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onReject);
  process.on('unhandledRejection', mine);
  try {
    a.dropRarTraps();
    assert.equal(process.listeners('uncaughtException').includes(onError), false);
    assert.equal(process.listeners('unhandledRejection').includes(onReject), false);
    assert.equal(process.listeners('unhandledRejection').includes(mine), true, 'os ouvintes do próprio app ficam');
  } finally {
    for (const [ev, fn] of [['uncaughtException', onError], ['unhandledRejection', onReject], ['unhandledRejection', mine]]) process.removeListener(ev, fn);
  }
});
