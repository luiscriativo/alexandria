// Alexandria — interface do leitor.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, modal, watchTheme, isTyping, lazyFill } from './shared/ui.js';
import { credentialsForm, importButton, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { initUpdates, updateBanner, updateSettingsRow, versionLabel } from './shared/update.js';
import { diagnosticsLedger } from './shared/diagnostics.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { coverEl, barcode, kvTable, relativeTime } from './shared/widgets.js';
import { reportLine, modelSelect, reportCost, fieldLabel, fieldValue, confidenceBadge } from './shared/review-report.js';
import { readerMark } from './shared/logos.js';
import { REQUEST_KIND_LABEL } from './shared/requests.js';
import {
  KIND_LABEL, KIND_PLURAL, normalize, numberLabel, displayTitle, subtitleOf, catalogStats, catalogCodes, seriesList, findSeries, seriesNeighbor,
  searchWorks, categories, tagsOf, publishers, people, languages, decades, filterWorks, sortWorks, readingState, continueReading, nextUp,
} from './shared/catalog-view.js';
import { openViewer, isViewerOpen, pdfFirstPage } from './viewer.js';

const api = window.api;
const root = document.getElementById('app');

const S = {
  info: null, settings: null, tg: null,
  cat: { status: 'empty', catalog: null, warnings: [] },
  progress: {},
  view: { name: 'home', params: {} },
  history: [],
  query: '',
  filters: { kind: '', category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [] },
  cached: new Set(),
  dl: new Map(),        // id → item da fila de downloads
  dlSummary: { active: 0, errors: 0, overall: null },
  fetches: new Map(),   // workId → progresso do download para ler
  kindle: { history: {}, items: new Map(), configError: null, providers: {} }, // envios para o Kindle
  shelf: { status: 'off', error: null, works: [], jobs: [] },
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
const shelfWorks = () => (hasShelf() ? S.shelf.works || [] : []);
/** Soltar arquivos na tela só existe no desktop (o caminho do arquivo vem do sistema). */
const canDropOnShelf = () => hasShelf() && !!api.filePath && !!api.shelf.drop;
const shelfJob = (workId) => (S.shelf.jobs || []).find((j) => j.workId === workId) || null;
const allWorks = () => [...(S.cat.catalog?.works || []), ...shelfWorks()];
/** O catálogo do acervo com as obras que a tela mostra (inclui as da estante pessoal). */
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
    onClose: () => { renderContent({ keepTop: true }); refreshCached(); },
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

async function refreshCached() {
  const r = await api.library.status();
  if (r?.ok) { S.cached = new Set(r.cached); S.libraryStatus = r; }
}

// ── Peças ────────────────────────────────────────────────────────────────

function progressOf(work) { return S.progress[work.id] || null; }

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

function refreshTop() {
  root.querySelector('.top')?.replaceWith(topbar());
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
        w.file && !onMobile() && !w.mine ? button('Baixar', { iconName: 'download', onClick: () => download([w]) }) : null)),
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

function facetSelect(label, key, options) {
  const sel = h('select.input.facet', { 'aria-label': label, onchange: () => { S.filters[key] = sel.value; renderLibraryResults(); } },
    h('option', { value: '' }, label),
    options.map((o) => h('option', { value: o.value ?? o.name, selected: String(S.filters[key]) === String(o.value ?? o.name) }, `${o.label ?? o.name} (${o.count})`)));
  if (S.filters[key]) sel.classList.add('on');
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
    facetSelect('Década', 'decade', decades(scope).map((d) => ({ ...d, label: `Anos ${d.name.slice(2)}${Number(d.name) < 2000 ? '' : ''}` }))),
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
    h('div.stack', s.works.slice(0, 3).reverse().map((w, i, arr) => h('div.stack-item', { style: { '--i': arr.length - 1 - i } }, coverEl(w, imageUrl(w.cover))))),
    h('div.series-meta',
      h('div.series-name.clamp-2', s.name),
      h('div.label', `${plural(s.count, 'edição', 'edições')}${s.years ? ` · ${s.years[0]}${s.years[1] !== s.years[0] ? `–${s.years[1]}` : ''}` : ''}`),
      s.publisher ? h('div.small.faint.ellipsis', s.publisher) : null,
      h('div.progress.signal', h('div', { style: { width: `${s.count ? (done / s.count) * 100 : 0}%` } })),
      h('div.label', `${done} de ${s.count} lidas`)));
}

