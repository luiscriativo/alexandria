// Qualidade nas Fontes do Telegram: espiar o arquivo na fonte sem baixar (páginas, tamanho em
// pixels, compressão) em cada formato, juntar as cópias iguais numa busca, guardar a medida e
// buscar uma página de amostra.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const F = require('../../scripts/quality-fixtures');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { probeRemote, samplePage, PEEK } = require('../src/main/shared/remote-probe');
const { probeImage } = require('../src/main/shared/image-probe');
const { TelegramSources } = require('../src/main/tg-sources');

/** 150 páginas de 1988 × 3056 em JPEG de qualidade 88, ~480 KB cada; a capa é menor e mais comprimida. */
const pages = (n = 150, opts = {}) => Array.from({ length: n }, (_, i) => ({
  name: `pag_${String(i + 1).padStart(3, '0')}.jpg`,
  data: i === 0 ? F.fakeJpeg(1200, 1800, { quality: 70, bytes: 300000 }) : F.fakeJpeg(1988, 3056, { quality: 88, bytes: 480000 + i * 10, ...opts }),
}));

const MB = 1024 * 1024;

test('CBZ: páginas e peso exatos, tamanho e compressão do miolo, lendo menos de 1% do arquivo', async () => {
  const buf = F.zipOf([...pages(), { name: 'ComicInfo.xml', data: Buffer.from('<ComicInfo/>') }, { name: '__MACOSX/._pag_001.jpg', data: Buffer.alloc(200) }]);
  const src = F.sourceOf(buf);
  const r = await probeRemote(src, 'cbz');
  assert.deepEqual([r.kind, r.pages, r.exact, r.w, r.h, r.type, r.q, r.sub, r.lossless], ['pages', 150, true, 1988, 3056, 'jpeg', 88, '4:2:0', false]);
  assert.ok(r.pageBytes > 470000 && r.pageBytes < 490000);
  assert.ok(buf.length > 60 * MB);
  assert.ok(src.requests <= 6, `${src.requests} pedidos`);
  assert.ok(src.bytes < 0.01 * buf.length, `${src.bytes} bytes lidos`);
  assert.equal(r.requests, src.requests);
});

test('CBZ com as páginas compactadas (deflate) e com cabeçalho comprido antes do tamanho', async () => {
  const deflated = await probeRemote(F.sourceOf(F.zipOf(pages(30), { deflate: true })), 'cbz');
  assert.deepEqual([deflated.pages, deflated.w, deflated.h, deflated.q], [30, 1988, 3056, 88]);
  // EXIF ou perfil de cor de 60 KB antes do tamanho: o começo curto não basta, lê-se mais
  const long = await probeRemote(F.sourceOf(F.zipOf(pages(20, { pad: 60000 }))), 'cbz');
  assert.deepEqual([long.w, long.h, long.q], [1988, 3056, 88]);
});

test('EPUB: o de HQ é medido como páginas; o de texto não tem o que medir', async () => {
  const comic = F.zipOf([{ name: 'mimetype', data: Buffer.from('application/epub+zip') }, ...pages(40).map((p) => ({ name: `OEBPS/images/${p.name}`, data: p.data }))]);
  const a = await probeRemote(F.sourceOf(comic), 'epub');
  assert.deepEqual([a.kind, a.pages, a.exact, a.w, a.h], ['pages', 40, false, 1988, 3056]);
  const book = F.zipOf([{ name: 'OEBPS/capitulo1.xhtml', data: Buffer.alloc(900000, 65) }, { name: 'OEBPS/capa.jpg', data: F.fakeJpeg(600, 900) }]);
  assert.equal((await probeRemote(F.sourceOf(book), 'epub')).kind, 'text');
});

