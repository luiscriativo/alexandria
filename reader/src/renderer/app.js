// Alexandria — interface do leitor.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, watchTheme, isTyping, lazyFill } from './shared/ui.js';
import { credentialsForm, importButton, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { initUpdates, updateBanner, updateSettingsRow, versionLabel } from './shared/update.js';
import { diagnosticsView } from './shared/diagnostics.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { coverEl, ring, barcode, meter, kvTable, kindIcon, dateStamp, dateTimeStamp, relativeTime, clockEl, monthCalendar, barChart } from './shared/widgets.js';
import {
  KIND_LABEL, KIND_PLURAL, normalize, numberLabel, displayTitle, subtitleOf, catalogStats, catalogCodes, seriesList, findSeries, seriesNeighbor,
  searchWorks, categories, tagsOf, publishers, people, languages, decades, filterWorks, sortWorks, readingState, continueReading, nextUp, readingStats, weekActivity,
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
  selected: null,       // obra no inspetor
  inspector: true,
  cached: new Set(),
  dl: new Map(),        // id → item da fila de downloads
  dlSummary: { active: 0, errors: 0, overall: null },
  fetches: new Map(),   // workId → progresso do download para ler
  welcomeStep: null,
};

const works = () => S.cat.catalog?.works || [];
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

function select(workId) {
  S.selected = workId;
  S.inspector = true;
  root.querySelectorAll('[data-work]').forEach((el) => el.classList.toggle('selected', el.dataset.work === workId));
  renderInspector();
}

// ── Leitura ──────────────────────────────────────────────────────────────

async function read(work) {
  if (!work) return;
  if (!work.file) { toast('info', 'Esta obra ainda está chegando ao canal (o Admin está enviando). Tente daqui a pouco.'); return; }
  await openViewer(work, {
    api, S, imageUrl,
    onProgress: (p) => { S.progress[work.id] = p; },
    onClose: () => { renderContent({ keepTop: true }); refreshCached(); },
    onNext: (w) => read(w),
    nextInSeries: (w) => seriesNeighbor(works(), w, 1),
    download: (w) => download([w]),
  });
}

async function download(list) {
  const r = await api.dl.add(list.map((w) => w.id));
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
  if (r?.ok) { S.cached = new Set(r.cached); S.libraryStatus = r; paintSidebarStats(); }
}

// ── Peças ────────────────────────────────────────────────────────────────

function progressOf(work) { return S.progress[work.id] || null; }

function statusBadge(work) {
  if (!work.file) return h('span.badge.warn', 'Chegando');
  const st = readingState(progressOf(work));
  if (st === 'finished') return h('span.badge.ok', 'Lida');
  if (st === 'reading') return h('span.badge.signal', `Lendo · ${Math.round((progressOf(work).fraction || 0) * 100)}%`);
  return h('span.badge.outline', 'Não lida');
}

function workCard(w, { compact = false } = {}) {
  const p = progressOf(w);
  const st = readingState(p);
  const card = h(`article.work-card${S.selected === w.id ? '.selected' : ''}${!w.file ? '.pending' : ''}`, {
    dataset: { work: w.id }, tabindex: 0,
    onclick: () => select(w.id),
    ondblclick: () => go('work', { id: w.id }),
    onkeydown: (e) => { if (e.key === 'Enter') go('work', { id: w.id }); },
  },
  h('div.work-cover', coverEl(w, imageUrl(w.cover)),
    st === 'reading' ? h('div.cover-progress', h('div', { style: { width: `${Math.round((p.fraction || 0) * 100)}%` } })) : null,
    st === 'finished' ? h('span.cover-flag', icon('check')) : null,
    w.file ? h('button.cover-read', { title: st === 'reading' ? 'Continuar lendo' : 'Ler', onclick: (e) => { e.stopPropagation(); read(w); } }, icon('book-open')) : null),
  h('div.work-meta',
    h('div.work-title.clamp-2', displayTitle(w)),
    compact ? h('div.work-sub.ellipsis', subtitleOf(w)) : h('dl.kv.mini',
      h('dt', 'Tipo'), h('dd', `${KIND_LABEL[w.kind]} · ${w.format.toUpperCase()}`),
      w.series ? [h('dt', 'Série'), h('dd.ellipsis', [w.series, numberLabel(w)].filter(Boolean).join(' '))] : [h('dt', 'Autor'), h('dd.ellipsis', (w.authors || [])[0] || '—')],
      h('dt', 'Ano'), h('dd', w.year ? String(w.year) : '—'))));
  return card;
}

function workGrid(list, opts = {}) {
  const grid = h(`div.work-grid${opts.compact ? '.compact' : ''}`);
  lazyFill(grid, list, (w) => workCard(w, opts), { batch: 48, scrollRoot: '.content' });
  return grid;
}

function workTable(list) {
  const body = h('tbody');
  const table = h('table.data.works-table',
    h('thead', h('tr', h('th', ''), h('th', 'Título'), h('th', 'Série'), h('th', 'Autor'), h('th', 'Editora'), h('th', 'Ano'), h('th', 'Formato'), h('th', 'Situação'), h('th', ''))),
    body);
  lazyFill(body, list, (w) => h(`tr.clickable${S.selected === w.id ? '.selected' : ''}`, { dataset: { work: w.id }, onclick: () => select(w.id), ondblclick: () => go('work', { id: w.id }) },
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

function panel(title, body, ...actions) {
  return h('section.panel', h('div.panel-head', h('h2', title), h('span.spacer'), ...actions), h('div.panel-body', body));
}

function viewAll(label, fn) { return h('button.link-btn', { onclick: fn }, label, icon('arrow-right')); }

// ── Estrutura da janela ──────────────────────────────────────────────────

function sidebar() {
  const st = S.tg || {};
  const stats = catalogStats(S.cat.catalog);
  const rs = readingStats(S.cat.catalog, S.progress);
  const nav = [
    ['home', 'Painel', 'grid', null],
    ['library', 'Acervo', 'library', stats.works],
    ['library:comic', 'HQs', 'comic', stats.comics + stats.manga],
    ['library:book', 'Livros', 'book', stats.books],
    ['series', 'Séries', 'layers', stats.series],
    ['reading', 'Lendo', 'bookmark', rs.reading],
    ['downloads', 'Downloads', 'download', S.dlSummary.active || null],
    ['search', 'Busca', 'search', null],
  ];
  const cur = S.view.name === 'library' && S.view.params.kind ? `library:${S.view.params.kind}` : S.view.name;
  const recent = Object.entries(S.progress).filter(([id]) => workById(id)).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)).slice(0, 5).map(([id]) => workById(id));
  const online = st.state === 'ready' && st.channel;
  return h('aside.sidebar',
    h('div.brand-block', h('img.app-logo', { src: '../../assets/icon-256.png', alt: '' }),
      h('div', h('div.brand-name', 'ALEXANDRIA'), h('div.brand-sub', 'Arquivo pessoal de', h('br'), 'HQs & livros'))),
    h('div.status-box',
      h('div.row', h('span', 'Status do acervo'), h('span', '———')),
      h('div.v.ellipsis', st.channelTitle || st.channel?.title || 'Sem canal'),
      h('div.row', h('span', 'Conexão'), h('span.row', { style: { gap: '6px' } }, h('span.v', online ? 'OK' : st.state === 'connecting' ? 'Conectando' : 'Offline'), h(`span.led.${online ? 'ok' : st.state === 'connecting' ? 'busy' : 'warn'}`)))),
    h('div.scroll',
      h('div.nav-label', 'Navegação'),
      h('nav', nav.map(([key, label, ic, count]) => h(`button${cur === key ? '.active' : ''}`, {
        onclick: () => {
          if (key.startsWith('library:')) { S.filters.kind = key.split(':')[1]; go('library', { kind: S.filters.kind }); } else if (key === 'library') { S.filters.kind = ''; go('library', {}); } else if (key === 'search') { go('library', {}); setTimeout(() => root.querySelector('.topbar .search input')?.focus(), 30); } else go(key);
        },
      }, icon(ic), label, count ? h('span.count', String(count)) : null))),
      recent.length ? [h('div.nav-label', { style: { marginTop: '14px' } }, 'Lidos recentemente'),
        h('div.recent', recent.map((w) => h('button.ellipsis', { title: displayTitle(w), onclick: () => go('work', { id: w.id }) }, h('span.ellipsis', displayTitle(w)))))] : null),
    h('div.sys-panel', { id: 'sys-panel' }, sysPanelContent()),
    h('div.side-foot', versionLabel(S.info.version), h('span.spacer'),
      button('', { kind: 'ghost', size: 'small', iconName: 'stethoscope', title: 'Diagnóstico', onClick: () => go('diagnostics') }),
      button('', { kind: 'ghost', size: 'small', iconName: 'settings', title: 'Configurações', onClick: () => go('settings') })));
}

function sysPanelContent() {
  const stats = catalogStats(S.cat.catalog);
  const ls = S.libraryStatus;
  const used = ls ? ls.cacheBytes : 0;
  const limit = ls ? ls.limitBytes : 1;
  const checked = S.cat.checkedAt ? relativeTime(S.cat.checkedAt) : '—';
  return [
    h('div', 'Painel do sistema'),
    h('div.row', h('span', 'Obras'), h('span.v', stats.works.toLocaleString('pt-BR'))),
    h('div.row', h('span', 'Páginas'), h('span.v', stats.pages ? stats.pages.toLocaleString('pt-BR') : '—')),
    h('div.row', h('span', 'Neste PC'), h('div.bar', h('i', { style: { width: `${Math.min(100, (used / limit) * 100)}%` } })), h('span.v', formatBytes(used))),
    h('div.row', h('span', 'Catálogo'), h('span.v', checked), h(`span.led.${S.cat.error ? 'warn' : S.cat.status === 'ready' ? 'ok' : 'busy'}`)),
  ];
}

function paintSidebarStats() {
  const el = document.getElementById('sys-panel');
  if (el) clear(el, sysPanelContent());
}

function topbar() {
  const input = h('input.input', { type: 'search', placeholder: 'Buscar título, série, autor, editora, ano…', value: S.query, 'aria-label': 'Buscar no acervo' });
  let t;
  input.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      S.query = input.value;
      if (S.view.name !== 'library') go('library', { kind: S.filters.kind });
      else renderLibraryResults();
    }, 160);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = ''; S.query = ''; renderLibraryResults(); } });
  const insp = button('', { kind: 'ghost', size: 'small', iconName: 'panel-right', title: S.inspector ? 'Esconder a ficha' : 'Mostrar a ficha', onClick: () => { S.inspector = !S.inspector; render(); } });
  return h('header.topbar', clockEl(),
    h('div.input-wrap.search.no-drag', icon('search'), input),
    h('span.spacer'),
    busyButton('', { kind: 'ghost', size: 'small', iconName: 'refresh', title: 'Procurar novidades no canal' }, async () => {
      const r = await api.catalog.refresh();
      if (r?.error) toast('error', r.error); else toast('success', 'Acervo atualizado.');
    }),
    insp);
}

