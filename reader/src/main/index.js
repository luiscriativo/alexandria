// Alexandria — processo principal do app de leitura.
'use strict';

const { app, ipcMain, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { AppCore, applyDevProfile } = require('./shared/app-core');
const { windowsIdentity } = require('./shared/win-shortcut');
const { CatalogManager } = require('./catalog-manager');
const { ProgressStore } = require('./progress-store');
const { ProgressSync } = require('./shared/progress-sync');
const { FavoritesStore } = require('./shared/favorites-store');
const { FavoritesSync } = require('./shared/favorites-sync');
const { ReadingCache, DownloadQueue, publicItem, asFormat } = require('./library');
const { BookOpener } = require('./books');
const { Shelf } = require('./shared/shelf');
const { FriendShelves } = require('./shared/friend-shelves');
const { RequestsClient } = require('./shared/requests-client');
const { ShelfResearch, MODELS } = require('./shared/shelf-research');
const { CoverPicks } = require('./shared/cover-picks');
const { keepAsIs } = require('./shared/image-size');
const review = require('./shared/review');
const { EXT_FORMAT } = require('./shared/formats');
const kindle = require('./kindle');
const nodemailer = require('nodemailer');
const { plural, formatBytes } = require('./shared/format');
const { catalogStats, findSeries } = require('./shared/catalog-view');
const { friendlyError } = require('./shared/errors');

applyDevProfile();
// Identidade no Windows (barra de tarefas e notificações) e atalho do Menu Iniciar com ícone
windowsIdentity({ appUserModelId: 'io.github.luiscriativo.alexandria', toastActivatorClsid: '{AD0A4172-B77D-4218-BCFE-17B835359D5E}' });
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const ZOOM = { normal: 1, large: 1.12, xlarge: 1.25 };
const GB = 1024 ** 3;
const oneOf = (list, label) => (v) => { if (!list.includes(v)) throw new Error(`${label} inválido`); return v; };

const core = new AppCore({
  appName: 'Alexandria',
  defaults: {
    theme: 'light', textSize: 'normal',
    comicMode: 'single', comicFit: 'height', comicDirection: 'auto', comicGap: true,
    pdfMode: 'scroll', pdfFit: 'width',
    bookFont: 'serif', bookSize: 19, bookTheme: 'paper', bookLayout: 'paginated', bookSpacing: 1.55, bookWidth: 720,
    libraryView: 'grid', librarySort: 'recent', seriesSort: 'name',
    downloadsDir: '', cacheLimitGb: 4,
    shelfChannelId: '', claudeModel: '', reviewBatch: review.BATCH_DEFAULT,
    kindleEmail: '', fromEmail: '', smtpProvider: 'gmail', smtpHost: kindle.PROVIDERS.gmail.host, smtpPort: kindle.PROVIDERS.gmail.port, smtpSecure: true,
  },
  secretKeys: ['smtpPassword'],
  settingsRules: {
    textSize: (v) => { if (!ZOOM[v]) throw new Error('Tamanho inválido'); core.win?.webContents.setZoomFactor(ZOOM[v]); return v; },
    comicMode: oneOf(['single', 'double', 'scroll'], 'Modo'),
    comicFit: oneOf(['height', 'width', 'page'], 'Ajuste'),
    comicDirection: oneOf(['auto', 'ltr', 'rtl'], 'Sentido'),
    comicGap: (v) => !!v,
    pdfMode: oneOf(['single', 'double', 'scroll'], 'Modo'),
    pdfFit: oneOf(['height', 'width', 'page'], 'Ajuste'),
    bookFont: oneOf(['serif', 'sans', 'mono', 'publisher'], 'Fonte'),
    bookSize: (v) => { const n = Number(v); if (!(n >= 12 && n <= 34)) throw new Error('Tamanho inválido'); return Math.round(n); },
    bookTheme: oneOf(['paper', 'white', 'sepia', 'night'], 'Tema'),
    bookLayout: oneOf(['paginated', 'scrolled'], 'Layout'),
    bookSpacing: (v) => { const n = Number(v); if (!(n >= 1.1 && n <= 2.2)) throw new Error('Espaçamento inválido'); return Math.round(n * 100) / 100; },
    bookWidth: (v) => { const n = Number(v); if (!(n >= 480 && n <= 1200)) throw new Error('Largura inválida'); return Math.round(n); },
    libraryView: oneOf(['grid', 'list'], 'Visualização'),
    librarySort: oneOf(['recent', 'title', 'year', 'series'], 'Ordem'),
    seriesSort: oneOf(['name', 'recent', 'count', 'year'], 'Ordem'),
    downloadsDir: (v) => String(v || ''),
    // Pesquisa com o Claude na estante pessoal: o modelo e quantas obras por vez
    claudeModel: oneOf(MODELS, 'Modelo'),
    reviewBatch: (v) => review.cleanBatch(v),
    cacheLimitGb: (v) => { const n = Number(v); if (![1, 2, 4, 8, 16, 32].includes(n)) throw new Error('Limite inválido'); setImmediate(() => cache?.trim()); return n; },
    kindleEmail: (v) => String(v || '').trim().slice(0, 200),
    fromEmail: (v) => String(v || '').trim().slice(0, 200),
    smtpProvider: oneOf([...Object.keys(kindle.PROVIDERS), 'other'], 'Conta de email'),
    smtpHost: (v) => String(v || '').trim().slice(0, 200),
    smtpPort: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('Porta inválida'); return n; },
    smtpSecure: (v) => !!v,
    // Senha de app (o Google mostra em grupos de 4 letras: os espaços não fazem parte)
    smtpPassword: (v) => String(v || '').replace(/\s+/g, '').slice(0, 200),
  },
  rendererDir: path.join(__dirname, '..', 'renderer'),
  preload: path.join(__dirname, 'preload.js'),
  icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
  window: { width: 1440, height: 900, minWidth: 1060, minHeight: 660 },
  extraChecks: async () => readerChecks(),
  isBusy: () => (shelf?.queue.isBusy() ? 'Há obras sendo enviadas para a sua estante.' : downloads?.isBusy() ? 'Há obras sendo baixadas.' : sender?.isBusy() ? 'Há obras sendo enviadas ao Kindle.' : null),
});

