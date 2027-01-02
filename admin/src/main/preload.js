// Ponte segura entre a interface e o processo principal (Alexandria Admin).
'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch, ...a) => ipcRenderer.invoke(ch, ...a);

// A internet voltou (o Wi-Fi conectou, o cabo foi ligado): a parte principal reconecta ao Telegram
// na hora, sem esperar a próxima tentativa nem pedir para fechar e abrir o app
window.addEventListener('online', () => { invoke('app:resume', { online: true }); });
const ALLOWED_EVENTS = new Set([
  'tg:status', 'tg:qr', 'tg:password-needed', 'tg:password-error', 'stream:stats', 'stream:error',
  'update', 'toast', 'theme', 'win:fullscreen', 'busy',
  'catalog', 'catalog:status', 'queue:job', 'queue:removed', 'queue:reset', 'queue:summary',
  'import:progress', 'import:state',
  'book:fetch', 'book:pages', // janela de visualização (a mesma tela de leitura do Alexandria)
  'check:state', // varredura do acervo
  'dl:item', 'dl:removed', 'dl:status', 'dl:reset', 'dl:show', 'dl:zima', // Buscar livros e Downloads
  'requests:summary', 'requests:show', // Pedidos de quem lê
  'tgs:state', // Fontes do Telegram
  'convert:state', // Converter e juntar
]);

