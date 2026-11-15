// Telegram no servidor: nada vai para o canal sozinho; "Enviar" manda capa, ficha e arquivo;
// a situação de cada obra (igual, mudou aqui, mudou no canal); trazer do canal para o HD; e
// "é a mesma obra" na importação. O canal aqui é o de mentira (shared/fake-telegram.js), e o
// "Admin de desktop" é um segundo CatalogStore publicando no mesmo canal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { CatalogStore } = require('../src/main/shared/catalog-store');
const { parseCatalog } = require('../src/main/shared/catalog');
const { makeCbz, jpeg, boot, wait } = require('./helpers');

const CREDS = { apiId: 123456, apiHash: '0123456789abcdef0123456789abcdef' };

function server(t) {
  const fakeDir = tmpDir('alexandria-canal-');
  const ref = {};
  const telegram = new FakeTelegramService({
    dir: fakeDir, latencyMs: 1,
    getConfig: () => ({ apiId: ref.settings.get('apiId'), apiHash: ref.settings.get('apiHash'), session: ref.settings.get('session') }),
    saveSession: (v) => ref.settings.set({ session: v }),
  });
  const s = boot({ core: { channel: { telegram, catalog: { publishDelayMs: 15, confirmDelayMs: 30 } } } });
  ref.settings = s.core.settings;
  t.after(() => s.core.shutdown());
  const events = [];
  s.core.on('event', (channel, data) => events.push({ channel, data }));
  const rpc = (channel, ...args) => s.core.invoke(channel, args);
  const messages = () => { try { return JSON.parse(fs.readFileSync(path.join(fakeDir, 'channel', 'messages.json'), 'utf8')); } catch { return []; } };
  const published = () => { const m = messages().find((x) => x.type === 'catalog'); return m ? parseCatalog(fs.readFileSync(path.join(fakeDir, 'channel', m.file))).catalog : null; };
  const stateOf = (id) => s.core.sync.stateOf(id)?.state;
  /** Um "Admin de desktop": outro app publicando no mesmo canal. */
  const admin = async () => {
    const a = new CatalogStore({ dir: tmpDir('alexandria-admin-'), telegram, getChannelId: () => '1001', writer: 'Alexandria Admin · teste', publishDelayMs: 5, confirmDelayMs: 20 });
    t.after(() => { clearTimeout(a.timer); clearTimeout(a.verifyTimer); });
    // Ele abre o canal depois de o servidor ter publicado o que tinha pendente
    await until(() => s.core.channel.catalog.publicStatus().state === 'synced', 'o servidor publicar');
    await a.load();
    return a;
  };
  return { ...s, telegram, fakeDir, ref, events, rpc, messages, published, stateOf, admin };
}

/** Servidor já com a conta e o canal abertos. */
async function connected(t) {
  const s = server(t);
  s.core.settings.set({ ...CREDS, session: 'demo-session', channelId: '1001' });
  assert.equal(await s.core.channel.ensureConnected(), true);
  assert.equal(s.core.channel.ready(), true);
  return s;
}

const until = async (fn, what = 'a condição') => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > 10000) throw new Error(`${what} não aconteceu`); await wait(20); } };

/** Guarda HQs no acervo (com capa) e devolve as obras. */
async function saved(s, names) {
  for (const [i, n] of names.entries()) await makeCbz(path.join(s.entrada, n), { pages: 2, color: { r: (40 + i * 53) % 255, g: (120 + i * 17) % 255, b: 90 } });
  await s.core.inbox.scan();
  const before = new Set(s.core.store.works.map((w) => w.id));
  const r = await s.core.inbox.commit([]);
  assert.deepEqual(r.failed, []);
  return s.core.store.works.filter((w) => !before.has(w.id)).sort((a, b) => a.title.localeCompare(b.title));
}

async function sendAll(s, works) {
  const r = await s.rpc('channel:send', works.map((w) => w.id));
  assert.equal(r.ok, true, r.error);
  await until(() => works.every((w) => s.stateOf(w.id) === 'synced'), 'o envio terminar');
  return r;
}

test('sem Telegram configurado: tudo funciona no HD, e pedir para enviar explica o que falta', async (t) => {
  const s = server(t);
  const [w] = await saved(s, ['Tex 012.cbz']);
  const st = await s.rpc('channel:state');
  assert.deepEqual([st.ok, st.ready, st.tg.hasCredentials, st.states, st.remote.length], [true, false, false, null, 0]);
  const r = await s.rpc('channel:send', [w.id]);
  assert.deepEqual([r.ok, r.code], [false, 'NO_TELEGRAM']);
  assert.match(r.error, /Configurações › Telegram/);
  const d = (await s.core.diagnostics()).find((c) => c.id === 'telegram');
  assert.equal(d.state, 'ok', 'o Telegram é opcional: não vira alerta');
  assert.match(d.detail, /opcional/);
  assert.equal((await s.rpc('reader:catalog')).catalog.works.length, 1);
});

