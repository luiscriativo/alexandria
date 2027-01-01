// Alexandria — interface do leitor.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, modal, watchTheme, isTyping, lazyFill, steadyAnimations } from './shared/ui.js';
import { credentialsForm, importButton, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { initUpdates, updateBanner, updateSettingsRow, versionLabel } from './shared/update.js';
import { diagnosticsLedger } from './shared/diagnostics.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { coverEl, barcode, kvTable, relativeTime } from './shared/widgets.js';
import { createResearch } from './shared/claude-research.js';
import { readerMark } from './shared/logos.js';
import { REQUEST_KIND_LABEL } from './shared/requests.js';
import {
  KIND_LABEL, KIND_PLURAL, normalize, numberLabel, displayTitle, subtitleOf, catalogStats, catalogCodes, seriesList, findSeries, seriesNeighbor,
  seriesFavKey, filterSeries, sortSeries, seriesFacets,
  searchWorks, categories, tagsOf, publishers, people, languages, decades, filterWorks, sortWorks, readingState, continueReading, nextUp,
} from './shared/catalog-view.js';
import { openViewer, isViewerOpen, pdfFirstPage } from './viewer.js';

const api = window.api;
const root = document.getElementById('app');

const S = {
  info: null, settings: null, tg: null,
  cat: { status: 'empty', catalog: null, warnings: [] },
  progress: {},
  favorites: {},        // id da obra ou chave da série (seriesFavKey) → { updatedAt } (quando entrou nos favoritos)
  view: { name: 'home', params: {} },
  history: [],
  query: '',
  filters: { kind: '', category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [] },
  seriesFilters: { kind: '', category: '', publisher: '', decade: '', status: '' }, // os filtros da página Séries
  cached: new Set(),
  dl: new Map(),        // id → item da fila de downloads
  dlSummary: { active: 0, errors: 0, overall: null },
  fetches: new Map(),   // workId → progresso do download para ler
  kindle: { history: {}, items: new Map(), configError: null, providers: {} }, // envios para o Kindle
  progressSync: { status: 'off', error: null, at: null }, // o progresso de leitura nos outros aparelhos da conta
  favoritesSync: { status: 'off', error: null, at: null }, // e os favoritos
  shelf: { status: 'off', error: null, works: [], jobs: [] },
  friends: { status: 'off', error: null, shelves: [], works: [] }, // estantes que amigos compartilharam com esta conta
  requests: { enabled: false, to: '', list: [] }, // pedidos de obras a quem cuida do acervo
  offline: { items: [], queue: [], bytes: 0 }, // obras baixadas para ler sem internet (Android) // estante pessoal: as obras que a própria pessoa adicionou
  welcomeStep: null,
};

/**
 * Estas telas também rodam no navegador, servidas pelo Alexandria de servidor (ZimaOS): o acervo
 * vem do HD, não do Telegram. Lá não existem a fila de downloads (o navegador baixa), o Kindle,
 * a conta do Telegram nem a atualização do app.
 */
const onServer = () => !!S.info?.server;
/**
 * E rodam no app de Android (celular e tablet), com o acervo vindo do Telegram como no desktop.
 * Lá não existem a fila de downloads para uma pasta, o Kindle nem a atualização do app; as
 * obras abertas ficam guardadas no aparelho.
 */
const onMobile = () => !!S.info?.mobile;
/** Fora do app de desktop (servidor ou Android). */
const offDesktop = () => onServer() || onMobile();
/** Como chamar o lugar onde o app está: "computador" ou "aparelho". */
const device = () => (onMobile() ? 'aparelho' : 'computador');
/**
 * Estante pessoal: HQs e livros que a própria pessoa adiciona. Ficam num canal privado só dela
 * (o app cria), aparecem junto do acervo e valem em todo aparelho em que ela entrar com a
 * mesma conta. No servidor não existe (lá quem cadastra é o Gerenciar).
 */
const hasShelf = () => !!api.shelf && !onServer();
/**
 * O progresso de leitura e os favoritos valem nos outros aparelhos da mesma conta (computador e
 * Android): o app os guarda num canal privado só da pessoa (shared/main/account-sync.js). No
 * servidor não existe (lá eles já ficam no servidor).
 */
const hasProgressSync = () => !!api.progress.syncState && !onServer();
/** A conferência com os outros aparelhos é uma só para quem lê: vale o que mais pede atenção. */
function syncState() {
  const both = [S.progressSync, S.favoritesSync];
  return ['error', 'syncing', 'off', 'ok'].map((k) => both.find((s) => s?.status === k)).find(Boolean) || {};
}
/** Como está essa conferência, em palavras. */
function progressSyncText() {
  const st = syncState();
  if (st.status === 'ok') return 'Em dia com os seus outros aparelhos.';
  if (st.status === 'syncing') return 'Conferindo com os seus outros aparelhos…';
  if (st.status === 'error') return `Ainda não consegui guardar no Telegram: tento de novo sozinho. Enquanto isso, fica neste ${device()}.`;
  if (st.status === 'off') return `Sem conexão com o Telegram: o que você ler e favoritar fica neste ${device()} e segue para os outros quando a conexão voltar.`;
  return '';
}
const shelfWorks = () => (hasShelf() ? S.shelf.works || [] : []);
/** Soltar arquivos na tela só existe no desktop (o caminho do arquivo vem do sistema). */
const canDropOnShelf = () => hasShelf() && !!api.filePath && !!api.shelf.drop;
const shelfJob = (workId) => (S.shelf.jobs || []).find((j) => j.workId === workId) || null;
/**
 * Estantes de amigos: quem tem uma estante pessoal pode compartilhá-la por um link de convite;
 * quem recebe o link o cola aqui e passa a ler as obras dela ("Estante de Fulano"), sem poder
 * mudar nada. Como a estante pessoal, não existem no servidor.
 */
const hasFriends = () => hasShelf() && !!api.friends;
const friendWorks = () => (hasFriends() ? S.friends.works || [] : []);
/** Obra de uma estante (a da própria pessoa ou a de um amigo): não vem do acervo. */
const fromShelf = (w) => !!(w.mine || w.friend);
const allWorks = () => [...(S.cat.catalog?.works || []), ...shelfWorks(), ...friendWorks()];
/** O catálogo do acervo com as obras que a tela mostra (inclui as da estante pessoal e as de amigos). */
const shownCatalog = () => ({ ...(S.cat.catalog || {}), works: works() });
/**
 * No servidor a biblioteca abre mostrando o que está no HD; as obras que só existem no canal
 * do Telegram aparecem quando você escolhe "Tudo" (e pedem para ser trazidas antes de ler).
 */
const works = () => (onServer() && S.scope !== 'all' ? allWorks().filter((w) => !w.remote) : allWorks());
const remoteCount = () => (onServer() ? allWorks().filter((w) => w.remote).length : 0);
/** O que dizer de uma obra sem arquivo para abrir. */
const pendingText = (w) => (w.mine ? 'enviando para a sua estante…' : w.remote ? 'só no Telegram' : 'chegando ao canal…');
/** No lugar de "Ler", para a obra que só está no canal (servidor): trazer para o HD. */
const bringButton = (w, size) => busyButton('Trazer para o HD', { kind: 'primary', size, iconName: 'download', busyLabel: 'Pedindo…', disabled: !w.remoteReady, title: w.remoteReady ? 'Baixa do Telegram para o acervo no HD; depois é só ler' : 'O arquivo ainda está chegando ao canal' }, async () => {
  const r = await api.library.bring(w.id);
  if (r?.ok === false) toast('error', r.error || 'Não foi possível trazer do Telegram.');
  else toast('info', 'Trazendo do Telegram para o HD. A obra abre para ler quando chegar.');
});
const pendingBadge = (w, size) => (w.mine ? shelfSendingBadge(w) : w.remote ? bringButton(w, size) : h('span.badge.warn', 'Chegando ao canal…'));
/** Obra da estante cujo arquivo ainda está subindo. */
function shelfSendingBadge(w) {
  const j = shelfJob(w.id);
  if (j && ['error', 'interrupted'].includes(j.stage)) return h('span.badge.err', { title: j.error || '' }, 'Envio parado');
  return h('span.badge.signal', { dataset: { shelfBadge: w.id } }, j && j.stage === 'uploading' ? `Enviando · ${Math.round(j.percent || 0)}%` : 'Enviando…');
}
const workById = (id) => works().find((w) => w.id === id) || null;
const imageUrl = (ref) => (ref ? `${S.info.imageBase}${ref.messageId}` : null);
let codes = new Map();
const LANG = { pt: 'Português', en: 'Inglês', es: 'Espanhol', fr: 'Francês', it: 'Italiano', de: 'Alemão', ja: 'Japonês' };
const langName = (l) => LANG[String(l || '').toLowerCase()] || (l ? String(l).toUpperCase() : '');
const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3 (Kindle)', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };

// ── Navegação ────────────────────────────────────────────────────────────

function go(name, params = {}, { push = true } = {}) {
  if (push && S.view.name !== 'welcome') S.history.push({ ...S.view, scroll: root.querySelector('.content')?.scrollTop || 0 });
  if (S.history.length > 40) S.history.shift();
  S.view = { name, params };
  renderContent();
  root.querySelector('.content')?.scrollTo(0, 0);
}

function back() {
  const prev = S.history.pop();
  if (!prev) { go('home', {}, { push: false }); return; }
  S.view = { name: prev.name, params: prev.params };
  renderContent();
  const c = root.querySelector('.content');
  if (c) c.scrollTop = prev.scroll || 0;
}

/** Abre a página da obra. */
function select(workId) { go('work', { id: workId }); }

// ── Leitura ──────────────────────────────────────────────────────────────

async function read(work) {
  if (!work) return;
  if (work.remote) { toast('info', 'Esta obra está só no Telegram. Traga-a para o HD para ler.'); return; }
  if (!work.file && work.mine) { toast('info', 'Esta obra ainda está sendo enviada para a sua estante. Ela abre assim que o envio terminar.'); return; }
  if (!work.file) { toast('info', 'Esta obra ainda está chegando ao canal (o Admin está enviando). Tente daqui a pouco.'); return; }
  await openViewer(work, {
    api, S, imageUrl,
    onProgress: (p) => { S.progress[work.id] = p; },
    // Fechou a obra: onde parou segue logo para os outros aparelhos da conta
    onClose: () => { renderContent({ keepTop: true }); refreshCached(); if (hasProgressSync()) api.progress.sync(); },
    onNext: (w) => read(w),
    nextInSeries: (w) => seriesNeighbor(works(), w, 1),
    download: onMobile() ? null : (w) => download([w]),
  });
}

/** Baixa as obras; format escolhe outro formato da obra (quando ela tem mais de um). */
async function download(list, format) {
  if (onServer()) {
    const items = list.filter((w) => w?.file);
    if (!items.length) { toast('info', 'Nada para baixar.'); return; }
    // Um link por obra; várias de uma vez saem com um intervalo (o navegador pode pedir permissão)
    items.forEach((w, i) => setTimeout(() => {
      const a = h('a', { href: `/baixar/${encodeURIComponent(w.id)}${format && format !== w.format ? `?formato=${encodeURIComponent(format)}` : ''}`, download: '', style: { display: 'none' } });
      document.body.append(a);
      a.click();
      a.remove();
    }, i * 700));
    toast('success', items.length === 1 ? 'O navegador está baixando a obra.' : `O navegador está baixando ${plural(items.length, 'obra', 'obras')}. Se ele perguntar, permita vários downloads.`);
    return;
  }
  const r = await api.dl.add(list.map((w) => (format && format !== w.format ? { id: w.id, format } : w.id)));
  if (r?.error) { toast('error', r.error); return; }
  if (r.queued) toast('success', `${plural(r.queued, 'obra entrou', 'obras entraram')} na fila de downloads.`, { action: { label: 'Ver downloads', run: () => go('downloads') } });
  else toast('info', 'Já está na fila de downloads.');
}

async function toggleFinished(work) {
  const done = readingState(S.progress[work.id]) === 'finished';
  const r = await api.progress.finished(work.id, !done);
  if (r) S.progress[work.id] = r; else delete S.progress[work.id];
  toast('success', done ? 'Marcada como não lida.' : 'Marcada como lida.');
  renderContent({ keepTop: true });
}

/**
 * Põe ou tira dos favoritos uma obra (pelo id) ou uma série (pela chave de seriesFavKey). A
 * chamada diz qual dos dois: um clique repetido não desfaz.
 */
async function setFavorite(key, on, { series = false } = {}) {
  const r = await api.favorites.set(key, on);
  if (!r || r.ok === false) { toast('error', r?.error || 'Não foi possível guardar nos favoritos.'); return; }
  S.favorites = r;
  toast('success', on ? (series ? 'A série está nos seus favoritos.' : 'Está nos seus favoritos.') : series ? 'A série saiu dos favoritos.' : 'Saiu dos favoritos.',
    on ? { action: { label: 'Ver favoritos', run: () => go('reading', { tab: 'favorites' }) } } : {});
  favoritesChanged();
}
const toggleFavorite = (work) => setFavorite(work.id, !isFavorite(work));
const toggleFavoriteSeries = (s) => setFavorite(seriesFavKey(s.key), !isFavoriteSeries(s), { series: true });

/**
 * Os favoritos mudaram (aqui ou em outro aparelho): os corações das capas trocam no lugar, sem
 * refazer a grade; só as telas que listam os favoritos ou têm o botão "Favoritar" são refeitas.
 */
function favoritesChanged() {
  for (const b of document.querySelectorAll('.cover-fav[data-fav]')) fillFav(b);
  if (['work', 'seriesDetail', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
}

function fillFav(b) {
  const on = !!S.favorites[b.dataset.fav];
  const series = !!b.dataset.favSeries;
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? (series ? 'Tirar a série dos favoritos' : 'Tirar dos favoritos') : series ? 'Favoritar a série' : 'Favoritar';
  b.replaceChildren(icon(on ? 'heart-fill' : 'heart'));
}

/** O coração sobre a capa (com mouse, aparece com o ponteiro, ao lado do botão de ler; no toque, fica à vista): favorita sem abrir a página. */
function favButton(key, { series = false, solo = false } = {}) {
  const b = h(`button.cover-fav${solo ? '.solo' : ''}`, { type: 'button', dataset: series ? { fav: key, favSeries: '1' } : { fav: key }, onclick: (e) => { e.stopPropagation(); setFavorite(key, !S.favorites[key], { series }); } });
  fillFav(b);
  return b;
}

async function refreshCached() {
  const r = await api.library.status();
  if (r?.ok) { S.cached = new Set(r.cached); S.libraryStatus = r; }
}

// ── Peças ────────────────────────────────────────────────────────────────

function progressOf(work) { return S.progress[work.id] || null; }
/** Há mouse (o coração sobre a capa aparece com o ponteiro; em tela de toque ele fica sempre à vista). */
const hasHover = () => !onMobile() && (window.matchMedia?.('(hover: hover)').matches ?? true);
const isFavorite = (work) => !!S.favorites[work.id];
const isFavoriteSeries = (s) => !!S.favorites[seriesFavKey(s.key)];

function statusBadge(work) {
  if (work.remote) return h('span.badge.info', { title: 'Está no canal do Telegram e não no HD do servidor' }, 'Só no Telegram');
  if (!work.file) return h('span.badge.warn', work.mine ? 'Enviando' : 'Chegando');
  const st = readingState(progressOf(work));
  if (st === 'finished') return h('span.badge.ok', 'Lida');
  if (st === 'reading') return h('span.badge.signal', `Lendo · ${Math.round((progressOf(work).fraction || 0) * 100)}%`);
  return h('span.badge.outline', 'Não lida');
}

/** Selo no canto da capa: "Nº 4", "Vol. 3" ou o tipo ("Livro"). */
function badgeText(w) {
  if (w.number) return /^\d/.test(w.number) ? `Nº ${w.number}` : w.number.slice(0, 10);
  if (w.volume != null) return `Vol. ${w.volume}`;
  return KIND_LABEL[w.kind];
}

/** Linha de baixo do cartão: série ou autoria, e o ano. */
function bookSub(w) {
  const first = w.series && !displayTitle(w).startsWith(w.series) ? w.series : (w.authors || [])[0] || w.publisher;
  return [first, w.year].filter(Boolean).join(' · ');
}

/** Obra em capa: clique abre a página; o botão sobre a capa já abre o leitor. */
function bookCard(w, { badge = true } = {}) {
  const p = progressOf(w);
  const st = readingState(p);
  return h(`article.book${!w.file ? '.pending' : ''}`, {
    dataset: { work: w.id }, tabindex: 0, title: displayTitle(w),
    onclick: () => go('work', { id: w.id }),
    onkeydown: (e) => { if (e.key === 'Enter') go('work', { id: w.id }); },
  },
  h('div.cover-wrap', { style: { position: 'relative' } },
    coverEl(w, imageUrl(w.cover), { cls: 'lifted' }),
    badge ? h('span.cover-badge', badgeText(w)) : null,
    st === 'finished' ? h('span.cover-done', icon('check')) : null,
    st === 'reading' ? h('div.cover-progress', h('div', { style: { width: `${Math.round((p.fraction || 0) * 100)}%` } })) : null,
    hasOffline() && isOffline(w.id) ? h('span.cover-off', { title: 'Baixada: abre sem internet' }, icon('download')) : null,
    favButton(w.id, { solo: !w.file }),
    w.file ? h('button.cover-read', { title: st === 'reading' ? 'Continuar lendo' : 'Ler', onclick: (e) => { e.stopPropagation(); read(w); } }, icon('book-open')) : null),
  h('div.book-title.clamp-2', displayTitle(w)),
  h('div.book-sub.ellipsis', w.file ? bookSub(w) : pendingText(w)));
}

function bookGrid(list) {
  const grid = h('div.book-grid');
  lazyFill(grid, list, (w) => bookCard(w), { batch: 48, scrollRoot: '.content' });
  return grid;
}

function workTable(list) {
  const body = h('tbody');
  const table = h('table.data.works-table',
    h('thead', h('tr', h('th', ''), h('th', 'Título'), h('th', 'Série'), h('th', 'Autor'), h('th', 'Editora'), h('th', 'Ano'), h('th', 'Formato'), h('th', 'Situação'), h('th', ''))),
    body);
  lazyFill(body, list, (w) => h('tr.clickable', { dataset: { work: w.id }, onclick: () => go('work', { id: w.id }) },
    h('td.thumb', coverEl(w, imageUrl(w.cover), { label: false })),
    h('td', h('div.t-title', displayTitle(w))),
    h('td.muted', [w.series, numberLabel(w)].filter(Boolean).join(' ') || '—'),
    h('td.muted', (w.authors || []).slice(0, 2).join(', ') || '—'),
    h('td.muted', w.publisher || '—'),
    h('td.mono', w.year || '—'),
    h('td', h('span.badge.outline', w.format.toUpperCase())),
    h('td', statusBadge(w)),
    h('td', w.file ? button('', { kind: 'ghost', size: 'small', iconName: 'book-open', title: 'Ler', onClick: (e) => { e.stopPropagation(); read(w); } }) : null)), { batch: 80, scrollRoot: '.content' });
  return table;
}

/** Seção com título em filete: "TÍTULO ─────── ação". */
function section(title, body, ...actions) {
  return h('section.sec', h('div.sec-head', h('h2', title), ...actions), body);
}

function viewAll(label, fn) { return h('button.link-btn', { onclick: fn }, label, icon('arrow-right')); }

// ── Estrutura da janela ──────────────────────────────────────────────────

// Um lugar no menu para cada tipo de obra (HQs inclui os mangás). O acervo inteiro abre pela
// busca e por "Ver o acervo", no Início.
const TABS = [['home', 'Início', 'home'], ['library:comic', 'HQs', 'comic'], ['library:book', 'Livros', 'book'], ['library:magazine', 'Revistas', 'newspaper'], ['series', 'Séries', 'layers'], ['reading', 'Minha estante', 'bookmark']];
const KIND_TAB = { comic: 'library:comic', manga: 'library:comic', book: 'library:book', magazine: 'library:magazine' };

function currentTab() {
  const v = S.view.name;
  if (v === 'library') return KIND_TAB[S.view.params.kind] || 'library';
  if (v === 'seriesDetail') return 'series';
  if (v === 'work') {
    const w = workById(S.view.params.id);
    return w ? KIND_TAB[w.kind] || '' : '';
  }
  return v;
}

function topbar() {
  const st = S.tg || {};
  const online = st.state === 'ready' && st.channel;
  const input = h('input.input', { type: 'search', placeholder: 'Buscar título, série, autor, editora…', value: S.query, 'aria-label': 'Buscar no acervo' });
  let t;
  input.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      S.query = input.value;
      if (S.view.name !== 'library') go('library', { kind: '' });
      else renderLibraryResults();
    }, 160);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = ''; S.query = ''; renderLibraryResults(); } });
  const cur = currentTab();
  const dl = S.dlSummary.active;
  return h('header.top',
    h('button.brand', { onclick: () => go('home'), title: 'Início' }, readerMark(), h('div', h('div.brand-name', 'ALEXANDRIA'), h('div.brand-sub', 'Acervo de HQs & livros'))),
    h('nav.tabs', TABS.map(([key, label, ic]) => h(`button${cur === key ? '.active' : ''}`, {
      onclick: () => {
        if (key.startsWith('library:')) { S.filters.kind = key.split(':')[1]; go('library', { kind: S.filters.kind }); } else go(key);
      },
    }, icon(ic), label))),
    h('span.spacer'),
    h('div.input-wrap.search', icon('search'), input),
    onServer() && remoteCount() ? h('div.segmented.scope', { title: 'O que a biblioteca mostra' },
      h(`button${S.scope !== 'all' ? '.active' : ''}`, { type: 'button', onclick: () => { S.scope = 'hd'; render(); } }, 'No meu HD'),
      h(`button${S.scope === 'all' ? '.active' : ''}`, { type: 'button', title: `Inclui ${remoteCount()} que ${remoteCount() === 1 ? 'está' : 'estão'} só no canal do Telegram`, onclick: () => { S.scope = 'all'; render(); } }, 'Tudo')) : null,
    // Usuário do visualizador (cadastrado pelo administrador do servidor): sem Gerenciar, com a saída
    onServer() && S.info.readerOnly ? busyButton('', { kind: 'ghost', iconName: 'log-out', title: `Sair (${S.info.userName})`, busyLabel: '' }, () => api.session.logout())
    : onServer() ? h('nav.mode-switch', { 'aria-label': 'Modo' },
      h('a.on', { href: '/ler/', 'aria-current': 'page', title: 'Ler: capas, séries, o leitor e a sua estante' }, icon('book-open'), h('span', 'Ler')),
      h('a', { href: '/', title: 'Gerenciar: importar, cadastrar e cuidar do acervo' }, icon('edit'), h('span', 'Gerenciar'))) : [
      h('button.conn', { title: st.channelTitle ? `Canal: ${st.channelTitle}` : 'Conexão', onclick: () => go('diagnostics') },
        h(`span.led.${online ? 'ok' : st.state === 'connecting' ? 'busy' : 'warn'}`), online ? 'Conectado' : st.state === 'connecting' ? 'Conectando' : 'Offline'),
      onMobile() ? null : h('div.top-btn', button('', { kind: 'ghost', iconName: 'download', title: 'Downloads', onClick: () => go('downloads') }), dl ? h('span.dot-count', String(dl)) : null)],
    busyButton('', { kind: 'ghost', iconName: 'refresh', title: onServer() ? 'Atualizar o acervo' : 'Procurar novidades no canal' }, async () => {
      const r = await api.catalog.refresh();
      if (r?.error) toast('error', r.error); else toast('success', 'Acervo atualizado.');
    }),
    button('', { kind: 'ghost', iconName: 'settings', title: 'Configurações', onClick: () => go('settings') }));
}

