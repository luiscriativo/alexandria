const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { friendlyError, floodWaitSeconds, isCancel, userError } = require('../main/errors');
const { plural, formatBytes, formatClock, formatDuration, formatEta } = require('../main/format');
const { SettingsStore, readJson, writeJsonAtomic } = require('../main/store');
const { toEsm } = require('../../scripts/sync-shared');

test('erros técnicos viram mensagens humanas', () => {
  assert.match(friendlyError(new Error('getaddrinfo ENOTFOUND api.telegram.org')), /Sem conexão com a internet/);
  assert.match(friendlyError({ errorMessage: 'PHONE_CODE_INVALID' }), /Código incorreto/);
  assert.match(friendlyError({ errorMessage: 'CHANNEL_PRIVATE' }), /não tem acesso ao canal/);
  assert.match(friendlyError({ errorMessage: 'FLOOD_WAIT_120' }), /2 minutos/);
  assert.match(friendlyError(new Error('API_ID_INVALID')), /api_id/);
  assert.equal(friendlyError(userError('Mensagem pronta')), 'Mensagem pronta');
  assert.match(friendlyError(new Error('qualquer coisa estranha')), /^Algo deu errado: qualquer coisa estranha/);
});

test('pausa pedida pelo Telegram e cancelamento são reconhecidos', () => {
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_WAIT_37' }), 37);
  assert.equal(floodWaitSeconds({ seconds: 5 }), 5);
  assert.equal(floodWaitSeconds(new Error('outra')), 0);
  assert.ok(isCancel(new Error('USER_CANCELED')));
  assert.ok(isCancel(Object.assign(new Error('x'), { name: 'AbortError' })));
});

test('formatação em pt-BR', () => {
  assert.equal(plural(1, 'filme', 'filmes'), '1 filme');
  assert.equal(plural(0, 'filme', 'filmes'), '0 filmes');
  assert.equal(plural(1500, 'capítulo', 'capítulos'), '1.500 capítulos');
  assert.equal(formatBytes(1536), '1,5 KB');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatClock(5025), '1:23:45');
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatDuration(5025), '1h 24min');
  assert.equal(formatDuration(7200), '2h');
  assert.equal(formatDuration(20), '1 min');
  assert.equal(formatEta(30), 'menos de 1 minuto');
  assert.equal(formatEta(3900), 'cerca de 1 hora e 5 minutos');
});

test('configurações: segredos criptografados e arquivo corrompido não derruba o app', () => {
  const dir = tmpDir('alexandria-');
  const file = path.join(dir, 'settings.json');
  const crypto = { encrypt: (t) => Buffer.from(t).toString('base64').split('').reverse().join(''), decrypt: (s) => Buffer.from(s.split('').reverse().join(''), 'base64').toString() };
  const s = new SettingsStore(file, { defaults: { theme: 'system' }, secretKeys: ['apiHash'], crypto });
  s.set({ apiHash: 'abc123', theme: 'dark' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('abc123'), 'segredo não aparece em texto puro');
  const s2 = new SettingsStore(file, { secretKeys: ['apiHash'], crypto });
  assert.equal(s2.get('apiHash'), 'abc123');
  assert.equal(s2.publicView().has_apiHash, true);
  assert.equal(s2.publicView().apiHash, undefined);
  fs.writeFileSync(file, '{ quebrado');
  assert.deepEqual(readJson(file, { ok: 1 }), { ok: 1 });
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('corrompido')), 'guarda uma cópia do arquivo corrompido');
  writeJsonAtomic(path.join(dir, 'sub', 'a.json'), { a: 1 });
  assert.deepEqual(readJson(path.join(dir, 'sub', 'a.json'), null), { a: 1 });
});

test('conversão para módulo ES (interface)', () => {
  const out = toEsm("'use strict';\nfunction a() { return 1; }\nmodule.exports = { a };\n", 'x.js');
  assert.match(out, /export \{ a \};/);
  assert.ok(!out.includes('use strict'));
  assert.throws(() => toEsm("const x = require('fs');\nmodule.exports = { x };", 'y.js'), /require/);
});