function seriesView() {
  const list = seriesList(works());
  if (!list.length) return emptyState('layers', 'Nenhuma série ainda', 'Quando as obras têm o campo "série" (ex.: Tex, Turma da Mônica, Discworld), elas aparecem agrupadas aqui, em ordem de número.');
  const q = normalize(S.query);
  const shown = q ? list.filter((s) => normalize(`${s.name} ${s.publisher}`).includes(q)) : list;
  return h('div.page',
    h('div.page-head', h('h1', 'Séries'), h('span.count-label', plural(list.length, 'série', 'séries'))),
    h('div.series-grid', shown.map(seriesCard)));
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
        h('div.row.wrap', { style: { gap: '6px' } }, h('span.chip.active', `${KIND_LABEL[w.kind]} · ${(FORMAT_NAME[w.format] || w.format).split(' ')[0]}`), w.category ? h('span.chip', w.category) : null, w.language ? h('span.chip', langName(w.language)) : null, w.mine ? h('span.chip', { title: 'Você adicionou esta obra; ela fica num canal privado só seu' }, icon('bookmark'), 'Minha estante') : null, statusBadge(w), hasOffline() && isOffline(w.id) ? h('span.badge.ok', { title: 'Baixada: abre sem internet' }, icon('download'), 'No aparelho') : S.cached.has(w.id) ? h('span.badge.outline', `Neste ${device()}`) : null),
        h('div.work-title', displayTitle(w)),
        h('div.hero-sub', { style: { fontSize: '16px' } }, [w.series && numberLabel(w) && !displayTitle(w).startsWith(w.series) ? `${w.series} ${numberLabel(w)}` : '', (w.authors || []).join(', '), w.year, w.publisher].filter(Boolean).join(' · ')),
        w.description ? h('div.prose.selectable', { style: { maxWidth: '780px', margin: '18px 0 20px', fontSize: '15px', color: 'var(--text-2)' } }, w.description.split(/\n{2,}/).map((t) => h('p', t))) : h('p.faint', { style: { margin: '18px 0' } }, 'Sem descrição.'),
        h('div.row.wrap', { style: { gap: '10px' } },
          w.file ? button(st === 'reading' ? (p?.pages ? `Continuar · pág. ${(p.page ?? 0) + 1}` : `Continuar${p?.label ? ` · ${p.label}` : ''}`) : st === 'finished' ? 'Ler de novo' : 'Ler', { kind: 'primary', size: 'large', iconName: 'book-open', onClick: () => read(w) }) : pendingBadge(w),
          ...(onMobile() || w.mine ? [] : downloadButtons(w)),
          offDesktop() || w.mine ? null : kindleButton(w),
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
    finished: works().filter((w) => readingState(S.progress[w.id]) === 'finished').sort((a, b) => (S.progress[b.id].updatedAt || 0) - (S.progress[a.id].updatedAt || 0)),
    next: nextUp(shownCatalog(), S.progress, 100).map((x) => x.work),
  };
  const labels = { reading: 'Lendo agora', finished: 'Lidas', next: 'Próximas da série' };
  if (hasShelf()) { lists.mine = shelfWorks(); labels.mine = 'Minhas obras'; }
  if (hasOffline()) { lists.device = (S.offline.items || []).filter((i) => workById(i.workId)); labels.device = 'No aparelho'; }
  if (hasRequests()) { lists.requests = openRequests(); labels.requests = 'Pedidos'; }
  const list = lists[tab] || [];
  return h('div.page',
    h('div.page-head', h('h1', 'Minha estante'), h('span.spacer'),
      h('div.segmented', Object.keys(labels).map((k) => h(`button${tab === k ? '.active' : ''}`, { onclick: () => go('reading', { tab: k }, { push: false }) }, `${labels[k]} (${lists[k].length})`)))),
    tab === 'mine' ? shelfPanel() : tab === 'device' ? offlinePanel() : tab === 'requests' ? requestsPanel() : list.length ? bookGrid(list) : emptyState('bookmark', { reading: 'Nenhuma leitura em andamento', finished: 'Nada lido ainda', next: 'Nenhuma próxima por enquanto' }[tab],
      { reading: 'Abra qualquer obra: o progresso é salvo sozinho, página por página.', finished: 'As obras terminadas aparecem aqui (ou use "Marcar como lida").', next: 'Termine uma obra de uma série e a seguinte aparece aqui.' }[tab]));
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
function applyRequests(st) {
  if (!st || !st.ok) return;
  const was = hasRequests();
  S.requests = { enabled: !!st.enabled, to: st.to || '', list: st.list || [] };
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
      `Coloque aqui as suas próprias HQs e livros para ler neste ${device()} e em qualquer outro em que você entrar com a mesma conta. O Alexandria cria um canal privado só seu no Telegram para guardá-los: ninguém mais vê, e o acervo não muda.`,
      busyButton('Criar minha estante', { kind: 'primary', iconName: 'plus', busyLabel: 'Criando…' }, async () => {
        const r = await api.shelf.create();
        if (r?.error) toast('error', r.error); else toast('success', 'Estante criada. Agora é só adicionar as suas obras.');
      }));
  }
  const works = shelfWorks();
  const jobs = st.jobs || [];
  return h('div.col.shelf-drop', { style: { gap: '18px' } },
    h('div.shelf-bar',
      h('p.muted.grow', works.length ? `${plural(works.length, 'obra sua', 'obras suas')} num canal privado do Telegram que só você vê. Também ${works.length === 1 ? 'aparece' : 'aparecem'} em HQs, Livros e Revistas.${canDropOnShelf() ? ' Para adicionar várias de uma vez, arraste arquivos ou pastas para esta tela.' : ''}` : `Suas HQs e livros ficam num canal privado do Telegram que só você vê, e aparecem em todo aparelho em que você entrar com a mesma conta.${canDropOnShelf() ? ' Arraste arquivos ou pastas para esta tela, ou use o botão.' : ''}`),
      busyButton('Adicionar obra', { kind: 'primary', iconName: 'plus', busyLabel: 'Abrindo…' }, () => addToShelf())),
    jobs.length ? section('Enviando', h('div.dl-list', jobs.map(shelfJobRow))) : null,
    claudePanel(works),
    works.length ? mineBody(works) : h('div.empty-line', icon('bookmark'), 'Nenhuma obra sua ainda. Use "Adicionar obra" e escolha um arquivo CBZ, CBR, PDF, EPUB…'));
}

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

// ── Capa de uma obra da estante (só no desktop) ──────────────────────────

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

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

/** As capas que o Claude achou e que ainda esperam a escolha mudaram: a tela guarda de quais obras são. */
const setPendingCovers = (r) => { if (S.claude && Array.isArray(r?.pendingIds)) S.claude.pendingIds = r.pendingIds; };

/**
 * A escolha da capa de uma obra, igual em todo lugar em que aparece (a janela "Trocar capa" e
 * cada linha da revisão de uma pesquisa): a capa atual, já marcada; a que veio do arquivo; as que
 * o Claude achou; e uma imagem do computador (pelo quadro "Do computador" ou arrastando).
 * Nada muda na obra aqui: value() diz o que a pessoa escolheu.
 *   found: [{ name, url, width, height, label, source }]  as imagens achadas
 *   big: quadros grandes (a janela da capa); sem ele, miniaturas (a linha de uma obra)
 *   original: oferecer também a capa que veio do arquivo
 *   extra: quadros a mais no fim (ex.: "Procurar com o Claude")
 *   onDrop(item): excluir uma imagem achada das guardadas (devolve false se não deu)
 */