function bannersEl() {
  const host = h('div.banners');
  host.append(updateBanner());
  const st = S.tg || {};
  if (S.cat.error && S.cat.catalog) host.append(banner('warn', 'Mostrando a cópia salva do acervo', S.cat.error, button('Tentar de novo', { size: 'small', iconName: 'refresh', onClick: () => api.catalog.refresh() })));
  if (st.state === 'error') host.append(banner('error', 'Sem conexão com o Telegram', st.error || 'Verificando…', button('Reconectar', { size: 'small', iconName: 'refresh', onClick: () => api.tg.connect() })));
  else if (st.state === 'logged-out') host.append(banner('warn', 'Conta do Telegram desconectada', 'Entre de novo para ler e baixar as obras.', button('Entrar', { size: 'small', kind: 'primary', onClick: () => go('settings', { section: 'telegram' }) })));
  else if (st.channelError) host.append(banner('error', 'O canal do acervo não abriu', st.channelError, button('Escolher canal', { size: 'small', onClick: () => go('settings', { section: 'telegram' }) })));
  return host;
}

function render() {
  if (needsWelcome()) { renderWelcome(); return; }
  clear(root, h('div.app', topbar(), bannersEl(), h('main.content')));
  renderContent();
}

/**
 * Atualiza a barra de cima (conexão, contador de downloads). É pedida a cada tela redesenhada;
 * a barra só é trocada quando ficou diferente da que está na tela (trocar por uma igual tirava
 * o cursor da busca e fazia o botão sob o dedo ou o mouse perder o destaque por um instante).
 */
function refreshTop() {
  const old = root.querySelector('.top');
  if (!old) return;
  const nu = topbar();
  if (nu.outerHTML !== old.outerHTML) { old.replaceWith(nu); return; }
  // A barra ficou: a busca acompanha quando foi limpa por outro caminho (sem mexer em quem digita)
  const input = old.querySelector('input[type="search"]');
  if (input && input.value !== S.query && document.activeElement !== input) input.value = S.query;
}

function renderContent({ keepTop = false } = {}) {
  const content = root.querySelector('.content');
  if (!content) { render(); return; }
  const top = content.scrollTop;
  codes = catalogCodes(works());
  const views = { home: homeView, library: libraryView, series: seriesView, seriesDetail: seriesDetailView, work: workView, reading: readingView, downloads: downloadsView, settings: settingsView, diagnostics: diagView };
  const v = S.cat.catalog || ['settings', 'diagnostics', 'downloads'].includes(S.view.name) ? (views[S.view.name] || homeView)() : catalogStateView();
  clear(content, v);
  if (S.view.name === 'library' && S.cat.catalog) renderLibraryResults();
  if (S.view.name === 'series' && S.cat.catalog) renderSeriesResults();
  if (keepTop) content.scrollTop = top;
  refreshTop();
}

function catalogStateView() {
  const st = S.tg || {};
  if (st.state !== 'ready' && !S.cat.catalog) {
    if (st.state === 'connecting' || st.state === 'idle') return h('div.empty', h('div.empty-icon', icon('loader', 'spin')), h('h2', 'Conectando ao Telegram…'), h('p', 'Abrindo o canal do acervo.'));
    return emptyState('wifi-off', 'Sem conexão', st.error || 'Não foi possível conectar ao Telegram.', button('Tentar de novo', { kind: 'primary', iconName: 'refresh', onClick: () => api.tg.connect() }), button('Diagnóstico', { iconName: 'stethoscope', onClick: () => go('diagnostics') }));
  }
  if (S.cat.status === 'loading' || S.cat.status === 'empty') {
    return h('div.col', { style: { gap: '18px' } }, h('div.skeleton', { style: { height: '160px' } }), h('div.work-grid', Array.from({ length: 10 }, () => h('div.skeleton', { style: { aspectRatio: '2/3' } }))));
  }
  if (S.cat.status === 'no-catalog' && onServer()) return emptyState('archive', 'O acervo ainda está vazio', 'Cadastre as suas HQs e livros em Gerenciar: arraste os arquivos para a página Importar e guarde no acervo. Elas aparecem aqui em seguida.', h('a.btn.primary', { href: '/' }, icon('edit'), h('span', 'Abrir Gerenciar')));
  if (S.cat.status === 'no-catalog') return emptyState('archive', 'O acervo ainda está vazio', 'Nenhuma obra foi publicada neste canal. Cadastre HQs e livros pelo Alexandria Admin — elas aparecem aqui sozinhas.', button('Procurar de novo', { iconName: 'refresh', onClick: () => api.catalog.refresh() }));
  return emptyState('x-circle', 'Não foi possível abrir o acervo', S.cat.error || 'Erro desconhecido.', button('Tentar de novo', { kind: 'primary', iconName: 'refresh', onClick: () => api.catalog.refresh() }), button('Diagnóstico', { iconName: 'stethoscope', onClick: () => go('diagnostics') }));
}

// ── Início ───────────────────────────────────────────────────────────────

/** Destaque do topo: a leitura mais recente com a ficha de registro ao lado. */
function hero(w, p, { eyebrow }) {
  const st = readingState(p);
  const code = codes.get(w.id) || '';
  const pct = Math.round((p?.fraction || 0) * 100);
  const where = p?.pages ? `Pág. ${(p.page ?? 0) + 1} de ${p.pages}` : p?.label || (pct ? `${pct}%` : '');
  const nInSeries = w.series ? findSeries(works(), w.series) : null;
  return h('section.hero',
    h('div.hero-cover', { style: { cursor: 'pointer' }, onclick: () => go('work', { id: w.id }) }, coverEl(w, imageUrl(w.cover), { cls: 'lifted', lazy: false })),
    h('div.hero-body',
      h('div.eyebrow', eyebrow),
      h('div.hero-title', displayTitle(w)),
      h('div.hero-sub', [w.series && numberLabel(w) ? `${w.series} ${numberLabel(w)}` : '', (w.authors || [])[0], w.publisher, w.year].filter(Boolean).join(' · ')),
      w.description ? h('div.hero-desc.clamp-3', w.description) : null,
      st === 'reading' ? h('div.hero-progress', h('div.progress.signal', h('div', { style: { width: `${pct}%` } })), h('span.label', where)) : h('div', { style: { height: '8px' } }),
      h('div.row.wrap',
        w.file ? button(st === 'reading' ? (p?.pages ? `Continuar da página ${(p.page ?? 0) + 1}` : `Continuar${p?.label ? ` · ${p.label}` : ''}`) : 'Começar a ler', { kind: 'primary', iconName: 'book-open', onClick: () => read(w) }) : pendingBadge(w),
        w.series ? button('Ver a série', { iconName: 'layers', onClick: () => go('seriesDetail', { name: w.series }) }) : button('Detalhes', { iconName: 'info', onClick: () => go('work', { id: w.id }) }),
        w.file && !onMobile() && !fromShelf(w) ? button('Baixar', { iconName: 'download', onClick: () => download([w]) }) : null)),
    h('div.record',
      h('div.label', 'Código do registro'),
      h('div.code', code),
      barcode(code, { width: 200 }),
      kvTable([
        ['Série', w.series || ''],
        ['Edição', nInSeries ? `${numberLabel(w) || '—'} de ${nInSeries.count}` : ''],
        ['Formato', `${FORMAT_NAME[w.format] || w.format}${w.pages ? ` · ${w.pages} pág.` : ''}`],
        ['Lida', st === 'reading' ? `${pct}% · ${relativeTime(p.updatedAt)}` : st === 'finished' ? 'sim' : 'ainda não'],
      ])));
}

function homeView() {
  const cat = shownCatalog();
  const all = works();
  if (!all.length) return catalogStateView();
  const cont = continueReading(cat, S.progress, 12);
  const up = nextUp(cat, S.progress, 12);
  const recent = sortWorks(all.filter((w) => w.file), 'recent').slice(0, 16);
  const series = seriesList(all).sort((a, b) => b.lastAdded - a.lastAdded).slice(0, 8);
  const [first, ...others] = cont;
  const top = first ? hero(first.work, first.progress, { eyebrow: 'Continuar lendo' })
    : up[0] ? hero(up[0].work, null, { eyebrow: 'Próxima da série' })
      : recent[0] ? hero(recent[0], null, { eyebrow: 'Chegou no acervo' }) : null;
  const mini = ({ work: w, progress: p }) => h('article.mini', { onclick: () => read(w), title: 'Continuar lendo' },
    coverEl(w, imageUrl(w.cover)),
    h('div.grow', { style: { minWidth: 0 } },
      h('div.mini-title.ellipsis', displayTitle(w)),
      h('div.small.faint.ellipsis', [w.series && numberLabel(w) ? `${w.series} ${numberLabel(w)}` : (w.authors || [])[0], p.pages ? `pág. ${(p.page ?? 0) + 1} de ${p.pages}` : p.label || `${Math.round((p.fraction || 0) * 100)}%`].filter(Boolean).join(' · ')),
      h('div.progress.signal', h('div', { style: { width: `${Math.round((p.fraction || 0) * 100)}%` } }))));
  return h('div.page.home',
    top,
    requestsHome(),
    others.length ? section('Também em andamento', h('div.minis', others.map(mini)), viewAll('Minha estante', () => go('reading'))) : null,
    up.length && (first || up.length > 1) ? section('Próximas da série', h('div.shelf', (first ? up : up.slice(1)).map(({ work: w }) => bookCard(w)))) : null,
    section('Adicionados recentemente', h('div.shelf', recent.map((w) => bookCard(w))), viewAll('Ver o acervo', () => { S.filters.kind = ''; go('library', {}); })),
    series.length ? section('Séries', h('div.series-grid', series.slice(0, 6).map(seriesCard)), viewAll('Todas as séries', () => go('series'))) : null);
}

// ── Acervo ───────────────────────────────────────────────────────────────

function filteredWorks() {
  const kind = S.view.params.kind ?? S.filters.kind;
  const f = { ...S.filters, kind };
  return sortWorks(searchWorks(filterWorks(works(), f, S.progress), S.query), S.settings.librarySort);
}

/** "Anos 70" para o século XX; fora dele o ano inteiro ("Anos 1860", "Anos 2010"), para não haver dois "Anos 60". */
const decadeLabel = (d) => (Number(d) >= 1900 && Number(d) < 2000 ? `Anos ${String(d).slice(2)}` : `Anos ${d}`);

/** Um filtro da barra. filters/onChange: onde a escolha fica e o que redesenhar (a biblioteca, se nada for dito). */
function facetSelect(label, key, options, { filters = S.filters, onChange = renderLibraryResults } = {}) {
  const sel = h('select.input.facet', { 'aria-label': label, onchange: () => { filters[key] = sel.value; sel.classList.toggle('on', !!sel.value); onChange(); } },
    h('option', { value: '' }, label),
    options.map((o) => h('option', { value: o.value ?? o.name, selected: String(filters[key]) === String(o.value ?? o.name) }, `${o.label ?? o.name} (${o.count})`)));
  if (filters[key]) sel.classList.add('on');
  return sel;
}

function libraryView() {
  const all = works();
  const kind = S.view.params.kind ?? '';
  const scope = filterWorks(all, { kind });
  const title = kind ? KIND_PLURAL[kind] : 'Acervo';
  const statusOpts = [['reading', 'Lendo'], ['finished', 'Lidas'], ['unread', 'Não lidas']].map(([value, label]) => ({ value, label, count: filterWorks(scope, { status: value }, S.progress).length }));
  const facets = h('div.facets',
    facetSelect('Gênero', 'category', categories(scope)),
    facetSelect('Editora', 'publisher', publishers(scope)),
    facetSelect('Autor / artista', 'person', people(scope).slice(0, 300)),
    facetSelect('Década', 'decade', decades(scope).map((d) => ({ ...d, label: decadeLabel(d.name) }))),
    languages(scope).length > 1 ? facetSelect('Idioma', 'language', languages(scope).map((l) => ({ ...l, value: l.name, label: langName(l.name) }))) : null,
    facetSelect('Situação', 'status', statusOpts));
  const tags = tagsOf(scope).slice(0, 30);
  const sort = h('select.input.facet', { 'aria-label': 'Ordenar', onchange: async () => { await api.settings.set({ librarySort: sort.value }); S.settings.librarySort = sort.value; renderLibraryResults(); } },
    [['recent', 'Mais recentes'], ['title', 'Título (A–Z)'], ['series', 'Série e número'], ['year', 'Ano de publicação']].map(([v, l]) => h('option', { value: v, selected: S.settings.librarySort === v }, l)));
  const viewToggle = h('div.segmented', [['grid', 'grid'], ['list', 'list']].map(([v, ic]) => h(`button${S.settings.libraryView === v ? '.active' : ''}`, { title: v === 'grid' ? 'Capas' : 'Lista', onclick: async () => { await api.settings.set({ libraryView: v }); S.settings.libraryView = v; renderContent({ keepTop: true }); } }, icon(ic))));
  return h('div.page.library',
    h('div.page-head', h('h1', title), h('span.count-label', { id: 'lib-count' })),
    h('div.filterbar', facets, h('span.spacer'), sort, viewToggle),
    tags.length ? h('div.tag-row', h('span.label', 'Tags'), tags.map((t) => h(`button.chip${S.filters.tags.some((x) => normalize(x) === normalize(t.name)) ? '.active' : ''}`, {
      onclick: () => {
        const on = S.filters.tags.some((x) => normalize(x) === normalize(t.name));
        S.filters.tags = on ? S.filters.tags.filter((x) => normalize(x) !== normalize(t.name)) : [...S.filters.tags, t.name];
        renderContent({ keepTop: true });
      },
    }, `#${t.name}`, h('span.faint', String(t.count))))) : null,
    h('div', { id: 'lib-results' }));
}

function renderLibraryResults() {
  const host = document.getElementById('lib-results');
  if (!host) return;
  const list = filteredWorks();
  const count = document.getElementById('lib-count');
  if (count) count.textContent = `${list.length.toLocaleString('pt-BR')} ${list.length === 1 ? 'obra' : 'obras'}`;
  const active = Object.entries(S.filters).filter(([k, v]) => k !== 'kind' && (Array.isArray(v) ? v.length : v)).length;
  // Buscando dentro de HQs, Livros ou Revistas: a mesma busca no acervo inteiro fica a um toque
  const kind = S.view.params.kind ?? S.filters.kind;
  const everywhere = S.query && kind ? button('Buscar no acervo inteiro', { size: 'small', iconName: 'search', onClick: () => { S.filters.kind = ''; go('library', { kind: '' }); } }) : null;
  if (!list.length) {
    clear(host, emptyState('search', 'Nada encontrado', S.query ? `Nenhuma obra com "${S.query}"${kind ? ` em ${KIND_PLURAL[kind]}` : ''}${active ? ' nesses filtros' : ''}.` : 'Nenhuma obra com esses filtros.', everywhere,
      hasRequests() && S.query ? button(`Pedir "${S.query.length > 40 ? `${S.query.slice(0, 40)}…` : S.query}"`, { kind: 'primary', iconName: 'plus', onClick: () => requestDialog(S.query) }) : null,
      button('Limpar busca e filtros', { onClick: () => { S.query = ''; S.filters = { ...S.filters, category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [] }; const i = root.querySelector('.top .search input'); if (i) i.value = ''; renderContent(); } })));
    return;
  }
  clear(host,
    active || S.query ? h('div.row.small.muted', { style: { marginBottom: '10px' } }, icon('filter'), `${S.query ? `"${S.query}" · ` : ''}${active} filtro(s)`, everywhere, button('Limpar', { kind: 'ghost', size: 'small', onClick: () => { S.query = ''; S.filters = { ...S.filters, category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [] }; const i = root.querySelector('.top .search input'); if (i) i.value = ''; renderContent(); } })) : null,
    S.settings.libraryView === 'list' ? workTable(list) : bookGrid(list));
}

// ── Séries ───────────────────────────────────────────────────────────────

function seriesCard(s) {
  const done = s.works.filter((w) => readingState(S.progress[w.id]) === 'finished').length;
  return h('article.series-card', { onclick: () => go('seriesDetail', { name: s.name }) },
    h('div.stack', s.works.slice(0, 3).reverse().map((w, i, arr) => h('div.stack-item', { style: { '--i': arr.length - 1 - i } }, coverEl(w, imageUrl(w.cover)))), favButton(seriesFavKey(s.key), { series: true })),
    h('div.series-meta',
      h('div.series-name.clamp-2', s.name),
      h('div.label', `${plural(s.count, 'edição', 'edições')}${s.years ? ` · ${s.years[0]}${s.years[1] !== s.years[0] ? `–${s.years[1]}` : ''}` : ''}`),
      s.publisher ? h('div.small.faint.ellipsis', s.publisher) : null,
      h('div.progress.signal', h('div', { style: { width: `${s.count ? (done / s.count) * 100 : 0}%` } })),
      h('div.label', `${done} de ${s.count} lidas`)));
}

/** A página Séries: a mesma barra de filtros da biblioteca (tipo, gênero, editora, década, situação) e a ordem. */
function seriesView() {
  const all = seriesList(works());
  if (!all.length) return emptyState('layers', 'Nenhuma série ainda', 'Quando as obras têm o campo "série" (ex.: Tex, Turma da Mônica, Discworld), elas aparecem agrupadas aqui, em ordem de número.');
  const to = { filters: S.seriesFilters, onChange: renderSeriesResults };
  const kinds = ['comic', 'book', 'magazine'].map((value) => ({ value, label: KIND_PLURAL[value], count: filterSeries(all, { kind: value }).length })).filter((o) => o.count);
  const fac = seriesFacets(all);
  const statusOpts = [['reading', 'Lendo'], ['finished', 'Lidas'], ['unread', 'Não começadas']].map(([value, label]) => ({ value, label, count: filterSeries(all, { status: value }, S.progress).length }));
  const facets = h('div.facets',
    kinds.length > 1 ? facetSelect('Tipo', 'kind', kinds, to) : null,
    facetSelect('Gênero', 'category', fac.categories, to),
    facetSelect('Editora', 'publisher', fac.publishers, to),
    facetSelect('Década', 'decade', fac.decades.map((d) => ({ ...d, label: decadeLabel(d.name) })), to),
    facetSelect('Situação', 'status', statusOpts, to));
  const sort = h('select.input.facet', { 'aria-label': 'Ordenar', onchange: async () => { await api.settings.set({ seriesSort: sort.value }); S.settings.seriesSort = sort.value; renderSeriesResults(); } },
    [['name', 'Nome (A–Z)'], ['recent', 'Mais recentes'], ['count', 'Mais edições'], ['year', 'Ano de publicação']].map(([v, l]) => h('option', { value: v, selected: (S.settings.seriesSort || 'name') === v }, l)));
  return h('div.page',
    h('div.page-head', h('h1', 'Séries'), h('span.count-label', { id: 'series-count' })),
    h('div.filterbar', facets, h('span.spacer'), sort),
    h('div', { id: 'series-results' }));
}

