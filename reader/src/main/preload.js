// Ponte segura entre a interface e o processo principal (Alexandria).
'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch, ...a) => ipcRenderer.invoke(ch, ...a);

// A internet voltou (o Wi-Fi conectou, o cabo foi ligado): a parte principal reconecta ao Telegram
// na hora, sem esperar a próxima tentativa nem pedir para fechar e abrir o app
window.addEventListener('online', () => { invoke('app:resume', { online: true }); });
const ALLOWED_EVENTS = new Set([
  'tg:status', 'tg:qr', 'tg:password-needed', 'tg:password-error', 'stream:stats', 'stream:error',
  'update', 'toast', 'theme', 'win:fullscreen', 'catalog:state', 'catalog:updated',
  'book:fetch', 'book:pages', 'dl:item', 'dl:reset', 'dl:summary', 'kindle:item', 'shelf:state', 'shelf:receiving', 'shelf:busy', 'friends:state', 'requests:state', 'requests:arrived', 'requests:removed',
  'progress:changed', 'progress:sync', 'favorites:changed', 'favorites:sync',
]);

contextBridge.exposeInMainWorld('api', {
  on(channel, fn) {
    if (!ALLOWED_EVENTS.has(channel)) throw new Error(`Evento não permitido: ${channel}`);
    const listener = (_e, data) => fn(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
  info: () => invoke('app:info'),
  /** Caminho de um arquivo solto na janela (o sistema só o informa por aqui). */
  filePath: (file) => webUtils.getPathForFile(file),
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
  update: { status: () => invoke('update:status'), check: () => invoke('update:check'), download: () => invoke('update:download'), cancel: () => invoke('update:cancel'), install: () => invoke('update:install') },
  catalog: { get: () => invoke('catalog:get'), refresh: () => invoke('catalog:refresh') },
  progress: {
    all: () => invoke('progress:all'),
    update: (workId, pos) => invoke('progress:update', workId, pos),
    finished: (workId, done) => invoke('progress:finished', workId, done),
    // Os outros aparelhos da mesma conta: gravar logo o que falta e como está a conferência
    sync: () => invoke('progress:sync'),
    syncState: () => invoke('progress:syncState'),
  },
  // Favoritos: todos, pôr ou tirar uma obra e como está a conferência com os outros aparelhos
  favorites: {
    all: () => invoke('favorites:all'),
    set: (workId, on) => invoke('favorites:set', workId, on),
    syncState: () => invoke('favorites:syncState'),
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
  // Estante pessoal: as obras que a própria pessoa adiciona (num canal privado só dela)
  // Pedidos de obras a quem administra o acervo
  requests: {
    info: () => invoke('requests:info'),
    search: (q) => invoke('requests:search', q),
    send: (pick) => invoke('requests:send', pick),
    cancel: (key) => invoke('requests:cancel', key),
    notified: (keys) => invoke('requests:notified', keys),
  },
  shelf: {
    state: () => invoke('shelf:state'),
    open: () => invoke('shelf:open'),
    create: () => invoke('shelf:create'),
    pick: () => invoke('shelf:pick'),
    analyze: (token) => invoke('shelf:analyze', token),
    discard: (draftId) => invoke('shelf:discard', draftId),
    add: (draftId, payload) => invoke('shelf:add', draftId, payload),
    remove: (workId) => invoke('shelf:remove', workId),
    cancelJob: (id) => invoke('shelf:job:cancel', id),
    retryJob: (id) => invoke('shelf:job:retry', id),
    dismissJob: (id) => invoke('shelf:job:dismiss', id),
    update: (workId, patch, opts) => invoke('shelf:update', workId, patch, opts),
    // Capa: trocar por uma imagem (do computador ou achada pelo Claude) e voltar à que veio do arquivo
    setCover: (workId, payload) => invoke('shelf:cover:set', workId, payload),
    resetCover: (workId) => invoke('shelf:cover:reset', workId),
    // Compartilhar a estante inteira por um link de convite
    share: () => invoke('shelf:share'),
    shareMembers: () => invoke('shelf:share:members'),
    shareRemove: (userId) => invoke('shelf:share:remove', userId),
    shareStop: (link) => invoke('shelf:share:stop', link),
    // Só no desktop: arquivos e pastas soltos na tela, e a pesquisa dos dados com o Claude Code
    drop: (paths) => invoke('shelf:drop', paths),
    claude: {
      find: () => invoke('shelf:claude:find'),
      state: () => invoke('shelf:claude:state'),
      suggest: (workId) => invoke('shelf:claude:suggest', workId),
      run: (opts) => invoke('shelf:claude:run', opts),
      stop: () => invoke('shelf:claude:stop'),
      undo: (workId) => invoke('shelf:claude:undo', workId),
      findCover: (workId) => invoke('shelf:claude:findCover', workId),
      covers: (ids) => invoke('shelf:claude:covers', ids),
      dropCover: (workId, name) => invoke('shelf:claude:coverDrop', workId, name),
      coversDone: (ids) => invoke('shelf:claude:coversDone', ids),
    },
  },
  // Estantes que amigos compartilharam com esta conta (só para ler)
  friends: {
    state: () => invoke('friends:state'),
    refresh: () => invoke('friends:refresh'),
    join: (link) => invoke('friends:join', link),
    leave: (id) => invoke('friends:leave', id),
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