function coverChoice(w, { found = [], big = false, original = false, extra = [], onChange = () => {}, onDrop = null } = {}) {
  let items = found.slice();
  let file = null;  // { url, name }: a imagem do computador
  let all = big;    // nas miniaturas, só as 4 primeiras achadas até pedir para ver todas
  let chosen = !w.cover && items.length ? `found:${items[0].name}` : 'current';
  const grid = h(`div.pick-grid${big ? '' : '.thumbs'}`, { role: 'group', 'aria-label': `Capa de ${displayTitle(w)}` });
  const image = (src, alt) => h('img', { src, alt, loading: 'lazy', decoding: 'async', draggable: false });
  const tile = (key, { img, cap, src, tip, drop }) => {
    const b = h(`button.pick${chosen === key ? '.chosen' : ''}`, { type: 'button', title: tip, 'aria-pressed': String(chosen === key), dataset: { key }, onclick: () => { chosen = key; paint(); onChange(); } },
      h('span.pick-img', img, h('span.pick-mark', icon('check'))),
      h('span.pick-cap.ellipsis', cap),
      big && src ? h('span.pick-src.small.faint.ellipsis', src) : null);
    if (!drop) return b;
    return h('div.pick-wrap', b, h('button.pick-x', { type: 'button', title: 'Excluir esta imagem das guardadas', 'aria-label': `Excluir das guardadas a imagem de ${cap}`, onclick: drop }, icon('x')));
  };
  const add = (key, iconName, cap, src, tip, onclick) => h('button.pick.add', { type: 'button', title: tip, dataset: { key }, onclick },
    h('span.pick-img', typeof iconName === 'string' ? icon(iconName) : iconName), h('span.pick-cap', cap), big && src ? h('span.pick-src.small.faint', src) : null);
  const setFile = (f) => {
    if (file) URL.revokeObjectURL(file.url);
    file = { url: URL.createObjectURL(f), name: f.name };
    chosen = 'file';
    paint();
    onChange();
  };
  const paint = () => {
    const focused = grid.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const cur = w.cover;
    const kids = [tile('current', {
      img: cur ? image(imageUrl(cur), 'Capa atual') : h('span.small.faint', 'Sem capa'),
      cap: big ? (cur ? 'Capa atual' : 'Sem capa') : cur ? 'atual' : 'sem capa', src: 'fica como está',
      tip: cur ? 'Manter a capa que a obra já tem' : 'Deixar a obra sem capa',
    })];
    if (original && w.coverOriginal) {
      kids.push(tile('original', { img: image(imageUrl(w.coverOriginal), 'Capa que veio do arquivo'), cap: big ? 'Do arquivo' : 'do arquivo', src: 'veio com a obra', tip: 'Voltar à capa que veio do arquivo. A capa de agora sai da sua estante.' }));
    }
    const shown = all ? items : items.slice(0, 4);
    for (const it of shown) {
      const where = it.label || hostOf(it.source) || 'Imagem';
      kids.push(tile(`found:${it.name}`, {
        img: image(it.url, `Capa achada em ${where}`), cap: where, src: 'achada pelo Claude',
        tip: [where, `${it.width} × ${it.height}`, 'achada pelo Claude'].join(' · '),
        drop: onDrop ? async (e) => {
          e.stopPropagation();
          if ((await onDrop(it)) === false) return;
          items = items.filter((x) => x !== it);
          if (chosen === `found:${it.name}`) chosen = 'current';
          paint();
          onChange();
        } : null,
      }));
    }
    if (items.length > shown.length) kids.push(add('more', h('b', `+${items.length - shown.length}`), 'ver todas', '', 'Mostrar todas as imagens que o Claude achou', () => { all = true; paint(); }));
    if (file) kids.push(tile('file', { img: image(file.url, 'Imagem do computador'), cap: big ? 'Do computador' : 'do PC', src: file.name, tip: file.name }));
    kids.push(add('upload', 'upload', big ? (file ? 'Outra do computador' : 'Do computador') : file ? 'outra' : 'do PC', 'ou arraste para cá', 'Escolher uma imagem deste computador para ser a capa (ou arrastar uma para cá)',
      async () => { const f = await pickImageFile(); if (f) setFile(f); }));
    grid.replaceChildren(...kids, ...extra.filter(Boolean));
    if (focused) grid.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  };
  // Arrastar uma imagem para cima das capas vale como "Do computador"
  grid.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  grid.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
    if (f) setFile(f); else toast('info', 'Solte uma imagem (JPG, PNG, WebP…) para usar como capa.');
  });
  paint();
  return {
    el: grid,
    /** null: fica como está. Senão { kind: 'original' } | { kind: 'found', item } | { kind: 'file', url, name }. */
    value() {
      if (chosen === 'original') return { kind: 'original' };
      if (chosen === 'file') return file ? { kind: 'file', url: file.url, name: file.name } : null;
      const it = items.find((x) => `found:${x.name}` === chosen);
      return it ? { kind: 'found', item: it } : null;
    },
    /** Chegaram outras imagens achadas (o Claude procurou de novo). */
    setFound(list) {
      items = list.slice();
      if (!items.some((x) => `found:${x.name}` === chosen) && chosen.startsWith('found:')) chosen = 'current';
      if (!w.cover && items.length && chosen === 'current') chosen = `found:${items[0].name}`;
      paint();
      onChange();
    },
    /** A imagem do computador não é mais necessária (já foi enviada, ou a pessoa desistiu). */
    dispose() { if (file) URL.revokeObjectURL(file.url); file = null; },
  };
}

/** Excluir das guardadas uma imagem que o Claude achou para uma obra. Devolve false se não deu. */
async function dropFoundCover(workId, item) {
  const r = await api.shelf.claude.dropCover(workId, item.name);
  if (r?.error) { toast('error', r.error); return false; }
  setPendingCovers(r);
  return true;
}

/**
 * A janela da capa de uma obra: todas as origens lado a lado (a atual, a do arquivo, as que o
 * Claude achou e ainda esperam, uma do computador) e, com o Claude instalado, "Procurar com o
 * Claude" para ele achar só a capa. onChanged(obra): a capa mudou (quem abriu atualiza a sua imagem).
 */
async function coverDialog(w0, { onChanged } = {}) {
  const w = shelfWorks().find((x) => x.id === w0.id) || w0;
  if (hasClaude() && !S.claude) await loadClaude();
  const canAsk = hasClaude() && !!S.claude?.path;
  let found = [];
  if (hasClaude()) found = (await api.shelf.claude.covers([w.id]))?.covers?.[0]?.items || [];
  const hadFound = found.length > 0;
  let asked = false;
  const use = button('Usar esta capa', { kind: 'primary', iconName: 'check' });
  const hint = h('span.small.muted.grow');
  const note = h('p.small.muted');
  const paint = () => {
    const v = choice.value();
    use.disabled = !v;
    hint.textContent = !v ? 'A capa atual está marcada. Clique em outra para trocar.' : v.kind === 'original' ? 'A capa de agora sai da sua estante.' : w.cover ? 'A capa que veio do arquivo continua guardada.' : '';
  };
  let asking = false;
  const askTile = canAsk ? h('button.pick.add', { type: 'button', dataset: { key: 'ask' }, title: 'O Claude procura a capa desta edição na internet e você escolhe. Leva até um minuto e gasta do seu plano do Claude.', onclick: async () => {
    if (asking) return;
    asking = true;
    askTile.disabled = true;
    try {
      const r = await api.shelf.claude.findCover(w.id);
      if (r?.canceled) return;
      if (r?.error) { toast('error', r.error); return; }
      setPendingCovers(r);
      asked = true;
      choice.setFound(r.covers?.[0]?.items || []);
      note.textContent = r.summary || '';
    } finally {
      asking = false;
      askTile.disabled = false;
    }
  } }, h('span.pick-img', icon('sparkles')), h('span.pick-cap', 'Procurar com o Claude'), h('span.pick-src.small.faint', 'leva até 1 minuto')) : null;
  const choice = coverChoice(w, { found, big: true, original: true, extra: [askTile], onChange: paint, onDrop: (item) => dropFoundCover(w.id, item) });
  let closeIt = () => {};
  // Esta janela pode abrir por cima de "Editar ficha": o Esc fecha só ela
  const onEsc = (e) => { if (e.key === 'Escape' && !claudeCover) { e.stopPropagation(); closeIt(null); } };
  window.addEventListener('keydown', onEsc, true);
  const v = await modal({
    title: `Capa · ${displayTitle(w)}`, iconName: 'image', wide: true, dismissValue: null,
    body: (close) => {
      closeIt = close;
      use.addEventListener('click', () => { const picked = choice.value(); if (picked) close(picked); });
      paint();
      return h('div.col', { style: { gap: '14px' } },
        h('p.small.muted', 'Clique na imagem que você quer usar como capa.', hadFound ? ' As que o Claude achou ficam guardadas até você escolher; o × exclui a que não servir.' : ''),
        choice.el, note,
        h('div.row.wrap', { style: { gap: '8px' } }, hint, button('Cancelar', { onClick: () => close(null) }), use));
    },
  });
  window.removeEventListener('keydown', onEsc, true);
  if (!v) { choice.dispose(); return false; }
  const progress = shelfProgress();
  try {
    let r;
    if (v.kind === 'original') {
      progress.show('Voltando à capa que veio do arquivo…', displayTitle(w));
      r = await api.shelf.resetCover(w.id);
    } else {
      progress.show('Enviando a capa…', v.kind === 'file' ? v.name : displayTitle(w));
      r = await sendCover(w.id, v.kind === 'found' ? v.item.url : v.url);
    }
    if (!r?.ok) { toast('error', r?.error || 'Não foi possível trocar a capa.'); return false; }
    // A escolha foi feita: as imagens achadas para esta obra não precisam mais ficar guardadas
    if (hadFound || asked) setPendingCovers(await api.shelf.claude.coversDone([w.id]));
    toast('success', v.kind === 'original' ? 'A obra voltou à capa que veio do arquivo.' : w.cover ? 'Capa trocada. A que veio do arquivo continua guardada: para voltar a ela, use "Trocar capa".' : 'Capa colocada.');
    if (r.work) onChanged?.(r.work);
    repaintMine();
    return true;
  } finally {
    progress.hide();
    choice.dispose();
  }
}

