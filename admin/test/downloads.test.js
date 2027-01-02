// Buscar livros e Downloads: leitura dos nomes, "já tenho", as três fontes (Prowlarr e os dois
// sites diretos, com páginas), o caminho do download até o acervo e as travas do "Excluir".
// Tudo contra servidores de mentira (scripts/fake-downloads.js): nada toca o servidor de verdade.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { startFake } = require('../../scripts/fake-downloads');
const { parseRelease } = require('../src/main/downloads/release-title');
const { indexWorks, findOwned, findOwnedKeys, ownedKeys, knownAuthor } = require('../src/main/downloads/owned');
const { Prowlarr, bookTargets, onePerSite, cleanGuid } = require('../src/main/downloads/prowlarr');
const { Transmission } = require('../src/main/downloads/transmission');
const { Capybara } = require('../src/main/downloads/capybara');
const { Amigos } = require('../src/main/downloads/amigos');
const { Downloads } = require('../src/main/downloads/downloads');
const { seedInfo, siteKey } = require('../src/main/downloads/sites');
const { isUnder } = require('../src/main/downloads/wire');
const { CoverFinder } = require('../src/main/downloads/cover-finder');
const archive = require('../src/main/shared/archive');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ── Nomes ────────────────────────────────────────────────────────────────

test('nome do torrent: título, autor, formato e ano, no jeito de cada site', () => {
  const p = (t) => { const r = parseRelease(t); return [r.title, r.author, r.format, r.year]; };
  assert.deepEqual(p('As bactérias que nos curam (Alexandra Vasconcelos).epub'), ['As bactérias que nos curam', 'Alexandra Vasconcelos', 'epub', null]);
  assert.deepEqual(p('Xiran Jay Zhao - Viuva de ferro.mobi'), ['Viuva de ferro', 'Xiran Jay Zhao', 'mobi', null]);
  assert.deepEqual(p('-s- Historias de Tia Nastacia - Monteiro Lobato.pdf'), ['Historias de Tia Nastacia', 'Monteiro Lobato', 'pdf', null]);
  assert.deepEqual(p('Orixas_ Os Deuses que Habitam e - Reginaldo Prandi.epub'), ['Orixas: Os Deuses que Habitam e', 'Reginaldo Prandi', 'epub', null]);
  assert.deepEqual(p('Como e Dificil Ser Gente!_ Um N - Bueno, Sandra.epub'), ['Como e Dificil Ser Gente!: Um N', 'Sandra Bueno', 'epub', null]);
  assert.deepEqual(p('O Senhor dos Anéis: A Sociedade do Anel - J.R.R. Tolkien [1954]'), ['O Senhor dos Anéis: A Sociedade do Anel', 'J.R.R. Tolkien', '', 1954]);
  assert.deepEqual(p('Econometrics Analysis - Greene 2017.English.pdf'), ['Econometrics Analysis', 'Greene', 'pdf', 2017]);
  assert.deepEqual(p('Meu Amor É De Outro Planeta'), ['Meu Amor É De Outro Planeta', '', '', null]);
});

test('audiolivro é reconhecido pelo nome (não entra na grade de e-books)', () => {
  assert.equal(parseRelease('O Hobbit - J.R.R. Tolkien, Reinaldo José Lopes [2019] [AUDIOBOOK]').audio, true);
  assert.equal(parseRelease('Série Ziraldo: A Bela Borboleta Vol. 5 - Ziraldo [2026] [AUDIOBOOK] [BiOMA]').audio, true);
  assert.equal(parseRelease('O Hobbit - J.R.R. Tolkien [1937]').audio, false);
});

// ── Já tenho? ────────────────────────────────────────────────────────────

const WORKS = [
  { id: '1', title: 'O Senhor dos Anéis: A Sociedade do Anel', authors: ['J.R.R. Tolkien'], format: 'epub', file: { size: 2100000 } },
  { id: '2', title: 'Orixás: Os Deuses que Habitam em Nós', authors: ['Reginaldo Prandi'], format: 'epub' },
  { id: '3', title: 'Viúva de Ferro', authors: ['Xiran Jay Zhao'], format: 'mobi', alternates: [{ format: 'epub' }] },
  { id: '4', title: 'It', authors: ['Stephen King'], format: 'epub' },
  { id: '5', title: 'Lacerda', authors: [], format: 'pdf' },
  { id: '6', title: 'Dom Casmurro', authors: ['Machado de Assis'], format: 'epub' },
];

test('já tenho: acha pelo título e autor, sem acento, cortado e nas duas ordens', () => {
  const idx = indexWorks(WORKS);
  const has = (t) => findOwned(parseRelease(t, { knownAuthor: knownAuthor(idx) }), idx)?.id || null;
  assert.equal(has('O Senhor dos Anéis: A Sociedade do Anel - J.R.R. Tolkien [1954]'), '1');
  assert.equal(has('O Senhor dos Aneis_ A Sociedade - J.R.R. Tolkien.epub'), '1', 'título cortado pelo BJ-Share');
  assert.equal(has('Orixas_ Os Deuses que Habitam e - Reginaldo Prandi.epub'), '2');
  assert.equal(has('Xiran Jay Zhao - Viuva de ferro.mobi'), '3', 'autor primeiro');
  assert.equal(has('Lacerda - Mário Magalhães'), '5', 'obra sem autor no acervo vale pelo título');
  assert.deepEqual(findOwned(parseRelease('Xiran Jay Zhao - Viuva de ferro.mobi'), idx).formats, ['mobi', 'epub']);
});

test('já tenho: não confunde título curto, outro autor ou livro parecido', () => {
  const idx = indexWorks(WORKS);
  const has = (t) => findOwned(parseRelease(t, { knownAuthor: knownAuthor(idx) }), idx)?.id || null;
  assert.equal(has('It a Coisa - Stephen King.epub'), null, '"It" é curto demais para valer como começo');
  assert.equal(has('Dom Casmurro - Outro Autor Qualquer.epub'), null, 'mesmo título, outro autor');
  assert.equal(has('Dom Quixote - Miguel de Cervantes.epub'), null);
  assert.equal(findOwned(parseRelease('Arthur Conan Doyle - Sherlock Holmes - The Complete Collection'), indexWorks([{ id: '9', title: 'Um Estudo em Vermelho', series: 'Sherlock Holmes', authors: ['Arthur Conan Doyle'], format: 'epub' }])), null, 'a coleção não é um livro da série');
  assert.equal(has('It'), null, 'sem autor, uma palavra só não convence');
  assert.equal(has('Dom Casmurro'), '6', 'sem autor, o título inteiro de duas palavras vale');
  assert.equal(findOwned(parseRelease('qualquer'), indexWorks([])), null);
});

