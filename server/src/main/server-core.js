// Núcleo do servidor: o equivalente, sem Electron, ao app-core.js dos apps de desktop.
//
// A interface web conversa com o servidor do mesmo jeito que as janelas conversam com o
// processo principal: chama funções por nome (handle → /api/rpc/<canal>) e recebe avisos
// (send → eventos). Assim as telas e a lógica dos dois apps podem vir para cá aos poucos sem
// serem reescritas.
//
// Ele junta as peças: configurações (com os segredos criptografados), guarda da biblioteca no
// HD, acervo, importação, leitura, pesquisa com o Claude, canal do Telegram e o diagnóstico.
'use strict';

const fs = require('fs');
const os = require('os');
const dns = require('dns');
const path = require('path');
const { EventEmitter } = require('events');
const { SettingsStore } = require('./shared/store');
const { friendlyError, isCancel, userError } = require('./shared/errors');
const { formatBytes } = require('./shared/format');
const md = require('./shared/metadata');
const wm = require('./shared/work-meta');
const duplicates = require('./shared/duplicates');
const covers = require('./shared/covers');
const { SecretBox } = require('./secret-box');
const { LibraryVolume } = require('./library-volume');
const { LibraryStore } = require('./library-store');
const { Inbox } = require('./inbox');
const { ConvertService } = require('./convert-service');
const { Imaging } = require('./imaging');
const { Reading } = require('./reading');
const { ReaderRequests } = require('./requests');
const { ClaudeService } = require('./claude-service');
const { Research } = require('./research');
const { CoverPicks } = require('./cover-picks');
const { Channel } = require('./channel');
const { ChannelSync } = require('./channel-sync');

const GB = 1024 ** 3;

