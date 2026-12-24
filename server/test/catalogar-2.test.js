// Cadastrar no HD, segunda parte: arquivos enviados pelo navegador, capa, obras repetidas
// (outra versão, outro formato), edição em lote, séries e arrumar pastas.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Auth } = require('../src/main/auth');
const { WebServer } = require('../src/main/http-server');
const { FICHA } = require('../src/main/library-store');
const { jpeg, makeCbz, boot, tree } = require('./helpers');

const SENHA = 'biblioteca-de-teste';
const old = () => new Date(Date.now() - 3600 * 1000);

/** Uma HQ em CBT (tar) com `pages` páginas: outro formato da mesma obra. */
async function makeCbt(file, { pages = 3 } = {}) {
  const img = await jpeg(60, 90, { r: 90, g: 90, b: 200 });
  const blocks = [];
  for (let i = 1; i <= pages; i++) {
    const name = `pag ${String(i).padStart(2, '0')}.jpg`;
    const hd = Buffer.alloc(512);
    hd.write(name, 0, 'utf8');
    hd.write('0000644\0', 100); hd.write('0000000\0', 108); hd.write('0000000\0', 116);
    hd.write(`${img.length.toString(8).padStart(11, '0')}\0`, 124);
    hd.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
    hd.write('        ', 148);
    hd.write('0', 156);
    hd.write('ustar\0', 257); hd.write('00', 263);
    let sum = 0;
    for (const b of hd) sum += b;
    hd.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(hd, img, Buffer.alloc((512 - (img.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(blocks));
  fs.utimesSync(file, old(), old());
}

/** Servidor web por cima de uma biblioteca de teste, já com a sessão aberta. */
async function web(t, opts) {
  const s = boot(opts);
  const auth = new Auth({ file: path.join(s.configDir, 'auth.json') });
  const server = new WebServer({ core: s.core, auth, webDir: path.join(__dirname, '..', 'src', 'web'), port: 0, host: '127.0.0.1' });
  await server.start();
  t.after(async () => { s.core.shutdown(); await server.stop(); });
  const base = `http://127.0.0.1:${server.port}`;
  const cookie = `alx_sessao=${await auth.setup(SENHA)}`;
  const put = (rel, body, headers = {}) => fetch(`${base}/api/upload?path=${encodeURIComponent(rel)}`, { method: 'PUT', headers: { Cookie: cookie, 'X-Alexandria': '1', 'Content-Type': 'application/octet-stream', ...headers }, body });
  const cover = (kind, id, body, headers = {}) => fetch(`${base}/api/cover?kind=${kind}&id=${encodeURIComponent(id)}`, { method: 'POST', headers: { Cookie: cookie, 'X-Alexandria': '1', 'Content-Type': 'image/jpeg', ...headers }, body });
  return { ...s, base, cookie, put, cover };
}

/** Guarda uma HQ no acervo e devolve a obra. */
async function saveOne(s, name, opts) {
  await makeCbz(path.join(s.entrada, name), opts);
  await s.core.inbox.scan();
  const before = new Set(s.core.store.works.map((w) => w.id));
  await s.core.inbox.commit([]);
  return s.core.store.works.find((w) => !before.has(w.id));
}

test('arrastar para a página: o arquivo vai para a entrada, com as pastas, e já entra na busca', async (t) => {
  const s = await web(t, { settleMs: 60000 }); // mesmo com a espera longa de arquivos "chegando"
  const src = path.join(s.libraryDir, '.tmp', 'origem.cbz');
  await makeCbz(src, { pages: 3 });
  const bytes = fs.readFileSync(src);
  fs.rmSync(src);

  const a = await (await s.put('Tex 001.cbz', bytes)).json();
  assert.deepEqual([a.ok, a.rel, a.size], [true, 'Tex 001.cbz', bytes.length]);
  const b = await (await s.put('Coleção Tex/1971/Tex 002.cbz', bytes)).json();
  assert.equal(b.rel, 'Coleção Tex/1971/Tex 002.cbz');
  // Mesmo nome de novo: não escreve por cima
  assert.equal((await (await s.put('Tex 001.cbz', bytes)).json()).rel, 'Tex 001 (2).cbz');
  // Tentar sair da pasta entrada não leva a lugar nenhum fora dela
  const c = await (await s.put('../../acervo/..\\fora/Zagor 005.cbz', bytes)).json();
  assert.equal(c.rel, 'acervo/fora/Zagor 005.cbz');
  assert.deepEqual(tree(s.entrada), ['Coleção Tex/1971/Tex 002.cbz', 'Tex 001 (2).cbz', 'Tex 001.cbz', 'acervo/fora/Zagor 005.cbz']);
  assert.deepEqual(tree(s.acervo), []);
  assert.deepEqual(tree(s.libraryDir).filter((f) => f.endsWith('.part')), [], 'nenhum pedaço de envio fica para trás');

  // Sem a sessão, sem o cabeçalho da interface ou sem nome: recusado, e nada é gravado
  assert.equal((await fetch(`${s.base}/api/upload?path=x.cbz`, { method: 'PUT', headers: { 'X-Alexandria': '1' }, body: bytes })).status, 401);
  assert.equal((await fetch(`${s.base}/api/upload?path=x.cbz`, { method: 'PUT', headers: { Cookie: s.cookie }, body: bytes })).status, 403);
  assert.match((await (await s.put('', bytes)).json()).error, /sem nome/);
  assert.equal(fs.existsSync(path.join(s.entrada, 'x.cbz')), false);

  // Recém-chegados pelo navegador não ficam "esperando": já estão inteiros
  const st = await s.core.inbox.scan();
  assert.equal(st.waiting, 0);
  assert.equal(st.drafts.length, 4);
  // Com o HD desligado, o envio é recusado antes de gravar
  fs.rmSync(path.join(s.libraryDir, '.alexandria-volume'));
  assert.match((await (await s.put('Outro 001.cbz', bytes)).json()).error, /HD da biblioteca não foi encontrado/);
  assert.equal(fs.existsSync(path.join(s.entrada, 'Outro 001.cbz')), false);
});

test('capa: imagem sua na obra da lista e na obra guardada; imagem ruim não estraga a atual', async (t) => {
  const s = await web(t);
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  let st = await s.core.inbox.scan();
  const d = st.drafts[0];
  const blue = await jpeg(300, 450, { r: 10, g: 40, b: 200 });
  const r1 = await (await s.cover('rascunho', d.id, blue)).json();
  assert.equal(r1.ok, true);
  assert.deepEqual([r1.draft.cover.width, r1.draft.cover.height, r1.draft.cover.source], [300, 450, 'seu computador']);
  assert.notEqual(r1.draft.cover.file, d.cover.file);
  assert.equal((await s.core.invoke('import:setCover', [d.id, { kind: 'remove' }])).draft.cover, null);
  await s.cover('rascunho', d.id, blue);
  await s.core.inbox.commit([]);
  const w = s.core.store.works[0];
  const dir = s.core.store.dirOf(w);
  assert.deepEqual([w.local.coverWidth, w.local.coverHeight], [300, 450]);

  // Trocar a capa da obra guardada: capa e miniatura novas, ficha atualizada
  const green = await jpeg(200, 100, { r: 10, g: 180, b: 40 });
  const r2 = await (await s.cover('obra', w.id, green)).json();
  assert.deepEqual([r2.ok, r2.work.local.coverWidth, r2.work.local.coverHeight, r2.work.local.thumb], [true, 200, 100, 'capa-p.jpg']);
  assert.notEqual(r2.work.updatedAt, w.updatedAt, 'a data muda (o navegador busca a capa nova)');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FICHA), 'utf8')).work.local.coverWidth, 200);
  const capa = fs.readFileSync(path.join(dir, 'capa.jpg'));
  // Algo que não é imagem: erro claro, e a capa atual continua igual
  const bad = await (await s.cover('obra', w.id, Buffer.from('isto não é imagem'))).json();
  assert.deepEqual([bad.ok, bad.code], [false, 'BAD_IMAGE']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'capa.jpg')), capa);
  assert.equal(fs.existsSync(path.join(dir, 'capa.nova.jpg')), false);
  assert.equal((await (await s.cover('obra', 'nao-existe', green)).json()).error, 'Esta obra não existe mais.');
  assert.equal((await fetch(`${s.base}/api/cover?kind=obra&id=${w.id}`, { method: 'POST', headers: { 'X-Alexandria': '1' }, body: green })).status, 401);
  // Tirar a capa
  const r3 = await s.core.invoke('work:setCover', [w.id, { kind: 'remove' }]);
  assert.deepEqual([r3.work.local.cover, r3.work.local.thumb], [null, null]);
  assert.deepEqual(tree(dir), [w.local.file, FICHA].sort());
});