function renderSeriesResults() {
  const host = document.getElementById('series-results');
  if (!host) return;
  const all = seriesList(works());
  const q = normalize(S.query);
  const filtered = sortSeries(filterSeries(all, S.seriesFilters, S.progress), S.settings.seriesSort || 'name');
  const list = q ? filtered.filter((s) => normalize(`${s.name} ${s.publisher}`).includes(q)) : filtered;
  const count = document.getElementById('series-count');
  if (count) count.textContent = plural(list.length, 'série', 'séries');
  const active = Object.values(S.seriesFilters).filter(Boolean).length;
  const clearAll = () => { S.query = ''; S.seriesFilters = { kind: '', category: '', publisher: '', decade: '', status: '' }; const i = root.querySelector('.top .search input'); if (i) i.value = ''; renderContent(); };
  if (!list.length) {
    clear(host, emptyState('search', 'Nenhuma série encontrada', q ? `Nenhuma série com "${S.query}"${active ? ' nesses filtros' : ''}.` : 'Nenhuma série com esses filtros.', button(q ? 'Limpar busca e filtros' : 'Limpar filtros', { onClick: clearAll })));
    return;
  }
  const grid = h('div.series-grid');
  lazyFill(grid, list, seriesCard, { batch: 36, scrollRoot: '.content' });
  clear(host,
    active || q ? h('div.row.small.muted', { style: { marginBottom: '10px' } }, icon('filter'), `${q ? `"${S.query}" · ` : ''}${active} filtro(s)`, button('Limpar', { kind: 'ghost', size: 'small', onClick: clearAll })) : null,
    grid);
}

function seriesDetailView() {
  const s = findSeries(works(), S.view.params.name);
  if (!s) return emptyState('layers', 'Série não encontrada', 'Ela pode ter sido renomeada no Admin.', button('Ver séries', { onClick: () => go('series') }));
  const info = (S.cat.catalog?.series || []).find((x) => normalize(x.name) === s.key);
  const done = s.works.filter((w) => readingState(S.progress[w.id]) === 'finished').length;
  const next = s.works.find((w) => w.file && readingState(S.progress[w.id]) === 'reading') || s.works.find((w) => w.file && readingState(S.progress[w.id]) !== 'finished');
  const people = [...new Set(s.works.flatMap((w) => [...(w.authors || []), ...(w.artists || [])]))].slice(0, 3);
  const covers = s.works.filter((w) => w.cover).slice(0, 3);
  return h('div.page',
    h('button.link-btn.back-link', { onclick: back }, icon('arrow-left'), 'Voltar'),
    h('section.series-head',
      h('div.fan', (covers.length ? covers : s.works.slice(0, 1)).map((w) => coverEl(w, imageUrl(w.cover), { cls: 'lifted', lazy: false }))),
      h('div.grow', { style: { minWidth: 0 } },
        h('div.row.wrap', { style: { gap: '6px' } }, h('span.chip.active', `Série · ${KIND_LABEL[s.kind]}`), s.works[0]?.category ? h('span.chip', s.works[0].category) : null, s.publisher || info?.publisher ? h('span.chip', s.publisher || info.publisher) : null),
        h('div.hero-title', { style: { marginTop: '14px' } }, s.name),
        h('div.hero-sub', [plural(s.count, 'edição', 'edições'), s.years ? `${s.years[0]}${s.years[1] !== s.years[0] ? ` – ${s.years[1]}` : ''}` : '', people.join(', ')].filter(Boolean).join(' · ')),
        info?.description ? h('div.hero-desc', info.description) : null,
        h('div.row.wrap', { style: { gap: '10px', marginTop: '12px' } },
          next ? button(readingState(S.progress[next.id]) === 'reading' ? `Continuar ${numberLabel(next) || displayTitle(next)}` : `Ler ${numberLabel(next) ? `o ${numberLabel(next)}` : displayTitle(next)}`, { kind: 'primary', iconName: 'book-open', onClick: () => read(next) }) : null,
          button(isFavoriteSeries(s) ? 'Série nos favoritos' : 'Favoritar série', { iconName: isFavoriteSeries(s) ? 'heart-fill' : 'heart', title: isFavoriteSeries(s) ? 'Tirar a série dos favoritos' : 'Guardar a série em Minha estante › Favoritos', onClick: () => toggleFavoriteSeries(s) }),
          hasOffline() ? busyButton('Baixar a série', { iconName: 'download', busyLabel: 'Pondo na fila…', title: 'Guarda todas as edições neste aparelho para ler sem internet' }, () => addOffline(s.works)) : null,
          onMobile() ? null : busyButton('Baixar a série', { iconName: 'download' }, async () => {
            if (onServer()) { await download(s.works); return; }
            const r = await api.dl.series(s.name);
            if (r?.error) toast('error', r.error); else toast('success', `${plural(r.queued, 'obra entrou', 'obras entraram')} na fila de downloads.`, { action: { label: 'Ver', run: () => go('downloads') } });
          }),
          !offDesktop() && s.works.some((w) => w.file && kindleFormat(w)) ? busyButton('Enviar a série ao Kindle', { iconName: 'send', title: 'Manda por email as que ainda não foram' }, () => sendToKindle([], { series: s.name })) : null,
          h('div.hero-progress', { style: { margin: '0 0 0 12px' } }, h('div.progress.signal', { style: { width: '180px' } }, h('div', { style: { width: `${s.count ? (done / s.count) * 100 : 0}%` } })), h('span.label', `${done} de ${s.count} lidas`))))),
    section('Edições', h('div.book-grid', s.works.map((w) => bookCard(w)))));
}

// ── Página da obra ───────────────────────────────────────────────────────

function metaRows(w) {
  return [
    ['Série', w.series ? h('a', { onclick: () => go('seriesDetail', { name: w.series }) }, w.series) : ''],
    ['Número', numberLabel(w)],
    ['Autor', (w.authors || []).length ? linkList(w.authors, 'person') : ''],
    ['Arte', (w.artists || []).length ? linkList(w.artists, 'person') : ''],
    ['Tradução', w.translators],
    ['Editora', w.publisher ? h('a', { onclick: () => filterBy('publisher', w.publisher) }, w.publisher) : ''],
    ['Ano', w.year ? `${w.month ? `${String(w.month).padStart(2, '0')}/` : ''}${w.year}` : ''],
    ['Gênero', w.category ? h('a', { onclick: () => filterBy('category', w.category) }, w.category) : ''],
    ['Idioma', langName(w.language)],
    ['Formato', `${FORMAT_NAME[w.format] || w.format}${w.pages ? ` · ${w.pages} pág.` : ''}${w.file ? ` · ${formatBytes(w.file.size)}` : ''}`],
    ['Também em', (w.alternates || []).map((a) => `${FORMAT_NAME[a.format] || a.format} · ${formatBytes(a.size)}`).join(' / ')],
    ['Kindle', kindleSentLabel(w)],
    ['ISBN', w.isbn],
    ['Título orig.', w.originalTitle],
    ['Registro', codes.get(w.id) || ''],
  ];
}

/** "Baixar" — e, se a obra tem outros formatos, um botão para cada (ex.: "Baixar CBR" e "PDF"). */
function downloadButtons(w) {
  if (!w.file) return [];
  const alts = w.alternates || [];
  if (!alts.length) return [button('Baixar', { size: 'large', iconName: 'download', onClick: () => download([w]) })];
  const short = (f) => (FORMAT_NAME[f] || f).split(' ')[0];
  return [h('div.dl-group',
    button(`Baixar ${short(w.format)}`, { size: 'large', iconName: 'download', title: `${formatBytes(w.file.size)}`, onClick: () => download([w]) }),
    alts.map((a) => button(short(a.format), { size: 'large', title: `Baixar em ${short(a.format)} (${formatBytes(a.size)})`, onClick: () => download([w], a.format) })))];
}

// ── Kindle ───────────────────────────────────────────────────────────────

async function refreshKindle() {
  const r = await api.kindle.status();
  if (!r?.ok) return;
  S.kindle = { ...S.kindle, history: r.history, configError: r.configError, providers: r.providers, items: new Map(r.items.map((i) => [i.id, i])) };
}

/** O formato que vai para o Kindle (o mesmo critério do processo principal): EPUB; PDF só de livro. */
function kindleFormat(w) {
  const formats = [w.file ? w.format : null, ...(w.alternates || []).map((a) => a.format)].filter(Boolean);
  if (formats.includes('epub')) return 'epub';
  return w.kind === 'book' && formats.includes('pdf') ? 'pdf' : null;
}

const kindleBusy = (workId) => [...S.kindle.items.values()].find((i) => i.workId === workId && ['waiting', 'preparing', 'sending'].includes(i.stage));

async function sendToKindle(list, { series } = {}) {
  if (S.kindle.configError) {
    toast('info', `Configure o envio para o Kindle primeiro: ${S.kindle.configError}`, { action: { label: 'Configurar', run: () => go('settings', { section: 'kindle' }) } });
    return;
  }
  const r = series ? await api.kindle.series(series) : await api.kindle.send(list.map((w) => w.id));
  if (r?.error) { toast('error', r.error); return; }
  // Uma obra só: o próprio botão mostra o andamento
  if (r.queued && series) toast('info', `${plural(r.queued, 'obra indo', 'obras indo')} para o Kindle${r.already ? ` (${plural(r.already, 'já tinha ido', 'já tinham ido')})` : ''}…`);
  else if (series && !r.queued) toast('info', r.already ? 'Todas as obras desta série já foram para o Kindle.' : 'Nenhuma obra desta série pode ir para o Kindle (só EPUB e livros em PDF).');
  for (const s of r.skipped || []) toast('warn', `${s.title}: ${s.reason}`);
}

/** Botão da página da obra (só aparece para o que o Kindle recebe). */
function kindleButton(w) {
  const fmt = kindleFormat(w);
  if (!fmt || !w.file) return null;
  const busy = kindleBusy(w.id);
  if (busy) return kindleProgress(busy);
  const sent = S.kindle.history[w.id];
  return button(sent ? 'Enviar de novo ao Kindle' : 'Enviar ao Kindle', { size: 'large', iconName: 'send', title: `Manda o ${FORMAT_NAME[fmt]} por email para o seu Kindle`, onClick: () => sendToKindle([w]) });
}

const KINDLE_STAGE = { waiting: 'Na fila para o Kindle', preparing: 'Baixando do canal para enviar', sending: 'Enviando ao Kindle por email' };

/** Andamento de um envio: etapa, barra, quanto já foi e o tempo que falta. Atualizado no lugar (paintKindleProgress). */
function kindleProgress(item) {
  const el = h('div.kindle-progress', { dataset: { kindleWork: item.workId } },
    icon('send'),
    h('div.grow', h('div.kp-label'), h('div.progress.signal', h('div')), h('div.small.faint.kp-detail')));
  fillKindleProgress(el, item);
  return el;
}

function fillKindleProgress(el, i) {
  const total = i.total || i.size || 0;
  const done = Math.min(i.done || 0, total);
  const frac = total ? done / total : 0;
  el.querySelector('.kp-label').textContent = KINDLE_STAGE[i.stage] || 'Enviando ao Kindle';
  el.querySelector('.progress > div').style.width = `${i.stage === 'waiting' ? 0 : Math.round(frac * 100)}%`;
  const eta = formatEta(i.eta);
  el.querySelector('.kp-detail').textContent = i.stage === 'waiting'
    ? `${formatBytes(total)} · começa assim que o envio anterior terminar`
    : i.stage === 'sending' && total && done >= total
      ? 'Finalizando: o servidor de email está confirmando o envio…'
      : [total ? `${formatBytes(done)} de ${formatBytes(total)}` : '', eta ? `${eta} restante${/^cerca/.test(eta) ? 's' : ''}` : (done ? 'calculando o tempo…' : '')].filter(Boolean).join(' · ');
}

/** Atualiza a barra sem redesenhar a página (os avisos chegam várias vezes por segundo). */
function paintKindleProgress(i) {
  const el = document.querySelector(`.kindle-progress[data-kindle-work="${CSS.escape(i.workId)}"]`);
  if (!el) return false;
  fillKindleProgress(el, i);
  return true;
}

const kindleSentLabel = (w) => { const s = S.kindle.history[w.id]; return s ? `Enviada em ${new Date(s.at).toLocaleDateString('pt-BR')} (${FORMAT_NAME[s.format] || s.format})` : ''; };

function linkList(names, key) {
  return names.flatMap((n, i) => [i ? ', ' : null, h('a', { onclick: () => filterBy(key, n) }, n)]);
}

function filterBy(key, value) {
  S.query = '';
  S.filters = { kind: '', category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [], [key]: value };
  go('library', {});
}

function workView() {
  const w = workById(S.view.params.id);
  if (!w) return emptyState('book', 'Obra não encontrada', 'Ela pode ter sido removida do acervo no Admin.', button('Voltar', { onClick: back }));
  const p = progressOf(w);
  const st = readingState(p);
  const same = w.series ? findSeries(works(), w.series)?.works.filter((x) => x.id !== w.id) || [] : [];
  const author = (w.authors || [])[0];
  const byAuthor = author ? works().filter((x) => x.id !== w.id && (x.authors || []).some((a) => normalize(a) === normalize(author)) && normalize(x.series) !== normalize(w.series)).slice(0, 12) : [];
  const pct = Math.round((p?.fraction || 0) * 100);
  const facts = metaRows(w).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length));
  return h('div.page.work-page',
    h('button.link-btn.back-link', { onclick: back }, icon('arrow-left'), 'Voltar'),
    h('div.work-wrap',
      h('div', h('div.cover-wrap', { style: { position: 'relative' } }, coverEl(w, imageUrl(w.cover), { cls: 'lifted', lazy: false }),
        st === 'reading' ? h('div.cover-progress', h('div', { style: { width: `${pct}%` } })) : null,
        st === 'finished' ? h('span.cover-done', icon('check')) : null),
        coverTools(w)),
      h('div', { style: { minWidth: 0 } },
        h('div.row.wrap', { style: { gap: '6px' } }, h('span.chip.active', `${KIND_LABEL[w.kind]} · ${(FORMAT_NAME[w.format] || w.format).split(' ')[0]}`), w.category ? h('span.chip', w.category) : null, w.language ? h('span.chip', langName(w.language)) : null, w.mine ? h('span.chip', { title: 'Você adicionou esta obra; ela fica num canal privado seu' }, icon('bookmark'), 'Minha estante') : null, w.friend ? h('span.chip', { title: 'Esta obra é de uma estante que compartilharam com você. Só quem compartilhou pode mudá-la.' }, icon('user'), w.friend.label) : null, statusBadge(w), hasOffline() && isOffline(w.id) ? h('span.badge.ok', { title: 'Baixada: abre sem internet' }, icon('download'), 'No aparelho') : S.cached.has(w.id) ? h('span.badge.outline', `Neste ${device()}`) : null),
        h('div.work-title', displayTitle(w)),
        h('div.hero-sub', { style: { fontSize: '16px' } }, [w.series && numberLabel(w) && !displayTitle(w).startsWith(w.series) ? `${w.series} ${numberLabel(w)}` : '', (w.authors || []).join(', '), w.year, w.publisher].filter(Boolean).join(' · ')),
        w.description ? h('div.prose.selectable', { style: { maxWidth: '780px', margin: '18px 0 20px', fontSize: '15px', color: 'var(--text-2)' } }, w.description.split(/\n{2,}/).map((t) => h('p', t))) : h('p.faint', { style: { margin: '18px 0' } }, 'Sem descrição.'),
        h('div.row.wrap', { style: { gap: '10px' } },
          w.file ? button(st === 'reading' ? (p?.pages ? `Continuar · pág. ${(p.page ?? 0) + 1}` : `Continuar${p?.label ? ` · ${p.label}` : ''}`) : st === 'finished' ? 'Ler de novo' : 'Ler', { kind: 'primary', size: 'large', iconName: 'book-open', onClick: () => read(w) }) : pendingBadge(w),
          ...(onMobile() || fromShelf(w) ? [] : downloadButtons(w)),
          offDesktop() || fromShelf(w) ? null : kindleButton(w),
          button(isFavorite(w) ? 'Nos favoritos' : 'Favoritar', { size: 'large', iconName: isFavorite(w) ? 'heart-fill' : 'heart', title: isFavorite(w) ? 'Tirar dos favoritos' : 'Guardar em Minha estante › Favoritos', onClick: () => toggleFavorite(w) }),
          button(st === 'finished' ? 'Marcar como não lida' : 'Marcar como lida', { size: 'large', iconName: st === 'finished' ? 'x' : 'check', onClick: () => toggleFinished(w) }),
          ...offlineControls(w),
          w.mine ? button('Editar ficha', { size: 'large', iconName: 'edit', onClick: () => editShelfWork(w) }) : null,
          w.mine && hasClaude() ? busyButton('Pesquisar com o Claude', { size: 'large', iconName: 'sparkles', busyLabel: 'Abrindo…', title: 'O Claude pesquisa esta obra na internet, preenche a ficha e procura a capa. No fim você revê o que mudou e escolhe a capa.' }, () => searchWorkWithClaude(w)) : null,
          w.mine ? busyButton('Remover da minha estante', { size: 'large', kind: 'ghost danger', iconName: 'trash', busyLabel: 'Removendo…' }, () => removeFromShelf(w)) : null),
        st === 'reading' ? h('div.hero-progress', { style: { marginTop: '18px' } }, h('div.progress.signal', h('div', { style: { width: `${pct}%` } })), h('span.label', `${pct}%${p.pages ? ` · página ${(p.page ?? 0) + 1} de ${p.pages}` : ''} · ${relativeTime(p.updatedAt)}`)) : null,
        h('dl.facts', facts.map(([k, v]) => h('div', h('dt', k), h('dd', Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(', ') : v)))),
        (w.tags || []).length ? h('div.row.wrap', { style: { gap: '6px', marginTop: '6px' } }, w.tags.map((t) => h('button.chip', { onclick: () => { S.filters = { ...S.filters, tags: [t] }; go('library', {}); } }, `#${t}`))) : null,
        (w.links || []).length ? h('div.row.wrap', { style: { gap: '12px', marginTop: '10px' } }, w.links.map((u) => h('a.small', { href: u }, u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60)))) : null)),
    same.length ? section(`Na mesma série · ${w.series}`, h('div.shelf.small', same.slice(0, 20).map((x) => bookCard(x))), viewAll('Ver a série', () => go('seriesDetail', { name: w.series }))) : null,
    byAuthor.length ? section(`Mais de ${author}`, h('div.shelf.small', byAuthor.map((x) => bookCard(x)))) : null);
}

// ── Lendo ────────────────────────────────────────────────────────────────

function readingView() {
  const tab = S.view.params.tab || 'reading';
  const lists = {
    reading: continueReading(shownCatalog(), S.progress, 500).map((x) => x.work),
    favorites: works().filter(isFavorite).sort((a, b) => (S.favorites[b.id].updatedAt || 0) - (S.favorites[a.id].updatedAt || 0)),
    finished: works().filter((w) => readingState(S.progress[w.id]) === 'finished').sort((a, b) => (S.progress[b.id].updatedAt || 0) - (S.progress[a.id].updatedAt || 0)),
    next: nextUp(shownCatalog(), S.progress, 100).map((x) => x.work),
  };
  const favAt = (key) => S.favorites[key]?.updatedAt || 0;
  const favSeries = seriesList(works()).filter(isFavoriteSeries).sort((a, b) => favAt(seriesFavKey(b.key)) - favAt(seriesFavKey(a.key)));
  const count = (k) => lists[k].length + (k === 'favorites' ? favSeries.length : 0);
  const labels = { reading: 'Lendo agora', favorites: 'Favoritos', finished: 'Lidas', next: 'Próximas da série' };
  if (hasShelf()) { lists.mine = shelfWorks(); labels.mine = 'Minhas obras'; }
  if (hasFriends()) { lists.friends = friendWorks(); labels.friends = 'De amigos'; }
  if (hasOffline()) { lists.device = (S.offline.items || []).filter((i) => workById(i.workId)); labels.device = 'No aparelho'; }
  if (hasRequests()) { lists.requests = openRequests(); labels.requests = 'Pedidos'; }
  const list = lists[tab] || [];
  return h('div.page',
    h('div.page-head', h('h1', 'Minha estante'), h('span.spacer'),
      h('div.segmented', Object.keys(labels).map((k) => h(`button${tab === k ? '.active' : ''}`, { onclick: () => go('reading', { tab: k }, { push: false }) }, `${labels[k]} (${count(k)})`)))),
    tab === 'mine' ? shelfPanel() : tab === 'friends' ? friendsPanel() : tab === 'device' ? offlinePanel() : tab === 'requests' ? requestsPanel() : tab === 'favorites' && favSeries.length ? favoritesPanel(list, favSeries) : list.length ? bookGrid(list) : emptyState(tab === 'favorites' ? 'heart' : 'bookmark', { reading: 'Nenhuma leitura em andamento', favorites: 'Nenhum favorito ainda', finished: 'Nada lido ainda', next: 'Nenhuma próxima por enquanto' }[tab],
      { reading: 'Abra qualquer obra: o progresso é salvo sozinho, página por página.', favorites: `Abra uma obra ou uma série e use "Favoritar": ela fica guardada aqui.${hasHover() ? ' Ou passe o mouse sobre a capa e use o coração.' : ' Ou toque no coração da capa.'}`, finished: 'As obras terminadas aparecem aqui (ou use "Marcar como lida").', next: 'Termine uma obra de uma série e a seguinte aparece aqui.' }[tab]));
}

/** Favoritos com séries: as séries primeiro e as obras soltas depois, cada grupo com o seu título. */
function favoritesPanel(list, series) {
  const grid = h('div.series-grid', series.map(seriesCard));
  if (!list.length) return grid;
  return h('div.col', { style: { gap: '28px' } }, section(`Séries · ${series.length}`, grid), section(`Obras · ${list.length}`, bookGrid(list)));
}

// ── Pedidos: pedir a quem cuida do acervo uma obra que não está nele ──────
// No desktop e no Android o pedido vai por mensagem do Telegram; no servidor, fica na biblioteca.
// As telas são as mesmas: procurar, escolher, acompanhar em Minha estante › Pedidos.

const hasRequests = () => !!api.requests && !!S.requests.enabled;
const openRequests = () => (S.requests.list || []).filter((r) => !r.arrived);