// ── Pesquisar com o Claude: a ficha e a capa (só no desktop) ─────────────

const hasClaude = () => hasShelf() && !!api.shelf.claude;

async function loadClaude() {
  const [st, found] = await Promise.all([api.shelf.claude.state(), api.shelf.claude.find()]);
  S.claude = { ...(st?.ok ? st : {}), path: found?.path || null, version: found?.version || null };
  repaintMine();
}

// O modelo aparece pelo nome, com o que muda na prática ao lado
const QUALITY_LABEL = { '': 'Padrão do Claude Code', sonnet: 'Sonnet · equilibrado (recomendado)', opus: 'Opus · o mais capaz (gasta mais do plano)', haiku: 'Haiku · o mais rápido (gasta menos)' };
// O que está digitado na busca, o filtro e as obras marcadas em Minhas obras
const M = { q: '', filter: 'all', checked: new Set() };
let paintClaudeAction = () => {};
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

/** "8 fichas atualizadas · 3 obras com capa para escolher" */
const researchLine = (last, covers) => [
  last.applied ? plural(last.applied, 'ficha atualizada', 'fichas atualizadas') : 'nenhuma ficha mudou',
  covers.length ? plural(covers.length, 'obra com capa para escolher', 'obras com capa para escolher') : '',
].filter(Boolean).join(' · ');

/** A faixa do Claude em Minhas obras: o que ele faz, quantas fichas já pesquisou e o botão. */
function claudePanel(works) {
  paintClaudeAction = () => {};
  if (!hasClaude() || !works.length) return null;
  if (S.claude === undefined) { S.claude = null; loadClaude(); }
  if (!S.claude) return null;
  const line = (...kids) => h('div.claude-panel', h('div.row.wrap', { style: { gap: '12px' } }, ...kids));
  const name = h('b', 'Pesquisar com o Claude');
  if (!S.claude.path) {
    return line(icon('sparkles'), name, h('span.small.muted.grow', 'Para usar, instale o Claude Code neste computador e entre na sua conta uma vez.'),
      button('Como instalar', { size: 'small', iconName: 'external', onClick: () => api.openExternal('https://docs.claude.com/en/docs/claude-code/setup') }),
      busyButton('Já instalei: procurar de novo', { size: 'small', kind: 'ghost', iconName: 'refresh' }, () => loadClaude()));
  }
  // A janela da pesquisa foi recolhida ("Continuar usando o app"): a faixa mostra o andamento e, no fim, chama para rever
  if (cw?.hidden) {
    if (cw.ready) {
      return line(icon('sparkles'), h('b', 'Pesquisa pronta'), h('span.small.muted.grow', researchLine(cw.result.last, cw.result.covers)),
        button('Rever', { size: 'small', kind: 'primary', iconName: 'arrow-right', onClick: resumeClaudeWindow }));
    }
    return line(icon('loader', 'spin'), h('b.claude-run-text', S.claudeBusy?.message || 'O Claude está pesquisando…'), h('span.small.muted.grow.ellipsis.claude-run-detail', S.claudeBusy?.detail || ''),
      button('Abrir', { size: 'small', title: 'Voltar à janela da pesquisa', onClick: resumeClaudeWindow }),
      button('Parar', { size: 'small', iconName: 'x', onClick: () => api.shelf.claude.stop() }));
  }
  const done = works.filter((w) => w.claudeReview).length;
  const left = works.length - done;
  const batch = S.claude.batch || 10;
  const pct = (done / Math.max(1, works.length)) * 100;
  const max = S.claude.batchMax || 50;
  const last = S.claude.last;
  const waiting = (S.claude.pendingIds || []).filter((id) => works.some((w) => w.id === id)).length;
  // Um botão só: com obras marcadas nas capas ele pesquisa as marcadas; sem nenhuma, as próximas.
  // O clique abre a janela da pesquisa, que começa conferindo o que vai ser pesquisado e com qual modelo.
  const action = h('span.claude-action');
  paintClaudeAction = () => {
    const n = M.checked.size;
    action.replaceChildren(...(n
      ? [button(`Pesquisar ${n === 1 ? 'a obra marcada' : `as ${n} marcadas`}`, { size: 'small', kind: 'primary', iconName: 'sparkles', disabled: n > max, title: n > max ? `O máximo por vez é ${max}: desmarque algumas` : 'Vale também para obras já pesquisadas: o Claude pesquisa de novo', onClick: () => researchWithClaude(works, [...M.checked]) })]
      : left ? [button(`Pesquisar as próximas ${Math.min(batch, left)}`, { size: 'small', kind: 'primary', iconName: 'sparkles', title: 'Para escolher quais, marque as obras nas capas, aqui embaixo', onClick: () => researchWithClaude(works, null) })] : []));
  };
  paintClaudeAction();
  return line(icon('sparkles'), name,
    h('span.small.muted', { title: 'O Claude pesquisa cada obra na internet, preenche a ficha e procura a capa' }, 'ficha e capa'),
    h('div.review-meter', { title: `${Math.round(pct)}%` }, h('div', { style: { width: `${pct}%` } })),
    h('span.small.muted', left ? `${done} de ${works.length} já pesquisadas` : `as ${works.length} já pesquisadas`),
    h('span.spacer'),
    last ? button(waiting ? `Última pesquisa · ${plural(waiting, 'capa para escolher', 'capas para escolher')}` : 'Última pesquisa', { size: 'small', kind: 'ghost', iconName: 'clock', title: `Ver o que o Claude mudou na última pesquisa${waiting ? ' e escolher as capas que ficaram guardadas' : ''} (${reportLine(last)})`, onClick: openLastResearch }) : null,
    action);
}

/**
 * "Pesquisar com o Claude" na página de uma obra. A situação do Claude (instalado? qual modelo?)
 * só era carregada em Minhas obras: quem chegava à obra por outro caminho clicava e nada acontecia.
 */
async function searchWorkWithClaude(w) {
  if (!S.claude) await loadClaude();
  if (!S.claude?.path) { toast('info', 'Para pesquisar com o Claude, instale o Claude Code neste computador e entre na sua conta uma vez. Depois tente de novo.'); return; }
  researchWithClaude(shelfWorks(), [w.id]);
}

// ── A janela da pesquisa: uma só, do começo ao fim ───────────────────────
//
//   1 Conferir   o que vai ser pesquisado e com qual modelo
//   2 Pesquisar  o andamento; dá para parar, ou recolher a janela e continuar usando o app
//   3 Rever      uma obra por linha: a capa (atual, achadas, do computador) ao lado do que mudou na ficha
//   Pronto       o fecho: quantas fichas e quantas capas