test('outra versão da mesma obra: espera a escolha; trocar manda a antiga para a lixeira', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  const w = await saveOne(s, 'Tex 001.cbz', { pages: 3 });
  const dir = s.core.store.dirOf(w);
  const oldBytes = fs.readFileSync(path.join(dir, w.local.file));
  // Chega um scan melhor da mesma edição (mesma série e número, outro arquivo)
  await makeCbz(path.join(s.entrada, 'Tex 001 (scan novo).cbz'), { pages: 6, color: { r: 5, g: 5, b: 5 } });
  let st = await s.core.inbox.scan();
  const d = st.drafts[0];
  assert.deepEqual([d.duplicateOf.type, d.duplicateOf.action, d.duplicateOf.workId, d.duplicateOf.existing.pages], ['version', 'ask', w.id, 3]);
  let r = await s.core.inbox.commit([]);
  assert.deepEqual([r.saved, r.replaced, r.ask], [0, 0, ['Tex 001 (scan novo).cbz']]);
  assert.equal(s.core.store.works.length, 1, 'nada entra enquanto você não escolhe');
  assert.equal((await s.core.invoke('import:resolve', [d.id, 'alternate'])).error, 'Opção inválida para esta obra.');

  st = (await s.core.invoke('import:resolve', [d.id, 'replace'])).state;
  assert.equal(st.drafts[0].duplicateOf.action, 'replace');
  r = await s.core.inbox.commit([]);
  assert.deepEqual([r.saved, r.replaced, r.failed], [0, 1, []]);
  const after = s.core.store.getWork(w.id);
  assert.equal(s.core.store.works.length, 1);
  assert.deepEqual([after.pages, after.local.file, after.local.dir, after.sourceName], [6, w.local.file, w.local.dir, 'Tex 001 (scan novo).cbz']);
  assert.notEqual(after.fingerprint, w.fingerprint);
  assert.notDeepEqual(fs.readFileSync(path.join(dir, w.local.file)), oldBytes);
  const trash = fs.readdirSync(path.join(s.libraryDir, 'lixeira'));
  assert.equal(trash.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(s.libraryDir, 'lixeira', trash[0])), oldBytes, 'o arquivo antigo está inteiro na lixeira');
  assert.deepEqual(tree(s.entrada), []);

  // "Deixar o do acervo": a nova sai da lista e o arquivo dela vai para a lixeira (não fica esquecido na entrada)
  await makeCbz(path.join(s.entrada, 'Tex 001 (outro scan).cbz'), { pages: 4, color: { r: 200, g: 200, b: 0 } });
  st = await s.core.inbox.scan();
  const kept = fs.readFileSync(path.join(dir, w.local.file));
  st = (await s.core.invoke('import:resolve', [st.drafts[0].id, 'keep'])).state;
  assert.deepEqual([st.drafts.length, st.ignored], [0, 0]);
  assert.deepEqual(tree(s.entrada), []);
  assert.ok(fs.readdirSync(path.join(s.libraryDir, 'lixeira')).some((n) => n.endsWith(' Tex 001 (outro scan).cbz')));
  assert.deepEqual(fs.readFileSync(path.join(dir, w.local.file)), kept, 'o arquivo do acervo continua o mesmo');
  // "Manter as duas": entra como obra à parte, numa pasta própria
  await makeCbz(path.join(s.entrada, 'Tex 001 (terceiro scan).cbz'), { pages: 5, color: { r: 0, g: 200, b: 200 } });
  st = await s.core.inbox.scan();
  await s.core.invoke('import:resolve', [st.drafts[0].id, 'new']);
  r = await s.core.inbox.commit([]);
  assert.equal(r.saved, 1);
  assert.deepEqual(s.core.store.works.map((x) => x.local.dir).sort(), ['acervo/HQs/Tex/Tex nº 001', 'acervo/HQs/Tex/Tex nº 001 (2)']);
});

