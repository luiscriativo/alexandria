// Alexandria — interface do leitor.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, watchTheme, isTyping, lazyFill } from './shared/ui.js';
import { credentialsForm, importButton, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { initUpdates, updateBanner, updateSettingsRow, versionLabel } from './shared/update.js';
import { diagnosticsLedger } from './shared/diagnostics.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { coverEl, barcode, kvTable, relativeTime } from './shared/widgets.js';
import { readerMark } from './shared/logos.js';
import {
  KIND_LABEL, KIND_PLURAL, normalize, numberLabel, displayTitle, subtitleOf, catalogStats, catalogCodes, seriesList, findSeries, seriesNeighbor,
  searchWorks, categories, tagsOf, publishers, people, languages, decades, filterWorks, sortWorks, readingState, continueReading, nextUp,
} from './shared/catalog-view.js';
import { openViewer, isViewerOpen } from './viewer.js';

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
const allWorks = () => S.cat.catalog?.works || [];
/**
 * No servidor a biblioteca abre mostrando o que está no HD; as obras que só existem no canal
 * do Telegram aparecem quando você escolhe "Tudo" (e pedem para ser trazidas antes de ler).
 */
const works = () => (onServer() && S.scope !== 'all' ? allWorks().filter((w) => !w.remote) : allWorks());
const remoteCount = () => (onServer() ? allWorks().filter((w) => w.remote).length : 0);
/** O que dizer de uma obra sem arquivo para abrir. */
const pendingText = (w) => (w.remote ? 'só no Telegram' : 'chegando ao canal…');
/** No lugar de "Ler", para a obra que só está no canal (servidor): trazer para o HD. */
const bringButton = (w, size) => busyButton('Trazer para o HD', { kind: 'primary', size, iconName: 'download', busyLabel: 'Pedindo…', disabled: !w.remoteReady, title: w.remoteReady ? 'Baixa do Telegram para o acervo no HD; depois é só ler' : 'O arquivo ainda está chegando ao canal' }, async () => {
  const r = await api.library.bring(w.id);
  if (r?.ok === false) toast('error', r.error || 'Não foi possível trazer do Telegram.');
  else toast('info', 'Trazendo do Telegram para o HD. A obra abre para ler quando chegar.');
});
const pendingBadge = (w, size) => (w.remote ? bringButton(w, size) : h('span.badge.warn', 'Chegando ao canal…'));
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
  if (!work.file) return h('span.badge.warn', 'Chegando');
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
    onServer() ? h('nav.mode-switch', { 'aria-label': 'Modo' },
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
        w.file && !onMobile() ? button('Baixar', { iconName: 'download', onClick: () => download([w]) }) : null)),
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
  const cat = S.cat.catalog;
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
  const info = (S.cat.catalog.series || []).find((x) => normalize(x.name) === s.key);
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
        st === 'finished' ? h('span.cover-done', icon('check')) : null)),
      h('div', { style: { minWidth: 0 } },
        h('div.row.wrap', { style: { gap: '6px' } }, h('span.chip.active', `${KIND_LABEL[w.kind]} · ${(FORMAT_NAME[w.format] || w.format).split(' ')[0]}`), w.category ? h('span.chip', w.category) : null, w.language ? h('span.chip', langName(w.language)) : null, statusBadge(w), S.cached.has(w.id) ? h('span.badge.outline', `Neste ${device()}`) : null),
        h('div.work-title', displayTitle(w)),
        h('div.hero-sub', { style: { fontSize: '16px' } }, [w.series && numberLabel(w) && !displayTitle(w).startsWith(w.series) ? `${w.series} ${numberLabel(w)}` : '', (w.authors || []).join(', '), w.year, w.publisher].filter(Boolean).join(' · ')),
        w.description ? h('div.prose.selectable', { style: { maxWidth: '780px', margin: '18px 0 20px', fontSize: '15px', color: 'var(--text-2)' } }, w.description.split(/\n{2,}/).map((t) => h('p', t))) : h('p.faint', { style: { margin: '18px 0' } }, 'Sem descrição.'),
        h('div.row.wrap', { style: { gap: '10px' } },
          w.file ? button(st === 'reading' ? (p?.pages ? `Continuar · pág. ${(p.page ?? 0) + 1}` : `Continuar${p?.label ? ` · ${p.label}` : ''}`) : st === 'finished' ? 'Ler de novo' : 'Ler', { kind: 'primary', size: 'large', iconName: 'book-open', onClick: () => read(w) }) : pendingBadge(w),
          ...(onMobile() ? [] : downloadButtons(w)),
          offDesktop() ? null : kindleButton(w),
          button(st === 'finished' ? 'Marcar como não lida' : 'Marcar como lida', { size: 'large', iconName: st === 'finished' ? 'x' : 'check', onClick: () => toggleFinished(w) })),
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
    reading: continueReading(S.cat.catalog, S.progress, 500).map((x) => x.work),
    finished: works().filter((w) => readingState(S.progress[w.id]) === 'finished').sort((a, b) => (S.progress[b.id].updatedAt || 0) - (S.progress[a.id].updatedAt || 0)),
    next: nextUp(S.cat.catalog, S.progress, 100).map((x) => x.work),
  };
  const labels = { reading: 'Lendo agora', finished: 'Lidas', next: 'Próximas da série' };
  const list = lists[tab];
  return h('div.page',
    h('div.page-head', h('h1', 'Minha estante'), h('span.spacer'),
      h('div.segmented', Object.keys(labels).map((k) => h(`button${tab === k ? '.active' : ''}`, { onclick: () => go('reading', { tab: k }, { push: false }) }, `${labels[k]} (${lists[k].length})`)))),
    list.length ? bookGrid(list) : emptyState('bookmark', { reading: 'Nenhuma leitura em andamento', finished: 'Nada lido ainda', next: 'Nenhuma próxima por enquanto' }[tab],
      { reading: 'Abra qualquer obra: o progresso é salvo sozinho, página por página.', finished: 'As obras terminadas aparecem aqui (ou use "Marcar como lida").', next: 'Termine uma obra de uma série e a seguinte aparece aqui.' }[tab]));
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
        h('div.reader-id', h('span.code', onServer() ? 'Biblioteca' : u?.name || 'Sem conta'), u?.premium ? h('span.badge.signal', { title: 'Conta do Telegram Premium' }, icon('star'), 'Premium') : null),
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
  await refreshKindle();
  installPasswordPrompt();
  await initUpdates();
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
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // Botão "voltar" do Android: fecha o que estiver aberto, volta uma tela ou (false) sai do app
  window.alexandriaBack = () => {
    if (isViewerOpen() || document.querySelector('.modal-backdrop')) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; }
    if (S.welcomeStep) return false;
    if (S.history.length) { back(); return true; }
    if (S.view.name !== 'home') { go('home', {}, { push: false }); return true; }
    return false;
  };

  if (S.info.dev) window.__alexandria = { S, go, read, select, render };
  render();
}

boot();