test('obra lida do arquivo cabe nos limites do catálogo em vez de ser recusada', () => {
  const { workFromDraft } = require('../main/work-meta');
  const { validateWork } = require('../main/catalog');
  const d = { name: 'Direito.epub', format: 'epub', pages: 0, fingerprint: 'f', sources: {}, meta: {
    kind: 'book', title: 'T'.repeat(400), series: '', number: '', volume: 99999, authors: Array.from({ length: 60 }, (_, i) => `Autor ${i}`), artists: [], translators: [],
    publisher: 'Saraiva', year: 0, month: 13, language: 'pt', isbn: '', category: '', tags: ['x'.repeat(100)], description: `${'palavra '.repeat(900)}fim`, rtl: false, links: ['não é link', 'https://exemplo.com/a'],
  } };
  const w = workFromDraft(d);
  assert.equal(w.description.length <= 5000 && w.description.endsWith('…'), true);
  assert.deepEqual([w.title.length, w.authors.length, w.year, w.month, w.volume, w.tags[0].length, w.links], [300, 40, null, null, null, 60, ['https://exemplo.com/a']]);
  const v = validateWork({ ...w, id: 'abc', addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(v.ok, true, v.error);
});

test('comparar capas: a mesma imagem (mais clara ou com ruído) × imagens diferentes', () => {
  const { compare, hashOf, distance, DIFFERENT_FROM } = require('../main/cover-compare');
  // 9×8 tons de cinza: um degradê na diagonal, o mesmo mais claro, o mesmo com um pouco de ruído, e um desenho oposto
  const base = Array.from({ length: 72 }, (_, i) => ((i % 9) * 20 + Math.floor(i / 9) * 9) % 256);
  const lighter = base.map((v) => Math.min(255, v + 30));
  const noisy = base.map((v, i) => Math.max(0, Math.min(255, v + ((i * 7) % 5) - 2)));
  const other = Array.from({ length: 72 }, (_, i) => ((8 - (i % 9)) * 25 + ((i * 37) % 60)) % 256);
  assert.equal(compare(base, base).distance, 0);
  assert.equal(compare(base, lighter).different, false, 'a mesma capa mais clara continua a mesma');
  assert.equal(compare(base, noisy).different, false, 'ruído de compressão não muda a capa');
  const far = compare(base, other);
  assert.ok(far.distance >= DIFFERENT_FROM && far.different, `capas diferentes: ${far.distance} bits`);
  assert.equal(compare(base, null), null, 'sem uma das capas não há comparação');
  assert.equal(compare([1, 2, 3], base), null);
  assert.equal(distance(hashOf(base), hashOf(base)), 0);
});

test('varredura do acervo: junta os arquivos que não abrem, conta os que não deu para ler e pode ser parada', async () => {
  const { LibraryCheck } = require('../main/library-check');
  const { checkTail } = require('../main/file-check');
  const item = (id, check, extra = {}) => ({ id, title: `Obra ${id}`, format: 'epub', size: 100, check, ...extra });
  const c = new LibraryCheck({ listItems: (scope) => (scope === 'all'
    ? [item('a', async () => ({ ok: true })), item('b', async () => ({ ok: false, reason: 'cortado' })), item('c', async () => { throw new Error('sem conexão'); }), item('d', async () => ({ ok: true, unchecked: true })), item('e', async () => ({ ok: false, reason: 'cortado' }), { extra: true })]
    : [item('b', async () => ({ ok: false, reason: 'cortado' }))]) });
  const states = [];
  c.on('state', (s) => states.push(s));
  assert.equal(c.state().running, false);
  c.start('all');
  while (c.state().running) await new Promise((r) => setTimeout(r, 10));
  const st = c.state();
  assert.deepEqual([st.total, st.done, st.unchecked, st.failedCount, st.stopped], [5, 5, 1, 1, false]);
  assert.deepEqual(st.bad.map((x) => [x.id, x.extra, x.reason]), [['b', false, 'cortado'], ['e', true, 'cortado']]);
  assert.match(st.failed[0].reason, /sem conexão/);
  assert.ok(states.length >= 2 && states.at(-1).finishedAt, 'a tela é avisada do começo e do fim');
  // Cinco arquivos seguidos que não dá para ler: para e diz por quê (não marca ninguém como quebrado)
  const offline = new LibraryCheck({ listItems: () => Array.from({ length: 9 }, (_, i) => item(String(i), async () => { throw new Error('o canal respondeu 503'); })) });
  offline.start('all');
  while (offline.state().running) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([offline.state().bad.length, offline.state().stopped, offline.state().done], [0, true, 4]);
  assert.match(offline.state().stopReason, /cinco arquivos seguidos/);
  // Parar no meio
  const slow = new LibraryCheck({ listItems: () => Array.from({ length: 50 }, (_, i) => item(String(i), async () => ({ ok: true }), { paceMs: 20 })) });
  slow.start('all');
  await new Promise((r) => setTimeout(r, 60));
  slow.stop();
  while (slow.state().running) await new Promise((r) => setTimeout(r, 10));
  assert.ok(slow.state().done < 50 && slow.state().stopped);
  // Pelo fim do arquivo: um ZIP sem o registro final está cortado; formato que não é ZIP nem PDF não é conferido
  assert.equal(checkTail({ format: 'epub', size: 5000, tail: Buffer.alloc(3000) }).ok, false);
  assert.equal(checkTail({ format: 'mobi', size: 5000, tail: Buffer.alloc(3000) }).unchecked, true);
  assert.equal(checkTail({ format: 'epub', size: 0, tail: Buffer.alloc(0) }).ok, false);
});

test('capa de um arquivo numa conversa: a foto logo antes, ou a da mesma posição num álbum de capas', () => {
  const { coverPhotoAt } = require('../main/cover-guess');
  // capa, arquivo, capa, arquivo: a foto colada ao arquivo
  assert.equal(coverPhotoAt(['photo', 'doc', 'photo']), 0);
  // capa e dois arquivos da mesma obra (CBR e PDF): a capa é do primeiro
  assert.equal(coverPhotoAt(['doc', 'photo']), -1);
  // álbum de 6 capas e 6 arquivos: o primeiro arquivo fica com a primeira capa (a mais distante), o terceiro com a terceira
  assert.equal(coverPhotoAt(['photo', 'photo', 'photo', 'photo', 'photo', 'photo']), 5);
  assert.equal(coverPhotoAt(['doc', 'doc', 'photo', 'photo', 'photo', 'photo', 'photo', 'photo']), 5);
  assert.equal(coverPhotoAt(['doc', 'doc', 'doc', 'doc', 'doc', 'photo', 'photo', 'photo', 'photo', 'photo', 'photo']), 5);
  // mais arquivos do que capas: os que sobram não têm capa
  assert.equal(coverPhotoAt(['doc', 'doc', 'photo', 'photo']), -1);
  // uma legenda ou um aviso entre as capas e os arquivos é tolerado; conversa comprida, não
  assert.equal(coverPhotoAt([null, 'photo']), 1);
  assert.equal(coverPhotoAt(['doc', null, null, 'photo', 'photo']), 3);
  assert.equal(coverPhotoAt([null, null, null, 'photo']), -1);
  assert.equal(coverPhotoAt([]), -1);
});

test('arquivo compactado sem páginas: a mensagem diz se é um embrulho, um pacote ou outra coisa', async () => {
  const fsx = require('fs');
  const pathx = require('path');
  const { tmpDir } = require('../../scripts/test-tmp');
  const { zipOf } = require('../../scripts/quality-fixtures');
  const archive = require('../main/archive');
  const dir = tmpDir('alexandria-embrulho-');
  const listing = async (name, entries) => { const f = pathx.join(dir, name); fsx.writeFileSync(f, zipOf(entries.map((n) => ({ name: n, data: Buffer.from('%PDF-1.4 x') })))); return archive.listPages(f, 'cbz'); };

  const wrap = await listing('a.zip', ['Dom Casmurro.pdf', '__MACOSX/._Dom Casmurro.pdf']);
  assert.equal(wrap.pages.length, 0);
  assert.match(archive.noPagesText(wrap), /embrulho.*"Dom Casmurro\.pdf"/);

  const pack = await listing('b.zip', ['Pack/Livro 1.epub', 'Pack/Livro 2.epub', 'Pack/Livro 3.pdf', 'Pack/leia.txt']);
  assert.match(archive.noPagesText(pack), /pacote com 3 obras dentro \(EPUB e PDF\)/);

  const audio = await listing('c.zip', ['faixa 1.mp3', 'faixa 2.mp3']);
  assert.match(archive.noPagesText(audio), /outro tipo \(MP3\)/);

  // Com páginas, a lista do resto nem é montada
  const comic = await listing('d.zip', ['01.jpg', '02.jpg', 'Livro.pdf']);
  assert.equal(comic.pages.length, 2);
  assert.deepEqual(comic.others, []);
});

test('nome de arquivo de mangá: capítulo é o número, volume é o volume, e o que vem depois do capítulo é o título', () => {
  const md = require('../main/metadata');
  const p = (n) => { const r = md.parseFileName(n, { book: false }); return [r.series, r.number, r.volume, r.title]; };
  assert.deepEqual(p('Ping Vol.01-Cap.01.rar'), ['Ping', '1', 1, '']);
  assert.deepEqual(p('One Piece - Capítulo 1050.cbz'), ['One Piece', '1050', null, '']);
  assert.deepEqual(p('Berserk v03 c012.cbz'), ['Berserk', '12', 3, '']);
  assert.deepEqual(p('Days of Hana cap 101 ao 110.rar'), ['Days of Hana', '101', null, '']);
  assert.deepEqual(p('The_Horror_World_of_Junji_Vol_12_Cap_6_Amor_roteirizado.rar'), ['The Horror World of Junji', '6', 12, 'Amor roteirizado']);
  // O que já funcionava continua igual
  assert.deepEqual(p('Escape 2 - A Fuga.cbz'), ['Escape', '2', null, 'A Fuga']);
  assert.deepEqual(p('Tex 012 (1975).cbr'), ['Tex', '12', null, '']);
  assert.deepEqual(p('Capitão América e o Falcão #06 (Arte HQs).cbz'), ['Capitão América e o Falcão', '6', null, '']);
  assert.deepEqual(p('Scott Pilgrim contra o mundo.cbz'), ['', '', null, 'Scott Pilgrim contra o mundo']);
});
