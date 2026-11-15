// Cadastrar no HD: da pasta entrada ao acervo — nomes de pastas, guardar (mover), ficha de cada
// obra, conferência com o HD, lixeira e a lista da importação.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { tmpDir } = require('../../scripts/test-tmp');
const { Auth } = require('../src/main/auth');
const { WebServer } = require('../src/main/http-server');
const { safeSegment, groupOf, baseNameOf, createWorkDir, existingName, isInside, pruneEmptyDirs } = require('../src/main/library-paths');
const { moveFile, FICHA } = require('../src/main/library-store');

const { wait, jpeg, makeCbz, boot, tree } = require('./helpers');

test('nomes de pasta: válidos em qualquer disco, legíveis e sem sair do lugar combinado', () => {
  assert.equal(safeSegment('Tex: O Vale/da "Morte"?'), 'Tex O Vale da Morte');
  assert.equal(safeSegment('  .oculta...  '), 'oculta');
  assert.equal(safeSegment('CON'), 'CON_');
  assert.equal(safeSegment('aux.txt'), 'aux.txt_');
  assert.equal(safeSegment(''), 'sem nome');
  assert.equal(safeSegment('a'.repeat(300)).length, 110);
  assert.equal(safeSegment('Café com Leite'), 'Café com Leite', 'acento decomposto vira o comum');
  assert.equal(safeSegment('fim com ponto. '), 'fim com ponto');
  const hq = { kind: 'comic', format: 'cbr', title: 'O Vale da Morte', series: 'Tex', number: '12', year: 1975, authors: [] };
  assert.equal(groupOf(hq), 'Tex');
  assert.equal(baseNameOf(hq), 'Tex nº 012 - O Vale da Morte (1975)');
  assert.equal(groupOf({ kind: 'comic', series: '' }), 'Edições avulsas');
  assert.equal(groupOf({ kind: 'book', authors: ['José de Alencar'], series: 'Indianista' }), 'José de Alencar');
  assert.equal(groupOf({ kind: 'book', authors: [] }), 'Sem autor');
  assert.equal(isInside('/hd/entrada/a.cbz', '/hd/entrada'), true);
  assert.equal(isInside('/hd/entrada/../acervo/a.cbz', '/hd/entrada'), false);
  assert.equal(isInside('/hd/entrada', '/hd/entrada'), false, 'a própria pasta não conta');
});

test('pasta da obra: reaproveita a grafia que já existe no disco e nunca reusa uma pasta', () => {
  const acervo = tmpDir('alexandria-acervo-');
  const w = { kind: 'comic', format: 'cbz', title: 'Tex', series: 'Tex', number: '1', authors: [] };
  const a = createWorkDir(acervo, w);
  assert.equal(path.relative(acervo, a).split(path.sep).join('/'), 'HQs/Tex/Tex nº 001');
  // A mesma série escrita em maiúsculas cai na pasta que já existe; a obra repetida ganha "(2)"
  const b = createWorkDir(acervo, { ...w, series: 'TEX', title: 'TEX' });
  assert.equal(path.dirname(b), path.dirname(a));
  assert.equal(path.basename(b), 'TEX nº 001 (2)', 'num disco que não diferencia maiúsculas seria a mesma pasta');
  const c = createWorkDir(acervo, w);
  assert.equal(path.basename(c), 'Tex nº 001 (3)');
  assert.equal(existingName(path.dirname(a), 'tex nº 001'), 'Tex nº 001');
  // Pastas vazias somem de baixo para cima, até a raiz combinada (que fica)
  fs.rmdirSync(a); fs.rmdirSync(b); fs.rmdirSync(c);
  pruneEmptyDirs(path.dirname(a), acervo);
  assert.deepEqual(fs.readdirSync(acervo), []);
  assert.ok(fs.existsSync(acervo));
});

