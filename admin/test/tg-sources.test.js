// Fontes do Telegram: as conversas de uma pasta viram fonte de arquivos. Índice só dos arquivos
// que o Alexandria abre, busca local, fonte fora do ar, arquivo apagado, download e limpeza.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { TelegramSources } = require('../src/main/tg-sources');

const DAY = 24 * 3600 * 1000;

/** Uma conta de mentira com uma pasta "Livros e HQs" e quatro conversas. */
async function setup({ docs = 230 } = {}) {
  const root = tmpDir('alexandria-fontes-');
  fs.mkdirSync(path.join(root, 'conta', 'channel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'conta', 'channel', 'messages.json'), '[]');
  const conta = path.join(root, 'conta');
  const chats = {
    c100: { title: 'Gibis Clássicos', kind: 'channel' },
    c200: { title: 'Grupo GibisHQs', kind: 'group' },
    c300: { title: 'Canal Protegido', kind: 'channel', protected: true },
    c400: { title: 'Canal que saiu do ar', kind: 'channel', gone: true },
  };
  const write = (key, msgs) => {
    const dir = path.join(conta, 'fontes', key);
    fs.mkdirSync(dir, { recursive: true });
    for (const m of msgs) if (m.file) fs.writeFileSync(path.join(dir, m.file), m.body || Buffer.alloc(m.bytes || 1200, 7));
    fs.writeFileSync(path.join(dir, 'messages.json'), JSON.stringify(msgs.map(({ body, bytes, ...m }) => m)));
  };
  const big = [];
  for (let i = 1; i <= docs; i++) big.push({ id: i, name: `Tex ${String(i).padStart(3, '0')} - Edição ${i}.cbz`, size: 1000 + i, date: 1000 + i, caption: i === 7 ? 'Edição especial de faroeste' : '' });
  big.push({ id: docs + 1, name: 'foto-do-grupo.jpg', size: 10, date: 9000 }, { id: docs + 2, name: 'aplicativo.apk', size: 10, date: 9001 });
  big.push({ id: docs + 3, name: 'Os Incríveis nº 2 - Editora Abril.cbz', date: 9002, file: 'incriveis.cbz', bytes: 700 * 1024 });
  write('c100', big);
  write('c200', [
    { id: 5, name: 'Dom Casmurro - Machado de Assis.epub', date: 500, file: 'dom.epub', bytes: 3000 },
    { id: 9, name: 'Superinteressante 2025-05.pdf', date: 900, caption: 'Revista do mês', file: 'super.pdf', bytes: 2000 },
    { id: 12, name: 'figurinha.webp', date: 901 },
  ]);
  write('c300', [{ id: 1, name: 'Livro protegido.pdf', date: 1 }]);
  const saveSources = (patch = {}) => fs.writeFileSync(path.join(conta, 'fontes.json'), JSON.stringify({ folders: [{ id: 7, title: 'Livros e HQs', chats: patch.chats || Object.keys(chats) }, { id: 8, title: 'Trabalho', chats: [] }], chats: { ...chats, ...(patch.override || {}) } }));
  saveSources();
  const tg = new FakeTelegramService({ dir: conta, getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await tg.connect();
  let now = Date.UTC(2026, 11, 20);
  const delivered = [];
  const used = new Set();
  let folder = 7;
  const hooks = {};
  const src = new TelegramSources({
    fate: (d) => hooks.fate?.(d) || null,
    dir: root, telegram: tg, getFolderId: () => folder, pauseMs: 0, graceMs: 0, now: () => now,
    ownedOf: (name) => (/Dom Casmurro/.test(name) ? { id: 'w1', title: 'Dom Casmurro' } : null),
    onDownloaded: async (x) => { delivered.push(x); used.add(path.resolve(x.file).toLowerCase()); }, // a importação passa a usar o arquivo
    inUse: () => used,
  });
  return { root, conta, tg, src, write, saveSources, chats, delivered, used, hooks, tick: (ms) => { now += ms; }, setFolder: (v) => { folder = v; } };
}

const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error('não aconteceu a tempo'); await new Promise((r) => setTimeout(r, 20)); } };

test('lê só os arquivos que o Alexandria abre, de todas as fontes no ar; protegida e fora do ar ficam de fora', async () => {
  const s = await setup();
  assert.deepEqual((await s.src.folders()).map((f) => [f.id, f.title, f.chats]), [[7, 'Livros e HQs', 4], [8, 'Trabalho', 0]]);
  const st = await s.src.refresh();
  const by = Object.fromEntries(st.sources.map((x) => [x.key, x]));
  assert.deepEqual([by.c100.count, by.c100.complete, by.c100.state], [231, true, 'ok'], '230 edições + 1; a foto e o .apk não entram');
  assert.deepEqual([by.c200.count, by.c200.kind], [2, 'group'], 'do grupo de conversa só os dois arquivos');
  assert.deepEqual([by.c300.protected, by.c300.count], [true, 0], 'conteúdo protegido não é lido');
  assert.deepEqual([by.c400.state, by.c400.count], ['gone', 0]);
  assert.equal(st.total, 233);
  assert.equal(st.folderTitle, 'Livros e HQs');

  // Busca: todas as palavras, sem acento, no nome ou na legenda
  assert.equal(s.src.search({ q: 'tex' }).total, 230);
  assert.deepEqual(s.src.search({ q: 'incriveis abril' }).results.map((r) => r.name), ['Os Incríveis nº 2 - Editora Abril.cbz']);
  assert.deepEqual(s.src.search({ q: 'faroeste especial' }).results.map((r) => r.id), [7], 'acha pela legenda');
  assert.deepEqual(s.src.search({ q: 'revista do mes' }).results.map((r) => [r.name, r.source, r.ext]), [['Superinteressante 2025-05.pdf', 'Grupo GibisHQs', 'pdf']]);
  assert.equal(s.src.search({ q: 'livro protegido' }).total, 0);
  // Número é número inteiro: "tex 5" acha a edição 005, não a 15, a 50 nem a 105
  assert.deepEqual(s.src.search({ q: 'tex 5', sort: 'name' }).results.map((r) => r.id), [5]);
  assert.deepEqual(s.src.search({ q: 'Tex nº 012', sort: 'name' }).results.map((r) => r.id), [12]);
  assert.equal(s.src.search({ q: 'edica' }).total, 230, 'pedaço de palavra continua valendo');
  // Filtros e ordem
  assert.equal(s.src.search({ format: 'cbz' }).total, 231);
  assert.deepEqual(s.src.search({ format: 'epub' }).results.map((r) => r.owned), [{ id: 'w1', title: 'Dom Casmurro' }]);
  assert.equal(s.src.search({ source: 'c200' }).total, 2);
  assert.equal(s.src.search({ source: 'c200', hideOwned: true }).total, 1, 'esconde o que já está no acervo');
  const page = s.src.search({ q: 'tex', sort: 'name', offset: 100, limit: 50 });
  assert.deepEqual([page.results.length, page.results[0].name], [50, 'Tex 101 - Edição 101.cbz']);
  assert.equal(s.src.search({ sort: 'date' }).results[0].name, 'Os Incríveis nº 2 - Editora Abril.cbz', 'as mais recentes primeiro');

  // Guardado no disco: outro início do Admin já tem o índice, sem ir ao Telegram
  const again = new TelegramSources({ dir: s.root, telegram: { }, getFolderId: () => 7 });
  assert.equal(again.search({ q: 'tex' }).total, 230);
});

test('depois da primeira leitura só entra o que chegou de novo; leitura interrompida continua de onde parou', async () => {
  const s = await setup({ docs: 450 });
  // Interrompe no meio da primeira leitura
  const calls = [];
  const real = s.tg.chatDocuments.bind(s.tg);
  s.tg.chatDocuments = async (key, o) => { calls.push(`${key}:${o.offsetId || 0}:${o.minId || 0}`); if (key === 'c100' && calls.filter((c) => c.startsWith('c100')).length === 2) s.src.stop(); return real(key, o); };
  await s.src.refresh();
  s.tg.chatDocuments = async (key, o) => { calls.push(`${key}:${o.offsetId || 0}:${o.minId || 0}`); return real(key, o); };
  let c100 = s.src.state().sources.find((x) => x.key === 'c100');
  assert.equal(c100.complete, false);
  assert.ok(c100.count > 0 && c100.count < 451, `parou com ${c100.count}`);
  calls.length = 0;
  await s.src.refresh();
  c100 = s.src.state().sources.find((x) => x.key === 'c100');
  assert.deepEqual([c100.complete, c100.count], [true, 451], 'sem repetir nem perder nenhum');

  // Chegaram dois arquivos novos: só eles são buscados
  const dir = path.join(s.conta, 'fontes', 'c100', 'messages.json');
  const msgs = JSON.parse(fs.readFileSync(dir, 'utf8'));
  msgs.push({ id: 900, name: 'Tex Gigante 01.cbr', date: 99990 }, { id: 901, name: 'recado.txt', date: 99991 });
  fs.writeFileSync(dir, JSON.stringify(msgs));
  calls.length = 0;
  await s.src.refresh();
  assert.deepEqual(calls.filter((c) => c.startsWith('c100')), ['c100:0:453'], 'um pedido só, a partir da última mensagem vista');
  assert.equal(s.src.search({ q: 'gigante' }).total, 1);
  assert.equal(s.src.state().sources.find((x) => x.key === 'c100').count, 452);
});

test('fonte fora do ar: some da busca na hora, o índice espera uns dias e depois é apagado; se voltar, volta', async () => {
  const s = await setup();
  await s.src.refresh();
  const file = path.join(s.root, 'tg-fontes', 'indice', 'c100.json');
  assert.ok(fs.existsSync(file));

  // O canal saiu do ar
  s.saveSources({ override: { c100: { ...s.chats.c100, gone: true } } });
  await s.src.refresh();
  let c100 = s.src.state().sources.find((x) => x.key === 'c100');
  assert.deepEqual([c100.state, c100.reason], ['gone', 'sem acesso']);
  assert.equal(s.src.search({ q: 'tex' }).total, 0, 'nada dele na busca');
  assert.equal(s.src.state().total, 2);
  assert.ok(fs.existsSync(file), 'o índice fica guardado, caso volte');

  // Voltou dentro do prazo: tudo de novo, sem reler do começo
  s.tick(3 * DAY);
  s.saveSources();
  await s.src.refresh();
  assert.equal(s.src.search({ q: 'tex' }).total, 230);

  // Tirado da pasta pelo Telegram: fora do ar; passado o prazo, some de vez
  s.saveSources({ chats: ['c200', 'c300', 'c400'] });
  await s.src.refresh();
  assert.equal(s.src.state().sources.find((x) => x.key === 'c100').reason, 'saiu da pasta');
  s.tick(8 * DAY);
  await s.src.refresh();
  assert.equal(s.src.state().sources.some((x) => x.key === 'c100'), false);
  assert.equal(fs.existsSync(file), false, 'sem sujeira no disco');
  assert.equal(s.src.state().sources.some((x) => x.key === 'c400'), false, 'a que já estava fora do ar também saiu');

  // Esquecer na hora, sem esperar o prazo
  s.saveSources({ chats: ['c300'] });
  await s.src.refresh();
  s.src.forget('c200');
  assert.equal(s.src.state().sources.some((x) => x.key === 'c200'), false);

  // Desligar uma fonte tira os arquivos dela da busca; a pasta apagada vira um aviso
  const t = await setup();
  await t.src.refresh();
  t.src.setEnabled('c200', false);
  assert.equal(t.src.search({ q: 'dom casmurro' }).total, 0);
  t.setFolder(99);
  await t.src.refresh();
  assert.match(t.src.state().error, /não existe mais/);
  assert.equal(t.src.search({}).total, 0);
});

test('depois de baixar: a lista diz por onde o arquivo anda, até chegar ao acervo, e sai da lista quando você tira', async () => {
  const s = await setup();
  await s.src.refresh();
  const a = s.src.search({ q: 'incriveis' }).results[0];
  const b = s.src.search({ q: 'dom casmurro' }).results[0];
  let where = { state: 'importing', reading: false, why: 'ask' };
  let asked = 0;
  s.hooks.fate = (d) => { asked++; assert.ok(fs.existsSync(d.file) || where.state === 'done', 'a pergunta vem com o caminho do arquivo baixado'); return where; };
  s.src.download([{ ref: a.ref }]);
  await until(() => s.src.state().downloads[0]?.state === 'done');
  const first = s.src.state().downloads[0];
  assert.deepEqual([first.after, path.basename(first.file), first.ac, first.settled], [where, path.basename(s.delivered[0].file), undefined, undefined]);
  assert.ok(first.endedAt > 0);

  // A importação andou: quem escuta recebe o estado novo (só quando há download esperando um fim)
  const seen = [];
  s.src.on('state', (st) => seen.push(st.downloads[0]?.after?.state));
  where = { state: 'pending', works: 1, title: 'Os Incríveis' };
  s.src.downloadsMoved();
  assert.deepEqual(seen, ['pending']);
  where = { state: 'done', works: 1, title: 'Os Incríveis' };
  s.src.downloadsMoved();
  assert.deepEqual(s.src.state().downloads[0].after, where);

  // Chegou ao fim: não pergunta de novo, nem avisa a tela à toa
  const before = asked;
  where = { state: 'none' };
  s.src.downloadsMoved();
  assert.deepEqual([s.src.state().downloads[0].after.state, asked, seen.length], ['done', before, 2]);

  // Tirar da lista: só o que acabou sai; o que ainda baixa fica. Esquecer uma FONTE continua sendo outra coisa
  s.src.download([{ ref: b.ref }]);
  assert.deepEqual(s.src.dropDownloads([a.ref, b.ref]).downloads.map((d) => d.ref), [b.ref]);
  await until(() => s.src.state().downloads[0]?.state === 'done');
  assert.equal(s.src.dropDownloads([b.ref]).downloads.length, 0);
  assert.equal(typeof (await s.src.refresh()).total, 'number', 'reler as fontes continua funcionando');
});

test('baixar: o arquivo chega inteiro, vai para quem pediu com os dados corrigidos, e a pasta de trabalho é limpa', async () => {
  const s = await setup();
  await s.src.refresh();
  const r = s.src.search({ q: 'incriveis' }).results[0];
  const states = [];
  s.src.on('state', (st) => states.push(...st.downloads.map((d) => `${d.state}:${d.done}`)));
  const out = s.src.download([{ ref: r.ref, meta: { title: 'Os Incríveis', number: '2', kind: 'comic' } }], 'both');
  assert.equal(out.queued, 1);
  assert.equal(s.src.download([{ ref: r.ref }]).queued, 0, 'o que já está na fila não entra de novo');
  await until(() => s.delivered.length === 1);
  const d = s.delivered[0];
  assert.deepEqual([d.target, d.meta, path.basename(d.file)], ['both', { title: 'Os Incríveis', number: '2', kind: 'comic' }, 'Os Incríveis nº 2 - Editora Abril.cbz']);
  assert.equal(fs.statSync(d.file).size, 700 * 1024);
  assert.ok(states.some((x) => /^downloading:\d+/.test(x)) && states.includes('importing:716800'), 'a tela recebe o andamento');
  await until(() => s.src.state().downloads[0].state === 'done');

  // Enquanto a importação ou a fila usam o arquivo, ele fica; depois, sai
  s.src.sweep();
  assert.ok(fs.existsSync(d.file));
  s.used.clear();
  s.src.sweep();
  assert.equal(fs.existsSync(d.file), false);
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'tg-fontes', 'baixados')), []);

  // A mensagem foi apagada na fonte: o download falha com a explicação e o resultado sai do índice
  const e = s.src.search({ q: 'superinteressante' }).results[0];
  s.write('c200', [{ id: 5, name: 'Dom Casmurro - Machado de Assis.epub', date: 500, file: 'dom.epub', bytes: 3000 }]);
  s.src.download([{ ref: e.ref }]);
  await until(() => s.src.state().downloads.some((x) => x.ref === e.ref && x.state === 'error'));
  assert.match(s.src.state().downloads.find((x) => x.ref === e.ref).error, /não está mais na fonte/);
  assert.equal(s.src.search({ q: 'superinteressante' }).total, 0);
  assert.equal(s.delivered.length, 1);
  assert.equal(s.src.clearFinished().downloads.length, 0);

  // Conferir sem baixar: o que sumiu sai do índice; erro de rede não tira nada
  const tex = s.src.search({ q: 'tex 005' }).results[0];
  const msgs = JSON.parse(fs.readFileSync(path.join(s.conta, 'fontes', 'c100', 'messages.json'), 'utf8'));
  fs.writeFileSync(path.join(s.conta, 'fontes', 'c100', 'messages.json'), JSON.stringify(msgs.filter((m) => m.id !== 5)));
  const real = s.tg.chatMessagesExist.bind(s.tg);
  s.tg.chatMessagesExist = async () => { throw new Error('sem rede'); };
  assert.deepEqual(await s.src.verify([tex.ref]), []);
  s.tg.chatMessagesExist = real;
  assert.deepEqual(await s.src.verify([tex.ref, s.src.search({ q: 'tex 006' }).results[0].ref]), [tex.ref]);
  assert.equal(s.src.search({ q: 'tex 005' }).total, 0);

  // Fonte protegida não baixa
  const p = await setup();
  await p.src.refresh();
  p.src.sources.c300.count = 1;
  p.src.index.set('c300', [{ id: 1, n: 'Livro protegido.pdf', s: 1, c: '', d: 1 }]);
  assert.throws(() => p.src.download([{ ref: 'c300:1' }]), /protegido/);
});