const CW_STEPS = ['Conferir', 'Pesquisar', 'Rever'];
let cw = null; // a janela aberta (ou recolhida) enquanto a pesquisa não foi revista
let closeLaterToast = null; // o aviso de "ficam guardadas": some quando a janela abre de novo, para não cobrir o rodapé dela

/** Cria a janela (vazia). show() troca o miolo sem fechar; hide()/restore() recolhem e trazem de volta. */
function openClaudeWindow() {
  closeLaterToast?.();
  closeLaterToast = null;
  const title = h('h2.grow');
  const x = button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Fechar', onClick: () => win.onDismiss?.() });
  const steps = h('div.wiz-steps');
  const body = h('div.body');
  const foot = h('footer');
  const box = h('div.modal.wide.wiz', { role: 'dialog', 'aria-modal': 'true' }, h('header', icon('sparkles'), title, x), steps, body, foot);
  const backdrop = h('div.modal-backdrop', { onmousedown: (e) => { if (e.target === backdrop) win.onDismiss?.(); } }, box);
  const onKey = (e) => { if (e.key === 'Escape' && !win.hidden) { e.stopPropagation(); win.onDismiss?.(); } };
  const win = {
    hidden: false, running: false, ready: false, result: null, busyText: null, busySub: null, onDismiss: null,
    /** heading: o título; step: 0 a 2, ou 3 quando tudo foi feito; onDismiss: o que o X, o Esc e o clique fora fazem (null: nada). */
    show({ heading, step, content, actions = [], onDismiss = null }) {
      title.textContent = heading;
      steps.setAttribute('aria-label', step < CW_STEPS.length ? `Passo ${step + 1} de ${CW_STEPS.length}: ${CW_STEPS[step]}` : 'Todos os passos feitos');
      steps.replaceChildren(...CW_STEPS.flatMap((name, i) => [
        i ? h('span.wiz-line') : null,
        h(`span.wiz-step${i < step ? '.done' : i === step ? '.on' : ''}`, i === step ? { 'aria-current': 'step' } : {}, h('i', i < step ? icon('check') : String(i + 1)), name),
      ]).filter(Boolean));
      body.replaceChildren(...[content].flat().filter(Boolean));
      body.scrollTop = 0;
      foot.replaceChildren(...actions.filter(Boolean));
      foot.style.display = actions.filter(Boolean).length ? '' : 'none';
      win.onDismiss = onDismiss;
      x.style.display = onDismiss ? '' : 'none';
    },
    hide() { win.hidden = true; backdrop.remove(); },
    restore() { win.hidden = false; if (!backdrop.isConnected) document.body.append(backdrop); },
    close() {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (cw === win) cw = null;
      repaintMine();
    },
  };
  document.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  return win;
}

/** Traz de volta a janela recolhida; se a pesquisa terminou nesse meio tempo, já no passo Rever. */
function resumeClaudeWindow() {
  if (!cw) return;
  cw.closeToast?.(); // o aviso "O Claude terminou" já fez o seu papel
  cw.closeToast = null;
  cw.restore();
  if (cw.ready) { cw.ready = false; claudeReview(cw.result); }
  repaintMine();
}

/**
 * Abre a janela da pesquisa. Com obras marcadas (ids), pesquisa essas; sem, as próximas ainda
 * não pesquisadas (a pessoa diz quantas). Com uma pesquisa em andamento ou esperando a revisão,
 * só traz a janela de volta.
 */
function researchWithClaude(works, ids) {
  if (cw) { resumeClaudeWindow(); return; }
  cw = openClaudeWindow();
  const win = cw;
  const picked = ids ? ids.map((id) => works.find((w) => w.id === id)).filter(Boolean) : null;
  const left = works.filter((w) => !w.claudeReview).length;
  const max = Math.min(S.claude.batchMax || 50, left || 1);
  const start = Math.min(S.claude.batch || 10, max);
  const many = h('input.input', { type: 'number', min: 1, max, step: 1, value: start, 'aria-label': 'Quantas fichas pesquisar agora', style: { width: '72px' } });
  const model = modelSelect({ value: S.claude.model || '', labels: QUALITY_LABEL, onChange: async (m) => {
    const r = await api.settings.set({ claudeModel: m });
    if (r?.error) { toast('error', r.error); return false; }
    S.settings = r.settings;
    S.claude.model = m;
    return true;
  } });
  model.style.minWidth = 'min(340px, 100%)'; // o nome inteiro do modelo, sem cortar
  const amount = () => Math.round(Number(many.value));
  const valid = () => !!picked || (Number.isFinite(amount()) && amount() >= 1 && amount() <= max);
  const count = () => (picked ? picked.length : amount());
  const heading = () => (valid() ? `Pesquisar ${count() === 1 ? '1 obra' : `${count()} obras`} com o Claude` : 'Pesquisar com o Claude');
  const hint = h('span.small.faint');
  const go = button('Pesquisar', { kind: 'primary', iconName: 'sparkles', onClick: async () => {
    if (!valid()) return;
    if (!picked && amount() !== (S.claude.batch || 10)) {
      const r = await api.settings.set({ reviewBatch: amount() });
      if (r?.error) { toast('error', r.error); return; }
      S.settings = r.settings;
      S.claude.batch = amount();
    }
    claudeSearch(picked ? picked.map((w) => w.id) : null, heading());
  } });
  const paint = () => {
    go.disabled = !valid();
    go.lastChild.textContent = valid() ? `Pesquisar ${count() === 1 ? '1 obra' : `${count()} obras`}` : 'Pesquisar';
    hint.textContent = valid() ? `de ${left} ainda não pesquisadas, começando pelas que têm menos dados` : `Escolha de 1 a ${max}.`;
  };
  many.addEventListener('input', paint);
  paint();
  win.show({
    heading: picked ? heading() : 'Pesquisar com o Claude', step: 0, onDismiss: () => win.close(),
    content: [
      h('p.small.muted', 'O Claude é uma inteligência artificial. Ele pesquisa cada obra na internet, preenche a ficha (autores, editora, ano, gênero e sinopse) e procura a capa. O que você escreveu à mão fica como está, e nenhuma capa muda sem você escolher.'),
      picked
        ? h('div.col', { style: { gap: '4px' } }, h('span.label', picked.length === 1 ? 'Vai pesquisar' : `Vai pesquisar estas ${picked.length}`),
          h('div.small', picked.slice(0, 8).map((w) => h('div.ellipsis', displayTitle(w))), picked.length > 8 ? h('div.faint', `e mais ${picked.length - 8}`) : null))
        : h('div.row.wrap', { style: { gap: '10px' } }, h('span.label', 'Quantas fichas agora'), many, hint),
      h('div.row.wrap', { style: { gap: '10px' } }, h('span.label', 'Modelo'), model),
      h('p.small.faint', 'Pode levar alguns minutos e gasta do seu plano do Claude. No fim, você revê o que mudou em cada ficha e escolhe as capas.'),
    ],
    actions: [button('Cancelar', { onClick: () => win.close() }), go],
  });
  go.focus();
}

