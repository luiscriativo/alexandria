// Capas tiradas de dentro do arquivo: o EPUB que não marca a capa (usa a primeira imagem do
// começo do livro) e o "Do arquivo" da ficha — imagens do EPUB, páginas da HQ e do PDF —,
// que viram um lote temporário para escolher e somem depois.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { tmpDir } = require('../../scripts/test-tmp');
const { zipFolder } = require('../src/main/shared/zip');
const importer = require('../src/main/shared/importer');
const { boot, makePdf } = require('./helpers');

/** JPEG com ruído (não comprime: passa do tamanho mínimo de uma capa). */
async function noise(width, height, seed = 1) {
  const buf = Buffer.alloc(width * height * 3);
  let x = seed;
  for (let i = 0; i < buf.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; buf[i] = x & 255; }
  return sharp(buf, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

const aged = (file) => { const old = new Date(Date.now() - 3600 * 1000); fs.utimesSync(file, old, old); };

/**
 * EPUB que NÃO marca a capa (nem no manifesto, nem por nome): a capa é a primeira imagem da
 * página de abertura. Tem também uma ilustração, um logotipo pequeno e uma imagem solta.
 */
async function epubSemCapaMarcada(file) {
  const src = tmpDir('alexandria-epub-capa-');
  const w = (rel, data) => { const p = path.join(src, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
  w('mimetype', 'application/epub+zip');
  w('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/livro.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  w('OEBPS/livro.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:rowley</dc:identifier><dc:title>Histórias Supimpas de Terror 2</dc:title><dc:creator>Jeff Kinney</dc:creator><dc:language>pt</dc:language></metadata><manifest>
    <item id="t0" href="texto/abertura.xhtml" media-type="application/xhtml+xml"/>
    <item id="t1" href="texto/cap1.xhtml" media-type="application/xhtml+xml"/>
    <item id="i1" href="imagens/frente.jpg" media-type="image/jpeg"/>
    <item id="i2" href="imagens/ilustra.jpg" media-type="image/jpeg"/>
    <item id="i3" href="imagens/logo.jpg" media-type="image/jpeg"/>
    <item id="i4" href="imagens/solta.jpg" media-type="image/jpeg"/>
  </manifest><spine><itemref idref="t0"/><itemref idref="t1"/></spine></package>`);
  w('OEBPS/texto/abertura.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><div><img src="../imagens/frente.jpg" alt=""/></div></body></html>');
  w('OEBPS/texto/cap1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="../imagens/logo.jpg"/><p>Era uma vez.</p><svg xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="../imagens/ilustra.jpg"/></svg></body></html>');
  w('OEBPS/imagens/frente.jpg', await noise(320, 480, 1));
  w('OEBPS/imagens/ilustra.jpg', await noise(400, 300, 2));
  w('OEBPS/imagens/logo.jpg', await sharp({ create: { width: 40, height: 20, channels: 3, background: '#333' } }).jpeg().toBuffer());
  w('OEBPS/imagens/solta.jpg', await noise(300, 300, 3));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  aged(file);
}

/** HQ com páginas grandes e diferentes (as miniaturas de 60 px dos outros testes são pequenas demais para capa). */
async function bigCbz(file, pages = 3) {
  const src = tmpDir('alexandria-cbz-capa-');
  for (let i = 1; i <= pages; i++) fs.writeFileSync(path.join(src, `pag ${String(i).padStart(2, '0')}.jpg`), await noise(300, 450, 10 + i));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  aged(file);
}

function server(t) {
  const s = boot();
  t.after(() => s.core.shutdown());
  const rpc = (channel, ...args) => s.core.invoke(channel, args);
  return { ...s, rpc };
}

async function importOne(s, file) {
  await s.core.inbox.scan();
  const d = s.core.inbox.drafts.find((x) => x.name === path.basename(file));
  assert.ok(d, `${path.basename(file)} entrou na lista`);
  return d;
}

test('EPUB sem capa marcada: a imagem da página de abertura vira a capa; logotipo pequeno não conta', async (t) => {
  const s = server(t);
  const file = path.join(s.entrada, 'Rowley Apresenta 2.epub');
  await epubSemCapaMarcada(file);

  const r = await importer.epubImages(file);
  assert.deepEqual(r.images.map((p) => path.posix.basename(p)), ['frente.jpg', 'ilustra.jpg', 'solta.jpg'], 'ordem: capítulos na ordem de leitura, depois o que sobra; sem o logotipo');
  assert.deepEqual(r.early.map((p) => path.posix.basename(p)), ['frente.jpg', 'ilustra.jpg']);

  const d = await importOne(s, file);
  assert.ok(d.cover, 'a obra entra com capa');
  assert.deepEqual([d.cover.width, d.cover.height], [320, 480]);
  assert.equal(d.notes.some((n) => /Sem capa/.test(n)), false);
});

test('"Do arquivo" numa obra do acervo (EPUB): escolhe uma das imagens e ela vira a capa', async (t) => {
  const s = server(t);
  const file = path.join(s.entrada, 'Rowley Apresenta 2.epub');
  await epubSemCapaMarcada(file);
  const d = await importOne(s, file);
  await s.core.inbox.commit([d.id]);
  const [w] = s.core.store.works;

  const r = await s.rpc('work:coverPicks', w.id);
  assert.equal(r.ok, true);
  assert.deepEqual(r.items.map((x) => [x.width, x.height]), [[320, 480], [400, 300], [300, 300]]);
  assert.deepEqual(r.items.map((x) => x.label), ['Começo do livro', 'Começo do livro', 'Imagem do livro']);
  assert.ok(r.items.every((x) => x.source === 'EPUB'));
  assert.equal('file' in r.items[0], false, 'o caminho no servidor não vai para a tela');
  // A tela mostra cada uma por /media/escolha/<lote>/<n>.jpg
  const shown = s.core.mediaFile('escolha', `${r.set}/${r.items[1].name}`);
  assert.ok(shown && fs.existsSync(shown));
  assert.equal(s.core.mediaFile('escolha', `${r.set}/../../settings.json`), null, 'nada fora do lote');
  assert.equal(s.core.mediaFile('escolha', `nao-existe/${r.items[1].name}`), null);

  const up = await s.rpc('work:setCover', w.id, { kind: 'pick', set: r.set, name: r.items[1].name });
  assert.equal(up.ok, true);
  assert.deepEqual([up.work.local.coverWidth, up.work.local.coverHeight], [400, 300]);
  assert.match((await s.rpc('work:setCover', w.id, { kind: 'pick', set: r.set, name: '99.jpg' })).error, /não está mais disponível/);
  assert.match((await s.rpc('work:setCover', w.id, { kind: 'pick', set: '../..', name: '1.jpg' })).error, /não está mais disponível/);
  assert.equal((await s.rpc('work:coverPicks', 'nao-existe')).code, 'NOT_FOUND');

  // Os lotes ficam nos temporários da biblioteca e somem ao desligar
  const dir = path.join(s.libraryDir, '.tmp', 'capas-escolha');
  assert.ok(fs.readdirSync(dir).includes(r.set));
  s.core.shutdown();
  assert.equal(fs.existsSync(path.join(dir, r.set)), false);
});

test('"Do arquivo" na HQ (CBZ) e no PDF: as primeiras páginas; também na ficha da importação', async (t) => {
  const s = server(t);
  await bigCbz(path.join(s.entrada, 'Tex 012.cbz'), 3);
  makePdf(path.join(s.entrada, 'Almanaque 1983.pdf'), { pages: 3 });
  await s.core.inbox.scan();
  const cbz = s.core.inbox.drafts.find((x) => x.name === 'Tex 012.cbz');
  const pdf = s.core.inbox.drafts.find((x) => x.name === 'Almanaque 1983.pdf');

  // Na importação: escolhe a página 2 da HQ como capa
  const ri = await s.rpc('import:coverPicks', cbz.id);
  assert.deepEqual(ri.items.map((x) => x.label), ['Página 1', 'Página 2', 'Página 3']);
  assert.ok(ri.items.every((x) => x.source === 'CBZ'));
  const di = await s.rpc('import:setCover', cbz.id, { kind: 'pick', set: ri.set, name: ri.items[1].name });
  assert.equal(di.ok, true);
  assert.deepEqual([di.draft.cover.width, di.draft.cover.height], [300, 450]);
  assert.equal((await s.rpc('import:coverPicks', 'nao-existe')).code, 'NOT_FOUND');

  // No acervo: o PDF desenha as primeiras páginas
  await s.core.inbox.commit([pdf.id]);
  const w = s.core.store.works.find((x) => x.format === 'pdf');
  const rp = await s.rpc('work:coverPicks', w.id);
  assert.equal(rp.ok, true);
  assert.deepEqual(rp.items.map((x) => x.label), ['Página 1', 'Página 2', 'Página 3']);
  assert.ok(rp.items.every((x) => x.source === 'PDF' && x.height === 1400), 'desenhadas grandes, como a capa');
  const up = await s.rpc('work:setCover', w.id, { kind: 'pick', set: rp.set, name: rp.items[2].name });
  assert.equal(up.ok, true);
});

test('"Do arquivo" sem nenhuma imagem que sirva: lista vazia, sem lote guardado', async (t) => {
  const s = server(t);
  const src = tmpDir('alexandria-cbz-mini-');
  fs.writeFileSync(path.join(src, 'p1.jpg'), await sharp({ create: { width: 60, height: 90, channels: 3, background: '#a33' } }).jpeg().toBuffer());
  const file = path.join(s.entrada, 'Mini 001.cbz');
  await zipFolder(src, file, { withRoot: false });
  aged(file);
  const d = await importOne(s, file);
  const r = await s.rpc('import:coverPicks', d.id);
  assert.deepEqual([r.ok, r.items.length], [true, 0], 'página pequena demais para capa');
  assert.equal(fs.readdirSync(path.join(s.libraryDir, '.tmp', 'capas-escolha')).length, 0);
});