class ServerCore extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.appName
   * @param {string} o.version
   * @param {string} o.configDir      configurações, sessões e filas (disco do Zima)
   * @param {string} o.libraryDir     a biblioteca (HD externo)
   * @param {object} [o.volume]       opções extras da guarda do HD (testes)
   * @param {boolean} [o.manageTmp]   aponta os temporários do processo para a biblioteca (padrão: sim)
   */
  constructor(o) {
    super();
    this.o = o;
    this.appName = o.appName;
    this.version = o.version;
    this.configDir = path.resolve(o.configDir);
    this.libraryDir = path.resolve(o.libraryDir);
    this.handlers = new Map();
    this.startedAt = Date.now();
  }

  init() {
    fs.mkdirSync(this.configDir, { recursive: true });
    this.secrets = new SecretBox(path.join(this.configDir, 'chave.bin'));
    this.settings = new SettingsStore(path.join(this.configDir, 'settings.json'), {
      defaults: { theme: 'system', libraryId: null, timezone: '', apiId: null, channelId: null, channelTitle: '', claudeOn: true, claudeModel: '', claudeInstructions: '', descriptionMax: 600, reviewBatch: 10, claudeTokenAt: null, claudeTokenHint: '', claudeTest: null },
      secretKeys: ['apiHash', 'session', 'claudeToken', 'googleBooksKey'],
      crypto: { encrypt: (t) => this.secrets.encrypt(t), decrypt: (s) => this.secrets.decrypt(s) },
    });
    this.library = new LibraryVolume({
      dir: this.libraryDir, configDir: this.configDir, appVersion: this.version,
      getId: () => this.settings.get('libraryId'),
      setId: (id) => this.settings.set({ libraryId: id || null }),
      ...(this.o.volume || {}),
    });
    // Fuso: vale o que o Zima informou (TZ); sem ele, o que o navegador mandou da última vez
    this.hostTz = process.env.TZ || '';
    if (!this.hostTz && this.settings.get('timezone') && this.o.manageTz !== false) process.env.TZ = this.settings.get('timezone');
    this.imaging = this.o.imaging || new Imaging();
    this.store = new LibraryStore({ library: this.library, configDir: this.configDir, imaging: this.imaging, log: (m) => this.log(m), ...(this.o.store || {}) });
    this.inbox = new Inbox({ library: this.library, store: this.store, imaging: this.imaging, configDir: this.configDir, log: (m) => this.log(m), ...(this.o.inbox || {}) });
    this.reading = new Reading({ store: this.store, configDir: this.configDir, log: (m) => this.log(m) });
    this.reading.on('pages', (p) => this.send('book:pages', p));
    this.claude = new ClaudeService({ settings: this.settings, configDir: this.configDir, log: (m) => this.log(m), ...(this.o.claude || {}) });
    // Capas para escolher (de dentro do arquivo ou achadas pelo Claude): nos temporários da biblioteca
    this.picks = new CoverPicks({
      dir: () => (this.library.current().state === 'ok' ? path.join(this.libraryDir, '.tmp', 'capas-escolha') : path.join(this.configDir, 'capas-escolha')),
      imaging: this.imaging, log: (m) => this.log(m),
      // As capas achadas esperam a escolha: no máximo as de 52 obras, por 30 dias
      keep: 52, maxAge: 30 * 24 * 60 * 60 * 1000,
    });
    this.research = new Research({ claude: this.claude, store: this.store, picks: this.picks, configDir: this.configDir, log: (m) => this.log(m) });
    this.research.on('job', (j) => this.send('claude:job', j));
    // Telegram: opcional, e só recebe obras quando você pede (ver channel-sync.js)
    this.channel = new Channel({ settings: this.settings, configDir: this.configDir, appName: this.appName, version: this.version, fakeDir: process.env.ALEXANDRIA_TELEGRAM_FALSO || '', log: (m) => this.log(m), ...(this.o.channel || {}) });
    this.sync = new ChannelSync({ channel: this.channel, store: this.store, library: this.library, log: (m) => this.log(m) });
    this.inbox.channelWorks = () => this.sync.remoteOnly();
    this.inbox.on('linked', (w) => this.sync.linked(w));
    this.reading.remoteWorks = () => this.sync.remoteOnly();
    this.reading.remoteSeries = () => this.channel.catalog.catalog?.series || [];
    // Pedidos de obras feitos no visualizador (ficam na pasta pedidos/ da biblioteca; o Admin de desktop lê de lá)
    this.requests = new ReaderRequests({
      libraryDir: this.libraryDir, isReady: () => this.library.current().state === 'ok',
      getWorks: () => this.reading.catalogState({ remote: false }).catalog?.works || [],
      googleKey: () => this.settings.get('googleBooksKey') || '',
    });
    this.channel.on('status', (st) => this.send('tg:status', st));
    this.channel.on('qr', (q) => this.send('tg:qr', q));
    this.channel.on('password-needed', (p) => this.send('tg:password-needed', p));
    this.channel.on('password-error', (p) => this.send('tg:password-error', p));
    this.channel.on('toast', (kind, msg) => this.toast(kind, msg));
    this.sync.on('toast', (kind, msg) => this.toast(kind, msg));
    this.sync.on('changed', () => this.send('channel:state', this.sync.publicState({ lean: true })));
    this.sync.on('bring-progress', (p) => this.send('channel:bring', p));
    this.sync.on('work', (w) => this.send('work:saved', w));
    this.sync.on('brought', ({ brought, failed, canceled }) => {
      if (brought) this.toast('success', `${brought} ${brought === 1 ? 'obra trazida' : 'obras trazidas'} do Telegram para o HD.`);
      if (failed.length) this.toast('error', `${failed.length} ${failed.length === 1 ? 'obra não pôde' : 'obras não puderam'} ser trazida${failed.length === 1 ? '' : 's'}: ${failed[0].title} (${failed[0].error})`);
      if (canceled && !brought) this.toast('info', 'Nada foi trazido: o pedido foi interrompido.');
    });
    this.library.on('status', (st) => { this._useLibraryTmp(st); this._onLibrary(st); this.send('library:status', st); });
    // Avisos pequenos: a interface guarda a lista e recebe só o que mudou (o acervo pode ter milhares de obras)
    this.store.on('reconciled', (r) => { this.send('catalog:reconciled', r); if (r.adopted || r.moved || r.missing) this.send('catalog:reload', null); });
    this.inbox.on('state', (s) => this.send('import:state', s));
    this.inbox.on('progress', (p) => this.send('import:progress', p));
    this.inbox.on('draft', (d) => this.send('import:draft', d));
    // Converter e juntar obras do acervo
    this.convert = new ConvertService({ library: this.library, store: this.store, inbox: this.inbox, imaging: this.imaging, log: (m) => this.log(m) });
    this.convert.on('state', (st) => this.send('convert:state', st));
    this.convert.on('work', (w) => this.send('work:saved', w));
    this.inbox.on('saved', (x) => { this.send('import:saved', { draftId: x.draftId }); this.send('work:saved', x.work); });
    this.registerHandlers();
  }

  log(msg) { (this.o.log || (() => {}))(msg); }

  start() {
    const st = this.library.inspect();
    if (st.state === 'ok') this.library.prepare();
    this._useLibraryTmp(st);
    this._onLibrary(st);
    this.library.watch();
    this.channel.start();
    return st;
  }

  /** A biblioteca ligou (ou trocou): abre o acervo e a lista de importação e confere com o HD em segundo plano. */
  _onLibrary(st) {
    if (st.state !== 'ok' && st.state !== 'readonly') return;
    if (this.store.loaded && this.store.libraryId === st.id) return;
    try {
      this.store.load();
      this.inbox.load();
    } catch (err) { this.log(`não foi possível abrir o acervo: ${friendlyError(err)}`); return; }
    this.send('catalog:reload', null);
    if (st.state === 'ok') {
      const purged = this.store.purgeTrash();
      if (purged) this.log(`lixeira: ${purged} ${purged === 1 ? 'item apagado' : 'itens apagados'} (mais de 30 dias)`);
      this.store.reconcile().then((r) => { if (r.adopted || r.moved || r.missing || r.incomplete) this.log(`acervo conferido: ${JSON.stringify(r)}`); }).catch((err) => this.log(`conferência do acervo falhou: ${friendlyError(err)}`));
    }
  }

  shutdown() {
    this.research?.shutdown();
    this.sync?.shutdown();
    this.channel?.shutdown();
    this.library?.stop();
    this.inbox?.stop();
    this.inbox?.flush();
    this.store?.flush();
    this.reading?.shutdown();
    this.picks?.clear();
  }

  /**
   * Os temporários do app (extrações, capas em preparo) vão para dentro da biblioteca, no
   * mesmo disco das obras — nunca para o disco pequeno do sistema. Sem a biblioteca, ficam
   * na pasta de configurações.
   */
  _useLibraryTmp(st) {
    if (this.o.manageTmp === false) return;
    const dir = st?.state === 'ok' ? path.join(this.libraryDir, '.tmp') : path.join(this.configDir, 'tmp');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
    process.env.TMPDIR = dir;
    process.env.TMP = dir;
    process.env.TEMP = dir;
  }

  // ── Ponte com a interface ────────────────────────────────────────────────

  handle(channel, fn) { this.handlers.set(channel, fn); }

  /** Chama uma função pelo nome. Nunca lança: erro vira { ok: false, error } com texto para a pessoa. */
  /** `who.userId`: o usuário do visualizador que pediu (null = o administrador). */
  async invoke(channel, args = [], who = null) {
    const fn = this.handlers.get(channel);
    if (!fn) return { ok: false, error: 'Esta função não existe nesta versão do servidor.', code: 'UNKNOWN_CHANNEL' };
    try { return await fn.apply({ userId: who?.userId || null, userName: who?.userName || '' }, Array.isArray(args) ? args : []); } catch (err) {
      if (isCancel(err)) return { ok: false, canceled: true };
      return { ok: false, error: friendlyError(err), code: err?.code };
    }
  }

  /** Aviso para todas as abas abertas. */
  send(channel, data) { this.emit('event', channel, data); }
  toast(kind, message) { this.send('toast', { kind, message }); }

  info() {
    return {
      name: this.appName, version: this.version, platform: process.platform, arch: process.arch, node: process.versions.node,
      server: true, hostname: os.hostname(), startedAt: this.startedAt,
      // As telas do leitor montam o endereço da capa com este começo + o identificador da obra
      imageBase: '/media/capa/',
    };
  }

  registerHandlers() {
    const lib = this.library;
    this.handle('app:info', () => this.info());
    this.handle('settings:get', () => this.settings.publicView());
    this.handle('settings:set', (patch) => {
      const clean = {};
      if (patch && 'theme' in patch) {
        if (!['system', 'light', 'dark'].includes(patch.theme)) throw userError('Tema inválido.', 'INVALID');
        clean.theme = patch.theme;
      }
      this.settings.set(clean);
      return { ok: true, settings: this.settings.publicView() };
    });
    this.handle('diag:run', (opts) => this.diagnostics(opts || {}));
    // O navegador informa o fuso de quem está usando: sem TZ vindo do Zima, o servidor passa a usá-lo
    this.handle('app:timezone', (tz) => {
      const name = String(tz || '');
      try { new Intl.DateTimeFormat('pt-BR', { timeZone: name }); } catch { throw userError('Fuso horário desconhecido.', 'INVALID'); }
      if (!name || this.hostTz || this.o.manageTz === false) return { ok: true, applied: false, timezone: this.hostTz || this.settings.get('timezone') || '' };
      if (this.settings.get('timezone') !== name) this.settings.set({ timezone: name });
      process.env.TZ = name;
      return { ok: true, applied: true, timezone: name };
    });
    this.handle('library:status', () => lib.inspect());
    this.handle('library:init', (opts) => ({ ok: true, status: this._afterLibraryChange(lib.init(opts || {})) }));
    this.handle('library:adopt', (opts) => ({ ok: true, status: this._afterLibraryChange(lib.adopt(opts || {})) }));
    this.handle('library:forget', () => ({ ok: true, status: lib.forget() }));
    this.handle('library:repair', () => ({ ok: true, status: this._afterLibraryChange(lib.repair()) }));

    // Acervo
    const store = this.store;
    this.handle('catalog:get', () => ({ ok: true, loaded: store.loaded, ...store.publicCatalog() }));
    this.handle('catalog:reconcile', async () => ({ ok: true, report: await store.reconcile() }));
    this.handle('work:update', (id, patch, opts) => {
      const work = store.updateWork(id, wm.cleanMeta(patch, store.works), { source: opts?.source === 'claude' ? 'claude' : 'manual' });
      this.send('work:saved', work);
      return { ok: true, work };
    });
    this.handle('work:trash', (id) => {
      const r = store.trashWork(id);
      this.send('work:removed', { id });
      return { ok: true, trashed: r.trashed };
    });
    const saved = (work) => { this.send('work:saved', work); return { ok: true, work }; };
    // Várias obras de uma vez: só os campos que vieram mudam
    this.handle('work:bulk', (ids, patch) => {
      const clean = wm.cleanMeta(patch, store.works);
      const failed = [];
      let count = 0;
      for (const id of Array.isArray(ids) ? ids : []) {
        try { this.send('work:saved', store.updateWork(id, clean, { source: 'manual' })); count++; } catch (err) { failed.push(friendlyError(err)); }
      }
      return { ok: true, count, failed };
    });
    this.handle('work:trashMany', (ids) => {
      let count = 0;
      for (const id of Array.isArray(ids) ? ids : []) { store.trashWork(id); this.send('work:removed', { id }); count++; }
      return { ok: true, count };
    });
    // Repetidas dentro do acervo: os grupos, e "são obras diferentes" (o par não é mais apontado)
    this.handle('work:duplicates', () => ({ ok: true, groups: duplicates.repeatedGroups(store.works) }));
    this.handle('work:distinct', (ids) => {
      const changed = store.markDistinct(Array.isArray(ids) ? ids : []);
      for (const w of changed) this.send('work:saved', w);
      return { ok: true, changed: changed.length };
    });
    this.handle('work:setCover', async (id, source) => {
      if (source?.kind === 'remove') return saved(await store.setCover(id, null));
      // Uma das capas para escolher (de dentro do arquivo ou achada pelo Claude)
      if (source?.kind === 'pick') return saved(await store.setCover(id, this.picks.need(source.set, source.name)));
      if (source?.kind !== 'url') throw userError('Origem de capa desconhecida.', 'INVALID');
      lib.assertWritable();
      // Baixa para os temporários da biblioteca, vira a capa e o arquivo baixado some
      const dir = path.join(this.libraryDir, '.tmp', 'capas');
      let found = null;
      await covers.fetchCandidates({ images: [String(source.url || '')], dir, imaging: this.imaging, onFound: (c) => { found = found || c; } });
      if (!found) throw userError('Não foi possível baixar essa capa.', 'COVER');
      try { return saved(await store.setCover(id, found.file)); } finally { fs.rm(found.file, { force: true }, () => {}); }
    });
    // As imagens de dentro dos arquivos da obra (o principal e os outros formatos), para escolher a capa
    this.handle('work:coverPicks', async (id) => {
      const w = store.getWork(id);
      if (!w?.local) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
      const dir = store.dirOf(w);
      const files = [{ file: path.join(dir, w.local.file), format: w.format }, ...(w.local.alternates || []).map((a) => ({ file: path.join(dir, a.file), format: a.format }))]
        .filter((f) => fs.existsSync(f.file));
      if (!files.length) throw userError('O arquivo desta obra não foi encontrado no HD.', 'MISSING');
      return { ok: true, ...(await this.picks.fromFiles(files)) };
    });
    this.handle('work:findCover', (id) => this.research.findCover(id));
    this.handle('convert:run', (spec) => this.convert.run(spec));
    this.handle('convert:state', () => this.convert.publicState());
    this.handle('convert:cancel', () => this.convert.cancel());
    this.handle('convert:dismiss', () => this.convert.dismiss());
    this.handle('work:makePrimary', (id, format) => saved(store.makePrimary(id, format)));
    this.handle('work:removeAlternate', (id, format) => saved(store.removeAlternate(id, format)));
    this.handle('series:setInfo', (name, info) => ({ ok: true, series: store.setSeriesInfo(name, info) }));
    this.handle('catalog:tidyPlan', () => ({ ok: true, plan: store.planTidy() }));
    this.handle('catalog:tidy', async (ids) => {
      const r = await store.tidy(ids);
      if (r.moved) this.send('catalog:reload', null);
      return { ok: true, ...r };
    });
    this.handle('meta:lookup', async (query) => {
      const r = await md.lookup(query || {}, { googleKey: this.settings.get('googleBooksKey') });
      if (!r.results.length && r.errors.length === 2) throw userError(`As bases de livros não responderam (${r.errors.join('; ')}).`, 'OFFLINE');
      return { ok: true, results: r.results, errors: r.errors };
    });
    // Chave própria do Google Books (a cota anônima acaba no meio do dia). A tela só sabe se há uma guardada.
    this.handle('meta:googleKey', () => ({ ok: true, has: this.settings.hasSecret('googleBooksKey') }));
    this.handle('meta:setGoogleKey', (key) => { this.settings.set({ googleBooksKey: String(key || '').trim().slice(0, 200) }); return { ok: true, has: this.settings.hasSecret('googleBooksKey') }; });
    this.handle('meta:testGoogle', async () => ({ ok: true, test: await md.testGoogle(this.settings.get('googleBooksKey')) }));

    // Ler no navegador (as telas do leitor de desktop, servidas pelo acervo do HD)
    const reading = this.reading;
    // Um usuário do visualizador vê só o que está no HD (trazer do canal é do administrador) e tem
    // o próprio progresso de leitura e os próprios favoritos
    this.handle('reader:catalog', function () { return reading.catalogState({ remote: !this.userId }); });
    this.handle('reader:progress:all', function () { return reading.progressAll(this.userId); });
    this.handle('reader:progress:update', function (id, pos) { return reading.progressUpdate(id, pos, this.userId); });
    this.handle('reader:progress:finished', function (id, finished) { return reading.progressFinished(id, finished, this.userId); });
    this.handle('reader:favorites:all', function () { return reading.favoritesAll(this.userId); });
    this.handle('reader:favorites:set', function (id, on) { return reading.favoriteSet(id, on, this.userId); });
    this.handle('reader:book:open', async (id) => ({ ok: true, book: await reading.open(id) }));
    this.handle('reader:book:close', (key) => { reading.close(key); return { ok: true }; });
    this.handle('reader:book:assets', () => reading.assets());
    // Pedidos de obras: de quem está com a sessão (um usuário do visualizador ou o administrador)
    const requests = this.requests;
    const asker = (ctx) => (ctx.userId ? { id: ctx.userId, name: ctx.userName } : undefined);
    this.handle('reader:requests:info', function () { return requests.state(asker(this)); });
    this.handle('reader:requests:search', (q) => requests.find(q));
    this.handle('reader:requests:send', function (pick) { return requests.send(pick, asker(this)); });
    this.handle('reader:requests:cancel', function (key) { return requests.cancel(key, asker(this)); });
    this.handle('reader:requests:notified', function (keys) { return requests.markNotified(keys, asker(this)); });

    // Visualizar um arquivo a partir de Gerenciar, só para conferir se abre (ler/ver.html): uma obra do
    // acervo (o principal ou outro formato) ou um arquivo da entrada. Não guarda progresso de leitura.
    const previewSource = (kind, id, format) => {
      if (kind === 'draft') {
        const d = this.inbox.drafts.find((x) => x.id === id);
        if (!d) throw userError('Esta obra não está mais na lista da importação.', 'NOT_FOUND');
        if (d.error) throw userError(`Este arquivo não pôde ser lido: ${d.error}`, 'BAD_FILE');
        if (d.folder) throw userError('Esta obra é uma pasta de imagens: ela só vira um arquivo (CBZ) ao ser guardada. Abra as imagens da pasta para conferir.', 'FOLDER');
        const work = { ...d.meta, id: d.id, format: d.format, pages: d.pages || 0, cover: null, alternates: [] };
        return { work, title: d.meta.title || d.name, file: d.path, format: d.format };
      }
      const w = store.getWork(id);
      if (!w?.local) throw userError('Esta obra não está mais no acervo.', 'NOT_FOUND');
      const fmt = format || w.format;
      const file = reading.filePath(w, fmt);
      const alt = fmt !== w.format ? w.local.alternates.find((a) => a.format === fmt) : null;
      return { work: { ...reading.readerWork(w), format: fmt, pages: alt ? alt.pages || 0 : w.pages }, title: `${w.title}${alt ? ` · ${String(fmt).toUpperCase()}` : ''}`, file, format: fmt };
    };
    const previewKey = (kind, id, format) => `ver-${require('crypto').createHash('sha1').update(`${kind}:${id}:${format || ''}`).digest('hex').slice(0, 16)}`;
    this.handle('preview:info', (kind, id, format) => { const s = previewSource(kind, id, format); return { ok: true, work: { ...s.work, file: { messageId: previewKey(kind, id, format), size: 0 } }, title: s.title }; });
    this.handle('preview:open', async (kind, id, format) => {
      const s = previewSource(kind, id, format);
      return { ok: true, book: await reading.openFile({ key: previewKey(kind, id, format), file: s.file, format: s.format, work: s.work }) };
    });
    this.handle('preview:close', (key) => { reading.close(key); return { ok: true }; });

    // Varredura do acervo: os arquivos das obras abrem? Aqui eles estão no HD: confere abrindo o índice de cada um
    const { LibraryCheck } = require('./shared/library-check');
    const fileCheck = require('./shared/file-check');
    this.libraryCheck = new LibraryCheck({
      listItems: (scope) => {
        const out = [];
        for (const w of store.works) {
          if (!w.local || w.missing || (scope === 'nocover' && w.local.cover)) continue;
          const dir = store.dirOf(w);
          out.push({ id: w.id, title: w.title, format: w.format, size: w.local.size || 0, where: 'HD', check: () => fileCheck.checkLocal(path.join(dir, w.local.file), w.format) });
          for (const a of w.local.alternates || []) out.push({ id: w.id, title: w.title, format: a.format, size: a.size || 0, extra: true, where: 'HD', check: () => fileCheck.checkLocal(path.join(dir, a.file), a.format) });
        }
        return out;
      },
    });
    this.libraryCheck.on('state', (s) => this.send('check:state', s));
    this.handle('check:state', () => this.libraryCheck.state());
    this.handle('check:start', (scope) => {
      if (this.library.current().state !== 'ok' && this.library.current().state !== 'readonly') throw userError('A biblioteca não está ligada.', 'LIBRARY_UNAVAILABLE');
      if (!store.loaded) store.load();
      return this.libraryCheck.start(scope === 'all' ? 'all' : 'nocover');
    });
    this.handle('check:stop', () => this.libraryCheck.stop());

    // Importação pela pasta entrada
    const inbox = this.inbox;
    this.handle('import:state', () => inbox.publicState());
    this.handle('import:scan', async (opts) => ({ ok: true, state: await inbox.scan(opts || {}) }));
    this.handle('import:stop', () => { inbox.stop(); return { ok: true }; });
    this.handle('import:update', (id, patch) => ({ ok: true, draft: inbox.update(id, patch) }));
    this.handle('import:bulk', (ids, patch) => ({ ok: true, state: inbox.bulk(ids, patch) }));
    this.handle('import:remove', (ids) => ({ ok: true, state: inbox.remove(Array.isArray(ids) ? ids : [ids]) }));
    this.handle('import:setCover', async (id, source) => {
      const src = source?.kind === 'pick' ? { kind: 'data', buffer: fs.readFileSync(this.picks.need(source.set, source.name)), label: 'o arquivo' } : source;
      return { ok: true, draft: await inbox.setCover(id, src) };
    });
    this.handle('import:coverPicks', async (id) => {
      const d = inbox.drafts.find((x) => x.id === id);
      if (!d) throw userError('Esta obra não está mais na lista.', 'NOT_FOUND');
      if (!fs.existsSync(d.path)) throw userError('O arquivo não está mais na pasta entrada.', 'MISSING');
      return { ok: true, ...(await this.picks.fromFiles([{ file: d.path, format: d.format, folder: !!d.folder }])) };
    });
    this.handle('import:discard', (ids) => inbox.discard(Array.isArray(ids) ? ids : [ids]));
    // Escolhido o que fazer com a repetida, ela não espera mais nada: é guardada na hora
    this.handle('import:resolve', async (id, resolution) => {
      await inbox.resolve(id, resolution);
      const auto = await inbox.autoNow();
      return { ok: true, state: inbox.publicState(), auto };
    });
    this.handle('import:commit', (ids) => inbox.commit(ids));

    // Claude: o login da sua conta e a pesquisa dos dados das obras
    const cl = this.claude;
    const research = this.research;
    const claudeState = async () => ({ ok: true, ...(await cl.status()), ...research.publicJob() });
    this.handle('claude:status', claudeState);
    this.handle('claude:setToken', (token) => { cl.setToken(token); return claudeState(); });
    this.handle('claude:clearToken', () => { cl.clearToken(); return claudeState(); });
    this.handle('claude:test', async () => { const test = await cl.test(); return { ...(await claudeState()), test }; });
    this.handle('claude:settings', (patch) => { cl.setSettings(patch || {}); return claudeState(); });
    this.handle('claude:stop', () => research.stop());
    this.handle('work:suggest', (id) => research.suggestWork(id));
    this.handle('review:state', () => research.reviewState());
    this.handle('review:run', async (opts) => {
      const { saved = [], ...r } = await research.runReview(opts?.ids);
      for (const w of saved) this.send('work:saved', w);
      return r;
    });
    this.handle('review:apply', (choices) => {
      const { saved, ...r } = research.applyReview(choices || {});
      for (const w of saved) this.send('work:saved', w);
      return r;
    });
    this.handle('review:discard', () => research.discardReview());
    this.handle('review:undo', (id) => {
      const { saved, ...r } = research.undoReview(String(id));
      if (saved) this.send('work:saved', saved);
      return r;
    });
    this.handle('review:covers', (ids) => research.pendingCovers(ids));
    this.handle('review:coverDrop', (id, name) => research.dropCover(id, name));
    this.handle('review:coversDone', (ids) => research.coversDone(ids));

    // Telegram: a conta e o canal (as telas comuns de login chamam estas mesmas funções nos apps de desktop)
    const ch = this.channel;
    const sync = this.sync;
    this.handle('tg:status', () => ch.status());
    this.handle('tg:setCredentials', (creds) => ch.setCredentials(creds || {}));
    this.handle('tg:connect', async () => ({ ok: await ch.ensureConnected(), status: ch.status() }));
    this.handle('tg:loginQr', () => ch.loginQr());
    this.handle('tg:cancelLogin', () => ch.cancelLogin());
    this.handle('tg:sendCode', (phone) => ch.sendCode(phone));
    this.handle('tg:signIn', (code) => ch.signIn(code));
    this.handle('tg:password', (pw) => ch.password(pw));
    this.handle('tg:logout', () => ch.logout());
    this.handle('tg:channels', () => ch.channels());
    this.handle('tg:selectChannel', (id) => ch.selectChannel(id));
    this.handle('setup:importData', (data) => ch.importSetup(data));
    // O acervo do HD × o canal: enviar só quando pedido, atualizar, trazer para o HD
    this.handle('channel:state', () => sync.publicState());
    this.handle('channel:send', (ids) => sync.send(ids));
    this.handle('channel:retry', (id) => sync.retry(id));
    this.handle('channel:cancel', (id) => sync.cancel(id));
    this.handle('channel:push', (id) => sync.push(id));
    this.handle('channel:pull', async (id) => { const r = await sync.pull(id); this.send('work:saved', r.work); return r; });
    this.handle('channel:bring', (ids) => sync.bring(ids));
    this.handle('channel:cancelBring', () => sync.cancelBring());
    this.handle('channel:resolveConflict', (choice) => sync.resolveConflict(choice));
    this.handle('channel:refresh', () => sync.refresh());
  }

  /** Imagem enviada pelo navegador para ser a capa de uma obra da lista ('rascunho') ou do acervo ('obra'). */
  async coverUpload(kind, id, buffer) {
    if (kind === 'rascunho') return { ok: true, draft: await this.inbox.setCover(id, { kind: 'data', buffer }) };
    if (kind === 'obra') {
      const work = await this.store.setCover(id, buffer);
      this.send('work:saved', work);
      return { ok: true, work };
    }
    throw userError('Pedido inválido.', 'INVALID');
  }

  /**
   * Arquivo de uma imagem pedida pela interface: /media/obra/<id>/capa (mini = miniatura da
   * grade) ou /media/rascunho/<id>/capa. Devolve o caminho no disco ou null.
   */
  mediaFile(kind, id, { mini = false } = {}) {
    if (kind === 'capa') return this.mediaFile('obra', id, { mini: true });
    if (kind === 'obra') {
      const w = this.store.getWork(id);
      if (!w?.local?.cover) return null;
      const name = mini && w.local.thumb ? w.local.thumb : w.local.cover;
      return path.join(this.store.dirOf(w), name);
    }
    if (kind === 'rascunho') return this.inbox.drafts.find((d) => d.id === id)?.cover?.file || null;
    // "<rascunho>/antiga" ou "<rascunho>/nova": a página de amostra de uma das versões de uma repetida
    if (kind === 'amostra') { const at = String(id).lastIndexOf('/'); return this.inbox.sampleFile(String(id).slice(0, at), String(id).slice(at + 1)); }
    // "lote/1.jpg": uma das capas para escolher
    if (kind === 'escolha') { const [set, name] = String(id).split('/'); return this.picks.file(set, name); }
    return null;
  }

  _afterLibraryChange(st) {
    if (st.state === 'ok') this.library.prepare();
    this._onLibrary(st);
    return st;
  }

  // ── Diagnóstico ──────────────────────────────────────────────────────────

  async diagnostics({ clientTz = '' } = {}) {
    const checks = [];
    const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix: fix || null });
    const lib = this.library.inspect();
    const disk = lib.mount ? `${lib.mount.source || 'disco'} (${lib.mount.fsType || '?'})` : '';

    // Biblioteca
    const fixPanel = { id: 'open:home', label: 'Abrir o Painel' };
    const libState = {
      ok: ['ok', `Pronta em ${lib.path}${disk ? `, no disco ${disk}` : ''}. A marca confere e a gravação funciona.`, null],
      unset: [lib.onContainerDisk ? 'error' : 'warn', lib.onContainerDisk
        ? `Nenhuma pasta do Zima está ligada a ${lib.path}: o que fosse gravado aqui sumiria ao atualizar o app. Ligue a pasta do HD nas configurações do app no ZimaOS.`
        : 'A pasta ainda não foi preparada como biblioteca.', fixPanel],
      found: ['warn', 'Há uma biblioteca do Alexandria nesta pasta, ainda não escolhida para uso.', fixPanel],
      missing: ['error', `A marca da biblioteca não está em ${lib.path}: o HD pode estar desligado ou desmontado. Nada é gravado até ele voltar.`, fixPanel],
      different: ['error', 'A pasta tem a marca de outra biblioteca (outro HD?).', fixPanel],
      damaged: ['error', 'O arquivo da marca da biblioteca está ilegível.', fixPanel],
      readonly: ['error', `A biblioteca foi encontrada, mas não aceita gravação${lib.error ? `: ${lib.error}` : '.'}`, fixPanel],
      unreachable: ['error', lib.error || 'A pasta da biblioteca não pode ser lida.', fixPanel],
    }[lib.state] || ['warn', lib.state, null];
    add('Biblioteca (HD)', 'library', 'Pasta da biblioteca', ...libState);
    if (lib.total) {
      const share = lib.free / lib.total;
      const low = lib.free < 10 * GB || share < 0.05;
      add('Biblioteca (HD)', 'space', 'Espaço no disco da biblioteca', low ? 'warn' : 'ok',
        `${formatBytes(lib.free)} livres de ${formatBytes(lib.total)}${disk ? ` em ${disk}` : ''}.${low ? ' Está ficando cheio: novas obras podem não caber.' : ''}`);
    }
    if (lib.state !== 'unreachable' && lib.sameDiskAsConfig && !lib.onContainerDisk) {
      add('Biblioteca (HD)', 'same-disk', 'Disco da biblioteca', 'warn',
        'A biblioteca está no mesmo disco das configurações do app. Se a ideia é guardar o acervo num HD externo, confira no ZimaOS para qual pasta o /biblioteca aponta.');
    }

    // Servidor
    add('Servidor', 'version', 'Alexandria no servidor', 'ok', `Versão ${this.version} · Node ${process.versions.node} · ${process.platform}/${process.arch}${this.library.inContainer ? ' · em container' : ''}.`);
    let cfgWritable = true;
    let cfgError = '';
    try {
      const probe = path.join(this.configDir, `.escrita-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.rmSync(probe, { force: true });
    } catch (err) { cfgWritable = false; cfgError = friendlyError(err); }
    let cfgFree = 0;
    try { const s = fs.statfsSync(this.configDir); cfgFree = Number(s.bavail) * Number(s.bsize); } catch { /* sem a medida */ }
    // Dentro do container, estar no disco da raiz quer dizer que nenhuma pasta do Zima foi ligada a /config
    let cfgLoose = false;
    if (this.library.inContainer && process.platform === 'linux') { try { cfgLoose = fs.statSync('/').dev === fs.statSync(this.configDir).dev; } catch { /* sem como saber */ } }
    add('Servidor', 'config', 'Pasta de configurações', !cfgWritable || cfgLoose ? 'error' : cfgFree && cfgFree < 1 * GB ? 'warn' : 'ok',
      !cfgWritable ? `Não dá para gravar em ${this.configDir}: ${cfgError}`
        : cfgLoose ? `Nenhuma pasta do Zima está ligada a ${this.configDir}: a senha, os logins e as configurações somem quando o app for atualizado. Ligue uma pasta a /config nas configurações do app no ZimaOS.`
        : `${this.configDir} aceita gravação${cfgFree ? `, com ${formatBytes(cfgFree)} livres` : ''}.${cfgFree && cfgFree < 1 * GB ? ' Pouco espaço: o disco do sistema está quase cheio.' : ''}`);
    const keyOk = this.secrets.available();
    add('Servidor', 'secrets', 'Guarda dos logins', keyOk ? 'ok' : 'error',
      keyOk ? 'Os logins (Telegram, Claude) ficam criptografados com uma chave guardada na pasta de configurações. Quem acessa essa pasta inteira consegue lê-los: mantenha o Zima e a senha da interface protegidos.'
        : 'Não foi possível criar ou ler a chave do servidor na pasta de configurações.');
    const mem = os.totalmem();
    add('Servidor', 'memory', 'Memória', mem < 2 * GB ? 'warn' : 'ok', `${formatBytes(os.freemem())} livres de ${formatBytes(mem)}.${mem < 2 * GB ? ' Com menos de 2 GB, abrir HQs grandes pode ficar lento.' : ''}`);
    const uid = typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid()}` : '';
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const nowText = new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    const isUtc = (z) => !z || /^(UTC|GMT|Etc\/)/i.test(z);
    const adopted = !this.hostTz && this.settings.get('timezone') === tz && !isUtc(tz);
    // Servidor em UTC e você em outro fuso: as datas (lixeira, cópias do catálogo) sairiam erradas
    const clockOff = isUtc(tz) && clientTz && !isUtc(clientTz);
    add('Servidor', 'clock', 'Data e hora', clockOff ? 'warn' : 'ok', clockOff
      ? `O servidor está com o relógio em UTC (${nowText}), e o seu navegador em ${clientTz}. Nas configurações do app no ZimaOS, adicione a variável TZ com o valor ${clientTz}.`
      : `${nowText}${tz ? ` (${tz}${adopted ? ', o fuso do seu navegador' : ''})` : ''}${uid ? ` · rodando como ${uid}` : ''}.${adopted ? ' Para fixar outro fuso, defina a variável TZ nas configurações do app no ZimaOS.' : ''}`);

    // Claude
    const fixClaude = { id: 'open:settings', label: 'Abrir Configurações' };
    const cs = await this.claude.status();
    const addClaude = (state, detail, fix) => add('Claude', 'claude', 'Pesquisa com o Claude', state, detail, fix);
    if (!cs.claudeOn) addClaude('warn', 'Desligada em Configurações › Claude. Dá para cadastrar tudo sem ela, só que sem a pesquisa automática dos dados.', fixClaude);
    else if (!cs.installed) addClaude('warn', 'O Claude Code não está instalado neste servidor. Atualize o app Alexandria no ZimaOS para a versão mais recente.');
    else if (!cs.version) addClaude('error', `O Claude Code foi encontrado em ${cs.path}, mas não respondeu ao "--version".`);
    else if (!cs.hasToken) addClaude('warn', `Claude Code ${cs.version} instalado, ainda sem o login da sua conta. O passo a passo está em Configurações › Claude.`, fixClaude);
    else {
      const t = cs.test;
      const when = t?.at ? new Date(t.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '';
      // O código do "claude setup-token" vale por um ano
      const age = cs.tokenAt ? Math.floor((Date.now() - Date.parse(cs.tokenAt)) / 86400000) : 0;
      const old = age > 330 ? ` O código foi guardado há ${age} dias e vale por um ano: gere outro em breve.` : '';
      if (!t) addClaude('warn', `Claude Code ${cs.version} com um código de login guardado, ainda não testado. Use "Testar" em Configurações › Claude.`, fixClaude);
      else if (!t.ok) addClaude('error', `${t.error || 'O login não foi aceito.'} (conferido em ${when})`, fixClaude);
      else addClaude(t.search && !old ? 'ok' : 'warn', `Claude Code ${cs.version}; login conferido em ${when}${t.search ? ', com pesquisa na internet' : ''}.${t.search ? '' : ` ${t.error || ''}`}${old}`, t.search && !old ? null : fixClaude);
    }

    // Telegram
    const fixTg = { id: 'open:settings', label: 'Abrir Configurações' };
    const tgs = this.channel.status();
    const addTg = (id, label, state, detail, fix) => add('Telegram', id, label, state, detail, fix);
    if (!tgs.hasCredentials) addTg('telegram', 'Canal do Telegram', 'ok', 'Não configurado. É opcional: o acervo fica no HD e funciona sem ele. Para enviar obras ao seu canal, configure em Configurações › Telegram.', fixTg);
    else if (tgs.state !== 'ready') addTg('telegram', 'Conta do Telegram', tgs.state === 'connecting' ? 'busy' : 'warn', tgs.error || (tgs.state === 'connecting' ? 'Conectando…' : 'É preciso entrar na sua conta do Telegram.'), fixTg);
    else {
      addTg('telegram', 'Conta do Telegram', 'ok', `Conectado como ${tgs.user?.name || 'sua conta'}${tgs.user?.premium ? ' (Premium: até 4 GB por arquivo)' : ' (até 2 GB por arquivo)'}.`);
      if (!tgs.channelId) addTg('tg-channel', 'Canal do acervo', 'warn', 'Nenhum canal escolhido.', fixTg);
      else if (tgs.channelError) addTg('tg-channel', 'Canal do acervo', 'error', tgs.channelError, fixTg);
      else {
        const cst = this.channel.catalog.publicStatus();
        const n = this.channel.catalog.catalog?.works.length || 0;
        const q = this.channel.queue.summary();
        addTg('tg-channel', 'Canal do acervo', tgs.channel ? 'ok' : 'busy', tgs.channel ? `"${tgs.channel.title}" · ${n} ${n === 1 ? 'obra' : 'obras'} no catálogo do canal.` : 'Abrindo…');
        if (cst.conflict) addTg('tg-catalog', 'Catálogo do canal', 'warn', 'A mesma obra foi editada aqui e em outro app. Escolha qual versão fica no aviso do Acervo.');
        else if (cst.state === 'error') addTg('tg-catalog', 'Catálogo do canal', 'error', `A última publicação falhou: ${cst.error}. O servidor tenta de novo sozinho.`);
        else if (cst.state === 'offline') addTg('tg-catalog', 'Catálogo do canal', 'warn', `Não foi possível ler o catálogo do canal: ${cst.error}`);
        if (q.errors || q.interrupted) addTg('tg-queue', 'Fila de envio', 'warn', `${q.errors + q.interrupted} ${q.errors + q.interrupted === 1 ? 'envio parado' : 'envios parados'}. Abra a obra no Acervo para tentar de novo.`);
      }
    }

    // Rede: o que as próximas etapas vão precisar
    const reach = (host) => new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 4000);
      dns.lookup(host, (err) => { clearTimeout(t); resolve(!err); });
    });
    const [tg, claude] = await Promise.all([reach('telegram.org'), reach('api.anthropic.com')]);
    add('Rede', 'internet', 'Internet', tg || claude ? 'ok' : 'error',
      tg || claude ? `O servidor alcança a internet${tg && claude ? ' (Telegram e Claude)' : tg ? ' (Telegram; o endereço do Claude não respondeu)' : ' (Claude; o do Telegram não respondeu)'}.`
        : 'O servidor não conseguiu encontrar telegram.org nem api.anthropic.com. Confira a rede do Zima.', tg || claude ? null : { id: 'retry', label: 'Testar de novo' });
    return checks;
  }
}

module.exports = { ServerCore };
