import { installActionGate } from './shared/action-gate.js';
import { gateApi } from './shared/gate-core.js';
// Ponte entre a interface e o servidor: o mesmo "window.api" que as janelas dos apps de
// desktop recebem do Electron, só que por HTTP. Chamar uma função é um POST em
// /api/rpc/<canal>; os avisos do servidor chegam por uma conexão de eventos.
//
// Este arquivo precisa ser o primeiro importado: as peças comuns (shared/) leem window.api
// assim que carregam.

const listeners = new Map(); // canal → Set de funções
let source = null;
let online = true;

function emit(channel, data) {
  for (const fn of listeners.get(channel) || []) { try { fn(data); } catch (err) { console.error(err); } }
}

async function post(url, body) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1' }, body: JSON.stringify(body || {}) });
  } catch {
    return { ok: false, error: 'O servidor não respondeu. Confira se o Alexandria está ligado no Zima e se você está na mesma rede.', offline: true };
  }
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('alexandria:sessao-encerrada'));
    return { ok: false, error: 'Sessão encerrada. Entre de novo.', unauthorized: true };
  }
  try { return await res.json(); } catch { return { ok: false, error: `O servidor respondeu de um jeito inesperado (código ${res.status}).` }; }
}

async function get(url) {
  try {
    const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    return await res.json();
  } catch {
    return { ok: false, error: 'O servidor não respondeu. Confira se o Alexandria está ligado no Zima e se você está na mesma rede.', offline: true };
  }
}

const invoke = (channel, ...args) => post(`/api/rpc/${encodeURIComponent(channel)}`, { args });