test('duas versões da mesma obra na lista: a que você não escolhe vai para a lixeira', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { pages: 3 });
  await makeCbz(path.join(s.entrada, 'Zagor 005 (scan novo).cbz'), { pages: 6, color: { r: 5, g: 5, b: 5 } });
  let st = await s.core.inbox.scan();
  const second = st.drafts.find((d) => d.duplicateOf);
  const first = st.drafts.find((d) => !d.duplicateOf);
  assert.deepEqual([second.duplicateOf.type, second.duplicateOf.action, second.duplicateOf.draftId], ['version', 'ask', first.id]);
  // "Deixar o novo": o primeiro sai da lista e da entrada; o que ficou deixa de ser repetido
  st = (await s.core.invoke('import:resolve', [second.id, 'replace'])).state;
  assert.deepEqual(st.drafts.map((d) => [d.id, d.duplicateOf]), [[second.id, null]]);
  assert.deepEqual(tree(s.entrada), [second.name]);
  assert.ok(fs.readdirSync(path.join(s.libraryDir, 'lixeira')).some((n) => n.endsWith(` ${first.name}`)));
  const r = await s.core.inbox.commit([]);
  assert.deepEqual([r.saved, r.failed], [1, []]);
  assert.equal(s.core.store.works[0].sourceName, second.name);
  assert.deepEqual(tree(s.entrada), []);
});