test('trocar de pasta apaga o índice da anterior; cancelar um download não deixa pedaço para trás', async () => {
  const s = await setup();
  await s.src.refresh();
  // Um download lento, cancelado no meio
  const r = s.src.search({ q: 'incriveis' }).results[0];
  const real = s.tg.chatFileSource.bind(s.tg);
  s.tg.chatFileSource = async (k, id) => { const f = await real(k, id); return { ...f, fetchChunk: async (o, l) => { await new Promise((x) => setTimeout(x, 60)); return f.fetchChunk(o, Math.min(l, 64 * 1024)); } }; };
  s.src.download([{ ref: r.ref }]);
  await until(() => s.src.state().downloads[0]?.done > 0);
  s.src.cancel(r.ref);
  await until(() => s.src.state().downloads[0].state === 'canceled');
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'tg-fontes', 'baixados')), []);
  assert.equal(s.delivered.length, 0);

  s.src.folderChanged();
  assert.deepEqual(s.src.state().sources, []);
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'tg-fontes', 'indice')), []);
  assert.equal(s.src.search({}).total, 0);
});

test('capas: a miniatura do arquivo ou a foto postada logo antes dele, pedida uma vez e guardada no disco', async () => {
  const s = await setup({ docs: 3 });
  const img = (n) => Buffer.alloc(900, n);
  // Canal no costume "capa e depois o arquivo"; grupo com conversa no meio; PDF com miniatura própria
  s.write('c200', [
    { id: 10, photo: 'capa-a.jpg', date: 1000, from: 'ana', file: 'capa-a.jpg', body: img(1) },
    { id: 11, name: 'Livro A.epub', date: 1010, from: 'ana' },
    { id: 12, photo: 'meme.jpg', date: 2000, from: 'beto', file: 'meme.jpg', body: img(2) },
    { id: 13, name: 'Livro B.epub', date: 2010, from: 'ana' },
    { id: 14, name: 'Revista C.pdf', date: 3000, from: 'ana', thumb: 'mini-c.jpg', file: 'mini-c.jpg', body: img(3) },
    { id: 15, photo: 'capa-velha.jpg', date: 100, from: 'ana', file: 'capa-velha.jpg', body: img(4) },
    { id: 16, name: 'Livro D.epub', date: 9000, from: 'ana' },
  ]);
  await s.src.refresh();
  const ref = (name) => s.src.search({ limit: 500 }).results.find((r) => r.name.startsWith(name)).ref;
  let calls = 0;
  const real = s.tg.chatCover.bind(s.tg);
  s.tg.chatCover = async (...a) => { calls++; return real(...a); };

  const a = await s.src.cover(ref('Livro A'));
  assert.deepEqual(fs.readFileSync(a), img(1), 'a foto postada logo antes');
  assert.equal(await s.src.cover(ref('Livro B')), null, 'foto de outra pessoa (conversa do grupo) não é capa');
  assert.deepEqual(fs.readFileSync(await s.src.cover(ref('Revista C'))), img(3), 'a miniatura do próprio arquivo');
  assert.equal(await s.src.cover(ref('Livro D')), null, 'foto de muito tempo antes não é capa');
  assert.equal(calls, 4);
  // De novo: sai do disco, sem ir ao Telegram (inclusive o "não tem")
  assert.equal(await s.src.cover(ref('Livro A')), a);
  assert.equal(await s.src.cover(ref('Livro B')), null);
  assert.equal(calls, 4);
  assert.equal(await s.src.cover('c300:1'), null, 'fonte protegida não é consultada');

  // Sem resposta do Telegram: nada é anotado, tenta de novo depois
  s.tg.chatCover = async () => { throw new Error('sem rede'); };
  const tex = ref('Tex 001');
  assert.equal(await s.src.cover(tex), null);
  s.tg.chatCover = real;
  assert.equal(await s.src.cover(tex), null); // este não tem capa mesmo; agora fica anotado
  assert.ok(fs.existsSync(path.join(s.root, 'tg-fontes', 'capas', 'c100', '1.jpg.nada')));

  // A fonte saiu de vez: as capas dela saem junto
  s.src.folderChanged();
  assert.equal(fs.existsSync(path.join(s.root, 'tg-fontes', 'capas', 'c200')), false);
});

