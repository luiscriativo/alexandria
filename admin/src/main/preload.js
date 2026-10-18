// Ponte segura entre a interface e o processo principal (Pergamus Admin).
'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch, ...a) => ipcRenderer.invoke(ch, ...a);
const ALLOWED_EVENTS = new Set([
  'tg:status', 'tg:qr', 'tg:password-needed', 'tg:password-error', 'stream:stats', 'stream:error',
  'update', 'toast', 'theme', 'win:fullscreen', 'busy',
  'catalog', 'catalog:status', 'queue:job', 'queue:removed', 'queue:reset', 'queue:summary',
  'import:progress', 'import:draft', 'claude:progress',
]);

contextBridge.exposeInMainWorld('api', {
  on(channel, fn) {
    if (!ALLOWED_EVENTS.has(channel)) throw new Error(`Evento não permitido: ${channel}`);
    const listener = (_e, data) => fn(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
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
  update: { status: () => invoke('update:status'), check: () => invoke('update:check'), download: () => invoke('update:download'), install: () => invoke('update:install') },
  catalog: {
    get: () => invoke('catalog:get'),
    reload: () => invoke('catalog:reload'),
    publish: () => invoke('catalog:publish'),
    resolveConflict: (choice) => invoke('catalog:resolveConflict', choice),
  },
  importer: {
    pickFolder: () => invoke('import:pickFolder'),
    start: (folder) => invoke('import:start', folder),
    current: () => invoke('import:current'),
    cancel: () => invoke('import:cancel'),
    ops: (ops) => invoke('import:ops', ops),
    meta: (patch) => invoke('import:meta', patch),
    suggest: (opts) => invoke('import:suggest', opts),
    stopSuggest: () => invoke('import:stopSuggest'),
    answer: (qid, i) => invoke('import:answer', qid, i),
    undoSuggestion: () => invoke('import:undoSuggestion'),
    setCover: (hash) => invoke('import:setCover', hash),
    coverFromFile: () => invoke('import:coverFromFile'),
    commit: () => invoke('import:commit'),
    openSource: (rel) => invoke('import:openSource', rel),
  },
  tools: {
    addFiles: (lessonId) => invoke('tool:addFiles', lessonId),
    includeIgnored: (rel, lessonId) => invoke('tool:includeIgnored', rel, lessonId),
    zip: (lessonId, itemIds, name) => invoke('tool:zip', lessonId, itemIds, name),
    pdf: (lessonId, itemIds, mode) => invoke('tool:pdf', lessonId, itemIds, mode),
    allHtmlToPdf: () => invoke('tool:allHtmlToPdf'),
  },
  course: {
    update: (id, patch) => invoke('course:update', id, patch),
    ops: (id, ops, opts) => invoke('course:ops', id, ops, opts),
    remove: (id, opts) => invoke('course:delete', id, opts),
    pickCover: (id) => invoke('course:pickCover', id),
    setCover: (id, source) => invoke('course:setCover', id, source),
    retryPending: (id) => invoke('course:retryPending', id),
    source: (id) => invoke('course:source', id),
    openSource: (id) => invoke('course:openSource', id),
    addFiles: (id, lessonId) => invoke('course:addFiles', id, lessonId),
  },
  claude: { find: () => invoke('claude:find'), pick: () => invoke('claude:pick') },
  media: { limits: () => invoke('media:limits') },
  queue: {
    list: () => invoke('queue:list'),
    cancel: (id) => invoke('queue:cancel', id),
    retry: (id) => invoke('queue:retry', id),
    retryAll: () => invoke('queue:retryAll'),
    remove: (id) => invoke('queue:remove', id),
    clearFinished: () => invoke('queue:clearFinished'),
  },
  dev: { capture: (file) => invoke('dev:capture', file), exec: (code) => invoke('dev:exec', code), emit: (ch, d) => invoke('dev:emit', ch, d) },
});