test('já tenho: os pedaços do nome podem ser guardados e comparados depois, com o mesmo resultado', () => {
  const idx = indexWorks(WORKS);
  const names = ['O Senhor dos Aneis_ A Sociedade - J.R.R. Tolkien.epub', 'Xiran Jay Zhao - Viuva de ferro.mobi', 'Lacerda - Mário Magalhães', 'It a Coisa - Stephen King.epub', 'Dom Casmurro - Outro Autor Qualquer.epub', 'Dom Casmurro', 'It', 'As bactérias que nos curam (Alexandra Vasconcelos).epub'];
  for (const n of names) assert.deepEqual(findOwnedKeys(ownedKeys(parseRelease(n)), idx), findOwned(parseRelease(n, { knownAuthor: knownAuthor(idx) }), idx), n);
  assert.equal(findOwnedKeys(ownedKeys(parseRelease(names[0])), idx).id, '1');
  // O acervo guarda o título sem o subtítulo: vale o começo do nome que termina numa palavra
  const short = indexWorks([{ id: 'a', title: 'O Guia do Mochileiro', authors: ['Douglas Adams'], format: 'epub' }, { id: 'b', title: 'O Guia', authors: ['Douglas Adams'], format: 'epub' }]);
  assert.equal(findOwned(parseRelease('O Guia do Mochileiro das Galáxias - Douglas Adams.epub'), short)?.id, 'a', '"O Guia" é curto demais para valer como começo');
  // Título cortado de uma palavra só: vale a palavra inteira do título, não um pedaço dela
  const long = [{ id: 'a', title: 'Otorrinolaringologistasdomundo', authors: [], format: 'epub' }, { id: 'b', title: 'Otorrinolaringologistas Unidos', authors: [], format: 'epub' }];
  assert.equal(findOwned(parseRelease('Otorrinolaringologistas - Fulano de Tal.epub'), indexWorks(long))?.id, 'b');
  assert.equal(findOwned(parseRelease('Otorrinolaringologistas - Fulano de Tal.epub'), indexWorks(long.slice(0, 1))), null);
  // Dois títulos servem: ganha o igual; entre iguais, o que entrou primeiro no acervo
  const twins = indexWorks([{ id: 'x', title: 'A Volta ao Mundo em Oitenta Dias Ilustrada', authors: [], format: 'pdf' }, { id: 'y', title: 'A Volta ao Mundo em Oitenta Dias', authors: [], format: 'epub' }, { id: 'z', title: 'A Volta ao Mundo em Oitenta Dias', authors: [], format: 'mobi' }]);
  assert.equal(findOwned(parseRelease('A Volta ao Mundo em Oitenta Dias - Júlio Verne.epub'), twins)?.id, 'y');
  assert.equal(findOwned(parseRelease('A Volta ao Mundo em Oitenta - Júlio Verne.epub'), twins)?.id, 'x', 'cortado: o primeiro título que começa assim');
});

// ── Fontes ───────────────────────────────────────────────────────────────