test('andamento da leitura: em qual fonte está, quanto já foi de quanto e a fração guardada para retomar', async () => {
  const s = await setup({ docs: 450 });
  const seen = [];
  s.src.on('state', (st) => { if (st.syncing?.key === 'c100') seen.push({ ...st.syncing }); });
  // Para no meio da primeira leitura do canal grande
  const real = s.tg.chatDocuments.bind(s.tg);
  let n = 0;
  s.tg.chatDocuments = async (key, o) => { if (key === 'c100' && ++n === 3) s.src.stop(); return real(key, o); };
  await s.src.refresh();
  s.tg.chatDocuments = real;
  const mid = seen[seen.length - 1];
  assert.deepEqual([mid.index, mid.of, mid.phase, mid.total], [1, 2, 'first', 453], 'fonte 1 de 2 (a protegida e a fora do ar não contam); 453 mensagens com arquivo');
  assert.equal(mid.scanned, 300, 'três páginas de 100');
  assert.ok(mid.fraction > 0.6 && mid.fraction < 0.7, `fração ${mid.fraction}`);
  const c100 = s.src.state().sources.find((x) => x.key === 'c100');
  assert.ok(c100.fraction > 0.6 && c100.fraction < 0.7 && !c100.complete);

  // Continua de onde parou: a fração começa dali e chega ao fim
  seen.length = 0;
  await s.src.refresh();
  assert.ok(seen[0].fraction > 0.6, 'retoma mostrando o que já tinha sido lido');
  assert.equal(s.src.state().sources.find((x) => x.key === 'c100').fraction, 1);
  assert.equal(s.src.state().sources.find((x) => x.key === 'c100').count, 451);

  // Fonte lida antes de existir a contagem (sem "scanned"): a fração sai da posição na conversa
  const old = { complete: false, topId: 1000, lowId: 250 };
  assert.equal(s.src._fraction(old), 0.75);
  assert.equal(s.src._fraction({ complete: true }), 1);
  assert.equal(s.src._fraction({}), 0);
});