test('outro formato da mesma obra: entra na mesma pasta; trocar o principal e tirar um formato', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  const w = await saveOne(s, 'Tex 001.cbz', { pages: 3 });
  const dir = s.core.store.dirOf(w);
  await makeCbt(path.join(s.entrada, 'Tex 001.cbt'), { pages: 5 });
  let st = await s.core.inbox.scan();
  const d = st.drafts[0];
  assert.equal(d.error, null);
  assert.deepEqual([d.format, d.pages, d.duplicateOf.type, d.duplicateOf.action, d.duplicateOf.existing.format], ['cbt', 5, 'format', 'alternate', 'cbz']);
  let r = await s.core.inbox.commit([]);
  assert.deepEqual([r.saved, r.extras], [0, 1]);
  let cur = s.core.store.getWork(w.id);
  assert.equal(s.core.store.works.length, 1, 'não cria outra obra');
  assert.deepEqual(cur.local.alternates.map((a) => [a.format, a.file, a.pages]), [['cbt', 'Tex nº 001.cbt', 5]]);
  assert.deepEqual(tree(dir), ['Tex nº 001.cbt', 'Tex nº 001.cbz', 'capa-p.jpg', 'capa.jpg', 'obra.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FICHA), 'utf8')).work.local.alternates.length, 1);

  // Tornar o CBT o principal: os dois trocam de papel, nenhum arquivo se move
  cur = (await s.core.invoke('work:makePrimary', [w.id, 'cbt'])).work;
  assert.deepEqual([cur.format, cur.pages, cur.local.file, cur.local.alternates.map((a) => a.format)], ['cbt', 5, 'Tex nº 001.cbt', ['cbz']]);
  assert.equal((await s.core.invoke('work:makePrimary', [w.id, 'pdf'])).error, 'Esta obra não tem esse formato.');
  // O mesmo arquivo de qualquer um dos formatos não entra de novo
  fs.copyFileSync(path.join(dir, 'Tex nº 001.cbz'), path.join(s.entrada, 'copia.cbz'));
  fs.utimesSync(path.join(s.entrada, 'copia.cbz'), old(), old());
  st = await s.core.inbox.scan();
  assert.deepEqual([st.drafts[0].duplicateOf.type, st.drafts[0].duplicateOf.action], ['same', 'skip']);
  s.core.inbox.remove([st.drafts[0].id]);
  // Tirar um formato: o arquivo vai para a lixeira, a obra continua
  cur = (await s.core.invoke('work:removeAlternate', [w.id, 'cbz'])).work;
  assert.deepEqual(cur.local.alternates, []);
  assert.deepEqual(tree(dir), ['Tex nº 001.cbt', 'capa-p.jpg', 'capa.jpg', 'obra.json']);
  assert.ok(fs.readdirSync(path.join(s.libraryDir, 'lixeira')).some((n) => n.endsWith(' Tex nº 001.cbz')));
});

test('dois formatos novos na mesma lista: um vira a obra e o outro vai junto; dá para escolher o principal', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { pages: 3 });
  await makeCbt(path.join(s.entrada, 'Zagor 005.cbt'), { pages: 4 });
  let st = await s.core.inbox.scan();
  const cbz = st.drafts.find((d) => d.format === 'cbz');
  const cbt = st.drafts.find((d) => d.format === 'cbt');
  assert.equal(cbz.duplicateOf, null, 'o CBZ é o principal (melhor formato para ler HQ)');
  assert.deepEqual([cbt.duplicateOf.type, cbt.duplicateOf.action, cbt.duplicateOf.draftId], ['format', 'alternate', cbz.id]);
  // Guardar só o formato extra não faz sentido sem a obra: ele espera
  let r = await s.core.inbox.commit([cbt.id]);
  assert.deepEqual([r.saved, r.extras, r.waiting], [0, 0, ['Zagor 005.cbt']]);
  // Escolher o CBT como principal e guardar os dois
  st = (await s.core.invoke('import:resolve', [cbt.id, 'primary'])).state;
  assert.equal(st.drafts.find((d) => d.format === 'cbt').duplicateOf, null);
  assert.equal(st.drafts.find((d) => d.format === 'cbz').duplicateOf.action, 'alternate');
  r = await s.core.inbox.commit([]);
  assert.deepEqual([r.saved, r.extras, r.failed], [1, 1, []]);
  const w = s.core.store.works[0];
  assert.deepEqual([s.core.store.works.length, w.format, w.local.alternates.map((a) => a.format)], [1, 'cbt', ['cbz']]);
  assert.deepEqual(tree(s.entrada), []);
});

