// Alexandria Admin — processo principal do app de catalogação.
'use strict';

const { app, dialog, shell, nativeTheme, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { AppCore, applyDevProfile, devArg } = require('./shared/app-core');
const { windowsIdentity } = require('./shared/win-shortcut');
const { friendlyError, userError, floodWaitSeconds, formatWait, rawMessage, isCancel } = require('./shared/errors');
const { plural, formatBytes } = require('./shared/format');
const { serializeCatalog, catalogSizeStatus } = require('./shared/catalog');
const { catalogStats, categories, tagsOf, publishers, seriesList, sortKey, displayTitle, numberLabel, referencedMessageIds, KIND_LABEL } = require('./shared/catalog-view');
const { KINDS } = require('./shared/schema');
const { MIME, FORMAT_LABEL, COMIC_FORMATS, detectFormat } = require('./shared/formats');
const zipRepair = require('./shared/zip-repair');
const archive = require('./shared/archive');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { CatalogStore } = require('./catalog-store');
const { UploadQueue, uploadLimit } = require('./upload-queue');
const { Imaging } = require('./imaging');
const importer = require('./importer');
const md = require('./metadata');
const claude = require('./claude');
const review = require('./review');
const covers = require('./covers');
const cleanup = require('./channel-cleanup');
const duplicates = require('./duplicates');
const { CoverPicks } = require('./shared/cover-picks');
const { PendingCovers, keepFoundCovers, undoFields, undoneWork, COVERS_ASKED, COVERS_ASKED_ONE, COVERS_SHOWN, COVERS_KEEP_MS } = require('./shared/research-kit');
const coverCompare = require('./shared/cover-compare');
const fileQuality = require('./shared/file-quality');
const { BookOpener } = require('./shared/books');
const fileCheck = require('./shared/file-check');
const { LibraryCheck } = require('./shared/library-check');
const wm = require('./shared/work-meta');
const dlWire = require('./downloads/wire');
const { ZimaInbox } = require('./downloads/zima');
const { RequestsAdmin } = require('./requests-admin');
const { TelegramSources } = require('./tg-sources');
const { setupConvert } = require('./convert-jobs');
const { indexWorks, fileProbe, findOwnedFile, findOwnedSize, isComicName } = require('./downloads/owned');
const { NOTE_TAG, formatNote, parseNote } = require('./shared/requests');
const { thumbFor } = require('./shared/book-search');

applyDevProfile();
// Identidade no Windows (barra de tarefas e notificações) e atalho do Menu Iniciar com ícone
windowsIdentity({ appUserModelId: 'io.github.luiscriativo.alexandria-admin', toastActivatorClsid: '{B2B402CF-3728-4C29-9BFC-2C5BAF6F5300}' });
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const core = new AppCore({
  appName: 'Alexandria Admin',
  defaults: {
    theme: 'dark', onlineLookup: true, setupExported: false,
    claudeOn: true, claudePath: '', claudeModel: '', descriptionMax: 600, claudeInstructions: '', lastFolder: '', reviewBatch: review.BATCH_DEFAULT,
    ...dlWire.settingsDefaults,
    requestsEnabled: false, // pedidos de obras de quem lê (aba Pedidos)
    tgSourceFolder: null,   // a pasta do Telegram cujas conversas são fontes de arquivos (Fontes do Telegram)
  },
  secretKeys: [...dlWire.secretKeys, 'googleBooksKey'],
  settingsRules: {
    onlineLookup: (v) => !!v,
    requestsEnabled: (v) => !!v,
    tgSourceFolder: (v) => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isInteger(n)) throw new Error('Pasta inválida.'); return n; },
    setupExported: (v) => !!v,
    // O Admin é sempre escuro (tinta): é o que o diferencia do Alexandria, que é de papel
    theme: () => { nativeTheme.themeSource = 'dark'; return 'dark'; },
    claudeOn: (v) => !!v,
    claudePath: (v) => { const p = String(v || '').trim(); if (p && !fs.existsSync(p)) throw new Error('Esse arquivo não existe.'); return p; },
    claudeModel: (v) => String(v || '').trim().slice(0, 60),
    descriptionMax: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 200 || n > 2000) throw new Error('Use um tamanho entre 200 e 2000 caracteres.'); return n; },
    claudeInstructions: (v) => String(v || '').slice(0, 1000),
    reviewBatch: (v) => review.cleanBatch(v),
    googleBooksKey: (v) => String(v || '').trim().slice(0, 200),
    ...dlWire.settingsRules,
  },
  rendererDir: path.join(__dirname, '..', 'renderer'),
  preload: path.join(__dirname, 'preload.js'),
  icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
  window: { width: 1440, height: 900, minWidth: 1100, minHeight: 700 },
  extraChecks: () => adminChecks(),
  isBusy: () => (queue?.isBusy() ? 'Há obras sendo enviadas.' : null),
});

const isPremium = () => !!core.telegram.status?.user?.premium;
let premiumCheckedAt = 0;
/** Relê a conta de tempos em tempos: quem assina o Premium passa a enviar até 4 GB sem reconectar. */
async function checkPremium({ maxAge = 5 * 60 * 1000 } = {}) {
  if (Date.now() - premiumCheckedAt > maxAge) {
    premiumCheckedAt = Date.now();
    await core.telegram.refreshUser?.();
  }
  return isPremium();
}
const claudeExe = () => claude.findClaude(core.settings.get('claudePath'));
let store;
let queue;
let imaging;
let sources; // workId → { path, pack } (de onde veio o arquivo, só neste computador)
let dl; // Buscar livros e Downloads (downloads/wire.js)
let conv; // Converter e juntar (convert-jobs.js)
let requestsAdmin; // Pedidos de quem lê (requests-admin.js)
let tgSources; // Fontes do Telegram: arquivos de outros canais e grupos da conta (tg-sources.js)
/** Dados que você corrigiu à mão antes de baixar: caminho do arquivo (minúsculas) → dados da ficha. */
const importHints = new Map();

/** Os caminhos (em minúsculas) que a importação e a fila de envio ainda usam: o que está neles não pode ser limpo. */
function pathsInUse() {
  return new Set([
    ...(session ? [...session.drafts.map((d) => d.path), ...session.todo.map((e) => e.path), ...(session.reading ? [session.reading] : [])] : []),
    ...queue.list().filter((j) => !['done', 'canceled'].includes(j.stage)).map((j) => j.file),
  ].filter(Boolean).map((p) => path.resolve(p).toLowerCase()));
}

/** Os dados corrigidos à mão valem na ficha assim que o arquivo é lido, antes de ele seguir para o catálogo. */
function applyImportHint(d, s) {
  const k = path.resolve(d.path).toLowerCase();
  const hint = importHints.get(k);
  if (!hint) return;
  importHints.delete(k);
  const clean = cleanMeta(hint);
  Object.assign(d.meta, clean);
  const edited = s.edited.get(d.id) || new Set();
  for (const f of Object.keys(clean)) { edited.add(f); d.sources[f] = 'manual'; }
  s.edited.set(d.id, edited);
}

/**
 * Fontes do Telegram: as conversas de uma pasta da conta viram uma fonte de arquivos. O que é
 * baixado entra na importação de sempre (e/ou vai para a biblioteca do Zima).
 */
function setupTgSources() {
  const zima = new ZimaInbox(() => core.settings.get('zimaInbox'));
  let idx = null;
  // As fontes têm centenas de milhares de arquivos e a pergunta "já tenho?" é feita para todos.
  // Ler o nome é o que mais demora e não depende do acervo: fica guardado (uma linha por pedaço,
  // a primeira é a chave de HQ). A resposta, que depende do acervo, quem guarda é o tg-sources.
  const probes = new Map(); // nome do arquivo → "chave de HQ\npedaço\npedaço"
  const probe = (name) => {
    let p = probes.get(name);
    if (p === undefined) {
      p = fileProbe(name).join('\n');
      if (probes.size > 2000000) probes.clear();
      probes.set(name, p);
    }
    return p;
  };
  const ownedOf = (name) => {
    idx = idx || indexWorks(works());
    const has = findOwnedFile(probe(name).split('\n'), idx, { comic: isComicName(name) });
    return has ? { id: has.id, title: has.title } : null;
  };
  // O nome é outro, mas o arquivo tem o mesmo formato e o mesmo tamanho, byte a byte, de um do acervo
  const ownedBySize = (name, size) => {
    idx = idx || indexWorks(works());
    const has = findOwnedSize(name, size, idx);
    return has ? { id: has.id, title: has.title, bySize: true } : null;
  };
  tgSources = new TelegramSources({
    dir: userDir(), telegram: core.telegram,
    getFolderId: () => core.settings.get('tgSourceFolder'),
    ownedOf,
    ownedBySize,
    // O arquivo principal da obra do acervo, para comparar com o arquivo da fonte que parece ser ela
    ownedFile: (id) => { const w = store?.getWork(id); return w?.file?.messageId ? { messageId: w.file.messageId, format: w.format, size: w.file.size || 0, pages: w.pages || 0 } : null; },
    ownedReset: () => { idx = null; },
    // Medir a qualidade sem baixar: o PDF é lido por trechos pelo PDF.js e a página de amostra é
    // decodificada na janela escondida (imaging.js), que só existe depois que o app abre
    pdfPage: async (file, index, withImage, maxSide) => {
      const pub = core.stream.registerSource(file);
      try { return await imaging.pdfPage(pub.url, index, withImage, maxSide); } finally { pub.release(); }
    },
    imageMetrics: (image) => imaging.imageMetrics(image),
    pageGray: (image) => imaging.tinyGray(image),
    // A capa tirada de dentro do arquivo é uma página inteira: fica guardada pequena
    shrinkImage: async (image) => (await imaging.toJpeg(image, { maxSide: 480, quality: 0.82 }))?.buffer || null,
    inUse: pathsInUse,
    fate: tgFate,
    onDownloaded: async ({ file, target, meta }) => {
      if (target !== 'desktop') await zima.deliver(file, { id: 'fonte-' + Date.now().toString(36), size: fs.statSync(file).size });
      if (target !== 'zima') {
        if (meta && Object.keys(meta).length) importHints.set(path.resolve(file).toLowerCase(), meta);
        await addToImport([file], { remember: false });
      }
    },
  });
  let last = 0;
  let pending = null;
  // Durante a leitura e os downloads o estado muda várias vezes por segundo: a tela recebe no máximo 4 por segundo
  tgSources.on('state', (st) => {
    const t = Date.now();
    clearTimeout(pending);
    if (t - last > 250) { last = t; core.send('tgs:state', st); } else pending = setTimeout(() => { last = Date.now(); core.send('tgs:state', tgSources.state()); }, 260);
  });
  const ready = () => core.telegram.status?.state === 'ready';
  core.handle('tgs:state', () => tgSources.state());
  core.handle('tgs:folders', async () => ({ ok: true, folders: await tgSources.folders() }));
  core.handle('tgs:setFolder', (id) => {
    const next = id == null || id === '' ? null : Number(id);
    if (next !== core.settings.get('tgSourceFolder')) { core.settings.set({ tgSourceFolder: next }); tgSources.folderChanged(); }
    if (next != null && ready()) tgSources.refresh().catch(() => {});
    return tgSources.state();
  });
  core.handle('tgs:refresh', () => {
    if (!ready()) throw userError('Conecte o Admin ao Telegram para ler as fontes.', 'NOT_CONNECTED');
    tgSources.refresh().catch(() => {});
    return tgSources.state();
  });
  core.handle('tgs:stop', () => { tgSources.stop(); return tgSources.state(); });
  core.handle('tgs:setEnabled', (key, on) => tgSources.setEnabled(key, on));
  core.handle('tgs:forget', (key) => tgSources.forget(key));
  core.handle('tgs:search', (opts) => tgSources.find(opts || {}));
  // state: 'ok' (veio), 'none' (a fonte e o arquivo não têm capa) ou 'later' (não foi buscada agora: pausa, rede, saiu da fila)
  core.handle('tgs:cover', async (ref) => { const file = await tgSources.cover(String(ref)); return { ok: true, file, state: file ? 'ok' : tgSources.coverMissing(String(ref)) }; });
  core.handle('tgs:owned', async (ref) => ({ ok: true, owned: await tgSources.ownedQuality(String(ref)) }));
  core.handle('tgs:coversDrop', () => { tgSources.dropCoverQueue(); tgSources.dropQualityQueue(); return { ok: true }; });
  core.handle('tgs:quality', async (ref) => ({ ok: true, quality: await tgSources.quality(String(ref)) }));
  core.handle('tgs:sample', (ref, index) => tgSources.sample(String(ref), index == null ? null : Number(index)));
  core.handle('tgs:sampleLike', (ref, index, look) => tgSources.sampleLike(String(ref), index == null ? null : Number(index), look));
  core.handle('tgs:seen', (refs, on) => tgSources.markSeen(refs, on !== false));
  core.handle('tgs:seenQuery', (opts, on) => tgSources.markSeenFound(opts || {}, on !== false));
  core.handle('tgs:verify', async (refs) => ({ ok: true, gone: await tgSources.verify(refs) }));
  core.handle('tgs:download', (items, target) => tgSources.download(items, target));
  core.handle('tgs:cancel', (ref) => tgSources.cancel(ref));
  core.handle('tgs:clear', () => tgSources.clearFinished());
  core.handle('tgs:dropDownloads', (refs) => tgSources.dropDownloads(Array.isArray(refs) ? refs.slice(0, 2000) : []));
  core.on('channel-ready', () => { if (core.settings.get('tgSourceFolder') != null) tgSources.refresh().catch(() => {}); });
  core.on('logged-out', () => tgSources.stop());
  tgSources.startAuto();
}

/**
 * Pedidos de quem lê: os do leitor de desktop e do Android chegam por mensagem do Telegram; os
 * dos usuários do Zima, pela pasta da biblioteca. Ligar os pedidos deixa uma nota no canal com
 * o @usuário desta conta (é por ela que os leitores sabem para quem mandar) e avisa o Zima.
 */