test('verificados: o que você já olhou some da busca, volta pelo filtro, e fica guardado', async () => {
  const s = await setup({ docs: 40 });
  await s.src.refresh();
  assert.equal(s.src.search({}).total, 43);
  assert.equal(s.src.state().seen, 0);

  // Um por um
  const tex5 = s.src.search({ q: 'tex 5' }).results[0];
  assert.equal(tex5.seen, false);
  assert.equal(s.src.markSeen([tex5.ref, 'c100:99999']).changed, 1, 'o que não existe é ignorado');
  assert.equal(s.src.search({ q: 'tex 5' }).total, 0, 'some da busca normal');
  assert.deepEqual(s.src.search({ q: 'tex 5', seen: 'only' }).results.map((r) => [r.id, r.seen]), [[5, true]]);
  assert.equal(s.src.search({ q: 'tex 5', seen: 'all' }).total, 1);
  assert.equal(s.src.search({}).total, 42);
  assert.equal(s.src.state().seen, 1);
  assert.equal(s.src.markSeen([tex5.ref]).changed, 0, 'marcar de novo não muda nada');

  // Tudo o que uma busca mostra, de uma vez (respeita os filtros e o "ocultar os que já tenho")
  assert.equal(s.src.markSeenQuery({ q: 'tex', format: 'cbz' }).changed, 39, 'as 40 edições menos a que já estava marcada');
  assert.equal(s.src.markSeenQuery({ source: 'c200', hideOwned: true }).changed, 1, 'a que já está no acervo fica de fora');
  assert.deepEqual(s.src.search({}).results.map((r) => r.name).sort(), ['Dom Casmurro - Machado de Assis.epub', 'Os Incríveis nº 2 - Editora Abril.cbz']);
  assert.equal(s.src.state().seen, 41);

  // Guardado no disco: outro início do Admin lembra
  s.src.flushSeen();
  const again = new TelegramSources({ dir: s.root, telegram: {}, getFolderId: () => 7 });
  assert.equal(again.search({}).total, 2);
  assert.equal(again.search({ seen: 'only' }).total, 41);

  // Voltar para "a verificar": um, e depois todos os de uma busca
  assert.equal(s.src.markSeen([tex5.ref], false).changed, 1);
  assert.equal(s.src.search({ q: 'tex 5' }).total, 1);
  assert.equal(s.src.markSeenQuery({ q: 'tex' }, false).changed, 39);
  assert.equal(s.src.search({ q: 'tex' }).total, 40);

  // Arquivo que chega depois não nasce verificado; arquivo apagado na fonte sai da lista de verificados
  s.src.markSeenQuery({ q: 'tex' });
  const file = path.join(s.conta, 'fontes', 'c100', 'messages.json');
  const msgs = JSON.parse(fs.readFileSync(file, 'utf8'));
  msgs.push({ id: 900, name: 'Tex Gigante 01.cbr', date: 99990 });
  fs.writeFileSync(file, JSON.stringify(msgs.filter((m) => m.id !== 7)));
  await s.src.refresh();
  assert.deepEqual(s.src.search({ q: 'tex' }).results.map((r) => r.name), ['Tex Gigante 01.cbr']);
  assert.deepEqual(await s.src.verify(['c100:7']), ['c100:7']);
  s.src.flushSeen();
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.root, 'tg-fontes', 'verificados', 'c100.json'), 'utf8')).includes(7), false);

  // A fonte saiu de vez: os verificados dela saem junto
  s.src.folderChanged();
  assert.deepEqual(fs.existsSync(path.join(s.root, 'tg-fontes', 'verificados')) ? fs.readdirSync(path.join(s.root, 'tg-fontes', 'verificados')) : [], []);
});