function requestThumb(r) {
  return h('div.dl-cover', r.thumb ? h('img', { src: r.thumb, alt: '', style: { width: '42px', display: 'block' } }) : icon(r.kind === 'comic' ? 'comic' : r.kind === 'magazine' ? 'newspaper' : 'book'));
}

function requestRow(r) {
  const w = r.arrived ? workById(r.arrived.workId) : null;
  return h('div.dl-row',
    requestThumb(r),
    h('div.grow.col', { style: { gap: '3px', minWidth: 0 } },
      h('div.row', h('div.dl-title.ellipsis.grow', r.title), h('span.badge.' + (r.arrived ? 'ok' : 'signal'), r.arrived ? 'Chegou' : 'Pedido')),
      h('div.small.faint.ellipsis', [r.author, REQUEST_KIND_LABEL[r.kind], r.year, 'pedido ' + relativeTime(r.at)].filter(Boolean).join(' · '))),
    h('div.row', { style: { gap: '4px' } },
      w ? button('Abrir', { size: 'small', kind: 'primary', iconName: 'book-open', onClick: () => go('work', { id: w.id }) }) : null,
      busyButton('', { kind: 'ghost', size: 'small', iconName: 'x', title: r.arrived ? 'Tirar da lista' : 'Cancelar o pedido' }, async () => {
        if (!r.arrived && !(await confirmDialog({ title: 'Cancelar o pedido?', message: '"' + r.title + '" sai dos seus pedidos e quem cuida do acervo deixa de vê-lo.', confirmLabel: 'Cancelar o pedido', cancelLabel: 'Voltar', danger: true }))) return;
        const st = await api.requests.cancel(r.key);
        if (!st?.ok) { toast('error', st?.error || 'Não foi possível cancelar o pedido.'); return; }
        applyRequests(st);
      })));
}

/**
 * A ilustração da chamada dos pedidos: uma prateleira com um lugar vago (o livro que falta) e o
 * balão da marca do Alexandria em cima dele. Traço e cores do tema, como a marca do app.
 */
function requestArt() {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 200 124');
  el.setAttribute('class', 'ask-art');
  el.setAttribute('aria-hidden', 'true');
  const ink = 'var(--text)';
  const paper = 'var(--surface)';
  const soft = 'var(--surface-2)';
  const line = 'var(--text-3)';
  const sig = 'var(--signal)';
  el.innerHTML = [
    // prateleira
    '<path d="M4 113h192" stroke="' + ink + '" stroke-width="2.4" stroke-linecap="round"/>',
    '<path d="M14 113v7M186 113v7" stroke="' + line + '" stroke-width="2" stroke-linecap="round"/>',
    // lombadas à esquerda
    '<rect x="14" y="40" width="24" height="72" rx="2" fill="' + soft + '" stroke="' + ink + '" stroke-width="2"/>',
    '<path d="M14 52h24M14 58h24" stroke="' + ink + '" stroke-width="2"/><rect x="20" y="82" width="12" height="16" rx="1" fill="none" stroke="' + line + '" stroke-width="1.6"/>',
    '<rect x="40" y="54" width="17" height="58" rx="2" fill="' + paper + '" stroke="' + ink + '" stroke-width="2"/><path d="M40 64h17" stroke="' + ink + '" stroke-width="2"/>',
    '<rect x="59" y="30" width="27" height="82" rx="2" fill="' + ink + '"/>',
    '<path d="M59 42h27M59 48h27" stroke="' + paper + '" stroke-width="2"/><circle cx="72.5" cy="80" r="6" fill="none" stroke="' + paper + '" stroke-width="2"/>',
    // o lugar vago: o livro que falta
    '<rect x="91" y="42" width="26" height="70" rx="2" fill="var(--signal-soft)" stroke="' + sig + '" stroke-width="2" stroke-dasharray="5 4"/>',
    // balão da marca, com o sinal de mais
    '<path d="M92 4h24a4 4 0 0 1 4 4v14a4 4 0 0 1-4 4h-7l-5 6v-6h-12a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z" fill="' + sig + '"/>',
    '<path d="M104 9.5v11M98.5 15h11" stroke="' + paper + '" stroke-width="2.4" stroke-linecap="round"/>',
    // lombadas à direita
    '<rect x="122" y="48" width="20" height="64" rx="2" fill="' + paper + '" stroke="' + ink + '" stroke-width="2"/><path d="M122 60h20M122 100h20" stroke="' + ink + '" stroke-width="2"/>',
    '<rect x="144" y="36" width="24" height="76" rx="2" fill="' + soft + '" stroke="' + ink + '" stroke-width="2"/><path d="M144 48h24" stroke="' + ink + '" stroke-width="2"/><path d="M150 62h12M150 68h8" stroke="' + line + '" stroke-width="1.6" stroke-linecap="round"/>',
    '<rect x="170" y="60" width="16" height="52" rx="2" fill="' + ink + '"/><path d="M170 70h16" stroke="' + paper + '" stroke-width="2"/>',
  ].join('');
  return el;
}

/**
 * A chamada do Início: a ilustração, o convite para pedir e, quando houver, os últimos pedidos
 * ao lado (em telas largas).
 */
function requestsHome() {
  if (!hasRequests()) return null;
  const list = [...(S.requests.list || [])].sort((a, b) => (b.at || 0) - (a.at || 0));
  const line = (r) => {
    const w = r.arrived ? workById(r.arrived.workId) : null;
    return h('button.ask-item', { type: 'button', title: w ? 'Abrir a obra' : 'Ver os pedidos', onclick: () => (w ? go('work', { id: w.id }) : go('reading', { tab: 'requests' })) },
      h('span.badge.' + (r.arrived ? 'ok' : 'signal'), r.arrived ? 'Chegou' : 'Pedido'), h('span.ellipsis', r.title));
  };
  return h('section.ask',
    requestArt(),
    h('div.ask-body',
      h('div.eyebrow', 'Pedidos'),
      h('div.ask-title', 'Não achou o que queria ler?'),
      h('div.ask-sub', 'Peça um livro, uma HQ ou uma revista a quem cuida do acervo. Quando a obra chegar, você é avisado aqui.')),
    // Em telas largas os botões ficam ao lado do texto; nas estreitas, embaixo dele (styles.css)
    h('div.ask-actions',
      button('Pedir uma obra', { kind: 'primary', iconName: 'plus', onClick: () => requestDialog() }),
      list.length ? button('Ver pedidos (' + list.length + ')', { iconName: 'inbox', onClick: () => go('reading', { tab: 'requests' }) }) : null),
    list.length ? h('div.ask-list', h('div.label', 'Seus pedidos'), list.slice(0, 3).map(line)) : null);
}

/** Minha estante › Pedidos. */
function requestsPanel() {
  const list = [...(S.requests.list || [])].sort((a, b) => (b.at || 0) - (a.at || 0));
  return h('div.col', { style: { gap: '18px' } },
    h('div.shelf-bar',
      h('p.muted', 'Peça um livro, uma HQ ou uma revista que não está no acervo. O pedido vai para quem cuida dele; quando a obra chegar, você é avisado aqui.'),
      button('Pedir uma obra', { kind: 'primary', iconName: 'plus', onClick: () => requestDialog() })),
    list.length ? h('div.dl-list', list.map(requestRow)) : h('div.empty-line', icon('inbox'), 'Nenhum pedido ainda.'));
}

/** Procurar e pedir: a pessoa digita, escolhe um resultado (ou pede pelo texto que digitou). */
function requestDialog(query = '') {
  const tabKind = { comic: 'comic', magazine: 'magazine' }[S.view.params?.kind ?? S.filters.kind] || 'book';
  let kind = tabKind;
  let seq = 0;
  let timer = null;
  return modal({
    title: 'Pedir uma obra', iconName: 'plus', wide: true,
    body: (close) => {
      const input = h('input.input', { type: 'search', placeholder: 'Título ou autor', value: query, maxLength: 120, autocomplete: 'off', spellcheck: false });
      const results = h('div.col', { style: { gap: '0' } });
      const kinds = h('div.segmented', { style: { alignSelf: 'flex-start' } }, Object.entries(REQUEST_KIND_LABEL).map(([k, label]) => h('button' + (k === kind ? '.active' : ''), { type: 'button', onclick: (e) => { kind = k; [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget)); } }, label)));
      const ask = async (pick, btn) => {
        const st = await api.requests.send({ ...pick, kind });
        if (!st?.ok) {
          if (st?.code === 'EXISTS' && st.workId && workById(st.workId)) { close(null); toast('info', st.error, { action: { label: 'Abrir', run: () => go('work', { id: st.workId }) } }); return; }
          toast('error', st?.error || 'Não foi possível mandar o pedido.');
          return;
        }
        applyRequests(st);
        close(null);
        toast('success', 'Pedido enviado: "' + pick.title + '".', { action: { label: 'Ver pedidos', run: () => go('reading', { tab: 'requests' }) } });
      };
      const row = (r) => h('div.dl-row', requestThumb({ ...r, kind }),
        h('div.grow.col', { style: { gap: '3px', minWidth: 0 } }, h('div.dl-title.ellipsis', r.title), h('div.small.faint.ellipsis', [r.author, r.year].filter(Boolean).join(' · ') || 'Sem autor informado')),
        busyButton('Pedir', { size: 'small', kind: 'primary', busyLabel: 'Enviando…' }, () => ask(r)));
      const typed = (q) => h('div.dl-row', h('div.dl-cover', icon('edit')),
        h('div.grow.col', { style: { gap: '3px', minWidth: 0 } }, h('div.dl-title.ellipsis', q), h('div.small.faint', 'Não está na lista? Peça pelo que você digitou.')),
        busyButton('Pedir assim', { size: 'small', busyLabel: 'Enviando…' }, () => ask({ title: q, author: '', year: null, thumb: '' })));
      const run = async () => {
        const q = input.value.replace(/\s+/g, ' ').trim();
        const mine = ++seq;
        if (q.length < 2) { clear(results, h('div.empty-line', icon('search'), 'Digite o título ou o autor.')); return; }
        clear(results, h('div.empty-line', icon('loader'), 'Procurando "' + q + '"…'), h('div.progress.signal.indeterminate', h('div')));
        const r = await api.requests.search(q);
        if (mine !== seq) return; // a pessoa já digitou outra coisa
        const list = r?.ok ? r.results || [] : [];
        clear(results,
          !r?.ok || r.error ? h('div.empty-line', icon('alert'), r?.error || 'A busca não respondeu.') : !list.length ? h('div.empty-line', icon('search'), 'Nada encontrado nas bases de livros com "' + q + '".') : null,
          h('div.dl-list', list.map(row), typed(q)));
      };
      input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 420); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); run(); } });
      setTimeout(() => { if (!onMobile()) input.focus(); run(); }, 40);
      return h('div.col', { style: { gap: '14px' } },
        h('p.muted', { style: { margin: 0 } }, 'Procure a obra e toque em "Pedir". O pedido vai para quem cuida do acervo.'),
        h('div.input-wrap', icon('search'), input), kinds, results);
    },
  });
}

/** O servidor (ou o núcleo do app) mandou a lista de pedidos: guarda, avisa o que chegou e repinta. */
/** O que as telas mostram dos pedidos (para não refazer a tela quando o aviso chega igual). */
const requestsShape = (r) => [r.enabled, r.to, (r.list || []).map((x) => `${x.key}:${x.title}:${x.arrived ? x.arrived.workId || 1 : 0}:${x.notified ? 1 : 0}:${x.error || ''}`).join(',')].join('|');

function applyRequests(st) {
  if (!st || !st.ok) return;
  const was = hasRequests();
  const before = requestsShape(S.requests);
  S.requests = { enabled: !!st.enabled, to: st.to || '', list: st.list || [] };
  // Chega de novo a cada conferência do acervo; igual ao que já está na tela, não há o que refazer
  if (requestsShape(S.requests) === before) return;
  const fresh = S.requests.list.filter((r) => r.arrived && !r.notified);
  if (fresh.length && !S.welcomeStep) {
    for (const r of fresh.slice(0, 3)) toast('success', 'Chegou o que você pediu: "' + (r.arrived.title || r.title) + '".', { timeout: 9000, action: workById(r.arrived.workId) ? { label: 'Abrir', run: () => go('work', { id: r.arrived.workId }) } : undefined });
    api.requests.notified(fresh.map((r) => r.key)).then((next) => { if (next?.ok) S.requests = { enabled: !!next.enabled, to: next.to || '', list: next.list || [] }; });
  }
  if (S.welcomeStep || isViewerOpen() || !root.querySelector('.content')) return;
  if (S.view.name === 'home' || (S.view.name === 'reading' && (S.view.params.tab === 'requests' || was !== hasRequests())) || (was !== hasRequests() && S.view.name === 'library')) renderContent({ keepTop: true });
}

// ── No aparelho: obras baixadas para ler sem internet (app de Android) ──

const hasOffline = () => !!api.offline;
const isOffline = (id) => (S.offline.items || []).some((i) => i.workId === id);
const offlineJob = (id) => (S.offline.queue || []).find((q) => q.workId === id) || null;
const OFFLINE_STAGE = { waiting: 'Na fila', downloading: 'Baixando', error: 'Falhou' };
const offlineDetail = (j) => (j.stage === 'error' ? j.error || 'Não foi possível baixar.' : j.stage === 'downloading' && j.total ? Math.round((j.done / j.total) * 100) + '% de ' + formatBytes(j.total) : formatBytes(j.total || 0));

async function addOffline(list) {
  const ids = list.filter((w) => w?.file).map((w) => w.id);
  if (!ids.length) { toast('info', 'Nada para baixar.'); return; }
  const r = await api.offline.add(ids);
  if (r?.error) { toast('error', r.error); return; }
  if (!r.queued) { toast('info', ids.length === 1 ? 'Esta obra já está no aparelho ou na fila.' : 'Essas obras já estão no aparelho ou na fila.'); return; }
  toast('success', plural(r.queued, 'obra entrou', 'obras entraram') + ' na fila para baixar.', { action: { label: 'Acompanhar', run: () => go('reading', { tab: 'device' }) } });
}

async function removeOffline(list) {
  const r = await api.offline.remove(list.map((w) => w.id));
  if (r?.error) { toast('error', r.error); return; }
  toast('success', (list.length === 1 ? 'Removida do aparelho' : plural(list.length, 'obra removida', 'obras removidas') + ' do aparelho') + (r.freed ? ' (' + formatBytes(r.freed) + ' liberados)' : '') + '. Continua na sua biblioteca.');
}

/** Na página da obra: baixar, acompanhar o download ou tirar do aparelho. */
function offlineControls(w) {
  if (!hasOffline() || !w.file) return [];
  const j = offlineJob(w.id);
  if (j && j.stage === 'error') {
    return [button('Tentar baixar de novo', { size: 'large', iconName: 'refresh', title: j.error || '', onClick: () => addOffline([w]) }),
      button('Desistir', { size: 'large', kind: 'ghost', iconName: 'x', onClick: () => api.offline.cancel(w.id) })];
  }
  if (j) {
    const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
    return [h('div.kindle-progress', { dataset: { offlineWork: w.id } }, icon('download'),
      h('div.grow', h('div.kp-label', j.stage === 'waiting' ? 'Na fila para baixar' : 'Baixando para o aparelho'), h('div.progress.signal' + (j.stage === 'waiting' ? '.indeterminate' : ''), h('div', { style: { width: pct + '%' } })), h('div.small.faint.kp-detail', offlineDetail(j)))),
    button('Cancelar', { size: 'large', kind: 'ghost', iconName: 'x', onClick: () => api.offline.cancel(w.id) })];
  }
  if (isOffline(w.id)) return [busyButton('Remover do aparelho', { size: 'large', kind: 'ghost', iconName: 'trash', busyLabel: 'Removendo…', title: 'Apaga só a cópia deste aparelho. A obra continua na sua biblioteca e volta a abrir pela internet.' }, () => removeOffline([w]))];
  return [button('Baixar para ler offline', { size: 'large', iconName: 'download', title: 'Guarda a obra neste aparelho para ler sem internet', onClick: () => addOffline([w]) })];
}

function offlineJobRow(j) {
  const w = workById(j.workId);
  const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
  return h('div.dl-row.' + j.stage, { dataset: { offlineJob: j.workId } },
    h('div.dl-cover', w ? coverEl(w, imageUrl(w.cover), { label: false }) : icon('file')),
    h('div.grow.col', { style: { gap: '5px', minWidth: 0 } },
      h('div.row', h('div.dl-title.ellipsis.grow', w ? displayTitle(w) : j.title), h('span.badge.' + (j.stage === 'error' ? 'err' : 'signal'), OFFLINE_STAGE[j.stage] || j.stage)),
      j.stage === 'downloading' ? h('div.progress.signal', h('div', { style: { width: pct + '%' } })) : null,
      h('div.small.faint.ellipsis', offlineDetail(j))),
    h('div.row', { style: { gap: '4px' } },
      j.stage === 'error' && w ? button('', { kind: 'ghost', size: 'small', iconName: 'refresh', title: 'Tentar de novo', onClick: () => addOffline([w]) }) : null,
      button('', { kind: 'ghost', size: 'small', iconName: 'x', title: j.stage === 'error' ? 'Desistir' : 'Cancelar o download', onClick: () => api.offline.cancel(j.workId) })));
}

function offlineItemRow(item) {
  const w = workById(item.workId);
  if (!w) return null;
  return h('div.dl-row', { dataset: { offlineItem: w.id } },
    h('div.dl-cover', { style: { cursor: 'pointer' }, onclick: () => go('work', { id: w.id }) }, coverEl(w, imageUrl(w.cover), { label: false })),
    h('div.grow.col', { style: { gap: '3px', minWidth: 0, cursor: 'pointer' }, onclick: () => go('work', { id: w.id }) },
      h('div.dl-title.ellipsis', displayTitle(w)),
      h('div.small.faint.ellipsis', [bookSub(w), (FORMAT_NAME[w.format] || w.format).split(' ')[0], formatBytes(item.size)].filter(Boolean).join(' · '))),
    h('div.row', { style: { gap: '4px' } },
      button('Ler', { size: 'small', kind: 'primary', iconName: 'book-open', onClick: () => read(w) }),
      busyButton('', { kind: 'ghost', size: 'small', iconName: 'trash', title: 'Remover do aparelho (a obra continua na sua biblioteca)' }, () => removeOffline([w]))));
}

/** Minha estante › No aparelho: o que está baixando e o que já abre sem internet. */
function offlinePanel() {
  const items = (S.offline.items || []).filter((i) => workById(i.workId));
  const queue = S.offline.queue || [];
  return h('div.col', { style: { gap: '18px' } },
    h('div.shelf-bar',
      h('p.muted', items.length ? plural(items.length, 'obra baixada', 'obras baixadas') + ' neste aparelho, ' + formatBytes(S.offline.bytes || 0) + '. Abrem sem internet e ficam aqui até você remover.' : 'As obras que você baixar ficam neste aparelho e abrem sem internet, até você remover.'),
      items.length > 1 ? busyButton('Remover todas', { kind: 'ghost danger', iconName: 'trash', busyLabel: 'Removendo…' }, async () => {
        if (!(await confirmDialog({ title: 'Remover todas do aparelho?', message: 'As ' + items.length + ' obras baixadas saem deste aparelho (' + formatBytes(S.offline.bytes || 0) + '). Elas continuam na sua biblioteca e podem ser baixadas de novo.', confirmLabel: 'Remover', danger: true }))) return;
        const r = await api.offline.removeAll();
        if (r?.error) toast('error', r.error); else toast('success', 'Obras removidas do aparelho' + (r.freed ? ' (' + formatBytes(r.freed) + ' liberados)' : '') + '.');
      }) : null),
    queue.length ? section('Baixando', h('div.dl-list', queue.map(offlineJobRow))) : null,
    items.length ? section('Neste aparelho', h('div.dl-list', items.map(offlineItemRow)))
      : queue.length ? null : h('div.empty-line', icon('download'), 'Nada baixado ainda. Na página de uma obra, use "Baixar para ler offline"; na de uma série, "Baixar a série".'));
}

/** Atualiza só o andamento dos downloads (os avisos chegam várias vezes por segundo). */
function paintOffline() {
  for (const j of S.offline.queue || []) {
    const row = root.querySelector('[data-offline-job="' + CSS.escape(j.workId) + '"]');
    if (row) row.replaceWith(offlineJobRow(j));
    const box = root.querySelector('[data-offline-work="' + CSS.escape(j.workId) + '"]');
    if (box && j.stage === 'downloading') {
      box.querySelector('.progress').classList.remove('indeterminate');
      box.querySelector('.progress > div').style.width = (j.total ? Math.round((j.done / j.total) * 100) : 0) + '%';
      box.querySelector('.kp-label').textContent = 'Baixando para o aparelho';
      box.querySelector('.kp-detail').textContent = offlineDetail(j);
    }
  }
}

const offlineShape = (st) => (st.items || []).map((i) => i.workId).join(',') + '|' + (st.queue || []).map((q) => q.workId + ':' + q.stage).join(',');

// ── Estante pessoal (Minha estante › Minhas obras) ───────────────────────

const SHELF_STAGE = { waiting: 'Na fila', packing: 'Preparando', uploading: 'Enviando', error: 'Falhou', interrupted: 'Interrompido' };