/** Passo 2: o Claude pesquisa. A janela fica aberta com o andamento, ou recolhida numa faixa de Minhas obras. */
async function claudeSearch(ids, heading) {
  const win = cw;
  const text = h('div', { style: { fontWeight: 600 } }, 'O Claude está pesquisando…');
  const sub = h('div.small.faint');
  Object.assign(win, { running: true, busyText: text, busySub: sub });
  win.show({
    heading, step: 1,
    content: h('div.wiz-busy', { 'aria-live': 'polite' },
      h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)),
      h('div.progress.signal.indeterminate', h('div')),
      h('p.small.faint', 'O Claude está procurando na internet: vai preencher as fichas e procurar as capas. Pode levar alguns minutos. Só os nomes dos arquivos e os dados já conhecidos vão para ele.')),
    actions: [
      button('Continuar usando o app', { iconName: 'minimize', title: 'Recolhe esta janela: a pesquisa segue, e você acompanha (e para, se quiser) em Minha estante › Minhas obras', onClick: () => {
        win.hide();
        repaintMine();
        toast('info', 'O Claude continua pesquisando. O andamento fica em Minha estante › Minhas obras, e aviso aqui quando terminar.');
      } }),
      button('Parar', { iconName: 'x', onClick: () => api.shelf.claude.stop() }),
    ],
  });
  let r;
  try { r = await api.shelf.claude.run(ids ? { ids } : undefined); } catch (err) { r = { error: err?.message || 'A pesquisa não pôde ser feita.' }; }
  Object.assign(win, { running: false, busyText: null, busySub: null });
  if (r?.canceled || r?.error || r?.empty) {
    toast(r.error ? 'error' : 'info', r.error || (r.canceled ? 'Pesquisa parada. Nada foi gravado.' : 'Não há obras para pesquisar.'));
    win.close();
    return;
  }
  const { covers, ...state } = r;
  S.claude = { ...S.claude, ...state };
  for (const id of ids || []) M.checked.delete(id);
  win.result = { last: r.last, covers: covers || [], heading };
  if (win.hidden) {
    win.ready = true;
    repaintMine();
    win.closeToast = toast('success', `O Claude terminou: ${researchLine(r.last, covers || [])}.`, { action: { label: 'Rever', run: resumeClaudeWindow }, timeout: 15000 });
  } else {
    claudeReview(win.result);
    repaintMine();
  }
}

/** A última pesquisa de novo, no passo Rever: o que mudou em cada ficha e as capas que ficaram guardadas. */
async function openLastResearch() {
  if (cw) { resumeClaudeWindow(); return; }
  const last = S.claude?.last;
  if (!last) return;
  const r = await api.shelf.claude.covers();
  if (cw) { resumeClaudeWindow(); return; }
  cw = openClaudeWindow();
  claudeReview({ last, covers: r?.covers || [], heading: 'Última pesquisa com o Claude', older: true });
}

/**
 * Passo 3: rever. Uma obra por linha, com a capa (a atual, as achadas e uma do computador) ao lado
 * do que mudou na ficha. As fichas já estão gravadas (cada uma pode ser desfeita); as capas só
 * mudam ao concluir. "Decidir depois" fecha sem perder as capas achadas.
 */