test('MOBI: as páginas são registros; o arquivo "duplo" não conta cada página duas vezes', async () => {
  const images = pages(60).map((p) => p.data);
  const single = await probeRemote(F.sourceOf(F.mobiOf(images)), 'mobi');
  const dual = F.mobiOf(images, { dual: true });
  const src = F.sourceOf(dual);
  const r = await probeRemote(src, 'mobi');
  assert.deepEqual([r.kind, r.pages, r.exact, r.w, r.h, r.q], ['pages', 60, false, 1988, 3056, 88]);
  assert.equal(single.pages, 60);
  assert.ok(Math.abs(r.pageBytes - single.pageBytes) < 2000, 'o peso por página não dobra com o arquivo duplo');
  assert.ok(src.requests <= 6, `${src.requests} pedidos`);
  // MOBI de texto (só a capa em imagem)
  assert.equal((await probeRemote(F.sourceOf(F.mobiOf([F.fakeJpeg(600, 900, { bytes: 9000 })], { text: 'a'.repeat(400000) })), 'mobi')).kind, 'text');
});

test('CBR (RAR 4 e RAR 5, páginas só guardadas): tamanho do miolo e páginas por estimativa', async () => {
  for (const make of [F.rar4Of, F.rar5Of]) {
    const buf = make(pages());
    const src = F.sourceOf(buf);
    const r = await probeRemote(src, 'cbr');
    assert.deepEqual([r.kind, r.exact, r.w, r.h, r.q, r.note], ['pages', false, 1988, 3056, 88, undefined], make.name);
    assert.ok(Math.abs(r.pages - 150) <= 3, `${make.name}: estimou ${r.pages} páginas`);
    assert.ok(src.requests <= 10, `${make.name}: ${src.requests} pedidos`);
    assert.ok(src.bytes < 0.012 * buf.length);
  }
  // Arquivo pequeno, lido até o fim: aí a conta das páginas é exata
  const small = await probeRemote(F.sourceOf(F.rar4Of(pages(4))), 'cbr');
  assert.deepEqual([small.pages, small.exact], [4, true]);
});

test('CBR com as páginas compactadas: não dá para ver o tamanho sem baixar, e isso é dito', async () => {
  const r = await probeRemote(F.sourceOf(F.rar4Of(pages(40), { method: 0x33 })), 'cbr');
  assert.deepEqual([r.kind, r.note, r.w], ['pages', 'packed', undefined]);
  assert.ok(r.pages >= 38 && r.pages <= 42);
  await assert.rejects(samplePage(F.sourceOf(F.rar4Of(pages(40), { method: 0x33 })), 'cbr', 4), { code: 'PACKED' });
});

test('o que não é o que o nome diz: ZIP cortado dá erro de leitura; formatos sem leitura ficam "unknown"', async () => {
  const cut = F.zipOf(pages(20)).subarray(0, 3 * MB);
  await assert.rejects(probeRemote(F.sourceOf(cut), 'cbz'), /central directory/i);
  assert.equal((await probeRemote(F.sourceOf(Buffer.alloc(200000, 1)), 'cbr')).kind, 'unknown');
  assert.equal((await probeRemote(F.sourceOf(Buffer.alloc(200000, 1)), 'mobi')).kind, 'unknown');
  assert.equal((await probeRemote(F.sourceOf(Buffer.alloc(200000, 1)), 'cb7')).kind, 'unknown');
  assert.equal((await probeRemote(F.sourceOf(Buffer.alloc(200000, 1)), 'pdf')).kind, 'unknown', 'sem quem leia PDF');
  const pdf = await probeRemote(F.sourceOf(Buffer.alloc(200000, 1)), 'pdf', { pdf: async () => ({ kind: 'pages', pages: 90, exact: true, w: 1000, h: 1500 }) });
  assert.deepEqual([pdf.kind, pdf.pages, pdf.w], ['pages', 90, 1000]);
});

test('página de amostra: vem inteira e é a pedida, em CBZ, MOBI e CBR', async () => {
  const list = pages();
  for (const [ext, buf, index] of [['cbz', F.zipOf(list), 75], ['mobi', F.mobiOf(list.map((p) => p.data)), 75], ['cbr', F.rar4Of(list), 4], ['cbr', F.rar5Of(list), 4]]) {
    const src = F.sourceOf(buf);
    const s = await samplePage(src, ext, index);
    assert.equal(s.index, index, ext);
    assert.ok(s.data.equals(list[index].data), `${ext}: a página ${index} veio inteira`);
    assert.ok(src.bytes < 3 * MB, `${ext}: leu ${src.bytes} bytes`);
  }
  const last = await samplePage(F.sourceOf(F.zipOf(list)), 'cbz', 999);
  assert.equal(last.index, 149, 'além do fim: a última');
  await assert.rejects(samplePage(F.sourceOf(Buffer.alloc(5000)), 'cb7', 0), { code: 'UNSUPPORTED' });
});

