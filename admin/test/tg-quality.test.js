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
const { probeRemote, samplePage, coverPage, PEEK } = require('../src/main/shared/remote-probe');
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

test('CBR com as páginas compactadas: um pedido basta para saber que só dá para medir baixando', async () => {
  const src = F.sourceOf(F.rar4Of(pages(40), { method: 0x33 }));
  const r = await probeRemote(src, 'cbr');
  assert.deepEqual([r.kind, r.note, r.w, r.pages], ['unknown', 'packed', undefined, undefined]);
  assert.equal(src.requests, 1);
  await assert.rejects(samplePage(F.sourceOf(F.rar4Of(pages(40), { method: 0x33 })), 'cbr', 4), { code: 'PACKED' });
  // O primeiro arquivo de dentro não é página (um aviso de quem escaneou): olha-se um pouco adiante
  const withNote = F.rar4Of([{ name: 'leia.txt', data: Buffer.alloc(300, 65) }, ...pages(20)]);
  assert.equal((await probeRemote(F.sourceOf(withNote), 'cbr')).w, 1988);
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
    imageMetrics: async (buf) => { seen.images++; const p = probeImage(buf); return { width: p.width, height: p.height, metrics: seen.metrics?.(buf) || { fine: 0.12, mid: 0.27, edges: 0.1, blocking: 7, pairing: 0.9 } }; },
    // A "cara" de uma página, de mentira: sai do tamanho dela (páginas iguais, caras iguais)
    pageGray: async (buf) => { let n = buf.length; const g = new Uint8Array(72); for (let i = 0; i < 72; i++) { n = (n * 1664525 + 1013904223) >>> 0; g[i] = n >>> 24; } return g; },
    shrinkImage: async (buf) => { seen.shrunk = (seen.shrunk || 0) + 1; return Buffer.concat([Buffer.from('PEQUENA:'), buf.subarray(0, 600)]); },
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

test('capa de dentro do arquivo: só quando é certa (primeira página do CBZ, capa declarada do EPUB e do MOBI)', async () => {
  const list = pages(30);
  assert.ok((await coverPage(F.sourceOf(F.zipOf(list)), 'cbz')).equals(list[0].data));
  // EPUB: a imagem chamada "cover"
  const cover = F.fakeJpeg(600, 900, { bytes: 50000 });
  const epub = F.zipOf([{ name: 'OEBPS/images/a-primeira.jpg', data: list[1].data }, { name: 'OEBPS/images/cover.jpg', data: cover }]);
  assert.ok((await coverPage(F.sourceOf(epub), 'epub')).equals(cover));
  // Pouco do arquivo é lido: o índice e a página de abertura
  const big = F.sourceOf(F.zipOf(pages(150)));
  await coverPage(big, 'cbz');
  assert.ok(big.bytes < 1024 * 1024, `${big.bytes} bytes lidos`);
  // O que fica sem capa: CBR (quase nunca dá para ler), EPUB sem imagem "cover", página grande demais, formato sem leitura
  for (const make of [F.rar4Of, F.rar5Of]) { const src = F.sourceOf(make(list)); assert.equal(await coverPage(src, 'cbr'), null); assert.equal(src.requests, 0, 'nem se lê o arquivo'); }
  assert.equal(await coverPage(F.sourceOf(F.zipOf(list.map((p) => ({ name: `OEBPS/${p.name}`, data: p.data })))), 'epub'), null);
  assert.equal(await coverPage(F.sourceOf(F.zipOf(list)), 'cbz', { maxBytes: 1000 }), null);
  assert.equal(await coverPage(F.sourceOf(Buffer.alloc(9000)), 'cb7'), null);
});

test('nas Fontes: sem miniatura nem foto na conversa, a capa sai de dentro do arquivo, pequena, uma vez só', async (t) => {
  const { root, src, calls, seen } = await setup(t);
  const r = src.search({ q: 'cidade submersa' }).results;
  const cbz = by(r, /leve/);
  const file = await src.cover(cbz.ref);
  assert.ok(file && file.startsWith(path.join(root, 'tg-fontes', 'capas')));
  assert.equal(fs.readFileSync(file).subarray(0, 8).toString(), 'PEQUENA:', 'a página passou pela redução antes de ser guardada');
  assert.equal(seen.shrunk, 1);
  const opened = calls.opened;
  assert.equal(await src.cover(cbz.ref), file);
  assert.equal(calls.opened, opened, 'de novo: sai do disco');
  // PDF: a primeira página desenhada pela janela escondida, já pequena
  const pdf = await src.cover(by(r, /\.pdf$/).ref);
  assert.ok(pdf);
  assert.deepEqual([seen.pdf.at(-1).index, seen.pdf.at(-1).withImage], [0, true]);
  // CBR: fica sem capa, e o arquivo nem é aberto na fonte
  const before = calls.opened;
  assert.equal(await src.cover(by(r, /\.cbr$/).ref), null);
  assert.equal(calls.opened, before);
  // Arquivo cortado: não há capa dentro dele, e isso fica anotado (não se tenta a cada vez)
  const cut = by(r, /cortado/);
  assert.equal(await src.cover(cut.ref), null);
  const after = calls.opened;
  assert.equal(await src.cover(cut.ref), null);
  assert.equal(calls.opened, after);
});

test('capa de dentro do arquivo: falha de rede não é anotada como "não tem capa"', async (t) => {
  const { src, tg, calls } = await setup(t);
  const ref = by(src.search({ q: 'cidade submersa' }).results, /leve/).ref;
  const open = tg.chatFileSource;
  tg.chatFileSource = async () => { throw new Error('TIMEOUT'); };
  assert.equal(await src.cover(ref), null);
  tg.chatFileSource = open;
  assert.ok(await src.cover(ref), 'com a rede de volta, a capa vem');
  assert.ok(calls.opened >= 1);
});

test('comparar versões: vem a página da mesma posição, e a comparação diz se é a mesma página', async (t) => {
  const { src, tg, calls } = await setup(t);
  // Outra versão com duas páginas de créditos no começo: as páginas de verdade ficam duas posições adiante
  const shifted = F.zipOf([{ name: '000_creditos.jpg', data: F.fakeJpeg(900, 1300, { bytes: 70001 }) }, { name: '000_grupo.jpg', data: F.fakeJpeg(900, 1300, { bytes: 70002 }) }, ...pages(40)]);
  // E outra com as mesmas páginas, na mesma ordem, em outro arquivo (um ComicInfo a mais)
  const same = F.zipOf([...pages(40), { name: 'ComicInfo.xml', data: Buffer.from('<ComicInfo/>') }]);
  const dir = tg._sourceDir('c100');
  fs.writeFileSync(path.join(dir, '20.bin'), shifted);
  fs.writeFileSync(path.join(dir, '22.bin'), same);
  const file = path.join(dir, 'messages.json');
  fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file, 'utf8')), { id: 20, name: 'A Cidade Submersa - com creditos.cbz', date: 400, file: '20.bin' }, { id: 22, name: 'A Cidade Submersa - outra copia.cbz', date: 401, file: '22.bin' }]));
  await src.refresh();
  const r = src.search({ q: 'cidade submersa' }).results;
  const first = await src.sample(r.find((x) => x.copies.length).ref, 20);
  assert.equal(first.look.length, 64);
  const a = await src.sampleLike(by(r, /outra copia/).ref, 20, first.look);
  assert.deepEqual([a.ok, a.index, a.matched], [true, 20, true]);
  // Páginas deslocadas: vem a da mesma posição (uma página só é buscada), avisando que é outra
  const opened = calls.opened;
  const b = await src.sampleLike(by(r, /creditos/).ref, 20, first.look);
  assert.deepEqual([b.ok, b.index, b.matched], [true, 20, false]);
  assert.equal(calls.opened - opened, 2, 'a medida do arquivo e uma página: nada de procurar nas vizinhas');
  // Sem referência (a página de referência não pôde ser reduzida): não dá para saber
  const c = await src.sampleLike(by(r, /creditos/).ref, 20, null);
  assert.deepEqual([c.index, c.matched], [20, null]);
});