/** Envia uma imagem para ser a capa de uma obra da lista ('rascunho') ou do acervo ('obra'). */
async function sendCover(kind, id, file) {
  let res;
  try {
    res = await fetch(`/api/cover?kind=${kind}&id=${encodeURIComponent(id)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Alexandria': '1' }, body: file });
  } catch { return { ok: false, error: 'O servidor não respondeu.', offline: true }; }
  if (res.status === 401) { window.dispatchEvent(new CustomEvent('alexandria:sessao-encerrada')); return { ok: false, error: 'Sessão encerrada. Entre de novo.', unauthorized: true }; }
  try { return await res.json(); } catch { return { ok: false, error: `O servidor respondeu de um jeito inesperado (código ${res.status}).` }; }
}

/**
 * Envia um arquivo para a pasta entrada. rel: o caminho relativo (mantém as pastas arrastadas).
 * onProgress(bytes enviados). Devolve { promise, abort } — XMLHttpRequest, porque é o que dá o
 * andamento do envio.
 */
function upload(file, rel, onProgress) {
  const xhr = new XMLHttpRequest();
  const promise = new Promise((resolve) => {
    xhr.open('PUT', `/api/upload?path=${encodeURIComponent(rel)}`);
    xhr.setRequestHeader('X-Alexandria', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress?.(e.loaded);
    xhr.onload = () => {
      if (xhr.status === 401) { window.dispatchEvent(new CustomEvent('alexandria:sessao-encerrada')); resolve({ ok: false, error: 'Sessão encerrada. Entre de novo.', unauthorized: true }); return; }
      try { resolve(JSON.parse(xhr.responseText)); } catch { resolve({ ok: false, error: `O servidor respondeu de um jeito inesperado (código ${xhr.status}).` }); }
    };
    xhr.onerror = () => resolve({ ok: false, error: 'A conexão caiu durante o envio.', offline: true });
    xhr.onabort = () => resolve({ ok: false, error: 'Envio cancelado.', canceled: true });
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

function setOnline(v) {
  if (online === v) return;
  online = v;
  emit('server:connection', { online });
}

const events = {
  /** Abre a conexão de avisos (o navegador reconecta sozinho se cair). */
  start() {
    if (source) return;
    source = new EventSource('/api/events');
    source.onopen = () => setOnline(true);
    source.onmessage = (e) => {
      try { const { channel, data } = JSON.parse(e.data); emit(channel, data); } catch { /* aviso ilegível: ignora */ }
    };
    source.onerror = () => {
      setOnline(false);
      // Conexão fechada de vez (sessão encerrada, servidor recusou): confere a sessão antes de insistir
      if (source && source.readyState === EventSource.CLOSED) {
        source = null;
        get('/api/auth/state').then((st) => {
          if (st?.offline) { setTimeout(() => events.start(), 4000); return; }
          if (st && st.authenticated === false) window.dispatchEvent(new CustomEvent('alexandria:sessao-encerrada'));
          else events.start();
        });
      }
    };
  },
  stop() { source?.close(); source = null; online = true; },
};

window.api = {
  invoke,
  on(channel, fn) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return () => listeners.get(channel)?.delete(fn);
  },
  events,
  info: () => invoke('app:info'),
  openExternal: (url) => { window.open(url, '_blank', 'noopener,noreferrer'); return Promise.resolve({ ok: true }); },
  settings: { get: () => invoke('settings:get'), set: (patch) => invoke('settings:set', patch) },
  // Converter e juntar obras do acervo (convert-service.js)
  convert: { run: (spec) => invoke('convert:run', spec), state: () => invoke('convert:state'), cancel: () => invoke('convert:cancel'), dismiss: () => invoke('convert:dismiss') },
  // O fuso do navegador vai junto: o Diagnóstico compara com o relógio do servidor
  diag: { run: () => invoke('diag:run', { clientTz: Intl.DateTimeFormat().resolvedOptions().timeZone || '' }) },
  catalog: { get: () => invoke('catalog:get'), reconcile: () => invoke('catalog:reconcile'), tidyPlan: () => invoke('catalog:tidyPlan'), tidy: (ids) => invoke('catalog:tidy', ids) },
  work: {
    update: (id, patch, opts) => invoke('work:update', id, patch, opts),
    bulk: (ids, patch) => invoke('work:bulk', ids, patch),
    trash: (id) => invoke('work:trash', id),
    trashMany: (ids) => invoke('work:trashMany', ids),
    duplicates: () => invoke('work:duplicates'),
    distinct: (ids) => invoke('work:distinct', ids),
    setCover: (id, source) => invoke('work:setCover', id, source),
    uploadCover: (id, file) => sendCover('obra', id, file),
    coverPicks: (id) => invoke('work:coverPicks', id),
    findCover: (id) => invoke('work:findCover', id),
    makePrimary: (id, format) => invoke('work:makePrimary', id, format),
    removeAlternate: (id, format) => invoke('work:removeAlternate', id, format),
  },
  series: { setInfo: (name, info) => invoke('series:setInfo', name, info) },
  upload,
  meta: { lookup: (query) => invoke('meta:lookup', query), googleKey: () => invoke('meta:googleKey'), setGoogleKey: (key) => invoke('meta:setGoogleKey', key), testGoogle: () => invoke('meta:testGoogle') },
  importer: {
    state: () => invoke('import:state'),
    scan: (opts) => invoke('import:scan', opts),
    stop: () => invoke('import:stop'),
    update: (id, patch) => invoke('import:update', id, patch),
    bulk: (ids, patch) => invoke('import:bulk', ids, patch),
    remove: (ids) => invoke('import:remove', ids),
    discard: (ids) => invoke('import:discard', ids),
    setCover: (id, source) => invoke('import:setCover', id, source),
    uploadCover: (id, file) => sendCover('rascunho', id, file),
    coverPicks: (id) => invoke('import:coverPicks', id),
    resolve: (id, resolution) => invoke('import:resolve', id, resolution),
    commit: (ids) => invoke('import:commit', ids),
  },
  // O Claude Code no servidor: o login da sua conta e a pesquisa dos dados das obras
  claude: {
    status: () => invoke('claude:status'),
    setToken: (token) => invoke('claude:setToken', token),
    clearToken: () => invoke('claude:clearToken'),
    test: () => invoke('claude:test'),
    settings: (patch) => invoke('claude:settings', patch),
    stop: () => invoke('claude:stop'),
  },
  // Varredura do acervo: conferir se os arquivos das obras abrem
  check: { state: () => invoke('check:state'), start: (scope) => invoke('check:start', scope), stop: () => invoke('check:stop') },
  review: {
    state: () => invoke('review:state'), run: (opts) => invoke('review:run', opts), apply: (choices) => invoke('review:apply', choices), discard: () => invoke('review:discard'),
    undo: (id) => invoke('review:undo', id), covers: (ids) => invoke('review:covers', ids), dropCover: (id, name) => invoke('review:coverDrop', id, name), coversDone: (ids) => invoke('review:coversDone', ids),
  },
  library: {
    status: () => invoke('library:status'),
    init: (opts) => invoke('library:init', opts),
    adopt: (opts) => invoke('library:adopt', opts),
    forget: () => invoke('library:forget'),
    repair: () => invoke('library:repair'),
  },
  auth: {
    state: () => get('/api/auth/state'),
    setup: (password) => post('/api/auth/setup', { password }),
    login: (password, user = '') => post('/api/auth/login', { password, user }),
    // Usuários do visualizador (só o administrador)
    users: () => post('/api/auth/users'),
    addUser: (name, password) => post('/api/auth/user-add', { name, password }),
    setUserPassword: (id, password) => post('/api/auth/user-password', { id, password }),
    removeUser: (id) => post('/api/auth/user-remove', { id }),
    logout: () => post('/api/auth/logout'),
    logoutAll: () => post('/api/auth/logout-all'),
    sessions: () => post('/api/auth/sessions'),
    change: (current, next) => post('/api/auth/change', { current, next }),
  },
  // Telegram: a conta e o canal (as mesmas funções que as telas comuns de login chamam nos apps de desktop)
  tg: {
    status: () => invoke('tg:status'),
    setCredentials: (creds) => invoke('tg:setCredentials', creds),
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
  // O arquivo configuracao.alexandria gerado pelo Admin: escolhido neste computador e lido aqui mesmo
  setup: {
    import: () => new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.alexandria,.json,application/json';
      input.style.display = 'none';
      input.addEventListener('cancel', () => { input.remove(); resolve({ ok: false, canceled: true }); });
      input.addEventListener('change', async () => {
        const file = input.files[0];
        input.remove();
        if (!file) { resolve({ ok: false, canceled: true }); return; }
        if (file.size > 100 * 1024) { resolve({ ok: false, error: 'Este arquivo não é uma configuração do Alexandria.' }); return; }
        resolve(await invoke('setup:importData', await file.text()));
      });
      document.body.append(input);
      input.click();
    }),
  },
  // O acervo do HD × o canal: enviar só quando pedido, atualizar, trazer para o HD
  channel: {
    state: () => invoke('channel:state'),
    send: (ids) => invoke('channel:send', ids),
    retry: (id) => invoke('channel:retry', id),
    cancel: (id) => invoke('channel:cancel', id),
    push: (id) => invoke('channel:push', id),
    pull: (id) => invoke('channel:pull', id),
    bring: (ids) => invoke('channel:bring', ids),
    cancelBring: () => invoke('channel:cancelBring'),
    resolveConflict: (choice) => invoke('channel:resolveConflict', choice),
    refresh: () => invoke('channel:refresh'),
  },
  cache: { clear: async () => ({ ok: true }) },
};

// Trava de ações: enquanto uma gravação que você pediu acontece, a página não deixa repetir nem
// sair no meio (shared/gate-core.js). Fechar ou recarregar a aba no meio pede confirmação.
const gate = installActionGate();

/**
 * As gravações que passam pela trava, com o nome que aparece na espera. Ficam de fora: leituras;
 * a gravação de um campo da ficha ao sair dele; envios de arquivo (têm barra própria); e o que
 * já mostra o próprio andamento com "Parar" (procurar na entrada, guardar no acervo, o Claude).
 */
const GATED = {
  'work.trash': 'Movendo para a lixeira',
  'work.trashMany': 'Movendo para a lixeira',
  'work.bulk': 'Aplicando as alterações',
  'work.distinct': 'Guardando a escolha',
  'work.makePrimary': 'Trocando o arquivo principal',
  'work.removeAlternate': 'Tirando o formato',
  'work.setCover': (id, source) => (source?.kind === 'remove' ? 'Tirando a capa' : 'Trocando a capa'),
  // Linha a linha, clicadas em sequência: só o botão usado fica ocupado (a página não espera)
  'importer.resolve': { label: 'Aplicando a escolha', light: true },
  'importer.remove': { label: 'Tirando da lista', light: true },
  'importer.discard': 'Apagando da entrada',
  'importer.bulk': 'Aplicando as alterações',
  'importer.setCover': (id, source) => (source?.kind === 'remove' ? 'Tirando a capa' : 'Trocando a capa'),
  'catalog.tidy': 'Arrumando as pastas',
  'catalog.reconcile': 'Conferindo o acervo com o HD',
  'review.apply': 'Aplicando o lote',
  'review.discard': 'Descartando o lote',
};

// ?lento=1500 no endereço: atrasa só as gravações travadas, para conferir a trava
const slowMs = Number(new URLSearchParams(location.search).get('lento') || 0) || 0;
export const api = gateApi(gate, window.api, GATED, { slowMs });