test('"já tenho" pelo tamanho exato: vale quando o nome não diz nada, aparece no resultado e em "ocultar os que já tenho"', async () => {
  const s = await setup({ docs: 40 });
  await s.src.refresh();
  const asked = [];
  const src = new TelegramSources({
    dir: s.root, telegram: {}, getFolderId: () => 7,
    ownedOf: (name) => (/Tex 003/.test(name) ? { id: 'nome', title: 'Tex 3' } : null),
    // Tex 003 tem 1003 bytes e Tex 007, 1007
    ownedBySize: (name, size) => { asked.push(size); return size === 1007 || size === 1003 ? { id: 'tamanho', title: 'Outro nome', bySize: true } : null; },
  });
  const all = src.search({ sort: 'name', limit: 100 }).results;
  const of = (n) => all.find((r) => r.name.startsWith(n)).owned;
  assert.deepEqual(of('Tex 007'), { id: 'tamanho', title: 'Outro nome', bySize: true });
  assert.deepEqual(of('Tex 003'), { id: 'nome', title: 'Tex 3' }, 'o nome ganha: o tamanho nem é perguntado');
  assert.equal(of('Tex 008'), null);
  assert.ok(!asked.includes(1003));
  const hidden = src.search({ hideOwned: true, sort: 'name', limit: 100 });
  assert.equal(hidden.total, all.length - 2);
  assert.ok(!hidden.results.some((r) => /^Tex 00[37]/.test(r.name)));
  // Marcar tudo como verificado com "ocultar os que já tenho": os dois ficam de fora
  assert.equal(src.markSeenQuery({ hideOwned: true }).changed, all.length - 2);
});