function shelfJobRow(j) {
  const w = shelfWorks().find((x) => x.id === j.workId);
  const stopped = ['error', 'interrupted'].includes(j.stage);
  const pct = Math.round(j.percent || 0);
  return h(`div.dl-row.${j.stage}`, { dataset: { shelfJob: j.id } },
    h('div.dl-cover', w ? coverEl(w, imageUrl(w.cover), { label: false }) : icon('file')),
    h('div.grow.col', { style: { gap: '5px', minWidth: 0 } },
      h('div.row', h('div.dl-title.ellipsis.grow', j.label), h(`span.badge.${stopped ? 'err' : 'signal'}`, SHELF_STAGE[j.stage] || j.stage)),
      j.stage === 'uploading' ? h('div.progress.signal', h('div', { style: { width: `${pct}%` } })) : null,
      h('div.small.faint.ellipsis.sj-detail', stopped ? (j.error || 'O envio parou quando o app fechou.') : j.stage === 'uploading' ? `${pct}% de ${formatBytes(j.size)}` : formatBytes(j.size))),
    h('div.row', { style: { gap: '4px' } },
      stopped ? busyButton('', { kind: 'ghost', size: 'small', iconName: 'refresh', title: 'Tentar de novo' }, () => api.shelf.retryJob(j.id)) : null,
      // Desistir apaga do canal o que já subiu: o botão gira enquanto isso acontece
      stopped ? busyButton('', { kind: 'ghost', size: 'small', iconName: 'trash', title: 'Desistir desta obra' }, () => api.shelf.dismissJob(j.id))
        : busyButton('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Cancelar o envio' }, () => api.shelf.dismissJob(j.id))));
}

function shelfPanel() {
  const st = S.shelf;
  if (st.status === 'off') return emptyState('bookmark', 'Sua estante pessoal', 'Entre na conta do Telegram para guardar aqui as suas próprias HQs e livros.', button('Conta e canal', { iconName: 'settings', onClick: () => go('settings', { section: 'telegram' }) }));
  if (st.status === 'opening') return h('div.empty', h('div.empty-icon', icon('loader', 'spin')), h('h2', 'Abrindo a sua estante…'));
  if (st.status === 'error') return emptyState('x-circle', 'A sua estante não abriu', st.error || 'Erro desconhecido.', busyButton('Tentar de novo', { kind: 'primary', iconName: 'refresh' }, () => api.shelf.open()));
  if (st.status === 'none') {
    return emptyState('bookmark', 'Sua estante pessoal',
      `Coloque aqui as suas próprias HQs e livros para ler neste ${device()} e em qualquer outro em que você entrar com a mesma conta. O Alexandria cria um canal privado seu no Telegram para guardá-los: só você vê (a não ser que você compartilhe a estante com alguém), e o acervo não muda.`,
      busyButton('Criar minha estante', { kind: 'primary', iconName: 'plus', busyLabel: 'Criando…' }, async () => {
        const r = await api.shelf.create();
        if (r?.error) toast('error', r.error); else toast('success', 'Estante criada. Agora é só adicionar as suas obras.');
      }));
  }
  const works = shelfWorks();
  const jobs = st.jobs || [];
  return h('div.col.shelf-drop', { style: { gap: '18px' } },
    h('div.shelf-bar',
      h('p.muted.grow', works.length ? `${plural(works.length, 'obra sua', 'obras suas')} num canal privado do Telegram, que só você vê e quem você convidar em "Compartilhar". Também ${works.length === 1 ? 'aparece' : 'aparecem'} em HQs, Livros e Revistas.${canDropOnShelf() ? ' Para adicionar várias de uma vez, arraste arquivos ou pastas para esta tela.' : ''}` : `Suas HQs e livros ficam num canal privado do Telegram, que só você vê e quem você convidar em "Compartilhar", e aparecem em todo aparelho em que você entrar com a mesma conta.${canDropOnShelf() ? ' Arraste arquivos ou pastas para esta tela, ou use o botão.' : ''}`),
      h('div.row.shelf-acts',
        hasFriends() && api.shelf.share ? busyButton('Compartilhar', { iconName: 'send', busyLabel: 'Preparando o link…', title: 'Gera um link para um amigo ver a sua estante inteira no Alexandria dele' }, () => shareShelf()) : null,
        busyButton('Adicionar obra', { kind: 'primary', iconName: 'plus', busyLabel: 'Abrindo…' }, () => addToShelf()))),
    jobs.length ? section('Enviando', h('div.dl-list', jobs.map(shelfJobRow))) : null,
    claudePanel(works),
    works.length ? mineBody(works) : h('div.empty-line', icon('bookmark'), 'Nenhuma obra sua ainda. Use "Adicionar obra" e escolha um arquivo CBZ, CBR, PDF, EPUB…'));
}

// ── Compartilhar a estante e as estantes de amigos ───────────────────────

/** Copia um texto (o link de convite). No Android e no desktop; se o sistema negar, a pessoa copia à mão. */
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* sem permissão: tenta do jeito antigo */ }
  const ta = h('textarea', { value: text, style: { position: 'fixed', opacity: 0 } });
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

/**
 * "Compartilhar" em Minhas obras: o link de convite da estante, quem já entrou por ele e como
 * tirar o acesso. Quem entra só lê: vê a estante inteira no Alexandria dele, como "Estante de …".
 */
async function shareShelf() {
  const r = await api.shelf.share();
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível preparar o link. Confira a conexão com o Telegram.'); return; }
  let link = r.link;
  let members = r.members || [];
  // Sem esperar a janela fechar: o botão "Compartilhar" volta ao normal assim que ela abre
  modal({
    title: 'Compartilhar minha estante', iconName: 'send', wide: true,
    body: (close) => {
      const input = h('input.input.mono', { type: 'text', readOnly: true, value: link, 'aria-label': 'Link de convite da sua estante', onfocus: (e) => e.target.select() });
      const people = h('div.col', { style: { gap: '8px' } });
      const paintPeople = () => clear(people,
        h('div.label', members.length ? `Quem vê a sua estante (${members.length})` : 'Quem vê a sua estante'),
        members.length ? h('div.dl-list', members.map((m) => h('div.dl-row', { dataset: { member: m.id } },
          h('div.dl-cover', icon('user')),
          h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, h('div.dl-title.ellipsis', m.name), m.username ? h('div.small.faint.ellipsis', `@${m.username}`) : null),
          busyButton('Tirar o acesso', { kind: 'ghost danger', size: 'small', iconName: 'x', busyLabel: 'Tirando…' }, async () => {
            if (!(await confirmDialog({ title: `Tirar o acesso de ${m.name}?`, message: 'A sua estante some do Alexandria desta pessoa e ela não volta a entrar pelo link. As suas obras continuam como estão.', confirmLabel: 'Tirar o acesso', danger: true }))) return;
            const x = await api.shelf.shareRemove(m.id);
            if (!x?.ok) { toast('error', x?.error || 'Não foi possível tirar o acesso.'); return; }
            members = x.members || [];
            paintPeople();
            toast('success', `${m.name} não vê mais a sua estante.`);
          }))))
          : h('div.empty-line', icon('user'), 'Ninguém além de você, por enquanto. Quem colar o link no Alexandria aparece aqui.'));
      paintPeople();
      return h('div.col', { style: { gap: '16px' } },
        h('p.muted', { style: { margin: 0 } }, 'Mande este link para quem você quer que veja a sua estante. A pessoa abre o Alexandria dela, vai em Minha estante › De amigos e cola o link. Ela vê todas as suas obras e as que você adicionar depois, só para ler: não muda nem apaga nada.'),
        h('div.row.share-link', { style: { gap: '8px' } }, h('div.grow', input),
          button('Copiar', { kind: 'primary', iconName: 'copy', onClick: async () => { if (await copyText(link)) toast('success', 'Link copiado. Agora é só mandar para o seu amigo.'); else { input.focus(); input.select(); toast('info', 'Selecione o link e copie.'); } } })),
        people,
        h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } },
          busyButton('Atualizar a lista', { size: 'small', kind: 'ghost', iconName: 'refresh', busyLabel: 'Conferindo…' }, async () => {
            const x = await api.shelf.shareMembers();
            if (!x?.ok) { toast('error', x?.error || 'Não foi possível conferir quem entrou.'); return; }
            members = x.members || [];
            paintPeople();
          }),
          busyButton('Desativar o link', { size: 'small', kind: 'ghost danger', iconName: 'link', busyLabel: 'Desativando…', title: 'Ninguém mais entra por este link' }, async () => {
            if (!(await confirmDialog({ title: 'Desativar o link?', message: members.length ? 'Ninguém mais entra por este link. Quem já entrou continua vendo a sua estante até você tirar o acesso de cada um. Para compartilhar de novo, o app gera outro link.' : 'Ninguém mais entra por este link. Para compartilhar de novo, o app gera outro link.', confirmLabel: 'Desativar', danger: true }))) return;
            const x = await api.shelf.shareStop(link);
            if (!x?.ok) { toast('error', x?.error || 'Não foi possível desativar o link.'); return; }
            toast('success', 'Link desativado.');
            close(null);
          })));
    },
    actions: [{ label: 'Fechar', kind: 'primary', value: null }],
  });
}

/** "Adicionar a estante de um amigo": cola o link que ele mandou. */
async function addFriendShelf() {
  await modal({
    title: 'Adicionar a estante de um amigo', iconName: 'user',
    body: (close) => {
      const input = h('input.input', { type: 'text', placeholder: 'https://t.me/+…', spellcheck: false, autocomplete: 'off', 'aria-label': 'Link de convite' });
      const error = h('div.small.field-error', { role: 'alert' });
      const add = busyButton('Adicionar', { kind: 'primary', iconName: 'plus', busyLabel: 'Entrando na estante…' }, async () => {
        const link = input.value.trim();
        clear(error);
        if (!link) { error.textContent = 'Cole aqui o link que o seu amigo mandou.'; input.focus(); return; }
        const r = await api.friends.join(link);
        if (!r?.ok) { error.textContent = r?.error || 'Não foi possível adicionar a estante.'; input.focus(); return; }
        toast('success', r.already ? `A ${r.label.replace(/^E/, 'e')} já estava aqui.` : `${r.label} adicionada: ${plural(r.works, 'obra', 'obras')} para ler.`);
        close(true);
      });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add.click(); } });
      input.addEventListener('input', () => clear(error));
      setTimeout(() => input.focus(), 60);
      return h('div.col', { style: { gap: '12px' } },
        h('p.muted', { style: { margin: 0 } }, 'Peça ao seu amigo o link que aparece em Minha estante › Minhas obras › Compartilhar, no Alexandria dele, e cole aqui. Você passa a ver as obras da estante dele, só para ler.'),
        h('div.field', h('label', 'Link de convite'), input, error),
        h('div.row', { style: { justifyContent: 'flex-end', gap: '8px' } }, button('Cancelar', { onClick: () => close(null) }), add));
    },
    actions: [],
  });
}

async function leaveFriendShelf(s) {
  if (!(await confirmDialog({ title: `Sair da ${s.label.replace(/^E/, 'e')}?`, message: `As ${plural(s.count, 'obra', 'obras')} dela somem do seu Alexandria, neste e nos outros aparelhos. Para ver de novo, peça o link outra vez.`, confirmLabel: 'Sair da estante', danger: true }))) return;
  const r = await api.friends.leave(s.id);
  if (!r?.ok) toast('error', r?.error || 'Não foi possível sair da estante.'); else toast('success', `Você saiu da ${s.label.replace(/^E/, 'e')}.`);
}

/** Minha estante › De amigos: uma seção por estante compartilhada com esta conta. */
function friendsPanel() {
  const st = S.friends;
  const addButton = () => button('Adicionar a estante de um amigo', { kind: 'primary', iconName: 'plus', onClick: () => addFriendShelf() });
  if (S.tg?.state !== 'ready' && !st.shelves.length) return emptyState('user', 'Estantes de amigos', 'Entre na conta do Telegram para ver as estantes que compartilharam com você.', button('Conta e canal', { iconName: 'settings', onClick: () => go('settings', { section: 'telegram' }) }));
  if (st.status === 'loading' && !st.shelves.length) return h('div.empty', h('div.empty-icon', icon('loader', 'spin')), h('h2', 'Procurando as estantes de amigos…'));
  if (!st.shelves.length) {
    return emptyState('user', 'Estantes de amigos',
      'Quem tem uma estante no Alexandria pode compartilhá-la com você por um link. Cole o link aqui e as obras dela aparecem para ler, junto das suas.' + (st.error ? ` (Agora não deu para conferir: ${st.error})` : ''),
      addButton());
  }
  const byShelf = new Map(st.shelves.map((s) => [s.id, []]));
  for (const w of friendWorks()) byShelf.get(w.friend.id)?.push(w);
  return h('div.col', { style: { gap: '18px' } },
    h('div.shelf-bar',
      h('p.muted.grow', `${plural(st.shelves.length, 'estante compartilhada', 'estantes compartilhadas')} com você. As obras também aparecem em HQs, Livros e Revistas. Você só lê: quem cuida de cada estante é o dono dela.`),
      h('div.row.shelf-acts',
        busyButton('', { kind: 'ghost', iconName: 'refresh', title: 'Conferir se chegou obra nova', busyLabel: '' }, async () => { const r = await api.friends.refresh(); if (r?.error) toast('error', r.error); }),
        addButton())),
    st.error ? banner('warn', 'Não deu para conferir as estantes agora', `${st.error} O que aparece abaixo é o que já estava guardado.`) : null,
    st.shelves.map((s) => {
      const list = byShelf.get(s.id) || [];
      return section(`${s.label} (${list.length})`,
        s.status === 'opening' ? h('div.empty-line', icon('loader', 'spin'), 'Abrindo a estante…')
          : s.status === 'error' ? h('div.empty-line', icon('alert'), `Esta estante não abriu: ${s.error || 'erro desconhecido'}`)
            : list.length ? bookGrid(list)
              : h('div.empty-line', icon('bookmark'), 'Esta estante ainda não tem obras. O que o dono adicionar aparece aqui.'),
        busyButton('Sair', { kind: 'ghost', size: 'small', iconName: 'log-out', busyLabel: 'Saindo…', title: 'Tira esta estante do seu Alexandria' }, () => leaveFriendShelf(s)));
    }));
}

/** O que muda o desenho das estantes de amigos. */
const friendsShape = (st) => [st.status, st.error, (st.shelves || []).map((s) => `${s.id}:${s.label}:${s.status}:${s.error || ''}`).join(','), (st.works || []).map((w) => `${w.id}:${w.updatedAt}:${w.cover?.messageId || 0}`).join(',')].join('|');

/** Atualiza só o andamento dos envios (os avisos chegam várias vezes por segundo). */
function paintShelfJobs() {
  for (const j of S.shelf.jobs || []) {
    const row = root.querySelector(`[data-shelf-job="${CSS.escape(j.id)}"]`);
    if (row) row.replaceWith(shelfJobRow(j));
    const badge = root.querySelector(`[data-shelf-badge="${CSS.escape(j.workId || '')}"]`);
    if (badge && j.stage === 'uploading') badge.textContent = `Enviando · ${Math.round(j.percent || 0)}%`;
  }
}

/** O que muda o desenho da tela (o resto é só andamento). */
const shelfShape = (st) => [st.status, st.error, (st.works || []).map((w) => `${w.id}:${w.file ? 1 : 0}:${w.updatedAt}:${w.cover?.messageId || 0}`).join(','), (st.jobs || []).map((j) => `${j.id}:${j.stage}`).join(',')].join('|');

const blobToBase64 = (blob) => new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] || ''); r.onerror = reject; r.readAsDataURL(blob); });

/** Deixa a capa no tamanho de envio (JPEG, até 1400 px). Para PDF, desenha a primeira página. */
async function shelfCover(draft) {
  let source = null;
  let pages = 0;
  let w = 0;
  let hh = 0;
  if (draft.coverUrl) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = draft.coverUrl;
    await img.decode();
    source = img; w = img.naturalWidth; hh = img.naturalHeight;
  } else if (draft.fileUrl) {
    const r = await pdfFirstPage(draft.fileUrl, api);
    source = r.canvas; pages = r.pages; w = r.canvas.width; hh = r.canvas.height;
  }
  if (!source || !w || !hh) return { pages };
  const k = Math.min(1, 1400 / Math.max(w, hh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * k));
  canvas.height = Math.max(1, Math.round(hh * k));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // capas com transparência
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86));
  if (!blob) return { pages };
  return { pages, data: await blobToBase64(blob), width: canvas.width, height: canvas.height, preview: URL.createObjectURL(blob) };
}

/** A ficha da obra antes de enviar. Devolve os dados conferidos, ou null se a pessoa desistiu. */
function shelfDraftDialog(draft, cover) {
  const pages = draft.pages || cover.pages || 0;
  const fmt = FORMAT_NAME[draft.format] || draft.format;
  return shelfFicha({
    title: 'Adicionar à minha estante', iconName: 'plus', confirmLabel: 'Enviar para a minha estante', confirmIcon: 'upload',
    meta: { ...draft.meta, title: draft.meta?.title || draft.name.replace(/\.[^.]+$/, '') },
    info: [draft.name, fmt, pages ? pages + ' pág.' : '', formatBytes(draft.size)].filter(Boolean).join(' · '),
    picture: h('div.cover.lifted', cover.preview ? h('img.ready', { src: cover.preview, alt: 'Capa' }) : h('div.ph', h('span', fmt.split(' ')[0]), h('span.t', 'Sem capa'), h('span', ''))),
    // O aviso de "sem capa" do importador fala de escolher uma imagem, o que aqui não existe
    notes: (draft.notes || []).filter((n) => !/^Sem capa/i.test(n)),
  });
}

