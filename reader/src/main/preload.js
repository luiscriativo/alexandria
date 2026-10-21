// Ponte segura entre a interface e o processo principal (Alexandria).
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, ...a) => ipcRenderer.invoke(ch, ...a);
const ALLOWED_EVENTS = new Set([
  'tg:status', 'tg:qr', 'tg:password-needed', 'tg:password-error', 'stream:stats', 'stream:error',
  'update', 'toast', 'theme', 'win:fullscreen', 'catalog:state', 'catalog:updated',
  'book:fetch', 'book:pages', 'dl:item', 'dl:reset', 'dl:summary', 'kindle:item',
]);

contextBridge.exposeInMainWorld('api', {
  on(channel, fn) {
    if (!ALLOWED_EVENTS.has(channel)) throw new Error(`Evento não permitido: ${channel}`);
    const listener = (_e, data) => fn(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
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
  setup: { import: () => invoke('setup:import') },
  diag: { run: () => invoke('diag:run') },
  cache: { clear: () => invoke('cache:clear') },
  win: { setFullScreen: (on) => invoke('win:setFullScreen', on), isFullScreen: () => invoke('win:isFullScreen') },
  update: { status: () => invoke('update:status'), check: () => invoke('update:check'), download: () => invoke('update:download'), install: () => invoke('update:install') },
  catalog: { get: () => invoke('catalog:get'), refresh: () => invoke('catalog:refresh') },
  progress: {
    all: () => invoke('progress:all'),
    update: (workId, pos) => invoke('progress:update', workId, pos),
    finished: (workId, done) => invoke('progress:finished', workId, done),
  },
  book: {
    open: (workId) => invoke('book:open', workId),
    close: (key) => invoke('book:close', key),
    cancel: (workId) => invoke('book:cancel', workId),
    assets: () => invoke('book:assets'),
  },
  library: {
    status: () => invoke('library:status'),
    clear: () => invoke('library:clear'),
    remove: (workId) => invoke('library:remove', workId),
  },
  kindle: {
    status: () => invoke('kindle:status'),
    verify: () => invoke('kindle:verify'),
    send: (workIds) => invoke('kindle:send', workIds),
    series: (name) => invoke('kindle:series', name),
  },
  dl: {
    add: (workIds) => invoke('dl:add', workIds),
    series: (name) => invoke('dl:series', name),
    list: () => invoke('dl:list'),
    cancel: (id) => invoke('dl:cancel', id),
    cancelAll: () => invoke('dl:cancelAll'),
    retry: (id) => invoke('dl:retry', id),
    clearFinished: () => invoke('dl:clearFinished'),
    reveal: (id) => invoke('dl:reveal', id),
    openItem: (id) => invoke('dl:openItem', id),
    openFolder: () => invoke('dl:openFolder'),
    pickDir: () => invoke('dl:pickDir'),
  },
  dev: { capture: (file) => invoke('dev:capture', file), exec: (code) => invoke('dev:exec', code), emit: (ch, d) => invoke('dev:emit', ch, d) },
});