test('a busca fica guardada: marcar verificado não percorre o índice de novo, e "ocultar os que já tenho" acompanha o acervo', async () => {
  const s = await setup({ docs: 40 });
  await s.src.refresh();
  let asked = 0;
  let resets = 0;
  let owned = /Dom Casmurro/;
  const src = new TelegramSources({
    dir: s.root, telegram: {}, getFolderId: () => 7,
    ownedOf: (name) => { asked++; return owned.test(name) ? { id: 'w', title: name } : null; },
    ownedReset: () => { resets++; },
  });
  let scans = 0; // quantas vezes o índice inteiro foi percorrido
  const real = src._match.bind(src);
  src._match = (o) => { scans++; return real(o); };
  const opts = { hideOwned: true, sort: 'name', limit: 100 };

  // A primeira busca confere cada nome com o acervo uma vez; a página seguinte sai da lista guardada
  const first = await src.find({ ...opts, limit: 10 });
  assert.deepEqual([first.total, first.results.length, asked, scans], [42, 10, 43, 1]);
  assert.equal((await src.find({ ...opts, offset: 10, limit: 10 })).results.length, 10);
  const full = src.search(opts).results.map((r) => r.ref);
  assert.deepEqual([full.length, asked, scans], [42, 43, 1]);

  // Marcar como verificado: os marcados saem da lista guardada, na mesma ordem, sem nova busca
  const gone = full.slice(0, 3);
  assert.equal(src.markSeen(gone).changed, 3);
  const after = src.search(opts);
  assert.deepEqual([after.total, after.results.map((r) => r.ref)], [39, full.slice(3)]);
  assert.deepEqual([asked, scans], [43, 1], 'nem o índice nem o acervo são consultados de novo');

  // Voltar um para "a verificar": ele volta para a lista (aí a busca é refeita)
  assert.equal(src.markSeen([gone[0]], false).changed, 1);
  assert.deepEqual([src.search(opts).total, src.search(opts).results[0].ref, scans], [40, gone[0], 2]);
  // No filtro "Verificados" é o contrário: desmarcar tira da lista guardada
  assert.deepEqual([src.search({ seen: 'only', sort: 'name' }).total, scans], [2, 3]);
  src.markSeen([gone[1]], false);
  assert.deepEqual([src.search({ seen: 'only', sort: 'name' }).results.map((r) => r.ref), scans], [[gone[2]], 3]);
  // Em "Todos" ninguém sai: só a marca muda
  assert.equal(src.search({ seen: 'all', sort: 'name' }).results.find((r) => r.ref === gone[2]).seen, true);
  src.markSeen([gone[2]], false);
  assert.deepEqual([src.search({ seen: 'all', sort: 'name' }).results.find((r) => r.ref === gone[2]).seen, src.search({ seen: 'all', sort: 'name' }).total, scans], [false, 43, 4]);

  // O acervo ganhou uma obra: quando o Admin avisa, o "já tenho" é conferido de novo
  owned = /Dom Casmurro|Tex 001/;
  assert.equal(src.search(opts).total, 42);
  src.catalogChanged();
  const later = await src.find(opts);
  assert.deepEqual([later.total, resets, asked], [41, 1, 86]);
  assert.equal(later.results.some((r) => /Tex 001/.test(r.name)), false);
  assert.deepEqual(src.search({ q: 'tex 1', sort: 'name' }).results.map((r) => r.owned?.id), ['w'], 'sem esconder, o arquivo aparece com a obra do acervo');

  // Um arquivo apagado na fonte sai também da lista guardada
  src.telegram = { chatMessagesExist: async () => new Set() };
  assert.deepEqual(await src.verify([later.results[0].ref]), [later.results[0].ref]);
  assert.deepEqual([src.search(opts).total, src.search(opts).results.some((r) => r.ref === later.results[0].ref)], [40, false]);
  clearTimeout(src.seenTimer);
});

test('limpeza da pasta de trabalho: arquivo que o Windows não deixa apagar agora fica para a próxima, sem derrubar nada', async () => {
  const s = await setup();
  const dir = path.join(s.root, 'tg-fontes', 'baixados');
  fs.mkdirSync(dir, { recursive: true });
  const stuck = path.join(dir, 'preso.pdf');
  fs.writeFileSync(stuck, 'x');
  fs.writeFileSync(path.join(dir, 'livre.cbz'), 'x');
  fs.writeFileSync(path.join(dir, 'solto.cbz.part'), 'x');

  const real = fs.rmSync;
  fs.rmSync = (p, o) => { if (path.resolve(String(p)) === path.resolve(stuck)) throw Object.assign(new Error('EPERM, Permission denied'), { code: 'EPERM' }); return real(p, o); };
  try {
    assert.doesNotThrow(() => s.src.sweep());
    assert.deepEqual(fs.readdirSync(dir), ['preso.pdf'], 'o resto da pasta foi limpo');
    assert.doesNotThrow(() => s.src.sweep(), 'a segunda passada também não reclama');
  } finally { fs.rmSync = real; }
  s.src.sweep();
  assert.deepEqual(fs.readdirSync(dir), [], 'quando o arquivo é solto, ele sai');
});