/** A ficha (título, tipo, série, número, autor e ano), ao adicionar uma obra ou ao editar uma da estante. */
function shelfFicha({ title: heading, iconName, confirmLabel, confirmIcon, meta, info, picture, notes = [] }) {
  const m = { ...meta };
  let kind = m.kind || 'comic';
  const input = (value, attrs = {}) => h('input.input', { type: 'text', value: value ?? '', autocomplete: 'off', ...attrs });
  const title = input(m.title, { maxlength: 300 });
  const series = input(m.series, { maxlength: 200, placeholder: 'se fizer parte de uma' });
  const number = input(m.number, { maxlength: 24, placeholder: 'ex.: 12' });
  const authors = input((m.authors || []).join(', '), { placeholder: 'separados por vírgula' });
  const year = input(m.year ?? '', { inputmode: 'numeric', maxlength: 4 });
  const kindSeg = h('div.segmented', Object.entries(KIND_LABEL).map(([k, label]) => h('button' + (kind === k ? '.active' : ''), { type: 'button', onclick: (e) => { kind = k; [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget)); } }, label)));
  const err = h('div.error-text');
  const field = (label, el, wide) => h('div.field' + (wide ? '.wide' : ''), h('label', label), el);
  return modal({
    title: heading, iconName, wide: true, dismissValue: null,
    body: (close) => {
      const send = button(confirmLabel, { kind: 'primary', iconName: confirmIcon, onClick: () => {
        const t = title.value.trim();
        const y = year.value.trim();
        if (!t) { err.textContent = 'Dê um título à obra.'; title.focus(); return; }
        if (y && !(Number(y) >= 1450 && Number(y) <= 2100)) { err.textContent = 'O ano tem quatro números (ex.: 1987). Pode ficar em branco.'; year.focus(); return; }
        close({ title: t, kind, series: series.value.trim(), number: number.value.trim(), authors: authors.value.split(',').map((x) => x.trim()).filter(Boolean), year: y ? Number(y) : null });
      } });
      title.addEventListener('keydown', (e) => { if (e.key === 'Enter') send.click(); });
      return h('div.col', { style: { gap: '16px' } },
        h('div.shelf-add',
          picture,
          h('div.col', { style: { gap: '14px', minWidth: 0 } },
            h('div.small.faint.ellipsis', { title: info }, info),
            h('div.shelf-fields',
              field('Título', title, true),
              field('Tipo', kindSeg, true),
              field('Série', series), field('Número', number),
              field('Autor', authors), field('Ano', year)),
            notes.map((n) => h('div.small.muted', n)),
            err)),
        h('div.row', { style: { justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' } }, button('Cancelar', { onClick: () => close(null) }), send));
    },
    // No celular o foco abriria o teclado por cima do botão de enviar
    onOpen: () => { if (!onMobile()) setTimeout(() => title.focus(), 40); },
  });
}

/**
 * Aviso do que está acontecendo enquanto uma obra é preparada (receber o arquivo, ler, fazer a
 * capa, enviar a capa): cobre a tela, para nada parecer parado, e não fecha com um toque fora.
 */
function shelfProgress() {
  const text = h('div', { style: { fontWeight: 600 } });
  const sub = h('div.small.faint.ellipsis');
  const bar = h('div.progress.signal.indeterminate', h('div'));
  const backdrop = h('div.modal-backdrop', h('div.modal', { role: 'alertdialog', 'aria-busy': 'true', 'aria-live': 'polite' },
    h('div.body', h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)), bar)));
  return {
    /** fraction: 0 a 1, ou null quando não dá para saber quanto falta. */
    show(message, detail = '', fraction = null) {
      text.textContent = message;
      sub.textContent = detail;
      bar.classList.toggle('indeterminate', fraction == null);
      bar.firstChild.style.width = fraction == null ? '' : `${Math.round(fraction * 100)}%`;
      if (!backdrop.isConnected) document.body.append(backdrop);
    },
    hide() { backdrop.remove(); },
  };
}

let addingToShelf = false;

/** Adicionar pelo botão: abre o seletor de arquivos. */
async function addToShelf() {
  if (addingToShelf) return;
  addingToShelf = true;
  const progress = shelfProgress();
  // No Android o arquivo escolhido é copiado para o app antes de ser lido: mostra quanto já veio
  const stop = api.on('shelf:receiving', (p) => progress.show(p.total > 1 ? `Recebendo o arquivo ${p.index + 1} de ${p.total}…` : 'Recebendo o arquivo…', `${p.name} · ${formatBytes(p.size)}`, p.fraction));
  try {
    const picked = await api.shelf.pick();
    if (!picked || picked.canceled) return;
    if (picked.error) { toast('error', picked.error); return; }
    for (const e of picked.errors || []) toast('warn', e);
    await addOffers(picked.files || [], progress);
  } finally {
    stop?.();
    progress.hide();
    addingToShelf = false;
  }
}

/** Adicionar arrastando (só no desktop): arquivos e pastas soltos na tela Minhas obras. */
async function dropOnShelf(paths) {
  if (addingToShelf) return;
  addingToShelf = true;
  const progress = shelfProgress();
  try {
    progress.show('Procurando as obras no que você soltou…', paths.length === 1 ? paths[0] : `${paths.length} itens`);
    const r = await api.shelf.drop(paths);
    if (r?.error) { toast('error', r.error); return; }
    const skipped = r.skipped || [];
    if (skipped.length) toast('warn', skipped.length === 1 ? `"${skipped[0].name}" ficou de fora: ${skipped[0].reason}.` : `${skipped.length} itens ficaram de fora (não são HQs nem livros que o Alexandria lê).`);
    if (!(r.files || []).length) { if (!skipped.length) toast('info', 'Nenhuma obra encontrada no que você soltou.'); return; }
    await addOffers(r.files, progress);
  } finally {
    progress.hide();
    addingToShelf = false;
  }
}

/** Um arquivo: a ficha dele. Vários: uma lista para conferir e enviar todos de uma vez. */
async function addOffers(files, progress) {
  if (!files.length) return;
  let sent = 0;
  if (files.length === 1) {
    progress.show('Lendo o arquivo…', files[0].name);
    const draft = await api.shelf.analyze(files[0].token);
    if (!draft || draft.ok === false) { toast('error', `${files[0].name}: ${draft?.error || 'não foi possível ler o arquivo.'}`); return; }
    if (draft.error) { toast('error', `${draft.name}: ${draft.error}`); api.shelf.discard(draft.id); return; }
    progress.show('Preparando a capa…', draft.name);
    const cover = await shelfCover(draft).catch(() => ({}));
    progress.hide();
    const meta = await shelfDraftDialog(draft, cover);
    if (cover.preview) URL.revokeObjectURL(cover.preview);
    if (!meta) { api.shelf.discard(draft.id); return; }
    progress.show(cover.data ? 'Enviando a capa…' : 'Guardando na sua estante…', meta.title);
    const r = await api.shelf.add(draft.id, { meta, cover: cover.data || null, width: cover.width || 0, height: cover.height || 0, pages: cover.pages || 0 });
    if (r?.ok) sent++; else { toast('error', `${meta.title}: ${r?.error || 'não foi possível enviar.'}`); api.shelf.discard(draft.id); }
  } else {
    // 1. Lê todos (a ficha de cada um vem do próprio arquivo)
    const drafts = [];
    const problems = [];
    for (let i = 0; i < files.length; i++) {
      progress.show(`Lendo ${i + 1} de ${files.length}…`, files[i].name, i / files.length);
      const d = await api.shelf.analyze(files[i].token);
      if (!d || d.ok === false) problems.push(`${files[i].name}: ${d?.error || 'não foi possível ler.'}`);
      else if (d.error) { problems.push(`${d.name}: ${d.error}`); api.shelf.discard(d.id); } else drafts.push(d);
    }
    progress.hide();
    if (!drafts.length) { toast('error', problems[0] || 'Nenhum arquivo pôde ser lido.'); return; }
    // 2. A pessoa confere a lista
    const chosen = await shelfBulkDialog(drafts, problems);
    const keep = new Set((chosen || []).map((c) => c.draft.id));
    for (const d of drafts) if (!keep.has(d.id)) api.shelf.discard(d.id);
    if (!chosen || !chosen.length) return;
    // 3. Envia um a um: a capa é feita e enviada na hora; o arquivo entra na fila
    for (let i = 0; i < chosen.length; i++) {
      const { draft, meta } = chosen[i];
      progress.show(`Enviando ${i + 1} de ${chosen.length}…`, meta.title, i / chosen.length);
      const cover = await shelfCover(draft).catch(() => ({}));
      const r = await api.shelf.add(draft.id, { meta, cover: cover.data || null, width: cover.width || 0, height: cover.height || 0, pages: cover.pages || 0 });
      if (cover.preview) URL.revokeObjectURL(cover.preview);
      if (r?.ok) sent++; else { toast('error', `${meta.title}: ${r?.error || 'não foi possível enviar.'}`); api.shelf.discard(draft.id); }
    }
  }
  progress.hide();
  if (sent) toast('success', sent === 1 ? 'A obra já está na sua estante. O arquivo está subindo: o andamento aparece aqui.' : `${sent} obras já estão na sua estante. Os arquivos estão subindo: o andamento aparece aqui.`);
}

/** Vários arquivos de uma vez: uma linha por obra, com o essencial da ficha. Devolve [{ draft, meta }] ou null. */
function shelfBulkDialog(drafts, problems) {
  const rows = drafts.map((d) => {
    const m = d.meta || {};
    const on = h('input.check', { type: 'checkbox', checked: true, title: 'Enviar esta obra' });
    const title = h('input.input', { type: 'text', value: m.title || d.name.replace(/\.[^.]+$/, ''), maxlength: 300, 'aria-label': 'Título' });
    const kind = h('select.input', { 'aria-label': 'Tipo' }, Object.entries(KIND_LABEL).map(([k, label]) => h('option', { value: k, selected: (m.kind || 'comic') === k }, label)));
    const series = h('input.input', { type: 'text', value: m.series || '', maxlength: 200, 'aria-label': 'Série' });
    const number = h('input.input', { type: 'text', value: m.number || '', maxlength: 24, 'aria-label': 'Número', style: { width: '70px' } });
    return { d, on, title, kind, series, number };
  });
  const count = h('span.small.muted');
  const err = h('div.error-text');
  const paint = () => { const n = rows.filter((r) => r.on.checked).length; count.textContent = `${plural(n, 'obra marcada', 'obras marcadas')} de ${rows.length}`; };
  rows.forEach((r) => r.on.addEventListener('change', paint));
  paint();
  return modal({
    title: `Adicionar ${rows.length} obras à minha estante`, iconName: 'plus', wide: true, dismissValue: null,
    body: (close) => h('div.col', { style: { gap: '12px' } },
      h('p.small.muted', 'Confira o título, o tipo e a série de cada uma (os dados vêm do próprio arquivo). Depois de enviadas dá para editar a ficha de cada obra', hasClaude() ? ' e pedir ao Claude para completar o que faltar.' : '.'),
      problems.length ? h('div.small.error-text', `${plural(problems.length, 'arquivo ficou', 'arquivos ficaram')} de fora: ${problems.slice(0, 3).join(' · ')}${problems.length > 3 ? '…' : ''}`) : null,
      h('table.data.shelf-bulk',
        h('thead', h('tr', h('th', ''), h('th', 'Título'), h('th', 'Tipo'), h('th', 'Série'), h('th', 'Nº'), h('th', 'Arquivo'))),
        h('tbody', rows.map((r) => h('tr', h('td', r.on), h('td', r.title), h('td', r.kind), h('td', r.series), h('td', r.number),
          h('td.small.faint', { title: r.d.name }, `${(FORMAT_NAME[r.d.format] || r.d.format).split(' ')[0]} · ${formatBytes(r.d.size)}`))))),
      err,
      h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } }, count, h('span.spacer'), button('Cancelar', { onClick: () => close(null) }),
        button('Enviar as marcadas', { kind: 'primary', iconName: 'upload', onClick: () => {
          const picked = rows.filter((r) => r.on.checked);
          if (!picked.length) { err.textContent = 'Marque pelo menos uma obra.'; return; }
          const blank = picked.find((r) => !r.title.value.trim());
          if (blank) { err.textContent = 'Dê um título a cada obra marcada.'; blank.title.focus(); return; }
          close(picked.map((r) => ({ draft: r.d, meta: { title: r.title.value.trim(), kind: r.kind.value, series: r.series.value.trim(), number: r.number.value.trim() } })));
        } }))),
  });
}

/** Corrigir a ficha de uma obra que já está na estante. */
async function editShelfWork(w) {
  // A capa ao lado dos campos, com o mesmo "Trocar capa" da página da obra
  const picture = h('div.col', { style: { gap: '10px', minWidth: 0 } });
  const drawPicture = (work) => picture.replaceChildren(...[
    coverEl(work, imageUrl(work.cover), { cls: 'lifted', lazy: false }),
    canChangeCover() ? h('div', button('Trocar capa', { size: 'small', iconName: 'image', title: 'Escolher a capa: uma imagem deste computador, a que veio do arquivo ou uma que o Claude achar', onClick: () => coverDialog(work, { onChanged: drawPicture }) })) : null,
  ].filter(Boolean));
  drawPicture(w);
  const meta = await shelfFicha({
    title: 'Editar ficha', iconName: 'edit', confirmLabel: 'Salvar', confirmIcon: 'check', meta: w,
    info: `${FORMAT_NAME[w.format] || w.format}${w.pages ? ` · ${w.pages} pág.` : ''}${w.file ? ` · ${formatBytes(w.file.size)}` : ''}`,
    picture,
  });
  if (!meta) return;
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const before = { title: w.title, kind: w.kind, series: w.series || '', number: w.number || '', authors: w.authors || [], year: w.year ?? null };
  const patch = Object.fromEntries(Object.entries(meta).filter(([k, v]) => !same(v, before[k])));
  if (!Object.keys(patch).length) return;
  const r = await api.shelf.update(w.id, patch, { source: 'manual' });
  if (r?.error) toast('error', r.error); else toast('success', 'Ficha atualizada.');
}

// ── Capa e pesquisa com o Claude nas obras da estante (só no desktop) ────
//
// As telas são as mesmas do Admin e do servidor (shared/renderer/claude-research.js): aqui fica
// só a ligação com a estante — como ler as obras, rodar o Claude e gravar uma capa.

/** Trocar a capa (uma imagem do computador, a que veio do arquivo ou uma que o Claude achou): só no app de desktop. */
const canChangeCover = () => hasShelf() && !offDesktop() && !!api.shelf.setCover;

/** O botão embaixo da capa, na página de uma obra da estante: abre a janela da capa. */
function coverTools(w) {
  if (!w.mine || !canChangeCover()) return null;
  return h('div.cover-tools', button('Trocar capa', { size: 'small', iconName: 'image', title: 'Escolher a capa: uma imagem deste computador, a que veio do arquivo ou uma que o Claude achar', onClick: () => coverDialog(w) }));
}

/** O seletor de arquivos do sistema, só para imagens. Devolve o arquivo escolhido, ou null. */
function pickImageFile() {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/bmp', style: { display: 'none' } });
    const done = (file) => { input.remove(); resolve(file); };
    input.addEventListener('change', () => done(input.files?.[0] || null));
    input.addEventListener('cancel', () => done(null));
    document.body.append(input);
    input.click();
  });
}

/** Deixa a imagem no tamanho de envio e a grava como capa da obra. Devolve { ok, work } ou { ok: false, error }. */
async function sendCover(workId, url) {
  const c = await shelfCover({ coverUrl: url }).catch(() => ({}));
  if (c.preview) URL.revokeObjectURL(c.preview);
  if (!c.data) return { ok: false, error: 'Esta imagem não pôde ser lida. Tente um JPG ou PNG.' };
  const r = await api.shelf.setCover(workId, { cover: c.data, width: c.width, height: c.height });
  return r?.ok ? r : { ok: false, error: r?.error || 'Não foi possível trocar a capa.' };
}

/** Uma imagem escolhida no computador (ou arrastada), pronta para mostrar e enviar. */
const imageChoice = (file) => { const url = URL.createObjectURL(file); return { url, name: file.name, ref: file, release: () => URL.revokeObjectURL(url) }; };

const hasClaude = () => hasShelf() && !!api.shelf.claude;

async function loadClaude() {
  const [st, found] = await Promise.all([api.shelf.claude.state(), api.shelf.claude.find()]);
  S.claude = { ...(st?.ok ? st : {}), path: found?.path || null, version: found?.version || null };
  repaintMine();
}

// O que está digitado na busca, o filtro e as obras marcadas em Minhas obras
const M = { q: '', filter: 'all', checked: new Set() };
const normText = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const onMine = () => S.view.name === 'reading' && S.view.params.tab === 'mine';
/** Redesenha Minhas obras (a faixa do Claude e a grade), se é o que está na tela. */
function repaintMine() { if (onMine()) redrawSoon(); }

/**
 * Redesenha a tela daqui a um instante, uma vez só. A estante avisa a cada obra gravada: uma
 * pesquisa de 50 fichas mandava 50 avisos seguidos e a tela piscava a cada um.
 */
let redrawTimer = 0;
function redrawSoon() {
  if (redrawTimer) return;
  redrawTimer = setTimeout(() => {
    redrawTimer = 0;
    if (S.welcomeStep || isViewerOpen()) return;
    if (['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
  }, 60);
}

/** As capas que o Claude achou e que ainda esperam a escolha mudaram: a tela guarda de quais obras são. */
const setPendingCovers = (r) => { if (S.claude && Array.isArray(r?.pendingIds)) S.claude.pendingIds = r.pendingIds; };

/** A pesquisa com o Claude da estante: a faixa de Minhas obras, a janela única e a janela da capa. */
const research = createResearch({
  where: 'Minha estante › Minhas obras',
  works: () => shelfWorks(),
  workById: (id) => shelfWorks().find((w) => w.id === id) || null,
  title: displayTitle,
  subtitle: subtitleOf,
  coverSrc: (w) => imageUrl(w.cover),
  originalSrc: (w) => (w.coverOriginal ? imageUrl(w.coverOriginal) : null),
  claude: () => (S.claude ? {
    usable: !!S.claude.path, batch: S.claude.batch, batchMax: S.claude.batchMax, model: S.claude.model, last: S.claude.last, pendingIds: S.claude.pendingIds,
    setup: [
      h('span.small.muted.grow', 'Para usar, instale o Claude Code neste computador e entre na sua conta uma vez.'),
      button('Como instalar', { size: 'small', iconName: 'external', onClick: () => api.openExternal('https://docs.claude.com/en/docs/claude-code/setup') }),
      busyButton('Já instalei: procurar de novo', { size: 'small', kind: 'ghost', iconName: 'refresh' }, () => loadClaude()),
    ],
  } : null),
  saveModel: async (m) => {
    const r = await api.settings.set({ claudeModel: m });
    if (r?.error) { toast('error', r.error); return false; }
    S.settings = r.settings;
    S.claude.model = m;
    return true;
  },
  saveBatch: async (n) => {
    const r = await api.settings.set({ reviewBatch: n });
    if (r?.error) { toast('error', r.error); return false; }
    S.settings = r.settings;
    S.claude.batch = n;
    return true;
  },
  run: async (ids) => {
    const r = await api.shelf.claude.run(ids ? { ids } : undefined);
    if (!r || r.canceled || r.error || r.empty) return r;
    const { covers, ...state } = r;
    S.claude = { ...S.claude, ...state };
    return { last: r.last, covers: covers || [] };
  },
  stop: () => api.shelf.claude.stop(),
  undo: async (id) => { const r = await api.shelf.claude.undo(id); if (r?.last) S.claude.last = r.last; return r; },
  covers: async (ids) => (hasClaude() ? (await api.shelf.claude.covers(ids))?.covers || [] : []),
  dropCover: async (id, name) => { const r = await api.shelf.claude.dropCover(id, name); setPendingCovers(r); return r; },
  coversDone: async (ids) => setPendingCovers(await api.shelf.claude.coversDone(ids)),
  findCover: async (w) => {
    const r = await api.shelf.claude.findCover(w.id);
    if (!r || r.canceled || r.error) return r;
    setPendingCovers(r);
    return { set: r.covers?.[0]?.set, items: r.covers?.[0]?.items || [], summary: r.summary };
  },
  canAskCover: () => hasClaude() && !!S.claude?.path,
  itemSrc: (set, item) => item.url,
  pickImage: async () => { const file = await pickImageFile(); return file ? imageChoice(file) : null; },
  dropImage: async (file) => imageChoice(file),
  applyCover: async (w, v) => {
    if (v.kind === 'original') { const r = await api.shelf.resetCover(w.id); return r?.ok ? r : { ok: false, error: r?.error }; }
    return sendCover(w.id, v.kind === 'found' ? v.item.url : v.url);
  },
  unmark: (ids) => { for (const id of ids) M.checked.delete(id); },
  repaint: () => repaintMine(),
});

/** A janela da capa de uma obra da estante. onChanged(obra): a capa mudou (quem abriu atualiza a sua imagem). */
async function coverDialog(w0, o = {}) {
  if (hasClaude() && !S.claude) await loadClaude();
  return research.coverDialog(shelfWorks().find((x) => x.id === w0.id) || w0, o);
}

/**
 * A faixa do Claude em Minhas obras. Aqui o Claude só pesquisa as obras que a pessoa marca (quem
 * já preencheu a ficha à mão não precisa dele), então a faixa só aparece para instalar o Claude
 * e para uma pesquisa em andamento ou pronta para rever; o botão de pesquisar fica na linha das
 * obras marcadas (mineBody).
 */
function claudePanel(works) {
  if (!hasClaude() || !works.length) return null;
  if (S.claude === undefined) { S.claude = null; loadClaude(); }
  return research.panel({ works, checked: M.checked, pickOnly: true });
}

/**
 * "Pesquisar com o Claude" na página de uma obra. A situação do Claude (instalado? qual modelo?)
 * só era carregada em Minhas obras: quem chegava à obra por outro caminho clicava e nada acontecia.
 */
async function searchWorkWithClaude(w) {
  if (!S.claude) await loadClaude();
  if (!S.claude?.path) { toast('info', 'Para pesquisar com o Claude, instale o Claude Code neste computador e entre na sua conta uma vez. Depois tente de novo.'); return; }
  research.start([w.id]);
}

/** O cartão de uma obra sua: o cartão de sempre, mais a caixa de marcar e o selo de "já pesquisada". */
function mineCard(w, pick, onPick) {
  const card = bookCard(w);
  if (!pick) return card;
  const box = h('input.check', { type: 'checkbox', checked: M.checked.has(w.id), 'aria-label': `Marcar ${displayTitle(w)}` });
  box.addEventListener('change', () => { if (box.checked) M.checked.add(w.id); else M.checked.delete(w.id); card.classList.toggle('picked', box.checked); onPick(); });
  card.classList.toggle('picked', box.checked);
  card.querySelector('.cover-wrap').append(...[
    h('label.mine-ck', { title: 'Marcar para o Claude pesquisar', onclick: (e) => e.stopPropagation() }, box),
    w.claudeReview ? h('span.mine-reviewed', { title: 'Ficha já pesquisada pelo Claude' }, icon('sparkles')) : null].filter(Boolean));
  return card;
}

/**
 * A lista das suas obras: busca só nelas, filtro (todas, não pesquisadas, pesquisadas) e, com o
 * Claude instalado, a caixa de marcar em cada capa para escolher o que ele pesquisa.
 */
function mineBody(works) {
  const pick = hasClaude() && !!S.claude?.path;
  for (const id of [...M.checked]) if (!works.some((w) => w.id === id)) M.checked.delete(id);
  if (!pick) M.filter = 'all';
  const max = S.claude?.batchMax || 50;
  const done = works.filter((w) => w.claudeReview).length;
  const gridHost = h('div');
  const selHost = h('div.mine-sel');
  const count = h('span.small.faint');
  const visible = () => {
    const q = normText(M.q.trim());
    return sortWorks(works, 'recent').filter((w) => (M.filter === 'all' || (M.filter === 'done') === !!w.claudeReview)
      && (!q || normText([displayTitle(w), w.series, w.publisher, ...(w.authors || []), ...(w.artists || [])].join(' ')).includes(q)));
  };
  // A linha das obras marcadas: sem nenhuma, só diz como pedir uma pesquisa; com alguma, vira a
  // faixa do Claude, com o botão de pesquisar as marcadas
  const paintSel = () => {
    if (!pick) { selHost.replaceChildren(); return; }
    const n = M.checked.size;
    const list = visible();
    const free = list.filter((w) => !M.checked.has(w.id));
    const { search, last } = research.picked({ works, checked: M.checked });
    selHost.classList.toggle('on', n > 0);
    selHost.replaceChildren(...[
      n ? icon('sparkles') : null,
      n ? h('span.small', n > max ? `${n} marcadas: o máximo por vez é ${max}` : plural(n, 'obra marcada', 'obras marcadas'),
        research.selectionNote())
        : h('span.small.faint', 'Para o Claude pesquisar a ficha e a capa de uma obra, marque a caixinha na capa dela.'),
      free.length ? button(n ? 'Marcar também as que estão à vista' : `Marcar ${list.length === 1 ? 'a que está' : `as ${Math.min(list.length, max)} que estão`} à vista`, { size: 'small', kind: 'ghost', iconName: 'check', onClick: () => { for (const w of list) { if (M.checked.size >= max) break; M.checked.add(w.id); } paint(); } }) : null,
      n ? button('Desmarcar', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => { M.checked.clear(); paint(); } }) : null,
      h('span.spacer'),
      last, search].filter(Boolean));
  };
  const paint = () => {
    const list = visible();
    count.textContent = list.length === works.length ? '' : `${list.length} de ${works.length}`;
    if (!list.length) gridHost.replaceChildren(h('div.empty-line', icon('search'), M.q.trim() ? `Nada nas suas obras para “${M.q.trim()}”.` : M.filter === 'done' ? 'Nenhuma ficha foi pesquisada pelo Claude ainda.' : 'Todas as suas fichas já foram pesquisadas pelo Claude.'));
    else { const grid = h('div.book-grid'); lazyFill(grid, list, (w) => mineCard(w, pick, paintSel), { batch: 48, scrollRoot: '.content' }); gridHost.replaceChildren(grid); }
    paintSel();
  };
  const input = h('input.input', { type: 'search', placeholder: 'Buscar nas minhas obras…', value: M.q, autocomplete: 'off', 'aria-label': 'Buscar nas minhas obras' });
  let timer = 0;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { M.q = input.value; paint(); }, 120); });
  const seg = pick ? h('div.segmented', { role: 'tablist', 'aria-label': 'Quais obras mostrar' }) : null;
  const paintSeg = () => seg?.replaceChildren(...[['all', `Todas (${works.length})`], ['todo', `Não pesquisadas (${works.length - done})`], ['done', `Pesquisadas (${done})`]].map(([k, label]) =>
    h(`button${M.filter === k ? '.active' : ''}`, { type: 'button', title: k === 'all' ? 'Todas as suas obras' : k === 'done' ? 'Fichas que o Claude já pesquisou' : 'Fichas que o Claude ainda não pesquisou', onclick: () => { M.filter = k; paintSeg(); paint(); } }, label)));
  paintSeg();
  paint();
  return h('div.col', { style: { gap: '14px' } },
    h('div.row.wrap.mine-tools', h('div.input-wrap', icon('search'), input), seg, count),
    selHost, gridHost);
}