test('Prowlarr: uma busca por site só na categoria de livros dele, com a capa quando vem', async () => {
  const fake = await startFake({ dir: tmpDir('alx-dl-') });
  try {
    const pw = new Prowlarr(() => ({ url: fake.base, key: 'demo' }));
    const targets = onePerSite(bookTargets(await pw.indexers()));
    assert.deepEqual(targets.map((t) => [t.site, t.categories]).sort(), [['amigosshare', [100058]], ['bjshare', [100010]], ['capybarabr', [100011]]], 'HQs e audiolivros ficam de fora; BJ-Share duplicado conta uma vez');
    const amigos = targets.find((t) => t.site === 'amigosshare');
    const list = await pw.latest({ indexerIds: [amigos.id], categories: amigos.categories });
    assert.equal(list.length, 100);
    assert.match(list[0].poster, /^https:\/\/amigos-share\.club\//);
    assert.ok(!/SEGREDO|signature/.test(list[0].guid), 'o código guardado não leva a assinatura do link');
    assert.equal((await pw.latest({ indexerIds: [amigos.id], categories: amigos.categories, offset: 100 })).length, 0, 'o Prowlarr não pagina');
    const tolkien = await pw.search('tolkien', { indexerIds: [targets.find((t) => t.site === 'bjshare').id], categories: [100010] });
    assert.deepEqual(tolkien.map((r) => r.title).sort(), ['Em Busca de Tolkien_ Uma Odisse - Erico Borgo.epub', 'O Senhor dos Aneis_ A Sociedade - J.R.R. Tolkien.epub']);
    assert.deepEqual(await pw.siteKeys(), { amigosshare: 'demo', capybarabr: 'demo' }, 'as chaves dos sites com API vêm do Prowlarr; o cookie do BJ-Share nunca');
    const bad = new Prowlarr(() => ({ url: fake.base, key: 'errada' }));
    await assert.rejects(() => bad.test(), /recusou a chave/);
  } finally { await fake.close(); }
});

test('código de um resultado nunca guarda a chave pessoal', () => {
  assert.equal(cleanGuid('https://capybarabr.com/torrent/download/107730.abcdef0123456789abcdef0123456789'), 'https://capybarabr.com/torrents/107730');
  assert.equal(cleanGuid('https://amigos-share.club/api/v1/torrents/77808/download/354?signature=0123456789abcdef0123456789abcdef'), 'https://amigos-share.club/torrents/77808', 'sem a assinatura nem o número da conta; igual ao código do site direto');
  assert.equal(cleanGuid('https://bj-share.info/torrents.php?action=download&id=824262&source=browse&authkey=abc&torrent_pass=def'), 'https://bj-share.info/torrents.php?action=download&id=824262&source=browse');
});

test('CapybaraBR direto: páginas de verdade, só e-books ao navegar, audiolivro fora na busca', async () => {
  const fake = await startFake({ dir: tmpDir('alx-dl-') });
  try {
    const cb = new Capybara(() => 'demo', { base: `${fake.base}/capy` });
    const p1 = await cb.page({});
    assert.equal(p1.results.length, 100);
    assert.equal(p1.hasNext, true);
    assert.ok(p1.results.every((r) => !r.audio), 'sem audiolivros');
    assert.ok(p1.filtered, 'aprendeu os códigos dos formatos e pediu só e-books');
    assert.equal(p1.results[0].format, 'epub');
    const p2 = await cb.page({ page: 2 });
    assert.equal(p2.page, 2);
    assert.notEqual(p2.results[0].guid, p1.results[0].guid);
    const p3 = await cb.page({ page: 3 });
    assert.equal(p3.hasNext, false, 'a última página diz que acabou');
    const found = await cb.page({ name: 'trabalhadores' });
    assert.equal(found.results.length, 0, 'na busca o audiolivro vem do site e sai aqui');
    const buf = await cb.torrent(p1.results[0]);
    assert.equal(buf[0], 0x64, 'o .torrent veio pelo link do próprio site');
    assert.ok(!JSON.stringify(p1).includes('SEGREDO'), 'o link com a chave não sai do módulo');
    await assert.rejects(() => new Capybara(() => 'errada', { base: `${fake.base}/capy` }).test(), /recusou a chave/);
  } finally { await fake.close(); }
});

test('Amigos Share direto: páginas; se o site ignorar o número da página, fica só a primeira', async () => {
  const fake = await startFake({ dir: tmpDir('alx-dl-') });
  try {
    const am = new Amigos(() => 'demo', { base: `${fake.base}/amigos` });
    const p1 = await am.page({});
    assert.equal(p1.results.length, 100);
    assert.equal(p1.hasNext, true);
    assert.match(p1.results[0].poster, /^https:/);
    const p3 = await am.page({ page: 3 });
    assert.equal(p3.results.length, 60);
    assert.equal(p3.hasNext, false);
    assert.equal((await am.torrent(p1.results[0]))[0], 0x64);
    assert.ok(!JSON.stringify(p1).includes('SEGREDO'));
    // Um site que devolve sempre a primeira página
    fake.state.amigosNoPaging = true;
    const am2 = new Amigos(() => 'demo', { base: `${fake.base}/amigos` });
    assert.equal((await am2.page({})).results.length, 100);
    const again = await am2.page({ page: 2 });
    assert.deepEqual([again.results.length, again.hasNext, again.noPaging], [0, false, true]);
    assert.equal((await am2.page({ page: 3 })).noPaging, true, 'não pergunta de novo');
  } finally { await fake.close(); }
});

// ── Do download ao acervo ────────────────────────────────────────────────

async function setup({ speedMs = 150, upload } = {}) {
  const dir = tmpDir('alx-dl-');
  const local = path.join(dir, 'baixados');
  const fake = await startFake({ dir: local, speedMs });
  const pw = new Prowlarr(() => ({ url: fake.base, key: 'demo' }));
  const tr = new Transmission(() => ({ url: fake.base }));
  const up = { state: 'importing', works: 0 };
  const downloads = new Downloads({ dir, transmission: tr, prowlarr: pw, getSettings: () => ({ localDir: local, seedGoals: {} }), uploadState: upload || (() => ({ ...up })) });
  const first = async (site = 'amigosshare') => { const t = onePerSite(bookTargets(await pw.indexers())).find((x) => x.site === site); return (await pw.latest({ indexerIds: [t.id], categories: t.categories }))[0]; };
  return { dir, local, fake, pw, tr, downloads, up, first, close: async () => { downloads.stop(); await fake.close(); } };
}

test('baixar: vai para o Transmission com a etiqueta, termina, o arquivo aparece e fica pronto para a importação', async () => {
  const s = await setup();
  try {
    const rel = await s.first();
    const ready = [];
    s.downloads.on('ready', (r) => ready.push(r.id));
    const { item, duplicate } = await s.downloads.grab(rel);
    assert.equal(duplicate, false);
    assert.equal(item.state, 'downloading');
    assert.deepEqual([...s.fake.state.torrents.values()][0].labels, ['alexandria']);
    assert.equal((await s.downloads.grab(rel)).duplicate, true, 'o mesmo resultado não baixa duas vezes');
    await sleep(250);
    await s.downloads.poll();
    assert.equal(item.state, 'downloaded');
    assert.equal(item.pathError, '');
    assert.ok(fs.existsSync(item.localPath), 'o arquivo baixado está acessível pelo caminho deste computador');
    assert.deepEqual(ready, [item.id]);
    // É um EPUB de verdade: a importação consegue ler
    assert.ok((await archive.listEntries(item.localPath, 'cbz')).some((e) => e.name === 'META-INF/container.xml'));
    // A lista sobrevive a fechar e abrir o app
    s.downloads.save();
    const again = new Downloads({ dir: s.dir, transmission: s.tr, prowlarr: s.pw, getSettings: () => ({ localDir: s.local }), uploadState: () => ({ state: 'none', works: 0 }) });
    assert.equal(again.get(item.id).state, 'downloaded');
    assert.deepEqual(again.waiting().map((r) => r.id), [item.id]);
    // Fechou com o download na tela Importar (esperando uma escolha): ao abrir, ele volta para a importação
    s.downloads.importing(item.id);
    s.downloads.imported(item.id);
    assert.equal(item.state, 'importing');
    s.downloads.save();
    const reopened = new Downloads({ dir: s.dir, transmission: s.tr, prowlarr: s.pw, getSettings: () => ({ localDir: s.local }), uploadState: () => ({ state: 'none', works: 0 }) });
    assert.deepEqual(reopened.waiting().map((r) => r.id), [item.id]);
  } finally { await s.close(); }
});

test('do download ao acervo: importação → fila de envio → semeando, e "nada entrou" quando era repetido', async () => {
  const s = await setup();
  try {
    const { item } = await s.downloads.grab(await s.first());
    await sleep(250);
    await s.downloads.poll();
    s.downloads.importing(item.id);
    assert.equal(item.state, 'importing');
    await s.downloads.poll();
    assert.equal(item.state, 'importing', 'enquanto a importação tem o arquivo, fica nela');
    Object.assign(s.up, { state: 'pending', works: 1, title: 'As bactérias que nos curam', ids: ['w1'] });
    s.downloads.relink();
    assert.deepEqual([item.state, item.works, item.workTitle, item.workIds], ['uploading', 1, 'As bactérias que nos curam', ['w1']]);
    Object.assign(s.up, { state: 'attention' });
    s.downloads.relink();
    assert.match(item.attention, /erro ou parados/);
    Object.assign(s.up, { state: 'done' });
    s.downloads.relink();
    assert.equal(item.state, 'sent');
    assert.equal(s.downloads.publicItem(item).seed.goalDays, 7, 'meta padrão de 7 dias');

    // Outro: reconhecido como repetido na importação (nenhuma obra nova)
    const other = (await s.downloads.grab(await s.first('bjshare'))).item;
    await sleep(250);
    await s.downloads.poll();
    s.downloads.importing(other.id);
    Object.assign(s.up, { state: 'none', works: 0, title: '', ids: [] });
    s.downloads.imported(other.id);
    assert.deepEqual([other.state, other.works], ['sent', 0]);
    // O acervo diz depois que a obra existe (o envio veio depois da conferência): o download é corrigido
    Object.assign(s.up, { state: 'done', works: 1, title: 'Lacerda', ids: ['w2'] });
    s.downloads.relink();
    assert.deepEqual([other.state, other.works, other.workTitle], ['sent', 1, 'Lacerda']);
    Object.assign(s.up, { state: 'none', works: 0, title: '', ids: [] });
    other.works = 0;
    assert.equal(s.downloads.reimport(other.id), true, '"Importar de novo" devolve para a importação');
    assert.equal(other.state, 'downloaded');
  } finally { await s.close(); }
});

test('excluir: bloqueia enquanto importa ou envia, avisa da meta e de quem semeia sozinho, e só apaga o que é do Admin', async () => {
  const s = await setup();
  try {
    const { item } = await s.downloads.grab(await s.first());
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'blocked', 'na importação (ainda nem terminou de ler)');
    Object.assign(s.up, { state: 'none' });
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'downloading');
    await sleep(250);
    await s.downloads.poll();
    Object.assign(s.up, { state: 'pending', works: 1 });
    const blocked = await s.downloads.removeCheck(item.id);
    assert.equal(blocked.level, 'blocked');
    assert.match(blocked.reason, /ainda está subindo/);
    Object.assign(s.up, { state: 'none', works: 0 });
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'notSaved');
    Object.assign(s.up, { state: 'done', works: 1 });
    s.downloads.importing(item.id);
    s.downloads.imported(item.id);
    assert.equal(item.state, 'sent');
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'alone', 'o Amigos Share de mentira diz que só há 1 enviando: você');
    [...s.fake.state.torrents.values()][0].seeders = 5;
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'goal', 'faltam os 7 dias');
    assert.deepEqual(await s.downloads.remove(item.id, 'ok').then((r) => [r.changed, r.check.level]), [true, 'goal'], 'confirmou "pode excluir", mas a situação é outra: não exclui');
    assert.ok(fs.existsSync(item.localPath));
    s.fake.state.seedBoost = 8 * 86400;
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'ok', 'meta cumprida');
    // Sem a etiqueta do Admin, não apaga
    [...s.fake.state.torrents.values()][0].labels = [];
    assert.match((await s.downloads.removeCheck(item.id)).reason, /etiqueta "alexandria"/);
    [...s.fake.state.torrents.values()][0].labels = ['alexandria'];
    const local = item.localPath;
    const r = await s.downloads.remove(item.id, 'ok');
    assert.equal(r.removed, true);
    assert.equal(item.state, 'cleared');
    assert.equal(fs.existsSync(local), false, 'o Transmission apagou o arquivo');
    assert.equal(s.fake.state.torrents.size, 0);
  } finally { await s.close(); }
});