test('capas em álbum: as capas vêm juntas e os arquivos depois, na mesma ordem; cada arquivo fica com a sua', async () => {
  const s = await setup({ docs: 3 });
  const img = (n) => Buffer.alloc(900, n);
  const photo = (id, n) => ({ id, photo: `capa-${id}.jpg`, date: 5000, from: 'ana', file: `capa-${id}.jpg`, body: img(n) });
  s.write('c200', [
    // Um lote: três capas e, em seguida, os três arquivos (o caso de "A Diferença Invisível" com a capa do "BEAR")
    photo(20, 1), photo(21, 2), photo(22, 3),
    { id: 23, name: 'Primeira Obra.cbz', date: 5060, from: 'ana' },
    { id: 24, name: 'Segunda Obra.cbz', date: 5060, from: 'ana' },
    { id: 25, name: 'Terceira Obra.cbz', date: 5060, from: 'ana' },
    // Outro lote logo depois: duas capas, um aviso em texto e três arquivos (o terceiro fica sem capa)
    photo(26, 4), photo(27, 5),
    { id: 28, date: 5100, from: 'ana' },
    { id: 29, name: 'Quarta Obra.cbz', date: 5120, from: 'ana' },
    { id: 30, name: 'Quinta Obra.cbz', date: 5120, from: 'ana' },
    { id: 31, name: 'Sexta Obra.cbz', date: 5120, from: 'ana' },
  ]);
  await s.src.refresh();
  const cover = async (name) => { const file = await s.src.cover(s.src.search({ limit: 500 }).results.find((r) => r.name.startsWith(name)).ref); return file ? fs.readFileSync(file)[0] : null; };
  assert.deepEqual([await cover('Primeira'), await cover('Segunda'), await cover('Terceira')], [1, 2, 3]);
  assert.deepEqual([await cover('Quarta'), await cover('Quinta'), await cover('Sexta')], [4, 5, null]);
  s.src.shutdown();
});

test('a regra de escolher a capa mudou: as capas guardadas pela regra antiga saem e são buscadas de novo', async () => {
  const s = await setup({ docs: 3 });
  s.write('c200', [
    { id: 10, photo: 'capa-a.jpg', date: 1000, from: 'ana', file: 'capa-a.jpg', body: Buffer.alloc(900, 1) },
    { id: 11, name: 'Livro A.epub', date: 1010, from: 'ana' },
  ]);
  await s.src.refresh();
  const ref = s.src.search({ q: 'livro a' }).results[0].ref;
  const dir = path.join(s.root, 'tg-fontes', 'capas');
  const file = await s.src.cover(ref);
  assert.ok(fs.existsSync(path.join(dir, 'regra.txt')), 'a pasta de capas diz por qual regra foi preenchida');
  s.src.shutdown();
  // Abrir de novo com a mesma regra: as capas ficam
  const same = new TelegramSources({ dir: s.root, telegram: s.tg, getFolderId: () => 7, pauseMs: 0 });
  assert.ok(fs.existsSync(file));
  same.shutdown();
  // Capas de antes da marca (ou de outra regra): saem ao abrir
  fs.writeFileSync(path.join(dir, 'regra.txt'), '1');
  fs.writeFileSync(path.join(dir, 'c200', '99.jpg.nada'), '');
  const next = new TelegramSources({ dir: s.root, telegram: s.tg, getFolderId: () => 7, pauseMs: 0 });
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(dir, 'c200', '99.jpg.nada')), false);
  assert.ok(fs.existsSync(await next.cover(ref)), 'e voltam quando o arquivo aparece de novo');
  next.shutdown();
});

test('Visualizar um .rar, .zip ou .7z da fonte: é uma HQ compactada (não um livro) e o formato de verdade sai do conteúdo', async () => {
  const { rar4Of, rar5Of, zipOf, fakeJpeg } = require('../../scripts/quality-fixtures');
  const { detectFormat } = require('../src/main/shared/formats');
  const archive = require('../src/main/shared/archive');
  const page = (n) => fakeJpeg(800, 1200, { bytes: 1500 + n });
  // Um volume de mangá como circula nos canais: "Volume 01.rar", com as páginas em pastas de capítulo
  const volume = [
    { name: 'Volume 01/Capitulo 10/01.jpg', data: page(3) },
    { name: 'Volume 01/Capitulo 2/02.jpg', data: page(2) },
    { name: 'Volume 01/Capitulo 2/01.jpg', data: page(1) },
    { name: 'Volume 01/creditos.txt', data: Buffer.from('scan') },
  ];
  const s = await setup({ docs: 3 });
  s.write('c200', [
    { id: 20, name: 'Volume 01.rar', date: 2000, file: 'v1.rar', body: rar4Of(volume) },
    { id: 21, name: 'Volume 02.rar', date: 2001, file: 'v2.rar', body: rar5Of(volume) },
    { id: 22, name: 'Volume 03.zip', date: 2002, file: 'v3.zip', body: zipOf(volume) },
    { id: 23, name: 'Volume 04.7z', date: 2003 },
    { id: 24, name: 'Volume 05.cbr', date: 2004, file: 'v5.cbr', body: zipOf(volume) }, // a extensão mente: é um ZIP
    { id: 25, name: 'Livro.azw', date: 2005 },
  ]);
  await s.src.refresh();
  const info = (id) => s.src.entryInfo(`c200:${id}`);
  assert.deepEqual([20, 21, 22, 23, 24, 25].map((id) => [info(id).ext, info(id).format]), [['rar', 'cbr'], ['rar', 'cbr'], ['zip', 'cbz'], ['7z', 'cb7'], ['cbr', 'cbr'], ['azw', 'azw3']]);

  // Baixado para a pasta temporária, abre pelo conteúdo: as páginas na ordem de leitura (capítulo 2 antes do 10)
  for (const [id, real] of [[20, 'cbr'], [21, 'cbr'], [22, 'cbz'], [24, 'cbz']]) {
    const temp = path.join(s.root, 'visualizar', `${id}.${info(id).format}`);
    await s.src.fetchTo(`c200:${id}`, temp);
    assert.equal(detectFormat(temp), real, `arquivo ${id}`);
    const listing = await archive.listPages(temp, real);
    assert.deepEqual(listing.pages.map((p) => p.name), ['Volume 01/Capitulo 2/01.jpg', 'Volume 01/Capitulo 2/02.jpg', 'Volume 01/Capitulo 10/01.jpg'], `arquivo ${id}`);
    const out = await archive.extractPages(temp, path.join(s.root, 'paginas', String(id)), { format: real, pages: listing.pages });
    assert.deepEqual(out.map((f) => [path.basename(f), fs.readFileSync(f).length]), [['0001.jpg', 1501], ['0002.jpg', 1502], ['0003.jpg', 1503]], `arquivo ${id}`);
  }
  s.src.shutdown();
});