test('entrar: credenciais, QR pelo navegador, escolher o canal; sair guarda o acervo como está', async (t) => {
  const s = server(t);
  assert.match((await s.rpc('tg:setCredentials', { apiId: 'abc', apiHash: 'x' })).error, /api_id é um número/);
  assert.match((await s.rpc('tg:setCredentials', { apiId: 123456, apiHash: 'curto' })).error, /32 caracteres/);
  const c = await s.rpc('tg:setCredentials', CREDS);
  assert.deepEqual([c.ok, c.status.state, c.status.hasCredentials], [true, 'logged-out', true]);
  // Nem as credenciais nem a sessão ficam em texto puro, nem voltam para a interface
  const disk = () => fs.readFileSync(path.join(s.configDir, 'settings.json'), 'utf8');
  assert.equal(disk().includes(CREDS.apiHash), false);
  assert.equal((await s.rpc('settings:get')).apiHash, undefined);

  const login = await s.rpc('tg:loginQr');
  assert.equal(login.ok, true, login.error);
  assert.ok(login.user.name);
  const qr = s.events.find((e) => e.channel === 'tg:qr').data;
  assert.match(qr.dataUrl, /^data:image\/png;base64,/);
  assert.equal(disk().includes('demo-session'), false, 'a sessão do Telegram fica criptografada');
  assert.equal((await s.rpc('tg:status')).state, 'ready');

  const list = await s.rpc('tg:channels');
  assert.ok(list.channels.some((x) => x.id === '1001'));
  assert.equal((await s.rpc('tg:selectChannel', '9999')).ok, false);
  const sel = await s.rpc('tg:selectChannel', '1001');
  assert.equal(sel.channel.title, 'Biblioteca de Alexandria');
  const st = await s.rpc('channel:state');
  assert.deepEqual([st.ready, st.tg.channelId, st.catalog.state, st.states], [true, '1001', 'empty', {}]);
  assert.equal(s.messages().length, 0, 'abrir o canal não publica nada');

  // O arquivo de configuração do Admin também serve (aqui, o mesmo canal: a sessão continua)
  const imp = await s.rpc('setup:importData', JSON.stringify({ kind: 'alexandria-setup', version: 1, ...CREDS, channelId: '1001', channelTitle: 'Biblioteca de Alexandria' }));
  assert.deepEqual([imp.ok, imp.channelTitle], [true, 'Biblioteca de Alexandria']);
  assert.match((await s.rpc('setup:importData', '{"kind":"outra coisa"}')).error, /não é uma configuração válida/);
  assert.equal(s.core.settings.get('session'), 'demo-session');

  assert.equal((await s.rpc('tg:logout')).ok, true);
  const out = await s.rpc('channel:state');
  assert.deepEqual([out.ready, out.tg.state], [false, 'logged-out']);
  assert.equal((await s.rpc('channel:send', ['x'])).code, 'NO_TELEGRAM');
});