test('mover arquivo: instantâneo no mesmo disco e nunca por cima de outro', async () => {
  const dir = tmpDir('alexandria-mv-');
  fs.writeFileSync(path.join(dir, 'a.bin'), 'conteúdo');
  await moveFile(path.join(dir, 'a.bin'), path.join(dir, 'b.bin'));
  assert.equal(fs.existsSync(path.join(dir, 'a.bin')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'b.bin'), 'utf8'), 'conteúdo');
  await assert.rejects(moveFile(path.join(dir, 'sumiu.bin'), path.join(dir, 'c.bin')), /ENOENT/);
});

test('da entrada ao acervo: a ficha é montada, o arquivo é movido e a pasta fica legível', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'lote', 'Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz'), { pages: 4, comicInfo: '<ComicInfo><Series>Patrulha Estelar</Series><Number>4</Number><Title>Os Desertores</Title><Writer>Helena Vasques</Writer><Publisher>Editora Órbita</Publisher><Year>1979</Year></ComicInfo>' });
  await makeCbz(path.join(s.entrada, 'Tex 012 (1975).cbz'), { pages: 2, color: { r: 20, g: 90, b: 160 } });
  fs.writeFileSync(path.join(s.entrada, 'leia-me.txt'), 'x');
  const events = [];
  s.core.on('event', (ch, data) => events.push([ch, data]));

  const st = await s.core.inbox.scan();
  assert.equal(st.drafts.length, 2);
  assert.deepEqual(st.skipped.map((x) => [x.rel, x.reason]), [['leia-me.txt', 'formato não aceito']]);
  const pat = st.drafts.find((d) => d.meta.series === 'Patrulha Estelar');
  assert.equal(pat.rel, 'lote/Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz');
  assert.equal(pat.pages, 4);
  assert.equal(pat.meta.title, 'Os Desertores');
  assert.deepEqual(pat.meta.authors, ['Helena Vasques']);
  assert.equal(pat.sources.publisher, 'comicinfo');
  assert.ok(pat.cover && fs.existsSync(pat.cover.file), 'a capa (primeira página) foi preparada');
  assert.equal(events.filter(([ch]) => ch === 'import:draft').length, 2, 'cada obra chega à tela assim que é lida');

  // Editar na ficha: grafia limpa, e o campo fica marcado como mexido à mão
  const tex = st.drafts.find((d) => d.meta.series === 'Tex');
  const up = await s.core.invoke('import:update', [tex.id, { title: '  O  Vale da Morte ', tags: '#Faroeste, faroeste', number: 'nº 012' }]);
  assert.deepEqual([up.draft.meta.title, up.draft.meta.tags, up.draft.meta.number], ['O Vale da Morte', ['Faroeste'], '12']);
  assert.deepEqual(up.draft.edited.sort(), ['number', 'tags', 'title']);

  const r = await s.core.invoke('import:commit', [[]]);
  assert.deepEqual([r.ok, r.saved, r.same, r.failed], [true, 2, [], []]);
  assert.deepEqual(tree(s.acervo), [
    'HQs/Patrulha Estelar/Patrulha Estelar nº 004 - Os Desertores (1979)/Patrulha Estelar nº 004 - Os Desertores (1979).cbz',
    'HQs/Patrulha Estelar/Patrulha Estelar nº 004 - Os Desertores (1979)/capa-p.jpg',
    'HQs/Patrulha Estelar/Patrulha Estelar nº 004 - Os Desertores (1979)/capa.jpg',
    'HQs/Patrulha Estelar/Patrulha Estelar nº 004 - Os Desertores (1979)/obra.json',
    'HQs/Tex/Tex nº 012 - O Vale da Morte (1975)/Tex nº 012 - O Vale da Morte (1975).cbz',
    'HQs/Tex/Tex nº 012 - O Vale da Morte (1975)/capa-p.jpg',
    'HQs/Tex/Tex nº 012 - O Vale da Morte (1975)/capa.jpg',
    'HQs/Tex/Tex nº 012 - O Vale da Morte (1975)/obra.json',
  ]);
  assert.deepEqual(tree(s.entrada), ['leia-me.txt'], 'os arquivos saíram da entrada e a pasta "lote", vazia, sumiu');
  const w = s.core.store.works.find((x) => x.series === 'Tex');
  assert.equal(w.local.dir, 'acervo/HQs/Tex/Tex nº 012 - O Vale da Morte (1975)');
  assert.equal(w.sources.title, 'manual');
  assert.ok(w.local.size > 0 && w.fingerprint && w.sourceName === 'Tex 012 (1975).cbz');
  const ficha = JSON.parse(fs.readFileSync(path.join(s.libraryDir, ...w.local.dir.split('/'), FICHA), 'utf8'));
  assert.equal(ficha.work.id, w.id);
  assert.equal(ficha.work.title, 'O Vale da Morte');
  assert.equal(s.core.inbox.publicState().drafts.length, 0);
  assert.ok(events.some(([ch, d]) => ch === 'work:saved' && d.id === w.id));

  // O catálogo de trabalho e a cópia no HD são gravados logo depois
  await wait(120);
  assert.ok(fs.readdirSync(s.configDir).some((n) => /^acervo-[0-9a-f]{8}\.json$/.test(n)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.libraryDir, 'catalogo.json'), 'utf8')).works.length, 2);
});

