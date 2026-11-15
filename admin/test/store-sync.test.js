// Dois apps publicando no mesmo canal: junção obra por obra, gravações que se atropelam,
// conflitos de verdade, obras apagadas e cópias locais de versões anteriores do app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { CatalogStore } = require('../src/main/catalog-store');
const { parseCatalog, serializeCatalog } = require('../src/main/shared/catalog');

const tmp = () => tmpDir('alexandria-sync-');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('tempo esgotado'); await wait(5); } };

/** Canal falso em memória, compartilhado pelos dois apps. */
function fakeChannel() {
  return {
    catalog: null, // { data, messageId }
    writes: 0,
    reads: 0,
    failRead: false,
    async readCatalog() {
      await wait(1);
      if (this.failRead) throw new Error('getaddrinfo ENOTFOUND');
      this.reads++;
      return this.catalog ? { ...this.catalog, editDate: 1 } : null;
    },
    async writeCatalog(data, caption, prev) {
      await wait(1);
      this.writes++;
      this.catalog = { data, messageId: prev || 7, caption };
      return this.catalog.messageId;
    },
  };
}

const remote = (ch) => parseCatalog(ch.catalog.data).catalog;
const titles = (c) => c.works.map((w) => w.title).sort();
const newWork = (title, extra = {}) => ({ kind: 'comic', format: 'cbz', title, series: 'Tex', number: '1', ...extra });
/** Um app: sem espera para publicar; a conferência só roda quando o teste pede (settle). */
const app = (ch, name, dir = tmp(), extra = {}) => new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', writer: name, publishDelayMs: 1e6, confirmDelayMs: 1e6, ...extra });
/** Publica o que houver e confere o canal até os apps pararem de gravar. */
async function settle(ch, ...stores) {
  for (let round = 0; round < 10; round++) {
    const before = ch.writes;
    for (const s of stores) { await s.publish({ check: true }); await s.publishing; }
    if (ch.writes === before && stores.every((s) => !s.work.dirty && !s.work.sent)) return;
  }
  throw new Error('os apps não pararam de publicar');
}

test('dois apps: obras novas de cada um ficam no canal, sem perguntar nada', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'Admin · PC');
  const b = app(ch, 'Servidor · Zima');
  await a.load();
  await b.load();
  a.saveWork(newWork('Do PC'));
  await a.publish();
  b.saveWork(newWork('Do Zima'));
  const st = await b.publish(); // o canal mudou desde que o Zima abriu: junta antes de gravar
  assert.equal(st.conflict, null);
  assert.deepEqual(titles(remote(ch)), ['Do PC', 'Do Zima']);
  assert.equal(remote(ch).revision, 2);
  assert.equal(remote(ch).writer, 'Servidor · Zima');
  assert.ok(remote(ch).publishId);
  await settle(ch, a, b);
  assert.deepEqual(titles(a.catalog), ['Do PC', 'Do Zima']);
  assert.deepEqual(titles(b.catalog), ['Do PC', 'Do Zima']);
  assert.equal(ch.writes, 2, 'conferir não grava de novo');
});

test('dois apps gravam quase juntos: a gravação atropelada é percebida e refeita', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A');
  const b = app(ch, 'B');
  await a.load();
  await b.load();
  a.saveWork(newWork('Seed'));
  await settle(ch, a, b);
  a.saveWork(newWork('Do A'));
  b.saveWork(newWork('Do B'));
  // Os dois leem a mesma revisão e gravam a seguinte: a segunda gravação apaga a primeira
  await Promise.all([a.publish(), b.publish()]);
  assert.equal(remote(ch).works.length, 2, 'no canal ficou só a gravação de um deles');
  assert.equal(remote(ch).revision, 2);
  await settle(ch, a, b);
  assert.deepEqual(titles(remote(ch)), ['Do A', 'Do B', 'Seed']);
  assert.deepEqual(titles(a.catalog), ['Do A', 'Do B', 'Seed']);
  assert.deepEqual(titles(b.catalog), ['Do A', 'Do B', 'Seed']);
  assert.equal(a.publicStatus().state, 'synced');
  assert.equal(b.publicStatus().state, 'synced');
});

test('a conferência roda sozinha depois de publicar e corrige o atropelo', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A', tmp(), { confirmDelayMs: 15 });
  const b = app(ch, 'B', tmp(), { confirmDelayMs: 15 });
  await a.load();
  await b.load();
  a.saveWork(newWork('Do A'));
  b.saveWork(newWork('Do B'));
  await Promise.all([a.publish(), b.publish()]);
  await until(() => !a.work.sent && !b.work.sent && !a.work.dirty && !b.work.dirty && !a.publishing && !b.publishing);
  assert.deepEqual(titles(remote(ch)), ['Do A', 'Do B']);
});