test('nada vai para o canal sozinho; "Enviar" manda capa, ficha e arquivo, e a obra fica ligada pelo código', async (t) => {
  const s = await connected(t);
  const works = await saved(s, ['Tex 012.cbz', 'Zagor 003.cbz']);
  await wait(120);
  assert.equal(s.messages().length, 0, 'guardar no acervo não envia nada');
  assert.deepEqual((await s.rpc('channel:state')).states, { [works[0].id]: { state: 'local' }, [works[1].id]: { state: 'local' } });

  const r = await s.rpc('channel:send', [works[0].id, 'nao-existe']);
  assert.deepEqual([r.ok, r.queued, r.skipped], [true, 1, []]);
  assert.equal(s.stateOf(works[0].id), 'sending');
  await until(() => s.stateOf(works[0].id) === 'synced', 'o envio terminar');
  assert.equal(s.stateOf(works[1].id), 'local', 'só a que você pediu');

  await until(() => s.published()?.works[0]?.file, 'o catálogo publicado receber o arquivo');
  assert.deepEqual(s.messages().map((m) => m.type).sort(), ['catalog', 'document', 'photo']);
  const cat = s.published();
  assert.equal(cat.works.length, 1);
  const rw = cat.works[0];
  assert.equal(rw.id, works[0].id, 'o mesmo código nos dois lugares');
  assert.deepEqual([rw.title, rw.series, rw.number, rw.format, rw.pages, rw.fingerprint], [works[0].title, works[0].series, works[0].number, 'cbz', 2, works[0].fingerprint]);
  assert.match(cat.writer, /^Alexandria Servidor · /);
  const doc = s.messages().find((m) => m.type === 'document');
  assert.equal(rw.file.messageId, doc.id);
  assert.equal(rw.cover.messageId, s.messages().find((m) => m.type === 'photo').id);
  assert.match(doc.fileName, /^Tex nº 012.*\.cbz$/);
  assert.ok(fs.readFileSync(path.join(s.fakeDir, 'channel', doc.file)).equals(fs.readFileSync(path.join(s.core.store.dirOf(works[0]), works[0].local.file))));
  assert.equal('local' in rw, false, 'nada do HD vai para o catálogo do canal');

  // Pedir de novo não duplica; e a tela recebeu a situação
  const again = await s.rpc('channel:send', [works[0].id]);
  assert.deepEqual([again.queued, again.skipped[0].reason], [0, 'já está no canal']);
  const pushed = s.events.filter((e) => e.channel === 'channel:state').at(-1).data;
  assert.equal(pushed.states[works[0].id].state, 'synced');
  // Os avisos de andamento não repetem a lista do que só está no canal (ela pode ser enorme)
  const sent = s.events.filter((e) => e.channel === 'channel:state').map((e) => e.data);
  assert.ok(sent.some((x) => Array.isArray(x.remote)) && sent.some((x) => !('remote' in x)));
  assert.ok(sent.every((x) => x.remoteCount === 0));
  assert.equal((await s.core.diagnostics()).find((c) => c.id === 'tg-channel').state, 'ok');
});

test('mudou aqui → "Atualizar no Telegram"; mudou no canal (pelo Admin) → "Usar os dados do canal"', async (t) => {
  const s = await connected(t);
  const [w] = await saved(s, ['Tex 012.cbz']);
  await sendAll(s, [w]);

  // Edição no servidor depois do envio: o canal só muda quando você pede
  await s.rpc('work:update', w.id, { publisher: 'Editora Vecchi', year: 1975 });
  assert.deepEqual(s.core.sync.stateOf(w.id), { state: 'changed-here', what: ['dados'] });
  await wait(150);
  assert.equal(s.core.channel.catalog.getWork(w.id).publisher, '', 'editar no HD não mexe no canal');
  const push = await s.rpc('channel:push', w.id);
  assert.deepEqual([push.ok, push.state.state], [true, 'synced']);
  await until(() => s.published()?.works[0]?.publisher === 'Editora Vecchi', 'a ficha chegar ao canal');
  assert.equal(s.published().works[0].file.messageId > 0, true, 'o arquivo continua ligado');

  // Capa trocada aqui: a nova vai, a antiga sai do canal
  const oldCover = s.published().works[0].cover.messageId;
  await s.core.coverUpload('obra', w.id, await jpeg(80, 120, { r: 10, g: 10, b: 200 }));
  assert.deepEqual(s.core.sync.stateOf(w.id), { state: 'changed-here', what: ['capa'] });
  await s.rpc('channel:push', w.id);
  const newCover = s.core.channel.catalog.getWork(w.id).cover.messageId;
  assert.notEqual(newCover, oldCover);
  await until(() => !s.messages().some((m) => m.id === oldCover), 'a capa antiga sair do canal');
  assert.equal(s.stateOf(w.id), 'synced');

  // O Admin de desktop edita a mesma obra no canal
  const admin = await s.admin();
  admin.updateWork(w.id, { category: 'Faroeste', description: 'Tex persegue um bando.' }, { source: 'manual' });
  await admin.publish();
  await s.rpc('channel:refresh');
  assert.deepEqual(s.core.sync.stateOf(w.id), { state: 'changed-there', what: ['dados'] });
  assert.equal(s.core.store.getWork(w.id).category, '', 'o HD não muda sozinho');
  const pull = await s.rpc('channel:pull', w.id);
  assert.deepEqual([pull.ok, pull.work.category, pull.work.description, pull.work.publisher, pull.state.state], [true, 'Faroeste', 'Tex persegue um bando.', 'Editora Vecchi', 'synced']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.core.store.dirOf(pull.work), 'obra.json'), 'utf8')).work.category, 'Faroeste');

  // Os dois lados mudaram: você escolhe
  await s.rpc('work:update', w.id, { year: 1976 });
  admin.updateWork(w.id, { publisher: 'Vecchi' });
  await admin.publish();
  await s.rpc('channel:refresh');
  assert.equal(s.stateOf(w.id), 'changed-both');
  await s.rpc('channel:push', w.id);
  await until(() => s.published().works[0].year === 1976 && s.published().works[0].publisher === 'Editora Vecchi', 'a versão daqui valer no canal');
  assert.equal(s.stateOf(w.id), 'synced');

  // O registro de quem mudou sobrevive a religar
  await s.rpc('work:update', w.id, { year: 1977 });
  s.core.shutdown();
  const again = s.reopen();
  s.ref.settings = again.settings;
  t.after(() => again.shutdown());
  await again.channel.ensureConnected();
  assert.deepEqual(again.sync.stateOf(w.id), { state: 'changed-here', what: ['dados'] });
});