test('a nota do arquivo vem do conjunto das páginas medidas: vale a que mostrou mais detalhe', async (t) => {
  const { src, seen } = await setup(t);
  const ref = src.search({ q: 'cidade submersa' }).results.find((x) => x.copies.length).ref;
  // Página 3: texto grande, pouco detalhe e com blocos. Página 20: traço fino, nítida
  seen.metrics = (buf) => (buf.length === 480000 + 3 * 10 ? { fine: 0.15, mid: 0.41, edges: 0.1, blocking: 8, pairing: 0.9 } : { fine: 0.3, mid: 0.5, edges: 0.1, blocking: 1.2, pairing: 0.9 });
  const a = await src.sample(ref, 3);
  assert.deepEqual([a.judge.scale < 1, a.measure.px.scale < 1, a.measure.px.index], [true, true, 3]);
  const b = await src.sample(ref, 20);
  assert.equal(b.judge.scale, 1);
  assert.deepEqual([b.measure.px.scale, b.measure.px.soft, b.measure.px.index], [1, false, 20], 'a página nítida prova que o detalhe existe');
  assert.equal(b.measure.px.blocky, true, 'os degraus de compressão contam se aparecerem em qualquer página');
  assert.deepEqual(Object.keys((await src.quality(ref)).pxPages).sort(), ['20', '3']);
});