test('pasta só com imagens vira um CBZ; a pasta original vai para a lixeira, não é apagada', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  const folder = path.join(s.entrada, 'Almanaque do Riso 1983');
  fs.mkdirSync(folder, { recursive: true });
  const img = await jpeg();
  for (const n of ['00 capa.jpg', 'pag 1.jpg', 'pag 2.jpg']) fs.writeFileSync(path.join(folder, n), img);
  const old = new Date(Date.now() - 3600 * 1000);
  for (const n of fs.readdirSync(folder)) fs.utimesSync(path.join(folder, n), old, old);
  fs.utimesSync(folder, old, old);
  const st = await s.core.inbox.scan();
  assert.equal(st.drafts.length, 1);
  assert.deepEqual([st.drafts[0].pack, st.drafts[0].format, st.drafts[0].pages, st.drafts[0].meta.kind], [true, 'cbz', 3, 'magazine']);
  const r = await s.core.inbox.commit([]);
  assert.equal(r.saved, 1);
  const w = s.core.store.works[0];
  const file = path.join(s.core.store.dirOf(w), w.local.file);
  assert.equal(path.extname(file), '.cbz');
  assert.equal(fs.readFileSync(file).subarray(0, 2).toString(), 'PK');
  assert.equal(fs.existsSync(folder), false);
  const trash = fs.readdirSync(path.join(s.libraryDir, 'lixeira'));
  assert.equal(trash.length, 1);
  assert.match(trash[0], /^\d{8}-\d{6} Almanaque do Riso 1983$/);
  assert.equal(fs.readdirSync(path.join(s.libraryDir, 'lixeira', trash[0])).length, 3, 'as imagens originais continuam lá');
});

test('arquivo ainda chegando espera; arquivo estragado entra com erro e não é guardado', async (t) => {
  const s = boot({ settleMs: 60000 });
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Antigo 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Chegando 002.cbz'));
  fs.utimesSync(path.join(s.entrada, 'Chegando 002.cbz'), new Date(), new Date());
  fs.writeFileSync(path.join(s.entrada, 'estragado.pdf'), 'isto não é um pdf');
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(s.entrada, 'estragado.pdf'), old, old);
  const st = await s.core.inbox.scan();
  assert.equal(st.waiting, 1);
  assert.deepEqual(st.drafts.map((d) => d.name).sort(), ['Antigo 001.cbz', 'estragado.pdf']);
  const bad = st.drafts.find((d) => d.name === 'estragado.pdf');
  assert.ok(bad.error, 'o arquivo estragado aparece na lista, com a explicação');
  const r = await s.core.inbox.commit([]);
  assert.equal(r.saved, 1);
  assert.deepEqual(fs.readdirSync(s.entrada).sort(), ['Chegando 002.cbz', 'estragado.pdf'], 'o estragado e o que ainda chegava ficam na entrada');
  await assert.rejects(s.core.inbox.commit([bad.id]), /Nenhuma obra pronta/);
});