async function removeFromShelf(w) {
  const ok = await confirmDialog({ title: 'Remover da sua estante?', message: `"${displayTitle(w)}" sai da sua estante neste e nos outros aparelhos, e o arquivo é apagado do seu canal no Telegram. O arquivo original que você escolheu não é tocado. Isto não pode ser desfeito.`, confirmLabel: 'Remover', danger: true });
  if (!ok) return;
  const r = await api.shelf.remove(w.id);
  if (r?.error) { toast('error', r.error); return; }
  toast('success', `"${r.title}" saiu da sua estante.`);
  if (S.view.name === 'work' && S.view.params.id === w.id) back();
}

// ── Salas (Downloads, Configurações, Diagnóstico) ────────────────────────

/** Cabeçalho das salas, no mesmo desenho do destaque do Início: título à esquerda, ficha à direita. */
function roomHead({ eyebrow, title, sub, actions = [], record }) {
  return h('section.hero.room',
    h('div.hero-body',
      h('div.eyebrow', eyebrow),
      h('h1.hero-title', title),
      sub ? h('div.hero-sub', sub) : null,
      actions.length ? h('div.row.wrap', { style: { marginTop: '14px' } }, actions) : null),
    record ? h('div.record', record) : null);
}

/** Números grandes da ficha: [[valor, rótulo], …]. */
function tally(items) {
  return h('div.tally', items.map(([n, label]) => h('div', h('b', String(n)), h('span', label))));
}

/** Barra de ocupação (cópias de leitura). */
function meter(used, limit) {
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return h('div.meter', h('div.meter-bar', h('i', { style: { width: `${pct}%` } })),
    h('div.meter-legend', h('span', `${formatBytes(used)} usados`), h('span', `limite ${formatBytes(limit)}`)));
}

// ── Downloads ────────────────────────────────────────────────────────────

const DL_STAGE = { waiting: 'Na fila', downloading: 'Baixando', copying: 'Copiando do cache', done: 'Concluído', error: 'Falhou', canceled: 'Cancelado' };
const DL_ACTIVE = ['waiting', 'downloading', 'copying'];