function statusbar() {
  const st = S.tg || {};
  const stats = catalogStats(S.cat.catalog);
  const dl = S.dlSummary;
  return h('footer.statusbar',
    h('span', 'Canal ', h('b', st.channelTitle || '—')),
    h('span', 'Catálogo ', h('b', S.cat.catalog ? `rev. ${S.cat.catalog.revision}` : '—'), S.cat.fromCache ? ' (cópia local)' : ''),
    stats.pending ? h('span', h('b', String(stats.pending)), ' chegando') : null,
    h('span.sep'),
    dl.active ? h('span', 'Downloads ', h('b', `${dl.active} · ${Math.round((dl.overall || 0) * 100)}%`)) : null,
    h('span.row', { style: { gap: '6px' } }, 'Integridade ', h('b', S.cat.warnings?.length ? `${S.cat.warnings.length} aviso(s)` : 'OK'), h(`span.led.${S.cat.warnings?.length ? 'warn' : 'ok'}`)));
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
  const withInsp = S.inspector && !['settings', 'diagnostics', 'downloads'].includes(S.view.name);
  clear(root, h(`div.shell${withInsp ? '.with-inspector' : ''}`,
    sidebar(),
    h('div.main', topbar(), bannersEl(), h('main.content'), statusbar()),
    withInsp ? h('aside.inspector', { id: 'inspector' }) : null));
  renderContent();
}

function renderContent({ keepTop = false } = {}) {
  const content = root.querySelector('.content');
  if (!content) { render(); return; }
  const withInsp = S.inspector && !['settings', 'diagnostics', 'downloads'].includes(S.view.name);
  if (withInsp !== !!root.querySelector('#inspector')) { render(); return; }
  const top = content.scrollTop;
  codes = catalogCodes(works());
  const views = { home: homeView, library: libraryView, series: seriesView, seriesDetail: seriesDetailView, work: workView, reading: readingView, downloads: downloadsView, settings: settingsView, diagnostics: diagView };
  const v = S.cat.catalog || ['settings', 'diagnostics', 'downloads'].includes(S.view.name) ? (views[S.view.name] || homeView)() : catalogStateView();
  clear(content, v);
  if (S.view.name === 'library' && S.cat.catalog) renderLibraryResults();
  if (keepTop) content.scrollTop = top;
  root.querySelector('.sidebar')?.replaceWith(sidebar());
  root.querySelector('.statusbar')?.replaceWith(statusbar());
  renderInspector();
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
  if (S.cat.status === 'no-catalog') return emptyState('archive', 'O acervo ainda está vazio', 'Nenhuma obra foi publicada neste canal. Cadastre HQs e livros pelo Alexandria Admin — elas aparecem aqui sozinhas.', button('Procurar de novo', { iconName: 'refresh', onClick: () => api.catalog.refresh() }));
  return emptyState('x-circle', 'Não foi possível abrir o acervo', S.cat.error || 'Erro desconhecido.', button('Tentar de novo', { kind: 'primary', iconName: 'refresh', onClick: () => api.catalog.refresh() }), button('Diagnóstico', { iconName: 'stethoscope', onClick: () => go('diagnostics') }));
}