test('capa de dentro do MOBI: a imagem que o cabeçalho diz ser a capa; sem essa indicação, fica sem', async () => {
  const list = pages(30).map((p) => p.data);
  const cover = F.fakeJpeg(600, 900, { bytes: 40000 });
  // A capa é a última imagem do arquivo (o costume dos conversores): o cabeçalho aponta para ela
  const mobi = F.mobiOf([...list, cover], { cover: 30 });
  assert.ok((await coverPage(F.sourceOf(mobi), 'mobi')).equals(cover));
  // Sem a indicação, a primeira imagem pode ser uma página qualquer: melhor sem capa
  assert.equal(await coverPage(F.sourceOf(F.mobiOf([...list, cover])), 'mobi'), null);
  // A medida das páginas não muda com a indicação da capa
  assert.equal((await probeRemote(F.sourceOf(mobi), 'mobi')).w, 1988);
});

test('capa de dentro do EPUB de HQ: a capa genérica do conversor (bem mais leve que as páginas) não serve', async () => {
  const list = pages(30);
  const generic = F.fakeJpeg(600, 800, { bytes: 11000 });
  const epub = F.zipOf([{ name: 'cover.jpeg', data: generic }, ...list.map((p) => ({ name: `OEBPS/images/${p.name}`, data: p.data }))]);
  assert.equal(await coverPage(F.sourceOf(epub), 'epub'), null, 'fica sem capa em vez de uma capa que não diz nada');
  // Num livro de texto a imagem "cover" é a capa mesmo, por menor que seja
  const book = F.zipOf([{ name: 'OEBPS/texto.xhtml', data: Buffer.alloc(800000, 65) }, { name: 'OEBPS/cover.jpg', data: generic }, { name: 'OEBPS/figura.jpg', data: F.fakeJpeg(900, 900, { bytes: 90000 }) }]);
  assert.ok((await coverPage(F.sourceOf(book), 'epub')).equals(generic));
});