test('edição em lote, descrição da série e várias obras para a lixeira', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Tex 002.cbz'), { color: { r: 1, g: 2, b: 3 } });
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 9, g: 9, b: 9 } });
  let st = await s.core.inbox.scan();
  // Na lista da importação
  st = (await s.core.invoke('import:bulk', [st.drafts.map((d) => d.id), { publisher: 'Mythos', category: 'faroeste' }])).state;
  assert.deepEqual([...new Set(st.drafts.map((d) => d.meta.publisher))], ['Mythos']);
  await s.core.inbox.commit([]);
  // No acervo
  const ids = s.core.store.works.filter((w) => w.series === 'Tex').map((w) => w.id);
  const r = await s.core.invoke('work:bulk', [[...ids, 'nao-existe'], { language: 'PT', year: '1971', id: 'x', local: { dir: 'acervo' } }]);
  assert.deepEqual([r.ok, r.count, r.failed.length], [true, 2, 1]);
  for (const id of ids) { const w = s.core.store.getWork(id); assert.deepEqual([w.language, w.year, w.sources.year, w.publisher], ['pt', 1971, 'manual', 'Mythos']); }
  assert.equal(s.core.store.works.find((w) => w.series === 'Zagor').year, null);

  const series = (await s.core.invoke('series:setInfo', ['Tex', { description: 'O ranger do Texas.', publisher: 'Bonelli' }])).series;
  assert.deepEqual(series, [{ name: 'Tex', description: 'O ranger do Texas.', publisher: 'Bonelli' }]);
  await s.core.invoke('series:setInfo', ['tex', { description: 'Faroeste italiano.' }]);
  assert.deepEqual((await s.core.invoke('catalog:get', [])).series.map((x) => x.description), ['Faroeste italiano.']);
  assert.deepEqual((await s.core.invoke('series:setInfo', ['Tex', {}])).series, [], 'descrição vazia tira a série da lista');

  const tr = await s.core.invoke('work:trashMany', [ids]);
  assert.equal(tr.count, 2);
  assert.deepEqual(s.core.store.works.map((w) => w.series), ['Zagor']);
  assert.equal(fs.readdirSync(path.join(s.libraryDir, 'lixeira')).length, 2);
});