test('o mesmo arquivo não entra duas vezes: ao guardar, a cópia sai da lista e vai para a lixeira', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await s.core.inbox.scan();
  assert.equal((await s.core.inbox.commit([])).saved, 1);
  const w = s.core.store.works[0];
  const file = path.join(s.core.store.dirOf(w), w.local.file);
  const bytes = fs.readFileSync(file);
  const old = new Date(Date.now() - 3600 * 1000);
  const copy = (rel) => { const p = path.join(s.entrada, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, bytes); fs.utimesSync(p, old, old); };
  const trash = () => fs.readdirSync(path.join(s.libraryDir, 'lixeira'));

  // Só a cópia na lista: "guardar" não cria obra, tira a cópia da lista e da entrada
  copy('lote/copia do tex.cbz');
  let st = await s.core.inbox.scan();
  assert.deepEqual([st.drafts[0].duplicateOf.type, st.drafts[0].duplicateOf.action, st.drafts[0].duplicateOf.workId], ['same', 'skip', w.id]);
  let r = await s.core.invoke('import:commit', [[]]);
  assert.deepEqual([r.ok, r.saved, r.same, r.failed], [true, 0, ['copia do tex.cbz'], []]);
  assert.equal(s.core.store.works.length, 1);
  assert.deepEqual(tree(s.entrada), [], 'nada fica esquecido na entrada (a pasta "lote", vazia, some)');
  assert.deepEqual(s.core.inbox.publicState().drafts, []);
  assert.equal(trash().length, 1);
  assert.match(trash()[0], /^\d{8}-\d{6} copia do tex\.cbz$/);
  assert.deepEqual(fs.readFileSync(path.join(s.libraryDir, 'lixeira', trash()[0])), bytes, 'a cópia está inteira na lixeira');
  assert.deepEqual(fs.readFileSync(file), bytes, 'o arquivo do acervo não muda');

  // O mesmo arquivo duas vezes na entrada, ainda fora do acervo: um vira a obra, o outro vai para a lixeira
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 10, g: 140, b: 60 } });
  fs.copyFileSync(path.join(s.entrada, 'Zagor 005.cbz'), path.join(s.entrada, 'Zagor 005 (copia).cbz'));
  fs.utimesSync(path.join(s.entrada, 'Zagor 005 (copia).cbz'), old, old);
  st = await s.core.inbox.scan();
  const twins = st.drafts.filter((d) => d.duplicateOf);
  assert.deepEqual(twins.map((d) => [d.duplicateOf.type, d.duplicateOf.action, !!d.duplicateOf.draftId]), [['same', 'skip', true]]);
  r = await s.core.inbox.commit([]);
  assert.deepEqual([r.saved, r.same.length, r.failed], [1, 1, []]);
  assert.equal(s.core.store.works.length, 2);
  assert.deepEqual(tree(s.entrada), []);
  assert.equal(trash().length, 2);

  // O arquivo do acervo sumiu do HD: a cópia da entrada é a única que resta e não é levada
  fs.rmSync(file);
  copy('copia do tex.cbz');
  st = await s.core.inbox.scan();
  r = await s.core.inbox.commit([]);
  assert.deepEqual([r.same, r.failed.length], [[], 1]);
  assert.match(r.failed[0].error, /não foi encontrado no HD/);
  assert.deepEqual(tree(s.entrada), ['copia do tex.cbz']);
  assert.match(s.core.inbox.publicState().drafts[0].saveError, /continua na entrada/);
});