test('PDF caro de ler: a medida e a capa desistem cedo; pedir para ver a página continua valendo', async (t) => {
  const { src, seen } = await setup(t);
  const ref = by(src.search({ q: 'cidade submersa' }).results, /\.pdf$/).ref;
  // Este PDF "obriga" a ler 200 pedaços para abrir qualquer página
  const hungry = async (file, index, withImage) => {
    seen.pdf.push({ index, withImage });
    for (let i = 0; i < 200; i++) await file.fetchChunk(i * file.chunkSize, file.chunkSize);
    return { pages: 90, index: index ?? 0, w: 1000, h: 1500, text: 0, ...(withImage ? { image: { buffer: F.fakeJpeg(1000, 1500), width: 1000, height: 1500 }, metrics: null } : {}) };
  };
  src.pdfPage = hungry;
  const q = await src.quality(ref);
  assert.deepEqual([q.kind, q.note], ['unknown', 'costly']);
  assert.equal(await src.cover(ref), null, 'nem a capa vale um terço do arquivo');
  // A pessoa pediu para ver: aí lê o que for preciso
  const s = await src.sample(ref, 2);
  assert.deepEqual([s.ok, s.index, s.type], [true, 2, 'pdf']);
});

test('página de amostra já guardada entra na nota do arquivo mesmo vinda do disco', async (t) => {
  const { src, make, seen } = await setup(t);
  const ref = src.search({ q: 'cidade submersa' }).results.find((x) => x.copies.length).ref;
  seen.metrics = () => ({ fine: 0.3, mid: 0.5, edges: 0.1, blocking: 1.2, pairing: 0.9 });
  await src.sample(ref, 20);
  // Uma medida antiga guardou só a nota de outra página (como fazia a versão anterior)
  const key = Object.keys(Object.fromEntries(src._qualityData())).find((k) => k.startsWith('cbz:'));
  const cur = src._qualityData().get(key);
  src._qualityData().set(key, { ...cur, pxPages: undefined, px: { scale: 0.62, soft: false, blocky: false, unknown: false, index: 4 } });
  const again = await src.sample(ref, 20); // vem do disco
  assert.deepEqual([again.measure.px.scale, again.measure.px.index], [1, 20]);
  assert.deepEqual(Object.keys(again.measure.pxPages).sort(), ['20', '4']);
  void make;
});

test('freio: o Telegram pediu uma pausa e as capas e medidas em segundo plano param até ela passar', async (t) => {
  const { src, tg, calls } = await setup(t);
  src.brakeMinMs = 150;
  const states = [];
  src.on('state', (st) => states.push(st.probePause));
  const r = src.search({ q: 'cidade submersa' }).results;
  tg.emit('flood-wait', 0); // vem de quem lê os pedaços do arquivo (telegram.js)
  assert.ok(src.state().probePause > 0, 'a tela fica sabendo até quando');
  const opened = calls.opened;
  let done = false;
  const q = src.quality(by(r, /leve/).ref).then((v) => { done = true; return v; });
  const c = src.cover(by(r, /leve/).ref);
  await new Promise((res) => setTimeout(res, 60));
  assert.deepEqual([done, calls.opened], [false, opened], 'nada é pedido à fonte durante a pausa');
  // Pedir para ver uma página é coisa da pessoa: não espera a pausa
  const s = await src.sample(r.find((x) => x.copies.length).ref, 3);
  assert.equal(s.ok, true);
  // Passada a pausa, a fila anda sozinha
  assert.equal((await q).w, 1000);
  assert.ok(await c);
  assert.equal(src.state().probePause, null);
  assert.ok(states.some((p) => p > 0) && states.at(-1) === null);
});

