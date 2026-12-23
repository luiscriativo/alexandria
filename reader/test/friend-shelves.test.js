// Compartilhar a estante: quem tem uma estante gera o link de convite; quem recebe o link entra
// e passa a ler as obras dela (shared/main/friend-shelves.js). Duas contas de mentira: a pasta
// do canal da estante de uma é o canal em que a outra entra.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Shelf, SHELF_TITLE, aboutFor, ownerFromAbout } = require('../src/main/shared/shelf');
const { FriendShelves } = require('../src/main/shared/friend-shelves');
const { FakeTelegramService } = require('../src/main/shared/fake-telegram');
const { inviteHash } = require('../src/main/shared/telegram');
const { StreamServer } = require('../src/main/shared/stream-server');
const { zipFolder } = require('../src/main/shared/zip');
const { ReadingCache } = require('../src/main/library');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('não aconteceu a tempo');
    await new Promise((r) => setTimeout(r, 40));
  }
};

/** Um aparelho de uma conta: perfil próprio, com a estante pessoal e as estantes de amigos. */
async function device(t, account, user) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `alx-amigos-${user.id}-`));
  const settings = { shelfChannelId: '' };
  const telegram = new FakeTelegramService({ dir: account, getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await telegram.connect();
  telegram.status = { ...telegram.status, user: { ...telegram.status.user, ...user } };
  await telegram.useChannel('1001');
  const stream = new StreamServer({ resolveFile: async () => { throw new Error('não usado'); }, resolveImage: async () => null });
  await stream.start();
  const cache = new ReadingCache({ dir: path.join(profile, 'obras'), telegram, getChannelId: () => '1001' });
  const shelf = new Shelf({
    dir: path.join(profile, 'estante'), telegram, stream, ReadingCache, cache, pagesDir: path.join(profile, 'paginas'),
    getChannelId: () => settings.shelfChannelId, setChannelId: (id) => { settings.shelfChannelId = id; },
    store: { publishDelayMs: 20, confirmDelayMs: 20 },
  });
  const friends = new FriendShelves({ dir: path.join(profile, 'estantes-de-amigos'), telegram, stream, ReadingCache, cache, pagesDir: path.join(profile, 'paginas'), imageDir: path.join(profile, 'capas') });
  const toasts = [];
  friends.on('toast', (kind, message) => toasts.push(message));
  t.after(async () => {
    shelf.opener.closeAll();
    friends.closeAll();
    friends.stop();
    shelf.flush();
    await stream.stop();
    await new Promise((r) => setTimeout(r, 120));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  return { shelf, friends, settings, profile, telegram, toasts, account };
}

async function addComic(d, name, meta) {
  const pages = path.join(d.profile, `paginas-${name}`);
  fs.mkdirSync(pages, { recursive: true });
  for (const p of ['pag 1.png', 'pag 2.png', 'pag 10.png']) fs.writeFileSync(path.join(pages, p), PNG);
  const file = path.join(d.profile, `${name}.cbz`);
  await zipFolder(pages, file, { withRoot: false });
  fs.rmSync(pages, { recursive: true, force: true });
  const [offer] = d.shelf.offer([{ path: file }]);
  const draft = await d.shelf.analyze(offer.token);
  const added = await d.shelf.add(draft.id, { meta, cover: PNG, width: 1, height: 1 });
  await until(() => { const s = d.shelf.publicState(); return s.works.find((w) => w.id === added.workId)?.file && !s.jobs.length; });
  await until(() => fs.existsSync(path.join(d.account, 'channel-2', 'catalog.json.gz')) && !d.shelf.store.publicStatus().dirty);
  return added.workId;
}

/** A conta "to" passa a enxergar, pelo convite, o canal da estante da conta "from". */
function reachable(to, from, id) {
  const dir = path.join(to, 'amigos', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ id, title: SHELF_TITLE, joined: false, dir: path.join(from, 'channel-2') }));
}

test('o nome de quem compartilha vai na descrição do canal; o link de convite é reconhecido em todos os feitios', () => {
  assert.equal(ownerFromAbout(aboutFor('Marina Duarte')), 'Marina Duarte');
  assert.equal(ownerFromAbout(aboutFor('')), '');
  assert.equal(ownerFromAbout('Obras que você adicionou no Alexandria.'), '');
  assert.equal(inviteHash('https://t.me/+AbCdEfGh1234'), 'AbCdEfGh1234');
  assert.equal(inviteHash('  t.me/joinchat/AAAAAEkk2WdoDrB4-Q8  '), 'AAAAAEkk2WdoDrB4-Q8');
  assert.equal(inviteHash('tg://join?invite=AbCdEfGh1234'), 'AbCdEfGh1234');
  assert.equal(inviteHash('https://t.me/alexandria'), '');
  assert.equal(inviteHash('qualquer coisa'), '');
});

test('compartilhar a estante: o amigo entra pelo link, lê, vê o que chega depois, e o dono tira o acesso', async (t) => {
  const contaA = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-amigos-conta-a-'));
  const contaB = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-amigos-conta-b-'));
  t.after(() => { for (const d of [contaA, contaB]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
  const marina = await device(t, contaA, { id: '10', name: 'Marina Duarte', username: 'marina' });
  const bia = await device(t, contaB, { id: '20', name: 'Bia Lopes', username: 'bia' });
  reachable(contaB, contaA, '7001');
  // Um canal qualquer com convite, que não é estante
  fs.mkdirSync(path.join(contaB, 'amigos', '7002'), { recursive: true });
  fs.writeFileSync(path.join(contaB, 'amigos', '7002', 'info.json'), JSON.stringify({ id: '7002', title: 'Clube do Livro', invite: 'ClubeDoLivro99', joined: false }));

  // A dona cria a estante, põe uma obra e pede o link
  await marina.shelf.create();
  const first = await addComic(marina, 'Zagor 012 (1980)', { title: 'O Vale Perdido', series: 'Zagor', number: '12', kind: 'comic' });
  const shared = await marina.shelf.share();
  assert.match(shared.link, /^https:\/\/t\.me\/\+\w+/);
  assert.deepEqual(shared.members, []);
  assert.equal((await marina.shelf.share()).link, shared.link, 'pedir de novo devolve o mesmo link');
  assert.match(JSON.parse(fs.readFileSync(path.join(contaA, 'channel-2', 'info.json'), 'utf8')).about, /^Estante de Marina Duarte\n/);

  // A amiga: nada ainda; link errado, vencido, de outra coisa e o da própria dona são recusados com o motivo
  assert.deepEqual((await bia.friends.refresh()).shelves, []);
  await assert.rejects(() => bia.friends.join('me adiciona aí'), /não parece um link de convite/);
  await assert.rejects(() => bia.friends.join('https://t.me/+NaoExisteMais123'), /não vale mais/);
  await assert.rejects(() => bia.friends.join('https://t.me/+ClubeDoLivro99'), /não é de uma estante do Alexandria/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(contaB, 'amigos', '7002', 'info.json'), 'utf8')).joined, false, 'não entra num canal que não é estante');
  await assert.rejects(() => marina.friends.join(shared.link), /sua própria estante/);

  // Entra pelo link: as obras aparecem com o nome de quem compartilhou
  const states = [];
  bia.friends.on('state', (st) => states.push(st.shelves.map((s) => s.status).join(',')));
  const joined = await bia.friends.join(shared.link);
  assert.deepEqual([joined.name, joined.label, joined.works, joined.already], ['Marina Duarte', 'Estante de Marina Duarte', 1, false]);
  assert.ok(states.includes('opening'), 'a tela é avisada enquanto a estante abre');
  let st = bia.friends.publicState();
  assert.deepEqual(st.shelves.map((s) => [s.id, s.label, s.status, s.count]), [['7001', 'Estante de Marina Duarte', 'ready', 1]]);
  const w = st.works[0];
  assert.deepEqual([w.id, w.title, w.mine, w.friend.name, w.friend.id], [first, 'O Vale Perdido', undefined, 'Marina Duarte', '7001']);
  assert.match(w.cover.messageId, /^a7001_\d+$/, 'a capa aponta para o canal da amiga');
  assert.equal((await bia.friends.join(shared.link)).already, true, 'colar o mesmo link de novo não duplica');
  assert.equal(bia.friends.publicState().shelves.length, 1);

  // Lê: capa e arquivo vêm do canal da dona
  assert.equal(bia.friends.ownsId(w.cover.messageId), true);
  assert.equal(bia.friends.ownsId('e12'), false);
  assert.equal(bia.friends.ownsId('12'), false);
  assert.deepEqual(await bia.friends.image(w.cover.messageId), PNG);
  const book = await bia.friends.openWork(first);
  assert.deepEqual([book.type, book.count], ['pages', 3]);
  assert.deepEqual(bia.friends.cachedIds(), [first]);
  bia.friends.closeBook(book.key);
  bia.friends.removeCached(first);
  assert.deepEqual(bia.friends.cachedIds(), []);
  // A amiga não mexe na estante: a estante pessoal dela nem existe
  assert.equal((await bia.shelf.open()).status, 'none');

  // A dona vê quem entrou
  assert.deepEqual((await marina.shelf.shareMembers()).members.map((m) => [m.id, m.name]), [['20', 'Bia Lopes']]);

  // O que a dona adiciona depois aparece sozinho na conferência seguinte
  const second = await addComic(marina, 'Zagor 013 (1980)', { title: 'A Ponte de Cipó', series: 'Zagor', number: '13', kind: 'comic' });
  st = await bia.friends.refresh();
  assert.deepEqual(st.works.map((x) => x.title).sort(), ['A Ponte de Cipó', 'O Vale Perdido']);
  assert.equal(st.shelves[0].count, 2);

  // Outro aparelho da amiga (mesma conta, perfil vazio): a estante já está lá, sem colar link
  const bia2 = await device(t, contaB, { id: '20', name: 'Bia Lopes', username: 'bia' });
  st = await bia2.friends.refresh();
  assert.deepEqual(st.shelves.map((s) => [s.label, s.count]), [['Estante de Marina Duarte', 2]]);
  // Fechar e abrir: a cópia guardada aparece antes de qualquer resposta do Telegram
  const again = new FriendShelves({ ...bia2.friends.o });
  again.account = '20';
  again._loadCached();
  assert.deepEqual(again.publicState().works.map((x) => x.id).sort(), [first, second].sort());

  // Sair pela própria amiga: some neste aparelho na hora e, no outro, na conferência seguinte
  const left = await bia2.friends.leave('7001');
  assert.equal(left.label, 'Estante de Marina Duarte');
  assert.deepEqual(bia2.friends.publicState().shelves, []);
  assert.equal(fs.existsSync(path.join(bia2.profile, 'estantes-de-amigos', '7001.json')), false, 'a cópia do catálogo sai junto');
  assert.deepEqual((await marina.shelf.shareMembers()).members, []);
  st = await bia.friends.refresh();
  assert.deepEqual([st.shelves, st.works], [[], []]);
  assert.match(bia.toasts.join(' | '), /não tem mais acesso à estante de Marina Duarte/);
  await assert.rejects(() => bia.friends.openWork(first), /não está mais na estante/);
  await assert.rejects(() => bia.friends.image(w.cover.messageId), /não está mais disponível/);

  // Entra de novo e a dona tira o acesso: a estante some e o link não serve mais para esta conta
  await bia.friends.join(shared.link);
  assert.equal(bia.friends.publicState().works.length, 2);
  assert.deepEqual((await marina.shelf.unshareWith('20')).members, []);
  st = await bia.friends.refresh();
  assert.deepEqual(st.shelves, []);
  await assert.rejects(() => bia.friends.join(shared.link), /tirou o acesso/);

  // Desativar o link: ninguém mais entra por ele; pedir de novo cria outro
  const contaC = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-amigos-conta-c-'));
  t.after(() => fs.rmSync(contaC, { recursive: true, force: true, maxRetries: 5 }));
  const caio = await device(t, contaC, { id: '30', name: 'Caio', username: 'caio' });
  reachable(contaC, contaA, '7001');
  await marina.shelf.stopSharing(shared.link);
  await assert.rejects(() => caio.friends.join(shared.link), /não vale mais/);
  const fresh = await marina.shelf.share();
  assert.notEqual(fresh.link, shared.link);
  assert.equal((await caio.friends.join(fresh.link)).works, 2);

  // A conta sai do app: nada das estantes de amigos fica para a próxima
  caio.friends.reset();
  assert.deepEqual([caio.friends.publicState().status, caio.friends.publicState().works], ['off', []]);
  assert.equal(fs.existsSync(path.join(caio.profile, 'estantes-de-amigos')), false);
});