// ── Painel ───────────────────────────────────────────────────────────────

function homeView() {
  const cat = S.cat.catalog;
  const all = works();
  if (!all.length) return catalogStateView();
  const stats = catalogStats(cat);
  const rs = readingStats(cat, S.progress);
  const now = new Date();
  const week = weekActivity(S.progress);
  const readDays = new Set(Object.values(S.progress).flatMap((p) => p.days || []));
  const doneFraction = all.length ? rs.finished / all.length : 0;
  const cont = continueReading(cat, S.progress, 8);
  const up = nextUp(cat, S.progress, 6);
  const recent = sortWorks(all.filter((w) => w.file), 'recent').slice(0, 8);
  const series = seriesList(all).sort((a, b) => b.lastAdded - a.lastAdded);
  const spotlight = series[0];

  const tiles = h('div.overview',
    h('div.tile',
      h('div.label', 'Hoje'),
      h('div.big', String(now.getDate()).padStart(2, '0')),
      h('div.label.dark', now.toLocaleDateString('pt-BR', { weekday: 'long' })),
      h('div.label', now.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })),
      monthCalendar(now, readDays)),
    h('div.tile',
      h('div.label', 'Leituras'),
      h('div.big', String(rs.reading).padStart(2, '0')),
      h('div.label.dark', 'em andamento'),
      h('ul.legend',
        h('li', h('i.dot.signal'), `${rs.reading} lendo`),
        h('li', h('i.dot.ok'), `${rs.finished} lidas`),
        h('li', h('i.dot'), `${rs.unread} não lidas`))),
    h('div.tile',
      h('div.label', 'Acervo'),
      h('div.big', String(stats.works).padStart(2, '0')),
      h('div.label.dark', 'obras'),
      h('div.row', { style: { alignItems: 'flex-end', marginTop: 'auto' } },
        h('ul.legend.grow',
          h('li', `${stats.comics} HQs`), stats.manga ? h('li', `${stats.manga} mangás`) : null, h('li', `${stats.books} livros`), stats.magazines ? h('li', `${stats.magazines} revistas`) : null, h('li', `${stats.series} séries`)),
        ring(all.length ? (stats.comics + stats.manga) / all.length : 0, { size: 54, stroke: 4, label: '', sub: '' }))),
    h('div.tile',
      h('div.label', 'Esta semana'),
      h('div.big', String(rs.weekTouched).padStart(2, '0')),
      h('div.label.dark', 'obras abertas'),
      barChart(week.map((d) => ({ label: 'DSTQQSS'[new Date(d.start).getDay()], value: d.count })), { height: 46 })),
    h('div.tile',
      h('div.label', 'Progresso'),
      h('div.big', `${Math.round(doneFraction * 100)}%`),
      h('div.label.dark', 'do acervo lido'),
      meter(doneFraction, 16),
      h('div.label', { style: { marginTop: '8px' } }, `${rs.weekFinished} concluída(s) na semana`)));

  const contEl = cont.length
    ? h('div.continue-row', cont.map(({ work: w, progress: p }) => h('article.continue-card', { dataset: { work: w.id }, onclick: () => select(w.id), ondblclick: () => read(w) },
      coverEl(w, imageUrl(w.cover)),
      h('div.grow.col', { style: { gap: '6px', minWidth: 0 } },
        h('div.work-title.clamp-2', displayTitle(w)),
        h('div.work-sub.ellipsis', subtitleOf(w)),
        h('div.progress.signal', h('div', { style: { width: `${Math.round((p.fraction || 0) * 100)}%` } })),
        h('div.label', p.pages ? `Pág. ${(p.page ?? 0) + 1} de ${p.pages}` : `${Math.round((p.fraction || 0) * 100)}%${p.label ? ` · ${p.label}` : ''}`),
        button('Continuar', { size: 'small', kind: 'primary', iconName: 'book-open', onClick: (e) => { e.stopPropagation(); read(w); } })))))
    : h('div.empty-line', icon('bookmark'), 'Nenhuma leitura em andamento. Escolha uma obra no acervo e comece — o Alexandria lembra onde você parou.');

  const upTable = up.length
    ? h('table.data', h('thead', h('tr', h('th', 'Série'), h('th', 'Próxima'), h('th', 'Ano'), h('th', 'Situação'), h('th', ''))),
      h('tbody', up.map(({ work: w }) => h('tr.clickable', { onclick: () => select(w.id) },
        h('td.muted', w.series), h('td', [numberLabel(w), displayTitle(w) !== w.series ? displayTitle(w) : ''].filter(Boolean).join(' — ')), h('td.mono', w.year || '—'), h('td', statusBadge(w)),
        h('td', button('Ler', { size: 'small', iconName: 'book-open', onClick: (e) => { e.stopPropagation(); read(w); } }))))))
    : h('div.empty-line', icon('layers'), 'Quando você terminar uma obra de uma série, a próxima aparece aqui.');

  return h('div.page.home',
    panel('Visão geral', tiles),
    panel('Continuar lendo', contEl),
    panel('Adicionados recentemente', h('div.work-grid.row-grid', recent.map((w) => workCard(w))), viewAll('Ver tudo', () => { S.filters.kind = ''; go('library', {}); })),
    h('div.home-split',
      panel('Próximas da série', upTable),
      spotlight ? panel('Série em destaque', h('div.spotlight', { onclick: () => go('seriesDetail', { name: spotlight.name }) },
        h('div.spot-head', h('div.grow', h('div.spot-name', spotlight.name), h('div.label', `${plural(spotlight.count, 'obra', 'obras')}${spotlight.publisher ? ` · ${spotlight.publisher}` : ''}${spotlight.years ? ` · ${spotlight.years[0]}${spotlight.years[1] !== spotlight.years[0] ? `–${spotlight.years[1]}` : ''}` : ''}`))),
        h('div.spot-strip', spotlight.works.slice(0, 6).map((w) => coverEl(w, imageUrl(w.cover))))), viewAll('Ver séries', () => go('series'))) : null));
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
  const kinds = h('div.segmented', [['', 'Tudo'], ['comic', 'HQs'], ['book', 'Livros'], ['magazine', 'Revistas']].map(([k, label]) => h(`button${kind === k ? '.active' : ''}`, { onclick: () => { S.filters.kind = k; go('library', { kind: k }, { push: false }); } }, label)));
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
    h('div.page-head', h('h1', title), h('span.count-label', { id: 'lib-count' }), h('span.spacer'), kinds),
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
  if (!list.length) {
    clear(host, emptyState('search', 'Nada encontrado', S.query ? `Nenhuma obra com "${S.query}"${active ? ' nesses filtros' : ''}.` : 'Nenhuma obra com esses filtros.',
      button('Limpar busca e filtros', { onClick: () => { S.query = ''; S.filters = { ...S.filters, category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [] }; const i = root.querySelector('.topbar .search input'); if (i) i.value = ''; renderContent(); } })));
    return;
  }
  clear(host,
    active || S.query ? h('div.row.small.muted', { style: { marginBottom: '10px' } }, icon('filter'), `${S.query ? `"${S.query}" · ` : ''}${active} filtro(s)`, button('Limpar', { kind: 'ghost', size: 'small', onClick: () => { S.query = ''; S.filters = { ...S.filters, category: '', publisher: '', person: '', decade: '', language: '', status: '', tags: [] }; const i = root.querySelector('.topbar .search input'); if (i) i.value = ''; renderContent(); } })) : null,
    S.settings.libraryView === 'list' ? workTable(list) : workGrid(list));
}