test('excluir quando outro torrent usa os mesmos arquivos: sai só o torrent e o arquivo fica para o outro', async () => {
  const s = await setup();
  try {
    const { item } = await s.downloads.grab(await s.first());
    await sleep(250);
    await s.downloads.poll();
    Object.assign(s.up, { state: 'done', works: 1 });
    s.downloads.importing(item.id);
    s.downloads.imported(item.id);
    const mine = [...s.fake.state.torrents.values()][0];
    mine.seeders = 5;
    s.fake.state.seedBoost = 8 * 86400;
    assert.deepEqual(await s.downloads.removeCheck(item.id).then((c) => [c.level, c.shared]), ['ok', null]);

    // O mesmo livro baixado de outro site: outro torrent, os mesmos arquivos
    const twin = { ...mine, id: 901, hashString: 'a'.repeat(40), labels: [] };
    s.fake.state.torrents.set(twin.id, twin);
    const check = await s.downloads.removeCheck(item.id);
    assert.deepEqual([check.level, check.shared], ['ok', { name: mine.name, count: 1 }], 'não bloqueia mais: avisa que os arquivos ficam');

    // Um torrent que usa só uma parte da pasta deste: tirar este deixaria o resto sem dono
    const inner = { ...mine, id: 902, hashString: 'b'.repeat(40), name: `${mine.name}/capitulo.pdf` };
    s.fake.state.torrents.set(inner.id, inner);
    const part = await s.downloads.removeCheck(item.id);
    assert.equal(part.level, 'blocked');
    assert.match(part.reason, /só uma parte/);
    s.fake.state.torrents.delete(inner.id);

    const local = item.localPath;
    const r = await s.downloads.remove(item.id, 'ok');
    assert.deepEqual([r.removed, r.kept, r.size, r.localPath], [true, mine.name, 0, '']);
    assert.equal(item.state, 'cleared');
    assert.ok(fs.existsSync(local), 'o arquivo ficou para o outro torrent');
    assert.deepEqual([...s.fake.state.torrents.keys()], [901], 'só o torrent do Admin saiu');
  } finally { await s.close(); }
});

test('servidor sem espaço ou fora do ar: não manda baixar e diz por quê', async () => {
  const s = await setup();
  try {
    const rel = await s.first();
    s.fake.state.freeSpace = 1024 ** 3; // menos que a folga de 2 GB
    await assert.rejects(() => s.downloads.grab(rel), (err) => err.code === 'NO_SPACE' && /Não há espaço no servidor/.test(err.message));
    assert.equal(s.fake.state.torrents.size, 0);
    s.fake.state.freeSpace = 400 * 1024 ** 3;
    s.fake.state.down.add('transmission');
    await assert.rejects(() => s.downloads.grab(rel), /Sem conexão com o Transmission/);
    assert.equal(s.downloads.publicStatus().online, false);
  } finally { await s.close(); }
});

// ── Peças pequenas ───────────────────────────────────────────────────────

test('semeio: meta por site, contagem e torrent apagado no site', () => {
  assert.equal(siteKey('Amigos Share Club'), 'amigosshare');
  assert.equal(siteKey('BJ-Share (tags)'), 'bjshare');
  assert.equal(siteKey('', 'tracker.capybarabr.com'), 'capybarabr');
  const d = seedInfo({ indexer: 'Amigos Share Club', seedingSec: 3 * 86400, seeding: true, others: 2 }, {});
  assert.deepEqual([d.goalDays, d.leftSec, d.reached, d.running, d.others], [7, 4 * 86400, false, true, 2]);
  assert.equal(seedInfo({ indexer: 'BJ-Share', seedingSec: 86400 }, { bjshare: 1 }).reached, true, 'a sua meta para o site vale');
  assert.equal(seedInfo({ indexer: 'BJ-Share', seedingSec: 0 }, { bjshare: 0 }).reached, true, '0 = sem meta');
  assert.equal(seedInfo({ indexer: 'BJ-Share', error: 'Unregistered torrent' }, {}).gone, true);
});