// ── Nas Fontes ───────────────────────────────────────────────────────────

/** Uma conta de mentira com três fontes e a mesma HQ em várias versões (uma delas repostada). */
async function setup(t) {
  const root = tmpDir('alexandria-qualidade-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const conta = path.join(root, 'conta');
  fs.mkdirSync(path.join(conta, 'channel'), { recursive: true });
  fs.writeFileSync(path.join(conta, 'channel', 'messages.json'), '[]');
  const good = F.zipOf(pages(40));
  const small = F.zipOf(pages(40).map((p, i) => ({ name: p.name, data: F.fakeJpeg(1000, 1537, { quality: 45, bytes: 90000 + i }) })));
  const files = {
    c100: [{ id: 2, name: 'A Cidade Submersa - Marina Lobo.cbz', date: 100, body: good }, { id: 4, name: 'Outra Obra 07.cbz', date: 50, body: F.zipOf(pages(12)) }, { id: 6, name: 'A Cidade Submersa - Marina Lobo.cbr', date: 90, body: F.rar4Of(pages(40)) }],
    c200: [{ id: 3, name: 'A.Cidade.Submersa.Marina.Lobo.cbz', date: 300, body: good }, { id: 5, name: 'A Cidade Submersa - Marina Lobo (leve).cbz', date: 200, body: small }, { id: 7, name: 'A Cidade Submersa - Marina Lobo.pdf', date: 80, body: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(400000, 32)]) }],
    c300: [{ id: 9, name: 'A Cidade Submersa - Marina Lobo.cbz', date: 10, body: good }, { id: 11, name: 'A Cidade Submersa - cortado.cbz', date: 5, body: good.subarray(0, 2 * MB) }],
  };
  for (const [key, msgs] of Object.entries(files)) {
    const dir = path.join(conta, 'fontes', key);
    fs.mkdirSync(dir, { recursive: true });
    for (const m of msgs) fs.writeFileSync(path.join(dir, `${m.id}.bin`), m.body);
    fs.writeFileSync(path.join(dir, 'messages.json'), JSON.stringify(msgs.map(({ body, ...m }) => ({ ...m, file: `${m.id}.bin` }))));
  }
  fs.writeFileSync(path.join(conta, 'fontes.json'), JSON.stringify({ folders: [{ id: 7, title: 'Livros e HQs', chats: Object.keys(files) }], chats: { c100: { title: 'Gibis Clássicos', kind: 'channel' }, c200: { title: 'Sebo das HQs', kind: 'group' }, c300: { title: 'Nossa Biblioteca', kind: 'channel' } } }));
  const tg = new FakeTelegramService({ dir: conta, getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await tg.connect();
  // Conta os arquivos abertos na fonte e os pedaços pedidos
  const calls = { opened: 0, chunks: 0 };
  const open = tg.chatFileSource.bind(tg);
  tg.chatFileSource = async (key, id) => { calls.opened++; const s = await open(key, id); return { ...s, fetchChunk: (o, l) => { calls.chunks++; return s.fetchChunk(o, l); } }; };
  const seen = { pdf: [], images: 0 };
  const make = () => new TelegramSources({
    dir: root, telegram: tg, getFolderId: () => 7, pauseMs: 0, graceMs: 0,
    // A janela escondida do Admin, de mentira: o PDF "tem" 90 páginas de 1000 × 1500 e toda página de amostra é nítida
    pdfPage: async (file, index, withImage) => { seen.pdf.push({ size: file.size, chunk: file.chunkSize, index, withImage }); await file.fetchChunk(0, file.chunkSize); return { pages: 90, index: index ?? 45, w: 1000, h: 1500, text: 0, ...(withImage ? { image: { buffer: F.fakeJpeg(1000, 1500), width: 1000, height: 1500 }, metrics: { fine: 0.3, mid: 0.5, edges: 0.1, blocking: 1.2, pairing: 0.9 } } : {}) }; },
    imageMetrics: async (buf) => { seen.images++; const p = probeImage(buf); return { width: p.width, height: p.height, metrics: { fine: 0.12, mid: 0.27, edges: 0.1, blocking: 7, pairing: 0.9 } }; },
  });
  const src = make();
  t.after(() => src.shutdown());
  await src.refresh();
  return { root, tg, src, make, calls, seen };
}

const by = (list, re) => list.find((x) => re.test(x.name));

test('numa busca, as cópias iguais viram um resultado só; sem busca, cada arquivo aparece', async (t) => {
  const { src } = await setup(t);
  const all = src.search({});
  assert.equal(all.total, 8);
  assert.ok(all.results.every((r) => r.copies.length === 0 && r.quality === null));
  const r = src.search({ q: 'cidade submersa' });
  assert.equal(r.total, 5, 'as três cópias do mesmo CBZ contam uma vez');
  const head = r.results.find((x) => x.copies.length);
  assert.equal(head.name, 'A.Cidade.Submersa.Marina.Lobo.cbz', 'fica a primeira na ordem pedida (a mais recente)');
  assert.deepEqual(head.copies.map((c) => c.source).sort(), ['Gibis Clássicos', 'Nossa Biblioteca']);
  assert.equal(src.search({ q: 'cidade submersa', sort: 'name' }).results.find((x) => x.copies.length).name, 'A Cidade Submersa - Marina Lobo.cbz');
  // Mesmo tamanho em formatos diferentes não é a mesma cópia; e a página seguinte não repete ninguém
  assert.equal(src.search({ q: 'cidade submersa', format: 'cbz' }).total, 3);
  assert.equal(src.search({ q: 'cidade submersa', limit: 2 }).results.length + src.search({ q: 'cidade submersa', offset: 2, limit: 10 }).results.length, 5);
  // Marcar a cópia que aparece e as outras como verificadas tira o grupo inteiro da busca
  src.markSeen([head.ref, ...head.copies.map((c) => c.ref)], true);
  assert.equal(src.search({ q: 'cidade submersa' }).total, 4);
  assert.equal(src.search({ q: 'cidade submersa', seen: 'only' }).total, 1);
});

test('a medida é tirada uma vez por arquivo, vale para as cópias iguais e fica guardada', async (t) => {
  const { root, src, make, calls } = await setup(t);
  const r = src.search({ q: 'cidade submersa' });
  const head = r.results.find((x) => x.copies.length);
  const q = await src.quality(head.ref);
  assert.deepEqual([q.kind, q.pages, q.exact, q.w, q.h, q.q], ['pages', 40, true, 1988, 3056, 88]);
  assert.equal(calls.opened, 1);
  const chunks = calls.chunks;
  assert.ok(chunks <= 6);
  // De novo, e pelas cópias em outras fontes: nada é pedido à fonte
  assert.deepEqual(await src.quality(head.ref), q);
  for (const c of head.copies) assert.deepEqual(await src.quality(c.ref), q);
  assert.deepEqual([calls.opened, calls.chunks], [1, chunks]);
  // A busca seguinte já traz a medida; sem busca, não
  assert.deepEqual(src.search({ q: 'cidade submersa' }).results.find((x) => x.ref === head.ref).quality, q);
  assert.equal(src.search({}).results.find((x) => x.ref === head.ref).quality, null);
  // Vários pedidos juntos do mesmo arquivo: uma leitura só
  const light = by(r.results, /leve/);
  const [a, b] = await Promise.all([src.quality(light.ref), src.quality(light.ref)]);
  assert.equal(a, b);
  assert.deepEqual([a.w, a.h, a.q], [1000, 1537, 45]);
  assert.equal(calls.opened, 2);
  // Fechou e abriu o Admin: a medida continua lá
  src.flushQuality();
  assert.ok(fs.existsSync(path.join(root, 'tg-fontes', 'qualidade.json')));
  const again = make();
  t.after(() => again.shutdown());
  assert.deepEqual(await again.quality(head.ref), q);
  assert.equal(calls.opened, 2);
});

test('cada formato na fonte: CBR por estimativa, PDF pela janela escondida, arquivo cortado anotado', async (t) => {
  const { src, seen } = await setup(t);
  const r = src.search({ q: 'cidade submersa' }).results;
  const cbr = await src.quality(by(r, /\.cbr$/).ref);
  assert.deepEqual([cbr.kind, cbr.exact, cbr.w, cbr.h], ['pages', false, 1988, 3056]);
  const pdf = await src.quality(by(r, /\.pdf$/).ref);
  assert.deepEqual([pdf.kind, pdf.pages, pdf.exact, pdf.w, pdf.h, pdf.type, pdf.q], ['pages', 90, true, 1000, 1500, 'pdf', null]);
  assert.ok(pdf.pageBytes > 4000 && pdf.pageBytes < 5000);
  assert.deepEqual([seen.pdf[0].chunk, seen.pdf[0].index, seen.pdf[0].withImage], [PEEK, 2, false], 'o PDF é lido em pedaços pequenos, numa das primeiras páginas (chegar ao meio custa caro)');
  const cut = await src.quality(by(r, /cortado/).ref);
  assert.deepEqual([cut.kind, cut.note], ['unknown', 'broken']);
});

test('página de amostra: fica guardada, é medida pelos pixels e a medida do arquivo passa a contar isso', async (t) => {
  const { root, src, calls, seen } = await setup(t);
  const r = src.search({ q: 'cidade submersa' }).results;
  const head = r.find((x) => x.copies.length);
  const s = await src.sample(head.ref, null);
  assert.equal(s.ok, true);
  assert.deepEqual([s.index, s.pages, s.width, s.height, s.type, s.q], [20, 40, 1988, 3056, 'jpeg', 88], 'sem dizer a página, vem a do meio');
  assert.ok(fs.existsSync(s.file) && s.file.startsWith(path.join(root, 'tg-fontes', 'amostras')));
  assert.ok(fs.statSync(s.file).size > 400000);
  // As medidas (de mentira, aqui) dizem "esticada e com blocos": é o que fica na medida do arquivo
  assert.deepEqual([s.judge.soft, s.judge.blocky], [true, true]);
  assert.deepEqual([s.measure.px.soft, s.measure.px.blocky, s.measure.px.index], [true, true, 20]);
  assert.equal((await src.quality(head.ref)).px.soft, true);
  assert.equal(seen.images, 1);
  // De novo (e pela cópia em outra fonte): vem do disco
  const opened = calls.opened;
  const again = await src.sample(head.copies[0].ref, null);
  assert.equal(again.file, s.file);
  assert.deepEqual([calls.opened, seen.images], [opened, 1]);
  // Outra página é outra amostra
  const other = await src.sample(head.ref, 3);
  assert.equal(other.index, 3);
  assert.notEqual(other.file, s.file);
  // CBR: só as primeiras páginas; PDF: a página é desenhada pela janela escondida
  const cbr = await src.sample(by(r, /\.cbr$/).ref, null);
  assert.equal(cbr.index, 4);
  const pdf = await src.sample(by(r, /\.pdf$/).ref, 7);
  assert.deepEqual([pdf.index, pdf.type, pdf.width, pdf.judge.soft], [7, 'pdf', 1000, false]);
  assert.deepEqual([seen.pdf.at(-1).index, seen.pdf.at(-1).withImage], [7, true]);
  // Sem dizer a página, o PDF também fica numa das primeiras
  assert.equal((await src.sample(by(r, /\.pdf$/).ref, null)).index, 4);
  // O arquivo cortado não tem página para mostrar
  const bad = await src.sample(by(r, /cortado/).ref, null).then(() => null, (err) => err);
  assert.ok(bad, 'o arquivo cortado dá erro');
});

test('arquivo apagado na fonte: a medição tira o resultado da busca', async (t) => {
  const { src, tg } = await setup(t);
  const other = src.search({ q: 'outra obra' }).results[0];
  const file = path.join(tg._sourceDir('c100'), 'messages.json');
  fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).filter((m) => m.id !== other.id)));
  assert.equal(await src.quality(other.ref), null);
  assert.equal(src.search({ q: 'outra obra' }).total, 0);
});