test('"apagar da entrada" leva o arquivo para a lixeira (também o que não pôde ser lido)', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'sub', 'Tex 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 10, g: 140, b: 60 } });
  fs.writeFileSync(path.join(s.entrada, 'estragado.pdf'), 'isto não é um pdf');
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(s.entrada, 'estragado.pdf'), old, old);
  const st = await s.core.inbox.scan();
  assert.equal(st.drafts.length, 3);
  const pick = (name) => st.drafts.find((d) => d.name === name);
  const r = await s.core.invoke('import:discard', [[pick('Tex 001.cbz').id, pick('estragado.pdf').id, 'nao-existe']]);
  assert.deepEqual([r.ok, r.discarded, r.failed], [true, 2, []]);
  assert.deepEqual(r.state.drafts.map((d) => d.name), ['Zagor 005.cbz']);
  assert.equal(r.state.ignored, 0, 'não é "tirar da lista": o arquivo saiu mesmo');
  assert.deepEqual(tree(s.entrada), ['Zagor 005.cbz'], 'a pasta "sub", vazia, sumiu');
  assert.deepEqual(fs.readdirSync(path.join(s.libraryDir, 'lixeira')).map((n) => n.replace(/^\d{8}-\d{6} /, '')).sort(), ['Tex 001.cbz', 'estragado.pdf']);
  assert.equal(s.core.store.works.length, 0);
  // O arquivo já tinha saído da entrada por fora: a obra só sai da lista
  fs.rmSync(path.join(s.entrada, 'Zagor 005.cbz'));
  const r2 = await s.core.invoke('import:discard', [pick('Zagor 005.cbz').id]);
  assert.deepEqual([r2.discarded, r2.state.drafts.length], [1, 0]);
  // Com o HD desligado nada é mexido
  await makeCbz(path.join(s.entrada, 'Tex 002.cbz'));
  const d = (await s.core.inbox.scan()).drafts[0];
  fs.rmSync(path.join(s.libraryDir, '.alexandria-volume'));
  const r3 = await s.core.invoke('import:discard', [[d.id]]);
  assert.equal(r3.discarded, 0);
  assert.match(r3.failed[0].error, /HD da biblioteca/);
  assert.ok(fs.existsSync(path.join(s.entrada, 'Tex 002.cbz')));
});

test('"tirar da lista" não apaga nada e pode ser desfeito', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await s.core.inbox.scan();
  assert.equal((await s.core.inbox.commit([])).saved, 1);
  // A mesma cópia volta para a entrada (mesmo conteúdo) com outra HQ ao lado
  const w = s.core.store.works[0];
  fs.copyFileSync(path.join(s.core.store.dirOf(w), w.local.file), path.join(s.entrada, 'copia do tex.cbz'));
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 10, g: 140, b: 60 } });
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(s.entrada, 'copia do tex.cbz'), old, old);
  let st = await s.core.inbox.scan();
  const twin = st.drafts.find((d) => d.name === 'copia do tex.cbz');
  assert.deepEqual([twin.duplicateOf.type, twin.duplicateOf.action, twin.duplicateOf.workId], ['same', 'skip', w.id]);
  // Guardar só a outra: a cópia, que não foi escolhida, continua na lista e na entrada
  const r = await s.core.inbox.commit([st.drafts.find((d) => d.name === 'Zagor 005.cbz').id]);
  assert.deepEqual([r.saved, r.same], [1, []]);
  assert.equal(s.core.store.works.length, 2);
  assert.ok(fs.existsSync(path.join(s.entrada, 'copia do tex.cbz')));

  // Tirar da lista: some daqui, o arquivo continua lá e não volta na próxima busca
  st = s.core.inbox.remove([twin.id]);
  assert.deepEqual([st.drafts.length, st.ignored], [0, 1]);
  assert.ok(fs.existsSync(path.join(s.entrada, 'copia do tex.cbz')));
  assert.equal((await s.core.inbox.scan()).drafts.length, 0);
  assert.equal((await s.core.inbox.scan({ includeIgnored: true })).drafts.length, 1);
});