test('caminho dentro da pasta do download (rede, maiúsculas, vizinhos com nome parecido)', () => {
  assert.equal(isUnder('\\\\srv\\HD01\\download\\complete\\Livro.epub', '\\\\srv\\hd01\\download\\complete\\livro.epub'), true);
  assert.equal(isUnder('C:\\baixados\\Pack\\a.epub', 'C:\\baixados\\Pack'), true);
  assert.equal(isUnder('C:\\baixados\\Pack 2\\a.epub', 'C:\\baixados\\Pack'), false);
  assert.equal(isUnder('C:\\baixados\\a.epub', ''), false);
});

test('capa pela internet: guarda só o endereço, não pergunta duas vezes e não aceita livro de outro título', async () => {
  const dir = tmpDir('alx-dl-');
  let calls = 0;
  const lookup = async (q) => { calls++; return { results: q.title === 'Lacerda' ? [{ title: 'Outro livro', coverUrl: 'https://x/errado.jpg' }, { title: 'Lacerda: uma biografia', coverUrl: 'https://x/lacerda.jpg' }] : [], errors: [] }; };
  const cf = new CoverFinder({ file: path.join(dir, 'capas.json'), lookup });
  assert.equal(cf.cached('Lacerda', 'Mário Magalhães'), '');
  assert.equal(await cf.find('Lacerda', 'Mário Magalhães'), 'https://x/lacerda.jpg');
  assert.equal(await cf.find('Lacerda', 'Mário Magalhães'), 'https://x/lacerda.jpg');
  assert.equal(await cf.find('Livro que ninguém tem', ''), '');
  assert.equal(await cf.find('Livro que ninguém tem', ''), '');
  assert.equal(calls, 2, 'cada livro é procurado uma vez');
  assert.equal(cf.cached('lacerda', 'MARIO MAGALHAES'), 'https://x/lacerda.jpg');
  // Uma base recusou (limite diário do Google Books): nada fica anotado como "não achei" e ele para de perguntar por um tempo
  let asked = 0;
  const off = new CoverFinder({ file: path.join(dir, 'capas2.json'), lookup: async () => { asked++; return { results: [], errors: ['Google Books: HTTP 429'] }; } });
  assert.equal(await off.find('Dom Casmurro', ''), '');
  assert.equal(off.map.size, 0);
  assert.equal(await off.find('Memórias Póstumas', ''), '');
  assert.equal(asked, 1, 'em pausa: não gasta mais pedidos');
  // "Não achei" antigo, gravado quando uma base estava fora, não vale mais
  fs.writeFileSync(path.join(dir, 'capas3.json'), JSON.stringify({ 'lacerda|mario magalhaes': { u: '', t: Date.now() }, 'o hobbit|tolkien': { u: 'https://x/h.jpg', t: 1 } }));
  assert.deepEqual([...new CoverFinder({ file: path.join(dir, 'capas3.json'), lookup }).map.keys()], ['o hobbit|tolkien']);
});

// ── Revistas e HQs ───────────────────────────────────────────────────────

test('tipos: cada site é procurado na categoria certa de livros, revistas ou HQs (e nunca na de HQs adultas)', async () => {
  const fake = await startFake({ dir: tmpDir('alx-dl-') });
  try {
    const pw = new Prowlarr(() => ({ url: fake.base, key: 'demo' }));
    const ix = await pw.indexers();
    const cats = (kind) => Object.fromEntries(onePerSite(bookTargets(ix, kind)).map((t) => [t.site, t.categories]));
    assert.deepEqual(cats('book'), { amigosshare: [100058], bjshare: [100010], capybarabr: [100011] });
    assert.deepEqual(cats('magazine'), { amigosshare: [100062], bjshare: [100009], capybarabr: [100013] });
    assert.deepEqual(cats('comic'), { amigosshare: [100020, 100057], bjshare: [100012], capybarabr: [100010] }, 'HQs e Mangás; "HQs Adultas" fica de fora');
    const bj = onePerSite(bookTargets(ix, 'comic')).find((t) => t.site === 'bjshare');
    assert.deepEqual((await pw.latest({ indexerIds: [bj.id], categories: bj.categories })).map((r) => r.title).sort(), ['Tex 012 (1975) [CRG].cbr', 'Watchmen (Edição Definitiva).cbr']);
    // Direto nos sites, com páginas
    const cb = new Capybara(() => 'demo', { base: `${fake.base}/capy` });
    assert.deepEqual((await cb.page({ kind: 'comic' })).results.map((r) => r.title).sort(), ['Batman #001 (2016).cbr', 'Sandman Vol. 1.cbr']);
    assert.deepEqual((await cb.page({ kind: 'magazine' })).results.map((r) => r.title), ['Superinteressante 05-2025.pdf']);
    assert.equal((await cb.page({ kind: 'book' })).results.length, 100, 'os livros continuam vindo');
    const am = new Amigos(() => 'demo', { base: `${fake.base}/amigos` });
    assert.equal((await am.page({ kind: 'comic' })).results.length, 3);
    assert.deepEqual((await am.page({ kind: 'magazine' })).results.map((r) => r.title), ['Mundo Estranho 201.pdf']);
  } finally { await fake.close(); }
});

test('HQs e revistas: "já tenho" pela série e número, sem confundir números parecidos', () => {
  const { issueKey, parseIssue } = require('../src/main/downloads/release-title');
  const { findOwnedIssue } = require('../src/main/downloads/owned');
  assert.equal(issueKey('Tex.012_(1975)_[CRG].cbr'), 'tex 12');
  assert.equal(issueKey('Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz'), 'patrulha estelar 4');
  assert.deepEqual([parseIssue('Batman #001 (2016) [CRG].cbr').title, parseIssue('Batman #001 (2016) [CRG].cbr').format, parseIssue('Batman #001 (2016) [CRG].cbr').year], ['Batman #001 (2016)', 'cbr', 2016]);
  const idx = indexWorks([
    { id: 'a', kind: 'comic', title: 'Tex', series: 'Tex', number: '12', format: 'cbr', sourceName: 'Tex 012.cbr' },
    { id: 'b', kind: 'magazine', title: 'Veja', series: 'Veja', number: '2912', format: 'pdf' },
    { id: 'c', kind: 'book', title: 'Tex Willer', authors: ['G. L. Bonelli'], format: 'epub' },
  ]);
  assert.equal(findOwnedIssue('Tex.012_(1975)_[CRG].cbr', idx)?.id, 'a');
  assert.equal(findOwnedIssue('Tex nº 12', idx)?.id, 'a');
  assert.equal(findOwnedIssue('Tex 120 (1980).cbr', idx), null, 'o 120 não é o 12');
  assert.equal(findOwnedIssue('Veja - Edição 2912 (2026)', idx)?.id, 'b');
  assert.equal(findOwnedIssue('Tex Willer', idx), null, 'livro não entra na comparação de HQs');
});

