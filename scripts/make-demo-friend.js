// Põe na demonstração a estante de uma amiga, para testar "Compartilhar a estante" sem uma
// segunda conta do Telegram:
//
//   node scripts/make-demo-friend.js
//
// Cria demo-data/amigos/3101 ("Estante de Marina Duarte") com as obras de demo-data/importar e
// mostra o link de convite de mentira, que é o que se cola em Minha estante › De amigos no
// leitor de demonstração (npm run demo, em reader/). Também põe uma pessoa de exemplo entre
// quem vê a estante da demonstração, para testar "Tirar o acesso".
//
// Não mexe no acervo nem na estante de demonstração; rodar de novo refaz só a estante da amiga.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const shared = path.join(root, 'reader', 'src', 'main', 'shared');
const { Shelf, SHELF_TITLE, aboutFor } = require(path.join(shared, 'shelf'));
const { FakeTelegramService } = require(path.join(shared, 'fake-telegram'));
const { StreamServer } = require(path.join(shared, 'stream-server'));
const { readJson, writeJsonAtomic } = require(path.join(shared, 'store'));
const { ReadingCache } = require(path.join(root, 'reader', 'src', 'main', 'library'));

const demo = path.join(root, 'demo-data');
const ID = '3101';
const INVITE = 'DemoEstanteDaMarina';
const FRIEND = 'Marina Duarte';
const until = async (fn, ms = 60000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error('não terminou a tempo'); await new Promise((r) => setTimeout(r, 80)); } };

(async () => {
  const importDir = path.join(demo, 'importar');
  if (!fs.existsSync(importDir)) throw new Error('Rode antes: node scripts/make-demo-data.js');
  // A amiga é outra conta de mentira, numa pasta temporária: a estante dela é montada pelo próprio app
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-demo-amiga-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-demo-amiga-perfil-'));
  const telegram = new FakeTelegramService({ dir: account, getConfig: () => ({ apiId: 1, apiHash: 'x', session: 's' }), saveSession: () => {}, latencyMs: 0 });
  await telegram.connect();
  await telegram.useChannel('1001');
  const stream = new StreamServer({ resolveFile: async () => { throw new Error('não usado'); }, resolveImage: async () => null });
  await stream.start();
  let channelId = '';
  const cache = new ReadingCache({ dir: path.join(profile, 'obras'), telegram, getChannelId: () => '1001' });
  const shelf = new Shelf({
    dir: path.join(profile, 'estante'), telegram, stream, ReadingCache, cache, pagesDir: path.join(profile, 'paginas'),
    getChannelId: () => channelId, setChannelId: (id) => { channelId = id; }, store: { publishDelayMs: 20, confirmDelayMs: 20 },
  });
  await shelf.create();
  const { files } = await shelf.offerPaths(fs.readdirSync(importDir).map((n) => path.join(importDir, n)));
  let added = 0;
  for (const f of files) {
    const draft = await shelf.analyze(f.token);
    if (draft.error) { console.log(`  (fora) ${f.name}: ${draft.error}`); continue; }
    const d = shelf.drafts.get(draft.id);
    const cover = d.cover?.file && fs.existsSync(d.cover.file) ? fs.readFileSync(d.cover.file) : null;
    await shelf.add(draft.id, { meta: {}, cover: cover && cover[0] === 0xff ? cover : null, width: 600, height: 900 });
    added++;
  }
  await until(() => { const s = shelf.publicState(); return s.works.every((w) => w.file) && !s.jobs.length; });
  await until(() => fs.existsSync(path.join(account, 'channel-2', 'catalog.json.gz')) && !shelf.store.publicStatus().dirty);
  shelf.flush();
  await stream.stop();

  const target = path.join(demo, 'amigos', ID);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(path.join(account, 'channel-2'), target, { recursive: true });
  writeJsonAtomic(path.join(target, 'info.json'), { id: ID, title: SHELF_TITLE, about: aboutFor(FRIEND), invite: INVITE, joined: false });

  // Quem já vê a estante da demonstração (se ela existir)
  const ownFile = path.join(demo, 'channel-2', 'info.json');
  const own = readJson(ownFile, null);
  if (own) writeJsonAtomic(ownFile, { ...own, members: [{ id: '501', name: 'Rafael Antunes', username: 'rafa_antunes' }], banned: [] });

  await new Promise((r) => setTimeout(r, 200));
  for (const d of [account, profile]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  console.log(`✓ Estante de ${FRIEND} com ${added} obras em demo-data/amigos/${ID}`);
  console.log(`  Link de convite para colar no leitor de demonstração: https://t.me/+${INVITE}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