function setupRequests() {
  const zima = new ZimaInbox(() => core.settings.get('zimaInbox'));
  const enabled = () => !!core.settings.get('requestsEnabled');
  const account = () => ({ username: core.telegram.status?.user?.username || '' });
  requestsAdmin = new RequestsAdmin({
    dir: userDir(), telegram: core.telegram, getWorks: works,
    getZimaInbox: () => core.settings.get('zimaInbox') || '', isEnabled: enabled,
    thumbFor: (r) => thumbFor(r, { googleKey: core.settings.get('googleBooksKey') }),
  });
  requestsAdmin.on('list', () => core.send('requests:summary', requestsAdmin.summary()));
  requestsAdmin.on('new', (news) => core.notify(news.length === 1 ? 'Novo pedido de obra' : news.length + ' pedidos de obra novos', news.slice(0, 3).map((r) => r.title).join(', '), () => core.send('requests:show')));

  /** A nota do canal acompanha a chave liga/desliga e o @usuário da conta. */
  async function syncNote() {
    if (core.telegram.status?.state !== 'ready' || !core.settings.get('channelId')) return 'offline';
    const existing = await core.telegram.findChannelNote(NOTE_TAG);
    if (!enabled()) { if (existing) await core.telegram.deleteMessages([existing.messageId]); return 'off'; }
    const u = account().username;
    if (!u) return 'no-username';
    if (existing && parseNote(existing.text) === u) return 'ok';
    await core.telegram.saveChannelNote(formatNote(u), existing?.messageId);
    return 'ok';
  }
  const state = async ({ fresh = false } = {}) => {
    if (enabled() && (fresh || !requestsAdmin.fetchedAt)) await requestsAdmin.refresh().catch(() => {});
    return { ok: true, enabled: enabled(), account: account(), zima: { configured: !!core.settings.get('zimaInbox') }, list: requestsAdmin.list(), summary: requestsAdmin.summary() };
  };
  core.handle('requests:list', (opts) => state(opts || {}));
  core.handle('requests:setEnabled', async (on) => {
    if (on && core.telegram.status?.state !== 'ready') throw userError('Conecte o Admin ao Telegram antes de ligar os pedidos.', 'NOT_CONNECTED');
    if (on && !account().username) throw userError('A sua conta do Telegram precisa de um nome de usuário (@nome) para receber os pedidos. Crie um no Telegram, em Configurações → Nome de usuário, e tente de novo.', 'NO_USERNAME');
    core.settings.set({ requestsEnabled: !!on });
    await syncNote();
    await requestsAdmin.syncZima().catch(() => {});
    return state({ fresh: true });
  });
  core.handle('requests:delete', async (key) => { await requestsAdmin.remove(key); return state(); });
  core.handle('requests:cover', async (key) => ({ ok: true, thumb: await requestsAdmin.cover(key) }));
  // Colocar um arquivo à mão para um pedido: vai para a importação daqui (e daí para o canal),
  // para a biblioteca do Zima, ou para os dois
  core.handle('requests:addFile', async (key, target) => {
    const g = requestsAdmin.list().find((x) => x.key === String(key));
    if (!g) throw userError('Este pedido não está mais na lista.', 'NOT_FOUND');
    const t = ['desktop', 'zima', 'both'].includes(target) ? target : 'desktop';
    const r = await dialog.showOpenDialog(core.win, { title: 'Arquivo para o pedido "' + g.title + '"', defaultPath: core.settings.get('lastFolder') || undefined, properties: ['openFile', 'multiSelections'], filters: [{ name: 'HQs e livros', extensions: SUPPORTED }, { name: 'Todos os arquivos', extensions: ['*'] }] });
    if (r.canceled || !r.filePaths.length) return { ok: true, canceled: true };
    const out = { ok: true, files: r.filePaths.length, imported: 0, zima: 0, zimaError: null };
    if (t !== 'desktop') {
      for (const p of r.filePaths) {
        try { await zima.deliver(p, { id: 'pedido-' + Date.now().toString(36), size: fs.statSync(p).size }); out.zima++; } catch (err) { out.zimaError = friendlyError(err); break; }
      }
    }
    if (t !== 'zima') { await addToImport(r.filePaths); out.imported = r.filePaths.length; }
    return out;
  });
  core.on('channel-ready', () => { syncNote().catch(() => {}); requestsAdmin.refresh().catch(() => {}); });
  requestsAdmin.startPolling();
}
let quitConfirmed = false;

const userDir = (...p) => path.join(app.getPath('userData'), ...p);
const coverDir = () => userDir('capas');
const works = () => store?.catalog?.works || [];

// ── Legenda das mensagens no canal (para quem abrir o canal no Telegram) ──

const KIND_EMOJI = { comic: '💬', manga: '🎎', book: '📖', magazine: '📰' };

function captionOf(w) {
  const num = numberLabel(w);
  const head = `${KIND_EMOJI[w.kind] || '📚'} ${displayTitle(w)}`;
  const sub = [w.series && !displayTitle(w).startsWith(w.series) ? `${w.series}${num ? ` ${num}` : ''}` : '', (w.authors || []).join(', '), w.publisher, w.year].filter(Boolean).join(' · ');
  return sub ? `${head}\n${sub}` : head;
}

function captionFor(job) {
  const w = store.getWork(job.target?.workId);
  return w ? captionOf(w) : job.label;
}

// ── Diagnóstico extra ────────────────────────────────────────────────────

