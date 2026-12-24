// Progresso de leitura nos outros aparelhos da mesma conta (shared/main/progress-sync.js), com o
// Telegram de mentira: dois "aparelhos" (dois perfis) na mesma conta (a mesma pasta de canais).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { tmpDir } = require('../../scripts/test-tmp');
const { ProgressSync, mergeProgress, PROGRESS_TITLE } = require('../main/progress-sync');
const { ProgressStore } = require('../main/progress-store');
const { FakeTelegramService } = require('../main/fake-telegram');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('não aconteceu a tempo');
    await sleep(30);
  }
};

function account(t) {
  const dir = tmpDir('alx-leitura-conta-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** Um "aparelho": perfil próprio, mesma conta. As esperas são longas: o teste é quem manda conferir. */
async function device(t, acc, name, opts = {}) {
  const profile = opts.profile || tmpDir(`alx-leitura-${name}-`);
  const telegram = new FakeTelegramService({ dir: acc, getConfig: () => ({ apiId: 1, apiHash: 'x', session: opts.loggedOut ? '' : 's' }), saveSession: () => {}, latencyMs: 0 });
  await telegram.connect();
  if (!opts.loggedOut) await telegram.useChannel('1001');
  const store = new ProgressStore(profile);
  const sync = new ProgressSync({ dir: profile, store, telegram, pushMs: opts.pushMs ?? 60000, soonMs: opts.soonMs ?? 60000, pollMs: 600000, retryMs: 60000 });
  const arrived = [];
  sync.on('progress', (all) => arrived.push(all));
  t.after(async () => {
    sync.stop();
    if (sync.running) await sync.running.catch(() => {});
    clearTimeout(sync.saveTimer);
    clearTimeout(store.saveTimer);
    if (!opts.profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  return { profile, telegram, store, sync, arrived };
}

const remoteFile = (acc) => {
  const dir = path.join(acc, 'channel-3');
  const list = JSON.parse(fs.readFileSync(path.join(dir, 'messages.json'), 'utf8'));
  const m = list.find((x) => x.type === 'catalog');
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, m.file))).toString('utf8'));
};

// ── A junção (conta pura) ────────────────────────────────────────────────

test('junção: vale a posição mais recente, somam-se os dias e fica o começo mais antigo', () => {
  const mine = { progress: { a: { page: 3, pages: 10, fraction: 0.4, updatedAt: 100, startedAt: 50, days: [1, 2] } }, removed: {} };
  const theirs = { progress: { a: { page: 7, pages: 10, fraction: 0.8, updatedAt: 200, startedAt: 90, days: [2, 3] }, b: { page: 1, updatedAt: 10, days: [] } }, removed: {} };
  const m = mergeProgress(mine, theirs);
  assert.equal(m.progress.a.page, 7);
  assert.equal(m.progress.a.startedAt, 50);
  assert.deepEqual(m.progress.a.days, [1, 2, 3]);
  assert.equal(m.progress.b.page, 1);
  assert.equal(m.progressChanged, true);
  assert.equal(m.remoteChanged, true); // os dias e o começo deste aparelho ainda não estavam lá

  // O contrário dá o mesmo resultado
  const back = mergeProgress(theirs, mine);
  assert.deepEqual(back.progress, m.progress);

  // Iguais: nada a fazer em nenhum dos lados
  const same = mergeProgress({ progress: m.progress, removed: {} }, { progress: JSON.parse(JSON.stringify(m.progress)), removed: {} });
  assert.deepEqual([same.progressChanged, same.localChanged, same.remoteChanged], [false, false, false]);
});

test('junção: "não lida" apaga a posição mais antiga, e ler de novo depois traz a obra de volta', () => {
  // Marcada como não lida (300) depois da última leitura (200): some dos dois
  let m = mergeProgress({ progress: {}, removed: { a: 300 } }, { progress: { a: { page: 7, updatedAt: 200 } }, removed: {} });
  assert.equal(m.progress.a, undefined);
  assert.equal(m.removed.a, 300);
  assert.equal(m.remoteChanged, true);
  assert.equal(m.progressChanged, false);

  // O outro aparelho ainda tem a posição antiga: não a traz de volta
  m = mergeProgress({ progress: { a: { page: 7, updatedAt: 200 } }, removed: {} }, { progress: {}, removed: { a: 300 } });
  assert.equal(m.progress.a, undefined);
  assert.equal(m.progressChanged, true);

  // Lida de novo (400) depois de marcada como não lida (300): volta, e a anotação sai
  m = mergeProgress({ progress: { a: { page: 1, updatedAt: 400 } }, removed: {} }, { progress: {}, removed: { a: 300 } });
  assert.equal(m.progress.a.page, 1);
  assert.equal(m.removed.a, undefined);
  assert.equal(m.remoteChanged, true);
});

test('junção: o que não tem a forma esperada é ignorado', () => {
  const m = mergeProgress({ progress: { a: { page: 1, updatedAt: 5 } }, removed: {} }, { progress: { x: 'lixo', y: null, z: [1] }, removed: { w: 'ontem', q: -1 } });
  assert.deepEqual(Object.keys(m.progress), ['a']);
  assert.deepEqual(m.removed, {});
  assert.equal(mergeProgress(null, undefined).localChanged, false);
});

// ── Dois aparelhos ───────────────────────────────────────────────────────

test('nada lido e nenhum canal na conta: nada é criado', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a');
  assert.equal((await a.sync.sync()).status, 'idle');
  assert.equal(fs.existsSync(path.join(acc, 'channel-3')), false);
});