test('arrumar pastas: só lista o que mudou, move a pasta inteira e acerta os nomes', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  const tex = await saveOne(s, 'Tex 001.cbz');
  const zagor = await saveOne(s, 'Zagor 005.cbz', { color: { r: 9, g: 9, b: 9 } });
  assert.deepEqual((await s.core.invoke('catalog:tidyPlan', [])).plan, [], 'recém-guardadas já estão no lugar');
  // A série muda de nome e a obra ganha título e ano: a pasta fica "velha" (nada se move sozinho)
  await s.core.invoke('work:update', [tex.id, { series: 'Tex Willer', title: 'O Totem Misterioso', year: '1971' }]);
  assert.equal(s.core.store.getWork(tex.id).local.dir, 'acervo/HQs/Tex/Tex nº 001');
  const plan = (await s.core.invoke('catalog:tidyPlan', [])).plan;
  assert.deepEqual(plan, [{ id: tex.id, title: 'O Totem Misterioso', from: 'acervo/HQs/Tex/Tex nº 001', to: 'acervo/HQs/Tex Willer/Tex Willer nº 001 - O Totem Misterioso (1971)' }]);

  const r = await s.core.invoke('catalog:tidy', [[]]);
  assert.deepEqual([r.ok, r.moved, r.failed], [true, 1, []]);
  const w = s.core.store.getWork(tex.id);
  assert.deepEqual([w.local.dir, w.local.file], ['acervo/HQs/Tex Willer/Tex Willer nº 001 - O Totem Misterioso (1971)', 'Tex Willer nº 001 - O Totem Misterioso (1971).cbz']);
  assert.deepEqual(tree(s.acervo), [
    'HQs/Tex Willer/Tex Willer nº 001 - O Totem Misterioso (1971)/Tex Willer nº 001 - O Totem Misterioso (1971).cbz',
    'HQs/Tex Willer/Tex Willer nº 001 - O Totem Misterioso (1971)/capa-p.jpg',
    'HQs/Tex Willer/Tex Willer nº 001 - O Totem Misterioso (1971)/capa.jpg',
    'HQs/Tex Willer/Tex Willer nº 001 - O Totem Misterioso (1971)/obra.json',
    'HQs/Zagor/Zagor nº 005/Zagor nº 005.cbz', 'HQs/Zagor/Zagor nº 005/capa-p.jpg', 'HQs/Zagor/Zagor nº 005/capa.jpg', 'HQs/Zagor/Zagor nº 005/obra.json',
  ], 'a pasta antiga da série, vazia, sumiu; a outra obra não foi tocada');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.core.store.dirOf(w), FICHA), 'utf8')).work.local.file, w.local.file);
  assert.deepEqual((await s.core.invoke('catalog:tidyPlan', [])).plan, []);
  assert.deepEqual(await s.core.store.reconcile(), { scanned: 2, adopted: 0, moved: 0, incomplete: 0, missing: 0, restored: 0 });

  // Mudar o tipo leva a obra para a pasta do outro tipo
  await s.core.invoke('work:update', [zagor.id, { kind: 'magazine' }]);
  assert.equal((await s.core.invoke('catalog:tidy', [[zagor.id]])).moved, 1);
  assert.equal(s.core.store.getWork(zagor.id).local.dir, 'acervo/Revistas/Zagor/Zagor nº 005');
  // Arrumação interrompida (pasta já movida, arquivo com o nome antigo): a conferência acha o arquivo
  const dir = s.core.store.dirOf(s.core.store.getWork(zagor.id));
  fs.renameSync(path.join(dir, 'Zagor nº 005.cbz'), path.join(dir, 'nome antigo.cbz'));
  const rep = await s.core.store.reconcile();
  assert.equal(rep.missing, 0);
  assert.equal(s.core.store.getWork(zagor.id).local.file, 'nome antigo.cbz');
  // Com o HD desligado, nada é movido
  fs.rmSync(path.join(s.libraryDir, '.alexandria-volume'));
  assert.match((await s.core.invoke('catalog:tidy', [[]])).error, /HD da biblioteca não foi encontrado/);
});