test('ao abrir, as páginas de amostra guardadas no disco entram na nota de cada arquivo', async (t) => {
  const { src, make, seen } = await setup(t);
  const ref = src.search({ q: 'cidade submersa' }).results.find((x) => x.copies.length).ref;
  // Página 3: texto grande (pouco detalhe). Página 20: nítida
  seen.metrics = (buf) => (buf.length === 480000 + 3 * 10 ? { fine: 0.15, mid: 0.41, edges: 0.1, blocking: 1.2, pairing: 0.9 } : { fine: 0.3, mid: 0.5, edges: 0.1, blocking: 1.2, pairing: 0.9 });
  await src.sample(ref, 20);
  await src.sample(ref, 3);
  // A medida guardada só conhece a página de texto (como fazia a versão anterior)
  const key = [...src._qualityData().keys()].find((k) => k.startsWith('cbz:') && src._qualityData().get(k).pxPages);
  const cur = src._qualityData().get(key);
  src._qualityData().set(key, { ...cur, pxPages: { 3: cur.pxPages[3] }, px: { ...cur.pxPages[3], index: 3 } });
  src.flushQuality();
  const again = make();
  t.after(() => again.shutdown());
  const q = await again.quality(ref);
  assert.deepEqual(Object.keys(q.pxPages).sort(), ['20', '3']);
  assert.deepEqual([q.px.scale, q.px.index], [1, 20]);
});

// ── Já no acervo: vale a troca? ──────────────────────────────────────────

test('comparar com o acervo: a nota é pela página (tamanho e compressão) e, se empata, pela quantidade de páginas exata', () => {
  const { compareOwned } = require('../src/main/tg-sources');
  const q = (h, extra = {}) => ({ kind: 'pages', pages: 40, exact: true, w: Math.round(h * 0.65), h, type: 'jpeg', q: 88, ...extra });
  assert.deepEqual(compareOwned(q(3056), q(1537)), { verdict: 'better', reason: 'page' });
  assert.deepEqual(compareOwned(q(1537), q(3056)), { verdict: 'worse', reason: 'page' });
  assert.deepEqual(compareOwned(q(2000), q(2100)), { verdict: 'same', reason: '' }, 'diferença pequena não é "melhor"');
  assert.deepEqual(compareOwned(q(2000, { q: 45 }), q(2000)), { verdict: 'worse', reason: 'page' }, 'a mesma página, bem mais comprimida');
  assert.deepEqual(compareOwned(q(2000, { pages: 48 }), q(2000)), { verdict: 'better', reason: 'pages' });
  assert.deepEqual(compareOwned(q(2000, { pages: 41 }), q(2000)), { verdict: 'same', reason: '' }, 'uma página a mais não conta');
  assert.deepEqual(compareOwned(q(2000, { pages: 60, exact: false }), q(2000)), { verdict: 'same', reason: '' }, 'contagem estimada (CBR) não decide');
  const packed = compareOwned(q(2000), { kind: 'unknown', note: 'packed' });
  assert.equal(packed.verdict, 'unknown');
  assert.match(packed.reason, /CBR do acervo estão compactadas/);
  assert.match(compareOwned({ kind: 'unknown', note: 'packed' }, q(2000)).reason, /deste CBR estão compactadas/);
  assert.match(compareOwned(null, q(2000)).reason, /deste arquivo não veio agora/);
  assert.match(compareOwned({ kind: 'text', pages: 300 }, q(2000)).reason, /livro de texto/);
});