test('fontes do Telegram: gibi e revista em PDF são reconhecidos pela série e número, como os cbz e cbr', () => {
  const { fileProbe, findOwnedFile } = require('../src/main/downloads/owned');
  const idx = indexWorks([
    { id: 'm', kind: 'comic', title: '®️ Mônica  DEZ', series: '®️ Mônica  DEZ', number: '14', format: 'pdf', sourceName: '®️ Mônica ed.14 DEZ 2026.pdf', file: { name: '®️ Mônica DEZ nº 014 (2026).pdf' } },
    { id: 'a', kind: 'comic', title: 'Tex', series: 'Tex', number: '12', format: 'cbr', sourceName: 'Tex 012.cbr' },
    { id: 'v', kind: 'magazine', title: 'Veja', series: 'Veja', number: '2912', format: 'pdf' },
    { id: 'c', kind: 'book', title: 'Tex Willer', authors: ['G. L. Bonelli'], format: 'epub' },
    { id: 'd', kind: 'book', title: 'Dom Casmurro', authors: ['Machado de Assis'], format: 'epub' },
  ]);
  const has = (name) => findOwnedFile(fileProbe(name), idx)?.id || null;
  assert.equal(has('®️ Mônica ed.14 DEZ 2026.pdf'), 'm', 'o mesmo nome com que a obra entrou no acervo');
  assert.equal(has('®️ Mônica DEZ nº 014 (2026).pdf'), 'm', 'o nome do arquivo no canal');
  assert.equal(has('®️ Mônica ed.15 JAN 2027.pdf'), null, 'outra edição');
  assert.equal(has('®️ Turma da Mônica ed.14 DEZ 2026.pdf'), null, 'outra revista com o mesmo número');
  assert.equal(has('Veja - Edição 2912 (2026).pdf'), 'v');
  assert.equal(has('Tex.012_(1975)_[CRG].cbr'), 'a', 'cbr continua como antes');
  assert.equal(has('Tex 012.epub'), 'a', 'qualquer extensão');
  assert.equal(has('Tex 120.pdf'), null, 'o 120 não é o 12');
  assert.equal(has('Dom Casmurro - Machado de Assis.pdf'), 'd', 'livro continua pelo título e autor');
  assert.equal(has('Tex Willer.pdf'), 'c', 'livro pelo título inteiro, como antes: não vira o gibi "Tex"');
  // O que fica guardado por nome: a primeira linha é a chave de HQ
  assert.deepEqual(fileProbe('®️ Mônica ed.14 DEZ 2026.pdf'), ['monica 14 dez 2026', 'monica ed 14 dez']);
});

test('fontes do Telegram: nome diferente, mesmo formato e mesmo tamanho byte a byte é o mesmo arquivo, só de 5 MB para cima', () => {
  const { fileProbe, findOwnedFile, findOwnedSize, SAME_SIZE_MIN } = require('../src/main/downloads/owned');
  assert.equal(SAME_SIZE_MIN, 5 * 1024 * 1024);
  const idx = indexWorks([
    { id: 'n', kind: 'comic', title: 'Ambhd Natal', series: 'Ambhd Natal', number: '1', format: 'cbz', sourceName: 'AMBHD NATAL #01.cbz', file: { name: 'Ambhd Natal nº 001.cbz', size: 886312659 } },
    { id: 'g', kind: 'book', title: 'O gene: Uma história íntima', authors: ['Siddhartha Mukherjee'], format: 'epub', file: { size: 6000000 }, alternates: [{ format: 'pdf', size: 31000000 }] },
    { id: 'p', kind: 'book', title: 'O Saci', authors: ['Monteiro Lobato'], format: 'epub', file: { size: 167000 } },
    { id: 'x', kind: 'book', title: 'Sem formato', file: { size: 9000000 } },
  ]);
  const name = 'As Mais Belas Histórias de Natal n° 1 - Walt Disney.cbz';
  const has = (n, size) => findOwnedSize(n, size, idx)?.id || null;
  assert.equal(findOwnedFile(fileProbe(name), idx), null, 'pelo nome não há como saber');
  assert.equal(has(name, 886312659), 'n');
  assert.equal(has(name, 886312660), null, 'um byte de diferença já é outro arquivo');
  assert.equal(has('As Mais Belas Histórias de Natal n° 1 - Walt Disney.cbr', 886312659), null, 'outro formato');
  assert.equal(has('Mukherjee - O Gene.EPUB', 6000000), 'g', 'a extensão em maiúsculas');
  assert.equal(has('Mukherjee - O Gene.pdf', 31000000), 'g', 'o tamanho de um formato extra da obra');
  assert.equal(has('Distancia de Resgate - Samanta Schweblin.epub', 167000), null, 'arquivo pequeno: tamanho igual por acaso é comum');
  assert.equal(has('Qualquer.epub', SAME_SIZE_MIN - 1), null);
  assert.equal(has('sem extensão', 886312659), null);
  assert.equal(has(name, 0), null);
  assert.equal(has('Qualquer.epub', 9000000), null, 'obra sem formato guardado não entra');
  assert.equal(findOwnedSize(name, 886312659, indexWorks([])), null);
});