test('o servidor e o Admin publicam no mesmo canal sem um apagar o trabalho do outro', async (t) => {
  const s = await connected(t);
  const [a, b] = await saved(s, ['Tex 012.cbz', 'Zagor 003.cbz']);
  await sendAll(s, [a]);
  const admin = await s.admin();
  // Ao mesmo tempo: o Admin edita a obra A e o servidor envia a obra B
  admin.updateWork(a.id, { category: 'Faroeste' });
  const sending = s.rpc('channel:send', [b.id]);
  await Promise.all([admin.publish(), sending]);
  await until(() => s.stateOf(b.id) === 'synced', 'o envio de B terminar');
  await until(async () => { await admin.publish({ check: true }); const p = s.published(); return p.works.length === 2 && p.works.find((w) => w.id === a.id).category === 'Faroeste' && !!p.works.find((w) => w.id === b.id).file; }, 'as duas mudanças ficarem no canal');
  assert.equal(s.core.channel.catalog.publicStatus().conflict, null);
  assert.equal(admin.getWork(b.id).title, b.title, 'o Admin recebeu a obra enviada pelo servidor');
});

test('envio que falha: a obra mostra o erro e dá para tentar de novo', async (t) => {
  const s = await connected(t);
  const [w] = await saved(s, ['Tex 012.cbz']);
  const real = s.telegram.sendFile.bind(s.telegram);
  let fail = true;
  s.telegram.sendFile = async (...a) => { if (fail) throw new Error('ETIMEDOUT'); return real(...a); };
  s.core.channel.queue._sendWithRetry = async function (file, opts) { return this.telegram.sendFile(file, opts); }; // sem as esperas entre tentativas
  await s.rpc('channel:send', [w.id]);
  await until(() => s.stateOf(w.id) === 'failed', 'o envio falhar');
  const st = s.core.sync.stateOf(w.id);
  assert.ok(st.error);
  assert.equal(s.core.channel.catalog.getWork(w.id).file, null, 'a ficha chegou, o arquivo não');
  assert.ok(s.events.some((e) => e.channel === 'toast' && /falhou/.test(e.data.message)));
  assert.equal((await s.core.diagnostics()).find((c) => c.id === 'tg-queue').state, 'warn');
  fail = false;
  assert.equal((await s.rpc('channel:retry', w.id)).ok, true);
  await until(() => s.stateOf(w.id) === 'synced', 'a nova tentativa terminar');
  assert.ok(s.core.channel.catalog.getWork(w.id).file.messageId > 0);
  assert.equal(s.messages().filter((m) => m.type === 'document').length, 1);
});