test('sem conta conectada: fica só no aparelho, sem erro', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a', { loggedOut: true });
  a.store.update('obra-1', { page: 2, pages: 10, fraction: 0.3 });
  assert.equal((await a.sync.sync()).status, 'off');
  assert.equal(fs.existsSync(path.join(acc, 'channel-3')), false);
  assert.equal(a.store.all()['obra-1'].page, 2);
});

test('lê num aparelho e continua no outro: o canal é criado sozinho e achado pelo segundo', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'celular');
  a.store.update('gantz-01', { page: 224, pages: 225, fraction: 1 });
  a.store.update('gantz-03', { page: 66, pages: 225, fraction: 67 / 225, label: 'Pág. 67' });
  assert.equal((await a.sync.sync()).status, 'ok');

  // O canal é privado, desta conta, e não se confunde com o acervo nem com a estante
  const mine = (await a.telegram.listChannels()).filter((c) => c.title === PROGRESS_TITLE);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].isCreator && mine[0].isPrivate && mine[0].isBroadcast, true);
  assert.equal(fs.existsSync(path.join(acc, 'channel-2')), false);
  assert.equal(remoteFile(acc).progress['gantz-03'].page, 66);

  // O computador nunca leu nada: recebe tudo e avisa as telas
  const b = await device(t, acc, 'computador');
  assert.equal((await b.sync.sync()).status, 'ok');
  assert.equal(b.store.all()['gantz-03'].page, 66);
  assert.equal(b.store.all()['gantz-01'].finished, true);
  assert.equal(b.arrived.length, 1);
  assert.equal((await b.telegram.listChannels()).filter((c) => c.title === PROGRESS_TITLE).length, 1); // não criou outro

  // Segue lendo no computador; o celular recebe ao conferir (mesmo no mesmo segundo da gravação anterior)
  b.store.update('gantz-03', { page: 120, pages: 225, fraction: 121 / 225, label: 'Pág. 121' });
  await b.sync.sync();
  await a.sync.sync();
  assert.equal(a.store.all()['gantz-03'].page, 120);
  assert.equal(a.arrived.length, 1);

  // Sem nada novo em nenhum lado: não baixa o arquivo de novo nem grava
  let reads = 0;
  let writes = 0;
  const read = a.sync.tg.readCatalog;
  const write = a.sync.tg.writeCatalog;
  a.sync.tg.readCatalog = function (...args) { reads++; return read.apply(this, args); };
  a.sync.tg.writeCatalog = function (...args) { writes++; return write.apply(this, args); };
  await a.sync.sync();
  assert.deepEqual([reads, writes, a.arrived.length], [0, 0, 1]);
});

test('"marcar como não lida" vale no outro aparelho, que não traz a posição de volta', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a');
  const b = await device(t, acc, 'b');
  a.store.update('obra-1', { page: 5, pages: 10, fraction: 0.6 });
  a.store.update('obra-2', { page: 1, pages: 10, fraction: 0.2 });
  await a.sync.sync();
  await b.sync.sync();
  assert.equal(b.store.all()['obra-1'].page, 5);

  await sleep(20);
  b.store.setFinished('obra-1', false); // não lida: apaga a posição
  await b.sync.sync();
  assert.equal(remoteFile(acc).progress['obra-1'], undefined);
  assert.ok(remoteFile(acc).removed['obra-1'] > 0);

  await a.sync.sync(); // "a" ainda tinha a posição antiga
  assert.equal(a.store.all()['obra-1'], undefined);
  assert.equal(a.store.all()['obra-2'].page, 1);
  await a.sync.sync();
  assert.equal(remoteFile(acc).progress['obra-1'], undefined);

  // Lida de novo em "a": volta para os dois
  await sleep(20);
  a.store.update('obra-1', { page: 0, pages: 10, fraction: 0.1 });
  await a.sync.sync();
  await b.sync.sync();
  assert.equal(b.store.all()['obra-1'].page, 0);
});