test('fontes do Telegram: o arquivo que entrou no acervo com este nome e este tamanho é o mesmo arquivo, mesmo pequeno, de título curto ou com a extensão trocada', () => {
  const { fileProbe, findOwnedFile, findOwnedSize } = require('../src/main/downloads/owned');
  const idx = indexWorks([
    // Os dois casos reais: título de uma palavra só (pelo nome não convence) e 2,5 MB (pelo tamanho sozinho também não)
    { id: 'amigo', kind: 'comic', title: 'Amigo', format: 'pdf', sourceName: 'Amigo.pdf', file: { name: 'Amigo.pdf', size: 2600336 } },
    // …e um ".cbr" que por dentro é 7z: no acervo o formato é o de verdade (CB7)
    { id: 'maze', kind: 'comic', title: 'Mazebook', format: 'cb7', sourceName: 'Mazebook.cbr', file: { name: 'Mazebook.cb7', size: 26849677 } },
    // Um volume que veio como .rar (no acervo, CBR) e o formato extra de uma obra
    { id: 'vol', kind: 'manga', title: 'Kanojo', format: 'cbr', sourceName: 'Kanojo - Volume 01.rar', file: { size: 61000000 }, alternates: [{ format: 'pdf', size: 900000, sourceName: 'Kanojo.pdf' }] },
  ]);
  const has = (n, size) => findOwnedSize(n, size, idx)?.id || null;
  assert.equal(findOwnedFile(fileProbe('Amigo.pdf'), idx), null, 'só pelo nome, uma palavra não convence');
  assert.equal(has('Amigo.pdf', 2600336), 'amigo');
  assert.equal(has('AMIGO.PDF', 2600336), 'amigo', 'maiúsculas não mudam o nome');
  assert.equal(has('Amigo.pdf', 2600337), null, 'outro tamanho é outro arquivo');
  assert.equal(has('Amiga.pdf', 2600336), null, 'arquivo pequeno com outro nome: tamanho igual por acaso não vale');
  assert.equal(has('Mazebook.cbr', 26849677), 'maze', 'o nome com que entrou, mesmo com a extensão que não é a do formato');
  assert.equal(has('Kanojo - Volume 01.rar', 61000000), 'vol');
  assert.equal(has('Outro nome do mesmo volume.rar', 61000000), 'vol', '.rar vale por CBR quando o tamanho é igual (de 5 MB para cima)');
  assert.equal(has('Outro nome.zip', 61000000), null, '.zip é CBZ: outro formato');
  assert.equal(has('Kanojo.pdf', 900000), 'vol', 'o formato extra, pelo nome com que entrou');
});

test('fontes do Telegram: HQ do acervo só vale pelo nome igual (série e número) ou pelo mesmo arquivo; título parecido é regra de livro', () => {
  const { fileProbe, findOwnedFile, isComicName } = require('../src/main/downloads/owned');
  // Como no acervo de verdade: HQs com o título curto ou genérico, ao lado de livros
  const idx = indexWorks([
    { id: 'abril', kind: 'comic', title: 'Editora Abril', format: 'cbr', sourceName: 'O Fantástico Jaspion nº 2 - Editora Abril.cbr', file: { size: 60000000 } },
    { id: 'patinhas', kind: 'comic', title: 'Tio Patinhas', series: 'Tio Patinhas', number: '600', format: 'cbr', sourceName: 'Tio Patinhas (Abril) 600.cbr', file: { size: 30000000 } },
    { id: 'fuga', kind: 'book', title: 'A Fuga', authors: ['Anne Cassidy'], format: 'epub', file: { size: 400000 } },
    { id: 'hobbit', kind: 'book', title: 'O Hobbit', authors: ['J. R. R. Tolkien'], format: 'epub', file: { size: 900000 } },
  ]);
  const has = (name) => findOwnedFile(fileProbe(name), idx, { comic: isComicName(name) })?.id || null;
  // O que antes aparecia como "No acervo" sem ser
  assert.equal(has('O Pica Pau n° 80 - Editora Abril.CBR'), null, 'o nome da editora não é o título de uma obra');
  assert.equal(has('Os Jetsons n° 8 - Editora Abril.cbr'), null);
  assert.equal(has('Tio Patinhas 35 (Culturama).cbr'), null, 'outro número da mesma série é outra obra');
  assert.equal(has('A Fuga.cbr'), null, 'HQ compactada não é comparada com os livros');
  assert.equal(has('A Fuga (2019).zip'), null);
  // O que continua sendo reconhecido
  assert.equal(has('Tio Patinhas (Abril) 600.cbr'), 'patinhas', 'o mesmo nome (série e número)');
  assert.equal(has('Tio.Patinhas.600.cbz'), 'patinhas');
  assert.equal(has('O Fantástico Jaspion nº 2 - Editora Abril.pdf'), 'abril', 'o nome com que a obra entrou, em outro formato');
  assert.equal(has('J. R. R. Tolkien - O Hobbit.pdf'), 'hobbit', 'livro: título e autor, em qualquer ordem');
  assert.equal(has('A Fuga - Anne Cassidy.epub'), 'fuga');
  assert.deepEqual(['a.cbz', 'a.CBR', 'a.rar', 'a.zip', 'a.7z', 'a.pdf', 'a.epub', 'sem extensão'].map(isComicName), [true, true, true, true, true, false, false, false]);
});

// ── Destino: desktop, Zima ou os dois ────────────────────────────────────