test('já no acervo: o arquivo da fonte é medido contra o arquivo da obra (no canal do acervo), uma vez, e a resposta fica guardada', async (t) => {
  const s = await setup(t);
  s.src.shutdown();
  const good = F.zipOf(pages(40));
  const small = F.zipOf(pages(40).map((p, i) => ({ name: p.name, data: F.fakeJpeg(1000, 1537, { quality: 45, bytes: 90000 + i }) })));
  // O acervo tem: w1 com a versão boa (CBZ), w2 com a versão leve, w3 com um CBR de páginas compactadas
  const acervo = { 901: good, 902: small, 903: F.rar4Of(pages(12), { method: 0x33 }) };
  const works = { w1: { messageId: 901, format: 'cbz', size: good.length, pages: 40 }, w2: { messageId: 902, format: 'cbz', size: small.length, pages: 40 }, w3: { messageId: 903, format: 'cbr', size: acervo[903].length, pages: 12 } };
  const opened = [];
  s.tg.fileSource = async (id) => { opened.push(id); return F.sourceOf(acervo[id]); };
  const src = new TelegramSources({
    dir: s.root, telegram: s.tg, getFolderId: () => 7, pauseMs: 0,
    ownedOf: (name) => (/\(leve\)/.test(name) ? { id: 'w1', title: 'A Cidade Submersa' } : /^A\.Cidade/.test(name) ? { id: 'w2', title: 'A Cidade Submersa (leve)' } : /Outra Obra/.test(name) ? { id: 'w3', title: 'Outra Obra nº 7' } : /cortado/.test(name) ? { id: 'w9', title: 'Sem arquivo' } : null),
    ownedBySize: (name, size) => (size === good.length && /^A Cidade Submersa - Marina Lobo\.cbz$/.test(name) ? { id: 'w1', title: 'A Cidade Submersa', bySize: true } : null),
    ownedFile: (id) => works[id] || null,
  });
  t.after(() => src.shutdown());
  const r = src.search({}).results;

  const worse = await src.ownedQuality(by(r, /\(leve\)/).ref);
  assert.deepEqual([worse.verdict, worse.reason, worse.mine.h, worse.theirs.h], ['worse', 'page', 1537, 3056]);
  assert.deepEqual(worse.owned, { id: 'w1', title: 'A Cidade Submersa', bySize: false, format: 'cbz', size: good.length, pages: 40 });
  const better = await src.ownedQuality(by(r, /^A\.Cidade/).ref);
  assert.deepEqual([better.verdict, better.reason, better.mine.h, better.theirs.h], ['better', 'page', 3056, 1537]);
  // O arquivo de w2 é, byte a byte, o "(leve)" que acabou de ser medido na fonte: a medida é a mesma, nem se abre
  assert.deepEqual(opened, [901], 'o arquivo do acervo foi aberto uma vez; o que é igual a um já medido não é aberto');

  // De novo: nada é aberto outra vez (as medidas ficam guardadas pelo formato e tamanho)
  assert.equal((await src.ownedQuality(by(r, /\(leve\)/).ref)).verdict, 'worse');
  assert.deepEqual(opened, [901]);

  // O mesmo arquivo, byte a byte: nem se mede. Vale quando foi reconhecido só pelo tamanho…
  const same = await src.ownedQuality(r.find((x) => x.name === 'A Cidade Submersa - Marina Lobo.cbz').ref);
  assert.deepEqual([same.verdict, same.mine, same.theirs], ['same-file', null, null]);
  // …e quando foi reconhecido pelo nome e o tamanho e o formato batem com o arquivo do acervo
  const byName = new TelegramSources({ dir: s.root, telegram: s.tg, getFolderId: () => 7, pauseMs: 0, ownedOf: (name) => (/Marina Lobo\.cbz$/.test(name) ? { id: 'w1', title: 'A Cidade Submersa' } : null), ownedFile: (id) => works[id] || null });
  t.after(() => byName.shutdown());
  const again = await byName.ownedQuality(r.find((x) => x.name === 'A Cidade Submersa - Marina Lobo.cbz').ref);
  assert.deepEqual([again.verdict, again.owned.bySize, again.mine, again.theirs], ['same-file', false, null, null]);
  assert.deepEqual(opened, [901], 'nada foi aberto para isso');
  // CBR de páginas compactadas no acervo: não dá para comparar sem baixar, e o motivo diz de qual dos dois
  const unknown = await src.ownedQuality(by(r, /Outra Obra/).ref);
  assert.equal(unknown.verdict, 'unknown');
  assert.match(unknown.reason, /CBR do acervo estão compactadas/);
  // Obra do acervo ainda sem arquivo no canal: sem medida do acervo
  const nofile = await src.ownedQuality(by(r, /cortado/).ref);
  assert.deepEqual([nofile.verdict, nofile.theirs], ['unknown', null]);
  // O que não parece nenhuma obra do acervo não tem comparação
  assert.equal(await src.ownedQuality(by(r, /\.pdf$/).ref), null);
  assert.deepEqual(opened, [901, 903]);
});