test('os dois leram sem se falar: ninguém perde nada, mesmo se um gravar por cima do outro', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a');
  const b = await device(t, acc, 'b');
  a.store.update('obra-a', { page: 3, pages: 10, fraction: 0.4 });
  b.store.update('obra-b', { page: 8, pages: 10, fraction: 0.9 });
  await Promise.all([a.sync.sync(), b.sync.sync()]); // os dois ao mesmo tempo
  // Cada um tem o seu em disco; ao ler mais um pouco, confere de novo e o que faltava entra
  a.store.update('obra-a', { page: 4, pages: 10, fraction: 0.5 });
  b.store.update('obra-b', { page: 9, pages: 10, fraction: 1 });
  await a.sync.sync();
  await b.sync.sync();
  await a.sync.sync();
  for (const d of [a, b]) {
    assert.equal(d.store.all()['obra-a'].page, 4);
    assert.equal(d.store.all()['obra-b'].page, 9);
  }
  assert.deepEqual(Object.keys(remoteFile(acc).progress).sort(), ['obra-a', 'obra-b']);
  assert.equal((await a.telegram.listChannels()).filter((c) => c.title === PROGRESS_TITLE).length, 1);
});

test('lendo, o app grava sozinho depois da espera; ao fechar a obra, grava logo', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a', { pushMs: 700, soonMs: 30 });
  a.store.update('obra-1', { page: 1, pages: 10, fraction: 0.2 });
  await sleep(250);
  a.store.update('obra-1', { page: 2, pages: 10, fraction: 0.3 }); // virar páginas não adia a gravação
  assert.equal(fs.existsSync(path.join(acc, 'channel-3', 'messages.json')), false);
  await until(() => a.sync.status === 'ok' && !a.sync.s.dirty);
  assert.equal(remoteFile(acc).progress['obra-1'].page, 2);

  // Fechou a obra (ou saiu do app): não espera
  a.sync.pushMs = 60000;
  a.store.update('obra-1', { page: 5, pages: 10, fraction: 0.6 });
  a.sync.handlers()['progress:sync']();
  await until(() => !a.sync.s.dirty && !a.sync.running);
  assert.equal(remoteFile(acc).progress['obra-1'].page, 5);
  // Sem nada para gravar, o pedido não faz nada
  a.sync.handlers()['progress:sync']();
  assert.equal(a.sync.pushTimer, null);
});

test('o que foi lido antes de o app fechar segue para o canal na próxima abertura', async (t) => {
  const acc = account(t);
  const profile = tmpDir('alx-leitura-perfil-');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
  const first = await device(t, acc, 'a', { profile, loggedOut: true }); // leu sem conexão
  first.store.update('obra-1', { page: 4, pages: 10, fraction: 0.5 });
  first.store.setFinished('obra-9', true);
  first.store.setFinished('obra-9', false);
  first.store.flush();
  first.sync.flush();
  first.sync.stop();

  const again = await device(t, acc, 'a', { profile }); // abriu de novo, agora conectado
  assert.equal(again.sync.s.dirty, true);
  assert.ok(again.sync.s.removed['obra-9'] > 0);
  await again.sync.sync();
  assert.equal(remoteFile(acc).progress['obra-1'].page, 4);
  assert.ok(remoteFile(acc).removed['obra-9'] > 0);
});