// ── Séries ───────────────────────────────────────────────────────────────

function seriesView() {
  const list = seriesList(works());
  if (!list.length) return emptyState('layers', 'Nenhuma série ainda', 'Quando as obras têm o campo "série" (ex.: Tex, Turma da Mônica, Discworld), elas aparecem agrupadas aqui, em ordem de número.');
  const q = normalize(S.query);
  const shown = q ? list.filter((s) => normalize(`${s.name} ${s.publisher}`).includes(q)) : list;
  return h('div.page',
    h('div.page-head', h('h1', 'Séries'), h('span.count-label', `${list.length} séries`)),
    h('div.series-grid', shown.map((s) => {
      const read = s.works.filter((w) => readingState(S.progress[w.id]) === 'finished').length;
      return h('article.series-card', { onclick: () => go('seriesDetail', { name: s.name }) },
        h('div.stack', s.works.slice(0, 3).reverse().map((w, i, arr) => h('div.stack-item', { style: { '--i': arr.length - 1 - i } }, coverEl(w, imageUrl(w.cover))))),
        h('div.series-meta',
          h('div.work-title.clamp-2', s.name),
          h('div.label', `${plural(s.count, 'obra', 'obras')}${s.years ? ` · ${s.years[0]}${s.years[1] !== s.years[0] ? `–${s.years[1]}` : ''}` : ''}`),
          s.publisher ? h('div.work-sub.ellipsis', s.publisher) : null,
          h('div.progress', h('div', { style: { width: `${s.count ? (read / s.count) * 100 : 0}%` } })),
          h('div.label', `${read}/${s.count} lidas`)));
    })));
}

function seriesDetailView() {
  const s = findSeries(works(), S.view.params.name);
  if (!s) return emptyState('layers', 'Série não encontrada', 'Ela pode ter sido renomeada no Admin.', button('Ver séries', { onClick: () => go('series') }));
  const info = (S.cat.catalog.series || []).find((x) => normalize(x.name) === s.key);
  const read = s.works.filter((w) => readingState(S.progress[w.id]) === 'finished').length;
  const next = s.works.find((w) => w.file && readingState(S.progress[w.id]) === 'reading') || s.works.find((w) => w.file && readingState(S.progress[w.id]) !== 'finished');
  return h('div.page',
    h('div.row', button('Voltar', { kind: 'ghost', size: 'small', iconName: 'arrow-left', onClick: back })),
    h('section.series-hero',
      h('div.hero-cover', coverEl(s.coverWork, imageUrl(s.cover))),
      h('div.col.grow', { style: { gap: '10px' } },
        h('div.label', `Série · ${KIND_LABEL[s.kind]}`),
        h('h1.serif-title', s.name),
        h('div.label.dark', [plural(s.count, 'obra', 'obras'), s.publisher || info?.publisher, s.years ? `${s.years[0]}${s.years[1] !== s.years[0] ? `–${s.years[1]}` : ''}` : ''].filter(Boolean).join(' · ')),
        info?.description ? h('p.prose', info.description) : null,
        h('div.row', { style: { gap: '14px' } }, ring(s.count ? read / s.count : 0, { size: 64, stroke: 4 }), h('div.label', `${read} de ${s.count} lidas`)),
        h('div.row.wrap',
          next ? button(readingState(S.progress[next.id]) === 'reading' ? `Continuar ${numberLabel(next) || ''}` : `Ler ${numberLabel(next) || displayTitle(next)}`, { kind: 'primary', iconName: 'book-open', onClick: () => read(next) }) : null,
          busyButton('Baixar série', { iconName: 'download' }, async () => {
            const r = await api.dl.series(s.name);
            if (r?.error) toast('error', r.error); else toast('success', `${plural(r.queued, 'obra entrou', 'obras entraram')} na fila de downloads.`, { action: { label: 'Ver', run: () => go('downloads') } });
          })))),
    panel('Obras da série', h('table.data', h('thead', h('tr', h('th', 'Nº'), h('th', ''), h('th', 'Título'), h('th', 'Ano'), h('th', 'Págs.'), h('th', 'Situação'), h('th', ''))),
      h('tbody', s.works.map((w) => h(`tr.clickable${S.selected === w.id ? '.selected' : ''}`, { dataset: { work: w.id }, onclick: () => select(w.id), ondblclick: () => read(w) },
        h('td.mono', numberLabel(w) || '—'), h('td.thumb', coverEl(w, imageUrl(w.cover), { label: false })), h('td', h('div.t-title', displayTitle(w))), h('td.mono', w.year || '—'), h('td.mono', w.pages || '—'), h('td', statusBadge(w)),
        h('td', w.file ? button('Ler', { size: 'small', iconName: 'book-open', onClick: (e) => { e.stopPropagation(); read(w); } }) : null)))))));
}

// ── Página da obra ───────────────────────────────────────────────────────

function workActions(w, { large = false } = {}) {
  const st = readingState(progressOf(w));
  const p = progressOf(w);
  const size = large ? 'large' : '';
  return h('div.row.wrap',
    w.file ? button(st === 'reading' ? `Continuar${p?.pages ? ` (pág. ${(p.page ?? 0) + 1})` : ''}` : st === 'finished' ? 'Ler de novo' : 'Ler', { kind: 'primary', size, iconName: 'book-open', onClick: () => read(w) })
      : h('span.badge.warn', 'Chegando ao canal…'),
    w.file ? button('Baixar', { size, iconName: 'download', onClick: () => download([w]) }) : null,
    button(st === 'finished' ? 'Marcar como não lida' : 'Marcar como lida', { size, kind: 'ghost', iconName: st === 'finished' ? 'x' : 'check', onClick: () => toggleFinished(w) }));
}