test('a mesma obra editada nos dois apps em campos diferentes: os dois ficam', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A');
  const b = app(ch, 'B');
  await a.load();
  const w = a.saveWork(newWork('O Vale da Morte'));
  await a.publish();
  await b.load();
  a.updateWork(w.id, { description: 'Sinopse escrita no PC.' }, { source: 'manual' });
  b.updateWork(w.id, { publisher: 'Mythos', year: 1975 }, { source: 'claude' });
  b.attachFile(w.id, { messageId: 50, size: 10, mimeType: 'application/vnd.comicbook+zip', name: 'tex.cbz' }, { pages: 100 });
  await a.publish();
  const st = await b.publish();
  assert.equal(st.conflict, null);
  await settle(ch, a, b);
  const r = remote(ch).works[0];
  assert.equal(r.description, 'Sinopse escrita no PC.');
  assert.equal(r.publisher, 'Mythos');
  assert.equal(r.file.messageId, 50);
  assert.equal(r.pages, 100);
  assert.deepEqual(r.sources, { description: 'manual', publisher: 'claude', year: 'claude' });
  assert.equal(a.getWork(w.id).file.messageId, 50, 'o arquivo ligado no outro app chega aqui');
});

test('o mesmo campo editado nos dois apps: pergunta, e as duas respostas funcionam', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'Admin · PC');
  const b = app(ch, 'Servidor · Zima');
  await a.load();
  const w = a.saveWork(newWork('Original'));
  const other = a.saveWork(newWork('Outra'));
  await a.publish();
  await b.load();
  a.updateWork(w.id, { title: 'Título do PC' });
  await a.publish();
  b.updateWork(w.id, { title: 'Título do Zima' });
  b.updateWork(other.id, { category: 'Faroeste' });
  let asked = null;
  b.on('conflict', (c) => { asked = c; });
  const st = await b.publish();
  assert.equal(st.state, 'conflict');
  assert.deepEqual(st.conflict.titles, ['Título do Zima']);
  assert.equal(st.conflict.count, 1);
  assert.equal(st.conflict.writer, 'Admin · PC');
  assert.equal(st.conflict.massRemoval, 0);
  assert.ok(asked);
  assert.throws(() => b.saveWork(newWork('x')), /conflito/);
  assert.equal(remote(ch).works.find((x) => x.id === w.id).title, 'Título do PC', 'nada foi gravado enquanto não respondeu');
  b.resolveConflict('local');
  await b.publish();
  assert.equal(remote(ch).works.find((x) => x.id === w.id).title, 'Título do Zima');
  assert.equal(remote(ch).works.find((x) => x.id === other.id).category, 'Faroeste', 'o que não era conflito foi junto');
  // Agora o contrário: fica a versão do canal, mas a outra alteração daqui continua
  await settle(ch, a, b);
  assert.equal(a.publicStatus().conflict, null, 'o PC recebe a escolha feita no Zima sem perguntar de novo');
  assert.equal(a.getWork(w.id).title, 'Título do Zima');
  a.updateWork(w.id, { title: 'PC de novo' });
  a.updateWork(other.id, { year: 1990 });
  b.updateWork(w.id, { title: 'Zima de novo' });
  await b.publish();
  assert.equal((await a.publish()).state, 'conflict');
  a.resolveConflict('remote');
  assert.equal(a.getWork(w.id).title, 'Zima de novo');
  await settle(ch, a, b);
  assert.equal(remote(ch).works.find((x) => x.id === w.id).title, 'Zima de novo');
  assert.equal(remote(ch).works.find((x) => x.id === other.id).year, 1990);
  assert.equal(b.getWork(other.id).year, 1990);
});

test('o outro app já tinha visto a publicação daqui e editou o mesmo campo por cima: não é conflito', async () => {
  const ch = fakeChannel();
  const dir = tmp();
  const a = app(ch, 'Admin · PC', dir);
  await a.load();
  const w = a.saveWork(newWork('Original'));
  await settle(ch, a);
  a.updateWork(w.id, { title: 'Corrigido no PC' });
  await a.publish(); // grava e o app fecha antes de conferir
  clearTimeout(a.verifyTimer);
  assert.ok(a.work.sent);
  const b = app(ch, 'Servidor · Zima');
  await b.load(); // o Zima vê "Corrigido no PC"…
  b.updateWork(w.id, { title: 'Corrigido de novo no Zima' }); // …e corrige de novo
  await settle(ch, b);
  const writes = ch.writes;
  const a2 = app(ch, 'Admin · PC', dir);
  const st = await a2.load();
  assert.equal(st.state, 'synced');
  assert.equal(st.conflict, null);
  assert.equal(a2.getWork(w.id).title, 'Corrigido de novo no Zima');
  assert.equal(ch.writes, writes, 'o PC só recebe: não grava nada');
  assert.equal(remote(ch).ancestors.length, 2, 'a publicação do Zima lembra das duas anteriores');
});