test('verificados: a lista vem do último marcado para trás, a hora fica guardada, e os marcados antes disso ficam no fim', async () => {
  const s = await setup({ docs: 12 });
  await s.src.refresh();
  const ref = (n) => s.src.search({ q: `tex ${n}`, seen: 'all' }).results[0].ref;
  // Marcados em momentos diferentes (e dois de uma vez, no fim)
  s.src.markSeen([ref(3)]);
  s.tick(60 * 1000);
  s.src.markSeen([ref(9)]);
  s.tick(60 * 1000);
  s.src.markSeen([ref(1), ref(5)]);
  const order = (src, sort) => src.search({ seen: 'only', sort }).results.map((r) => r.id);
  assert.deepEqual(order(s.src, 'seen'), [5, 1, 9, 3], 'o último marcado primeiro; os dois marcados juntos, do mais novo para o mais antigo');
  assert.deepEqual(order(s.src, 'date'), [9, 5, 3, 1], 'as outras ordens continuam valendo');
  const nine = s.src.search({ seen: 'only', sort: 'seen' }).results.find((r) => r.id === 9);
  assert.equal(nine.seenAt, Date.UTC(2026, 11, 20) + 60 * 1000);
  // Desmarcar e marcar de novo: volta para o começo da fila
  s.tick(60 * 1000);
  s.src.markSeen([ref(3)], false);
  s.src.markSeen([ref(3)]);
  assert.deepEqual(order(s.src, 'seen'), [3, 5, 1, 9]);
  s.src.flushSeen();
  s.src.shutdown();

  // No disco: [mensagem, hora]. Um arquivo de antes (só os números) continua valendo, no fim da ordem
  const file = path.join(s.root, 'tg-fontes', 'verificados', 'c100.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.every((x) => Array.isArray(x) && x.length === 2 && x[1] > 0), JSON.stringify(saved));
  fs.writeFileSync(file, JSON.stringify([...saved.filter((x) => x[0] !== 1), 1, 7, 11]));
  const again = new TelegramSources({ dir: s.root, telegram: s.tg, getFolderId: () => 7, pauseMs: 0 });
  assert.deepEqual(order(again, 'seen'), [3, 5, 9, 11, 7, 1], 'os com hora primeiro; os de antes, do mais novo para o mais antigo');
  assert.equal(again.state().seen, 6);
  again.markSeenQuery({ q: 'tex 12' }, true);
  assert.equal(order(again, 'seen')[0], 12, 'marcar pela busca também guarda a hora');
  again.shutdown();
});

test('capas: marcar como verificado desiste da capa que ainda esperava na fila; e dá para saber por que uma capa não veio', async () => {
  const s = await setup({ docs: 3 });
  const img = (n) => Buffer.alloc(900, n);
  s.write('c200', [
    { id: 10, photo: 'a.jpg', date: 1000, from: 'ana', file: 'a.jpg', body: img(1) }, { id: 11, name: 'Livro A.epub', date: 1010, from: 'ana' },
    { id: 12, photo: 'b.jpg', date: 2000, from: 'ana', file: 'b.jpg', body: img(2) }, { id: 13, name: 'Livro B.epub', date: 2010, from: 'ana' },
    { id: 14, photo: 'c.jpg', date: 3000, from: 'ana', file: 'c.jpg', body: img(3) }, { id: 15, name: 'Livro C.epub', date: 3010, from: 'ana' },
    { id: 16, photo: 'd.jpg', date: 4000, from: 'ana', file: 'd.jpg', body: img(4) }, { id: 17, name: 'Livro D.epub', date: 4010, from: 'ana' },
    { id: 30, name: 'Livro sem capa.txt.epub', date: 90000, from: 'zeca' },
  ]);
  await s.src.refresh();
  const ref = (name) => s.src.search({ limit: 500 }).results.find((r) => r.name.startsWith(name)).ref;
  // O Telegram de mentira segura as respostas até o teste soltar: duas capas em andamento, duas na fila
  const asked = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const real = s.tg.chatCover.bind(s.tg);
  s.tg.chatCover = async (key, id) => { asked.push(id); await gate; return real(key, id); };
  const [a, b, c, d] = ['Livro A', 'Livro B', 'Livro C', 'Livro D'].map(ref);
  const waits = [a, b, c, d].map((r) => s.src.cover(r));
  await until(() => asked.length === 2);
  assert.deepEqual(asked, [11, 13]);

  assert.equal(s.src.markSeen([c, d]).changed, 2);
  assert.deepEqual([await waits[2], await waits[3]], [null, null], 'as duas que esperavam na fila foram desistidas na hora');
  assert.deepEqual([s.src.coverMissing(c), s.src.coverMissing(d)], ['later', 'later'], 'não foram buscadas: não é "sem capa"');
  release();
  assert.ok(fs.existsSync(await waits[0]) && fs.existsSync(await waits[1]));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(asked, [11, 13], 'nenhum pedido foi feito ao Telegram pelas capas desistidas');

  // Indo aos verificados, a capa é pedida de novo e vem
  assert.ok(fs.existsSync(await s.src.cover(c)));
  // Quem não tem capa nem na fonte nem dentro do arquivo fica anotado como "sem capa"
  const none = ref('Livro sem capa');
  assert.equal(await s.src.cover(none), null);
  assert.equal(s.src.coverMissing(none), 'none');
  s.src.shutdown();
});