contextBridge.exposeInMainWorld('api', {
  on(channel, fn) {
    if (!ALLOWED_EVENTS.has(channel)) throw new Error(`Evento não permitido: ${channel}`);
    const listener = (_e, data) => fn(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
  /** A tela avisa que há (ou não há mais) uma gravação pedida por você em andamento (trava de ações). */
  gateBusy: (busy) => ipcRenderer.send('gate:busy', !!busy),
  /** Caminho de um arquivo/pasta solto na janela (arrastar e soltar). */
  filePath: (file) => webUtils.getPathForFile(file),
  info: () => invoke('app:info'),
  openExternal: (url) => invoke('shell:open', url),
  settings: { get: () => invoke('settings:get'), set: (patch) => invoke('settings:set', patch) },
  tg: {
    status: () => invoke('tg:status'),
    setCredentials: (c) => invoke('tg:setCredentials', c),
    connect: () => invoke('tg:connect'),
    loginQr: () => invoke('tg:loginQr'),
    cancelLogin: () => invoke('tg:cancelLogin'),
    sendCode: (phone) => invoke('tg:sendCode', phone),
    signIn: (code) => invoke('tg:signIn', code),
    password: (pw) => invoke('tg:password', pw),
    logout: () => invoke('tg:logout'),
    channels: () => invoke('tg:channels'),
    selectChannel: (id) => invoke('tg:selectChannel', id),
  },
  setup: { import: () => invoke('setup:import'), export: () => invoke('setup:export') },
  diag: { run: () => invoke('diag:run') },
  cache: { clear: () => invoke('cache:clear') },
  win: { setFullScreen: (on) => invoke('win:setFullScreen', on), isFullScreen: () => invoke('win:isFullScreen') },
  update: { status: () => invoke('update:status'), check: () => invoke('update:check'), download: () => invoke('update:download'), cancel: () => invoke('update:cancel'), install: () => invoke('update:install') },
  catalog: {
    get: () => invoke('catalog:get'),
    reload: () => invoke('catalog:reload'),
    publish: () => invoke('catalog:publish'),
    resolveConflict: (choice) => invoke('catalog:resolveConflict', choice),
  },
  // Varredura do acervo: conferir se os arquivos das obras abrem
  check: { state: () => invoke('check:state'), start: (scope) => invoke('check:start', scope), stop: () => invoke('check:stop') },
  // Abrir um arquivo para conferir (janela de visualização): nada do que se faz lá é guardado
  preview: {
    show: (kind, id, format) => invoke('preview:show', kind, id, format),
    info: (kind, id, format) => invoke('preview:info', kind, id, format),
    open: (kind, id, format) => invoke('preview:open', kind, id, format),
    close: (key) => invoke('preview:close', key),
    cancel: (kind, id, format) => invoke('preview:cancel', kind, id, format),
    assets: () => invoke('preview:assets'),
  },
  importer: {
    pickFiles: () => invoke('import:pickFiles'),
    pickFolder: () => invoke('import:pickFolder'),
    add: (paths) => invoke('import:add', paths), retry: (ids) => invoke('import:retry', ids),
    state: () => invoke('import:state'),
    clear: () => invoke('import:clear'),
    remove: (ids) => invoke('import:remove', ids),
    update: (id, patch) => invoke('import:update', id, patch),
    bulk: (ids, patch) => invoke('import:bulk', ids, patch),
    setCover: (id, source) => invoke('import:setCover', id, source),
    coverPicks: (id) => invoke('import:coverPicks', id),
    resolve: (id, resolution) => invoke('import:resolve', id, resolution),
    measureExisting: (id) => invoke('import:measureExisting', id),
    resolveMany: (pairs) => invoke('import:resolveMany', pairs),
    commit: (ids) => invoke('import:commit', ids),
    reveal: (id) => invoke('import:reveal', id),
  },
  meta: { lookup: (query) => invoke('meta:lookup', query), testGoogle: () => invoke('meta:testGoogle') },
  work: {
    update: (id, patch, opts) => invoke('work:update', id, patch, opts),
    bulk: (ids, patch) => invoke('work:bulk', ids, patch),
    setCover: (id, source) => invoke('work:setCover', id, source),
    coverPicks: (id) => invoke('work:coverPicks', id),
    findCover: (id) => invoke('work:findCover', id),
    remove: (ids, opts) => invoke('work:delete', ids, opts),
    duplicates: () => invoke('work:duplicates'),
    distinct: (ids) => invoke('work:distinct', ids),
    retry: (ids) => invoke('work:retry', ids),
    missing: () => invoke('work:missing'),
    replaceFile: (id) => invoke('work:replaceFile', id),
    removeAlternate: (id, format) => invoke('work:removeAlternate', id, format),
    makePrimary: (id, format) => invoke('work:makePrimary', id, format),
    stopSuggest: () => invoke('work:stopSuggest'),
    source: (id) => invoke('work:source', id),
    revealSource: (id) => invoke('work:revealSource', id),
  },
  series: { setInfo: (name, info) => invoke('series:setInfo', name, info) },
  review: {
    state: () => invoke('review:state'),
    run: (opts) => invoke('review:run', opts),
    undo: (id) => invoke('review:undo', id),
    covers: (ids) => invoke('review:covers', ids),
    dropCover: (id, name) => invoke('review:coverDrop', id, name),
    coversDone: (ids) => invoke('review:coversDone', ids),
    apply: (choices) => invoke('review:apply', choices),
    discard: () => invoke('review:discard'),
  },
  claude: { find: () => invoke('claude:find'), pick: () => invoke('claude:pick') },
  limits: () => invoke('limits'),
  queue: {
    list: () => invoke('queue:list'),
    cancel: (id) => invoke('queue:cancel', id),
    retry: (id) => invoke('queue:retry', id),
    retryAll: () => invoke('queue:retryAll'),
    remove: (id) => invoke('queue:remove', id),
    clearFinished: () => invoke('queue:clearFinished'),
  },
  // Converter e juntar obras do acervo
  convert: {
    pickFolder: () => invoke('convert:pickFolder'),
    run: (spec) => invoke('convert:run', spec),
    state: () => invoke('convert:state'),
    cancel: () => invoke('convert:cancel'),
    dismiss: () => invoke('convert:dismiss'),
    reveal: (file) => invoke('convert:reveal', file),
  },
  // Fontes do Telegram: arquivos de outros canais e grupos da conta
  tgs: {
    state: () => invoke('tgs:state'),
    folders: () => invoke('tgs:folders'),
    setFolder: (id) => invoke('tgs:setFolder', id),
    refresh: () => invoke('tgs:refresh'),
    stop: () => invoke('tgs:stop'),
    setEnabled: (key, on) => invoke('tgs:setEnabled', key, on),
    forget: (key) => invoke('tgs:forget', key),
    search: (opts) => invoke('tgs:search', opts),
    cover: (ref) => invoke('tgs:cover', ref),
    owned: (ref) => invoke('tgs:owned', ref),
    coversDrop: () => invoke('tgs:coversDrop'),
    quality: (ref) => invoke('tgs:quality', ref),
    sample: (ref, index) => invoke('tgs:sample', ref, index),
    sampleLike: (ref, index, look) => invoke('tgs:sampleLike', ref, index, look),
    seen: (refs, on) => invoke('tgs:seen', refs, on),
    seenQuery: (opts, on) => invoke('tgs:seenQuery', opts, on),
    verify: (refs) => invoke('tgs:verify', refs),
    download: (items, target) => invoke('tgs:download', items, target),
    cancel: (ref) => invoke('tgs:cancel', ref),
    clear: () => invoke('tgs:clear'),
    dropDownloads: (refs) => invoke('tgs:dropDownloads', refs),
  },
  // Pedidos de obras de quem lê (Telegram e Zima)
  requests: {
    list: (opts) => invoke('requests:list', opts),
    setEnabled: (on) => invoke('requests:setEnabled', on),
    remove: (key) => invoke('requests:delete', key),
    cover: (key) => invoke('requests:cover', key),
    addFile: (key, target) => invoke('requests:addFile', key, target),
  },
  // Buscar livros e Downloads (Prowlarr, sites e Transmission)
  dl: {
    state: () => invoke('dl:state'),
    browse: (opts) => invoke('dl:browse', opts),
    details: (guid) => invoke('dl:details', guid),
    files: (guid) => invoke('dl:files', guid),
    cover: (guid) => invoke('dl:cover', guid),
    grab: (guids, target) => invoke('dl:grab', guids, target),
    setTarget: (id, target) => invoke('dl:setTarget', id, target),
    zima: () => invoke('dl:zima'),
    zimaRetry: (id) => invoke('dl:zimaRetry', id),
    zimaFind: () => invoke('dl:zimaFind'),
    pickZima: () => invoke('dl:pickZima'),
    seen: (guids, on) => invoke('dl:seen', guids, on),
    watch: (on) => invoke('dl:watch', on),
    refresh: () => invoke('dl:refresh'),
    forget: (id) => invoke('dl:forget', id),
    removeCheck: (id) => invoke('dl:removeCheck', id),
    remove: (id, confirmed) => invoke('dl:remove', id, confirmed),
    notifyGoal: (id, on) => invoke('dl:notifyGoal', id, on),
    resume: (id) => invoke('dl:resume', id),
    reimport: (id) => invoke('dl:reimport', id),
    open: (id) => invoke('dl:open', id),
    sites: () => invoke('dl:sites'),
    testProwlarr: () => invoke('dl:testProwlarr'),
    testTransmission: () => invoke('dl:testTransmission'),
    guessLocal: () => invoke('dl:guessLocal'),
    pickFolder: () => invoke('dl:pickFolder'),
  },
  dev: { capture: (file) => invoke('dev:capture', file), exec: (code) => invoke('dev:exec', code), emit: (ch, d) => invoke('dev:emit', ch, d) },
});