test('obra apagada num app sai do outro; a apagada aqui não volta pelo canal', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A');
  const b = app(ch, 'B');
  await a.load();
  const [x, y, z] = a.saveWorks([newWork('X'), newWork('Y'), newWork('Z')]);
  await a.publish();
  await b.load();
  a.removeWork(x.id);
  b.removeWork(y.id);
  b.updateWork(z.id, { year: 1980 });
  let merged = null;
  b.on('merged', (m) => { merged = m; });
  await a.publish();
  await b.publish();
  await settle(ch, a, b);
  assert.deepEqual(titles(remote(ch)), ['Z']);
  assert.equal(remote(ch).works[0].year, 1980);
  assert.deepEqual(titles(a.catalog), ['Z']);
  assert.equal(merged.removedRemote, 1);
  assert.equal(merged.mixed, true);
  assert.equal(b.attachFile(x.id, { messageId: 9 }), false, 'a obra apagada no outro app não existe mais aqui');
});

test('o canal perdeu muitas obras: nada é apagado sem perguntar, e "manter as minhas" devolve ao canal', async () => {
  const ch = fakeChannel();
  const dir = tmp();
  const a = app(ch, 'A', dir);
  await a.load();
  a.saveWorks(Array.from({ length: 20 }, (_, i) => newWork(`Obra ${i}`, { number: String(i + 1) })));
  await settle(ch, a);
  // Outro app publica por engano um catálogo quase vazio
  ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision: 9, updatedAt: new Date().toISOString(), works: [] }), messageId: 7 };
  const st = await a.load();
  assert.equal(st.state, 'conflict');
  assert.equal(st.conflict.massRemoval, 20);
  assert.equal(a.catalog.works.length, 20, 'a cópia local continua inteira');
  // Fechar e abrir de novo não perde a pergunta nem as obras
  const a2 = app(ch, 'A', dir);
  assert.equal((await a2.load()).state, 'conflict');
  a2.resolveConflict('local');
  await settle(ch, a2);
  assert.equal(remote(ch).works.length, 20);
  assert.equal(remote(ch).revision, 10);
  // E a outra resposta: aceitar o que está no canal
  ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision: 11, updatedAt: new Date().toISOString(), works: [] }), messageId: 7 };
  assert.equal((await a2.load()).state, 'conflict');
  a2.resolveConflict('remote');
  assert.equal(a2.catalog.works.length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'catalog-antes-da-juncao.json')), 'a cópia anterior fica guardada');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'catalog-antes-da-juncao.json'), 'utf8')).works.length, 20);
});

test('a mensagem do catálogo sumiu do canal: a cópia local é publicada de novo, com a revisão seguinte', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A');
  await a.load();
  a.saveWork(newWork('Uma'));
  await settle(ch, a);
  a.saveWork(newWork('Duas'));
  await settle(ch, a);
  assert.equal(remote(ch).revision, 2);
  ch.catalog = null;
  await a.load();
  await settle(ch, a);
  assert.deepEqual(titles(remote(ch)), ['Duas', 'Uma']);
  assert.equal(remote(ch).revision, 3);
});

test('fechou o app entre gravar e conferir: ao abrir confirma, sem publicar de novo', async () => {
  const ch = fakeChannel();
  const dir = tmp();
  const a = app(ch, 'A', dir);
  await a.load();
  a.saveWork(newWork('Uma'));
  await a.publish();
  assert.ok(a.work.sent, 'gravou e ainda não conferiu');
  clearTimeout(a.verifyTimer);
  const a2 = app(ch, 'A', dir);
  const st = await a2.load();
  assert.equal(st.state, 'synced');
  assert.equal(a2.work.sent, null);
  assert.equal(a2.work.dirty, false);
  assert.equal(ch.writes, 1);
  // …e se nesse meio-tempo outro app gravou por cima, junta em vez de dar a publicação como certa
  const b = app(ch, 'B');
  await b.load();
  a2.saveWork(newWork('Duas'));
  await a2.publish();
  clearTimeout(a2.verifyTimer);
  b.saveWork(newWork('Do B'));
  ch.catalog = { data: serializeCatalog({ ...b.catalog, revision: 2, updatedAt: new Date().toISOString(), publishId: 'atropelo', writer: 'B' }), messageId: 7 };
  const a3 = app(ch, 'A', dir);
  await a3.load();
  await settle(ch, a3);
  assert.deepEqual(titles(remote(ch)), ['Do B', 'Duas', 'Uma']);
});