let catalog;
let progress;
let progressSync; // o progresso de leitura nos outros aparelhos da mesma conta (shared/main/progress-sync.js)
let favorites;
let favoritesSync; // os favoritos nos outros aparelhos da mesma conta (shared/main/favorites-sync.js)
let cache;
let downloads;
let opener;
let sender;
let research; // pesquisa dos dados das obras da estante com o Claude Code
let coverPicks; // capas que o Claude achou, guardadas na pasta do app até a pessoa escolher
let requests; // pedidos de obras a quem administra o acervo
let shelf; // a estante pessoal: as obras que a própria pessoa adiciona (shared/main/shelf.js)
let friends; // as estantes que amigos compartilharam com esta conta, só para ler (shared/main/friend-shelves.js)

const downloadsDir = () => core.settings.get('downloadsDir') || path.join(app.getPath('downloads'), 'Alexandria');
const works = () => catalog?.state.catalog?.works || [];
const workById = (id) => works().find((w) => w.id === id) || null;
/** Obra do acervo ou da estante pessoal. */
const anyWork = (id) => workById(id) || shelf?.getWork(id) || friends?.getWork(id) || null;

function readerChecks() {
  const st = catalog.state;
  const checks = [];
  const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix });
  if (st.status === 'ready') {
    const s = catalogStats(st.catalog);
    add('Acervo', 'catalog', 'Catálogo', st.warnings.length ? 'warn' : 'ok',
      `${plural(s.works, 'obra', 'obras')} (${plural(s.comics + s.manga, 'HQ', 'HQs')}, ${plural(s.books, 'livro', 'livros')}) em ${plural(s.series, 'série', 'séries')}.`
        + (st.warnings.length ? ` ${plural(st.warnings.length, 'obra ignorada', 'obras ignoradas')} por estar com problema.` : '')
        + (st.error ? ` Usando a cópia salva: ${st.error}` : ''),
      { id: 'reload-catalog', label: 'Atualizar' });
  } else if (st.status === 'no-catalog') {
    add('Acervo', 'catalog', 'Catálogo', 'warn', 'O canal ainda não tem um catálogo publicado. Ele é criado pelo Alexandria Admin.', { id: 'reload-catalog', label: 'Procurar de novo' });
  } else if (st.status === 'error') {
    add('Acervo', 'catalog', 'Catálogo', 'error', st.error, { id: 'reload-catalog', label: 'Tentar de novo' });
  } else {
    add('Acervo', 'catalog', 'Catálogo', 'busy', 'Carregando…', null);
  }
  const limit = core.settings.get('cacheLimitGb') * GB;
  const used = cache.size();
  add('Este computador', 'reading-cache', 'Obras guardadas para leitura', used > limit * 0.95 ? 'warn' : 'ok',
    `${formatBytes(used)} de ${formatBytes(limit)} (as lidas há mais tempo saem sozinhas). Mais ${formatBytes(opener.pagesSize())} em páginas de HQ já preparadas.`,
    used ? { id: 'clear-library', label: 'Limpar' } : null);
  let dirOk = true;
  try { fs.mkdirSync(downloadsDir(), { recursive: true }); fs.accessSync(downloadsDir(), fs.constants.W_OK); } catch { dirOk = false; }
  add('Este computador', 'downloads-dir', 'Pasta de downloads', dirOk ? 'ok' : 'error', dirOk ? downloadsDir() : `Não consigo gravar em ${downloadsDir()}.`, { id: dirOk ? 'open-downloads' : 'pick-downloads', label: dirOk ? 'Abrir' : 'Escolher outra' });
  return checks;
}