function claudeReview({ last, covers, heading, older = false }) {
  const win = cw;
  const found = new Map(covers.map((c) => [c.id, c.items]));
  const rows = last.items.map((it) => ({ it, w: shelfWorks().find((x) => x.id === it.id) || null, found: found.get(it.id) || [], open: false, more: false, kept: [], choice: null, el: h('div') }));
  // Capas guardadas de pesquisas anteriores (a ficha delas não é desta pesquisa): entram no fim, só para escolher a capa
  if (older) {
    for (const c of covers) {
      if (rows.some((r) => r.it.id === c.id)) continue;
      rows.push({ it: { id: c.id, title: c.title, confidence: '', note: '', fields: [], changes: [], older: true }, w: shelfWorks().find((x) => x.id === c.id) || null, found: c.items, open: false, more: false, kept: [], choice: null, el: h('div') });
    }
  }
  const changed = (r) => r.it.fields.length > 0 && !r.it.undone;
  const group = (r) => (r.found.length ? 'cover' : r.it.fields.length ? 'ficha' : 'same');
  let filter = 'all';

  const info = h('span.small.muted', { style: { marginRight: 'auto' } });
  const later = button('Decidir depois', { title: 'Fecha sem mexer nas capas. As que o Claude achou ficam guardadas: para escolher depois, use "Última pesquisa" em Minhas obras.', onClick: () => leave() });
  const go = button('Concluir', { kind: 'primary', iconName: 'check', onClick: () => conclude() });
  const paintFoot = () => {
    const picks = rows.filter((r) => r.choice?.value()).length;
    const fichas = rows.filter(changed).length;
    const waiting = rows.some((r) => r.found.length);
    info.textContent = [fichas ? `${plural(fichas, 'ficha atualizada', 'fichas atualizadas')} (já ${fichas === 1 ? 'gravada' : 'gravadas'})` : 'Nenhuma ficha mudou', picks ? plural(picks, 'capa vai mudar', 'capas vão mudar') : waiting ? 'nenhuma capa escolhida' : ''].filter(Boolean).join(' · ');
    go.lastChild.textContent = picks ? `Trocar ${plural(picks, 'capa', 'capas')} e concluir` : 'Concluir';
    go.title = waiting ? 'As capas achadas que você não escolher deixam de ficar guardadas' : '';
    later.style.display = waiting ? '' : 'none';
  };

  const makeChoice = (r) => coverChoice(r.w, {
    found: r.found, onChange: paintFoot,
    onDrop: async (item) => {
      if (!(await dropFoundCover(r.w.id, item))) return false;
      r.found = r.found.filter((x) => x.name !== item.name);
      // Uma obra que só estava aqui pelas capas guardadas sai da lista quando a última é excluída
      if (r.it.older && !r.found.length) rows.splice(rows.indexOf(r), 1);
      setTimeout(() => { paintRow(r); paintSeg(); paintList(); paintFoot(); }, 0);
      return true;
    },
  });
  const undo = async (r) => {
    const res = await api.shelf.claude.undo(r.it.id);
    if (res?.error) { toast('error', res.error); return; }
    S.claude.last = res.last;
    r.it = res.last.items.find((x) => x.id === r.it.id) || { ...r.it, undone: true, canUndo: false };
    r.kept = res.kept || [];
    paintRow(r);
    paintFoot();
    setTimeout(() => paintRow(r), 250); // a estante avisa a ficha de volta logo depois
  };
  const fichaBody = (r) => {
    const it = r.it;
    if (it.undone) return h('p.small.muted', { style: { marginTop: '6px' } }, 'Desfeito: a ficha voltou ao que era antes da pesquisa.', r.kept.length ? ` Ficou como você deixou depois: ${r.kept.map(fieldLabel).join(', ')}.` : '');
    if (it.older) return h('p.small.faint', { style: { marginTop: '6px' } }, 'As capas desta obra ficaram guardadas de uma pesquisa anterior.');
    if (!it.fields.length) return h('p.small.faint', { style: { marginTop: '6px' } }, 'O Claude não achou nada melhor do que já estava.');
    const all = it.changes?.length ? it.changes : it.fields.map((f) => ({ field: f, now: '', next: '' }));
    const shown = r.more ? all : all.slice(0, 3);
    return [
      h('div.rev-changes', shown.flatMap((c) => [h('span.label', fieldLabel(c.field)), h('span', c.now ? h('s', fieldValue(c.field, c.now)) : null, fieldValue(c.field, c.next) || (it.changes?.length ? '—' : 'mudou'))])),
      all.length > shown.length ? h('button.link-btn', { type: 'button', style: { marginTop: '4px' }, onclick: () => { r.more = true; paintRow(r); } }, `+${plural(all.length - shown.length, 'campo', 'campos')}: ${all.slice(3).map((c) => fieldLabel(c.field)).join(', ')}`) : null,
    ];
  };
  function paintRow(r) {
    const it = r.it;
    const title = it.title || '—';
    const undoBtn = it.canUndo && !it.undone && r.w ? busyButton('Desfazer', { size: 'small', kind: 'ghost', iconName: 'undo', busyLabel: 'Desfazendo…', title: 'Devolve a ficha ao que era antes desta pesquisa. O que você mudou depois fica como está.' }, () => undo(r)) : null;
    const badge = changed(r) ? confidenceBadge(it.confidence) : null;
    if (!r.open) {
      const what = it.undone ? 'Ficha desfeita' : it.fields.length ? `Ficha: ${it.fields.map(fieldLabel).join(', ')}` : 'Ficha sem mudança';
      r.el.className = 'rev-row flat';
      r.el.replaceChildren(...[
        h('b.ellipsis', { style: { maxWidth: '300px' } }, title),
        h('span.small.muted.grow.ellipsis', `${what} · nenhuma capa achada`),
        badge,
        r.w ? button('Ver', { size: 'small', kind: 'ghost', iconName: 'chevron-down', title: 'Ver o que mudou na ficha e trocar a capa por uma imagem do computador', onClick: () => { r.open = true; r.choice = r.choice || makeChoice(r); paintRow(r); } }) : null,
        undoBtn,
      ].filter(Boolean));
      return;
    }
    r.el.className = 'rev-row';
    r.el.replaceChildren(...[
      h('div.row', { style: { gap: '8px' } }, h('b.ellipsis', title), r.w ? h('span.small.faint.ellipsis', subtitleOf(shelfWorks().find((x) => x.id === it.id) || r.w)) : null, h('span.spacer'), badge, undoBtn),
      it.note ? h('div.small.muted', it.note) : null,
      h('div.rev-cols',
        h('div', h('span.label', r.found.length ? `Capa · ${plural(r.found.length, 'achada', 'achadas')}` : 'Capa'), r.choice ? r.choice.el : h('p.small.faint', 'Esta obra não está mais na sua estante.')),
        h('div', h('span.label', it.older ? 'Ficha' : it.undone ? 'Ficha · desfeita' : it.fields.length ? `Ficha · ${plural(it.fields.length, 'campo mudou', 'campos mudaram')}` : 'Ficha · sem mudança'), fichaBody(r))),
    ].filter(Boolean));
  }

  const seg = h('div.segmented', { role: 'tablist', 'aria-label': 'Quais obras mostrar' });
  const list = h('div.rev-list');
  const by = (g) => rows.filter((r) => group(r) === g);
  function paintSeg() {
    const opts = [['all', `Todas (${rows.length})`], ['cover', `Capa para escolher (${by('cover').length})`], ['ficha', `Só ficha (${by('ficha').length})`], ['same', `Sem mudança (${by('same').length})`]]
      .filter(([k]) => k === 'all' || by(k).length);
    if (!opts.some(([k]) => k === filter)) filter = 'all';
    seg.style.display = opts.length < 3 ? 'none' : ''; // um grupo só: não há o que filtrar
    seg.replaceChildren(...opts.map(([k, label]) => h(`button${filter === k ? '.active' : ''}`, { type: 'button', role: 'tab', 'aria-selected': String(filter === k), onclick: () => { filter = k; paintSeg(); paintList(); } }, label)));
  }
  function paintList() {
    const kids = [];
    const part = (g, name) => { const rs = by(g); if (rs.length && (filter === 'all' || filter === g)) kids.push(h('div.label', `${name} · ${rs.length}`), ...rs.map((r) => r.el)); };
    part('cover', 'Capa para escolher');
    part('ficha', 'Só a ficha mudou');
    const same = by('same');
    if (same.length && filter === 'same') kids.push(h('div.label', `Sem mudança · ${same.length}`), ...same.map((r) => r.el));
    else if (same.length && filter === 'all') {
      kids.push(h('p.small.faint', `Sem mudança e sem capa achada: ${same.slice(0, 4).map((r) => r.it.title || '—').join(' · ')}${same.length > 4 ? ` · +${same.length - 4}` : ''}. `,
        h('button.link-btn', { type: 'button', onclick: () => { filter = 'same'; paintSeg(); paintList(); } }, 'ver')));
    }
    list.replaceChildren(...kids);
  }

  const dispose = () => { for (const r of rows) r.choice?.dispose(); };
  /** Fechar sem concluir: as fichas já estão gravadas; as capas achadas ficam guardadas para depois. */
  function leave() {
    const waiting = rows.some((r) => r.found.length);
    dispose();
    win.close();
    if (waiting) closeLaterToast = toast('info', 'As capas que o Claude achou ficam guardadas. Para escolher depois, abra "Última pesquisa" em Minhas obras.');
  }
  async function conclude() {
    const picks = rows.filter((r) => r.choice?.value()).map((r) => ({ r, v: r.choice.value() }));
    const fichas = rows.filter(changed).length;
    const failed = [];
    let done = 0;
    if (picks.length) {
      const text = h('div', { style: { fontWeight: 600 } });
      const sub = h('div.small.faint.ellipsis');
      const bar = h('div.progress.signal', h('div'));
      win.show({ heading, step: 2, content: h('div.wiz-busy', { 'aria-live': 'polite' }, h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)), bar) });
      for (let i = 0; i < picks.length; i++) {
        const { r, v } = picks[i];
        text.textContent = picks.length === 1 ? 'Enviando a capa…' : `Enviando a capa ${i + 1} de ${picks.length}…`;
        sub.textContent = r.it.title || '';
        bar.firstChild.style.width = `${Math.round((i / picks.length) * 100)}%`;
        let res;
        try { res = await sendCover(r.w.id, v.kind === 'found' ? v.item.url : v.url); } catch (err) { res = { ok: false, error: err?.message || 'Não foi possível trocar a capa.' }; }
        if (res.ok) done++; else failed.push({ id: r.it.id, text: `${r.it.title}: ${res.error}` });
      }
    }
    // Decidido: as imagens achadas destas obras não ficam mais guardadas (menos as que falharam, para tentar de novo)
    const decided = rows.filter((r) => r.found.length && !failed.some((f) => f.id === r.it.id)).map((r) => r.it.id);
    if (decided.length) setPendingCovers(await api.shelf.claude.coversDone(decided));
    dispose();
    win.show({
      heading, step: CW_STEPS.length, onDismiss: () => win.close(),
      content: h('div.wiz-done',
        h('div.ok-mark', icon('check')), h('h3', 'Pronto'),
        h('p.muted', [fichas ? plural(fichas, 'ficha atualizada', 'fichas atualizadas') : 'Nenhuma ficha mudou', done ? plural(done, 'capa trocada', 'capas trocadas') : ''].filter(Boolean).join(' · ')),
        failed.length ? h('div.banner.error', icon('x-circle'), h('div.text', failed.length === 1 ? `Esta capa não pôde ser trocada: ${failed[0].text}` : `${failed.length} capas não puderam ser trocadas. A primeira: ${failed[0].text}`, ' As imagens continuam guardadas: tente de novo em "Última pesquisa".')) : null,
        done ? h('p.small.faint', 'A capa que veio do arquivo continua guardada: para voltar a ela, abra a obra e use "Trocar capa".') : null),
      actions: [button('Fechar', { kind: 'primary', onClick: () => win.close() })],
    });
    repaintMine();
  }

  for (const r of rows) {
    if (r.w && r.found.length) { r.choice = makeChoice(r); r.open = true; }
    paintRow(r);
  }
  const when = new Date(last.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  if (!rows.some((r) => r.it.fields.length || r.found.length)) {
    win.show({
      heading, step: CW_STEPS.length, onDismiss: () => win.close(),
      content: [h('div.wiz-done', h('div.ok-mark', icon('check')), h('h3', 'Nada para mudar'),
        h('p.muted', { style: { maxWidth: '520px' } }, `O Claude pesquisou ${last.count === 1 ? 'a obra' : `as ${last.count} obras`} em ${when} e não achou nada melhor do que já estava ${last.count === 1 ? 'na ficha' : 'nas fichas'}, nem capas. ${last.count === 1 ? 'Ela fica marcada como pesquisada.' : 'Elas ficam marcadas como pesquisadas.'}`)),
      reportCost(last)],
      actions: [button('Fechar', { kind: 'primary', onClick: () => win.close() })],
    });
    return;
  }
  paintSeg();
  paintList();
  paintFoot();
  win.show({
    heading, step: 2, onDismiss: leave,
    content: [
      h('div.row.wrap', { style: { gap: '10px' } }, seg, h('span.small.faint.grow', `Pesquisa de ${when}. As fichas já estão gravadas; as capas só mudam ao concluir.${last.summary ? ` ${last.summary}` : ''}`)),
      list,
      reportCost(last),
    ],
    actions: [info, later, go],
  });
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
  const paintSel = () => {
    if (!pick) { selHost.replaceChildren(); paintClaudeAction(); return; }
    const n = M.checked.size;
    const list = visible();
    const free = list.filter((w) => !M.checked.has(w.id));
    paintClaudeAction();
    selHost.replaceChildren(...[
      n ? h('span.small', n > max ? `${n} marcadas: o máximo por vez é ${max}` : plural(n, 'obra marcada', 'obras marcadas'),
        // Uma pesquisa por vez: com uma em andamento ou esperando a revisão, o botão de pesquisar dá lugar a "Abrir" ou "Rever"
        cw?.hidden ? h('span.muted', cw.ready ? '. Para pesquisar estas, reveja antes a pesquisa que está pronta.' : '. Para pesquisar estas, espere a pesquisa em andamento terminar.') : null)
        : h('span.small.faint', 'Marque a caixinha nas capas para escolher quais obras o Claude pesquisa.'),
      free.length ? button(n ? 'Marcar também as que estão à vista' : `Marcar ${list.length === 1 ? 'a que está' : `as ${Math.min(list.length, max)} que estão`} à vista`, { size: 'small', kind: 'ghost', iconName: 'check', onClick: () => { for (const w of list) { if (M.checked.size >= max) break; M.checked.add(w.id); } paint(); } }) : null,
      n ? button('Desmarcar', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => { M.checked.clear(); paint(); } }) : null].filter(Boolean));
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

/**
 * O que o Claude está fazendo agora (ou null: terminou). Numa pesquisa de fichas, vai para a
 * janela da pesquisa (ou para a faixa de Minhas obras, se ela foi recolhida). Ao procurar só a
 * capa de uma obra, cobre a tela com o aviso e deixa parar.
 */
let claudeCover = null;
function paintClaudeBusy(b) {
  S.claudeBusy = b;
  if (cw?.running) {
    if (!b) return;
    if (cw.busyText) { cw.busyText.textContent = b.message || 'O Claude está pesquisando…'; cw.busySub.textContent = b.detail || ''; }
    const t = root.querySelector('.claude-run-text');
    const d = root.querySelector('.claude-run-detail');
    if (t) t.textContent = b.message || 'O Claude está pesquisando…';
    if (d) d.textContent = b.detail || '';
    return;
  }
  if (!b) { claudeCover?.el.remove(); claudeCover = null; return; }
  if (!claudeCover) {
    const text = h('div', { style: { fontWeight: 600 } });
    const sub = h('div.small.faint');
    const el = h('div.modal-backdrop', h('div.modal', { role: 'alertdialog', 'aria-busy': 'true', 'aria-live': 'polite' },
      h('div.body', h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)),
        h('div.progress.signal.indeterminate', h('div')),
        h('div.row', h('span.small.faint.grow', 'O Claude está procurando a capa na internet. Leva até um minuto. Só o nome do arquivo e os dados já conhecidos vão para ele.'), button('Parar', { size: 'small', iconName: 'x', onClick: () => api.shelf.claude.stop() })))));
    claudeCover = { el, text, sub };
    document.body.append(el);
  }
  claudeCover.text.textContent = b.message || 'O Claude está procurando…';
  claudeCover.sub.textContent = b.detail || '';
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
      offDesktop() ? null : updateSettingsRow('Alexandria')));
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
      setting('Progresso de leitura', `Onde você parou e o que já leu ficam só neste ${device()}.`, h('span.faint.mono', plural(Object.keys(S.progress).length, 'obra', 'obras')))));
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
      howItWorks: 'As obras ficam num <b>canal privado do Telegram</b>. O Alexandria entra com uma conta que participa do canal e lê o catálogo publicado pelo Alexandria Admin. Ao abrir um <b>PDF</b>, busca no Telegram só os trechos das páginas que aparecem; <b>HQs</b> (CBZ/CBR) e <b>e-books</b> (EPUB/MOBI) são baixados inteiros para uma pasta do app e reaproveitados nas próximas vezes. ' + (onMobile() ? 'O progresso de leitura fica só neste aparelho.' : '"Baixar" salva uma cópia na pasta que você escolher. O progresso de leitura fica só neste computador.'),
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
  [S.settings, S.tg, S.cat, S.progress, dlList] = await Promise.all([api.settings.get(), api.tg.status(), api.catalog.get(), api.progress.all(), api.dl.list()]);
  for (const i of dlList || []) S.dl.set(i.id, i);
  if (hasShelf()) { const st = await api.shelf.state(); if (st && st.status) S.shelf = st; }
  if (api.requests) api.requests.info().then(applyRequests);
  if (hasOffline()) { const st = await api.offline.state(); if (st?.ok) S.offline = st; }
  await refreshKindle();
  installPasswordPrompt();
  await initUpdates('Alexandria');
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
  api.on('catalog:state', (st) => {
    const had = !!S.cat.catalog;
    S.cat = st;
    if (S.welcomeStep || isViewerOpen()) return;
    if (!had || ['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
    else refreshTop();
  });
  api.on('catalog:updated', () => toast('info', 'Chegaram novidades no acervo.'));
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
  if (hasClaude()) api.on('shelf:busy', (b) => paintClaudeBusy(b));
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
