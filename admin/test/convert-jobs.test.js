// Converter e juntar no Admin (convert-jobs.js): as obras do acervo. De onde vem o arquivo de cada
// uma (o original do computador, ou o canal), para onde vai o resultado (troca do arquivo da obra,
// outro formato, obra nova, pasta), a separação de um pacote na importação e a limpeza da pasta
// de trabalho.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { EventEmitter } = require('events');
const { tmpDir } = require('../../scripts/test-tmp');
const { rar4Of, zipOf, fakeJpeg } = require('../../scripts/quality-fixtures');
const archive = require('../src/main/shared/archive');
const importer = require('../src/main/shared/importer');
const { setupConvert } = require('../src/main/convert-jobs');

const page = (n) => fakeJpeg(800, 1200, { bytes: 3000 + n });
const pagesOf = (first, count) => Array.from({ length: count }, (_, i) => ({ name: `pag ${String(i + 1).padStart(2, '0')}.jpg`, data: page(first + i) }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Um Admin de mentira em volta do convert-jobs: pasta de dados, catálogo, fila e um "canal" que serve arquivos. */
async function setup(t) {
  const root = tmpDir('alexandria-conv-admin-');
  const data = path.join(root, 'dados');
  const disk = path.join(root, 'disco');
  fs.mkdirSync(disk, { recursive: true });
  const channel = new Map(); // messageId → Buffer
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(Number(req.url.slice(1))); const buf = channel.get(Number(req.url.slice(1))); if (!buf) { res.writeHead(404).end(); return; } res.writeHead(200, { 'content-length': buf.length }); res.end(buf); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const events = [];
  const works = new Map();
  const sources = {};
  const queue = Object.assign(new EventEmitter(), { added: [], busy: new Set(), add(items) { this.added.push(...items); }, pendingFor(id) { return this.busy.has(id); } });
  const imported = [];
  const used = new Set();
  let saves = 0;
  const handlers = new Map();
  const conv = setupConvert({
    core: { send: (ch, st) => events.push([ch, st]), settings: { get: () => '' }, stream: { fileUrl: (id) => `http://127.0.0.1:${server.address().port}/${id}`, registerLocal: (f) => f }, win: null },
    userDir: (...p) => path.join(data, ...p),
    imaging: () => ({ pdfInfo: async () => ({ pages: 0, info: {}, textPerPage: 0, cover: null }), pdfPage: async () => null, toJpeg: async () => null }),
    store: () => ({ getWork: (id) => works.get(id) || null }),
    queue, sources: () => sources, saveSources: () => { saves++; },
    displayTitle: (w) => w.title,
    toImport: (paths, hints) => imported.push({ paths, hints: [...hints] }),
    inUse: () => used,
    electron: { dialog: {}, shell: {}, app: { getPath: () => path.join(root, 'downloads') } },
  });
  conv.register((ch, fn) => handlers.set(ch, fn));
  const call = (ch, ...args) => handlers.get(ch)(...args);
  const run = async (spec) => {
    const r = await call('convert:run', spec);
    assert.equal(r.ok, true);
    for (let i = 0; i < 400; i++) { const st = call('convert:state'); if (st && !st.running) return st; await wait(25); }
    throw new Error('a conversão não terminou');
  };
  const put = (name, buf) => { const f = path.join(disk, name); fs.writeFileSync(f, buf); return f; };
  const sizes = async (file, format) => { const l = await archive.listPages(file, format); const d = await archive.readEntries(file, l.pages.map((p) => p.name), format); return l.pages.map((p) => d.get(p.name).length); };
  /** Uma obra do acervo com o original no computador. */
  const work = (id, title, name, buf, extra = {}) => { const file = put(name, buf); works.set(id, { id, title, series: '', format: archive.archiveType(file) === 'rar' ? 'cbr' : 'cbz', pages: 0, file: { messageId: 10 + works.size, size: buf.length }, alternates: [], ...extra }); sources[id] = { path: file, pack: false }; return file; };
  return { root, data, disk, channel, hits, events, works, sources, queue, imported, used, conv, call, run, put, sizes, work, saves: () => saves };
}

test('trocar o arquivo da obra vai para a fila como troca de formato; outro formato, como extra (baixando do canal se o original não está aqui)', async (t) => {
  const s = await setup(t);
  const original = s.work('w1', 'Tex 012', 'Tex 012 (1975).cbr', rar4Of(pagesOf(10, 3)));
  const st = await s.run({ mode: 'each', to: 'cbz', dest: 'replace', items: [{ workId: 'w1' }] });
  assert.deepEqual(st.results.map((r) => r.ok), [true], JSON.stringify(st.results));
  assert.match(st.results[0].text, /^CBR → 3 páginas em CBZ; imagens como estavam, sem regravar\.$/);
  assert.equal(s.queue.added.length, 1);
  const job = s.queue.added[0];
  assert.deepEqual([job.workId, job.slot, job.replace, job.format, job.pages, job.name, job.mimeType], ['w1', 'main', true, 'cbz', 3, 'Tex 012.cbz', 'application/vnd.comicbook+zip']);
  assert.ok(job.file.startsWith(path.join(s.data, 'converter', 'pronto')), 'o que vai ser enviado espera na pasta de trabalho do Admin');
  assert.deepEqual(await s.sizes(job.file, 'cbz'), [3010, 3011, 3012]);
  assert.equal(job.fingerprint, importer.fingerprint(job.file));
  assert.ok(s.events.some(([ch, x]) => ch === 'convert:state' && x?.stage === 'converting' && x.page > 0), 'a tela recebe o andamento');
  // O novo chegou ao canal: o original guardado (o CBR) deixa de ser o arquivo da obra
  s.queue.emit('done', { target: { workId: 'w1', slot: 'main', replace: true, format: 'cbz' }, file: job.file }, true);
  assert.deepEqual([s.sources.w1, s.saves()], [undefined, 1]);
  assert.ok(fs.existsSync(original), 'o original do computador não é apagado');

  // Obra cujo original não está mais aqui: o arquivo é baixado do canal, convertido e a cópia baixada some
  const remote = rar4Of(pagesOf(40, 2));
  s.channel.set(22, remote);
  s.works.set('w2', { id: 'w2', title: 'Zagor 001', series: '', format: 'cbr', pages: 2, file: { messageId: 22, size: remote.length }, alternates: [] });
  const st2 = await s.run({ mode: 'each', to: 'pdf', dest: 'alternate', items: [{ workId: 'w2' }] });
  assert.deepEqual(st2.results.map((r) => r.ok), [true], JSON.stringify(st2.results));
  const alt = s.queue.added[1];
  assert.deepEqual([alt.workId, alt.slot, alt.replace, alt.format, alt.name], ['w2', 'pdf', undefined, undefined, 'Zagor 001.pdf']);
  assert.deepEqual(s.hits, [22], 'o arquivo veio do canal, uma vez');
  assert.deepEqual(fs.readdirSync(path.join(s.data, 'converter')).sort(), ['pronto'], 'a cópia baixada e as pastas de trabalho somem');
});

test('juntar obras: vira uma obra nova pela importação (com os dados da primeira) ou um arquivo numa pasta; as obras continuam', async (t) => {
  const s = await setup(t);
  s.work('a', 'Ping cap. 1', 'Ping Vol.01-Cap.01.rar', rar4Of(pagesOf(10, 3)), { kind: 'manga', series: 'Ping', authors: ['Lee Jong-Kyu'], number: '1', rtl: false });
  s.work('b', 'Ping cap. 2', 'Ping Vol.01-Cap.02.zip', zipOf(pagesOf(20, 2)), { kind: 'manga', series: 'Ping', number: '2' });
  const merged = await s.run({ mode: 'merge', to: 'cbz', dest: 'import', name: 'Ping Vol. 01', items: [{ workId: 'b' }, { workId: 'a' }] });
  assert.deepEqual(merged.results.map((r) => [r.ok, r.pages]), [[true, 5]], JSON.stringify(merged.results));
  assert.match(merged.results[0].text, /^2 obras juntas: CBZ \+ CBR → 5 páginas em CBZ/);
  assert.equal(s.imported.length, 1);
  const file = s.imported[0].paths[0];
  assert.equal(path.basename(file), 'Ping Vol. 01.cbz');
  assert.deepEqual(s.imported[0].hints, [[file, { title: 'Ping Vol. 01', kind: 'manga', series: 'Ping' }]], 'título novo; tipo e série da primeira obra da lista; o número de cada uma não vai');
  assert.deepEqual(await s.sizes(file, 'cbz'), [3020, 3021, 3010, 3011, 3012], 'na ordem da lista');
  assert.equal(s.queue.added.length, 0, 'nada muda nas obras de origem');

  const folder = path.join(s.root, 'saida');
  fs.mkdirSync(folder);
  const saved = await s.run({ mode: 'merge', to: 'pdf', dest: 'folder', folder, name: 'Ping Vol. 01', items: [{ workId: 'a' }, { workId: 'b' }] });
  assert.equal(saved.results[0].file, path.join(folder, 'Ping Vol. 01.pdf'));
  const again = await s.run({ mode: 'each', to: 'cbz', dest: 'folder', folder, items: [{ workId: 'a' }, { workId: 'b' }] });
  assert.deepEqual(again.results.map((r) => [r.ok, !!r.skipped, r.file && path.basename(r.file)]), [[true, false, 'Ping cap. 1.cbz'], [true, true, undefined]], 'o que já é CBZ não é refeito');
});

test('o que é recusado diz por quê, sem mexer em nada', async (t) => {
  const s = await setup(t);
  const file = s.work('w1', 'Tex 012', 'Tex 012.cbr', rar4Of(pagesOf(10, 2)));
  s.work('w3', 'Já tem', 'Ja tem.cbr', rar4Of(pagesOf(30, 2)), { alternates: [{ format: 'cbz' }] });
  const st = await s.run({ mode: 'each', to: 'cbz', dest: 'replace', items: [{ workId: 'w3' }, { workId: 'fantasma' }] });
  assert.match(st.results[0].text, /já tem um CBZ como outro formato/);
  assert.match(st.results[1].text, /não existe mais/);
  const same = await s.run({ mode: 'each', to: 'cbr'.replace('r', 'z'), dest: 'alternate', items: [{ workId: 'w3' }] });
  assert.equal(same.results[0].ok, true, 'outro formato diferente do principal entra');
  s.queue.busy.add('w1');
  await assert.rejects(async () => s.call('convert:run', { mode: 'each', to: 'cb7', dest: 'replace', items: [{ workId: 'w1' }] }), /envio em andamento/);
  await assert.rejects(async () => s.call('convert:run', { mode: 'each', to: 'cbr', dest: 'replace', items: [{ workId: 'w1' }] }), /formato RAR é fechado/);
  await assert.rejects(async () => s.call('convert:run', { mode: 'merge', to: 'cbz', dest: 'import', items: [{ workId: 'w1' }] }), /pelo menos duas obras/);
  await assert.rejects(async () => s.call('convert:run', { mode: 'each', to: 'cbz', dest: 'folder', items: [{ workId: 'w1' }] }), /Escolha a pasta/);
  await assert.rejects(async () => s.call('convert:run', { mode: 'each', to: 'cbz', dest: 'import', items: [{ workId: 'w1' }] }), /para onde vai/);
  assert.ok(fs.existsSync(file));
});

test('pacote na importação: cada arquivo de dentro sai para a pasta de trabalho e segue como uma obra; a limpeza tira o que ninguém usa', async (t) => {
  const s = await setup(t);
  const pack = s.put('Volume 01.rar', rar4Of([{ name: 'Ping Vol.01-Cap.02.rar', data: rar4Of(pagesOf(20, 2)) }, { name: 'Ping Vol.01-Cap.01.rar', data: rar4Of(pagesOf(10, 3)) }, { name: 'leia.txt', data: Buffer.from('x') }]));
  const d = await importer.analyzeEntry({ path: pack, name: 'Volume 01.rar', size: fs.statSync(pack).size, folder: false }, {});
  assert.deepEqual(d.bundle, ['Ping Vol.01-Cap.01.rar', 'Ping Vol.01-Cap.02.rar']);
  const files = await s.conv.unpack(d, {});
  assert.deepEqual(files.map((f) => [f.name, f.folder, f.from]), [['Ping Vol.01-Cap.01.rar', false, 'Volume 01.rar'], ['Ping Vol.01-Cap.02.rar', false, 'Volume 01.rar']]);
  assert.ok(files.every((f) => f.path.startsWith(path.join(s.data, 'converter', 'pronto')) && f.size === fs.statSync(f.path).size));
  assert.deepEqual(await s.sizes(files[0].path, 'cbr'), [3010, 3011, 3012]);
  assert.ok(fs.existsSync(pack), 'o pacote não é alterado');
  // Cada um deles, lido de novo, é uma HQ comum (não outro pacote)
  const inner = await importer.analyzeEntry({ path: files[1].path, name: files[1].name, size: files[1].size, folder: false }, {});
  assert.deepEqual([inner.format, inner.pages, inner.bundle], ['cbr', 2, []]);

  // Limpeza: o que a importação ou a fila ainda usam fica; o resto sai depois de um tempo
  const old = new Date(Date.now() - 10 * 60 * 1000);
  for (const f of files) fs.utimesSync(f.path, old, old);
  s.used.add(path.resolve(files[0].path).toLowerCase());
  s.conv.sweep();
  assert.deepEqual(files.map((f) => fs.existsSync(f.path)), [true, false]);
  s.used.clear();
  s.conv.sweep();
  assert.deepEqual(fs.readdirSync(path.join(s.data, 'converter', 'pronto')), []);
});