// ── Kindle ───────────────────────────────────────────────────────────────

const kindleConfig = () => ({
  kindleEmail: core.settings.get('kindleEmail'), fromEmail: core.settings.get('fromEmail'),
  smtpHost: core.settings.get('smtpHost'), smtpPort: core.settings.get('smtpPort'), smtpSecure: core.settings.get('smtpSecure'),
  password: core.settings.get('smtpPassword'),
});

/** Servidor de email da pessoa. Na demonstração, os emails viram arquivos .eml em demo-data/kindle-enviados. */
function kindleTransport(cfg) {
  if (core.demoDir) {
    const out = path.join(core.demoDir, 'kindle-enviados');
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true });
    return {
      verify: async () => true,
      sendMail: async (msg) => {
        const info = await t.sendMail(msg);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, `${Date.now()}.eml`), info.message);
        return info;
      },
    };
  }
  return nodemailer.createTransport({ host: cfg.smtpHost, port: Number(cfg.smtpPort), secure: !!cfg.smtpSecure, auth: { user: cfg.fromEmail.trim(), pass: cfg.password }, connectionTimeout: 20000 });
}

const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => {
  try { return await fn(...a); } catch (err) { return { ok: false, error: friendlyError(err) }; }
});

app.whenReady().then(async () => {
  core.init();
  const ud = app.getPath('userData');
  catalog = new CatalogManager({ dir: ud, telegram: core.telegram, getChannelId: () => core.settings.get('channelId') });
  progress = new ProgressStore(ud);
  progressSync = new ProgressSync({ dir: ud, store: progress, telegram: core.telegram });
  progressSync.on('progress', (all) => core.send('progress:changed', all));
  progressSync.on('state', (st) => core.send('progress:sync', st));
  favorites = new FavoritesStore(ud);
  favoritesSync = new FavoritesSync({ dir: ud, store: favorites, telegram: core.telegram, channel: progressSync.channel });
  favoritesSync.on('favorites', (all) => core.send('favorites:changed', all));
  favoritesSync.on('state', (st) => core.send('favorites:sync', st));
  cache = new ReadingCache({ dir: path.join(ud, 'obras'), telegram: core.telegram, getChannelId: () => core.settings.get('channelId'), getLimitBytes: () => core.settings.get('cacheLimitGb') * GB });
  downloads = new DownloadQueue({ telegram: core.telegram, cache, getDir: downloadsDir });
  opener = new BookOpener({ cache, stream: core.stream, pagesDir: path.join(ud, 'paginas') });
  sender = new kindle.KindleSender({ dir: ud, cache, getConfig: kindleConfig, makeTransport: kindleTransport });
  shelf = new Shelf({
    dir: path.join(ud, 'estante'), telegram: core.telegram, stream: core.stream, ReadingCache, cache, pagesDir: path.join(ud, 'paginas'),
    imageDir: path.join(core.cacheDir, 'images'),
    getChannelId: () => core.settings.get('shelfChannelId') || '', setChannelId: (id) => core.settings.set({ shelfChannelId: id || '' }),
    isPremium: () => !!core.telegram.status.user?.premium, writer: 'Alexandria',
  });
  shelf.on('state', (st) => core.send('shelf:state', st));
  shelf.on('fetch', (p) => core.send('book:fetch', p));
  shelf.on('pages', (p) => core.send('book:pages', p));
  shelf.on('toast', (kind, message) => core.toast(kind, message));
  friends = new FriendShelves({
    dir: path.join(ud, 'estantes-de-amigos'), telegram: core.telegram, stream: core.stream, ReadingCache, cache, pagesDir: path.join(ud, 'paginas'),
    imageDir: path.join(core.cacheDir, 'images'),
  });
  friends.on('state', (st) => core.send('friends:state', st));
  friends.on('fetch', (p) => core.send('book:fetch', p));
  friends.on('pages', (p) => core.send('book:pages', p));
  friends.on('toast', (kind, message) => core.toast(kind, message));
  // As capas achadas ficam como vieram da internet (o leitor não tem conversor de imagens no
  // processo principal): a tela mostra e, na escolhida, faz o JPEG de envio. Elas esperam a
  // pessoa decidir, mesmo depois de fechar o app: no máximo as de 52 obras, por 30 dias; ao
  // abrir, a pesquisa retoma as que ainda esperam e apaga o resto da pasta (ShelfResearch).
  coverPicks = new CoverPicks({ dir: () => path.join(ud, 'estante', 'capas-achadas'), imaging: keepAsIs, exposeFiles: true, keep: review.BATCH_MAX + 2, maxAge: 30 * 24 * 60 * 60 * 1000 });
  research = new ShelfResearch({
    shelf, dir: path.join(ud, 'estante'), otherWorks: works,
    picks: coverPicks, fileUrl: (file) => core.stream.registerLocal(file, 'image/*'),
    getSettings: () => ({ model: core.settings.get('claudeModel') || '', batch: core.settings.get('reviewBatch') || review.BATCH_DEFAULT, path: (!app.isPackaged && process.env.ALEXANDRIA_CLAUDE) || '' }), // em desenvolvimento, ALEXANDRIA_CLAUDE aponta outro executável (testes)
  });
  research.on('busy', (b) => core.send('shelf:busy', b));
  // As capas e os arquivos das estantes (a pessoal e as de amigos) saem pelo mesmo servidor
  // local, com a marca de cada uma no número
  const acervoFile = core.stream.resolveFile;
  const acervoImage = core.stream.resolveImage;
  core.stream.resolveFile = (id) => (shelf.ownsId(id) ? shelf.fileSource(id) : friends.ownsId(id) ? friends.fileSource(id) : acervoFile(id));
  core.stream.resolveImage = async (id) => {
    const from = shelf.ownsId(id) ? shelf : friends.ownsId(id) ? friends : null;
    if (!from) return acervoImage(id);
    const buffer = await from.image(id);
    return buffer?.length ? { buffer, mimeType: 'image/jpeg' } : null;
  };
  sender.on('item', (i) => core.send('kindle:item', i));
  sender.on('failed', (i) => core.notify('Não foi para o Kindle', `${i.title}: ${i.error}`));

  // Pedidos de obras a quem administra o acervo (shared/main/requests-client.js)
  requests = new RequestsClient({ dir: ud, telegram: core.telegram, getChannelId: () => core.settings.get('channelId'), getWorks: () => catalog.state.catalog?.works || [] });
  requests.on('state', (st) => core.send('requests:state', st));
  requests.on('arrived', (list) => core.send('requests:arrived', list));
  requests.on('removed', (list) => core.send('requests:removed', list));

  catalog.on('state', (st) => { core.send('catalog:state', st); requests.onCatalog(st); });
  catalog.on('updated', (c) => core.send('catalog:updated', { works: c.works.length }));
  cache.on('fetch', (p) => core.send('book:fetch', p));
  opener.on('pages', (p) => core.send('book:pages', p));
  downloads.on('item', (i) => core.send('dl:item', publicItem(i)));
  downloads.on('reset', (list) => core.send('dl:reset', list.map(publicItem)));
  downloads.on('changed', (s) => {
    core.send('dl:summary', { ...s, current: s.current ? publicItem(s.current) : null });
    if (core.win && !core.win.isDestroyed()) core.win.setProgressBar(s.overall == null ? -1 : Math.max(0.01, s.overall));
  });
  let doneInBatch = 0;
  downloads.on('done', () => { doneInBatch++; });
  downloads.on('failed', (i) => core.notify('Um download falhou', `${i.title}: ${i.error}`));
  downloads.on('idle', () => {
    if (doneInBatch) core.notify('Downloads concluídos', `${plural(doneInBatch, 'obra baixada', 'obras baixadas')} em ${downloadsDir()}. Clique para abrir a pasta.`, () => shell.openPath(downloadsDir()));
    doneInBatch = 0;
  });
  core.on('channel-ready', () => { catalog.loadCached(); catalog.refresh(); shelf.open(); friends.refresh().catch(() => {}); for (const s of [progressSync, favoritesSync]) { s.sync(); s.start(); } });
  core.on('channel-changed', () => { opener.closeAll(); catalog.reset(); });
  core.on('logged-out', () => { catalog.reset(); shelf.reset(); friends.reset(); progressSync.reset(); favoritesSync.reset(); });

  handle('catalog:get', () => {
    if (catalog.state.status === 'empty') catalog.loadCached();
    return catalog.state;
  });
  handle('catalog:refresh', async () => catalog.refresh({ force: true }));

  handle('progress:all', () => progress.all());
  handle('progress:update', (workId, pos) => progress.update(workId, pos));
  handle('progress:finished', (workId, finished) => { const r = progress.setFinished(workId, finished); progressSync.flushSoon(); return r; });
  for (const [channel, fn] of Object.entries({ ...progressSync.handlers(), ...favoritesSync.handlers() })) handle(channel, fn);

  handle('book:open', async (workId) => {
    const mine = shelf.getWork(workId);
    if (!mine && friends.getWork(workId)) return { ok: true, book: await friends.openWork(workId) };
    const w = mine || workById(workId);
    if (!w) return { ok: false, error: 'Esta obra não está mais no acervo.' };
    return { ok: true, book: await (mine ? shelf.openWork(w) : opener.open(w)) };
  });
  handle('book:close', (key) => { opener.close(key); shelf.opener.close(key); friends.closeBook(key); return { ok: true }; });
  // Fontes, mapas de caracteres e decodificadores (JBIG2/JPEG 2000) do PDF.js, servidos pelo
  // servidor local: o leitor de PDF busca com fetch(), que não lê arquivos file://
  core.stream.addStatic('pdfjs', path.dirname(require.resolve('pdfjs-dist/package.json')));
  handle('book:assets', () => ({ ok: true, pdfjs: `${core.stream.base()}/s/${core.stream.token}/pdfjs/` }));
  handle('book:cancel', (workId) => { cache.cancel(workId); shelf.cache.cancel(workId); friends.cancel(workId); return { ok: true }; });

  handle('library:status', () => ({
    ok: true, cacheBytes: cache.size(), pagesBytes: opener.pagesSize(), limitBytes: core.settings.get('cacheLimitGb') * GB,
    cached: [...[...works().filter((w) => cache.isCached(w)), ...shelf.works().filter((w) => shelf.isCached(w))].map((w) => w.id), ...friends.cachedIds()], downloadsDir: downloadsDir(),
  }));
  handle('library:clear', () => { opener.closeAll(); shelf.opener.closeAll(); friends.closeAll(); cache.clear(); opener.clearPages(); return { ok: true }; });
  handle('library:remove', (workId) => {
    if (!shelf.getWork(workId) && friends.getWork(workId)) { friends.removeCached(workId); return { ok: true }; }
    const w = anyWork(workId);
    if (w) (shelf.getWork(workId) ? shelf.cache : cache).remove(w);
    return { ok: true };
  });

  // Estante pessoal: as chamadas são as mesmas do Android; só escolher os arquivos é daqui
  for (const [channel, fn] of Object.entries({ ...shelf.handlers(), ...friends.handlers(), ...research.handlers(), ...requests.handlers() })) handle(channel, fn);
  // Arquivos e pastas soltos na tela (os caminhos vêm do próprio sistema, pelo preload)
  handle('shelf:drop', async (paths) => ({ ok: true, ...(await shelf.offerPaths(paths)) }));
  handle('shelf:pick', async () => {
    const r = await dialog.showOpenDialog(core.win, {
      title: 'Adicionar à minha estante', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'HQs e livros', extensions: Object.keys(EXT_FORMAT) }],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, files: shelf.offer(r.filePaths.map((p) => ({ path: p }))) };
  });

  // Itens: o id da obra, ou { id, format } para baixar outro formato dela
  handle('dl:add', (items) => {
    const list = (items || []).map((x) => (typeof x === 'string' ? workById(x) : asFormat(workById(x?.id), x?.format))).filter(Boolean);
    const n = downloads.add(list);
    return { ok: true, queued: n, skipped: list.length - n, dir: downloadsDir() };
  });
  handle('dl:series', (name) => {
    const s = findSeries(works(), name);
    if (!s) return { ok: false, error: 'Série não encontrada.' };
    const n = downloads.add(s.works);
    return { ok: true, queued: n, skipped: s.works.length - n, dir: downloadsDir() };
  });
  handle('kindle:status', () => ({ ok: true, history: sender.history(), items: sender.list(), providers: kindle.PROVIDERS, configError: kindle.configError(kindleConfig()) }));
  handle('kindle:verify', async () => { await sender.verify(); return { ok: true }; });
  handle('kindle:send', (workIds) => ({ ok: true, ...sender.add((workIds || []).map(workById)) }));
  handle('kindle:series', (name) => {
    const s = findSeries(works(), name);
    if (!s) return { ok: false, error: 'Série não encontrada.' };
    // As que ainda não foram, e só as que o Kindle recebe
    const list = s.works.filter((w) => !sender.history()[w.id] && !kindle.kindleFile(w).error);
    return { ok: true, ...sender.add(list), already: s.works.filter((w) => sender.history()[w.id]).length };
  });
  handle('dl:list', () => downloads.list().map(publicItem));
  handle('dl:cancel', (id) => { downloads.cancel(id); return { ok: true }; });
  handle('dl:cancelAll', () => { downloads.cancelAll(); return { ok: true }; });
  handle('dl:retry', (id) => { downloads.retry(id); return { ok: true }; });
  handle('dl:clearFinished', () => { downloads.clearFinished(); return { ok: true }; });
  handle('dl:reveal', (id) => {
    const i = downloads.list().find((x) => x.id === id);
    if (i?.path && fs.existsSync(i.path)) shell.showItemInFolder(i.path); else shell.openPath(downloadsDir());
    return { ok: true };
  });
  handle('dl:openItem', async (id) => {
    const i = downloads.list().find((x) => x.id === id);
    if (!i?.path || !fs.existsSync(i.path)) return { ok: false, error: 'O arquivo não está mais na pasta.' };
    const err = await shell.openPath(i.path);
    return err ? { ok: false, error: `Nenhum programa deste computador abre arquivos .${path.extname(i.path).slice(1)}.` } : { ok: true };
  });
  handle('dl:openFolder', () => { fs.mkdirSync(downloadsDir(), { recursive: true }); shell.openPath(downloadsDir()); return { ok: true }; });
  handle('dl:pickDir', async () => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Pasta para as obras baixadas', defaultPath: downloadsDir(), properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    core.settings.set({ downloadsDir: r.filePaths[0] });
    return { ok: true, dir: r.filePaths[0] };
  });

  const win = core.createWindow();
  // Voltou para a janela (pode ter lido no celular nesse meio-tempo): confere o progresso e os favoritos
  win.on('focus', () => { progressSync.check(); favoritesSync.check(); });
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(ZOOM[core.settings.get('textSize')] || 1));
  catalog.loadCached(); // mostra o acervo mesmo antes de conectar
  catalog.startPolling();
  friends.start();
  core.start().catch(() => {});
});

app.on('second-instance', () => core.showMain());
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  progress?.flush();
  progressSync?.stop();
  progressSync?.flush();
  favorites?.flush();
  favoritesSync?.stop();
  favoritesSync?.flush();
  shelf?.flush();
  catalog?.stop();
  friends?.stop();
  friends?.closeAll();
  opener?.closeAll();
  core.shutdown();
});
