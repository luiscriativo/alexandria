// Ponte das telas do leitor (reader/src/renderer, as mesmas do app de desktop) com o servidor.
//
// No desktop essas telas falam com o Electron por "window.api". Aqui o mesmo "window.api" fala
// com o servidor por HTTP, e o que só existe no desktop (Telegram, fila de downloads, Kindle,
// atualização do app) recebe respostas neutras — as telas escondem essas partes quando
// info().server é verdadeiro.
//
// As preferências de leitura (modo de página, fonte dos livros…) ficam neste navegador; o
// progresso de leitura fica no servidor e vale para todos os navegadores.

// Navegador que não põe a página em tela cheia (iPhone): as telas escondem o botão (ler.css)
if (!document.fullscreenEnabled) document.documentElement.classList.add('no-fullscreen');

const listeners = new Map();
let source = null;
let remoteSeen = -1; // quantas obras só do canal a biblioteca já conhece

function emit(channel, data) {
  for (const fn of listeners.get(channel) || []) { try { fn(data); } catch (err) { console.error(err); } }
}

/** Sem sessão, a entrada é pela tela de senha do servidor; depois dela, volta para cá. */
const toLogin = () => { window.location.replace(`/?voltar=${encodeURIComponent('/ler/')}`); return new Promise(() => {}); };

// Só fala com o servidor depois de confirmar a sessão (evita uma chuva de erros ao abrir sem ter entrado)
let session = null; // { role: 'admin' | 'user', user: nome do usuário }
const ready = (async () => {
  let st = null;
  try { st = await (await fetch('/api/auth/state', { credentials: 'same-origin', cache: 'no-store' })).json(); } catch { st = null; }
  if (st && st.authenticated === false) await toLogin();
  session = st;
})();