function metaRows(w) {
  return [
    ['Tipo', `${KIND_LABEL[w.kind]}`],
    ['Série', w.series ? h('a', { onclick: () => go('seriesDetail', { name: w.series }) }, w.series) : ''],
    ['Número', numberLabel(w)],
    ['Autor', (w.authors || []).length ? linkList(w.authors, 'person') : ''],
    ['Arte', (w.artists || []).length ? linkList(w.artists, 'person') : ''],
    ['Tradução', w.translators],
    ['Editora', w.publisher ? h('a', { onclick: () => filterBy('publisher', w.publisher) }, w.publisher) : ''],
    ['Ano', w.year ? `${w.month ? `${String(w.month).padStart(2, '0')}/` : ''}${w.year}` : ''],
    ['Idioma', langName(w.language)],
    ['Gênero', w.category ? h('a', { onclick: () => filterBy('category', w.category) }, w.category) : ''],
    ['Páginas', w.pages ? String(w.pages) : ''],
    ['Formato', `${FORMAT_NAME[w.format] || w.format}${w.file ? ` · ${formatBytes(w.file.size)}` : ''}`],
    ['ISBN', w.isbn],
    ['Título orig.', w.originalTitle],
  ];
}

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
  const same = w.series ? findSeries(works(), w.series)?.works.filter((x) => x.id !== w.id) || [] : [];
  const author = (w.authors || [])[0];
  const byAuthor = author ? works().filter((x) => x.id !== w.id && (x.authors || []).some((a) => normalize(a) === normalize(author)) && normalize(x.series) !== normalize(w.series)).slice(0, 12) : [];
  return h('div.page.work-page',
    h('div.row', button('Voltar', { kind: 'ghost', size: 'small', iconName: 'arrow-left', onClick: back })),
    h('section.work-hero',
      h('div.hero-cover', coverEl(w, imageUrl(w.cover), { lazy: false })),
      h('div.col.grow', { style: { gap: '12px', minWidth: 0 } },
        h('div.row', { style: { gap: '8px' } }, h('span.label', codes.get(w.id) || ''), statusBadge(w), S.cached.has(w.id) ? h('span.badge.outline', 'Neste computador') : null),
        h('h1.serif-title', displayTitle(w)),
        subtitleOf(w) ? h('div.hero-sub', subtitleOf(w)) : null,
        workActions(w, { large: true }),
        p && readingState(p) === 'reading' ? h('div.col', { style: { gap: '6px', maxWidth: '420px' } }, h('div.progress.signal', h('div', { style: { width: `${Math.round((p.fraction || 0) * 100)}%` } })), h('div.label', `${Math.round((p.fraction || 0) * 100)}% lido${p.pages ? ` · página ${(p.page ?? 0) + 1} de ${p.pages}` : ''} · ${relativeTime(p.updatedAt)}`)) : null,
        w.description ? h('div.prose', w.description.split(/\n{2,}/).map((t) => h('p', t))) : h('p.faint', 'Sem descrição.'),
        (w.tags || []).length ? h('div.row.wrap', { style: { gap: '6px' } }, w.tags.map((t) => h('button.chip', { onclick: () => { S.filters = { ...S.filters, tags: [t] }; go('library', {}); } }, `#${t}`))) : null),
      h('div.hero-meta', kvTable(metaRows(w)), (w.links || []).length ? h('div.col', { style: { gap: '4px', marginTop: '10px' } }, h('div.label', 'Referências'), w.links.map((u) => h('a.small.ellipsis', { href: u }, u.replace(/^https?:\/\/(www\.)?/, '')))) : null)),
    same.length ? panel(`Na mesma série · ${w.series}`, h('div.work-grid.row-grid.compact', same.slice(0, 14).map((x) => workCard(x, { compact: true }))), viewAll('Ver série', () => go('seriesDetail', { name: w.series }))) : null,
    byAuthor.length ? panel(`Mais de ${author}`, h('div.work-grid.row-grid.compact', byAuthor.map((x) => workCard(x, { compact: true })))) : null);
}

// ── Inspetor (ficha à direita) ───────────────────────────────────────────

function renderInspector() {
  const host = document.getElementById('inspector');
  if (!host) return;
  const w = S.selected && workById(S.selected);
  const head = h('div.insp-head', h('span', 'Ficha do registro'), h('span.spacer'), button('', { kind: 'ghost', size: 'small', iconName: 'minus', title: 'Esconder', onClick: () => { S.inspector = false; render(); } }));
  if (!w) {
    const stats = catalogStats(S.cat.catalog);
    clear(host, head, h('div.insp-body',
      h('div.empty-insp', icon('archive'), h('div.label', 'Nenhum registro selecionado'), h('p.small.muted', 'Clique numa obra para ver a ficha completa aqui. Dois cliques abrem a página da obra.')),
      S.cat.catalog ? h('div.panel.pad', kvTable([['Obras', String(stats.works)], ['HQs', String(stats.comics + stats.manga)], ['Livros', String(stats.books)], ['Séries', String(stats.series)], ['Editoras', String(stats.publishers)], ['Volume', formatBytes(stats.bytes)]])) : null));
    return;
  }
  const p = progressOf(w);
  const st = readingState(p);
  clear(host, head, h('div.insp-body',
    h('div.record-id', h('div', h('div.label', 'Código'), h('div.code', codes.get(w.id) || '—')), barcode(w.id)),
    h('div.kv-lines',
      h('div.row', h('span.label', 'Tipo'), h('span.spacer'), h('span', KIND_LABEL[w.kind]), kindIcon(w.kind)),
      h('div.row', h('span.label', 'Situação'), h('span.spacer'), statusBadge(w))),
    h('div.insp-cover', coverEl(w, imageUrl(w.cover), { lazy: false })),
    h('div.insp-title', displayTitle(w)),
    subtitleOf(w) ? h('div.insp-sub', subtitleOf(w)) : null,
    w.description ? h('p.small.muted.clamp-3.selectable', { title: w.description }, w.description) : null,
    workActions(w),
    h('div.insp-section', h('div.label', 'Detalhes'), kvTable(metaRows(w).slice(0, 11))),
    (w.tags || []).length ? h('div.insp-section', h('div.label', 'Tags'), h('div.row.wrap', { style: { gap: '5px' } }, w.tags.map((t) => h('button.chip', { onclick: () => { S.filters = { ...S.filters, tags: [t] }; go('library', {}); } }, t)))) : null,
    h('div.insp-section', h('div.label', 'Progresso'),
      h('div.row', { style: { gap: '16px', alignItems: 'center' } },
        ring(p?.fraction || 0, { size: 84, stroke: 5 }),
        h('ul.milestones',
          [['Início', (p?.fraction || 0) > 0], ['Metade', (p?.fraction || 0) >= 0.5], ['Reta final', (p?.fraction || 0) >= 0.85], ['Concluída', st === 'finished']].map(([label, on]) => h(`li${on ? '.on' : ''}`, label, on ? icon('check') : h('i.dot')))))),
    h('div.insp-section', h('div.label', 'Datas'), kvTable([
      ['Adicionada', dateStamp(Date.parse(w.addedAt))],
      ['Começou', p?.startedAt ? dateStamp(p.startedAt) : '—'],
      ['Última vez', p?.updatedAt ? dateTimeStamp(p.updatedAt) : '—'],
    ])),
    button('Abrir página da obra', { kind: 'ghost', size: 'small', iconName: 'arrow-right', onClick: () => go('work', { id: w.id }) })));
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
    h('div.page-head', h('h1', 'Leituras'), h('span.spacer'),
      h('div.segmented', Object.keys(labels).map((k) => h(`button${tab === k ? '.active' : ''}`, { onclick: () => go('reading', { tab: k }, { push: false }) }, `${labels[k]} (${lists[k].length})`)))),
    list.length ? workGrid(list) : emptyState('bookmark', { reading: 'Nenhuma leitura em andamento', finished: 'Nada lido ainda', next: 'Nenhuma próxima por enquanto' }[tab],
      { reading: 'Abra qualquer obra: o progresso é salvo sozinho, página por página.', finished: 'As obras terminadas aparecem aqui (ou use "Marcar como lida").', next: 'Termine uma obra de uma série e a seguinte aparece aqui.' }[tab]));
}