function downloadRow(i) {
  const pct = i.total ? Math.round((i.done / i.total) * 100) : 0;
  const active = DL_ACTIVE.includes(i.stage);
  const w = i.work || workById(i.workId);
  return h(`div.dl-row.${i.stage}`, { dataset: { dl: i.id, stage: i.stage } },
    h('div.dl-cover', w ? coverEl(w, imageUrl(w.cover), { label: false }) : icon('file')),
    h('div.grow.col', { style: { gap: '5px', minWidth: 0 } },
      h('div.row', h('div.dl-title.ellipsis.grow', i.title || i.fileName), h(`span.badge.${i.stage === 'done' ? 'ok' : i.stage === 'error' ? 'err' : active ? 'signal' : 'outline'}`, DL_STAGE[i.stage] || i.stage)),
      i.stage === 'downloading' || i.stage === 'copying' ? h(`div.progress.signal${i.stage === 'copying' ? '.indeterminate' : ''}`, h('div', { style: { width: `${pct}%` } })) : null,
      h('div.small.faint.ellipsis', { title: i.path || i.fileName }, i.stage === 'downloading' ? `${pct}% · ${formatBytes(i.done)} de ${formatBytes(i.total)}${i.speed ? ` · ${formatBytes(i.speed)}/s` : ''}${i.eta ? ` · faltam ${formatEta(i.eta)}` : ''}`
        : i.stage === 'error' ? i.error : i.stage === 'done' ? `${formatBytes(i.total)} · ${i.already ? 'já estava na pasta' : 'salvo'} · ${i.fileName}` : `${formatBytes(i.total)} · ${i.fileName}`)),
    h('div.row', { style: { gap: '4px' } },
      i.stage === 'done' ? [button('', { kind: 'ghost', size: 'small', iconName: 'external', title: 'Abrir', onClick: async () => { const r = await api.dl.openItem(i.id); if (r?.error) toast('error', r.error); } }),
        button('', { kind: 'ghost', size: 'small', iconName: 'folder', title: 'Mostrar na pasta', onClick: () => api.dl.reveal(i.id) })] : null,
      ['error', 'canceled'].includes(i.stage) ? button('', { kind: 'ghost', size: 'small', iconName: 'refresh', title: 'Tentar de novo', onClick: () => api.dl.retry(i.id) }) : null,
      active ? button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Cancelar', onClick: () => api.dl.cancel(i.id) }) : null));
}

function downloadsView() {
  const items = [...S.dl.values()].sort((a, b) => a.createdAt - b.createdAt);
  const running = items.filter((i) => DL_ACTIVE.includes(i.stage) || ['error', 'canceled'].includes(i.stage));
  const done = items.filter((i) => i.stage === 'done').reverse();
  const nActive = items.filter((i) => DL_ACTIVE.includes(i.stage)).length;
  const cachedWorks = works().filter((w) => S.cached.has(w.id));
  const ls = S.libraryStatus;
  return h('div.page',
    roomHead({
      eyebrow: 'Downloads',
      title: nActive ? `Baixando ${plural(nActive, 'obra', 'obras')}` : 'Suas cópias',
      sub: h('span', 'As obras baixadas vão para ', h('span.mono.small', ls?.downloadsDir || '…'), ', com nomes legíveis (série, número, título e ano).'),
      actions: [
        button('Abrir a pasta', { iconName: 'folder-open', onClick: () => api.dl.openFolder() }),
        button('Trocar a pasta', { kind: 'ghost', iconName: 'folder', onClick: () => go('settings', { section: 'storage' }) }),
        done.length || items.some((i) => i.stage === 'canceled') ? button('Limpar concluídos', { kind: 'ghost', iconName: 'check', onClick: () => api.dl.clearFinished() }) : null,
        nActive ? button('Cancelar todos', { kind: 'ghost danger', iconName: 'x', onClick: () => api.dl.cancelAll() }) : null,
      ].filter(Boolean),
      record: [h('div.label', 'Nesta sessão'), tally([[nActive, 'baixando'], [done.length, 'baixadas'], [cachedWorks.length, 'guardadas']]),
        h('div.label', 'Cópias de leitura'), meter(ls?.cacheBytes || 0, ls?.limitBytes || 0)],
    }),
    running.length ? section('Em andamento', h('div.dl-list', running.map(downloadRow))) : null,
    section(done.length ? 'Baixadas nesta sessão' : 'Baixadas', done.length ? h('div.dl-list', done.map(downloadRow))
      : h('div.empty-line', icon('download'), running.length ? 'As obras aparecem aqui assim que terminam de baixar.' : 'Nada baixado ainda. Use "Baixar" numa obra ou "Baixar a série" na página de uma série.')),
    section(`Guardadas para leitura · ${formatBytes(ls?.cacheBytes || 0)}`,
      cachedWorks.length ? h('div.col', { style: { gap: '12px' } },
        h('p.small.muted', 'Cópias que o app guarda para abrir rápido: HQs e e-books precisam do arquivo inteiro. Ficam numa pasta do próprio app e as lidas há mais tempo saem sozinhas quando passa do limite.'),
        h('div.shelf.small', cachedWorks.map((w) => bookCard(w))))
        : h('div.empty-line', icon('hard-drive'), 'Nenhuma obra guardada ainda. Ao abrir uma HQ ou um e-book, a cópia fica aqui.'),
      cachedWorks.length ? busyButton('Apagar cópias', { size: 'small', kind: 'ghost', iconName: 'trash' }, async () => {
        if (!(await confirmDialog({ title: 'Apagar as cópias de leitura?', message: 'As obras continuam no canal e são baixadas de novo quando você abrir. O progresso de leitura não é apagado.', confirmLabel: 'Apagar', danger: true }))) return;
        await api.library.clear(); await refreshCached(); renderContent(); toast('success', 'Cópias de leitura apagadas.');
      }) : null));
}

function paintDownload(item) {
  const row = root.querySelector(`[data-dl="${item.id}"]`);
  // Mesma etapa: só a linha muda; mudou de etapa (ex.: terminou), a obra troca de seção
  if (row && row.dataset.stage === item.stage) row.replaceWith(downloadRow(item));
  else if (S.view.name === 'downloads') renderContent({ keepTop: true });
}

// ── Configurações ────────────────────────────────────────────────────────

function setting(label, desc, control) { return h('div.setting-row', h('div.info', h('div.label', label), desc ? h('div.desc', desc) : null), control); }

async function saveSetting(patch, msg = 'Salvo.') {
  const r = await api.settings.set(patch);
  if (r?.error) { toast('error', r.error); return; }
  S.settings = r.settings;
  if (msg) toast('success', msg);
}

function segmentedSetting(key, options) {
  return h('div.segmented', options.map(([v, label, ic]) => h(`button${String(S.settings[key]) === String(v) ? '.active' : ''}`, {
    onclick: async (e) => {
      [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget));
      await saveSetting({ [key]: v });
    },
  }, ic ? icon(ic) : null, label)));
}

const ALL_SETTINGS_SECTIONS = [['general', 'Aparência'], ['reading', 'Leitura'], ['kindle', 'Kindle'], ['telegram', 'Conta e canal'], ['storage', 'Armazenamento'], ['about', 'Sobre']];

function settingsView() {
  const st = S.tg || {};
  const u = st.user;
  const all = works();
  const read = all.filter((w) => readingState(S.progress[w.id]) === 'finished').length;
  const want = S.view.params?.section;
  const sections = { general: settingsGeneral, reading: settingsReading, kindle: settingsKindle, telegram: settingsTelegram, storage: settingsStorage, about: settingsAbout };
  const SETTINGS_SECTIONS = onServer() ? ALL_SETTINGS_SECTIONS.filter(([k]) => ['general', 'reading', 'about'].includes(k))
    : onMobile() ? ALL_SETTINGS_SECTIONS.filter(([k]) => k !== 'kindle') : ALL_SETTINGS_SECTIONS;
  const nav = h('nav.room-nav', SETTINGS_SECTIONS.map(([k, label]) => h(`button${k === (want || 'general') ? '.active' : ''}`, { dataset: { sec: k }, onclick: () => root.querySelector(`#set-${k}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, label)),
    h('span.spacer'), onServer() ? null : h('button', { onclick: () => go('diagnostics') }, icon('stethoscope'), 'Diagnóstico'));
  const page = h('div.page.settings-page',
    roomHead({
      eyebrow: 'Configurações',
      title: 'Do seu jeito',
      sub: onServer() ? 'A aparência e o jeito de ler. Valem para este navegador.' : `Aparência, leitura, a conta do Telegram e o espaço que o Alexandria usa neste ${device()}.`,
      record: [
        h('div.label', 'Ficha do leitor'),
        h('div.reader-id', h('span.code', onServer() ? S.info.userName || 'Biblioteca' : u?.name || 'Sem conta'), u?.premium ? h('span.badge.signal', { title: 'Conta do Telegram Premium' }, icon('star'), 'Premium') : null),
        barcode(u?.id || 'alexandria', { width: 200 }),
        kvTable([
          [onServer() ? 'Onde' : 'Canal', onServer() ? 'No HD do servidor' : st.channelTitle || st.channel?.title || '—'],
          ['Acervo', plural(all.length, 'obra', 'obras')],
          ['Lidas', String(read)],
          ['Versão', S.info.version],
        ]),
      ],
    }),
    nav,
    SETTINGS_SECTIONS.map(([k, label]) => { const s = section(label, sections[k]()); s.id = `set-${k}`; return s; }));
  // Marca no menu a seção que está na tela
  requestAnimationFrame(() => {
    const scroller = root.querySelector('.content');
    if (want) root.querySelector(`#set-${want}`)?.scrollIntoView({ block: 'start' });
    const mark = () => {
      if (!page.isConnected) { scroller.removeEventListener('scroll', mark); return; }
      const box = scroller.getBoundingClientRect();
      const top = box.top + box.height * 0.35;
      let cur = SETTINGS_SECTIONS[0][0];
      for (const [k] of SETTINGS_SECTIONS) if ((page.querySelector(`#set-${k}`)?.getBoundingClientRect().top ?? 1e9) <= top) cur = k;
      nav.querySelectorAll('button[data-sec]').forEach((b) => b.classList.toggle('active', b.dataset.sec === cur));
    };
    scroller.addEventListener('scroll', mark, { passive: true });
  });
  return page;
}

/** Amostra do tema: uma página em miniatura com as cores dele. */
function themeSwatch(value, label, desc) {
  const on = S.settings.theme === value;
  return h(`button.swatch${on ? '.active' : ''}`, {
    onclick: async (e) => {
      e.currentTarget.parentNode.querySelectorAll('.swatch').forEach((b) => b.classList.toggle('active', b === e.currentTarget));
      await saveSetting({ theme: value }, null);
    },
  },
  h(`div.sw-prev.${value}`, h('i'), h('i'), h('i'), h('b')),
  h('div.sw-label', label), h('div.small.faint', desc));
}

function settingsGeneral() {
  return h('div.col', { style: { gap: '18px' } },
    h('div.swatches',
      themeSwatch('light', 'Papel', 'Claro, combina com o arquivo'),
      themeSwatch('dark', 'Tinta', 'Escuro, bom para ler à noite'),
      themeSwatch('system', 'Automático', 'Segue o sistema')),
    h('div.ledger',
      setting('Tamanho das letras da interface', 'Não muda o texto dentro dos livros (esse fica no leitor, com A− e A+).', segmentedSetting('textSize', [['normal', 'Normal'], ['large', 'Grande'], ['xlarge', 'Muito grande']])),
      // No servidor quem atualiza é a imagem do Zima; no computador e no Android, o próprio app
      onServer() ? null : updateSettingsRow('Alexandria')));
}

function readCard(ic, title, desc, opts) {
  return h('div.read-card',
    h('div.read-head', icon(ic), h('div', h('div.read-title', title), h('div.small.faint', desc))),
    opts.map(([label, control, hint]) => h('div.read-opt', h('div.label', label), control, hint ? h('div.small.faint', hint) : null)));
}

function settingsReading() {
  return h('div.col', { style: { gap: '18px' } },
    h('div.read-cards',
      readCard('comic', 'HQs e mangás', 'CBZ, CBR, CB7 e CBT', [
        ['Modo', segmentedSetting('comicMode', [['single', 'Uma', 'page-single'], ['double', 'Dupla', 'page-double'], ['scroll', 'Rolagem', 'page-scroll']]), 'Dupla é a revista aberta; rolagem, para tiras e webtoons.'],
        ['Ajuste', segmentedSetting('comicFit', [['height', 'Altura', 'fit-height'], ['width', 'Largura', 'fit-width'], ['page', 'Inteira', 'fit-page']])],
        ['Sentido', segmentedSetting('comicDirection', [['auto', 'Auto'], ['ltr', 'Ocidental →'], ['rtl', '← Mangá']]), 'Automático: mangá da direita para a esquerda.'],
      ]),
      readCard('file-text', 'PDFs', 'Livros e HQs escaneados', [
        ['Modo', segmentedSetting('pdfMode', [['scroll', 'Rolagem', 'page-scroll'], ['single', 'Uma', 'page-single'], ['double', 'Dupla', 'page-double']]), 'Livros ficam melhores em rolagem; HQs, página a página.'],
        ['Ajuste', segmentedSetting('pdfFit', [['width', 'Largura', 'fit-width'], ['height', 'Altura', 'fit-height'], ['page', 'Inteira', 'fit-page']])],
      ]),
      readCard('book', 'Livros', 'EPUB, MOBI, AZW3 e FB2', [
        ['Fonte', segmentedSetting('bookFont', [['serif', 'Serifada'], ['sans', 'Sem serifa'], ['publisher', 'Do livro']])],
        ['Fundo', segmentedSetting('bookTheme', [['paper', 'Papel'], ['white', 'Branco'], ['sepia', 'Sépia'], ['night', 'Noite']])],
        ['Páginas', segmentedSetting('bookLayout', [['paginated', 'Páginas'], ['scrolled', 'Rolagem']])],
        ['Texto', segmentedSetting('bookSize', [[16, 'P'], [19, 'M'], [22, 'G'], [26, 'GG']])],
      ])),
    onMobile() ? null : h('div.keys',
      h('div.label', 'Atalhos no leitor'),
      h('dl', [
        [[h('kbd', '←'), h('kbd', '→'), h('kbd', 'Espaço')], 'virar a página'],
        [[h('kbd', 'Home'), h('kbd', 'End')], 'início e fim'],
        [[h('kbd', '1'), h('kbd', '2'), h('kbd', '3')], 'uma página, dupla, rolagem'],
        [[h('kbd', 'W'), h('kbd', 'H'), h('kbd', 'P')], 'ajuste da página'],
        [[h('kbd', '+'), h('kbd', '−')], 'zoom'],
        [[h('kbd', 'T')], 'miniaturas'],
        [[h('kbd', 'F')], 'tela cheia'],
        [[h('kbd', 'Esc')], 'fechar o leitor'],
      ].map(([keys, what]) => h('div', h('dt', keys), h('dd', what))))));
}

/** Enviar para o Kindle: o endereço @kindle.com e a conta de email que manda. */
function settingsKindle() {
  const st = S.settings;
  const providers = S.kindle.providers || {};
  let provider = st.smtpProvider || 'gmail';
  const input = (value, attrs = {}) => h('input.input', { type: 'text', value: value ?? '', spellcheck: false, autocomplete: 'off', ...attrs });
  const kindleEmail = input(st.kindleEmail, { placeholder: 'seu-nome_abc123@kindle.com' });
  const fromEmail = input(st.fromEmail, { type: 'email', placeholder: 'voce@gmail.com' });
  const password = input('', { type: 'password', placeholder: st.has_smtpPassword ? '•••• guardada (digite para trocar)' : 'senha de app' });
  const host = input(st.smtpHost, { placeholder: 'smtp.seuprovedor.com' });
  const port = input(st.smtpPort, { type: 'number', min: 1, max: 65535, style: { width: '100px' } });
  const secure = h('input', { type: 'checkbox', checked: !!st.smtpSecure });
  const field = (label, el, hint) => h('div.field', h('label', label), el, hint ? h('div.small.faint', hint) : null);
  const other = h('div.kindle-other', { hidden: provider !== 'other' },
    field('Servidor de envio (SMTP)', host), h('div.row', { style: { gap: '14px', alignItems: 'flex-end' } }, field('Porta', port), h('label.row.small', { style: { gap: '6px', paddingBottom: '9px' } }, secure, 'Conexão segura (SSL, porta 465)')));
  // Como criar a senha de app na conta escolhida: os passos em ordem, cada um com o seu link
  const appHelp = h('div.app-pass-help');
  const syncHelp = () => {
    const p = providers[provider];
    appHelp.hidden = !p?.steps?.length;
    if (!p?.steps?.length) return;
    appHelp.replaceChildren(
      h('ol.app-pass-steps', p.steps.map((s) => h('li', h('a', { onclick: () => api.openExternal(s.url) }, s.label, ' ', icon('link'))))),
      p.note ? h('div.small.faint', p.note) : null);
  };
  syncHelp();
  const seg = h('div.segmented', [...Object.entries(providers).map(([k, p]) => [k, p.label]), ['other', 'Outro']].map(([k, label]) => h(`button${k === provider ? '.active' : ''}`, {
    onclick: (e) => {
      provider = k;
      [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget));
      other.hidden = k !== 'other';
      syncHelp();
    },
  }, label)));
  const status = h('div.small', S.kindle.configError ? h('span.faint', S.kindle.configError) : h('span.ok-text', icon('check-circle'), ' Pronto para enviar.'));
  const save = async (quiet) => {
    const p = providers[provider];
    const patch = {
      kindleEmail: kindleEmail.value, fromEmail: fromEmail.value, smtpProvider: provider,
      smtpHost: p ? p.host : host.value, smtpPort: p ? p.port : Number(port.value || 587), smtpSecure: p ? p.secure : secure.checked,
    };
    if (password.value) patch.smtpPassword = password.value;
    await saveSetting(patch, quiet ? null : 'Configuração do Kindle salva.');
    password.value = '';
    if (S.settings.has_smtpPassword) password.placeholder = '•••• guardada (digite para trocar)';
    await refreshKindle();
    status.replaceChildren(S.kindle.configError ? h('span.faint', S.kindle.configError) : h('span.ok-text', icon('check-circle'), ' Pronto para enviar.'));
  };
  const sentCount = Object.keys(S.kindle.history || {}).length;
  return h('div.col', { style: { gap: '18px' } },
    h('div.kindle-steps',
      h('div.kstep', h('span.knum', '1'), h('div', h('b', 'Seu endereço do Kindle'), h('div.small.faint', 'Em amazon.com.br › Conteúdo e dispositivos › Preferências › Configurações de documentos pessoais.'))),
      h('div.kstep', h('span.knum', '2'), h('div', h('b', 'O email que envia'), h('div.small.faint', 'No Gmail e no iCloud, use uma senha de app (a senha normal da conta não funciona).'))),
      h('div.kstep', h('span.knum', '3'), h('div', h('b', 'Aprove esse email na Amazon'), h('div.small.faint', 'Na mesma página do passo 1, em "Lista de e-mails aprovados para documentos pessoais".'),
        h('a.small', { onclick: () => api.openExternal('https://www.amazon.com.br/myk') }, 'Abrir Conteúdo e dispositivos')))),
    h('div.ledger.pad.col.kindle-form', { style: { gap: '14px' } },
      field('Endereço do Kindle', kindleEmail),
      field('Conta de email', seg),
      field('Email que envia', fromEmail),
      field('Senha de app', password, appHelp),
      other,
      h('div.row.wrap', { style: { gap: '8px', alignItems: 'center' } },
        busyButton('Salvar', { kind: 'primary', iconName: 'check' }, () => save(false)),
        busyButton('Testar a conexão', { iconName: 'mail' }, async () => {
          await save(true);
          if (S.kindle.configError) { toast('warn', S.kindle.configError); return; }
          const r = await api.kindle.verify();
          if (r?.error) toast('error', r.error); else toast('success', 'O servidor de email aceitou o login. Tudo certo para enviar.');
        }),
        h('span.spacer'), status)),
    h('div.small.faint', `EPUB e livros em PDF, até 50 MB. ${sentCount ? `${plural(sentCount, 'obra já foi', 'obras já foram')} para o Kindle por aqui.` : 'Na página de cada obra aparece "Enviar ao Kindle".'}`));
}

function settingsTelegram() {
  const st = S.tg || {};
  const wrap = h('div.col', { style: { gap: '18px' } });
  if (st.state === 'ready') {
    wrap.append(
      h('div.split',
        h('div.col', { style: { gap: '8px' } }, h('div.label', 'Conta'), h('div.ledger.pad', accountCard(st, {
          onLogout: async () => {
            if (!(await confirmDialog({ title: 'Sair desta conta?', message: 'Para ler de novo, será preciso entrar outra vez.', confirmLabel: 'Sair', danger: true }))) return;
            await api.tg.logout();
          },
        }))),
        h('div.col', { style: { gap: '8px' } }, h('div.label', 'Canal do acervo'), h('div.ledger.pad', channelPicker({ selectedId: st.channelId, autofocus: false, onSelected: () => api.catalog.refresh() }).el))));
  } else if (st.state === 'logged-out') {
    wrap.append(h('div.ledger.pad', loginPanel({ preferPhone: onMobile(), onLoggedIn: (u) => toast('success', `Conectado como ${u?.name || 'você'}.`) }).el));
  } else {
    wrap.append(h('div.empty-line', icon('wifi-off'), st.error || 'Configure as credenciais abaixo para conectar.'));
  }
  wrap.append(h('details.ledger.pad', { open: st.state !== 'ready' },
    h('summary.label', { style: { cursor: 'pointer' } }, 'Credenciais do aplicativo'),
    h('div', { style: { marginTop: '12px' } }, credentialsForm({ settings: S.settings, compact: true, showImport: true, onSaved: () => {} }))));
  return wrap;
}

function settingsStorage() {
  const ls = S.libraryStatus;
  const dir = h('span.mono.small.ellipsis', { style: { maxWidth: '360px' } }, ls?.downloadsDir || '…');
  return h('div.col', { style: { gap: '14px' } },
    meter(ls?.cacheBytes || 0, ls?.limitBytes || 0),
    h('div.ledger',
      onMobile() ? null : setting('Pasta dos downloads', 'Para onde vão as obras que você baixa.', h('div.row', dir,
        busyButton('Trocar', { size: 'small', iconName: 'folder' }, async () => { const r = await api.dl.pickDir(); if (r?.ok) { dir.textContent = r.dir; toast('success', 'Pasta trocada.'); refreshCached(); } }),
        button('', { size: 'small', kind: 'ghost', iconName: 'folder-open', title: 'Abrir', onClick: () => api.dl.openFolder() }))),
      setting('Limite das cópias de leitura', 'HQs e e-books abertos ficam guardados para abrir rápido. PDFs abrem por trechos, sem cópia.', segmentedSetting('cacheLimitGb', [[2, '2 GB'], [4, '4 GB'], [8, '8 GB'], [16, '16 GB'], [32, '32 GB']])),
      setting('Apagar cópias de leitura', 'Libera espaço. As obras continuam no canal.', busyButton('Limpar', { iconName: 'trash', size: 'small' }, async () => { await api.library.clear(); await refreshCached(); renderContent({ keepTop: true }); toast('success', 'Cópias apagadas.'); })),
      setting('Capas', 'Guardadas para o acervo abrir rápido (até 300 MB, limpo sozinho).', busyButton('Limpar capas', { iconName: 'trash', size: 'small' }, async () => { await api.cache.clear(); toast('success', 'Capas apagadas.'); })),
      setting('Progresso e favoritos',
        hasProgressSync()
          ? h('span', 'Onde você parou, o que já leu e os seus favoritos aparecem em todos os aparelhos em que você entrar com esta conta. ', h('span.progress-sync-text', { title: syncState().error || '' }, progressSyncText()))
          : `Onde você parou, o que já leu e os seus favoritos ficam só neste ${device()}.`,
        h('span.faint.mono', `${plural(Object.keys(S.progress).length, 'obra', 'obras')} · ${plural(Object.keys(S.favorites).length, 'favorito', 'favoritos')}`))));
}

function settingsAbout() {
  return h('div.colophon',
    readerMark('colophon-mark'),
    h('div.col', { style: { gap: '8px' } },
      h('div.colophon-name', 'Alexandria'),
      h('div.label', `Versão ${S.info.version} · ${S.info.platform === 'win32' ? 'Windows' : S.info.platform === 'darwin' ? 'macOS' : S.info.platform === 'android' ? 'Android' : 'Linux'}`),
      onServer() ? h('p.prose', 'A sua biblioteca pessoal de HQs e livros, guardada no HD do seu servidor. Lê CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2 aqui no navegador e lembra onde você parou, em qualquer computador da casa.') : h('p.prose', onMobile() ? 'A sua biblioteca pessoal de HQs e livros, guardada num canal privado do Telegram. Lê CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2 aqui dentro e lembra onde você parou. As HQs e os e-books que você abre ficam guardados no aparelho.' : 'A sua biblioteca pessoal de HQs e livros, guardada num canal privado do Telegram. Lê CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2 aqui dentro, lembra onde você parou e baixa as obras para o computador quando você quiser.'),
      h('p.small.faint', 'Leitura de e-books com foliate-js (MIT) e de PDFs com PDF.js (Apache 2.0). Fontes Geist, Geist Mono e Newsreader (OFL).'),
      h('div.row', button('Página do projeto', { iconName: 'external', onClick: () => api.openExternal('https://github.com/luiscriativo/alexandria') }))));
}

// ── Diagnóstico ──────────────────────────────────────────────────────────

function diagView() {
  return h('div.page',
    diagnosticsLedger({
      onFix: async (id) => {
        if (id === 'reload-catalog') { const r = await api.catalog.refresh(); if (r?.error) toast('error', r.error); return; }
        if (id === 'clear-library') { await api.library.clear(); await refreshCached(); toast('success', 'Cópias de leitura apagadas.'); return; }
        if (id === 'open-downloads') { api.dl.openFolder(); return; }
        if (id === 'pick-downloads') { await api.dl.pickDir(); return; }
        if (id.startsWith('settings:') || id === 'login') go('settings', { section: 'telegram' });
      },
      flow: [
        ['Conexão', 'Internet', 'wifi', ['Conexão']],
        ['Telegram', S.tg?.channelTitle || 'Conta e canal', 'link', ['Telegram']],
        ['Acervo', 'Catálogo de obras', 'archive', ['Acervo']],
        onMobile() ? ['Este aparelho', 'Cópias de leitura', 'hard-drive', ['Este aparelho', 'Outros']] : ['Este computador', 'Cópias e downloads', 'hard-drive', ['Este computador', 'Outros']],
      ],
      howItWorks: 'As obras ficam num <b>canal privado do Telegram</b>. O Alexandria entra com uma conta que participa do canal e lê o catálogo publicado pelo Alexandria Admin. Ao abrir um <b>PDF</b>, busca no Telegram só os trechos das páginas que aparecem; <b>HQs</b> (CBZ/CBR) e <b>e-books</b> (EPUB/MOBI) são baixados inteiros para uma pasta do app e reaproveitados nas próximas vezes. ' + (onMobile() ? '' : '"Baixar" salva uma cópia na pasta que você escolher. ') + (hasProgressSync() ? `O progresso de leitura fica neste ${device()} e num <b>canal privado só seu</b> no Telegram, para você continuar de onde parou em outro aparelho com a mesma conta.` : `O progresso de leitura fica só neste ${device()}.`),
    }));
}

// ── Boas-vindas ──────────────────────────────────────────────────────────

function needsWelcome() {
  const st = S.tg;
  if (!st) return false;
  if (S.welcomeStep) return true;
  if (!st.hasCredentials) { S.welcomeStep = 'credentials'; return true; }
  if (st.state === 'logged-out') { S.welcomeStep = 'login'; return true; }
  if (st.state === 'ready' && !st.channelId) { S.welcomeStep = 'channel'; return true; }
  return false;
}

let welcomeLogin = null;
let manualSetup = false;

/** Cartão de boas-vindas (centralizado, como nos outros apps da família). */
function welcomeCard(steps, idx, body, { back: backTo } = {}) {
  return h('div.welcome', h('div.drag.welcome-drag'),
    h('div.wl-card',
      h('div.wl-head', readerMark(), h('div.grow', h('div.wl-name', 'ALEXANDRIA'), h('div.wl-sub', 'Gibis, álbuns, mangás e livros — num acervo só, lembrando onde você parou.')), h('span.chip', `v${S.info.version}`)),
      h('div.wl-steps', steps.map(([, label], i) => h(`div.wl-step${i === idx ? '.on' : i < idx ? '.done' : ''}`, h('b', i < idx ? icon('check') : String(i + 1)), label))),
      h('div.wl-body', body, backTo ? h('div.row', button('Voltar', { kind: 'ghost', iconName: 'arrow-left', onClick: backTo })) : null)));
}

function renderWelcome() {
  welcomeLogin?.dispose();
  welcomeLogin = null;
  const step = S.welcomeStep;
  const steps = [['credentials', 'Acesso ao acervo'], ['login', 'Entrar no Telegram'], ['channel', 'Canal']];
  const idx = steps.findIndex(([k]) => k === step);
  const goBack = () => { S.welcomeStep = steps[Math.max(0, idx - 1)][0]; manualSetup = false; renderWelcome(); };
  let body;
  if (step === 'credentials' && !manualSetup) {
    const importHidden = importButton(async (st) => { S.tg = st; advanceWelcome(); });
    body = h('div.col', { style: { gap: '16px' } },
      h('p.muted', { style: { lineHeight: 1.55 } }, 'O acervo fica num canal privado do Telegram, montado por quem usa o ', h('b', 'Alexandria Admin'), '. Para começar, você precisa do acesso a esse canal.'),
      h('button.wl-option.main', { onclick: () => importHidden.click() },
        h('div.ic', icon('file-in')),
        h('div.grow', h('div.t', 'Tenho o arquivo de configuração'), h('div.small.faint', 'Um arquivo "configuracao.alexandria" que quem cuida do acervo gera no Admin. É o jeito mais fácil: tudo preenchido.')),
        h('span.btn.primary', 'Escolher arquivo')),
      h('button.wl-option', { onclick: () => { manualSetup = true; renderWelcome(); } },
        h('div.ic', icon('edit')),
        h('div.grow', h('div.t', 'Configurar à mão'), h('div.small.faint', 'Com o api_id e o api_hash criados em my.telegram.org (2 minutos, uma vez só).')),
        h('span.btn', 'Preencher')),
      h('div.row.small.faint', icon('info'), 'Nada é publicado em seu nome: o Alexandria só lê o canal.'),
      h('div.hidden', importHidden));
  } else if (step === 'credentials') {
    body = h('div.col', { style: { gap: '14px' } },
      h('p.muted', 'Preencha as credenciais do aplicativo (o mesmo par serve para o Admin e para o Alexandria).'),
      credentialsForm({ settings: S.settings, onSaved: (st) => { S.tg = st; manualSetup = false; advanceWelcome(); } }),
      h('div.row', button('Voltar', { kind: 'ghost', iconName: 'arrow-left', onClick: () => { manualSetup = false; renderWelcome(); } })));
  } else if (step === 'login') {
    welcomeLogin = loginPanel({ preferPhone: onMobile(), accountHint: 'Entre com a conta do Telegram que participa do canal do acervo.', onLoggedIn: async (u) => { toast('success', `Conectado como ${u?.name || 'você'}.`); S.tg = await api.tg.status(); advanceWelcome(); } });
    body = welcomeLogin.el;
  } else {
    body = h('div.col', { style: { gap: '14px' } }, h('p.muted', 'Escolha o canal onde as obras são publicadas.'),
      channelPicker({ selectedId: S.tg?.channelId, autofocus: !onMobile(), onSelected: async () => { S.tg = await api.tg.status(); advanceWelcome(); } }).el);
  }
  clear(root, welcomeCard(steps, idx, body, { back: idx > 0 ? goBack : null }));
}

function advanceWelcome() {
  const st = S.tg;
  if (!st?.hasCredentials) S.welcomeStep = 'credentials';
  else if (st.state !== 'ready') S.welcomeStep = 'login';
  else if (!st.channelId) S.welcomeStep = 'channel';
  else {
    S.welcomeStep = null;
    welcomeLogin?.dispose();
    welcomeLogin = null;
    api.settings.set({ welcomeDone: true });
    toast('success', 'Tudo pronto! Boa leitura.');
    S.view = { name: 'home', params: {} };
    render();
    return;
  }
  renderWelcome();
}

// ── Início do app ────────────────────────────────────────────────────────

async function boot() {
  S.info = await api.info();
  document.documentElement.classList.add(`platform-${S.info.platform}`);
  watchTheme(S.info.theme);
  let dlList;
  [S.settings, S.tg, S.cat, S.progress, S.favorites, dlList] = await Promise.all([api.settings.get(), api.tg.status(), api.catalog.get(), api.progress.all(), api.favorites.all(), api.dl.list()]);
  for (const i of dlList || []) S.dl.set(i.id, i);
  if (hasShelf()) { const st = await api.shelf.state(); if (st && st.status) S.shelf = st; }
  if (hasFriends()) { const st = await api.friends.state(); if (st && st.status) S.friends = st; }
  if (api.requests) api.requests.info().then(applyRequests);
  if (hasOffline()) { const st = await api.offline.state(); if (st?.ok) S.offline = st; }
  await refreshKindle();
  installPasswordPrompt();
  await initUpdates('Alexandria');
  steadyAnimations(); // nada pisca quando um pedaço da tela é refeito: ver shared/renderer/ui.js
  refreshCached();

  api.on('tg:status', (st) => {
    const before = S.tg;
    S.tg = st;
    if (S.welcomeStep) { if (S.welcomeStep === 'login' && st.state === 'ready') advanceWelcome(); return; }
    if (needsWelcome()) { render(); return; }
    if (isViewerOpen()) return;
    if (before?.state !== st.state || before?.channel?.id !== st.channel?.id || before?.channelError !== st.channelError) render();
    else refreshTop();
  });
  // O que as telas mostram do acervo. A conferência com o canal acontece a cada poucos minutos e
  // ao voltar para o app; quando nada disso mudou, a tela não é refeita (ela piscava à toa)
  const catShape = (c) => [c?.status, c?.error, (c?.warnings || []).length, c?.catalog?.revision, c?.catalog?.updatedAt, (c?.catalog?.works || []).length].join('|');
  api.on('catalog:state', (st) => {
    const had = !!S.cat.catalog;
    const same = catShape(st) === catShape(S.cat);
    S.cat = st;
    if (same || S.welcomeStep || isViewerOpen()) return;
    if (!had || ['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
    else refreshTop();
  });
  api.on('catalog:updated', () => toast('info', 'Chegaram novidades no acervo.'));
  if (hasProgressSync()) {
    const st = await api.progress.syncState();
    if (st?.status) S.progressSync = st;
    // Outro aparelho da conta leu algo: as telas passam a mostrar de onde continuar
    api.on('progress:changed', (all) => {
      S.progress = all || {};
      if (S.welcomeStep || isViewerOpen()) return;
      if (['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
    });
    const paintSync = () => { for (const el of document.querySelectorAll('.progress-sync-text')) { el.textContent = progressSyncText(); el.title = syncState().error || ''; } };
    api.on('progress:sync', (st2) => { S.progressSync = st2; paintSync(); });
    const fav = await api.favorites.syncState();
    if (fav?.status) S.favoritesSync = fav;
    api.on('favorites:sync', (st2) => { S.favoritesSync = st2; paintSync(); });
    // Favoritou (ou tirou) em outro aparelho: os corações das capas e as telas que listam os favoritos
    api.on('favorites:changed', (all) => {
      S.favorites = all || {};
      if (S.welcomeStep || isViewerOpen()) return;
      favoritesChanged();
    });
  }
  if (api.requests) {
    api.on('requests:state', applyRequests);
    api.on('requests:removed', (list) => { for (const r of (list || []).slice(0, 3)) toast('info', `O pedido de "${r.title}" foi retirado por quem cuida do acervo.`, { timeout: 9000 }); });
  }
  if (hasOffline()) api.on('offline:state', (st) => {
    const same = offlineShape(st) === offlineShape(S.offline);
    S.offline = st;
    if (S.welcomeStep || isViewerOpen()) return;
    if (same) { paintOffline(); return; }
    if (['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
  });
  if (hasShelf()) api.on('shelf:state', (st) => {
    const same = shelfShape(st) === shelfShape(S.shelf);
    S.shelf = st;
    if (S.welcomeStep || isViewerOpen()) return;
    if (same) { paintShelfJobs(); return; }
    redrawSoon();
  });
  if (hasFriends()) api.on('friends:state', (st) => {
    const same = friendsShape(st) === friendsShape(S.friends);
    S.friends = st;
    if (same || S.welcomeStep || isViewerOpen()) return;
    // Com uma janela aberta por cima (colando o link), a tela de baixo é redesenhada do mesmo jeito
    if (['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
  });
  api.on('dl:item', (i) => {
    S.dl.set(i.id, i);
    if (S.view.name === 'downloads') paintDownload(i);
  });
  api.on('dl:reset', (list) => { S.dl = new Map(list.map((i) => [i.id, i])); if (S.view.name === 'downloads') renderContent({ keepTop: true }); });
  api.on('dl:summary', (s) => {
    const changed = (s.active > 0) !== (S.dlSummary.active > 0) || s.active !== S.dlSummary.active;
    S.dlSummary = s;
    if (!isViewerOpen() && changed) refreshTop();
  });
  api.on('kindle:item', (i) => {
    const before = S.kindle.items.get(i.id)?.stage;
    S.kindle.items.set(i.id, i);
    // Só o andamento mudou: atualiza a barra no lugar
    if (before === i.stage && ['preparing', 'sending'].includes(i.stage) && paintKindleProgress(i)) return;
    if (i.stage === 'done') {
      S.kindle.history[i.workId] = { at: new Date().toISOString(), format: i.format };
      toast('success', `"${i.title}" foi para o Kindle. Aparece lá em alguns minutos.`);
    } else if (i.stage === 'error') toast('error', `"${i.title}" não foi para o Kindle: ${i.error}`);
    if (!isViewerOpen() && ['work', 'seriesDetail'].includes(S.view.name)) renderContent({ keepTop: true });
  });
  api.on('toast', ({ kind, message }) => toast(kind, message));

  document.addEventListener('keydown', (e) => {
    if (isTyping(e) || isViewerOpen()) return;
    if (e.key === 'Backspace' && S.history.length) back();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); root.querySelector('.top .search input')?.focus(); }
  });
  if (hasClaude()) api.on('shelf:busy', (b) => research.busy(b));
  // Soltar arquivos e pastas: só em Minha estante › Minhas obras, com a estante aberta (desktop)
  const dropReady = () => canDropOnShelf() && S.view.name === 'reading' && S.view.params.tab === 'mine' && S.shelf.status === 'ready' && !isViewerOpen() && !document.querySelector('.modal-backdrop');
  document.addEventListener('dragover', (e) => { e.preventDefault(); const ok = dropReady(); if (e.dataTransfer) e.dataTransfer.dropEffect = ok ? 'copy' : 'none'; root.classList.toggle('shelf-dropping', ok); });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) root.classList.remove('shelf-dropping'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    root.classList.remove('shelf-dropping');
    if (!dropReady()) return;
    const paths = [...(e.dataTransfer?.files || [])].map((file) => api.filePath(file)).filter(Boolean);
    if (paths.length) dropOnShelf(paths);
  });

  // Botão "voltar" do Android: fecha o que estiver aberto, volta uma tela ou (false) sai do app
  window.alexandriaBack = () => {
    if (isViewerOpen() || document.querySelector('.modal-backdrop')) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; }
    if (S.welcomeStep) return false;
    if (S.history.length) { back(); return true; }
    if (S.view.name !== 'home') { go('home', {}, { push: false }); return true; }
    return false;
  };

  if (S.info.dev) window.__alexandria = { S, go, read, select, render, dropOnShelf };
  render();
}

boot();