test('quem já lia na versão antiga não perde nada: o progresso de cada aparelho sobe na primeira abertura', async (t) => {
  const acc = account(t);
  // Como a versão antiga deixava: só o progress.json em cada aparelho, sem nada no Telegram
  const old = (name, data) => {
    const profile = tmpDir(`alx-leitura-antiga-${name}-`);
    t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
    fs.writeFileSync(path.join(profile, 'progress.json'), JSON.stringify(data));
    return profile;
  };
  const phoneProfile = old('celular', {
    'gantz-01': { fraction: 1, page: 224, pages: 225, cfi: null, label: 'Pág. 225', finished: true, startedAt: 1000, updatedAt: 5000, days: [100, 200] },
    'gantz-02': { fraction: 1, page: 210, pages: 211, cfi: null, label: 'Pág. 211', finished: true, startedAt: 5000, updatedAt: 7000, days: [200] },
    'gantz-03': { fraction: 67 / 225, page: 66, pages: 225, cfi: null, label: 'Pág. 67', finished: false, startedAt: 7000, updatedAt: 9000, days: [300] },
  });
  const pcProfile = old('computador', {
    'gantz-01': { fraction: 0.1, page: 20, pages: 225, cfi: null, label: 'Pág. 21', finished: false, startedAt: 500, updatedAt: 800, days: [50] },
    'livro-x': { fraction: 0.4, page: null, pages: 0, cfi: 'epubcfi(/6/8!/4/2)', label: 'Capítulo 3', finished: false, startedAt: 600, updatedAt: 6000, days: [150] },
  });

  // Atualizou o celular primeiro: tudo o que ele tinha sobe sem a pessoa fazer nada
  const phone = await device(t, acc, 'celular', { profile: phoneProfile });
  assert.equal(phone.sync.s.dirty, true);
  assert.equal((await phone.sync.sync()).status, 'ok');
  assert.deepEqual(Object.keys(remoteFile(acc).progress).sort(), ['gantz-01', 'gantz-02', 'gantz-03']);

  // Depois o computador: recebe o do celular e manda o que só ele tinha
  const pc = await device(t, acc, 'computador', { profile: pcProfile });
  assert.equal((await pc.sync.sync()).status, 'ok');
  const onPc = pc.store.all();
  assert.equal(onPc['gantz-01'].finished, true);       // a leitura mais recente (a do celular) vale
  assert.equal(onPc['gantz-01'].startedAt, 500);       // e o começo mais antigo fica
  assert.deepEqual(onPc['gantz-01'].days, [50, 100, 200]);
  assert.equal(onPc['gantz-02'].finished, true);
  assert.equal(onPc['gantz-03'].page, 66);
  assert.equal(onPc['livro-x'].cfi, 'epubcfi(/6/8!/4/2)'); // o que só o computador tinha continua

  await phone.sync.sync();
  assert.equal(phone.store.all()['livro-x'].label, 'Capítulo 3');
  assert.equal(phone.store.all()['gantz-03'].page, 66);
  assert.deepEqual(Object.keys(remoteFile(acc).progress).sort(), ['gantz-01', 'gantz-02', 'gantz-03', 'livro-x']);
});

test('arquivo de uma versão mais nova do app: avisa e não grava por cima', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a');
  a.store.update('obra-1', { page: 1, pages: 10, fraction: 0.2 });
  await a.sync.sync();
  const dir = path.join(acc, 'channel-3');
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'messages.json'), 'utf8')).find((x) => x.type === 'catalog');
  const future = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 99, livros: [] })));
  fs.writeFileSync(path.join(dir, m.file), future);

  const b = await device(t, acc, 'b');
  b.store.update('obra-2', { page: 1, pages: 10, fraction: 0.2 });
  const st = await b.sync.sync();
  assert.equal(st.status, 'error');
  assert.match(st.error, /versão mais nova/);
  assert.deepEqual(fs.readFileSync(path.join(dir, m.file)), future);
  assert.equal(b.store.all()['obra-2'].page, 1); // o daqui continua aqui
});

test('a conta saiu: o progresso fica no aparelho e vai para o canal da conta que entrar', async (t) => {
  const acc = account(t);
  const a = await device(t, acc, 'a');
  a.store.update('obra-1', { page: 1, pages: 10, fraction: 0.2 });
  await a.sync.sync();
  a.sync.reset();
  assert.equal(a.sync.publicState().status, 'off');
  assert.equal(a.sync.s.messageId, null);
  assert.equal(a.store.all()['obra-1'].page, 1);
  fs.rmSync(path.join(acc, 'channel-3'), { recursive: true, force: true }); // "outra conta": sem o canal
  assert.equal((await a.sync.sync()).status, 'ok');
  assert.equal(remoteFile(acc).progress['obra-1'].page, 1);
});

test('a estante pessoal e o canal do progresso convivem na mesma conta', async (t) => {
  const acc = account(t);
  const tg = new FakeTelegramService({ dir: acc, getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await tg.connect();
  const shelf = tg.secondary();
  const reading = tg.secondary('channel-3');
  const s = await shelf.createChannel('Alexandria · Minha estante');
  const r = await reading.createChannel(PROGRESS_TITLE);
  assert.notEqual(s.id, r.id);
  await shelf.writeCatalog(Buffer.from('estante'), 'x', null);
  await reading.writeCatalog(Buffer.from('leitura'), 'x', null);
  assert.equal(String((await shelf.readCatalog()).data), 'estante');
  assert.equal(String((await reading.readCatalog()).data), 'leitura');
  // Abrir de novo pelo número acha cada um no seu lugar
  const again = tg.secondary('channel-3');
  await again.useChannel(r.id);
  assert.equal(String((await again.readCatalog()).data), 'leitura');
  await assert.rejects(() => again.useChannel(s.id), /não foi encontrado/);
  assert.throws(() => tg.secondary('channel-9'), /desconhecido/);
});