test('a lista da importação sobrevive ao reinício do servidor, com o que foi editado', async () => {
  const s = boot();
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  const st = await s.core.inbox.scan();
  s.core.inbox.update(st.drafts[0].id, { publisher: 'Mythos' });
  s.core.shutdown();
  const again = s.reopen();
  try {
    const d = again.inbox.publicState().drafts;
    assert.equal(d.length, 1);
    assert.equal(d[0].meta.publisher, 'Mythos');
    assert.deepEqual(d[0].edited, ['publisher']);
    assert.ok(fs.existsSync(d[0].cover.file));
    // O arquivo foi trocado por outro com o mesmo nome: a ficha antiga não vale mais
    await makeCbz(path.join(s.entrada, 'Tex 001.cbz'), { pages: 5 });
  } finally { again.shutdown(); }
  const third = s.reopen();
  try { assert.equal(third.inbox.publicState().drafts.length, 0); } finally { third.shutdown(); }
});

test('editar e tirar uma obra do acervo: a ficha no HD acompanha e a pasta vai para a lixeira', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await s.core.inbox.scan();
  await s.core.inbox.commit([]);
  const w = s.core.store.works[0];
  const dir = s.core.store.dirOf(w);
  const up = await s.core.invoke('work:update', [w.id, { publisher: 'bonelli', year: '1971', file: { messageId: 9 }, local: { dir: '/etc' } }]);
  assert.equal(up.ok, true);
  assert.deepEqual([up.work.publisher, up.work.year, up.work.file, up.work.local.dir], ['bonelli', 1971, null, w.local.dir], 'a interface não troca onde a obra está');
  assert.equal(up.work.sources.publisher, 'manual');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FICHA), 'utf8')).work.publisher, 'bonelli');
  assert.equal((await s.core.invoke('work:update', [w.id, { title: '' }])).error, 'Não foi possível salvar: title: o título é obrigatório');
  assert.equal(s.core.store.getWork(w.id).title, up.work.title, 'edição inválida não muda nada');

  const tr = await s.core.invoke('work:trash', [w.id]);
  assert.match(tr.trashed, /^lixeira\/\d{8}-\d{6} Tex nº 001$/);
  assert.equal(s.core.store.works.length, 0);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(tree(s.acervo), [], 'as pastas vazias do tipo e da série saem junto');
  assert.ok(fs.existsSync(path.join(s.libraryDir, ...tr.trashed.split('/'), w.local.file)), 'o arquivo está inteiro na lixeira');
  assert.equal((await s.core.invoke('work:trash', [w.id])).error, 'Esta obra não existe mais.');

  // Só o que o app pôs na lixeira há mais de 30 dias é apagado
  const trash = path.join(s.libraryDir, 'lixeira');
  fs.mkdirSync(path.join(trash, '20200101-120000 Obra antiga'));
  fs.mkdirSync(path.join(trash, 'pasta que eu mesmo pus aqui'));
  assert.equal(s.core.store.purgeTrash(), 1);
  assert.deepEqual(fs.readdirSync(trash).sort(), [path.basename(tr.trashed), 'pasta que eu mesmo pus aqui'].sort());
});