async function invoke(channel, ...args) {
  await ready;
  let res;
  try {
    res = await fetch(`/api/rpc/${encodeURIComponent(channel)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1' }, body: JSON.stringify({ args }) });
  } catch {
    return { ok: false, error: 'O servidor não respondeu. Confira se o Alexandria está ligado no Zima e se você está na mesma rede.' };
  }
  if (res.status === 401) return toLogin();
  try { return await res.json(); } catch { return { ok: false, error: `O servidor respondeu de um jeito inesperado (código ${res.status}).` }; }
}

// ── Preferências de leitura (deste navegador) ────────────────────────────

const PREFS_KEY = 'alexandria-leitor';
/** Celular ou tablet (tela de toque, sem mouse). */
const TOUCH = !!window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;
/** Os mesmos padrões do leitor de desktop (reader/src/main/index.js); em tela de toque a página da HQ
    começa inteira na tela, como no app de Android (em pé, ajustada à altura ela ficaria cortada dos lados). */
const DEFAULTS = {
  textSize: 'normal',
  comicMode: 'single', comicFit: TOUCH ? 'page' : 'height', comicDirection: 'auto', comicGap: true,
  pdfMode: 'scroll', pdfFit: 'width',
  bookFont: 'serif', bookSize: 19, bookTheme: 'paper', bookLayout: 'paginated', bookSpacing: 1.55, bookWidth: 720,
  libraryView: 'grid', librarySort: 'recent', seriesSort: 'name',
  downloadsDir: '', cacheLimitGb: 4, kindleEmail: '', fromEmail: '', smtpProvider: 'gmail', smtpHost: '', smtpPort: 465, smtpSecure: true,
  welcomeDone: true,
};
const ZOOM = { normal: 1, large: 1.12, xlarge: 1.25 };

function readPrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch { saved = {}; }
  return { ...DEFAULTS, ...saved, theme: window.alexandriaTheme?.get() || 'system', has_smtpPassword: false, has_apiHash: true, has_session: true };
}

const resolvedTheme = () => document.documentElement.dataset.theme || 'light';
const applyZoom = (size) => { document.documentElement.style.zoom = String(ZOOM[size] || 1); };

function savePrefs(patch) {
  const next = { ...readPrefs(), ...patch };
  if ('theme' in patch) { window.alexandriaTheme?.set(patch.theme); emit('theme', resolvedTheme()); }
  if ('textSize' in patch) applyZoom(patch.textSize);
  const { theme, has_smtpPassword, has_apiHash, has_session, ...keep } = next;
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(keep)); } catch { /* navegação privada: vale só nesta aba */ }
  return { ok: true, settings: readPrefs() };
}

applyZoom(readPrefs().textSize);
if (window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => setTimeout(() => emit('theme', resolvedTheme()), 0));

// ── Avisos do servidor ───────────────────────────────────────────────────

/** Os pedidos de quem está com a sessão: avisa as telas e conta o que o administrador excluiu. */
async function refreshRequests() {
  const st = await invoke('reader:requests:info');
  if (st && st.ok) { emit('requests:state', st); if (st.removed?.length) emit('requests:removed', st.removed); }
  return st;
}

let catalogTimer = null;
/** O acervo mudou no cadastro: busca de novo (uma vez só, mesmo que cheguem vários avisos seguidos). */
function catalogChanged(notify) {
  clearTimeout(catalogTimer);
  catalogTimer = setTimeout(async () => {
    const st = await invoke('reader:catalog');
    if (st && st.status) { emit('catalog:state', st); if (notify) emit('catalog:updated', null); }
    // Obra nova no acervo pode ser a que alguém pediu
    refreshRequests();
  }, 400);
}

function startEvents() {
  if (source) return;
  source = new EventSource('/api/events');
  source.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    const { channel, data } = msg;
    if (channel === 'work:saved' || channel === 'work:removed' || channel === 'catalog:reload') catalogChanged(false);
    else if (channel === 'library:status') catalogChanged(false);
    // Mudou o que existe só no canal do Telegram (alguém enviou pelo Admin, ou uma obra foi trazida para o HD)
    else if (channel === 'channel:state' && Array.isArray(data?.remote)) { const n = data.remote.length; if (n !== remoteSeen) { const first = remoteSeen < 0; remoteSeen = n; if (!first || n) catalogChanged(false); } }
    else if (channel === 'book:pages' || channel === 'toast') emit(channel, data);
  };
  source.onerror = () => {
    if (source && source.readyState === EventSource.CLOSED) {
      source = null;
      fetch('/api/auth/state', { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.json()).then((st) => { if (st.authenticated === false) toLogin(); else setTimeout(startEvents, 3000); }).catch(() => setTimeout(startEvents, 4000));
    }
  };
}
ready.then(startEvents);

// ── O "window.api" que as telas do leitor esperam ────────────────────────

const HERE = { state: 'ready', hasCredentials: true, error: null, channelId: 'hd', channelTitle: 'Biblioteca no HD', channelError: null, channel: { id: 'hd', title: 'Biblioteca no HD' }, user: { id: 'alexandria', name: 'Biblioteca' } };
const nope = async () => ({ ok: false, error: 'Isto não existe na versão do servidor.' });
const fine = async () => ({ ok: true });

window.api = {
  on(channel, fn) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return () => listeners.get(channel)?.delete(fn);
  },
  // readerOnly: entrou um usuário do visualizador (sem Gerenciar); userName é o nome dele
  info: async () => { const i = await invoke('app:info'); return { ...i, dev: false, demo: false, theme: resolvedTheme(), server: true, readerOnly: session?.role === 'user', userName: session?.user || '' }; },
  session: {
    logout: async () => {
      try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1' }, body: '{}' }); } catch { /* sem resposta: a tela de entrada aparece assim mesmo */ }
      return toLogin();
    },
  },
  openExternal: (url) => { window.open(url, '_blank', 'noopener,noreferrer'); return Promise.resolve({ ok: true }); },
  settings: { get: async () => readPrefs(), set: async (patch) => savePrefs(patch || {}) },
  // Aqui não há Telegram: para as telas, a "conexão" é a biblioteca do HD, sempre pronta
  tg: { status: async () => HERE, connect: async () => ({ ok: true, status: HERE }), setCredentials: nope, loginQr: nope, cancelLogin: fine, sendCode: nope, signIn: nope, password: fine, logout: nope, channels: async () => ({ ok: true, channels: [] }), selectChannel: nope },
  setup: { import: nope },
  diag: { run: () => invoke('diag:run', { clientTz: Intl.DateTimeFormat().resolvedOptions().timeZone || '' }) },
  cache: { clear: fine },
  win: {
    setFullScreen: async (on) => { try { if (on) await document.documentElement.requestFullscreen(); else if (document.fullscreenElement) await document.exitFullscreen(); } catch { /* o navegador recusou */ } return { ok: true }; },
    isFullScreen: async () => !!document.fullscreenElement,
  },
  update: { status: async () => ({ state: 'idle', current: '', version: null, manual: true, error: null, supported: false }), check: fine, download: fine, cancel: fine, install: fine },
  catalog: { get: () => invoke('reader:catalog'), refresh: async () => { const st = await invoke('reader:catalog'); if (st && st.status) emit('catalog:state', st); refreshRequests(); return st; } },
  progress: {
    all: () => invoke('reader:progress:all'),
    update: (workId, pos) => invoke('reader:progress:update', workId, pos),
    finished: (workId, done) => invoke('reader:progress:finished', workId, done),
  },
  // Favoritos: ficam no servidor, os de cada pessoa separados
  favorites: {
    all: () => invoke('reader:favorites:all'),
    set: (workId, on) => invoke('reader:favorites:set', workId, on),
  },
  book: {
    open: (workId) => invoke('reader:book:open', workId),
    close: (key) => invoke('reader:book:close', key),
    cancel: fine,
    assets: () => invoke('reader:book:assets'),
  },
  // Pedidos de obras a quem administra (ficam na biblioteca; o Admin de desktop atende)
  requests: {
    info: () => refreshRequests(),
    search: (q) => invoke('reader:requests:search', q),
    send: (pick) => invoke('reader:requests:send', pick),
    cancel: (key) => invoke('reader:requests:cancel', key),
    notified: (keys) => invoke('reader:requests:notified', keys),
  },
  // Sem cópias para ler (o arquivo já está no servidor), sem fila de downloads e sem Kindle
  // Trazer para o HD uma obra que só está no canal do Telegram
  library: { status: async () => ({ ok: true, cacheBytes: 0, pagesBytes: 0, limitBytes: 0, cached: [], downloadsDir: '' }), clear: fine, remove: fine, bring: (id) => invoke('channel:bring', [id]) },
  kindle: { status: async () => ({ ok: true, history: {}, items: [], providers: {}, configError: 'O envio ao Kindle não faz parte da versão do servidor.' }), verify: nope, send: nope, series: nope },
  dl: { add: nope, series: nope, list: async () => [], cancel: fine, cancelAll: fine, retry: fine, clearFinished: fine, reveal: fine, openItem: fine, openFolder: fine, pickDir: nope },
  dev: { capture: nope, exec: nope, emit: nope },
};

document.addEventListener('fullscreenchange', () => emit('win:fullscreen', !!document.fullscreenElement));