test('repetidas do acervo: o grupo aparece quando duas fichas ficam iguais, e "são obras diferentes" fica na ficha do HD', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 9, g: 9, b: 9 } });
  await makeCbz(path.join(s.entrada, 'Mister No 010.cbz'), { color: { r: 1, g: 200, b: 3 } });
  await s.core.inbox.scan();
  await s.core.inbox.commit([]);
  const by = (series) => s.core.store.works.find((w) => w.series === series);
  assert.deepEqual((await s.core.invoke('work:duplicates', [])).groups, [], 'três obras diferentes');
  // A ficha do Zagor passa a dizer "Tex nº 1": as duas viram repetidas
  const zagor = by('Zagor').id;
  const tex = by('Tex').id;
  await s.core.invoke('work:update', [zagor, { series: 'Tex', number: '1' }]);
  const groups = (await s.core.invoke('work:duplicates', [])).groups;
  assert.deepEqual(groups.map((g) => [[...g.ids].sort(), g.rules]), [[[tex, zagor].sort(), ['sn']]]);
  // São obras diferentes
  const r = await s.core.invoke('work:distinct', [[tex, zagor]]);
  assert.deepEqual([r.ok, r.changed], [true, 2]);
  assert.deepEqual((await s.core.invoke('work:duplicates', [])).groups, []);
  assert.deepEqual(s.core.store.getWork(tex).distinctFrom, [zagor]);
  const ficha = JSON.parse(fs.readFileSync(path.join(s.libraryDir, s.core.store.getWork(zagor).local.dir, FICHA), 'utf8'));
  assert.deepEqual(ficha.work.distinctFrom, [tex], 'a escolha vai para a ficha no HD');
  assert.equal((await s.core.invoke('work:distinct', [[tex, zagor]])).changed, 0);
  assert.equal((await s.core.invoke('work:distinct', [[tex]])).changed, 0);
  // Editar a ficha depois não apaga a escolha
  await s.core.invoke('work:update', [tex, { year: '1971' }]);
  assert.deepEqual(s.core.store.getWork(tex).distinctFrom, [zagor]);
});