async function adminChecks() {
  const checks = [];
  const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix });
  if (core.telegram.status?.state === 'ready') await checkPremium({ maxAge: 0 });
  const exe = claudeExe();
  if (!core.settings.get('claudeOn')) add('Ferramentas', 'claude', 'Sugestões com o Claude', 'warn', 'Desligadas em Configurações › Metadados.', { id: 'settings:metadata', label: 'Configurar' });
  else if (!exe) add('Ferramentas', 'claude', 'Sugestões com o Claude', 'warn', 'Não encontrei o Claude Code (claude). Sem ele dá para cadastrar tudo, só que sem a pesquisa automática dos dados.', { id: 'settings:metadata', label: 'Configurar' });
  else {
    const v = claude.claudeVersion(exe);
    add('Ferramentas', 'claude', 'Sugestões com o Claude', v ? 'ok' : 'warn', v ? `Claude Code ${v} (${exe}).` : `Encontrado em ${exe}, mas não respondeu ao "--version".`, v ? null : { id: 'settings:metadata', label: 'Configurar' });
  }
  add('Ferramentas', 'lookup', 'Busca em Google Books e Open Library', core.settings.get('onlineLookup') ? 'ok' : 'warn', core.settings.get('onlineLookup') ? 'Ligada (sem conta, só o título/ISBN da obra é enviado).' : 'Desligada em Configurações › Metadados.', null);
  const ch = core.telegram.channelInfo;
  if (ch && core.telegram.channel) {
    add('Telegram', 'premium', 'Tamanho máximo por arquivo', 'ok', isPremium()
      ? 'Conta Premium: arquivos de até 4 GB.'
      : 'Conta comum: arquivos de até 2 GB. Com o Telegram Premium o limite sobe para 4 GB (o app percebe sozinho).', null);
    add('Telegram', 'admin', 'Permissão para publicar', ch.canPost ? 'ok' : 'error', ch.canPost ? 'Esta conta pode postar no canal.' : 'Esta conta não é administradora do canal: não consegue publicar.', ch.canPost ? null : { id: 'settings:telegram', label: 'Escolher outro canal' });
  }
  if (store) {
    const st = store.publicStatus();
    const map = {
      synced: ['ok', `Publicado (revisão ${st.revision})${st.publishedAt ? ` às ${new Date(st.publishedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : ''}.`],
      empty: ['warn', 'O canal ainda não tem catálogo: ele é criado ao enviar a primeira obra.'],
      pending: ['busy', 'Alterações aguardando publicação…'],
      publishing: ['busy', 'Publicando…'],
      error: ['error', st.error || 'Falha ao publicar.'],
      offline: ['error', st.error || 'Sem conexão.'],
      conflict: ['warn', st.conflict?.massRemoval
        ? `O catálogo do canal está sem ${plural(st.conflict.massRemoval, 'obra', 'obras')} que ${st.conflict.massRemoval === 1 ? 'está' : 'estão'} neste computador. Escolha no aviso do topo se elas ficam.`
        : 'A mesma obra foi editada aqui e em outro lugar. Escolha no aviso do topo qual versão fica; o resto do catálogo é juntado sozinho.'],
      loading: ['busy', 'Carregando…'],
      idle: ['warn', 'Aguardando a conexão com o canal.'],
    }[st.state] || ['warn', st.state];
    if (store.catalog) {
      const s = catalogStats(store.catalog);
      map[1] += ` ${plural(s.works, 'obra', 'obras')} em ${plural(s.series, 'série', 'séries')}.`;
    }
    add('Catálogo', 'catalog', 'Catálogo no canal', map[0], map[1], st.state === 'error' || st.state === 'offline' ? { id: 'publish', label: 'Publicar agora' } : null);
    if (store.catalog) {
      let bytes = 0;
      try { bytes = serializeCatalog(store.catalog).length; } catch { /* catálogo inválido: o item acima já avisa */ }
      if (bytes) {
        const lv = catalogSizeStatus(bytes);
        const detail = lv.level === 'ok' ? `${formatBytes(bytes)} compactado. Publica e abre rápido no Alexandria.`
          : `${formatBytes(bytes)} compactado. Ainda funciona, mas cada publicação demora mais e o Alexandria baixa o arquivo todo a cada novidade.`;
        add('Catálogo', 'catalog-size', 'Tamanho do catálogo', lv.state, detail, null);
      }
      const pending = works().filter((w) => !w.file && !queue?.pendingFor(w.id));
      if (pending.length) {
        // Confere antes de oferecer "Reenviar": o original de cada uma ainda está onde estava?
        const found = await countExisting(pending.map((w) => sources[w.id]?.path));
        const gone = pending.length - found;
        const head = `${plural(pending.length, 'obra está', 'obras estão')} no catálogo sem o arquivo (o envio falhou, foi cancelado ou não chegou a ser criado).`;
        const how = 'importe os arquivos de novo de onde eles estiverem agora (cada obra é completada sozinha), use "Trocar arquivo" na ficha, ou apague do catálogo as que você não tem mais';
        const detail = !gone ? `${head} ${found === 1 ? 'O original ainda está' : `Os originais das ${found} ainda estão`} no lugar: "Reenviar" coloca na fila.`
          : found ? `${head} ${plural(found, 'original ainda está', 'originais ainda estão')} no lugar ("Reenviar" coloca na fila). ${plural(gone, 'não foi encontrado', 'não foram encontrados')} neste computador: ${how}. No Acervo, o filtro "Sem arquivo" mostra quais são.`
            : `${head} ${gone === 1 ? 'O original não foi encontrado' : 'Nenhum original foi encontrado'} neste computador (pasta movida, HD ou pasta de rede desligados?): ${how}. No Acervo, o filtro "Sem arquivo" mostra quais são.`;
        add('Catálogo', 'pending', 'Obras sem arquivo', 'warn', detail, found ? { id: 'retry-pending', label: found === pending.length ? 'Reenviar' : `Reenviar ${found}` } : { id: 'delete-missing', label: 'Apagar do catálogo…' });
      }
    }
  }
  if (queue) {
    const q = queue.summary();
    add('Catálogo', 'queue', 'Envios', q.errors || q.interrupted ? 'warn' : 'ok',
      q.active ? `${plural(q.active, 'obra na fila', 'obras na fila')}.` : q.errors || q.interrupted ? `${plural(q.errors + q.interrupted, 'envio precisa', 'envios precisam')} de atenção.` : 'Nada pendente.',
      q.errors || q.interrupted ? { id: 'retry-uploads', label: 'Tentar de novo' } : null);
  }
  return checks;
}

/** As obras sem arquivo no canal, sem envio na fila e cujo original não está mais onde estava. */
async function missingOriginals() {
  const list = works().filter((w) => !w.file && !queue.pendingFor(w.id));
  const out = [];
  for (let i = 0; i < list.length; i += 40) {
    const part = list.slice(i, i + 40);
    const ok = await Promise.all(part.map((w) => (sources[w.id]?.path ? countExisting([sources[w.id].path]) : 0)));
    part.forEach((w, k) => { if (!ok[k]) out.push({ id: w.id, title: displayTitle(w) }); });
  }
  return { ok: true, works: out };
}

/**
 * Quantos destes caminhos existem agora. Sem travar o app: as consultas vão em paralelo (uma
 * pasta de rede lenta ou desligada demora a responder) e o que não responder em 8 s conta como
 * não encontrado.
 */
async function countExisting(paths) {
  const list = paths.filter(Boolean);
  let found = 0;
  const one = (p) => Promise.race([fs.promises.access(p).then(() => true, () => false), new Promise((r) => { const t = setTimeout(() => r(false), 8000); t.unref?.(); })]);
  for (let i = 0; i < list.length; i += 40) found += (await Promise.all(list.slice(i, i + 40).map(one))).filter(Boolean).length;
  return found;
}

// ── Metadados: limpeza e grafias do acervo (shared/work-meta.js, com as obras deste canal) ──

const cleanMeta = (patch) => wm.cleanMeta(patch, works());
const knownSeries = (name, list = works()) => wm.knownSeries(name, list);
const canonicalMeta = (meta) => wm.canonicalMeta(meta, works());
// As listas do acervo (séries, editoras, gêneros, tags) para a importação: refeitas só quando o acervo muda
let catIndex = null;
// O índice do acervo para achar obras repetidas, idem (a cada arquivo lido a comparação roda várias vezes)
let dupIndex = null;
let ownIndex = null; // o índice do "já tenho" (downloads/owned.js), para a importação perguntar quando um arquivo parece uma obra do acervo
/**
 * A obra do acervo que este rascunho parece ser, pelo nome do arquivo: o mesmo reconhecimento do
 * selo "No acervo" das fontes. O que o selo reconhece, a importação não deixa entrar sem perguntar.
 */
const likeCache = new WeakMap(); // rascunho → { idx, id }
function looksLikeWork(d) {
  if (d.folder || !d.name) return null;
  ownIndex = ownIndex || indexWorks(works());
  const had = likeCache.get(d);
  if (had && had.idx === ownIndex) return had.id;
  const id = findOwnedFile(fileProbe(d.name), ownIndex, { comic: COMIC_FORMATS.has(d.format) })?.id || null;
  likeCache.set(d, { idx: ownIndex, id });
  return id;
}
const findDups = (drafts) => duplicates.findDuplicates(drafts, works(), (dupIndex = dupIndex || duplicates.indexWorks(works())), { looksLike: looksLikeWork });
const fitToCatalog = (d) => wm.fitToCatalog(d, works(), (catIndex = catIndex || wm.catalogIndex(works())));
const { workFromDraft } = wm;

// ── Importação ───────────────────────────────────────────────────────────

/** A importação em andamento (uma por vez, várias obras). */
let session = null;

function newSession() {
  session = {
    id: crypto.randomUUID(), drafts: [], skipped: [], scan: null, ac: new AbortController(), edited: new Map(),
    todo: [],              // arquivos achados que ainda vão ser lidos
    running: false,        // há uma leitura em andamento (os novos arquivos entram na mesma fila)
    recent: new Set(),     // obras criadas nesta importação (para o melhor formato virar o principal)
    sent: newTally(),      // o que foi direto para a fila de envio desde a última vez que avisei
    autoOff: false,        // o envio direto desistiu: a lista aparece inteira, com o botão de enviar
    autoFails: 0,          // tentativas seguidas que falharam
    autoUntil: 0,          // não tentar de novo antes desta hora (pausa pedida pelo Telegram, queda de conexão)
    autoNote: '',          // por que o envio direto está esperando (aparece na tela)
    startedAt: Date.now(),
  };
  return session;
}

const newTally = () => ({ works: 0, extras: 0, replaced: 0, same: 0, noCover: 0, resent: 0 });

/** Dá para enviar agora sem perguntar nada? (canal aberto, catálogo carregado e sem conflito) */
const canAuto = () => !!(core.telegram.channel && store?.catalog && !store.publicStatus().conflict);

/** O que entra sozinho e o que espera você (shared/duplicates.js), com o limite do Telegram. */
function planOf(s, dups) {
  const limit = uploadLimit(isPremium());
  // sendError: o catálogo recusou os dados desta obra — ela espera você corrigir, sem segurar as outras
  return duplicates.autoPlan(s.drafts, dups, { blocked: (d) => (d.sendError ? 'failed' : !d.pack && d.size > limit ? 'big' : null) });
}

// Pacote separado na importação: arquivo que saiu de dentro → o pacote de onde veio
const packRoot = new Map();
const pathKeys = new Map(); // os mesmos caminhos são comparados a cada mudança: a conta é feita uma vez
const pathKey = (p) => {
  let k = pathKeys.get(p);
  if (k == null) { if (pathKeys.size > 60000) pathKeys.clear(); k = path.resolve(String(p)).toLowerCase(); pathKeys.set(p, k); }
  return k;
};

/**
 * Onde está agora o que um download das Fontes do Telegram trouxe. state: 'importing' (reading:
 * sendo lido ou a caminho da fila; senão espera você, e why diz o quê) | 'pending' (na fila de
 * envio) | 'attention' (envio com erro ou parado) | 'done' (no acervo) | 'none' (nada novo
 * entrou) | 'zima' (foi só para o Zima) | 'unknown'.
 */
function tgFate(d) {
  if (d.target === 'zima') return { state: 'zima' };
  if (!d.file) return { state: 'unknown' };
  const root = pathKey(d.file);
  const mine = (p) => { if (!p) return false; const k = pathKey(p); return k === root || packRoot.get(k) === root; };
  const s = session;
  const jobs = queue ? queue.list().filter((j) => mine(j.file)) : [];
  const ids = new Set(jobs.map((j) => j.target?.workId).filter(Boolean));
  for (const [id, src] of Object.entries(sources || {})) if (mine(src?.path)) ids.add(id);
  const found = [...ids].map((id) => store?.getWork(id)).filter(Boolean);
  // A capa: a da obra que entrou no acervo, ou a que a importação tirou do arquivo
  const out = (state, more = {}) => ({ state, works: found.length, title: found[0] ? displayTitle(found[0]) : '', coverRef: found[0]?.cover || null, ...more });
  if (s && (s.todo.some((e) => mine(e.path)) || mine(s.reading))) return out('importing', { reading: true });
  const drafts = s ? s.drafts.filter((x) => mine(x.path)) : [];
  if (drafts.length) {
    // Sem o envio direto, tudo espera o botão de enviar; com ele, só o que pede uma decisão
    if (!canAuto() || s.autoOff) return out('importing', { reading: false, why: drafts.some((x) => x.error) ? 'error' : 'review', drafts: drafts.length, coverFile: drafts[0].cover?.file || null });
    const { pending } = planOf(s, findDups(s.drafts));
    const whys = drafts.map((x) => pending.get(x.id)).filter(Boolean);
    return whys.length ? out('importing', { reading: false, why: whys.includes('ask') ? 'ask' : whys[0], drafts: whys.length, coverFile: drafts[0].cover?.file || null }) : out('importing', { reading: true, coverFile: drafts[0].cover?.file || null });
  }
  if (jobs.some((j) => !['done', 'canceled', 'error', 'interrupted'].includes(j.stage))) return out('pending');
  if (jobs.some((j) => ['error', 'interrupted'].includes(j.stage))) return out('attention');
  if (!store?.catalog) return out('unknown');
  return out(found.length ? 'done' : 'none');
}

// A importação, a fila ou o acervo mudaram: a página Downloads confere por onde andam os arquivos
// das Fontes (junta as mudanças de um mesmo instante numa conferência só)
let tgMovedTimer = null;
function tgMoved() {
  if (tgMovedTimer) return;
  tgMovedTimer = setTimeout(() => { tgMovedTimer = null; tgSources?.downloadsMoved(); }, 300);
  tgMovedTimer.unref?.();
}

function publicState() {
  tgMoved(); // todo estado novo da importação passa por aqui (ler, escolher, tirar da lista, enviar)
  if (!session) return null;
  const dups = findDups(session.drafts);
  const { pending } = planOf(session, dups);
  return {
    id: session.id,
    sentTotal: session.sentTotal || 0,
    scan: session.scan,
    skipped: session.skipped.slice(0, 200),
    // auto: o que não tem "needs" está a caminho da fila de envio e não precisa aparecer na lista
    auto: canAuto() && !session.autoOff,
    autoNote: session.autoNote,
    autoUntil: session.autoUntil > Date.now() ? session.autoUntil : 0, // até quando o envio direto espera (para a contagem na tela)
    drafts: session.drafts.map((d) => ({ ...d, duplicateOf: dups.get(d.id) || null, needs: pending.get(d.id) || null, edited: [...(session.edited.get(d.id) || [])] })),
  };
}

/**
 * O que fazer com uma obra repetida: same → 'skip' | 'new'; version → 'keep' (fica o que já
 * estava; esta sai da lista) | 'replace' (fica esta) | 'new' (as duas, como obras separadas);
 * format → 'alternate' | 'new'.
 */
function resolveDuplicate(id, resolution) {
  const s = requireSession();
  const d = draftById(id);
  const m = findDups(s.drafts).get(id);
  if (!m) return publicState();
  if (!duplicates.RESOLUTIONS[m.type].includes(resolution)) throw userError('Opção inválida para esta obra.', 'INVALID');
  const drop = (draftId) => { s.drafts = s.drafts.filter((x) => x.id !== draftId); s.edited.delete(draftId); };
  if (m.type === 'version' && resolution === 'keep') drop(d.id);
  else if (m.type === 'version' && resolution === 'replace' && m.draftId) { drop(m.draftId); delete d.resolution; }
  else if (resolution === 'primary' && m.draftId) {
    // Dois formatos novos da mesma obra: este passa a ser o principal e o outro vai como formato extra
    const all = findDups(s.drafts);
    for (const x of s.drafts) if (x.id === m.draftId || [m.draftId, d.id].includes(all.get(x.id)?.draftId)) delete x.primary;
    d.primary = true;
    delete d.resolution;
    const other = s.drafts.find((x) => x.id === m.draftId);
    if (other?.resolution === 'new') delete other.resolution;
  } else d.resolution = resolution;
  if (!s.drafts.length && !s.scan) session = null;
  cleanCovers();
  // Escolhido o que fazer, a obra não espera mais nada: vai para a fila
  if (session) autoSend(session);
  return publicState();
}

// A lista da importação muda a cada arquivo lido e a cada obra enviada: a tela recebe o estado
// no máximo 4 vezes por segundo (sempre o mais novo), em vez de uma vez por mudança
let stateTimer = null;
let lastScanSent = 0;
function sendState() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => { stateTimer = null; core.send('import:state', publicState()); dl?.changed(); tgMoved(); }, 250);
  stateTimer.unref?.();
  compareCoversSoon();
  measureVersionsSoon();
}

// ── Repetidas: as duas capas são a mesma imagem? ─────────────────────────
//
// Só para as repetidas que esperam escolha (mesmo formato, outro arquivo), em segundo plano: a
// leitura dos arquivos e o envio não esperam por isto. O resultado fica no rascunho (coverMatch)
// e a tela usa para sugerir "manter as duas" quando as capas são bem diferentes. Nada é gravado
// em disco; a capa do acervo vem do cache de capas do app (ou é baixada, uma vez).

const grayCache = new Map(); // "m:<mensagem>" | "f:<arquivo>" → 72 tons de cinza, ou null
// O arquivo do acervo de uma repetida abre? (confere só o fim dele no canal, uma vez por arquivo)
const existingChecks = new Map(); // mensagem do arquivo → { ok, reason }

/** Confere o arquivo que já está no acervo, para a sugestão não mandar ficar com um que não abre. */
async function checkExisting(d, m) {
  const w = m?.type === 'version' && m.action === 'ask' && m.workId ? store.getWork(m.workId) : null;
  const ref = w?.file?.messageId ? w.file : null;
  if (!ref) { if (d.existingCheck) { delete d.existingCheck; return true; } return false; }
  if (d.existingCheck?.key === ref.messageId) return false;
  let r = existingChecks.get(ref.messageId);
  if (!r) {
    try { r = await tailFromChannel(ref, w.format); } catch { return false; } // sem resposta agora (pausa, rede): tenta de novo depois
    if (existingChecks.size > 4000) existingChecks.clear();
    existingChecks.set(ref.messageId, r);
  }
  d.existingCheck = { key: ref.messageId, ok: !!r.ok, reason: r.ok ? null : r.reason, junk: !!r.trailingJunk };
  return true;
}
let comparing = false;
let compareTimer = null;

function compareCoversSoon() {
  if (compareTimer || comparing) return;
  compareTimer = setTimeout(() => { compareTimer = null; compareCovers().catch((err) => logImport(`comparar capas: ${rawMessage(err)}`)); }, 400);
  compareTimer.unref?.();
}

async function grayOf(key, load) {
  if (grayCache.has(key)) return grayCache.get(key);
  if (grayCache.size > 4000) grayCache.clear();
  let gray = null;
  try { const input = await load(); gray = input ? await imaging.tinyGray(input) : null; } catch { gray = null; }
  // Capa do acervo que não veio agora (pausa do Telegram, sem rede) não fica guardada como "sem capa": tenta de novo depois
  if (gray || key.startsWith('f:')) grayCache.set(key, gray);
  return gray;
}

async function compareCovers() {
  const s = session;
  if (!s || comparing) return;
  comparing = true;
  let changed = false;
  try {
    const dups = findDups(s.drafts);
    for (const d of [...s.drafts]) {
      if (session !== s) return;
      const m = dups.get(d.id);
      if (await checkExisting(d, m)) changed = true;
      if (session !== s) return;
      const other = m?.type === 'version' && m.action === 'ask' ? (m.coverRef?.messageId ? `m:${m.coverRef.messageId}` : m.coverFile ? `f:${m.coverFile}` : null) : null;
      if (!other || !d.cover?.file || !imaging) { if (d.coverMatch) { delete d.coverMatch; changed = true; } continue; }
      const key = `${d.cover.file}|${other}`;
      if (d.coverMatch?.key === key) continue;
      const mine = await grayOf(`f:${d.cover.file}`, () => d.cover.file);
      const theirs = await grayOf(other, other.startsWith('m:') ? async () => (await core.resolveImage(Number(other.slice(2))))?.buffer : () => other.slice(2));
      const r = coverCompare.compare(mine, theirs);
      if (!r) continue; // uma das capas não pôde ser lida agora: fica a sugestão pelo tamanho
      d.coverMatch = { key, ...r };
      changed = true;
    }
  } finally {
    comparing = false;
  }
  if (changed && session === s) sendState();
}

// ── Repetidas: qual das duas versões é a melhor? ─────────────────────────
//
// Para as repetidas que esperam escolha (mesmo formato, outro arquivo), o Admin mede as duas
// versões (shared/file-quality.js) e diz qual é a melhor: numa HQ, a página com mais detalhe de
// verdade e menos compressão; num livro de texto, o texto mais completo e mais bem montado. O
// arquivo novo está no computador; o que já estava é lido do original, se ele ainda está aqui, ou
// do canal, por trechos (a medida barata e uma página). CBR que só está no canal não dá para medir
// sem baixar: a tela oferece baixar, medir e apagar. As medidas ficam guardadas pela impressão
// digital do arquivo, e as páginas de amostra numa pasta com limite (QualityStore).

let qualityStore = null;       // as medidas guardadas e as páginas de amostra (na pasta de dados do Admin)
let measuring = false;
let measureTimer = null;
const qualities = () => (qualityStore = qualityStore || new fileQuality.QualityStore(userDir('comparar')));

const qualityHooks = (signal) => ({
  signal,
  imageMetrics: (image) => imaging.imageMetrics(image),
  pageGray: (image) => imaging.tinyGray(image),
  pdfPage: async (source, index, withImage) => {
    const pub = core.stream.registerSource(source);
    try { return await imaging.pdfPage(pub.url, index, withImage, 0); } finally { pub.release(); }
  },
});

const draftQualityKey = (d) => d.fingerprint || `p:${d.path}:${d.size}`;

/** O arquivo que já estava: outro rascunho da lista, o original no computador ou a mensagem do canal. */
function existingTarget(m) {
  if (m.draftId) {
    const o = session?.drafts.find((x) => x.id === m.draftId);
    return o && !o.folder && !o.error && o.path ? { key: draftQualityKey(o), ext: o.format, file: o.path, source: null, messageId: null, size: o.size || 0 } : null;
  }
  const w = m.workId ? store.getWork(m.workId) : null;
  if (!w) return null;
  const ex = m.existing || {};
  const main = m.slot === 'main';
  const ref = main ? w.file : (w.alternates || []).find((a) => a.format === ex.format);
  const src = main ? sources[w.id] : null;
  const file = src?.path && !src.pack && fs.existsSync(src.path) ? src.path : null;
  const key = ex.fingerprint || (ref?.messageId ? `m:${ref.messageId}` : null);
  if (!key || (!file && !ref?.messageId)) return null;
  const messageId = file ? null : ref.messageId;
  return { key, ext: ex.format, file, messageId, source: messageId ? () => core.telegram.fileSource(messageId) : null, size: ref?.size || ex.size || 0 };
}

/** O que muda a comparação de um rascunho: os dois arquivos. */
function versionKey(d, m) {
  if (!m || m.type !== 'version' || m.action !== 'ask' || d.folder || d.error || !d.path) return null;
  const t = existingTarget(m);
  return t ? `${draftQualityKey(d)}|${t.key}` : null;
}

const versionQuality = (d, m, signal, oldFile = null) => fileQuality.compareVersions({
  store: qualities(), hooks: qualityHooks(signal), fresh: { key: draftQualityKey(d), ext: d.format, file: d.path }, old: existingTarget(m), oldFile,
});

function measureVersionsSoon() {
  if (measureTimer || measuring) return;
  measureTimer = setTimeout(() => { measureTimer = null; measureVersions().catch((err) => logImport(`medir versões: ${rawMessage(err)}`)); }, 600);
  measureTimer.unref?.();
}

async function measureVersions() {
  const s = session;
  if (!s || measuring || !imaging) return;
  measuring = true;
  try {
    for (;;) {
      if (session !== s) return;
      const dups = findDups(s.drafts);
      // Quem deixou de ser uma repetida à espera de escolha não guarda a comparação
      for (const x of s.drafts) if (x.quality && x.quality.key !== versionKey(x, dups.get(x.id))) delete x.quality;
      const d = s.drafts.find((x) => { const k = versionKey(x, dups.get(x.id)); return k && !x.quality; });
      if (!d) return;
      const key = versionKey(d, dups.get(d.id));
      d.quality = { key, state: 'measuring' };
      sendState();
      let r;
      try { r = await versionQuality(d, dups.get(d.id), s.ac.signal); } catch (err) { r = { state: 'failed', error: friendlyError(err) }; }
      if (session !== s) return;
      if (d.quality?.key === key) d.quality = { key, ...r };
      sendState();
    }
  } finally { measuring = false; }
}

/**
 * Baixa do canal o arquivo que já estava, mede no disco e apaga (para o CBR e o PDF pesado, que
 * não deixam medir por trechos). O andamento aparece na comparação do rascunho.
 */
async function downloadAndMeasure(id) {
  const s = requireSession();
  const d = draftById(id);
  const m = findDups(s.drafts).get(id);
  const key = versionKey(d, m);
  const t = key ? existingTarget(m) : null;
  if (!t?.messageId) throw userError('Não há um arquivo do canal para baixar nesta comparação.', 'INVALID');
  if (d.quality?.state === 'downloading') return publicState();
  const temp = path.join(userDir('comparar'), 'baixando', `${crypto.randomBytes(6).toString('hex')}.${t.ext}`);
  const before = d.quality;
  d.quality = { key, state: 'downloading' };
  sendState();
  try {
    fs.mkdirSync(path.dirname(temp), { recursive: true });
    const res = await fetch(core.stream.fileUrl(t.messageId, MIME[t.ext]), { signal: s.ac.signal });
    if (!res.ok || !res.body) throw userError('Não foi possível baixar o arquivo do canal.', 'DOWNLOAD');
    const out = fs.createWriteStream(temp);
    try {
      for await (const chunk of res.body) if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    } finally { await new Promise((r) => out.end(r)); }
    const r = await versionQuality(d, m, s.ac.signal, temp);
    if (session === s && d.quality?.key === key) d.quality = { key, ...r };
  } catch (err) {
    if (session === s && d.quality?.key === key) d.quality = before?.state === 'done' ? before : { key, state: 'failed', error: friendlyError(err) };
    throw err;
  } finally {
    fs.rm(temp, { force: true }, () => {});
    if (session === s) sendState();
  }
  return publicState();
}

function requireSession() {
  if (!session) throw userError('Nenhuma importação em andamento. Escolha os arquivos de novo.', 'NO_SESSION');
  return session;
}

function draftById(id) {
  const d = requireSession().drafts.find((x) => x.id === id);
  if (!d) throw userError('Esta obra não está mais na lista.', 'NOT_FOUND');
  return d;
}

const saveCover = (input) => covers.prepareImage(input, coverDir(), imaging, { source: 'arquivo' });

/**
 * Acrescenta arquivos/pastas à importação: acha as obras e lê uma a uma. Cada obra lida que não
 * depende de uma decisão sua vai na hora para o catálogo e para a fila de envio; na lista fica
 * só o que espera você (repetida para escolher, arquivo com erro, grande demais). Dá para
 * acrescentar mais arquivos enquanto os anteriores ainda estão sendo lidos ou enviados: entram
 * na mesma fila, e o que for igual ao que já foi é reconhecido pelo catálogo.
 */
async function addToImport(paths, { remember = true } = {}) {
  const s = session || newSession();
  const list = (paths || []).filter((p) => typeof p === 'string' && p);
  if (!list.length) return publicState();
  if (remember) core.settings.set({ lastFolder: path.dirname(list[0]) }); // o que veio de um download não muda a pasta em que você costuma escolher
  s.autoOff = false;
  s.autoFails = 0;
  const before = s.scan || { done: 0, total: 0 };
  s.scan = { ...before, stage: 'scanning', found: 0, scanned: 0 };
  sendState();
  // Sem prender a janela: numa pasta de rede com milhares de arquivos a listagem leva vários segundos
  const { entries, skipped } = await importer.scanPathsAsync(list, { signal: s.ac.signal, onProgress: (p) => {
    if (session !== s || !s.scan) return;
    s.scan = { ...s.scan, ...p };
    // A tela mostra a contagem subindo; avisar a cada arquivo achado seria milhares de avisos
    const now = Date.now();
    if (now - lastScanSent > 120) { lastScanSent = now; core.send('import:progress', s.scan); }
  } });
  if (session !== s) return null;
  s.skipped.push(...skipped.map((x) => ({ ...x, name: path.basename(x.path) })));
  const key = (p) => path.resolve(p).toLowerCase();
  const known = new Set([...s.drafts.map((d) => key(d.path)), ...s.todo.map((e) => key(e.path))]);
  const fresh = entries.filter((e) => !known.has(key(e.path)));
  s.todo.push(...fresh);
  s.scan = { stage: 'analyzing', found: entries.length, done: before.done, total: before.total + fresh.length };
  sendState();
  if (s.running) return publicState(); // a leitura em andamento chega nestes também
  s.running = true;
  try {
    while (s.todo.length) {
      if (session !== s) return null;
      const e = s.todo.shift();
      core.send('import:progress', { ...s.scan, current: e.name });
      s.reading = e.path; // enquanto é lido, o arquivo não está na fila nem na lista: os Downloads precisam saber que ele ainda está aqui
      let d;
      try {
        d = await importer.analyzeEntry(e, { imaging, saveCover, signal: s.ac.signal, copyFor: dl?.copyFor });
        // Pacote (um compactado com várias HQs ou livros dentro): cada arquivo de dentro entra como
        // uma obra. Quem quiser uma obra só junta depois, no Acervo (Converter ou juntar).
        if (conv && d.bundle?.length && (e.depth || 0) < 2) {
          core.send('import:progress', { ...s.scan, current: `${e.name} · separando ${d.bundle.length === 1 ? 'o arquivo' : `os ${d.bundle.length} arquivos`} de dentro` });
          try {
            const inner = (await conv.unpack(d, { signal: s.ac.signal })).map((x) => ({ ...x, depth: (e.depth || 0) + 1 }));
            if (session !== s) return null;
            // O que saiu de dentro continua sendo "daquele download" (a página Downloads acompanha pelo pacote)
            for (const x of inner) packRoot.set(pathKey(x.path), packRoot.get(pathKey(e.path)) || pathKey(e.path));
            s.todo.unshift(...inner);
            s.scan = { ...s.scan, done: s.scan.done + 1, total: s.scan.total + inner.length };
            sendState();
            continue;
          } catch (err) {
            if (isCancel(err) || s.ac.signal.aborted) throw err;
            d.error = `Este arquivo é um pacote, mas não foi possível separar o que há dentro dele: ${friendlyError(err)}`;
          }
        }
        if (e.from) d.notes.unshift(`Veio de dentro do pacote "${e.from}".`);
      } finally { s.reading = null; }
      if (session !== s) return null;
      applyImportHint(d, s);
      fitToCatalog(d);
      s.drafts.push(d);
      s.scan = { ...s.scan, done: s.scan.done + 1 };
      sendState();
      autoSend(s);
    }
    // O que foi lido por último ainda está entrando no catálogo, grupo a grupo: espera esvaziar
    // (ou parar por uma pausa do Telegram) antes de dar a importação por terminada
    for (;;) {
      await commitChain;
      if (session !== s || !canAuto() || s.autoOff || Date.now() < s.autoUntil) break;
      if (!planOf(s, findDups(s.drafts)).ids.length) break;
      autoSend(s);
    }
  } finally {
    s.running = false;
  }
  notifyDone(); // a fila pode ter esvaziado durante a leitura: o aviso de "envios concluídos" sai agora
  if (session !== s) return null;
  s.scan = null;
  reportAuto(s);
  if (!s.drafts.length) session = null;
  cleanCovers();
  sendState();
  return publicState();
}

// Cadastrar mexe na lista e espera o Telegram (as capas): um por vez, seja o envio direto, seja o botão
let commitChain = Promise.resolve();
function serial(fn) {
  const run = commitChain.then(fn);
  commitChain = run.then(() => {}, () => {});
  return run;
}

const AUTO_GROUP = 20;

/**
 * Por que o envio direto não está andando, se não está: obras lidas e prontas esperando há mais
 * de 90 s sem nenhum grupo entrar. Vai para a tela (aviso na Importar) e para o registro, para
 * a causa nunca mais ficar invisível.
 */
function whyStalled(s) {
  if (!s || s.autoOff || Date.now() < s.autoUntil) return null; // esses casos já têm o próprio aviso
  const ready = planOf(s, findDups(s.drafts)).ids.length;
  if (!ready) return null;
  // Conta a partir do último grupo enviado, do começo da importação ou do fim de uma pausa (o que for mais recente):
  // logo depois de uma pausa do Telegram as obras ainda estão entrando, não paradas
  if (Date.now() - Math.max(s.lastSentAt || 0, s.startedAt || 0, s.autoUntil || 0) < 90000) return null;
  const st = store?.publicStatus() || {};
  if (!core.telegram.channel) return `o canal do Telegram não está aberto (situação da conexão: ${core.telegram.status?.state || 'desconhecida'})`;
  if (!store?.catalog) return 'o catálogo do canal não está carregado';
  if (st.conflict) return 'o catálogo está em conflito (veja o aviso no topo da janela)';
  if (s.step && Date.now() - s.step.at > 60000) return `ele está há ${formatWait(Math.round((Date.now() - s.step.at) / 1000))} ${s.step.what}, sem resposta`;
  return `${plural(ready, 'obra pronta', 'obras prontas')} esperando sem motivo aparente`;
}
setInterval(() => {
  const s = session;
  if (!s) return;
  const why = whyStalled(s);
  if (why) {
    const note = `O envio direto está parado: ${why}.`;
    if (s.stallNote !== note) { s.stallNote = note; logImport(`envio direto parado: ${why} · ${s.drafts.length} na lista`); }
    s.autoNote = note;
    sendState();
    autoSend(s); // se era só alguém que não chamou de novo, isto destrava
  } else if (s.stallNote) {
    if (s.autoNote === s.stallNote) s.autoNote = '';
    s.stallNote = '';
    sendState();
  }
}, 30000).unref?.();

/**
 * Envio direto: manda para o catálogo e para a fila tudo o que não espera uma decisão. Se o
 * Telegram pedir uma pausa ou a conexão cair, espera e tenta de novo sozinho (o que já foi não
 * volta); só depois de várias falhas seguidas desiste e mostra a lista inteira, com o botão.
 */
function autoSend(s) {
  if (s.autoQueued) return;
  s.autoQueued = true;
  serial(async () => {
    s.autoQueued = false;
    if (session !== s || !canAuto() || Date.now() < s.autoUntil) return;
    let dups = findDups(s.drafts);
    if (duplicates.preferBetterFormat(s.drafts, dups, works(), s.recent)) dups = findDups(s.drafts);
    const all = planOf(s, dups).ids;
    if (!all.length) return;
    // Em grupos pequenos: cada grupo entra no catálogo e na fila assim que as capas dele sobem,
    // em vez de centenas de obras esperarem a última capa
    const ids = all.slice(0, AUTO_GROUP);
    if (all.length > ids.length) setImmediate(() => { if (session === s) autoSend(s); });
    let failure = null;
    try {
      const r = await commitImport(ids, { auto: true });
      s.lastSentAt = Date.now();
      s.sent.works += r.works; s.sent.extras += r.extras; s.sent.replaced += r.replaced; s.sent.same += r.same; s.sent.noCover += r.noCover || 0; s.sent.resent += r.resent || 0;
      failure = r.failed || null; // parou no meio: o que já tinha capa foi; o resto fica para a próxima tentativa
    } catch (err) {
      failure = err;
      logImport(`envio direto: erro inesperado: ${err?.stack || rawMessage(err)}`.slice(0, 1500));
    }
    if (!failure) {
      s.stale = 0;
      s.autoFails = 0;
      if (s.autoNote || s.autoOff) { s.autoNote = ''; s.autoOff = false; if (session === s) sendState(); }
      return;
    }
    // A lista mudou entre o plano e o envio (outra obra foi lida, você escolheu uma repetida):
    // não é uma falha — é só refazer o plano
    if (['ASK', 'WAITING', 'EMPTY', 'NOT_FOUND', 'TOO_BIG'].includes(failure.code) && (s.stale = (s.stale || 0) + 1) <= 3) {
      setImmediate(() => { if (session === s) autoSend(s); });
      return;
    }
    const wait = floodWaitSeconds(failure);
    s.autoFails = wait ? s.autoFails : s.autoFails + 1;
    logImport(`envio direto falhou (${s.autoFails}): ${rawMessage(failure)}`);
    // Muitas falhas seguidas: a lista aparece inteira, com o botão de enviar — mas ele continua tentando
    const gaveUp = s.autoFails > 5;
    if (gaveUp && !s.autoOff) core.toast('error', `O envio direto não está conseguindo: ${friendlyError(failure)} As obras lidas estão na lista de Importar.`);
    s.autoOff = gaveUp;
    const sec = wait ? wait + 2 : Math.min(120, 10 * 2 ** (Math.min(s.autoFails, 5) - 1));
    s.autoUntil = Date.now() + sec * 1000;
    s.autoNote = wait ? 'O Telegram pediu uma pausa, por excesso de envios em pouco tempo.'
      : gaveUp ? `O envio direto não está conseguindo: ${friendlyError(failure)} Ele tenta de novo a cada 2 minutos; se preferir, use o botão de enviar, no rodapé.`
        : friendlyError(failure);
    const t = setTimeout(() => { if (session === s) autoSend(s); }, sec * 1000 + 50);
    t.unref?.();
    if (session === s) sendState();
  }).catch(() => {});
}

// Envios concluídos desde o último aviso do sistema
let doneInBatch = 0;

/**
 * Um aviso só, quando tudo terminou. Com o envio direto as obras entram na fila uma a uma e a
 * fila esvazia entre uma e outra: enquanto a importação ainda está lendo arquivos, o aviso espera.
 */
function notifyDone() {
  if (session?.running || queue.activeCount()) return;
  if (doneInBatch) core.notify('Envios concluídos', `${plural(doneInBatch, 'obra enviada e publicada', 'obras enviadas e publicadas')} no catálogo.`);
  doneInBatch = 0;
}

/** Registro das falhas da importação (importacao.log, na pasta de dados do app), para descobrir o motivo depois. */
function logImport(line) {
  fs.appendFile(userDir('importacao.log'), `${new Date().toISOString()} ${line}\n`, () => {});
}

const FIELD_PT = { title: 'título', originalTitle: 'título original', series: 'série', number: 'nº', volume: 'volume', authors: 'autoria', artists: 'arte', translators: 'tradução', publisher: 'editora', year: 'ano', month: 'mês', language: 'idioma', isbn: 'ISBN', category: 'gênero', tags: 'tags', description: 'sinopse', links: 'links', pages: 'páginas' };

/** "title: Too big: expected string to have <=300 characters" → "o campo título passa de 300 caracteres" */
function plainRefusal(text) {
  const m = /^([\w.]+): (.*)$/.exec(String(text));
  if (!m) return String(text);
  const field = FIELD_PT[m[1].split('.')[0]] || m[1];
  const big = /Too big: expected (string|array) to have <=(\d+)/i.exec(m[2]);
  if (big) return `o campo ${field} passa de ${big[2]} ${big[1] === 'string' ? 'caracteres' : 'itens'}`;
  const num = /Too (big|small): expected number to be ([<>]=?)(\d+)/i.exec(m[2]);
  if (num) return `o campo ${field} está fora da faixa aceita (${num[2]} ${num[3]})`;
  return `o campo ${field} não foi aceito (${m[2]})`;
}

/** Falha passageira (pausa pedida pelo Telegram, conexão): vale esperar e tentar de novo. */
const isTransient = (err) => !!floodWaitSeconds(err) || /ENOTFOUND|EAI_AGAIN|ENETUNREACH|getaddrinfo|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|Not connected|TIMEOUT|Connection closed|disconnect/i.test(rawMessage(err));

/** Avisa o que foi direto para a fila e o que ficou esperando. */
function reportAuto(s) {
  const t = s.sent;
  s.sent = newTally();
  const parts = [
    t.works ? plural(t.works, 'obra foi', 'obras foram') + ' direto para a fila de envio' : '',
    t.extras ? plural(t.extras, 'formato novo entrou', 'formatos novos entraram') + ' em obras que já existem' : '',
    t.replaced ? plural(t.replaced, 'arquivo trocado', 'arquivos trocados') : '',
    t.same ? plural(t.same, 'arquivo já estava', 'arquivos já estavam') + ` no acervo e ${t.same === 1 ? 'ficou' : 'ficaram'} de fora` : '',
    t.resent ? plural(t.resent, 'obra que estava sem arquivo voltou', 'obras que estavam sem arquivo voltaram') + ' para a fila' : '',
    t.noCover ? plural(t.noCover, 'foi', 'foram') + ' sem capa (o Telegram recusou a imagem)' : '',
  ].filter(Boolean);
  const left = session === s && !s.autoOff ? planOf(s, findDups(s.drafts)).pending.size : 0;
  if (left) parts.push(`${plural(left, 'espera', 'esperam')} você em Importar`);
  if (parts.length) core.toast(left ? 'warn' : 'success', `${parts.join('; ')}.`);
}

function clearImport() {
  if (!session) return;
  session.ac.abort();
  session = null;
  cleanCovers();
}

/** Apaga as capas preparadas que nenhuma obra da importação usa mais. */
function cleanCovers() {
  const keep = (session?.drafts || []).map((d) => d.cover?.file).filter(Boolean);
  covers.cleanSuggestions(coverDir(), keep);
}

/** Muda campos de uma obra da importação; o que é mexido à mão o Claude não troca depois. */
function updateDraft(id, patch) {
  const d = draftById(id);
  const clean = cleanMeta(patch);
  Object.assign(d.meta, clean);
  const edited = session.edited.get(id) || new Set();
  for (const k of Object.keys(clean)) { edited.add(k); d.sources[k] = 'manual'; }
  session.edited.set(id, edited);
  // Dados corrigidos numa obra que o catálogo tinha recusado: ela tenta ir de novo
  if (d.sendError) { delete d.sendError; autoSend(session); }
  return d;
}

/** Busca em Google Books / Open Library. */
async function lookup(query) {
  if (!core.settings.get('onlineLookup')) throw userError('A busca online está desligada em Configurações › Metadados.', 'OFF');
  const r = await md.lookup(query || {}, { googleKey: core.settings.get('googleBooksKey') });
  if (!r.results.length && r.errors.length === 2) throw userError(`As bases de livros não responderam (${r.errors.join('; ')}).`, 'OFFLINE');
  return { ok: true, results: r.results, errors: r.errors };
}

/** Capa a partir de um endereço (resultado da busca online). */
async function coverFromUrl(url) {
  let found = null;
  await covers.fetchCandidates({ images: [url], dir: coverDir(), imaging, onFound: (c) => { found = found || c; } });
  if (!found) throw userError('Não foi possível baixar essa capa.', 'COVER');
  return found;
}

// ── Varredura do acervo: os arquivos abrem? ──────────────────────────────
//
// Para cada obra: se o original ainda está neste computador, confere por ele (abre o índice
// do arquivo); senão, lê só o fim do arquivo que está no canal — alguns KB, sem baixar o livro —
// num ritmo calmo, para o Telegram não pedir pausa. O resultado fica só na memória.

/** Só o fim do arquivo que está no canal. */
async function tailFromChannel(ref, format, signal) {
  const size = ref.size || 0;
  if (!size) return { ok: false, reason: 'O arquivo está vazio.' };
  const start = Math.max(0, size - fileCheck.TAIL_BYTES);
  const res = await within(fetch(core.stream.fileUrl(ref.messageId, MIME[format]), { headers: { Range: `bytes=${start}-${size - 1}` }, signal }), 60000);
  if (!res.ok) throw new Error(`o canal respondeu ${res.status}`);
  return fileCheck.checkTail({ format, size, tail: Buffer.from(await res.arrayBuffer()) });
}

const libraryCheck = new LibraryCheck({
  listItems: (scope) => {
    const out = [];
    for (const w of works()) {
      if (!w.file || (scope === 'nocover' && w.cover)) continue;
      const title = displayTitle(w);
      const src = sources[w.id];
      const item = {
        id: w.id, title, format: w.format, size: w.file.size, where: 'canal', paceMs: 200, // ritmo calmo ao ler do canal
        check: async (signal) => {
          // O original, se ainda estiver aqui (pasta de imagens não: o que foi enviado é o CBZ montado): sem pausa, é leitura de disco
          if (src?.path && !src.pack && await countExisting([src.path])) { item.paceMs = 0; item.where = 'original'; return fileCheck.checkLocal(src.path, w.format); }
          return tailFromChannel(w.file, w.format, signal);
        },
      };
      out.push(item);
      for (const a of w.alternates || []) out.push({ id: w.id, title, format: a.format, size: a.size, extra: true, where: 'canal', paceMs: 200, check: (signal) => tailFromChannel(a, a.format, signal) });
    }
    return out;
  },
});

// ── Visualizar um arquivo (para conferir se abre) ────────────────────────
//
// A mesma tela de leitura do Alexandria, numa janela à parte. Abre o original do seu
// computador; se ele não estiver mais aqui, o arquivo que está no canal (PDF: direto, por
// trechos; os outros: baixados para uma pasta temporária). Um arquivo das Fontes do Telegram
// ('tgs') é baixado inteiro para a pasta temporária, sem entrar nos downloads nem na importação.
// Nada é guardado: nem progresso de leitura, nem o arquivo baixado, nem as páginas extraídas — o
// arquivo baixado é apagado quando a janela dele fecha, e a pasta `visualizar` inteira quando a
// última janela fecha e a cada abertura do app.

const previewDir = () => userDir('visualizar');
const previews = new Map(); // "tipo:id:formato" → { win, key, temp, ac }
let previewOpener = null;
const previewFiles = { // o que o BookOpener espera de um "cache": aqui, só onde está o arquivo de cada obra aberta
  inUse: new Set(), key: (w) => w.previewKey, isCached: (w) => !!w.previewFile, pathFor: (w) => w.previewFile, ensure: async (w) => w.previewFile, remove() {}, cancel() {},
};
const previewId = (kind, id, format) => `${kind}:${id}:${format || ''}`;
const sendPreview = (channel, data) => { for (const p of previews.values()) if (!p.win.isDestroyed()) p.win.webContents.send(channel, data); };

function opener() {
  if (!previewOpener) {
    previewOpener = new BookOpener({ cache: previewFiles, stream: core.stream, pagesDir: path.join(previewDir(), 'paginas') });
    previewOpener.on('pages', (p) => sendPreview('book:pages', p));
  }
  return previewOpener;
}

/** De onde vem o arquivo: { work (como a tela de leitura espera), title, local | messageId, size }. */
function previewSource(kind, id, format) {
  if (kind === 'tgs') {
    const e = tgSources.entryInfo(id);
    const title = e.name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim() || e.name;
    // e.format é o que a extensão sugere (.rar, .zip e .7z são HQs compactadas, como na importação);
    // o formato de verdade sai do conteúdo, depois de baixado (openPreviewBook)
    const format = e.format;
    const w = { id: `fonte-${crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 12)}`, title, kind: COMIC_FORMATS.has(format) ? 'comic' : 'book', authors: [], format, pages: 0, file: { messageId: 0, size: e.size, name: e.name } };
    return { work: w, title, local: null, tgs: id, size: e.size };
  }
  if (kind === 'draft') {
    const d = draftById(id);
    if (d.error) throw userError(`Este arquivo não pôde ser lido: ${d.error}`, 'BAD_FILE');
    if (d.folder) throw userError('Esta obra é uma pasta de imagens: ela só vira um arquivo (CBZ) na hora do envio. Abra as imagens da pasta para conferir.', 'FOLDER');
    const w = { ...d.meta, id: d.id, format: d.format, pages: d.pages || 0, file: { messageId: 0, size: d.size, name: d.name } };
    return { work: w, title: displayTitle(w), local: d.path, size: d.size };
  }
  const w = store.getWork(id);
  if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
  const alt = format && format !== w.format ? (w.alternates || []).find((a) => a.format === format) : null;
  if (format && format !== w.format && !alt) throw userError('Esta obra não tem esse formato.', 'NOT_FOUND');
  const fmt = alt ? alt.format : w.format;
  const ref = alt || w.file;
  const src = !alt ? sources[id] : null; // o caminho guardado é o do arquivo principal
  const local = src?.path && !src.pack && fs.existsSync(src.path) ? src.path : null;
  if (!local && !ref?.messageId) throw userError('O arquivo desta obra ainda não chegou ao canal e o original não está mais neste computador.', 'MISSING');
  const work = { ...w, format: fmt, pages: alt ? alt.pages || 0 : w.pages, file: ref || { messageId: 0, size: 0, name: '' } };
  return { work, title: `${displayTitle(w)}${alt ? ` · ${FORMAT_LABEL[fmt] || fmt}` : ''}`, local, messageId: ref?.messageId || null, size: ref?.size || 0 };
}

/** Baixa do canal para a pasta temporária, avisando o andamento à janela. */
async function fetchForPreview(messageId, mime, file, { size, workId, signal }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const res = await fetch(core.stream.fileUrl(messageId, mime), { signal });
  if (!res.ok || !res.body) throw userError('Não foi possível baixar o arquivo do canal.', 'DOWNLOAD');
  const total = Number(res.headers.get('content-length')) || size || 0;
  const out = fs.createWriteStream(file);
  let done = 0;
  let last = 0;
  const t0 = Date.now();
  try {
    for await (const chunk of res.body) {
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      done += chunk.length;
      const now = Date.now();
      if (now - last > 300) { last = now; const speed = done / Math.max(1, (now - t0) / 1000); sendPreview('book:fetch', { workId, done, total, speed, eta: speed && total ? (total - done) / speed : 0 }); }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  sendPreview('book:fetch', { workId, done, total: total || done, finished: true });
}

async function openPreviewBook(kind, id, format) {
  const p = previews.get(previewId(kind, id, format));
  if (!p) throw userError('A janela de visualização foi fechada.', 'CLOSED');
  const src = previewSource(kind, id, format);
  const key = crypto.createHash('sha1').update(previewId(kind, id, format)).digest('hex').slice(0, 16);
  const work = { ...src.work, previewKey: key, previewFile: src.local };
  // Das Fontes do Telegram: baixa inteiro para a pasta temporária (some quando a janela fecha)
  if (src.tgs) {
    const temp = path.join(previewDir(), 'arquivos', `${key}.${work.format}`);
    p.ac = new AbortController();
    const t0 = Date.now();
    let last = 0;
    try {
      await tgSources.fetchTo(src.tgs, temp, {
        signal: p.ac.signal,
        onProgress: (done, total) => {
          const now = Date.now();
          if (now - last < 300) return;
          last = now;
          const speed = done / Math.max(1, (now - t0) / 1000);
          sendPreview('book:fetch', { workId: work.id, done, total, speed, eta: speed && total ? (total - done) / speed : 0 });
        },
      });
    } catch (err) {
      fs.rm(temp, { force: true }, () => {});
      if (p.ac.signal.aborted) return { ok: false, canceled: true };
      throw err;
    }
    sendPreview('book:fetch', { workId: work.id, done: src.size, total: src.size, finished: true });
    // A janela fechou enquanto baixava: o arquivo não fica
    if (!previews.has(previewId(kind, id, format))) { fs.rm(temp, { force: true }, () => {}); return { ok: false, canceled: true }; }
    p.temp = temp;
    work.previewFile = temp;
    // Nas fontes a extensão engana (um ".cbr" que é ZIP, um EPUB salvo como ".zip"): vale o conteúdo
    let real = null;
    try { real = detectFormat(temp); } catch { /* fica o formato da extensão */ }
    if (real) work.format = real;
  } else if (!src.local && work.format !== 'pdf') {
    if (src.size > 400 * 1024 * 1024) throw userError(`O original não está mais neste computador e o arquivo do canal tem ${formatBytes(src.size)}: grande demais para baixar só para conferir.`, 'TOO_BIG');
    const temp = path.join(previewDir(), 'arquivos', `${key}.${work.format}`);
    p.ac = new AbortController();
    try { await fetchForPreview(src.messageId, MIME[work.format], temp, { size: src.size, workId: work.id, signal: p.ac.signal }); } catch (err) {
      fs.rm(temp, { force: true }, () => {});
      if (p.ac.signal.aborted) return { ok: false, canceled: true };
      throw err;
    }
    p.temp = temp;
    work.previewFile = temp;
  }
  p.key = key;
  return { ok: true, book: await opener().open(work) };
}

function closePreview(pid) {
  const p = previews.get(pid);
  if (!p) return;
  previews.delete(pid);
  p.ac?.abort();
  if (p.key) previewOpener?.close(p.key);
  if (p.temp) fs.rm(p.temp, { force: true }, () => {});
  // Última janela fechada: as páginas extraídas e o que foi baixado vão embora
  if (!previews.size) { try { previewOpener?.clearPages(); } catch { /* some na próxima abertura */ } fs.rm(previewDir(), { recursive: true, force: true, maxRetries: 3 }, () => {}); }
}

/** Abre (ou traz para a frente) a janela de visualização de uma obra do acervo ('work'), da importação ('draft') ou de um arquivo das Fontes do Telegram ('tgs'). */
function showPreview(kind, id, format) {
  const src = previewSource(kind, id, format); // erro aqui aparece como aviso na tela de onde veio o clique
  const pid = previewId(kind, id, format);
  const open = previews.get(pid);
  if (open && !open.win.isDestroyed()) { open.win.show(); open.win.focus(); return { ok: true }; }
  const win = new BrowserWindow({
    width: 1100, height: 860, minWidth: 700, minHeight: 500, title: `${src.title} · visualizar`, backgroundColor: '#12110E', autoHideMenuBar: true, icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.setMenuBarVisibility(false);
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  previews.set(pid, { win, key: null, temp: null, ac: null });
  win.on('closed', () => closePreview(pid));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'visualizar.html'), { query: { kind, id, format: format || '' } });
  return { ok: true };
}

// ── Capas para escolher: de dentro do arquivo, ou achadas pelo Claude ────

let picks; // lotes de imagens candidatas (na pasta de dados do app; ao abrir, só ficam os das capas que esperam a escolha)
let pendingCovers; // as capas que o Claude achou, guardadas por obra até você decidir (shared/research-kit.js)
const pendingCoverIds = () => (pendingCovers ? pendingCovers.ids() : []);

/** As imagens de dentro do arquivo original de uma obra do acervo (se ele ainda estiver neste computador). */
async function workCoverPicks(id) {
  const w = store.getWork(id);
  if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
  const src = sources[id];
  if (src?.path && (await countExisting([src.path]))) return { ok: true, ...(await picks.fromFiles([{ file: src.path, format: w.format, folder: !!src.pack }])) };
  // O original não está mais neste computador: o arquivo vem do canal só para tirar as imagens e é apagado em seguida
  if (!w.file?.messageId) throw userError('O arquivo desta obra ainda não chegou ao canal e o original não está mais neste computador. Use "Procurar com o Claude" ou "Trocar capa".', 'MISSING');
  const size = w.file.size || 0;
  if (size > 400 * 1024 * 1024) throw userError(`O original não está mais neste computador e o arquivo do canal tem ${formatBytes(size)}: grande demais para baixar só para escolher a capa. Use "Procurar com o Claude" ou "Trocar capa".`, 'TOO_BIG');
  // Fora da pasta das escolhas de capa: ela é esvaziada na primeira escolha depois de abrir o app
  // (o arquivo recém-baixado sumia antes de ser lido, e a resposta era "nenhuma imagem")
  const temp = path.join(userDir('baixado-do-canal'), `${crypto.randomUUID()}.${w.format}`);
  const head = 'Baixando o arquivo do canal para escolher a capa';
  core.send('busy', { message: `${head}…` });
  try {
    fs.mkdirSync(path.dirname(temp), { recursive: true });
    const res = await fetch(core.stream.fileUrl(w.file.messageId, MIME[w.format]));
    if (!res.ok || !res.body) throw userError('Não foi possível baixar o arquivo do canal.', 'DOWNLOAD');
    const total = Number(res.headers.get('content-length')) || size;
    const out = fs.createWriteStream(temp);
    let done = 0; let last = 0;
    try {
      for await (const chunk of res.body) {
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        done += chunk.length;
        const now = Date.now();
        if (total && now - last > 300) { last = now; core.send('busy', { message: `${head}… ${Math.min(99, Math.round((done / total) * 100))}%` }); }
      }
    } finally { await new Promise((r) => out.end(r)); }
    core.send('busy', { message: 'Separando as imagens do arquivo…' });
    // EPUB que foi para o canal com o final estragado (antes de a importação consertar): o leitor
    // tolera, mas a busca das imagens não abria. A cópia baixada é consertada; o canal não muda.
    if (w.format === 'epub') {
      try { await archive.listEntries(temp, 'cbz'); } catch { zipRepair.repairZipFile(temp, { require: ['META-INF/container.xml'] }); }
    }
    return { ok: true, ...(await picks.fromFiles([{ file: temp, format: w.format, folder: false }])) };
  } finally {
    core.send('busy', null);
    fs.rm(path.dirname(temp), { recursive: true, force: true, maxRetries: 3 }, () => {});
  }
}

/** O Claude procura a capa desta edição na internet; as imagens que baixarem ficam guardadas até você escolher. */
async function findCover(id) {
  const w = store.getWork(id);
  if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
  if (workClaudeAc) throw userError('O Claude já está pesquisando.', 'BUSY');
  const draft = { name: w.sourceName || `${displayTitle(w)}.${w.format}`, format: w.format, pages: w.pages, meta: w };
  const head = `Procurando a capa de "${displayTitle(w)}" com o Claude`;
  core.send('busy', { message: `${head}…`, detail: 'Começando…', cancel: 'claude' });
  const ac = new AbortController();
  workClaudeAc = ac;
  try {
    const raw = await claude.runClaude({
      exe: claudeExe(), prompt: claude.buildCoverPrompt(draft, { instructions: core.settings.get('claudeInstructions') }), schema: claude.COVER_SCHEMA,
      model: core.settings.get('claudeModel'), workDir: userDir('claude'), signal: ac.signal, timeoutMs: 5 * 60 * 1000,
      onProgress: (text) => core.send('busy', { message: `${head}…`, detail: text, cancel: 'claude' }),
    });
    const ans = claude.cleanCoverAnswer(raw);
    const total = ans.images.length + ans.pages.length;
    if (!total) throw userError(`O Claude não achou a capa na internet.${ans.summary ? ` ${ans.summary}` : ''}`, 'NOT_FOUND');
    core.send('busy', { message: 'Baixando as capas que o Claude achou…', detail: displayTitle(w), cancel: 'claude' });
    pendingCovers.open();
    const r = await picks.fromUrls(ans, { signal: ac.signal, limit: COVERS_SHOWN });
    if (ac.signal.aborted) { picks.drop(r.set); throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); }
    if (!r.items.length) throw userError('O Claude achou endereços de capas, mas nenhum deixou baixar a imagem (alguns sites bloqueiam). Tente de novo ou envie uma imagem do computador.', 'NOT_FOUND');
    pendingCovers.set(id, r);
    pendingCovers.save();
    return { ok: true, ...r, summary: ans.summary, pendingIds: pendingCoverIds() };
  } finally {
    workClaudeAc = null;
    core.send('busy', null);
  }
}

async function pickImage(title = 'Escolher imagem de capa') {
  const r = await dialog.showOpenDialog(core.win, { title, properties: ['openFile'], filters: [{ name: 'Imagens', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'jfif'] }] });
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

/** Capa de uma origem: { kind: 'file' } (escolher), { kind: 'url', url }, { kind: 'path', path }. */
async function coverFrom(source) {
  if (source?.kind === 'url') return coverFromUrl(source.url);
  // 'pick': uma das imagens mostradas para escolher (de dentro do arquivo, ou achadas pelo Claude)
  const file = source?.kind === 'pick' ? picks.need(source.set, source.name) : source?.kind === 'path' ? source.path : await pickImage();
  if (!file) return null;
  return covers.prepareImage(file, coverDir(), imaging);
}

/**
 * As obras escolhidas viram obras no catálogo + fila de envio dos arquivos. auto: chamado pelo
 * envio direto (sem a tela de "aguarde": a leitura dos outros arquivos continua).
 */
async function commitImport(ids, { auto = false } = {}) {
  const busy = (b) => { if (!auto) core.send('busy', b); };
  const s = requireSession();
  const chosen = s.drafts.filter((d) => (!ids?.length || ids.includes(d.id)));
  const ready = chosen.filter((d) => !d.error && d.format);
  if (!ready.length) throw userError('Nenhuma obra pronta para enviar.', 'EMPTY');
  if (!core.telegram.channel) throw userError('Conecte o Telegram e escolha o canal antes de enviar.', 'NO_CHANNEL');
  // Antes de mandar as capas: sem o catálogo carregado as obras não seriam salvas (e as capas ficariam soltas no canal)
  if (!store.catalog) throw userError('O catálogo do canal ainda não foi carregado. Confira a conexão e tente de novo.', 'NO_CATALOG');
  if (store.publicStatus().conflict) throw userError('Resolva primeiro o conflito do catálogo (aviso no topo).', 'CONFLICT');
  step(s, 'conferindo a conta no Telegram');
  // A conferência da conta é só para o limite por arquivo: se o Telegram não responder em 8 s, vale o que já se sabia
  const limit = uploadLimit(await within(checkPremium({ maxAge: 60 * 1000 }), 8000).catch(() => isPremium()));
  const tooBig = ready.filter((d) => !d.pack && d.size > limit);
  const dups = findDups(s.drafts);
  const actionOf = (d) => dups.get(d.id)?.action || 'new';
  const ask = ready.filter((d) => actionOf(d) === 'ask');
  if (ask.length) throw userError(`Escolha qual arquivo deixar ${ask.length === 1 ? `em "${displayTitle({ ...ask[0].meta, format: ask[0].format })}"` : `nas ${ask.length} obras repetidas`} antes de enviar.`, 'ASK');
  // O mesmo arquivo que já está no acervo: fica de fora (e sai da lista)
  const skip = ready.filter((d) => actionOf(d) === 'skip');
  // O mesmo arquivo de uma obra que está no catálogo SEM arquivo no canal (o envio falhou, ou o
  // original tinha sumido) e sem envio na fila: em vez de ficar de fora, completa a obra
  const heal = skip.filter((d) => {
    const m = dups.get(d.id);
    const w = m.workId && m.slot === 'main' ? store.getWork(m.workId) : null;
    return !!w && !w.file && !queue.pendingFor(w.id) && !(!d.pack && d.size > limit);
  });
  const same = skip.filter((d) => !heal.includes(d));
  const go = ready.filter((d) => !tooBig.includes(d) && actionOf(d) === 'new');
  const goIds = new Set(go.map((d) => d.id));
  // Outro formato ou arquivo trocado; o de outro formato de uma obra nova da lista só vai junto com ela
  const extra = ready.filter((d) => !tooBig.includes(d) && ['alternate', 'replace'].includes(actionOf(d)));
  const waiting = extra.filter((d) => dups.get(d.id).draftId && !goIds.has(dups.get(d.id).draftId));
  const extras = extra.filter((d) => !waiting.includes(d));
  if (!go.length && !extras.length && !heal.length) {
    if (same.length && !tooBig.length) {
      s.drafts = s.drafts.filter((d) => !same.includes(d));
      if (!s.drafts.length && !s.scan) session = null;
      sendState();
      return { ok: true, works: 0, extras: 0, replaced: 0, same: same.length, skipped: [], waiting: [] };
    }
    if (waiting.length) throw userError('Envie junto a obra principal: este arquivo vai como outro formato dela.', 'WAITING');
    throw userError(`Todas passam do limite de ${isPremium() ? '4 GB (Premium)' : '2 GB'} por arquivo do Telegram.${isPremium() ? '' : ' Com o Telegram Premium o limite é de 4 GB.'}`, 'TOO_BIG');
  }
  try {
    const items = [];
    let failed = null; // parou numa falha passageira: as anteriores entram mesmo assim (as capas delas já estão no canal)
    let noCover = 0;   // capas que o Telegram recusou: a obra vai sem capa
    for (const [i, d] of go.entries()) {
      busy({ message: `Enviando as capas… ${i + 1} de ${go.length}` });
      const w = workFromDraft(d);
      // Conferido antes de mandar a capa: uma obra com dado que o catálogo recusa não pode travar as outras
      const refused = store.checkWork(w);
      if (refused) {
        if (!auto) throw userError(`"${w.title || d.name}" não pôde ser salva: ${refused}`, 'INVALID');
        d.sendError = `O catálogo recusou os dados desta obra: ${plainRefusal(refused)}.`;
        logImport(`"${d.name}" recusada pelo catálogo: ${refused}`);
        continue;
      }
      if (d.cover?.file && fs.existsSync(d.cover.file)) {
        step(s, `enviando a capa de "${d.name}"`);
        try {
          const ref = await sendCover(fs.readFileSync(d.cover.file), `🖼 Capa — ${w.series && w.number ? `${w.series} ${numberLabel(w)}` : w.title}`, busy);
          w.cover = { messageId: ref.messageId, width: d.cover.width || 0, height: d.cover.height || 0 };
        } catch (err) {
          if (isTransient(err)) {
            if (!items.length && !auto) throw err;
            failed = err;
            break;
          }
          // O Telegram não aceitou esta imagem (formato, proporção): a obra segue sem capa
          noCover++;
          logImport(`capa de "${d.name}" recusada: ${rawMessage(err)}`);
        }
      }
      items.push({ d, w });
    }
    step(s, 'gravando no catálogo e criando os envios');
    busy({ message: 'Salvando no catálogo…' });
    const saved = items.length ? store.saveWorks(items.map((x) => x.w)) : [];
    for (const w of saved) s.recent.add(w.id);
    const jobs = saved.map((w, i) => {
      const d = items[i].d;
      sources[w.id] = { path: d.path, pack: !!d.pack };
      // O tamanho já é conhecido da leitura: perguntar de novo ao disco (pasta de rede) podia falhar e derrubar o grupo
      return { file: d.path, pack: d.pack, name: safeUploadName(w), mimeType: MIME[w.format], size: d.size || undefined, workId: w.id, label: displayTitle(w) };
    });
    // Arquivos de obras que já existem (no acervo ou que acabaram de entrar)
    const newWorkOf = new Map(items.map((x, i) => [x.d.id, saved[i].id]));
    const queued = []; // os de outro formato que entraram de fato (a obra deles existe)
    for (const d of extras) {
      const m = dups.get(d.id);
      const workId = m.workId || newWorkOf.get(m.draftId);
      const w = store.getWork(workId);
      if (!w) continue;
      queued.push(d);
      const replace = m.action === 'replace';
      const slot = replace ? m.slot : d.format;
      if (replace && slot === 'main') sources[workId] = { path: d.path, pack: !!d.pack };
      jobs.push({
        file: d.path, pack: d.pack, name: safeUploadName({ ...w, format: d.format }), mimeType: MIME[d.format], size: d.size || undefined,
        workId, label: `${displayTitle(w)} · ${FORMAT_LABEL[d.format] || d.format}`, slot, replace, promote: !!m.promote, pages: d.pages, fingerprint: d.fingerprint, sourceName: d.name,
      });
    }
    // Obras que estavam sem arquivo: o arquivo igual que apareceu agora vai para elas
    const healed = [];
    for (const d of heal) {
      if (failed) break;
      const w = store.getWork(dups.get(d.id).workId);
      if (!w || w.file || queue.pendingFor(w.id)) continue;
      // Um envio antigo dela que falhou ou foi interrompido sai, para não ficar duplicado na lista
      for (const j of queue.list().filter((x) => ['error', 'interrupted', 'canceled'].includes(x.stage) && x.target?.workId === w.id)) queue.remove(j.id);
      sources[w.id] = { path: d.path, pack: !!d.pack };
      jobs.push({ file: d.path, pack: d.pack, name: safeUploadName(w), mimeType: MIME[w.format], size: d.size || undefined, workId: w.id, label: displayTitle(w) });
      healed.push(d);
    }
    // As obras já estão no catálogo: daqui em diante nada pode impedir os envios de entrarem na fila
    queue.add(jobs);
    try { writeJsonAtomic(userDir('sources.json'), sources); } catch (err) { logImport(`sources.json não pôde ser gravado: ${rawMessage(err)}`); }
    const sent = new Set([...items.map((x) => x.d), ...queued, ...healed, ...(failed ? [] : same)].map((d) => d.id));
    s.sentTotal = (s.sentTotal || 0) + items.length + queued.length + healed.length; // quantas já foram para a fila nesta importação (aparece no resumo da tela)
    s.drafts = s.drafts.filter((d) => !sent.has(d.id));
    if (!s.drafts.length && !s.scan) session = null;
    cleanCovers();
    sendState();
    if (failed && !auto) throw failed; // pelo botão: o que deu certo já está na fila; o aviso diz por que parou
    return {
      ok: true, works: saved.length, same: failed ? 0 : same.length, failed, noCover, resent: healed.length,
      extras: queued.filter((d) => dups.get(d.id).action === 'alternate').length, replaced: queued.filter((d) => dups.get(d.id).action === 'replace').length,
      skipped: tooBig.map((d) => `${d.name} (${formatBytes(d.size)})`), waiting: waiting.map((d) => d.name),
    };
  } finally {
    busy(null);
  }
}

/** Nome do arquivo no canal; se a ficha tiver algo que o quebre, um nome simples em vez de um erro. */
function safeUploadName(w) {
  try { return importer.uploadName(w); } catch (err) { logImport(`nome de envio de "${w.title}" falhou: ${rawMessage(err)}`); return `${String(w.title || 'obra').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120) || 'obra'}.${w.format}`; }
}

/** Espera a promessa por no máximo ms; depois disso, erro de tempo esgotado (TIMEOUT: tratado como falha passageira). */
function within(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error('TIMEOUT: o Telegram não respondeu a tempo')), ms); })]).finally(() => clearTimeout(t));
}

/** Anota o que o envio direto está fazendo agora (para o aviso de "parado" dizer onde parou). */
function step(s, what) { if (s) s.step = { what, at: Date.now() }; }

/** Manda uma capa para o canal. Pausa curta pedida pelo Telegram (até 2 min) é esperada aqui mesmo. */
async function sendCover(buffer, caption, busy = () => {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      // Uma capa tem poucas centenas de KB: 90 s sem resposta é conexão presa, não envio lento
      return await within(core.telegram.sendPhoto(buffer, caption), 90000);
    } catch (err) {
      const wait = floodWaitSeconds(err);
      if (!wait || wait > 120 || attempt >= 2) throw err;
      busy({ message: `O Telegram pediu uma pausa de ${formatWait(wait)}…` });
      await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
    }
  }
}

// ── Obras já cadastradas ─────────────────────────────────────────────────

async function setWorkCover(id, source) {
  const w = store.getWork(id);
  if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
  let ref = null;
  if (source?.kind !== 'remove') {
    const c = await coverFrom(source);
    if (!c) return { ok: false, canceled: true };
    core.send('busy', { message: 'Enviando a capa…' });
    try {
      const sent = await core.telegram.sendPhoto(fs.readFileSync(c.file), `🖼 Capa — ${displayTitle(w)}`);
      ref = { messageId: sent.messageId, width: c.width || 0, height: c.height || 0 };
    } finally { core.send('busy', null); }
  }
  const old = w.cover?.messageId;
  store.updateWork(id, { cover: ref });
  // A capa antiga só sai do canal se nenhuma outra obra usa a mesma mensagem
  if (old && !works().some((x) => x.cover?.messageId === old)) core.telegram.deleteMessages([old]).catch(() => {});
  cleanCovers();
  return { ok: true, work: store.getWork(id) };
}

async function deleteWorks(ids, { deleteMessages = true } = {}) {
  const removed = [];
  for (const id of ids) {
    const w = store.getWork(id);
    if (!w) continue;
    queue.cancelForWork(id);
    store.removeWork(id);
    delete sources[id];
    removed.push(w);
  }
  writeJsonAtomic(userDir('sources.json'), sources);
  if (!deleteMessages || !removed.length) return { ok: true, removed: removed.length };
  const { ids: msgIds, kept } = cleanup.messagesToDelete(removed, store.catalog);
  if (!msgIds.length) return { ok: true, removed: removed.length, deleted: 0, kept };
  try {
    const r = await cleanup.deleteInBatches(core.telegram, msgIds, {
      onProgress: ({ done, total }) => { if (total > 100) core.send('busy', { message: `Apagando do canal… ${done} de ${total}` }); },
    });
    return { ok: true, removed: removed.length, deleted: r.deleted, failed: r.failed, kept, error: r.error ? friendlyError(r.error) : null };
  } finally {
    if (msgIds.length > 100) core.send('busy', null);
  }
}

/** Reenvia as obras que ficaram sem arquivo (falha, app fechado no meio). Sem ids: todas. */
function retryPending(ids) {
  const list = (ids?.length ? ids.map((id) => store.getWork(id)).filter(Boolean) : works()).filter((w) => !w.file && !queue.pendingFor(w.id));
  const jobs = [];
  const missing = [];
  for (const w of list) {
    const src = sources[w.id];
    if (!src || !fs.existsSync(src.path)) { missing.push(displayTitle(w)); continue; }
    jobs.push({ file: src.path, pack: !!src.pack, name: importer.uploadName(w), mimeType: MIME[w.format], workId: w.id, label: displayTitle(w), size: src.pack ? importer.imagesIn(src.path).reduce((n, f) => n + fs.statSync(f).size, 0) : undefined });
  }
  // Os que já estavam com erro na fila saem para não duplicar
  const chosen = new Set(list.map((w) => w.id));
  for (const j of queue.list().filter((x) => ['error', 'interrupted', 'canceled'].includes(x.stage) && chosen.has(x.target?.workId))) queue.remove(j.id);
  if (jobs.length) queue.add(jobs);
  return { ok: true, queued: jobs.length, missing };
}

/** Troca o arquivo de uma obra (ex.: um scan melhor): o antigo sai do canal quando o novo chegar. */
async function replaceFile(id) {
  const w = store.getWork(id);
  if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
  const r = await dialog.showOpenDialog(core.win, { title: `Novo arquivo para "${displayTitle(w)}"`, properties: ['openFile'], filters: [{ name: 'HQs e livros', extensions: ['cbz', 'cbr', 'cb7', 'cbt', 'zip', 'rar', '7z', 'pdf', 'epub', 'mobi', 'azw3', 'azw', 'fb2'] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  const file = r.filePaths[0];
  const d = await importer.analyzeEntry({ path: file, name: path.basename(file), size: fs.statSync(file).size, folder: false }, { imaging });
  if (d.error) throw userError(d.error, 'BAD_FILE');
  const old = w.file?.messageId;
  store.updateWork(id, { format: d.format, pages: d.pages || w.pages });
  const saved = store.getWork(id);
  store.mutate((cat) => { const x = cat.works.find((y) => y.id === id); x.file = null; x.fingerprint = d.fingerprint; x.sourceName = d.name; });
  sources[id] = { path: file, pack: false };
  writeJsonAtomic(userDir('sources.json'), sources);
  queue.add([{ file, name: importer.uploadName(saved), mimeType: MIME[d.format], workId: id, label: displayTitle(saved) }]);
  if (old) {
    const onDone = (job, attached) => {
      if (job.target?.workId !== id) return;
      queue.off('done', onDone);
      if (attached && !works().some((x) => x.file?.messageId === old)) core.telegram.deleteMessages([old]).catch(() => {});
    };
    queue.on('done', onDone);
  }
  return { ok: true };
}

let workClaudeAc = null;

// ── Revisão do acervo em lotes ───────────────────────────────────────────
//
// Cada pesquisa manda as próximas obras não pesquisadas (ou as marcadas) ao Claude e grava direto
// na ficha tudo o que ele achou (só o que você editou à mão fica como está); cada ficha pode ser
// desfeita depois. Na mesma pesquisa ele procura a capa: as imagens ficam guardadas até você
// escolher (nenhuma capa muda sozinha). As obras ganham a marca claudeReview no catálogo e não
// entram de novo nos próximos lotes. Um lote que ficou guardado
// por uma versão anterior (review.json, quando ainda era preciso conferir) é gravado no
// próximo clique.

const reviewBatch = () => { try { return review.cleanBatch(core.settings.get('reviewBatch')); } catch { return review.BATCH_DEFAULT; } };
const lastReviewFile = () => userDir('review-last.json');
let lastReview = null; // relatório do último lote: quanto gastou e o que mudou (shared/review.js buildReport)
const undoFile = () => userDir('review-undo.json');
let undoData = {}; // como estava cada ficha antes do último lote: { obra: [{ field, now, next, source }] }
const saveLastReview = () => { try { writeJsonAtomic(lastReviewFile(), lastReview); writeJsonAtomic(undoFile(), undoData); } catch { /* o relatório é só para consulta */ } };
const reviewFile = () => userDir('review.json');
let pendingReview = null; // { at, summary, items: [{ id, confidence, note, rows }] }

function reviewState() {
  const all = works();
  const reviewed = all.filter((w) => w.claudeReview).length;
  return { total: all.length, reviewed, batch: reviewBatch(), batchMax: review.BATCH_MAX, pending: pendingReview, last: lastReview, pendingIds: pendingCoverIds() };
}

/** Sem ids: as próximas obras ainda não revisadas (quantas por vez estiver definido). Com ids: exatamente as obras marcadas. */
async function runReview(onlyIds = null) {
  if (workClaudeAc) throw userError('O Claude já está pesquisando.', 'BUSY');
  if (pendingReview) applyReview(null, { all: true }); // lote guardado por uma versão anterior
  const all = works();
  const chosen = Array.isArray(onlyIds) && onlyIds.length ? [...new Set(onlyIds.map(String))] : null;
  if (chosen && chosen.length > review.BATCH_MAX) throw userError(`Marque até ${review.BATCH_MAX} obras por vez.`, 'INVALID');
  const targets = chosen ? chosen.map((id) => store.getWork(id)).filter(Boolean) : review.pickForReview(all, reviewBatch());
  if (!targets.length) return { ok: true, ...reviewState(), empty: true };
  const drafts = targets.map((w) => ({ name: w.sourceName || `${displayTitle(w)}.${w.format}`, format: w.format, pages: w.pages, meta: w }));
  const ids = new Set(targets.map((w) => w.id));
  const others = all.filter((x) => !ids.has(x.id));
  const prompt = claude.buildPrompt(drafts, {
    categories: categories(others).map((c) => c.name), tags: tagsOf(others).map((t) => t.name), publishers: publishers(others).map((p) => p.name),
    series: seriesList(others).map((x) => x.name), descriptionMax: core.settings.get('descriptionMax'), instructions: core.settings.get('claudeInstructions'),
    covers: targets.length === 1 ? COVERS_ASKED_ONE : COVERS_ASKED,
  });
  const head = `Pesquisando ${plural(targets.length, 'obra', 'obras')} com o Claude…`;
  core.send('busy', { message: head, detail: 'Começando…', cancel: 'claude' });
  const ac = new AbortController();
  workClaudeAc = ac;
  let stats = null;
  try {
    const raw = await claude.runClaude({
      exe: claudeExe(), prompt, schema: claude.schemaFor({ covers: true }), model: core.settings.get('claudeModel'), workDir: userDir('claude'), signal: ac.signal,
      timeoutMs: Math.round(review.batchTimeout(targets.length) * 1.5), // procurar as capas junto leva mais tempo
      onStats: (s) => { stats = s; },
      // Na tela de espera: quantas buscas e páginas até agora, e o que ele está fazendo
      onProgress: (text, n) => core.send('busy', { message: head, detail: [n?.searches || n?.fetches ? `${plural(n?.searches || 0, 'busca', 'buscas')}, ${plural(n?.fetches || 0, 'página lida', 'páginas lidas')}` : '', text].filter(Boolean).join(' · '), cancel: 'claude' }),
    });
    const sug = claude.cleanSuggestion(raw, { descriptionMax: core.settings.get('descriptionMax') });
    const items = targets.map((w, i) => {
      const data = sug.works.get(`W${i + 1}`);
      const confidence = data?.confidence || 'baixa';
      return { id: w.id, confidence, note: data ? data.note : 'O Claude não devolveu esta obra.', rows: data ? review.reviewRows(w, canonicalMeta({ ...data }), confidence) : [] };
    });
    pendingReview = { at: new Date().toISOString(), summary: sug.summary, items };
    // Tudo o que o Claude achou entra na ficha, sem passar por uma janela de conferência
    const titles = new Map(targets.map((w) => [w.id, displayTitle(w)]));
    const done = applyReview(null, { all: true });
    lastReview = review.buildReport({ at: new Date().toISOString(), summary: sug.summary, stats, items, titleOf: (id) => titles.get(id) || '', applied: done.applied });
    // Para dar para desfazer: como estava cada ficha (targets guarda as obras de antes de gravar)
    undoData = {};
    for (const [i, item] of items.entries()) {
      const saved = store.getWork(item.id);
      const back = saved ? undoFields(targets[i], item.rows, saved) : [];
      if (back.length) { undoData[item.id] = back; lastReview.items[i].canUndo = true; }
    }
    saveLastReview();
    // As capas que ele achou: baixadas e guardadas, para você escolher (nada é trocado aqui)
    const got = await keepFoundCovers({ picks, pending: pendingCovers, works: targets, covers: sug.covers, signal: ac.signal, titleOf: displayTitle, say: (message, detail) => core.send('busy', { message, detail, cancel: 'claude' }) });
    return { ...done, ...reviewState(), last: lastReview, count: items.length, summary: sug.summary, covers: pendingCovers.list(got) };
  } finally {
    workClaudeAc = null;
    core.send('busy', null);
  }
}

/**
 * Grava o lote e põe a marca de revisada em todas as obras dele. all: tudo o que o Claude achou;
 * senão, choices: { [workId]: [campos marcados] }.
 */
function applyReview(choices = {}, { all = false } = {}) {
  if (!pendingReview) return { ok: true, ...reviewState(), applied: 0 };
  let applied = 0;
  for (const item of pendingReview.items) {
    if (!store.getWork(item.id)) continue; // apagada enquanto isso
    const picked = new Set(Array.isArray(choices?.[item.id]) ? choices[item.id] : []);
    const patch = {};
    for (const r of item.rows) if (all || picked.has(r.field)) patch[r.field] = r.next;
    const clean = cleanMeta(patch);
    if (Object.keys(clean).length) applied++;
    store.updateWork(item.id, { ...clean, claudeReview: { at: pendingReview.at, confidence: item.confidence } }, { source: 'claude' });
  }
  discardReview();
  return { ok: true, ...reviewState(), applied };
}

/**
 * Desfaz o que o último lote gravou na ficha de uma obra: cada campo volta ao valor (e à origem)
 * de antes. Um campo que você mudou depois da pesquisa fica como você deixou.
 */
function undoReview(id) {
  if (workClaudeAc) throw userError('O Claude está pesquisando. Espere terminar ou pare a pesquisa.', 'BUSY');
  const fields = undoData[id];
  const item = lastReview?.items.find((it) => it.id === id);
  if (!fields?.length || !item || item.undone) throw userError('Não há o que desfazer nesta ficha.', 'INVALID');
  const w = store.getWork(id);
  if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
  const { next, back, kept, cleared } = undoneWork(w, fields);
  if (back.length) {
    // saveWork junta com o que está gravado: campo que estava vazio precisa sair de lá também
    if (cleared.length) store.mutate((cat) => { const x = cat.works.find((y) => y.id === id); if (x) for (const k of cleared) delete x[k]; });
    store.saveWork(next);
  }
  item.undone = true;
  delete item.canUndo;
  delete undoData[id];
  saveLastReview();
  return { ok: true, last: lastReview, back, kept };
}

/** Joga fora o resultado do lote sem marcar as obras (elas voltam a entrar nos próximos lotes). */
function discardReview() {
  pendingReview = null;
  try { fs.rmSync(reviewFile(), { force: true }); } catch { /* já não existe */ }
  return { ok: true, ...reviewState() };
}

async function exportSetup() {
  const apiId = Number(core.settings.get('apiId'));
  const apiHash = core.settings.get('apiHash');
  const channelId = core.settings.get('channelId');
  if (!apiId || !apiHash || !channelId) return { ok: false, error: 'Configure as credenciais e escolha o canal antes de gerar o arquivo.' };
  const r = await dialog.showSaveDialog(core.win, {
    title: 'Salvar configuração para o Alexandria',
    defaultPath: path.join(app.getPath('desktop'), 'configuracao.alexandria'),
    filters: [{ name: 'Configuração do Alexandria', extensions: ['alexandria'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  const data = { kind: 'alexandria-setup', version: 1, apiId, apiHash, channelId: String(channelId), channelTitle: core.settings.get('channelTitle') || '' };
  fs.writeFileSync(r.filePath, JSON.stringify(data, null, 2));
  core.settings.set({ setupExported: true });
  return { ok: true, file: r.filePath };
}

// ── IPC ──────────────────────────────────────────────────────────────────

const SUPPORTED = ['cbz', 'cbr', 'cb7', 'cbt', 'zip', 'rar', '7z', 'tar', 'pdf', 'epub', 'mobi', 'prc', 'azw', 'azw3', 'kf8', 'fb2'];

function registerIpc() {
  const handle = (ch, fn) => core.handle(ch, fn);
  handle('catalog:get', () => ({ catalog: store.catalog, status: store.publicStatus() }));
  handle('catalog:reload', () => store.load());
  handle('catalog:publish', () => store.publishNow());
  handle('catalog:resolveConflict', (choice) => store.resolveConflict(choice));

  handle('import:pickFiles', async () => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Escolher HQs e livros', defaultPath: core.settings.get('lastFolder') || undefined, properties: ['openFile', 'multiSelections'], filters: [{ name: 'HQs e livros', extensions: SUPPORTED }, { name: 'Todos os arquivos', extensions: ['*'] }] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('import:pickFolder', async () => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Escolher uma pasta (com HQs, livros ou páginas soltas)', defaultPath: core.settings.get('lastFolder') || undefined, properties: ['openDirectory', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('import:add', async (paths) => ({ ok: true, state: await addToImport(paths) }));
  handle('import:state', () => publicState());
  // "Tentar ler de novo": o arquivo que deu erro sai da lista e volta para a fila de leitura
  handle('import:retry', async (ids) => {
    const s = requireSession();
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    const again = s.drafts.filter((d) => set.has(d.id) && d.error);
    if (!again.length) return { ok: true, state: publicState() };
    s.drafts = s.drafts.filter((d) => !again.includes(d));
    for (const d of again) s.edited.delete(d.id);
    addToImport(again.map((d) => d.path), { remember: false }).catch((err) => logImport(`ler de novo: ${rawMessage(err)}`));
    return { ok: true, state: publicState() };
  });
  handle('import:clear', () => { clearImport(); return { ok: true }; });
  handle('import:remove', (ids) => {
    const s = requireSession();
    s.drafts = s.drafts.filter((d) => !ids.includes(d.id));
    if (!s.drafts.length && !s.scan) { session = null; }
    cleanCovers();
    return { ok: true, state: publicState() };
  });
  handle('import:update', (id, patch) => { updateDraft(id, patch); return { ok: true, state: publicState() }; });
  handle('import:bulk', (ids, patch) => { for (const id of ids) updateDraft(id, patch); return { ok: true, state: publicState() }; });
  handle('import:setCover', async (id, source) => {
    const d = draftById(id);
    if (source?.kind === 'remove') d.cover = null;
    else { const c = await coverFrom(source); if (!c) return { ok: false, canceled: true }; d.cover = c; }
    cleanCovers();
    return { ok: true, state: publicState() };
  });
  handle('import:resolve', (id, resolution) => ({ ok: true, state: resolveDuplicate(id, resolution) }));
  handle('import:measureExisting', async (id) => ({ ok: true, state: await downloadAndMeasure(id) }));
  // Várias escolhas de uma vez ("aceitar as sugestões"): a que não vale mais (a obra saiu da lista
  // ou deixou de ser repetida por causa de uma escolha anterior) é pulada, sem parar as outras
  handle('import:resolveMany', (pairs) => {
    let done = 0;
    for (const [id, resolution] of Array.isArray(pairs) ? pairs : []) {
      if (!session?.drafts.some((d) => d.id === id)) continue;
      try { resolveDuplicate(id, resolution); done++; } catch { /* pulada */ }
    }
    return { ok: true, done, state: publicState() };
  });
  handle('import:commit', (ids) => serial(() => commitImport(ids).catch((err) => { if (!err?.friendly) logImport(`enviar pelo botão: ${err?.stack || rawMessage(err)}`.slice(0, 1500)); throw err; })));
  handle('import:reveal', (id) => { shell.showItemInFolder(draftById(id).path); return { ok: true }; });

  handle('meta:lookup', (query) => lookup(query));
  handle('meta:testGoogle', async () => ({ ok: true, test: await md.testGoogle(core.settings.get('googleBooksKey')) }));

  // Origem dos dados: o que você muda é "editado por você" (a revisão em lotes não troca depois)
  const sourceOf = (opts) => (['claude'].includes(opts?.source) ? opts.source : 'manual');
  handle('work:update', (id, patch, opts) => ({ ok: true, work: store.updateWork(id, cleanMeta(patch), { source: sourceOf(opts) }) }));
  handle('work:bulk', (ids, patch) => { const clean = cleanMeta(patch); for (const id of ids) store.updateWork(id, clean, { source: 'manual' }); return { ok: true }; });
  handle('check:state', () => libraryCheck.state());
  handle('check:start', (scope) => {
    if (!core.telegram.channel) throw userError('Conecte o Telegram e escolha o canal antes de conferir os arquivos.', 'NO_CHANNEL');
    return libraryCheck.start(scope === 'all' ? 'all' : 'nocover');
  });
  handle('check:stop', () => libraryCheck.stop());
  handle('preview:show', (kind, id, format) => showPreview(kind, id, format));
  handle('preview:info', (kind, id, format) => { const s = previewSource(kind, id, format); return { ok: true, work: s.work, title: s.title }; });
  handle('preview:open', (kind, id, format) => openPreviewBook(kind, id, format));
  handle('preview:close', (key) => { previewOpener?.close(key); return { ok: true }; });
  handle('preview:cancel', (kind, id, format) => { previews.get(previewId(kind, id, format))?.ac?.abort(); return { ok: true }; });
  handle('preview:assets', () => ({ ok: true, pdfjs: `${core.stream.base()}/s/${core.stream.token}/pdfjs/` }));
  handle('work:setCover', (id, source) => setWorkCover(id, source));
  handle('work:coverPicks', (id) => workCoverPicks(id));
  handle('work:findCover', (id) => findCover(id));
  handle('import:coverPicks', async (id) => {
    const d = draftById(id);
    if (d.error) throw userError('Este arquivo não pôde ser lido.', 'BAD_FILE');
    return { ok: true, ...(await picks.fromFiles([{ file: d.path, format: d.format, folder: !!d.folder }])) };
  });
  handle('work:delete', (ids, opts) => deleteWorks(Array.isArray(ids) ? ids : [ids], opts || {}));
  // Repetidas dentro do acervo: os grupos, e "são obras diferentes" (o par não é mais apontado)
  handle('work:duplicates', () => ({ ok: true, groups: duplicates.repeatedGroups(works()) }));
  handle('work:distinct', (ids) => ({ ok: true, changed: store.markDistinct(Array.isArray(ids) ? ids : []).length }));
  handle('work:retry', (ids) => retryPending(ids));
  handle('work:missing', () => missingOriginals());
  handle('work:replaceFile', (id) => replaceFile(id));
  handle('work:makePrimary', (id, format) => ({ ok: true, work: store.makePrimary(id, format) }));
  handle('work:removeAlternate', (id, format) => {
    const old = store.removeAlternate(id, format);
    if (old && !referencedMessageIds(store.catalog).has(old)) core.telegram.deleteMessages([old]).catch(() => {});
    return { ok: true, work: store.getWork(id) };
  });
  handle('work:stopSuggest', () => { workClaudeAc?.abort(); return { ok: true }; });
  handle('review:state', () => ({ ok: true, ...reviewState() }));
  handle('review:run', (opts) => runReview(opts?.ids));
  handle('review:undo', (id) => undoReview(String(id)));
  handle('review:covers', (ids) => ({ ok: true, covers: pendingCovers.list(Array.isArray(ids) ? ids.map(String) : null) }));
  handle('review:coverDrop', (id, name) => { pendingCovers.drop(String(id), name); return { ok: true, pendingIds: pendingCoverIds() }; });
  handle('review:coversDone', (ids) => { pendingCovers.done(Array.isArray(ids) ? ids : null); return { ok: true, pendingIds: pendingCoverIds() }; });
  handle('review:apply', (choices) => applyReview(choices));
  handle('review:discard', () => discardReview());
  handle('work:source', (id) => ({ ok: true, path: sources[id]?.path || null, exists: !!(sources[id] && fs.existsSync(sources[id].path)) }));
  handle('work:revealSource', (id) => { if (sources[id] && fs.existsSync(sources[id].path)) shell.showItemInFolder(sources[id].path); return { ok: true }; });
  handle('series:setInfo', (name, info) => { store.setSeriesInfo(name, info); return { ok: true }; });

  handle('claude:find', () => ({ ok: true, path: claudeExe() || null, version: claudeExe() ? claude.claudeVersion(claudeExe()) : null }));
  handle('claude:pick', async () => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Onde está o claude?', properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    core.settings.set({ claudePath: r.filePaths[0] });
    return { ok: true, path: r.filePaths[0], version: claude.claudeVersion(r.filePaths[0]) };
  });
  handle('limits', async () => ({ ok: true, premium: await checkPremium(), limitBytes: uploadLimit(isPremium()), kinds: KIND_LABEL, formats: FORMAT_LABEL }));

  handle('queue:list', () => queue.list());
  handle('queue:cancel', (id) => { queue.cancel(id); return { ok: true }; });
  handle('queue:retry', (id) => { queue.retry(id); return { ok: true }; });
  handle('queue:retryAll', () => { queue.retryAll(); return { ok: true }; });
  handle('queue:remove', (id) => { queue.remove(id); return { ok: true }; });
  handle('queue:clearFinished', () => { queue.clearFinished(); return { ok: true }; });

  handle('setup:export', () => exportSetup());
}

// ── Inicialização ────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  core.init();
  core.settings.set({ theme: 'dark' });
  nativeTheme.themeSource = 'dark';
  const ud = app.getPath('userData');
  sources = readJson(path.join(ud, 'sources.json'), {});
  lastReview = readJson(path.join(ud, 'review-last.json'), null);
  if (!Array.isArray(lastReview?.items)) lastReview = null;
  undoData = readJson(path.join(ud, 'review-undo.json'), {}) || {};
  pendingReview = readJson(path.join(ud, 'review.json'), null);
  if (!Array.isArray(pendingReview?.items)) pendingReview = null;
  store = new CatalogStore({
    dir: ud, telegram: core.telegram, getChannelId: () => core.settings.get('channelId'), writer: `Alexandria Admin · ${os.hostname()}`,
    saveDelayMs: 1500,
    // Cada publicação baixa o catálogo inteiro do canal, confere e envia tudo de novo (vários MB
    // num acervo de milhares de obras). Durante uma importação ou um envio grande o catálogo muda
    // a cada obra, e publicar em seguida disputa a conexão com os arquivos e faz o Telegram pedir
    // pausa. Então: muita coisa na fila, uma publicação a cada 5 minutos; pouca, a cada minuto;
    // fila vazia, na hora (como sempre). Quem lê vê as obras novas com esse atraso, no máximo.
    minPublishGapMs: () => {
      const waiting = queue?.activeCount() || 0;
      return waiting > 20 || session?.running ? 5 * 60 * 1000 : waiting > 1 ? 60 * 1000 : 0;
    },
  });
  queue = new UploadQueue({ dir: ud, telegram: core.telegram, store, isPremium, captionFor });

  // O catálogo inteiro vai para a tela a cada mudança; com milhares de obras e um envio grande
  // isso seria várias vezes por segundo. Junta: no máximo uma vez a cada 1,5 s, sempre o mais novo
  let catTimer = null;
  store.on('catalog', () => {
    catIndex = null;
    dupIndex = null;
    ownIndex = null;
    dl?.catalogChanged();
    tgSources?.catalogChanged();
    tgMoved();
    if (catTimer) return;
    catTimer = setTimeout(() => { catTimer = null; core.send('catalog', store.catalog); }, 1500);
    catTimer.unref?.();
  });
  let couldAuto = false;
  store.on('status', (s) => {
    core.send('catalog:status', s);
    // O conflito do catálogo foi resolvido (ou o catálogo carregou): o envio direto volta
    const can = canAuto();
    if (can && !couldAuto && session) { autoSend(session); sendState(); }
    couldAuto = can;
  });
  store.on('conflict', (c) => core.notify(c?.massRemoval ? 'O catálogo do canal perdeu obras' : 'A mesma obra foi editada em dois lugares', 'Abra o Alexandria Admin para escolher qual versão fica.'));
  // Outro app publicou enquanto havia alterações daqui: as duas foram juntadas (quando este app só recebe, a tela já mostra)
  store.on('merged', (m) => {
    if (!m.mixed) return;
    const parts = [m.fromRemote ? `${plural(m.fromRemote, 'obra veio', 'obras vieram')} do canal` : '', m.removedRemote ? `${plural(m.removedRemote, 'foi apagada', 'foram apagadas')} por lá` : ''].filter(Boolean);
    if (parts.length) core.toast('info', `O catálogo mudou em outro lugar: ${parts.join(' e ')}. As suas alterações continuam e já estão sendo publicadas.`);
  });
  store.on('warnings', (w) => core.toast('warn', `${plural(w.length, 'obra do catálogo do canal foi ignorada', 'obras do catálogo do canal foram ignoradas')} por estar com problema.`));
  queue.on('job', (j) => { core.send('queue:job', j); if (['done', 'error', 'canceled', 'interrupted', 'waiting'].includes(j.stage)) { dl?.changed(); tgMoved(); } });
  queue.on('removed', (id) => core.send('queue:removed', id));
  libraryCheck.on('state', (s) => core.send('check:state', s));
  queue.on('reset', (jobs) => core.send('queue:reset', jobs));
  queue.on('changed', (s) => {
    core.send('queue:summary', s);
    if (core.win && !core.win.isDestroyed()) core.win.setProgressBar(s.overall == null ? -1 : Math.max(0.01, s.overall));
  });
  queue.on('done', () => { doneInBatch++; });
  queue.on('failed', (job) => core.notify('Um envio falhou', `${job.label}: ${job.error}`));
  queue.on('idle', notifyDone);
  queue.on('idle', () => tgSources?.sweep()); // o que veio das Fontes do Telegram e já foi enviado sai da pasta de trabalho
  // A fila esvaziou: o que ficou esperando o intervalo mínimo é publicado agora
  queue.on('idle', () => store.schedulePublish());

  core.on('channel-ready', async () => {
    await store.load();
    queue.setPaused(false);
    // O canal abriu com obras já lidas na importação: as que não esperam nada vão agora
    if (session) { session.autoOff = false; session.autoUntil = 0; autoSend(session); sendState(); }
  });
  core.on('channel-changed', () => { queue.setPaused(true); store.reset(); });
  core.on('logged-out', () => { queue.setPaused(true); store.reset(); });

  dl = dlWire.setupDownloads({
    core, userDir, devArg, userError, friendlyError,
    works, catalogLoaded: () => !!store?.catalog, getWork: (id) => store?.getWork(id) || null,
    jobs: () => queue.list(), sources: () => sources,
    importing: () => ({ paths: session ? [...session.drafts.map((d) => d.path), ...session.todo.map((e) => e.path), ...(session.reading ? [session.reading] : [])] : [], running: !!session?.running }),
    addToImport: (paths) => addToImport(paths, { remember: false }),
    lookup: (q, opts) => md.lookup(q, { ...opts, googleKey: core.settings.get('googleBooksKey') }),
    electron: { shell, dialog },
  });
  registerIpc();
  setupRequests();
  setupTgSources();
  dl.register((ch, fn) => core.handle(ch, fn));
  dl.start();
  core.createWindow();
  core.stream.addStatic('pdfjs', path.dirname(require.resolve('pdfjs-dist/package.json')));
  imaging = new Imaging({ stream: core.stream, pdfjsBase: () => `${core.stream.base()}/s/${core.stream.token}/pdfjs/` });
  // As capas achadas esperam a sua escolha, mesmo depois de fechar o Admin: no máximo as de 52 obras, por 30 dias
  picks = new CoverPicks({ dir: () => userDir('capas-escolha'), imaging, exposeFiles: true, keep: review.BATCH_MAX + 2, maxAge: COVERS_KEEP_MS });
  pendingCovers = new PendingCovers({ file: () => userDir('capas-pendentes.json'), picks, getWork: (id) => store.getWork(id), titleOf: displayTitle, ready: () => !!store.catalog, withFile: true }).open();
  conv = setupConvert({
    core, userDir, imaging: () => imaging, store: () => store, queue, sources: () => sources, saveSources: () => writeJsonAtomic(userDir('sources.json'), sources),
    displayTitle, inUse: pathsInUse, electron: { dialog, shell, app },
    toImport: (paths, hints) => {
      for (const [file, meta] of hints || []) importHints.set(path.resolve(file).toLowerCase(), meta);
      addToImport(paths, { remember: false }).catch((err) => logImport(`importar o que foi convertido: ${rawMessage(err)}`));
    },
  });
  conv.register((ch, fn) => core.handle(ch, fn));
  conv.start();
  fs.rm(previewDir(), { recursive: true, force: true, maxRetries: 3 }, () => {}); // sobras de uma visualização que não fechou direito
  fs.rm(userDir('comparar', 'baixando'), { recursive: true, force: true, maxRetries: 3 }, () => {}); // idem, de um arquivo baixado só para medir
  // A janela escondida que desenha capas e PDFs (imaging.js) continua aberta depois de uma
  // importação: sem isto, fechar o Admin deixava o processo vivo, sem janela, e o app não abria de novo
  core.win.once('closed', () => app.quit());
  // Uma gravação pedida por você está em andamento (apagar obras, aplicar escolhas): a tela avisa (trava de ações)
  let gateBusy = false;
  ipcMain.on('gate:busy', (e, v) => { if (e.sender === core.win?.webContents) gateBusy = !!v; });
  core.win.on('close', (e) => {
    if (quitConfirmed || core.quitting) return;
    if (gateBusy) {
      e.preventDefault();
      dialog.showMessageBox(core.win, {
        type: 'warning', buttons: ['Esperar terminar', 'Fechar mesmo assim'], defaultId: 0, cancelId: 0,
        title: 'Ainda gravando', message: 'O Admin ainda está terminando o que você pediu.',
        detail: 'Se fechar agora, a alteração pode ficar pela metade.',
      }).then(({ response }) => { if (response === 1) { quitConfirmed = true; core.win.close(); } });
      return;
    }
    if (!queue.isBusy()) return;
    e.preventDefault();
    const n = queue.activeCount();
    dialog.showMessageBox(core.win, {
      type: 'warning',
      buttons: ['Continuar enviando', 'Fechar mesmo assim'],
      defaultId: 0,
      cancelId: 0,
      title: 'Envio em andamento',
      message: `${plural(n, 'obra ainda está', 'obras ainda estão')} na fila de envio.`,
      detail: 'Se fechar agora, o envio atual é interrompido e pode ser retomado depois (ele recomeça do início).',
    }).then(({ response }) => {
      if (response === 1) { quitConfirmed = true; core.win.close(); }
    });
  });
  if (store.catalog) core.send('catalog', store.catalog);
  await core.start().catch(() => {});
});

app.on('second-instance', () => core.showMain());
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  dl?.stop();
  requestsAdmin?.stop();
  tgSources?.shutdown();
  qualityStore?.flush();
  clearImport();
  queue?.flush();
  store?.flush();
  try { picks?.clear(); } catch { /* some na próxima abertura */ }
  for (const p of [...previews.values()]) { try { if (!p.win.isDestroyed()) p.win.destroy(); } catch { /* fechando */ } }
  try { fs.rmSync(previewDir(), { recursive: true, force: true, maxRetries: 3 }); } catch { /* some na próxima abertura */ }
  imaging?.destroy();
  core.shutdown();
});