test('conferir com o HD: refaz o catálogo pelas fichas, acha pasta movida e marca arquivo sumido', async () => {
  const s = boot();
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 10, g: 140, b: 60 } });
  await s.core.inbox.scan();
  await s.core.inbox.commit([]);
  const ids = s.core.store.works.map((w) => w.id).sort();
  s.core.shutdown();
  // Sem o catálogo (configurações perdidas e cópia do HD apagada): as fichas refazem tudo
  for (const n of fs.readdirSync(s.configDir)) if (n.startsWith('acervo-')) fs.rmSync(path.join(s.configDir, n));
  fs.rmSync(path.join(s.libraryDir, 'catalogo.json'), { force: true });
  const b = s.reopen();
  try {
    let rep = await b.store.reconcile();
    assert.deepEqual([rep.scanned, rep.adopted], [2, 2]);
    assert.deepEqual(b.store.works.map((w) => w.id).sort(), ids);
    // Pasta movida à mão dentro do acervo
    const tex = b.store.works.find((w) => w.series === 'Tex');
    const from = b.store.dirOf(tex);
    const to = path.join(s.acervo, 'HQs', 'Bonelli', 'Tex 1');
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    rep = await b.store.reconcile();
    assert.equal(rep.moved, 1);
    assert.equal(b.store.getWork(tex.id).local.dir, 'acervo/HQs/Bonelli/Tex 1');
    // Arquivo apagado por fora: a obra fica marcada, não some; quando volta, a marca sai
    const zagor = b.store.works.find((w) => w.series === 'Zagor');
    const file = path.join(b.store.dirOf(zagor), zagor.local.file);
    fs.renameSync(file, `${file}.fora`);
    assert.equal((await b.store.reconcile()).missing, 1);
    assert.equal(b.store.getWork(zagor.id).missing, true);
    fs.renameSync(`${file}.fora`, file);
    assert.equal((await b.store.reconcile()).restored, 1);
    assert.equal(b.store.getWork(zagor.id).missing, undefined);
    // Ficha apagada por fora: o catálogo a regrava
    fs.rmSync(path.join(b.store.dirOf(zagor), FICHA));
    await b.store.reconcile();
    assert.ok(fs.existsSync(path.join(b.store.dirOf(zagor), FICHA)));
    // Guardar interrompido antes de mover o arquivo: a pasta pela metade some
    const half = path.join(s.acervo, 'HQs', 'Pela Metade', 'Obra');
    fs.mkdirSync(half, { recursive: true });
    fs.writeFileSync(path.join(half, FICHA), JSON.stringify({ app: 'alexandria', kind: 'obra', version: 1, work: { ...zagor, id: 'pela-metade' } }));
    rep = await b.store.reconcile();
    assert.equal(rep.incomplete, 1);
    assert.equal(fs.existsSync(path.join(s.acervo, 'HQs', 'Pela Metade')), false);
    assert.equal(b.store.works.length, 2);
  } finally { b.shutdown(); }
});

test('HD desligado: nada é guardado, alterado nem movido', async (t) => {
  const s = boot();
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 10, g: 140, b: 60 } });
  const st = await s.core.inbox.scan();
  await s.core.inbox.commit([st.drafts[0].id]);
  const w = s.core.store.works[0];
  fs.rmSync(path.join(s.libraryDir, '.alexandria-volume')); // o HD "saiu"
  const before = tree(s.libraryDir);
  assert.match((await s.core.invoke('import:commit', [[]])).error, /HD da biblioteca não foi encontrado/);
  assert.match((await s.core.invoke('import:scan', [{}])).error, /HD da biblioteca não foi encontrado/);
  assert.match((await s.core.invoke('work:update', [w.id, { title: 'Outro' }])).error, /HD da biblioteca não foi encontrado/);
  assert.match((await s.core.invoke('work:trash', [w.id])).error, /HD da biblioteca não foi encontrado/);
  assert.deepEqual(tree(s.libraryDir), before);
  assert.equal(s.core.store.getWork(w.id).title, w.title);
  assert.equal(s.core.store.works.length, 1, 'o acervo continua visível para consulta');
});

test('capas pelo navegador: só com a sessão, miniatura para a grade e nada fora do combinado', async (t) => {
  const s = boot();
  const auth = new Auth({ file: path.join(s.configDir, 'auth.json') });
  const web = new WebServer({ core: s.core, auth, webDir: path.join(__dirname, '..', 'src', 'web'), port: 0, host: '127.0.0.1' });
  await web.start();
  t.after(async () => { s.core.shutdown(); await web.stop(); });
  const base = `http://127.0.0.1:${web.port}`;
  const cookie = `alx_sessao=${await auth.setup('biblioteca-de-teste')}`;
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  const st = await s.core.inbox.scan();
  const d = st.drafts[0];
  assert.equal((await fetch(`${base}/media/rascunho/${d.id}/capa`)).status, 401);
  const dc = await fetch(`${base}/media/rascunho/${d.id}/capa`, { headers: { Cookie: cookie } });
  assert.deepEqual([dc.status, dc.headers.get('content-type')], [200, 'image/jpeg']);
  await s.core.inbox.commit([]);
  const w = s.core.store.works[0];
  const full = await fetch(`${base}/media/obra/${w.id}/capa`, { headers: { Cookie: cookie } });
  const mini = await fetch(`${base}/media/obra/${w.id}/capa?p=1`, { headers: { Cookie: cookie } });
  assert.deepEqual([full.status, mini.status], [200, 200]);
  const a = Buffer.from(await full.arrayBuffer());
  assert.deepEqual([a[0], a[1]], [0xff, 0xd8]);
  assert.equal((await fetch(`${base}/media/obra/${w.id}/capa`, { headers: { Cookie: cookie, 'If-None-Match': full.headers.get('etag') } })).status, 304);
  for (const bad of [`/media/obra/nao-existe/capa`, `/media/obra/${w.id}/obra.json`, `/media/obra/${w.id}/..%2f..%2fcatalogo.json`, `/media/outro/${w.id}/capa`, '/media/obra']) {
    assert.equal((await fetch(`${base}${bad}`, { headers: { Cookie: cookie } })).status, 404, bad);
  }
  assert.equal((await fetch(`${base}/media/rascunho/${d.id}/capa`, { headers: { Cookie: cookie } })).status, 404, 'a capa do rascunho some com ele');
});