test('sem internet na conferência: não vira erro na tela, e a publicação seguinte resolve', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A');
  await a.load();
  a.saveWork(newWork('Uma'));
  await a.publish();
  ch.failRead = true;
  const st = await a.publish({ check: true });
  assert.equal(st.state, 'synced');
  assert.equal(st.error, null);
  clearTimeout(a.verifyTimer);
  // Com alteração pendente, a falha aparece (como antes) e nada se perde
  a.saveWork(newWork('Duas'));
  assert.equal((await a.publish()).state, 'error');
  clearTimeout(a.timer);
  ch.failRead = false;
  await settle(ch, a);
  assert.deepEqual(titles(remote(ch)), ['Duas', 'Uma']);
});

test('cópia local de uma versão anterior do app (sem a base guardada)', async () => {
  const ch = fakeChannel();
  const now = new Date().toISOString();
  const w = (id, title) => ({ id, kind: 'comic', format: 'cbz', title, addedAt: now, updatedAt: now });
  const legacy = (dir, works, dirty) => fs.writeFileSync(path.join(dir, 'catalog-work.json'), JSON.stringify({ channelId: '1', baseRevision: 3, messageId: 7, dirty, catalog: { schemaVersion: 1, revision: 3, updatedAt: now, works, series: [] } }));
  const publish = (works, revision) => { ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision, updatedAt: new Date().toISOString(), works, series: [] }), messageId: 7 }; };

  // Sem nada pendente: a cópia local era o que estava no canal; o que mudou lá entra (e o que saiu, sai)
  const d1 = tmp();
  legacy(d1, [w('a', 'A'), w('b', 'B')], false);
  publish([w('a', 'A'), w('c', 'C nova')], 4);
  const s1 = app(ch, 'A', d1);
  assert.equal((await s1.load()).state, 'synced');
  assert.deepEqual(titles(s1.catalog), ['A', 'C nova']);

  // Com alterações pendentes e o canal na mesma revisão: publica o que estava pendente
  const d2 = tmp();
  legacy(d2, [w('a', 'A'), w('minha', 'Minha')], true);
  publish([w('a', 'A')], 3);
  const s2 = app(ch, 'A', d2);
  await s2.load();
  await settle(ch, s2);
  assert.deepEqual(titles(remote(ch)), ['A', 'Minha']);
  assert.equal(remote(ch).revision, 4);

  // Com alterações pendentes e o canal à frente: junta; só a obra diferente dos dois lados pergunta
  const d3 = tmp();
  legacy(d3, [w('a', 'A daqui'), w('minha', 'Minha')], true);
  publish([w('a', 'A de lá'), w('dela', 'Dela')], 8);
  const s3 = app(ch, 'A', d3);
  const st = await s3.load();
  assert.equal(st.state, 'conflict');
  assert.deepEqual(st.conflict.titles, ['A daqui']);
  s3.resolveConflict('local');
  await settle(ch, s3);
  assert.deepEqual(titles(remote(ch)), ['A daqui', 'Dela', 'Minha']);
});

test('um app antigo (sem código de publicação) grava no canal: o novo junta do mesmo jeito', async () => {
  const ch = fakeChannel();
  const a = app(ch, 'A');
  await a.load();
  a.saveWork(newWork('Minha'));
  await settle(ch, a);
  const old = remote(ch);
  const now = new Date().toISOString();
  delete old.publishId;
  delete old.writer;
  ch.catalog = { data: serializeCatalog({ ...old, revision: old.revision + 1, updatedAt: now, works: [...old.works, { id: 'antiga', kind: 'book', format: 'epub', title: 'Do app antigo', addedAt: now, updatedAt: now }] }), messageId: 7 };
  a.saveWork(newWork('Outra minha'));
  await settle(ch, a);
  assert.deepEqual(titles(remote(ch)), ['Do app antigo', 'Minha', 'Outra minha']);
  assert.equal(remote(ch).revision, 3);
});

test('"Publicar agora" grava mesmo sem alterações; trocar de canal começa do catálogo dele', async () => {
  const ch = fakeChannel();
  let channel = '1';
  const dir = tmp();
  const a = new CatalogStore({ dir, telegram: ch, getChannelId: () => channel, writer: 'A', publishDelayMs: 1e6, confirmDelayMs: 1e6 });
  await a.load();
  a.saveWork(newWork('Uma'));
  await settle(ch, a);
  const writes = ch.writes;
  await a.publishNow();
  assert.equal(ch.writes, writes + 1);
  await settle(ch, a);
  // Outro canal, vazio: nada do canal anterior vai junto
  channel = '2';
  ch.catalog = null;
  a.reset();
  const st = await a.load();
  assert.equal(st.state, 'empty');
  assert.equal(a.catalog.works.length, 0);
  assert.equal(a.work.dirty, false);
});
