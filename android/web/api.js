// Ponte das telas do leitor (reader/src/renderer, as mesmas do app de desktop) com a parte
// principal do app de Android.
//
// No desktop essas telas falam com o Electron por "window.api". Aqui o mesmo "window.api" fala
// com o Node embutido no APK por HTTP, só dentro do aparelho (127.0.0.1). O que depende do
// computador (fila de downloads para uma pasta, Kindle, atualização do app) recebe respostas
// neutras: as telas escondem essas partes quando info().mobile é verdadeiro.
//
// "AlexandriaNative" é o que a tela do app (Android) oferece: cor das barras do sistema, tela
// cheia, tamanho das letras e abrir links no navegador. No computador (npm run dev) ele não
// existe e a ponte segue sem ele.

const API = new URL('../../api/', import.meta.url).href;
const native = window.AlexandriaNative || null;
const listeners = new Map();

function emit(channel, data) {
  for (const fn of listeners.get(channel) || []) { try { fn(data); } catch (err) { console.error(err); } }
}

async function invoke(channel, ...args) {
  let res;
  try {
    res = await fetch(`${API}rpc/${encodeURIComponent(channel)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }) });
  } catch {
    return { ok: false, error: 'O Alexandria não respondeu. Feche o app e abra de novo.' };
  }
  try { return await res.json(); } catch { return { ok: false, error: `Resposta inesperada do app (código ${res.status}).` }; }
}

// ── Avisos da parte principal ────────────────────────────────────────────

let source = null;
let hadEvents = false;
function startEvents() {
  source = new EventSource(`${API}events`);
  source.onopen = async () => {
    // Reconectou (o sistema pode pausar o app guardado): busca o que mudou nesse meio-tempo
    if (hadEvents) { emit('tg:status', await invoke('tg:status')); const st = await invoke('catalog:get'); if (st?.status) emit('catalog:state', st); }
    hadEvents = true;
  };
  source.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    emit(msg.channel, msg.data);
  };
}
startEvents();

// Voltou para a frente: reconecta e confere as novidades. Saiu da frente: grava logo no Telegram
// onde a pessoa parou (o sistema pode fechar o app guardado a qualquer momento)
document.addEventListener('visibilitychange', () => { invoke(document.hidden ? 'progress:sync' : 'app:resume'); });
// A internet voltou: a parte principal reconecta ao Telegram na hora, sem esperar a próxima
// tentativa. O aviso vem do próprio WebView ("online") e do app (MainActivity chama
// window.alexandriaOnline quando o Android informa uma rede nova); os dois juntos não atrapalham.
let lastOnline = 0;
function backOnline() {
  if (Date.now() - lastOnline < 1500) return;
  lastOnline = Date.now();
  invoke('app:resume', { online: true });
}
window.addEventListener('online', backOnline);
window.alexandriaOnline = backOnline;

// ── Atualização do app ───────────────────────────────────────────────────
// A parte principal confere a versão e baixa o arquivo (android/node-src/apk-updater.js); quem
// instala é o Android, pela tela dele. Na primeira vez a pessoa precisa permitir que o
// Alexandria instale as atualizações dele: as telas explicam (shared/renderer/update.js), o app
// abre a tela dessa permissão e, na volta, a instalação continua sozinha.

let installWhenAllowed = false;

async function installUpdate() {
  if (!native?.installUpdate) return { ok: false, error: 'A instalação só acontece no aparelho, não nesta prévia.' };
  if (!native.canInstall()) { await invoke('update:permission', true); return { ok: false, needsPermission: true }; }
  installWhenAllowed = false;
  await invoke('update:permission', false);
  const why = native.installUpdate();
  return why ? invoke('update:installFailed', why) : { ok: true };
}

function allowInstall() {
  installWhenAllowed = true;
  native?.allowInstall();
  return Promise.resolve({ ok: true });
}

// Voltou da tela da permissão com ela dada: segue para a instalação
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !installWhenAllowed || !native?.canInstall()) return;
  installUpdate();
});

// ── Aparência ────────────────────────────────────────────────────────────

const ZOOM = { normal: 1, large: 1.12, xlarge: 1.25 };
const resolvedTheme = () => document.documentElement.dataset.theme || 'light';
const applyTheme = (pref) => { window.alexandriaTheme?.set(pref || 'system'); native?.setTheme(resolvedTheme()); };
/**
 * Só as letras crescem; o desenho das telas continua cabendo no aparelho. O leitor de livros
 * desconta esse aumento (window.alexandriaTextZoom): o texto do livro tem o tamanho próprio dele.
 */
const applyTextSize = (size) => {
  if (!native) return;
  window.alexandriaTextZoom = ZOOM[size] || 1;
  native.setTextZoom(Math.round(window.alexandriaTextZoom * 100));
};

native?.setTheme(resolvedTheme());
if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => setTimeout(() => { native?.setTheme(resolvedTheme()); emit('theme', resolvedTheme()); }, 0));
}

// Com uma obra aberta, as barras do sistema saem da frente (voltam ao fechar o leitor)
let immersive = false;
function setImmersive(on) {
  if (immersive === !!on) return;
  immersive = !!on;
  native?.setImmersive(immersive);
  emit('win:fullscreen', immersive);
}
new MutationObserver(() => setImmersive(document.documentElement.classList.contains('viewer-open')))
  .observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

// ── Arquivo de configuração (gerado pelo Admin) ──────────────────────────

function pickSetupFile() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    let settled = false;
    const finish = (r) => { if (settled) return; settled = true; input.remove(); resolve(r); };
    input.addEventListener('change', async () => {
      const f = input.files && input.files[0];
      if (!f) { finish({ ok: false, canceled: true }); return; }
      if (f.size > 1024 * 1024) { finish({ ok: false, error: 'Este arquivo é grande demais para ser uma configuração do Alexandria.' }); return; }
      let text = '';
      try { text = await f.text(); } catch { finish({ ok: false, error: 'Não foi possível ler o arquivo escolhido.' }); return; }
      finish(await invoke('setup:importData', text));
    });
    input.addEventListener('cancel', () => finish({ ok: false, canceled: true }));
    document.body.append(input);
    input.click();
  });
}

// ── Arquivos para a estante pessoal ──────────────────────────────────────

/** Manda um arquivo à parte principal, avisando quanto já foi (0 a 1). */
function sendFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API}upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total) onProgress(e.loaded / e.total); };
    xhr.onload = () => { try { resolve(JSON.parse(xhr.responseText)); } catch (err) { reject(err); } };
    xhr.onerror = () => reject(new Error('falhou'));
    xhr.onabort = () => reject(new Error('interrompido'));
    xhr.send(file);
  });
}

/** Abre o seletor de arquivos do Android e entrega cada arquivo escolhido à parte principal. */
function pickShelfFiles() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.display = 'none';
    let settled = false;
    const finish = (r) => { if (settled) return; settled = true; input.remove(); resolve(r); };
    input.addEventListener('change', async () => {
      const list = [...(input.files || [])];
      if (!list.length) { finish({ ok: false, canceled: true }); return; }
      const files = [];
      const errors = [];
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        // As telas mostram o andamento: um arquivo grande leva um tempo para chegar ao app
        const tell = (fraction) => emit('shelf:receiving', { index: i, total: list.length, name: f.name, size: f.size, fraction });
        tell(0);
        try {
          const r = await sendFile(f, tell);
          if (r?.ok) files.push(r.file); else errors.push(r?.error || `"${f.name}" não pôde ser recebido.`);
        } catch { errors.push(`"${f.name}" não pôde ser lido.`); }
      }
      finish(files.length ? { ok: true, files, errors } : { ok: false, error: errors[0] || 'Nenhum arquivo pôde ser lido.' });
    });
    input.addEventListener('cancel', () => finish({ ok: false, canceled: true }));
    document.body.append(input);
    input.click();
  });
}

// ── O "window.api" que as telas do leitor esperam ────────────────────────

const nope = async () => ({ ok: false, error: 'Isto não existe na versão para Android.' });
const fine = async () => ({ ok: true });

window.api = {
  on(channel, fn) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return () => listeners.get(channel)?.delete(fn);
  },
  info: async () => ({ ...(await invoke('app:info')), theme: resolvedTheme() }),
  openExternal: async (url) => {
    if (!/^(https?:\/\/|tg:\/\/)/.test(String(url))) return { ok: false };
    if (native) native.openExternal(String(url)); else window.open(url, '_blank', 'noopener,noreferrer');
    return { ok: true };
  },
  settings: {
    get: async () => {
      const s = await invoke('settings:get');
      if (s && !s.error) { applyTheme(s.theme); applyTextSize(s.textSize); }
      return s;
    },
    set: async (patch) => {
      const r = await invoke('settings:set', patch || {});
      if (r?.ok) {
        if (patch && 'theme' in patch) { applyTheme(r.settings.theme); emit('theme', resolvedTheme()); }
        if (patch && 'textSize' in patch) applyTextSize(r.settings.textSize);
      }
      return r;
    },
  },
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
  setup: { import: pickSetupFile },
  diag: { run: () => invoke('diag:run') },
  cache: { clear: () => invoke('cache:clear') },
  win: { setFullScreen: async (on) => { setImmersive(on); return { ok: true }; }, isFullScreen: async () => immersive },
  update: {
    status: () => invoke('update:status'),
    check: () => invoke('update:check'),
    download: () => invoke('update:download'),
    cancel: () => invoke('update:cancel'),
    install: installUpdate,
    allowInstall,
  },
  catalog: { get: () => invoke('catalog:get'), refresh: () => invoke('catalog:refresh') },
  progress: {
    all: () => invoke('progress:all'),
    update: (workId, pos) => invoke('progress:update', workId, pos),
    finished: (workId, done) => invoke('progress:finished', workId, done),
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
  // Estante pessoal: as mesmas chamadas do desktop; só escolher os arquivos é diferente (o
  // Android entrega o arquivo à tela, que o repassa para a parte principal)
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
    pick: pickShelfFiles,
    analyze: (token) => invoke('shelf:analyze', token),
    discard: (draftId) => invoke('shelf:discard', draftId),
    add: (draftId, payload) => invoke('shelf:add', draftId, payload),
    remove: (workId) => invoke('shelf:remove', workId),
    cancelJob: (id) => invoke('shelf:job:cancel', id),
    retryJob: (id) => invoke('shelf:job:retry', id),
    dismissJob: (id) => invoke('shelf:job:dismiss', id),
    update: (workId, patch, opts) => invoke('shelf:update', workId, patch, opts),
    // Compartilhar a estante inteira por um link de convite
    share: () => invoke('shelf:share'),
    shareMembers: () => invoke('shelf:share:members'),
    shareRemove: (userId) => invoke('shelf:share:remove', userId),
    shareStop: (link) => invoke('shelf:share:stop', link),
  },
  // Estantes que amigos compartilharam com esta conta (só para ler)
  friends: {
    state: () => invoke('friends:state'),
    refresh: () => invoke('friends:refresh'),
    join: (link) => invoke('friends:join', link),
    leave: (id) => invoke('friends:leave', id),
  },
  // Obras baixadas para ler sem internet: ficam no aparelho até a pessoa remover
  offline: {
    state: () => invoke('offline:state'),
    add: (ids) => invoke('offline:add', ids),
    remove: (ids) => invoke('offline:remove', ids),
    removeAll: () => invoke('offline:removeAll'),
    cancel: (workId) => invoke('offline:cancel', workId),
  },
  // Sem fila de downloads para uma pasta e sem Kindle (as cópias para ler ficam no próprio app)
  kindle: { status: async () => ({ ok: true, history: {}, items: [], providers: {}, configError: 'O envio ao Kindle não faz parte da versão para Android.' }), verify: nope, send: nope, series: nope },
  dl: { add: nope, series: nope, list: async () => [], cancel: fine, cancelAll: fine, retry: fine, clearFinished: fine, reveal: fine, openItem: fine, openFolder: fine, pickDir: nope },
  dev: { capture: nope, exec: nope, emit: nope },
};