test('ficha do Admin e do servidor: a mesma limpeza de dados (shared/work-meta)', () => {
  const wm = require('../src/main/shared/work-meta');
  const works = [{ id: '1', kind: 'comic', format: 'cbz', title: 'x', series: 'O Cavaleiro de Prata', publisher: 'Editora Estrela', category: 'Faroeste', tags: ['bangue-bangue'] }];
  const m = wm.cleanMeta({ series: 'cavaleiro de prata', publisher: 'editora estrela', category: 'faroeste', tags: 'Bangue-Bangue; novo', year: 'abc', volume: '3', isbn: '978-85-359-0277-5', links: 'https://a.example/x nao-e-link', estranho: 1 }, works);
  assert.deepEqual(m, { series: 'O Cavaleiro de Prata', publisher: 'Editora Estrela', category: 'Faroeste', tags: ['bangue-bangue', 'novo'], year: null, volume: 3, isbn: '9788535902775', links: ['https://a.example/x'] });
  const d = { format: 'cbz', meta: { kind: 'comic', title: 'Cavaleiro de Prata', series: '', number: '11' }, sources: { title: 'filename' }, notes: [] };
  wm.fitToCatalog(d, works);
  assert.deepEqual([d.meta.series, d.meta.publisher, d.sources.publisher], ['O Cavaleiro de Prata', 'Editora Estrela', 'catalog']);
});

test('imagens e PDF sem navegador: JPEG com o tamanho limitado, fundo branco e o que não é imagem vira null', async () => {
  const { Imaging } = require('../src/main/imaging');
  const sharp = require('sharp');
  const im = new Imaging();
  const big = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
  const r = await im.toJpeg(big, { maxSide: 1400 });
  assert.deepEqual([r.width, r.height, r.buffer[0], r.buffer[1]], [1400, 700, 0xff, 0xd8]);
  const small = await im.toJpeg(await jpeg(40, 60), { maxSide: 1400 });
  assert.deepEqual([small.width, small.height], [40, 60], 'imagem pequena não é ampliada');
  const clear = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  const px = await sharp((await im.toJpeg(clear)).buffer).raw().toBuffer();
  assert.ok(px[0] > 250 && px[1] > 250 && px[2] > 250, 'transparente vira branco, não preto');
  assert.equal(await im.toJpeg(Buffer.from('isto não é imagem')), null);
  assert.equal(await im.toJpeg(zlib.gzipSync('nem isto')), null);
  const out = path.join(tmpDir('alexandria-img-'), 'sub', 'capa.jpg');
  assert.deepEqual(await im.toJpegFile(await jpeg(100, 150), out, { maxSide: 50 }), { width: 33, height: 50 });
  assert.ok(fs.statSync(out).size > 100);
  await assert.rejects(im.pdfInfo(path.join(tmpDir('alexandria-img-'), 'nao-existe.pdf')));
});