// ── Downloads ────────────────────────────────────────────────────────────

const DL_STAGE = { waiting: 'Na fila', downloading: 'Baixando', copying: 'Copiando do cache', done: 'Concluído', error: 'Falhou', canceled: 'Cancelado' };

function downloadRow(i) {
  const pct = i.total ? Math.round((i.done / i.total) * 100) : 0;
  const active = ['waiting', 'downloading', 'copying'].includes(i.stage);
  return h(`div.dl-row.${i.stage}`, { dataset: { dl: i.id } },
    h('div.grow.col', { style: { gap: '5px', minWidth: 0 } },
      h('div.row', h('div.t-title.ellipsis.grow', i.fileName), h(`span.badge.${i.stage === 'done' ? 'ok' : i.stage === 'error' ? 'err' : active ? 'signal' : 'outline'}`, DL_STAGE[i.stage] || i.stage)),
      i.stage === 'downloading' || i.stage === 'copying' ? h(`div.progress.signal${i.stage === 'copying' ? '.indeterminate' : ''}`, h('div', { style: { width: `${pct}%` } })) : null,
      h('div.label', i.stage === 'downloading' ? `${pct}% · ${formatBytes(i.done)} de ${formatBytes(i.total)}${i.speed ? ` · ${formatBytes(i.speed)}/s` : ''}${i.eta ? ` · ${formatEta(i.eta)}` : ''}`
        : i.stage === 'error' ? i.error : i.stage === 'done' ? `${formatBytes(i.total)} · ${i.already ? 'já estava na pasta' : 'salvo'} · ${i.path || ''}` : `${formatBytes(i.total)} · ${i.dir}`)),
    h('div.row', { style: { gap: '4px' } },
      i.stage === 'done' ? [button('', { kind: 'ghost', size: 'small', iconName: 'external', title: 'Abrir', onClick: async () => { const r = await api.dl.openItem(i.id); if (r?.error) toast('error', r.error); } }),
        button('', { kind: 'ghost', size: 'small', iconName: 'folder', title: 'Mostrar na pasta', onClick: () => api.dl.reveal(i.id) })] : null,
      ['error', 'canceled'].includes(i.stage) ? button('', { kind: 'ghost', size: 'small', iconName: 'refresh', title: 'Tentar de novo', onClick: () => api.dl.retry(i.id) }) : null,
      active ? button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Cancelar', onClick: () => api.dl.cancel(i.id) }) : null));
}

function downloadsView() {
  const items = [...S.dl.values()].sort((a, b) => a.createdAt - b.createdAt);
  const list = h('div.dl-list', items.map(downloadRow));
  const cachedWorks = works().filter((w) => S.cached.has(w.id));
  const ls = S.libraryStatus;
  return h('div.page',
    h('div.page-head', h('h1', 'Downloads'), h('span.spacer'),
      button('Abrir pasta', { iconName: 'folder-open', onClick: () => api.dl.openFolder() }),
      items.some((i) => ['done', 'canceled'].includes(i.stage)) ? button('Limpar concluídos', { kind: 'ghost', onClick: () => api.dl.clearFinished() }) : null,
      items.some((i) => ['waiting', 'downloading'].includes(i.stage)) ? button('Cancelar todos', { kind: 'ghost danger', onClick: () => api.dl.cancelAll() }) : null),
    h('p.muted', 'As obras baixadas vão para ', h('span.mono', ls?.downloadsDir || '…'), ' com nomes legíveis (série, número, título e ano). Troque a pasta em Configurações.'),
    items.length ? panel('Fila', list) : h('div.panel.pad', h('div.empty-line', icon('download'), 'Nada baixado nesta sessão. Use "Baixar" numa obra ou "Baixar série" na página de uma série.')),
    panel(`Guardadas para leitura · ${formatBytes(ls?.cacheBytes || 0)} de ${formatBytes(ls?.limitBytes || 0)}`,
      cachedWorks.length ? h('div.col', { style: { gap: '8px' } },
        h('p.small.muted', 'Cópias usadas para abrir rápido (HQs e e-books precisam do arquivo inteiro). Ficam numa pasta do app e as lidas há mais tempo saem sozinhas quando passa do limite.'),
        h('div.work-grid.compact', cachedWorks.map((w) => workCard(w, { compact: true }))))
        : h('div.empty-line', icon('hard-drive'), 'Nenhuma obra guardada ainda.'),
      cachedWorks.length ? busyButton('Limpar', { size: 'small', kind: 'ghost', iconName: 'trash' }, async () => {
        if (!(await confirmDialog({ title: 'Apagar as cópias de leitura?', message: 'As obras continuam no canal e são baixadas de novo quando você abrir. O progresso de leitura não é apagado.', confirmLabel: 'Apagar', danger: true }))) return;
        await api.library.clear(); await refreshCached(); renderContent(); toast('success', 'Cópias de leitura apagadas.');
      }) : null));
}

function paintDownload(item) {
  const row = root.querySelector(`[data-dl="${item.id}"]`);
  if (row) row.replaceWith(downloadRow(item));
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

function settingsView() {
  const section = S.view.params?.section || 'general';
  const nav = h('nav', [['general', 'Geral', 'settings'], ['reading', 'Leitura', 'book-open'], ['telegram', 'Telegram', 'link'], ['storage', 'Armazenamento', 'hard-drive'], ['about', 'Sobre', 'info']].map(([k, label, ic]) =>
    h(`button${section === k ? '.active' : ''}`, { onclick: () => { S.view = { name: 'settings', params: { section: k } }; renderContent(); } }, icon(ic), label)),
  h('div', { style: { height: '12px' } }),
  h('button', { onclick: () => go('diagnostics') }, icon('stethoscope'), 'Diagnóstico'));
  const body = { general: settingsGeneral, reading: settingsReading, telegram: settingsTelegram, storage: settingsStorage, about: settingsAbout }[section]();
  return h('div.page', h('div.page-head', button('', { kind: 'ghost', size: 'small', iconName: 'arrow-left', title: 'Voltar', onClick: back }), h('h1', 'Configurações')), h('div.settings', nav, body));
}

function settingsGeneral() {
  return h('section',
    h('h2', 'Atualizações'), h('div.card', updateSettingsRow('Alexandria')),
    h('h2', 'Aparência'),
    h('div.card',
      setting('Tema', 'Papel (claro) combina com o arquivo; o escuro é bom para ler à noite.', segmentedSetting('theme', [['light', 'Papel', 'sun'], ['dark', 'Escuro', 'moon'], ['system', 'Automático', 'monitor']])),
      setting('Tamanho das letras da interface', null, segmentedSetting('textSize', [['normal', 'Normal'], ['large', 'Grande'], ['xlarge', 'Muito grande']]))));
}

function settingsReading() {
  return h('section',
    h('h2', 'HQs e mangás'),
    h('div.card',
      setting('Modo de leitura', 'Uma página, página dupla (como a revista aberta) ou rolagem contínua (ótimo para tiras e webtoons). Dá para trocar dentro do leitor com 1, 2 e 3.', segmentedSetting('comicMode', [['single', 'Uma', 'page-single'], ['double', 'Dupla', 'page-double'], ['scroll', 'Rolagem', 'page-scroll']])),
      setting('Ajuste da página', null, segmentedSetting('comicFit', [['height', 'Altura', 'fit-height'], ['width', 'Largura', 'fit-width'], ['page', 'Inteira', 'fit-page']])),
      setting('Sentido', 'Automático: mangás da direita para a esquerda, o resto da esquerda para a direita.', segmentedSetting('comicDirection', [['auto', 'Automático'], ['ltr', 'Ocidental →'], ['rtl', '← Mangá']]))),
    h('h2', 'PDFs'),
    h('div.card',
      setting('Modo de leitura', 'Livros em PDF ficam melhores em rolagem; HQs em PDF, página a página.', segmentedSetting('pdfMode', [['scroll', 'Rolagem', 'page-scroll'], ['single', 'Uma', 'page-single'], ['double', 'Dupla', 'page-double']])),
      setting('Ajuste da página', null, segmentedSetting('pdfFit', [['width', 'Largura', 'fit-width'], ['height', 'Altura', 'fit-height'], ['page', 'Inteira', 'fit-page']]))),
    h('h2', 'Livros (EPUB, MOBI, AZW3, FB2)'),
    h('div.card',
      setting('Fonte', null, segmentedSetting('bookFont', [['serif', 'Serifada'], ['sans', 'Sem serifa'], ['publisher', 'Do livro']])),
      setting('Fundo', null, segmentedSetting('bookTheme', [['paper', 'Papel'], ['white', 'Branco'], ['sepia', 'Sépia'], ['night', 'Noite']])),
      setting('Páginas ou rolagem', null, segmentedSetting('bookLayout', [['paginated', 'Páginas'], ['scrolled', 'Rolagem']])),
      setting('Tamanho do texto', 'Também muda dentro do leitor com A− e A+.', segmentedSetting('bookSize', [[16, 'P'], [19, 'M'], [22, 'G'], [26, 'GG']]))),
    h('div.card.pad', h('div.label', { style: { marginBottom: '10px' } }, 'Atalhos no leitor'),
      h('div.col.muted', { style: { gap: '6px' } },
        h('div', h('kbd', '←'), ' ', h('kbd', '→'), ' ou ', h('kbd', 'Espaço'), ' virar a página · ', h('kbd', 'Home'), ' ', h('kbd', 'End'), ' início e fim'),
        h('div', h('kbd', '1'), ' ', h('kbd', '2'), ' ', h('kbd', '3'), ' uma página, dupla, rolagem · ', h('kbd', 'W'), ' ', h('kbd', 'H'), ' ', h('kbd', 'P'), ' ajuste'),
        h('div', h('kbd', '+'), ' ', h('kbd', '−'), ' zoom · ', h('kbd', 'T'), ' miniaturas · ', h('kbd', 'F'), ' tela cheia · ', h('kbd', 'Esc'), ' fechar'))));
}

function settingsTelegram() {
  const st = S.tg || {};
  const sec = h('section', h('h2', 'Conta'));
  if (st.state === 'ready') {
    sec.append(h('div.card.pad', accountCard(st, {
      onLogout: async () => {
        if (!(await confirmDialog({ title: 'Sair desta conta?', message: 'Para ler de novo, será preciso entrar outra vez.', confirmLabel: 'Sair', danger: true }))) return;
        await api.tg.logout();
      },
    })));
    sec.append(h('h2', 'Canal do acervo'), h('div.card.pad', channelPicker({ selectedId: st.channelId, onSelected: () => api.catalog.refresh() }).el));
  } else if (st.state === 'logged-out') {
    sec.append(h('div.card.pad', loginPanel({ onLoggedIn: (u) => toast('success', `Conectado como ${u?.name || 'você'}.`) }).el));
  } else {
    sec.append(h('div.card.pad', h('p.muted', st.error || 'Configure as credenciais abaixo para conectar.')));
  }
  sec.append(h('h2', 'Credenciais do aplicativo'), h('div.card.pad', credentialsForm({ settings: S.settings, compact: true, showImport: true, onSaved: () => {} })));
  return sec;
}

function settingsStorage() {
  const ls = S.libraryStatus;
  const dir = h('span.mono.small', ls?.downloadsDir || '…');
  return h('section', h('h2', 'Armazenamento'),
    h('div.card',
      setting('Pasta dos downloads', 'Para onde vão as obras que você baixa.', h('div.row', dir,
        busyButton('Trocar', { size: 'small', iconName: 'folder' }, async () => { const r = await api.dl.pickDir(); if (r?.ok) { dir.textContent = r.dir; toast('success', 'Pasta trocada.'); refreshCached(); } }),
        button('', { size: 'small', kind: 'ghost', iconName: 'folder-open', title: 'Abrir', onClick: () => api.dl.openFolder() }))),
      setting('Limite das cópias de leitura', `HQs e e-books abertos ficam guardados para abrir rápido. Agora: ${formatBytes(ls?.cacheBytes || 0)}. PDFs abrem por trechos, sem cópia.`, segmentedSetting('cacheLimitGb', [[2, '2 GB'], [4, '4 GB'], [8, '8 GB'], [16, '16 GB'], [32, '32 GB']])),
      setting('Apagar cópias de leitura', 'Libera espaço. As obras continuam no canal.', busyButton('Limpar', { iconName: 'trash', size: 'small' }, async () => { await api.library.clear(); await refreshCached(); toast('success', 'Cópias apagadas.'); })),
      setting('Capas', 'Guardadas para o acervo abrir rápido (até 300 MB, limpo sozinho).', busyButton('Limpar capas', { iconName: 'trash', size: 'small' }, async () => { await api.cache.clear(); toast('success', 'Capas apagadas.'); })),
      setting('Progresso de leitura', 'Onde você parou e o que já leu ficam só neste computador.', h('span.faint.mono', `${Object.keys(S.progress).length} obra(s)`))));
}

function settingsAbout() {
  return h('section', h('h2', 'Sobre o Alexandria'),
    h('div.card.pad.col',
      h('p', 'O Alexandria mostra a sua biblioteca pessoal de HQs e livros guardada num canal privado do Telegram. Lê CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2 aqui dentro, lembra onde você parou e baixa as obras para o computador quando você quiser.'),
      h('p.muted', `Versão ${S.info.version} · ${S.info.platform === 'win32' ? 'Windows' : S.info.platform === 'darwin' ? 'macOS' : 'Linux'}`),
      h('p.small.faint', 'Leitura de e-books com foliate-js (MIT) e de PDFs com PDF.js (Apache 2.0). Fontes Geist, Geist Mono e Newsreader (OFL).'),
      h('div.row', button('Página do projeto', { iconName: 'external', onClick: () => api.openExternal('https://github.com/luiscriativo/alexandria') }))));
}

function diagView() {
  return h('div.page',
    h('div.page-head', button('', { kind: 'ghost', size: 'small', iconName: 'arrow-left', title: 'Voltar', onClick: back }), h('h1', 'Diagnóstico')),
    diagnosticsView({
      showHeader: false,
      onFix: async (id) => {
        if (id === 'reload-catalog') { const r = await api.catalog.refresh(); if (r?.error) toast('error', r.error); return; }
        if (id === 'clear-library') { await api.library.clear(); await refreshCached(); toast('success', 'Cópias de leitura apagadas.'); return; }
        if (id === 'open-downloads') { api.dl.openFolder(); return; }
        if (id === 'pick-downloads') { await api.dl.pickDir(); return; }
        if (id.startsWith('settings:') || id === 'login') go('settings', { section: 'telegram' });
      },
      howItWorks: 'As obras ficam num <b>canal privado do Telegram</b>. O Alexandria entra com uma conta que participa do canal e lê o catálogo publicado pelo Alexandria Admin. Ao abrir um <b>PDF</b>, busca no Telegram só os trechos das páginas que aparecem; <b>HQs</b> (CBZ/CBR) e <b>e-books</b> (EPUB/MOBI) são baixados inteiros para uma pasta do app e reaproveitados nas próximas vezes. "Baixar" salva uma cópia na pasta que você escolher. O progresso de leitura fica só neste computador.',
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
function renderWelcome() {
  welcomeLogin?.dispose();
  welcomeLogin = null;
  const step = S.welcomeStep;
  const steps = [['credentials', 'Credenciais'], ['login', 'Entrar no Telegram'], ['channel', 'Canal do acervo']];
  const idx = steps.findIndex(([k]) => k === step);
  const stepper = h('div.steps', steps.flatMap(([, label], i) => [i ? h('div.sep') : null, h(`div.step${i === idx ? '.active' : i < idx ? '.done' : ''}`, h('span.num', i < idx ? icon('check') : `0${i + 1}`), label)]));
  let body;
  if (step === 'credentials') {
    body = h('div.col', { style: { gap: '16px' } },
      h('p.muted', 'Se você tem um arquivo de configuração (gerado no Alexandria Admin), use-o — é o jeito mais fácil. Senão, preencha as credenciais.'),
      h('div.row', importButton(async (st) => { S.tg = st; advanceWelcome(); })),
      h('div.faint.small', '— ou —'),
      credentialsForm({ settings: S.settings, onSaved: (st) => { S.tg = st; advanceWelcome(); } }));
  } else if (step === 'login') {
    welcomeLogin = loginPanel({ accountHint: 'Entre com a conta do Telegram que participa do canal do acervo.', onLoggedIn: async (u) => { toast('success', `Conectado como ${u?.name || 'você'}.`); S.tg = await api.tg.status(); advanceWelcome(); } });
    body = welcomeLogin.el;
  } else {
    body = h('div.col', { style: { gap: '14px' } }, h('p.muted', 'Escolha o canal onde as obras são publicadas.'),
      channelPicker({ selectedId: S.tg?.channelId, onSelected: async () => { S.tg = await api.tg.status(); advanceWelcome(); } }).el);
  }
  clear(root, h('div.welcome',
    h('aside.welcome-side',
      h('div.brand-block', h('img.app-logo.big', { src: '../../assets/icon-256.png', alt: '' })),
      h('div.brand-name', 'ALEXANDRIA'),
      h('div.brand-sub', 'Arquivo pessoal de HQs & livros'),
      h('p.welcome-quote', 'Gibis antigos, álbuns, mangás e livros — num acervo só, com capa, série e número, lembrando onde você parou.'),
      h('div.label.side-foot', `v${S.info.version}`)),
    h('main.welcome-main', h('div.drag.welcome-drag'), h('div.welcome-card',
      h('div.label', 'Configuração inicial'),
      h('h1', 'Boas-vindas'),
      stepper, body,
      step !== 'credentials' ? h('div.row', button('Voltar', { kind: 'ghost', iconName: 'arrow-left', onClick: () => { S.welcomeStep = steps[Math.max(0, idx - 1)][0]; renderWelcome(); } })) : null))));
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
    else root.querySelector('.sidebar')?.replaceWith(sidebar());
  });
  api.on('catalog:state', (st) => {
    const had = !!S.cat.catalog;
    S.cat = st;
    if (S.welcomeStep || isViewerOpen()) return;
    if (!had || ['home', 'library', 'series', 'seriesDetail', 'work', 'reading'].includes(S.view.name)) renderContent({ keepTop: true });
    else paintSidebarStats();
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
    if (!isViewerOpen() && changed) { root.querySelector('.sidebar')?.replaceWith(sidebar()); root.querySelector('.statusbar')?.replaceWith(statusbar()); }
  });
  api.on('toast', ({ kind, message }) => toast(kind, message));

  document.addEventListener('keydown', (e) => {
    if (isTyping(e) || isViewerOpen()) return;
    if (e.key === 'Backspace' && S.history.length) back();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); root.querySelector('.topbar .search input')?.focus(); }
    if (e.key === 'Enter' && S.selected && !e.target.closest?.('button')) { const w = workById(S.selected); if (w) read(w); }
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  if (S.info.dev) window.__alexandria = { S, go, read, select };
  render();
}

boot();