test('Zima: só grava numa biblioteca com a marca, copia sem deixar arquivo pela metade e diz por que não deu', async () => {
  const { ZimaInbox } = require('../src/main/downloads/zima');
  const root = tmpDir('alx-zima-');
  const lib = path.join(root, 'Alexandria');
  const inbox = path.join(lib, 'entrada');
  fs.mkdirSync(inbox, { recursive: true });
  const src = path.join(root, 'baixados');
  fs.mkdirSync(path.join(src, 'Pack'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Livro.epub'), 'conteudo do livro');
  fs.writeFileSync(path.join(src, 'Pack', 'a.cbr'), 'a');
  fs.writeFileSync(path.join(src, 'Pack', 'b.cbr'), 'bb');
  fs.mkdirSync(path.join(src, 'Pack', '2015'));
  fs.writeFileSync(path.join(src, 'Pack', '2015', 'c.pdf'), 'ccc');
  let dir = '';
  const z = new ZimaInbox(() => dir, { timeoutMs: 1500 });
  assert.deepEqual([(await z.check()).configured, (await z.check()).online], [false, false], 'sem pasta anotada');
  dir = path.join(root, 'nao-existe', 'entrada');
  assert.match((await z.check()).reason, /não respondeu|não existe mais/);
  dir = inbox;
  // A pasta existe, mas sem a marca: é o HD desmontado. Nada é gravado.
  const noMark = await z.check();
  assert.equal(noMark.online, false);
  assert.match(noMark.reason, /marca da biblioteca/);
  await assert.rejects(() => z.deliver(path.join(src, 'Livro.epub'), { id: 'd1' }), /marca da biblioteca/);
  assert.deepEqual(fs.readdirSync(inbox), []);
  // Com a marca: liga
  fs.writeFileSync(path.join(lib, '.alexandria-volume'), '{}');
  const ok = await z.check();
  assert.equal(ok.online, true);
  assert.ok(ok.free === null || ok.free > 0);
  assert.deepEqual(await z.deliver(path.join(src, 'Livro.epub'), { id: 'd1' }), { name: 'Livro.epub', already: false });
  assert.equal(fs.readFileSync(path.join(inbox, 'Livro.epub'), 'utf8'), 'conteudo do livro');
  assert.equal(fs.readFileSync(path.join(src, 'Livro.epub'), 'utf8'), 'conteudo do livro', 'o original fica onde está (continua semeando)');
  assert.deepEqual(fs.readdirSync(path.join(lib, '.tmp')), [], 'a pasta de trabalho some');
  // De novo o mesmo: já está lá
  assert.equal((await z.deliver(path.join(src, 'Livro.epub'), { id: 'd1' })).already, true);
  // Outro arquivo com o mesmo nome e outro tamanho: não sobrescreve
  fs.writeFileSync(path.join(inbox, 'Livro.epub'), 'outro');
  assert.equal((await z.deliver(path.join(src, 'Livro.epub'), { id: 'd1' })).name, 'Livro (2).epub');
  assert.equal(fs.readFileSync(path.join(inbox, 'Livro.epub'), 'utf8'), 'outro');
  // Uma pasta inteira
  assert.equal((await z.deliver(path.join(src, 'Pack'), { id: 'd2' })).name, 'Pack');
  assert.deepEqual(fs.readdirSync(path.join(inbox, 'Pack')).sort(), ['2015', 'a.cbr', 'b.cbr']);
  assert.equal(fs.readFileSync(path.join(inbox, 'Pack', '2015', 'c.pdf'), 'utf8'), 'ccc', 'as subpastas vão junto');
  await assert.rejects(() => z.deliver(path.join(src, 'sumiu.epub'), { id: 'd3' }), /não está acessível/);
  // Procurar pela marca (como nos discos compartilhados do servidor)
  assert.deepEqual(await z.find('x', []), []);
});

test('destino: só Zima não passa pela importação; mudar o destino depois; excluir avisa se ainda não foi para o Zima', async () => {
  const s = await setup({ upload: () => ({ state: 'none', works: 0 }) });
  try {
    const rel = await s.first();
    const { item } = await s.downloads.grab(rel, { target: 'zima' });
    assert.deepEqual([item.target, item.zima.state], ['zima', 'pending']);
    assert.deepEqual(s.downloads.zimaPending(), [], 'ainda baixando: nada para copiar');
    await sleep(250);
    await s.downloads.poll();
    assert.equal(item.state, 'downloaded');
    s.downloads.skipImport(item.id);
    assert.equal(item.state, 'sent', 'vai direto para "semeando", sem importação');
    assert.deepEqual(s.downloads.zimaPending().map((r) => r.id), [item.id]);
    // Ainda não foi para o Zima: excluir avisa
    [...s.fake.state.torrents.values()][0].seeders = 5;
    s.fake.state.seedBoost = 8 * 86400;
    const before = await s.downloads.removeCheck(item.id);
    assert.deepEqual([before.level, before.saved], ['notSaved', 'zima']);
    s.downloads.zimaSet(item.id, { state: 'copying' });
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'blocked', 'copiando agora: espera');
    s.downloads.zimaSet(item.id, { state: 'done', name: 'x.epub' });
    assert.deepEqual(s.downloads.zimaPending(), []);
    assert.equal((await s.downloads.removeCheck(item.id)).level, 'ok', 'já está no Zima e cumpriu a meta');
    // Acrescentar o desktop depois: volta para a importação daqui
    const ready = [];
    s.downloads.on('ready', (r) => ready.push(r.id));
    s.downloads.setTarget(item.id, 'both');
    assert.deepEqual([item.target, item.state, item.zima.state], ['both', 'downloaded', 'done']);
    assert.deepEqual(ready, [item.id]);
    // Outro, só desktop: "Enviar ao Zima" cria a entrega; tirar o Zima desfaz
    const other = (await s.downloads.grab(await s.first('bjshare'))).item;
    assert.deepEqual([other.target, other.zima], ['desktop', null]);
    await sleep(250);
    await s.downloads.poll();
    s.downloads.setTarget(other.id, 'both');
    assert.equal(other.zima.state, 'pending');
    s.downloads.zimaSet(other.id, { state: 'error', error: 'Não cabe no HD da biblioteca do Zima' });
    assert.deepEqual(s.downloads.zimaPending().map((r) => r.id), [other.id], 'com erro continua na lista de quem falta');
    s.downloads.setTarget(other.id, 'desktop');
    assert.deepEqual([other.target, other.zima], ['desktop', null]);
    // Um download antigo, sem destino gravado, é do desktop
    s.downloads.save();
    const raw = JSON.parse(fs.readFileSync(path.join(s.dir, 'downloads.json'), 'utf8'));
    for (const r of raw.items) delete r.target;
    fs.writeFileSync(path.join(s.dir, 'downloads.json'), JSON.stringify(raw));
    const again = new Downloads({ dir: s.dir, transmission: s.tr, prowlarr: s.pw, getSettings: () => ({ localDir: s.local }), uploadState: () => ({ state: 'none', works: 0 }) });
    assert.ok(again.list().every((r) => r.target === 'desktop'));
  } finally { await s.close(); }
});

test('verificados da busca: marca, desmarca, guarda no disco e não cresce sem limite', () => {
  const { SeenStore } = require('../src/main/downloads/seen');
  const file = path.join(tmpDir('alexandria-vistos-'), 'busca-verificados.json');
  const seen = new SeenStore(file, { max: 5, saveDelayMs: 5 });
  assert.equal(seen.has('g1'), false);
  assert.equal(seen.mark(['g1', 'g2', '', null, 'g1']), 2, 'vazio e repetido não contam');
  assert.deepEqual([seen.has('g1'), seen.has('g2'), seen.count()], [true, true, 2]);
  assert.equal(seen.mark(['g1']), 0, 'marcar de novo não muda nada');
  assert.equal(seen.mark(['g1', 'g9'], false), 1, 'desmarca só o que estava marcado');
  seen.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), ['g2']);
  // Outro início do Admin lembra
  const again = new SeenStore(file);
  assert.equal(again.has('g2'), true);
  // Passou do limite: saem as marcas mais antigas
  seen.mark(['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(seen.count(), 5);
  assert.deepEqual([seen.has('g2'), seen.has('a'), seen.has('f')], [false, false, true]);
  seen.flush();
});