test('obra que só está no canal: aparece na biblioteca e pode ser trazida para o HD, inteira', async (t) => {
  const s = await connected(t);
  const [w, other] = await saved(s, ['Tex 012.cbz', 'Zagor 003.cbz']);
  await sendAll(s, [w]);
  const original = fs.readFileSync(path.join(s.core.store.dirOf(w), w.local.file));
  // Sai do HD (lixeira): no canal continua
  await s.rpc('work:trash', w.id);
  let st = await s.rpc('channel:state');
  assert.deepEqual(Object.keys(st.states), [other.id]);
  assert.equal(st.remote.length, 1);
  assert.deepEqual([st.remote[0].id, st.remote[0].title, st.remote[0].hasFile, st.remote[0].size, st.remote[0].formats], [w.id, w.title, true, original.length, ['cbz']]);

  // Na biblioteca de leitura: está lá, marcada como só do Telegram, sem arquivo para abrir
  const lib = (await s.rpc('reader:catalog')).catalog.works;
  const shown = lib.find((x) => x.id === w.id);
  assert.deepEqual([lib.length, shown.remote, shown.file, shown.remoteReady], [2, true, null, true]);
  assert.match(shown.cover.messageId, /^canal-\d+$/);
  assert.equal(lib.find((x) => x.id === other.id).remote, undefined);
  assert.match((await s.rpc('reader:book:open', w.id)).error, /não está mais no acervo/);
  // A capa vem do canal e fica guardada nas configurações (não no HD)
  const img = await s.core.channel.imageFile(Number(shown.cover.messageId.slice(6)));
  assert.ok(img.startsWith(s.configDir) && fs.statSync(img).size > 100);

  assert.equal((await s.rpc('channel:bring', [other.id])).code, 'EMPTY', 'só o que não está no HD');
  const r = await s.rpc('channel:bring', [w.id]);
  assert.deepEqual([r.ok, r.queued], [true, 1]);
  await until(() => !!s.core.store.getWork(w.id) && !s.core.sync.bringing, 'a obra chegar ao HD');
  const back = s.core.store.getWork(w.id);
  assert.deepEqual([back.id, back.title, back.series, back.number, back.format, back.pages], [w.id, w.title, w.series, w.number, 'cbz', 2]);
  assert.ok(fs.readFileSync(path.join(s.core.store.dirOf(back), back.local.file)).equals(original), 'o arquivo volta idêntico');
  assert.ok(back.local.cover && fs.existsSync(path.join(s.core.store.dirOf(back), back.local.cover)));
  assert.equal(s.stateOf(w.id), 'synced');
  st = await s.rpc('channel:state');
  assert.deepEqual([st.remote.length, st.bringing], [0, null]);
  assert.deepEqual(fs.readdirSync(path.join(s.libraryDir, '.tmp')).filter((n) => n === 'canal'), [], 'nada de sobra nos temporários');
  assert.ok(s.events.some((e) => e.channel === 'toast' && /1 obra trazida/.test(e.data.message)));
  assert.equal((await s.rpc('reader:book:open', w.id)).ok, true, 'agora abre para ler');
  assert.equal(s.messages().filter((m) => m.type === 'document').length, 1, 'trazer não reenvia nada');
});

test('importar o que já está no canal: "é a mesma obra" liga em vez de duplicar', async (t) => {
  const s = await connected(t);
  const [w] = await saved(s, ['Tex 012.cbz']);
  await sendAll(s, [w]);
  await s.rpc('work:update', w.id, { publisher: 'Editora Vecchi' });
  await s.rpc('channel:push', w.id);
  const bytes = fs.readFileSync(path.join(s.core.store.dirOf(w), w.local.file));
  await s.rpc('work:trash', w.id);

  // O mesmo arquivo chega de novo pela entrada: é a mesma obra, sem perguntar
  fs.writeFileSync(path.join(s.entrada, 'tex 012 (copia).cbz'), bytes);
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(s.entrada, 'tex 012 (copia).cbz'), old, old);
  // E uma edição parecida (outro arquivo, mesma série e número): espera a escolha
  await makeCbz(path.join(s.entrada, 'Tex 012 (outro scan).cbz'), { pages: 3, color: { r: 1, g: 2, b: 3 } });
  let st = (await s.rpc('import:scan')).state;
  const same = st.drafts.find((d) => /copia/.test(d.name));
  const like = st.drafts.find((d) => /outro scan/.test(d.name));
  assert.deepEqual([same.duplicateOf.channel, same.duplicateOf.type, same.duplicateOf.action, same.duplicateOf.workId], [true, 'same', 'link', w.id]);
  assert.deepEqual([like.duplicateOf.channel, like.duplicateOf.type, like.duplicateOf.action], [true, 'version', 'ask']);
  assert.match((await s.rpc('import:resolve', like.id, 'replace')).error, /Opção inválida/);
  st = (await s.rpc('import:resolve', like.id, 'new')).state;
  assert.equal(st.drafts.find((d) => d.id === like.id).duplicateOf.action, 'new');

  const r = await s.rpc('import:commit', []);
  assert.deepEqual([r.ok, r.linked, r.saved, r.failed], [true, 1, 1, []]);
  const linked = s.core.store.getWork(w.id);
  assert.ok(linked, 'entrou no HD com o código da obra do canal');
  assert.equal(linked.publisher, 'Editora Vecchi', 'com a ficha que está no canal');
  assert.equal(s.stateOf(w.id), 'synced');
  const fresh = s.core.store.works.find((x) => x.id !== w.id);
  assert.equal(s.stateOf(fresh.id), 'local', 'a outra é uma obra nova, só no HD');
  assert.equal((await s.rpc('channel:state')).remote.length, 0);
  assert.equal(s.messages().filter((m) => m.type === 'document').length, 1, 'nada foi reenviado');
});
