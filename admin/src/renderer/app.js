// Alexandria Admin — interface de catalogação (sempre no tema escuro, de tinta).
import { h, clear, icon, button, busyButton, lazyFill, toast, banner, emptyState, confirmDialog, modal, watchTheme, isTyping, telegramMessageUrl, colorFor, initials, countdown, steadyAnimations } from './shared/ui.js';
import { credentialsForm, importButton, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { initUpdates, updateBanner, updateSettingsRow, versionLabel } from './shared/update.js';
import { diagnosticsView } from './shared/diagnostics.js';
import { formatBytes, plural } from './shared/format.js';
import { coverEl, bookSub, barcode, relativeTime } from './shared/widgets.js';
import { adminMark } from './shared/logos.js';
import { KIND_LABEL, displayTitle, subtitleOf, numberLabel, catalogStats, catalogCodes, seriesList, searchWorks, filterWorks, sortWorks, normalize, cachedFor } from './shared/catalog-view.js';
import { S, api, go, setNavigate, setPanelHidden, works, workById, imageUrl, fileUrl, jobForWork, jobsChanged, isActiveJob, workStatus, filesFromDrop, FORMAT_NAME, pickImageFile, imageChoice } from './state.js';
import { importView, draftInspector, onImportState, setImportRepaint, addPaths, pickFiles, pickFolder, firstSteps, importPending, paintScan } from './import-view.js';
import { queueView } from './queue-view.js';
import { searchView, searchInspector, searchPanelOpen, searchPanelKey, setSearchRepaint, onDownloadChange, searchKey } from './search-view.js';
import { downloadsView, dlCounts } from './downloads-view.js';
import { requestsView, requestsCount, setRequestsRepaint, onRequestsSummary } from './requests-view.js';
import { tgSourcesView, setTgsRepaint, onTgsState } from './tg-sources-view.js';
import { convertDialog, watchConvert } from './convert-view.js';
import { seriesView, seriesInspector, seriesPanelOpen, seriesPanelKey, setSeriesRepaint, seriesKey } from './series-view.js';
import { settingsDownloads, secret as secretField, tester as testerRow } from './downloads-settings.js';
import { modelSelect } from './shared/review-report.js';
import { createResearch } from './shared/claude-research.js';
import { openCheck } from './shared/check-view.js';
import { repeatedView } from './shared/repeated-view.js';
import { metaForm, lookupPanel, lookupPatch } from './form.js';

const root = document.getElementById('app');
let current = null; // tela atual: { title, chips, actions, body, foot, refresh?, updateJob? }
let codes = new Map();

// ── Navegação ────────────────────────────────────────────────────────────

setNavigate(async (name, params = {}) => {
  S.view = { name, params };
  renderContent();
  root.querySelector('.a-scroll')?.scrollTo(0, 0);
  if (name === 'import' && S.tg?.state === 'ready') api.limits(); // relê o Premium (no máximo a cada 5 min)
  return true;
});

const TITLES = { library: 'Acervo', import: 'Importar', queue: 'Fila de envio', series: 'Séries', search: 'Buscar', downloads: 'Downloads', tgsources: 'Fontes do Telegram', requests: 'Pedidos', settings: 'Configurações', diagnostics: 'Diagnóstico' };
/** Há uma ficha para mostrar nesta tela? (uma obra escolhida no Acervo, ou obras na Importar) */
const panelAvailable = () => (S.view.name === 'search' ? searchPanelOpen() : S.view.name === 'series' ? seriesPanelOpen() : S.view.name === 'import' ? importPending() > 0 : S.view.name === 'library' && !!S.selected && !!workById(S.selected));
// A ficha (painel da direita) pode ser ocultada para a lista ocupar a janela inteira (S.panelHidden,
// em state.js). Clicar numa obra do Acervo ou num arquivo da Importar abre a ficha de novo.
const hasPanel = () => panelAvailable() && (['search', 'series'].includes(S.view.name) || !S.panelHidden); // a ficha da busca abre e fecha por conta própria
function togglePanel() {
  setPanelHidden(!S.panelHidden);
  renderContent({ keepTop: true });
}
/**
 * Botão do cabeçalho que oculta ou mostra a ficha (só nas telas que têm ficha). Sem uma obra
 * escolhida não há ficha para mostrar nem para ocultar: o botão fica desligado e diz por quê
 * (antes ele aceitava o clique e nada acontecia, o que parecia defeito).
 */
function panelToggle() {
  if (!['library', 'import'].includes(S.view.name)) return null;
  const can = panelAvailable();
  const open = can && !S.panelHidden;
  const title = !can ? (S.view.name === 'library' ? 'Clique numa obra para abrir a ficha dela' : 'A ficha aparece quando houver arquivos na lista')
    : open ? 'Ocultar a ficha (clicar numa obra abre de novo)' : 'Mostrar a ficha';
  const b = button('', { size: 'small', kind: open ? '' : 'ghost', iconName: 'panel-right', title, disabled: !can, onClick: togglePanel });
  b.classList.add('panel-toggle');
  b.setAttribute('aria-label', title);
  b.setAttribute('aria-pressed', String(open));
  return b;
}

// ── Estrutura: barra de ícones + cabeçalho + conteúdo (+ ficha) + rodapé ──

const SYNC = {
  synced: ['ok', 'Catálogo publicado'], pending: ['busy', 'Publicando em instantes'], publishing: ['busy', 'Publicando o catálogo…'], error: ['error', 'Falha ao publicar'], offline: ['error', 'Sem conexão'],
  conflict: ['warn', 'Conflito no catálogo'], empty: ['warn', 'O canal ainda não tem catálogo'], loading: ['busy', 'Carregando o catálogo…'], idle: ['warn', 'Não conectado'],
};

/** Situação do catálogo por extenso (no topo do Acervo). */
const syncText = (st) => `${(SYNC[st.state] || ['warn', ''])[1]}${st.revision ? ` · revisão ${st.revision}` : ''}${st.state === 'synced' && st.publishedAt ? ` · ${relativeTime(st.publishedAt)}` : ''}`;

function rail() {
  const q = S.queueSummary || {};
  const stats = cachedFor(S.catalog, 'stats', () => catalogStats(S.catalog));
  const nDrafts = importPending(); // só o que espera uma decisão
  const dl = dlCounts();
  const item = (name, label, ic, count, err) => h(`button.r${S.view.name === name ? '.on' : ''}`, { title: label, 'aria-label': label, onclick: () => go(name) },
    icon(ic), count ? h(`span.cnt${err ? '.err' : ''}`, String(count > 99 ? '99+' : count)) : null);
  const st = S.catStatus || {};
  const [led, label] = SYNC[st.state] || ['warn', st.state || ''];
  const u = S.tg?.user;
  return h('nav.rail', { 'aria-label': 'Menu' },
    h('div.rail-logo', { title: 'Alexandria Admin' }, adminMark()),
    item('library', `Acervo (${stats.works})`, 'grid'),
    item('import', 'Importar', 'file-in', nDrafts),
    item('queue', 'Fila de envio', 'cloud-upload', q.active || q.errors || q.interrupted, !q.active && (q.errors || q.interrupted)),
    item('series', 'Séries', 'layers'),
    h('span.rail-sep'),
    item('search', 'Buscar livros, revistas e HQs (Amigos Share, BJ-Share, CapybaraBR)', 'search'),
    item('downloads', 'Downloads', 'download', dl.active || dl.attention, !dl.active && dl.attention),
    item('tgsources', 'Fontes do Telegram (canais e grupos da sua pasta)', 'send'),
    item('requests', 'Pedidos de quem lê', 'inbox', requestsCount()),
    h('span.spacer'),
    h('button.r', { title: `${label}${st.revision ? ` · revisão ${st.revision}` : ''}`, onclick: () => go('diagnostics') }, h(`span.led.${led}`)),
    item('diagnostics', 'Diagnóstico', 'stethoscope'),
    item('settings', 'Configurações', 'settings'),
    u ? h('div.rail-av', { title: `${u.name}${u.premium ? ' (Premium)' : ''} · ${S.tg?.channel?.title || S.tg?.channelTitle || 'sem canal'}`, style: { background: colorFor(u.name) } }, initials(u.name)) : null);
}

function bannersEl() {
  const host = h('div.banners');
  host.append(updateBanner());
  const st = S.catStatus || {};
  const tg = S.tg || {};
  if (st.conflict) {
    const c = st.conflict;
    const who = c.writer ? ` (${c.writer})` : '';
    if (c.massRemoval) {
      host.append(banner('warn', `O catálogo do canal está sem ${plural(c.massRemoval, 'obra', 'obras')} deste computador`,
        `Outro app${who} publicou um catálogo sem ${c.massRemoval === 1 ? 'ela' : 'elas'}. Se você apagou essas obras por lá, aceite; se não, mantenha: elas voltam para o catálogo do canal. Nada foi apagado aqui.`,
        button('Aceitar: apagar aqui também', { size: 'small', onClick: () => resolveConflict('remote') }),
        button('Manter as obras', { size: 'small', kind: 'primary', onClick: () => resolveConflict('local') })));
    } else {
      const names = (c.titles || []).map((t) => `"${t}"`).join(', ') + (c.count > (c.titles || []).length ? ` e mais ${c.count - c.titles.length}` : '');
      host.append(banner('warn', c.count === 1 ? 'Uma obra foi editada aqui e em outro lugar' : `${c.count} obras foram editadas aqui e em outro lugar`,
        `${names}: o mesmo dado mudou neste computador e em outro app${who}. Escolha qual versão fica ${c.count === 1 ? 'nela' : 'nelas'}; o resto do catálogo é juntado sozinho.`,
        button('A do canal', { size: 'small', onClick: () => resolveConflict('remote') }),
        button('A deste computador', { size: 'small', kind: 'primary', onClick: () => resolveConflict('local') })));
    }
  } else if (st.pausedUntil > Date.now()) {
    // Pausa pedida pelo Telegram: não é um erro, e publicar "agora" só a aumentaria
    host.append(banner('warn', 'O Telegram pediu uma pausa', h('span', 'Foram muitos envios em pouco tempo. O catálogo é publicado sozinho em ', countdown(st.pausedUntil), '. Não precisa fazer nada; as obras e os envios ficam guardados.')));
  } else if (st.state === 'offline' && st.error) {
    host.append(banner('error', 'Sem conexão com o canal', `${st.error} As alterações ficam guardadas e são publicadas quando a conexão voltar.`,
      busyButton('Reconectar', { size: 'small', iconName: 'refresh' }, async () => { await api.tg.connect(); })));
  } else if (st.state === 'error' && st.error) {
    host.append(banner('error', 'Não foi possível publicar o catálogo', st.error, busyButton('Publicar agora', { size: 'small', iconName: 'refresh' }, async () => { await api.catalog.publish(); })));
  }
  if (tg.state === 'logged-out') host.append(banner('warn', 'Conta do Telegram desconectada', 'Entre de novo para publicar no canal.', button('Entrar', { size: 'small', kind: 'primary', onClick: () => go('settings', { section: 'telegram' }) })));
  else if (tg.channelError) host.append(banner('error', 'O canal do acervo não abriu', tg.channelError, button('Escolher canal', { size: 'small', onClick: () => go('settings', { section: 'telegram' }) })));
  if (tg.channel && !tg.channel.canPost) {
    host.append(banner('error', 'Esta conta não pode publicar no canal', 'Use uma conta administradora do canal, ou escolha outro canal.', button('Escolher canal', { size: 'small', onClick: () => go('settings', { section: 'telegram' }) })));
  }
  return host;
}

async function resolveConflict(choice) {
  const c = S.catStatus?.conflict;
  if (choice === 'remote' && c?.massRemoval && !(await confirmDialog({ title: `Apagar ${plural(c.massRemoval, 'obra', 'obras')} deste computador?`, message: 'Elas saem do catálogo daqui, como já saíram do catálogo do canal. Os arquivos que estiverem no canal não são apagados.', confirmLabel: 'Apagar aqui também', danger: true }))) return;
  const r = await api.catalog.resolveConflict(choice);
  if (r?.error) toast('error', r.error);
}

function render() {
  if (needsWelcome()) { renderWelcome(); return; }
  welcomeLogin?.dispose();
  welcomeLogin = null;
  clear(root, h('div.admin-app', rail(), h('div.a-main', h('header.a-top'), h('div.banners'), h('div.a-body', h('div.a-scroll'), h('aside.a-panel', { id: 'panel' })), h('div.a-foot-slot'))));
  renderContent();
}

/**
 * Atualiza o menu lateral (contadores, situação do catálogo). Os avisos que pedem isso chegam o
 * tempo todo durante um envio; o menu só é trocado quando ficou diferente do que está na tela
 * (trocar por um igual fazia o item sob o mouse perder o destaque por um instante).
 */
function refreshRail() {
  const old = root.querySelector('.rail');
  if (!old) return;
  const nu = rail();
  if (nu.outerHTML !== old.outerHTML) old.replaceWith(nu);
}

/** Capas já carregadas dentro de els, por classe + endereço da imagem. */
function coverPool(...els) {
  const pool = new Map();
  for (const el of els) el?.querySelectorAll('.cover').forEach((c) => { const img = c.querySelector('img.ready'); if (img) pool.set(`${c.className}|${img.getAttribute('src')}`, c); });
  return pool;
}

/** Troca as capas recém-criadas em el pelas antigas iguais: redesenhar não faz a imagem piscar. */
function reuseCovers(el, pool) {
  if (!el || !pool.size) return;
  el.querySelectorAll('.cover').forEach((c) => {
    const img = c.querySelector('img');
    const k = img && `${c.className}|${img.getAttribute('src')}`;
    const old = k && pool.get(k);
    // A capa antiga pode já estar na tela nova (a linha dela foi reaproveitada inteira): tirá-la de
    // lá deixaria aquela linha sem capa. Acontecia com duas repetidas do mesmo livro, de capa igual.
    if (old && old !== c && !el.contains(old)) { pool.delete(k); c.replaceWith(old); }
  });
}

function renderContent({ keepTop = false } = {}) {
  const scroll = root.querySelector('.a-scroll');
  if (!scroll) { render(); return; }
  const top = scroll.scrollTop;
  const pool = coverPool(scroll);
  codes = cachedFor(S.catalog, 'codes', () => catalogCodes(works()));
  const views = { library: libraryView, import: importView, queue: queueView, series: seriesView, search: searchView, downloads: downloadsView, tgsources: tgSourcesView, requests: requestsView, settings: settingsView, diagnostics: diagView };
  current = (views[S.view.name] || libraryView)();
  clear(root.querySelector('.a-top'),
    h('b.a-title', TITLES[S.view.name] || ''), ...(current.chips || []),
    h('span.spacer'), ...(current.actions || []), panelToggle());
  clear(scroll, current.body || current.el);
  reuseCovers(scroll, pool);
  if (keepTop) scroll.scrollTop = top;
  clear(root.querySelector('.a-foot-slot'), current.foot || null);
  root.querySelector('.banners')?.replaceWith(bannersEl());
  refreshRail();
  renderPanel();
}

let panelKey = '';
let panelSig = '';
/** O que a ficha mostra, em texto: se não mudou, a ficha não é redesenhada (ela piscava a cada arquivo lido). */
function panelSignature() {
  if (S.view.name === 'search') return searchPanelKey();
  if (S.view.name === 'series') return seriesPanelKey();
  if (S.view.name === 'import') {
    const d = (S.imp?.drafts || []).find((x) => x.id === S.impSelected);
    // Os outros formatos da lista que entram junto também aparecem na ficha
    const extras = d ? (S.imp.drafts || []).filter((x) => x.duplicateOf?.draftId === d.id).map((x) => `${x.id}:${x.duplicateOf.action}`).join(',') : '';
    return `${JSON.stringify(d || null)}|${extras}|${S.imp?.auto}`;
  }
  const w = workById(S.selected);
  const j = w ? jobForWork(w.id) : null;
  return `${JSON.stringify(w || null)}|${j ? `${j.stage}:${j.percent}:${j.error || ''}` : ''}|${S.catalog ? works().length : -1}|${S.settings?.claudeOn}`;
}

function renderPanel({ force = false } = {}) {
  const el = root.querySelector('#panel');
  if (!el) return;
  const show = hasPanel();
  root.querySelector('.a-body')?.classList.toggle('with-panel', show);
  // O botão do cabeçalho acompanha (escolher uma obra redesenha só a ficha, não o cabeçalho)
  const toggle = root.querySelector('.a-top .panel-toggle');
  const fresh = toggle ? panelToggle() : null;
  if (toggle && fresh && (toggle.disabled !== fresh.disabled || toggle.title !== fresh.title)) toggle.replaceWith(fresh);
  if (!show) { clear(el); panelKey = ''; panelSig = ''; return; }
  const key = S.view.name === 'search' ? `s:${S.search?.open}` : S.view.name === 'series' ? `r:${S.seriesView?.open}` : S.view.name === 'import' ? `i:${S.impSelected}` : `w:${S.selected}`;
  // Não redesenha a ficha enquanto você digita nela (o estado chega a cada obra analisada)
  if (!force && key === panelKey && el.contains(document.activeElement) && document.activeElement !== document.body) return;
  const sig = panelSignature();
  if (!force && key === panelKey && sig === panelSig && el.firstChild) return;
  panelSig = sig;
  const top = key === panelKey ? el.scrollTop : 0;
  panelKey = key;
  const pool = coverPool(el);
  clear(el, S.view.name === 'search' ? searchInspector() : S.view.name === 'series' ? seriesInspector() : S.view.name === 'import' ? draftInspector() : workInspector());
  reuseCovers(el, pool);
  el.scrollTop = top;
}

// A busca redesenha a tela a cada resposta das fontes: quem está digitando no campo continua nele
setRequestsRepaint(({ keepTop = false } = {}) => { if (S.view.name === 'requests') renderContent({ keepTop }); });
// A busca nas fontes redesenha a tela a cada resposta: quem está digitando no campo continua nele
setTgsRepaint(({ keepTop = false } = {}) => {
  if (S.view.name !== 'tgsources') return;
  const ae = document.activeElement;
  const typing = ae?.closest?.('.tgs-search') ? { value: ae.value, at: ae.selectionStart } : null;
  renderContent({ keepTop });
  if (typing) { const input = root.querySelector('.tgs-search input'); if (input) { input.value = typing.value; input.focus(); try { input.setSelectionRange(typing.at, typing.at); } catch { /* campo de busca sem seleção */ } } }
});
setSearchRepaint(({ keepTop = false, panel = false } = {}) => {
  if (S.view.name !== 'search') { refreshRail(); return; }
  if (panel) { renderPanel({ force: true }); return; }
  const ae = document.activeElement;
  const typing = ae?.closest?.('.dl-search') ? { value: ae.value, at: ae.selectionStart } : null;
  renderContent({ keepTop });
  if (typing) { const input = root.querySelector('.dl-search input'); if (input) { input.value = typing.value; input.focus(); try { input.setSelectionRange(typing.at, typing.at); } catch { /* campo de busca sem seleção */ } } }
});

// A tela Séries redesenha a lista e a ficha; quem está digitando na busca continua nela
setSeriesRepaint(({ keepTop = false } = {}) => {
  if (S.view.name !== 'series') return;
  const ae = document.activeElement;
  const typing = ae?.closest?.('.sr-search') ? { value: ae.value, at: ae.selectionStart } : null;
  renderContent({ keepTop });
  renderPanel({ force: true });
  if (typing) { const input = root.querySelector('.sr-search input'); if (input) { input.value = typing.value; input.focus(); try { input.setSelectionRange(typing.at, typing.at); } catch { /* sem seleção */ } } }
});

setImportRepaint(() => {
  if (S.view.name !== 'import') { refreshRail(); return; }
  renderContent({ keepTop: true });
});

// ── Acervo (capas) ───────────────────────────────────────────────────────

function visibleWorks() {
  let list = searchWorks(works(), S.query);
  list = filterWorks(list, { kind: S.filters.kind });
  if (S.filters.status === 'pending') list = list.filter((w) => !w.file);
  else if (S.filters.status === 'sending') list = list.filter((w) => { const j = jobForWork(w.id); return j && isActiveJob(j); });
  else if (S.filters.status === 'problem') list = list.filter((w) => { const j = jobForWork(w.id); return !w.file && (!j || ['error', 'interrupted'].includes(j.stage)); });
  else if (S.filters.status === 'nocover') list = list.filter((w) => !w.cover);
  else if (S.filters.status === 'dups') { const ids = new Set((S.dups || []).flatMap((g) => g.ids)); list = list.filter((w) => ids.has(w.id)); }
  return sortWorks(list, S.filters.sort || 'recent');
}

function badgeText(w) {
  if (w.number) return /^\d/.test(w.number) ? `Nº ${w.number}` : w.number.slice(0, 10);
  if (w.volume != null) return `Vol. ${w.volume}`;
  return KIND_LABEL[w.kind];
}

/**
 * Tudo o que muda a cara de uma obra na lista do Acervo, em texto. Quando o catálogo muda
 * (várias vezes por minuto durante um envio grande), só as obras cuja assinatura mudou são
 * redesenhadas; as outras — milhares, depois de rolar a lista — voltam como estavam.
 */
function tileSig(w) {
  const j = jobForWork(w.id);
  return [w.updatedAt, w.file ? w.file.size || 1 : 0, w.cover?.messageId || 0, S.checked.has(w.id) ? 'c' : '', j ? `${j.stage}:${j.stage === 'waiting' ? '' : j.percent || 0}` : ''].join('|');
}

/** As obras que estão desenhadas agora, por código + assinatura, para o próximo desenho reaproveitar. */
function drawnWorks() {
  const pool = new Map();
  root.querySelectorAll('.a-scroll [data-work][data-sig]').forEach((el) => pool.set(`${el.tagName}|${el.dataset.work}|${el.dataset.sig}`, el));
  return pool;
}

/** Desenha a obra, ou devolve o elemento que já estava na tela se nada nela mudou. */
function reuseOr(pool, tag, make) {
  return (w) => {
    const el = pool.get(`${tag}|${w.id}|${tileSig(w)}`);
    if (!el) return make(w);
    el.classList.toggle(tag === 'TR' ? 'selected' : 'sel', S.selected === w.id);
    return el;
  };
}

function workTile(w) {
  const on = S.checked.has(w.id);
  const j = jobForWork(w.id);
  return h(`article.book.tile${S.selected === w.id ? '.sel' : ''}${on ? '.checked' : ''}${!w.file ? '.pending' : ''}`, { dataset: { work: w.id, sig: tileSig(w) }, tabindex: 0, onclick: () => select(w.id), title: displayTitle(w) },
    h('div.cover-wrap', { style: { position: 'relative' } },
      coverEl(w, imageUrl(w.cover)),
      h('span.cover-badge', badgeText(w)),
      h(`button.ck.tile-ck${on ? '.on' : ''}`, { title: 'Marcar', onclick: (e) => { e.stopPropagation(); if (on) S.checked.delete(w.id); else S.checked.add(w.id); renderContent({ keepTop: true }); } }, on ? icon('check') : null),
      h('div.tile-status', workStatus(w)),
      j && isActiveJob(j) && j.stage !== 'waiting' ? h('div.cover-progress', h('div', { style: { width: `${j.percent || 0}%` } })) : null),
    h('div.book-title.clamp-2', displayTitle(w)),
    bookSub(w.publisher || (w.authors || [])[0], [FORMAT_NAME[w.format], w.file?.size ? formatBytes(w.file.size) : '']));
}

function workRow(w) {
  const on = S.checked.has(w.id);
  return h(`tr.clickable${S.selected === w.id ? '.selected' : ''}`, { dataset: { work: w.id, sig: tileSig(w) }, onclick: () => select(w.id) },
    h('td', h(`button.ck${on ? '.on' : ''}`, { onclick: (e) => { e.stopPropagation(); if (on) S.checked.delete(w.id); else S.checked.add(w.id); renderContent({ keepTop: true }); } }, on ? icon('check') : null)),
    h('td.thumb', coverEl(w, imageUrl(w.cover), { label: false })),
    h('td', h('div.t-title.ellipsis', displayTitle(w)), h('div.small.faint.ellipsis', subtitleOf(w))),
    h('td', KIND_LABEL[w.kind]),
    h('td.ellipsis', w.publisher || '—'),
    h('td.mono', w.year || '—'),
    h('td.mono', FORMAT_NAME[w.format] || w.format),
    h('td.mono', w.file ? formatBytes(w.file.size) : '—'),
    h('td', workStatus(w)));
}

function select(id) {
  // Com a ficha oculta, o clique numa obra (até na que já estava escolhida) abre a ficha dela
  if (S.panelHidden) { setPanelHidden(false); S.selected = id; } else S.selected = S.selected === id ? null : id;
  root.querySelectorAll('[data-work]').forEach((el) => el.classList.toggle(el.tagName === 'TR' ? 'selected' : 'sel', el.dataset.work === S.selected));
  renderPanel({ force: true });
}

let libraryRows = 0; // quantas obras a biblioteca já tinha desenhado

// ── Repetidas dentro do acervo ───────────────────────────────────────────
//
// Os grupos vêm do processo principal (as regras da importação, shared/main/duplicates.js) e
// são pedidos de novo um instante depois de cada mudança do catálogo.

let dupsTimer = null;
let dupRows = 0; // quantos grupos a lista de repetidas já tinha desenhado
const dupsSig = (groups) => (groups || []).map((g) => `${g.ids.join(',')}:${g.rules.join(',')}`).join('|');
async function loadDups() {
  const r = await api.work.duplicates();
  if (!r?.ok) return;
  const changed = dupsSig(r.groups) !== dupsSig(S.dups);
  S.dups = r.groups;
  if (changed && S.view.name === 'library') renderContent({ keepTop: true });
}
/** O catálogo mudou: os grupos são conferidos de novo, uma vez, quando as mudanças param. */
function dupsLater() {
  clearTimeout(dupsTimer);
  dupsTimer = setTimeout(loadDups, 800);
}

/** Os grupos de repetidas que a busca e o tipo escolhidos deixam ver. */
function visibleDups() {
  const ids = new Set(visibleWorks().map((w) => w.id));
  return (S.dups || []).filter((g) => g.ids.some((id) => ids.has(id)));
}

/** Fica esta obra; as outras do grupo saem do catálogo e do canal. */
async function keepRepeated(group, keep) {
  const others = group.ids.filter((id) => id !== keep.id && workById(id));
  if (!others.length) return;
  const ok = await confirmDialog({
    title: `Ficar só com "${displayTitle(keep)}"?`,
    message: h('div.col', { style: { gap: '10px' } },
      h('p.muted', `${others.length === 1 ? 'A outra obra do grupo sai' : `As outras ${others.length} obras do grupo saem`} do catálogo, e os arquivos e as capas ${others.length === 1 ? 'dela' : 'delas'} saem do canal. Não dá para desfazer.`),
      h('ul.notes', others.map((id) => h('li', displayTitle(workById(id)), workById(id).file?.size ? ` · ${formatBytes(workById(id).file.size)}` : '')))),
    confirmLabel: others.length === 1 ? 'Apagar a outra' : `Apagar as outras ${others.length}`, danger: true,
  });
  if (!ok) return;
  const r = await api.work.remove(others, { deleteMessages: true });
  if (r?.error && !r.ok) { toast('error', r.error); return; }
  for (const id of others) S.checked.delete(id);
  if (others.includes(S.selected)) S.selected = null;
  toast('success', `${plural(r.removed, 'obra apagada', 'obras apagadas')}${r.deleted ? ` · ${plural(r.deleted, 'mensagem saiu', 'mensagens saíram')} do canal` : ''}.`);
  if (r.error) toast('warn', `Algumas mensagens não saíram do canal: ${r.error}`);
  await loadDups();
}

/** As obras do grupo ficam todas e não são mais apontadas como repetidas umas das outras. */
async function distinctRepeated(group) {
  const r = await api.work.distinct(group.ids);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível guardar a escolha.'); return; }
  toast('success', `${plural(group.ids.length, 'obra fica', 'obras ficam')} no acervo como obras diferentes.`);
  await loadDups();
}
let libraryDrawn = { total: -1, at: 0 }; // a lista do último desenho completo: quantas obras e quando

/**
 * O catálogo mudou com o Acervo aberto. Durante um envio grande isso acontece o tempo todo e
 * quase sempre só muda a situação de uma ou outra obra (o arquivo chegou ao canal): se as obras
 * na tela continuam as mesmas, na mesma ordem, troca só as que mudaram, sem redesenhar (e
 * reposicionar) as centenas que já estavam lá. Devolve false quando é preciso redesenhar tudo:
 * a lista mudou, ou faz mais de 10 s que os números do topo não são atualizados.
 */
function patchLibrary() {
  if (Date.now() - libraryDrawn.at > 10000) return false;
  const list = visibleWorks();
  if (list.length !== libraryDrawn.total) return false;
  const els = [...root.querySelectorAll('.a-scroll [data-work][data-sig]')];
  if (!els.length) return false;
  for (let i = 0; i < els.length; i++) if (els[i].dataset.work !== list[i]?.id) return false;
  els.forEach((el, i) => {
    const w = list[i];
    if (el.dataset.sig === tileSig(w)) return;
    const pool = coverPool(el);
    const nu = el.tagName === 'TR' ? workRow(w) : workTile(w);
    reuseCovers(nu, pool);
    el.replaceWith(nu);
  });
  refreshRail();
  renderPanel();
  return true;
}
function libraryView() {
  const all = works();
  const search = h('input.input', { type: 'search', placeholder: 'Buscar no acervo…', value: S.query });
  let t;
  search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { S.query = search.value; renderContent({ keepTop: true }); setTimeout(() => { const i = root.querySelector('.a-top .search input'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }, 0); }, 200); });
  const kinds = h('div.segmented', [['', 'Tudo'], ['comic', 'HQs'], ['book', 'Livros'], ['magazine', 'Revistas']].map(([k, label]) => h(`button${S.filters.kind === k ? '.active' : ''}`, { onclick: () => { S.filters.kind = k; renderContent(); } }, label)));
  const actions = [h('div.input-wrap.search', icon('search'), search), kinds, button('Importar', { kind: 'primary', size: 'small', iconName: 'file-in', onClick: pickFiles })];
  if (!S.catalog) {
    const st = S.catStatus || {};
    return { actions: [], body: h('div.page', emptyState(st.state === 'loading' ? 'loader' : 'database', st.state === 'loading' ? 'Carregando o catálogo…' : 'Catálogo ainda não carregado', st.error || (S.tg?.state === 'ready' ? 'Escolha o canal do acervo em Configurações › Telegram.' : 'Conecte o Telegram para começar.'),
      button('Configurações', { iconName: 'settings', onClick: () => go('settings', { section: 'telegram' }) }))) };
  }
  if (!all.length) {
    return { chips: [h('span.chip', 'vazio')], actions: [], body: h('div.page.narrow', emptyState('archive', 'O acervo está vazio', 'Importe HQs e livros: o Admin lê os dados de cada arquivo, você confere e envia para o canal.',
      button('Importar arquivos', { kind: 'primary', iconName: 'file-in', onClick: pickFiles }), button('Importar pasta', { iconName: 'folder-open', onClick: pickFolder })), firstSteps()) };
  }
  const list = visibleWorks();
  libraryDrawn = { total: list.length, at: Date.now() };
  // Um catálogo novo redesenha a lista: ela volta com as obras que já estavam na tela, sem pular a rolagem
  const keepRows = { initial: libraryRows, scrollRoot: '.a-scroll', onGrow: (n) => { libraryRows = n; } };
  for (const id of [...S.checked]) if (!workById(id)) S.checked.delete(id);
  const checked = [...S.checked];
  const counts = { pending: all.filter((w) => !w.file).length, sending: all.filter((w) => { const j = jobForWork(w.id); return j && isActiveJob(j); }).length, nocover: all.filter((w) => !w.cover).length };
  const dupsOn = S.filters.status === 'dups';
  if (S.dups === undefined) { S.dups = null; loadDups(); }
  const chip = (v, label) => h(`button.chip${(S.filters.status || '') === v ? '.active' : ''}`, { onclick: () => { S.filters.status = v; renderContent(); } }, label);
  const st = S.catStatus || {};
  const [led] = SYNC[st.state] || ['warn', ''];
  const sort = h('select.facet', { onchange: (e) => { S.filters.sort = e.target.value; renderContent(); } },
    [['recent', 'Mais recentes'], ['title', 'Título'], ['series', 'Série'], ['year', 'Ano']].map(([v, l]) => h('option', { value: v, selected: (S.filters.sort || 'recent') === v }, l)));
  const viewToggle = h('div.segmented', [['grid', 'grid', 'Capas'], ['list', 'list', 'Lista']].map(([v, ic, title]) => h(`button${(S.filters.view || 'grid') === v ? '.active' : ''}`, { title, onclick: () => { S.filters.view = v; renderContent({ keepTop: true }); } }, icon(ic))));
  let results;
  const drawn = drawnWorks();
  if (dupsOn) {
    results = repeatedView({
      groups: visibleDups(), workById, coverSrc: (w) => imageUrl(w.cover), fileOf: (w) => w.file, formatName: (f) => FORMAT_NAME[f] || String(f || '').toUpperCase(),
      intro: 'as outras saem do catálogo e do canal', scrollRoot: '.a-scroll', initial: dupRows, onGrow: (n) => { dupRows = n; },
      selected: S.selected, onOpen: (w) => select(w.id), onKeep: keepRepeated, onDistinct: distinctRepeated,
    });
  } else if (!list.length) results = h('div.empty-line', icon('search'), 'Nenhuma obra com esses filtros.');
  else if ((S.filters.view || 'grid') === 'list') {
    const body = h('tbody');
    results = h('div.card', h('table.data.works-table.fixed',
      h('colgroup', [36, 42, null, 76, 140, 56, 64, 74, 110].map((w) => h('col', w ? { style: { width: `${w}px` } } : {}))),
      h('thead', h('tr', h('th', ''), h('th', ''), h('th', 'Obra'), h('th', 'Tipo'), h('th', 'Editora'), h('th', 'Ano'), h('th', 'Formato'), h('th', 'Tamanho'), h('th', 'Situação'))), body));
    lazyFill(body, list, reuseOr(drawn, 'TR', workRow), { batch: 80, ...keepRows });
  } else {
    results = h('div.book-grid.tiles');
    lazyFill(results, list, reuseOr(drawn, 'ARTICLE', workTile), { batch: 60, ...keepRows });
  }
  const body = h('div.page.wide',
    h('div.row.wrap', { style: { gap: '6px' } },
      chip('', `Todas · ${all.length}`), chip('pending', `Sem arquivo · ${counts.pending}`), chip('sending', `Enviando · ${counts.sending}`), chip('problem', 'Com problema'), chip('nocover', `Sem capa · ${counts.nocover}`), chip('dups', `Repetidas · ${(S.dups || []).length}`),
      button('Conferir arquivos', { size: 'small', kind: 'ghost', iconName: 'stethoscope', title: 'Confere se os arquivos das obras abrem e mostra os que estão com problema (download cortado, arquivo corrompido)', onClick: checkFiles }),
      h('span.spacer'), h('span.small.faint.sync-label', syncText(st)), h(`span.led.sync-led.${led}`), dupsOn ? null : sort, dupsOn ? null : viewToggle),
    reviewStrip(all),
    checked.length ? h('div.toolbar-row.selection',
      h('span', h('b', `${checked.length} marcada(s)`), research.selectionNote()),
      button('Editar em lote', { size: 'small', iconName: 'edit', onClick: () => bulkWorks(checked) }),
      button('Converter ou juntar', { size: 'small', iconName: 'file-zip', title: 'Muda o formato do arquivo das obras marcadas, ou junta as marcadas num arquivo só', onClick: () => convertDialog({ works: checked }) }),
      checked.some((id) => !workById(id)?.file) ? busyButton('Reenviar os sem arquivo', { size: 'small', iconName: 'refresh' }, () => retry(checked)) : null,
      button('Apagar', { size: 'small', kind: 'ghost danger', iconName: 'trash', onClick: () => removeWorks(checked) }),
      h('span.spacer'),
      button('Desmarcar', { size: 'small', kind: 'ghost', onClick: () => { S.checked.clear(); renderContent({ keepTop: true }); } })) : null,
    results);
  body.addEventListener('dragover', (e) => e.preventDefault());
  body.addEventListener('drop', (e) => { e.preventDefault(); addPaths(filesFromDrop(e)); });
  return { chips: [h('span.chip', `${plural(list.length, 'obra', 'obras')}${list.length !== all.length ? ` de ${all.length}` : ''}`)], actions, body };
}

// ── Revisão do acervo com o Claude (em lotes) ────────────────────────────

/** Lista do modelo do Claude (Configurações e a faixa do Acervo gravam a mesma configuração). */
function claudeModelSelect() {
  return modelSelect({ value: S.settings.claudeModel || '', onChange: async (m) => {
    const r = await api.settings.set({ claudeModel: m });
    if (r?.error) { toast('error', r.error); return false; }
    S.settings = r.settings;
    return true;
  } });
}

/** As capas que o Claude achou e que ainda esperam a escolha mudaram: a tela guarda de quais obras são. */
const setPendingCovers = (r) => { if (S.review && Array.isArray(r?.pendingIds)) S.review.pendingIds = r.pendingIds; };
const repaintLibrary = () => { if (S.view.name === 'library') renderContent({ keepTop: true }); };

/**
 * A pesquisa com o Claude no Acervo: a faixa, a janela única (Conferir · Pesquisar · Rever) e a
 * janela da capa. As telas são as mesmas do leitor e do servidor (shared/renderer/claude-research.js).
 * As gravações de capa daqui têm a própria espera: vão direto ao processo principal, sem a trava de ações.
 */
const research = createResearch({
  where: 'Acervo',
  works: () => works(),
  workById,
  title: displayTitle,
  subtitle: subtitleOf,
  coverSrc: (w) => imageUrl(w.cover),
  claude: () => (!S.settings?.claudeOn ? { hidden: true } : S.review ? { usable: true, batch: S.review.batch, batchMax: S.review.batchMax, model: S.settings.claudeModel || '', last: S.review.last, pendingIds: S.review.pendingIds } : null),
  saveModel: async (m) => {
    const r = await api.settings.set({ claudeModel: m });
    if (r?.error) { toast('error', r.error); return false; }
    S.settings = r.settings;
    return true;
  },
  saveBatch: async (n) => {
    const r = await api.settings.set({ reviewBatch: n });
    if (r?.error) { toast('error', r.error); return false; }
    S.settings = r.settings;
    if (S.review) S.review.batch = n;
    return true;
  },
  run: async (ids) => {
    const r = await api.review.run(ids ? { ids } : undefined);
    if (!r || r.canceled || r.error) return r;
    const { covers, ...state } = r;
    S.review = state;
    return r.empty ? r : { last: r.last, covers: covers || [] };
  },
  stop: () => api.work.stopSuggest(),
  undo: async (id) => { const r = await api.review.undo(id); if (r?.last && S.review) S.review.last = r.last; return r; },
  covers: async (ids) => (await api.review.covers(ids))?.covers || [],
  dropCover: async (id, name) => { const r = await api.review.dropCover(id, name); setPendingCovers(r); return r; },
  coversDone: async (ids) => setPendingCovers(await api.review.coversDone(ids)),
  findCover: async (w) => {
    const r = await api.work.findCover(w.id);
    if (!r || r.canceled || r.error) return r;
    setPendingCovers(r);
    return { set: r.set, items: r.items, summary: r.summary };
  },
  insideCovers: (w) => api.work.coverPicks(w.id),
  canRemoveCover: true,
  canAskCover: () => !!S.settings?.claudeOn,
  itemSrc: (set, item) => fileUrl(item.file),
  pickImage: () => pickImageFile(),
  dropImage: async (file) => imageChoice(file),
  applyCover: (w, v) => window.api.work.setCover(w.id, v.kind === 'remove' ? { kind: 'remove' } : v.kind === 'file' ? { kind: 'path', path: v.ref } : { kind: 'pick', set: v.set, name: v.item.name }),
  unmark: (ids) => { for (const id of ids) S.checked.delete(id); },
  repaint: repaintLibrary,
});

/** A faixa do Claude no Acervo. */
function reviewStrip(all) {
  if (!S.settings?.claudeOn) return null;
  if (S.review === undefined) {
    S.review = null;
    api.review.state().then((r) => { if (r?.ok) { S.review = r; repaintLibrary(); } });
  }
  return research.panel({ works: all, checked: S.checked });
}

/** "Pesquisar com o Claude" na ficha de uma obra: a mesma janela, com essa obra só. */
async function researchWork(w) {
  if (!S.review) { const r = await api.review.state(); if (r?.ok) S.review = r; }
  research.start([w.id]);
}

async function retry(ids) {
  const r = await api.work.retry(ids);
  if (r?.error) { toast('error', r.error); return; }
  if (r.queued) toast('success', `${plural(r.queued, 'obra voltou', 'obras voltaram')} para a fila de envio.`, { action: { label: 'Ver fila', run: () => go('queue') } });
  if (r.missing?.length) toast('warn', `Arquivo original não encontrado neste computador: ${r.missing.slice(0, 5).join(', ')}${r.missing.length > 5 ? '…' : ''}. Use "Trocar arquivo" na ficha.`);
  if (!r.queued && !r.missing?.length) toast('info', 'Nada para reenviar.');
}

/**
 * Obras que ficaram no catálogo sem arquivo e cujo original não está mais no computador: sem
 * isto o aviso do Diagnóstico ficaria para sempre. Mostra quais são e apaga só com a sua confirmação.
 */
async function deleteMissing() {
  const r = await api.work.missing();
  if (r?.error) { toast('error', r.error); return; }
  const list = r.works || [];
  if (!list.length) { toast('info', 'Nenhuma obra sem arquivo com o original faltando.'); return; }
  const ok = await confirmDialog({
    title: `Apagar ${plural(list.length, 'obra', 'obras')} sem arquivo do catálogo?`,
    message: h('div.col', { style: { gap: '10px' } },
      h('p.muted', `${list.length === 1 ? 'Esta obra entrou' : 'Estas obras entraram'} no catálogo, mas o arquivo nunca chegou ao canal e o original não está mais onde estava. Se você ainda tem os arquivos em outra pasta, cancele e importe-os de novo: cada obra é completada sozinha. Apagando, ${list.length === 1 ? 'ela sai' : 'elas saem'} do catálogo e a capa sai do canal; nenhum arquivo seu é tocado.`),
      h('div.small.faint', { style: { maxHeight: '180px', overflow: 'auto' } }, list.slice(0, 300).map((w) => h('div.ellipsis', w.title)), list.length > 300 ? h('div', `… e mais ${list.length - 300}`) : null)),
    confirmLabel: `Apagar ${plural(list.length, 'obra', 'obras')}`, danger: true,
  });
  if (!ok) return;
  const d = await api.work.remove(list.map((w) => w.id), { deleteMessages: true });
  if (d?.error && !d.removed) { toast('error', d.error); return; }
  toast('success', `${plural(d.removed, 'obra apagada', 'obras apagadas')} do catálogo${d.deleted ? ` · ${plural(d.deleted, 'capa saiu', 'capas saíram')} do canal` : ''}.`);
  if (S.view.name === 'diagnostics') renderContent();
}

async function removeWorks(ids) {
  const list = ids.map(workById).filter(Boolean);
  if (!list.length) return;
  const del = h('input.check', { type: 'checkbox', checked: true });
  const ok = await confirmDialog({
    title: list.length === 1 ? `Apagar "${displayTitle(list[0])}"?` : `Apagar ${list.length} obras?`,
    message: h('div.col', { style: { gap: '10px' } },
      h('p.muted', 'Sai do catálogo e deixa de aparecer no Alexandria. O progresso de leitura de quem leu fica com cada pessoa, nos aparelhos dela.'),
      h('label.row', { style: { gap: '8px', cursor: 'pointer' } }, del, 'Apagar também os arquivos e as capas do canal')),
    confirmLabel: 'Apagar', danger: true,
  });
  if (!ok) return;
  const r = await api.work.remove(ids, { deleteMessages: del.checked });
  if (r?.error) { toast('error', r.error); return; }
  for (const id of ids) S.checked.delete(id);
  if (ids.includes(S.selected)) S.selected = null;
  toast('success', `${plural(r.removed, 'obra apagada', 'obras apagadas')}${r.deleted ? ` · ${plural(r.deleted, 'mensagem saiu', 'mensagens saíram')} do canal` : ''}.`);
  if (r.error) toast('warn', `Algumas mensagens não saíram do canal: ${r.error}`);
}

function bulkWorks(ids) {
  const fields = {};
  const input = (key, attrs = {}) => (fields[key] = h('input.input', { type: 'text', ...attrs }));
  fields.kind = h('select.input', h('option', { value: '' }, '— não mudar —'), Object.entries(KIND_LABEL).map(([k, l]) => h('option', { value: k }, l)));
  const f = (label, el) => h('div.field', h('label', label), el);
  return modal({
    title: `Editar ${plural(ids.length, 'obra', 'obras')} de uma vez`, iconName: 'edit', wide: true,
    body: h('div.col', { style: { gap: '12px' } },
      h('p.small.muted', 'Só os campos preenchidos mudam; o resto fica como está em cada obra.'),
      h('div.meta-form', f('Tipo', fields.kind), f('Série', input('series')), f('Editora', input('publisher')), f('Gênero', input('category')),
        f('Autoria', input('authors', { placeholder: 'Separe com vírgulas' })), f('Arte', input('artists', { placeholder: 'Separe com vírgulas' })),
        f('Ano', input('year', { type: 'number', min: 1450, max: 2100 })), f('Idioma (código)', input('language', { placeholder: 'pt' })))),
    actions: [{ label: 'Cancelar', value: null }, { label: 'Aplicar', kind: 'primary', value: 'ok' }],
  }).then(async (v) => {
    if (v !== 'ok') return;
    const patch = {};
    for (const [k, el] of Object.entries(fields)) if (el.value.trim()) patch[k] = ['authors', 'artists'].includes(k) ? el.value.split(',').map((x) => x.trim()).filter(Boolean) : el.value.trim();
    if (!Object.keys(patch).length) return;
    const r = await api.work.bulk(ids, patch);
    if (r?.error) toast('error', r.error); else toast('success', 'Alterações aplicadas.');
  });
}

// ── Ficha da obra (acervo) ───────────────────────────────────────────────

/** Varredura do acervo: confere se os arquivos abrem e deixa apagar os que não abrem. */
function checkFiles() {
  const all = works().filter((w) => w.file);
  return openCheck({
    api: { state: () => api.check.state(), start: (scope) => api.check.start(scope), stop: () => api.check.stop(), on: (fn) => api.on('check:state', fn) },
    counts: { nocover: all.filter((w) => !w.cover).length, all: all.length },
    source: 'Quando o original ainda está neste computador, confere por ele; senão, lê só o fim do arquivo que está no canal (alguns KB por obra, num ritmo calmo).',
    removeLabel: 'Apagar do catálogo e do canal',
    removeHelp: 'As obras saem do catálogo, e o arquivo e a capa delas saem do canal. Os arquivos do seu computador não são tocados.',
    onRemove: async (ids) => {
      const r = await api.work.remove(ids, { deleteMessages: true });
      if (!r?.error || r.removed) { for (const id of ids) S.checked.delete(id); if (ids.includes(S.selected)) S.selected = null; }
      return r;
    },
    onView: (it) => preview('work', it.id, it.extra ? it.format : undefined),
    exists: (id) => !!workById(id),
  });
}

/** Abre a janela de visualização (a tela de leitura do Alexandria), só para conferir o arquivo. */
async function preview(kind, id, format) {
  const r = await api.preview.show(kind, id, format);
  if (r?.error) toast('error', r.error);
}

function workInspector() {
  const w = workById(S.selected);
  if (!w) {
    const stats = cachedFor(S.catalog, 'stats', () => catalogStats(S.catalog));
    return h('div.panel-body',
      h('div.empty-insp', icon('archive'), h('div.label', 'Nenhum registro selecionado'), h('p.small', 'Clique numa capa para ver e editar a ficha.')),
      S.catalog ? h('div.card.pad', h('dl.kv', [['Obras', stats.works], ['HQs', stats.comics + stats.manga], ['Revistas', stats.magazines], ['Livros', stats.books], ['Séries', stats.series], ['Editoras', stats.publishers], ['Sem arquivo', stats.pending], ['Volume', formatBytes(stats.bytes)]].flatMap(([k, v]) => [h('dt', k), h('dd.mono', String(v))]))) : null);
  }
  const job = jobForWork(w.id);
  const save = async (patch) => {
    const r = await api.work.update(w.id, patch);
    if (r?.error) return r;
    // A lista atualiza pela chegada do catálogo; a ficha fica como está
    return r;
  };
  const form = metaForm({ meta: w, sources: w.sources || {}, onSave: save });
  const lookup = lookupPanel({
    query: () => { const cur = workById(w.id) || w; return { isbn: cur.isbn, title: cur.series && cur.kind !== 'book' ? `${cur.series} ${cur.number || ''}`.trim() : cur.title, authors: cur.authors, language: cur.language }; },
    onApply: async (r, { cover }) => {
      const res = await api.work.update(w.id, lookupPatch(r));
      if (res?.error) { toast('error', res.error); return; }
      if (cover && r.coverUrl) { const c = await api.work.setCover(w.id, { kind: 'url', url: r.coverUrl }); if (c?.error) toast('error', c.error); }
      toast('success', 'Dados aplicados.');
      renderPanel({ force: true });
    },
  });
  const code = codes.get(w.id) || '';
  return h('div.panel-body',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(w, imageUrl(w.cover), { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Ficha do registro'),
        h('div.panel-title', displayTitle(w)),
        h('div.small.faint', subtitleOf(w)),
        h('div.row', { style: { gap: '8px' } }, h('span.mono.small', code), barcode(code, { width: 90 })),
        h('div.row.wrap', { style: { gap: '6px' } },
          button('Trocar capa', { size: 'small', iconName: 'image', title: 'Escolher a capa: uma imagem deste computador, uma de dentro do arquivo ou uma que o Claude achar', onClick: () => research.coverDialog(w) })))),
    h('div.row.wrap', { style: { gap: '6px' } }, workStatus(w), h('span.badge.outline', KIND_LABEL[w.kind]), h('span.badge.outline', FORMAT_NAME[w.format] || w.format),
      (w.alternates || []).map((a) => h('span.badge.info', { title: 'Outro formato: o Alexandria oferece para baixar' }, `+ ${FORMAT_NAME[a.format] || a.format}`))),
    job?.error ? h('div.banner.error', icon('alert'), h('div.text', job.error)) : null,
    h('div.row.wrap', { style: { gap: '6px' } },
      !w.file && !(job && isActiveJob(job)) ? busyButton('Reenviar', { size: 'small', iconName: 'refresh' }, () => retry([w.id])) : null,
      busyButton('Visualizar', { size: 'small', iconName: 'book-open', title: 'Abre o arquivo na tela de leitura, só para conferir se está tudo certo. Nada é guardado (nem a página em que você parou).' }, () => preview('work', w.id)),
      w.file ? button('Converter', { size: 'small', iconName: 'file-zip', title: 'Muda o formato do arquivo desta obra (para CBZ, CB7, CBT ou PDF)', onClick: () => convertDialog({ works: [w.id] }) }) : null,
      busyButton('Trocar arquivo', { size: 'small', iconName: 'file-in' }, async () => { const r = await api.work.replaceFile(w.id); if (r?.error) toast('error', r.error); else if (r?.ok) toast('success', 'O novo arquivo entrou na fila de envio.'); }),
      S.settings.claudeOn ? busyButton('Pesquisar com o Claude', { size: 'small', iconName: 'sparkles', busyLabel: 'Abrindo…', title: 'O Claude pesquisa esta obra na internet, preenche a ficha e procura a capa. No fim você revê o que mudou e escolhe a capa.' }, () => researchWork(w)) : null,
      button('Apagar', { size: 'small', kind: 'ghost danger', iconName: 'trash', onClick: () => removeWorks([w.id]) })),
    h('div.insp-section', h('div.label', 'Arquivo no canal'),
      h('div.kv-lines',
        w.file ? h('div.row', icon('file'), h('span.ellipsis.grow', { title: w.file.name }, w.file.name), S.tg?.channelId ? button('', { kind: 'ghost', size: 'small', iconName: 'external', title: 'Abrir a mensagem no Telegram', onClick: () => api.openExternal(telegramMessageUrl(S.tg.channelId, w.file.messageId)) }) : null)
          : h('div.row', icon('alert'), job && isActiveJob(job) ? `Enviando… ${job.percent || 0}%` : 'Ainda sem arquivo no canal.'),
        h('div.row', icon('info'), [FORMAT_NAME[w.format], w.pages ? `${w.pages} páginas` : '', w.file ? formatBytes(w.file.size) : ''].filter(Boolean).join(' · ')),
        w.sourceName ? h('div.row', icon('folder'), h('span.ellipsis.grow', { title: w.sourceName }, `Original: ${w.sourceName}`), button('', { kind: 'ghost', size: 'small', iconName: 'folder-open', title: 'Mostrar o original na pasta (se estiver neste computador)', onClick: () => api.work.revealSource(w.id) })) : null,
        h('div.row', icon('clock'), `Cadastrada ${relativeTime(Date.parse(w.addedAt))}`))),
    (w.alternates || []).length ? h('div.insp-section', h('div.label', 'Outros formatos (para baixar)'),
      h('div.kv-lines.alt-files', w.alternates.map((a) => h('div.row', icon('download'),
        h('div.grow', { style: { minWidth: 0 } },
          h('div.ellipsis', { title: a.name }, `${FORMAT_NAME[a.format] || a.format} · ${a.pages ? `${a.pages} páginas · ` : ''}${formatBytes(a.size)}`),
          w.file ? busyButton('Tornar principal', { size: 'small', kind: 'ghost', title: `O Alexandria passa a abrir o ${FORMAT_NAME[a.format] || a.format} para ler; o ${FORMAT_NAME[w.format] || w.format} vira opção de download` }, async () => {
          const r = await api.work.makePrimary(w.id, a.format);
          if (r?.error) toast('error', r.error); else toast('success', `${FORMAT_NAME[a.format] || a.format} agora é o arquivo principal.`);
        }) : null),
        S.tg?.channelId ? button('', { kind: 'ghost', size: 'small', iconName: 'external', title: 'Abrir a mensagem no Telegram', onClick: () => api.openExternal(telegramMessageUrl(S.tg.channelId, a.messageId)) }) : null,
        button('', { kind: 'ghost', size: 'small', iconName: 'book-open', title: `Visualizar o ${FORMAT_NAME[a.format] || a.format} (só para conferir; nada é guardado)`, onClick: () => preview('work', w.id, a.format) }),
        button('', { kind: 'ghost', size: 'small', iconName: 'trash', title: `Tirar o ${FORMAT_NAME[a.format] || a.format} desta obra (sai do canal)`, onClick: async () => {
          if (!(await confirmDialog({ title: `Tirar o ${FORMAT_NAME[a.format] || a.format}?`, message: `O arquivo ${a.name} sai do canal e deixa de aparecer como opção de download em "${displayTitle(w)}".`, confirmLabel: 'Tirar', danger: true }))) return;
          const r = await api.work.removeAlternate(w.id, a.format);
          if (r?.error) toast('error', r.error); else toast('success', 'Formato retirado.');
        } }))))) : null,
    h('div.insp-section', h('div.label', 'Dados da obra'), form.el),
    h('div.insp-section', h('div.label', 'Buscar dados na internet'), lookup));
}

// ── Séries ───────────────────────────────────────────────────────────────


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

function switchSetting(key) {
  const input = h('input', { type: 'checkbox', checked: !!S.settings[key], onchange: (e) => saveSetting({ [key]: e.target.checked }) });
  return h('label.switch', input, h('span'));
}

function settingsView() {
  const section = S.view.params?.section || 'general';
  const nav = h('nav', [['general', 'Geral', 'settings'], ['telegram', 'Telegram', 'link'], ['metadata', 'Metadados', 'sparkles'], ['downloads', 'Downloads', 'download'], ['about', 'Sobre', 'info']].map(([k, label, ic]) =>
    h(`button${section === k ? '.active' : ''}`, { onclick: () => { S.view = { name: 'settings', params: { section: k } }; renderContent(); } }, icon(ic), label)),
  h('div', { style: { height: '12px' } }),
  h('button', { onclick: () => go('diagnostics') }, icon('stethoscope'), 'Diagnóstico'));
  const body = { general: settingsGeneral, telegram: settingsTelegram, metadata: settingsMetadata, downloads: () => settingsDownloads({ rerender: () => renderContent({ keepTop: true }) }), about: settingsAbout }[section]();
  return { body: h('div.page', h('div.settings', nav, body)) };
}

function settingsGeneral() {
  return h('section',
    h('h2', 'Atualizações'), h('div.card', updateSettingsRow('Alexandria Admin')),
    h('h2', 'Aparência'),
    h('div.card.pad', h('p.small.muted', 'O Admin usa sempre o tema escuro (tinta), para não confundir com o Alexandria, que é de papel. O tema do Alexandria se escolhe nas configurações dele.')));
}

function settingsTelegram() {
  const st = S.tg || {};
  const sec = h('section', h('h2', 'Conta'));
  if (st.state === 'ready') {
    sec.append(h('div.card.pad', accountCard(st, {
      onLogout: async () => {
        if (!(await confirmDialog({ title: 'Sair desta conta?', message: 'Para publicar de novo, será preciso entrar outra vez. A fila de envio fica parada até lá.', confirmLabel: 'Sair', danger: true }))) return;
        await api.tg.logout();
      },
    })),
    h('div.card', setting('Tamanho máximo por arquivo', st.user?.premium
      ? 'Sua conta é Premium: o Telegram aceita arquivos de até 4 GB.'
      : 'Conta comum: até 2 GB por arquivo. Se você assinar o Telegram Premium, o limite sobe para 4 GB — o app percebe sozinho.',
    h(`span.badge.${st.user?.premium ? 'signal' : 'outline'}`, st.user?.premium ? icon('star') : null, st.user?.premium ? '4 GB' : '2 GB'))));
    sec.append(h('h2', 'Canal do acervo'), h('div.card.pad', channelPicker({ selectedId: st.channelId, requireAdmin: true, onSelected: () => {} }).el));
    sec.append(h('h2', 'Configurar o Alexandria (leitor)'), h('div.card.pad.col', { style: { gap: '10px' } },
      h('p.muted', 'Gere um arquivo com as credenciais e o canal para abrir no Alexandria de outro computador (ou de outra pessoa): lá é só escolher "Usar arquivo de configuração". Guarde-o com cuidado — ele dá acesso ao canal para quem entrar com uma conta que participa dele.'),
      h('div.row', busyButton('Gerar arquivo de configuração', { iconName: 'download' }, async () => { const r = await api.setup.export(); if (r?.error) toast('error', r.error); else if (r?.ok) { toast('success', `Salvo em ${r.file}`); S.settings = await api.settings.get(); } }))));
  } else if (st.state === 'logged-out') {
    sec.append(h('div.card.pad', loginPanel({ onLoggedIn: (u) => toast('success', `Conectado como ${u?.name || 'você'}.`) }).el));
  } else {
    sec.append(h('div.card.pad', h('p.muted', st.error || 'Configure as credenciais abaixo para conectar.')));
  }
  sec.append(h('h2', 'Credenciais do aplicativo'), h('div.card.pad', credentialsForm({ settings: S.settings, compact: true, showImport: true, onSaved: () => {} })));
  return sec;
}

function settingsMetadata() {
  const claudeLine = h('span.small.mono', 'Procurando…');
  api.claude.find().then((r) => { claudeLine.textContent = r?.path ? `${r.path}${r.version ? ` (v${r.version})` : ''}` : 'Não encontrado'; });
  const model = claudeModelSelect();
  const descMax = h('input.input', { type: 'number', min: 200, max: 2000, step: 50, value: S.settings.descriptionMax, style: { width: '110px' } });
  descMax.addEventListener('change', () => saveSetting({ descriptionMax: Number(descMax.value) }));
  const instr = h('textarea.input', { rows: 3, style: { width: '360px', flex: 'none' }, placeholder: 'Ex.: prefira os títulos das edições brasileiras; use "Editora Abril" sem "S.A."' }, S.settings.claudeInstructions || '');
  instr.addEventListener('change', () => saveSetting({ claudeInstructions: instr.value }));
  return h('section',
    h('h2', 'Busca nas bases de livros'),
    h('div.card',
      setting('Google Books e Open Library', 'Botão "Buscar dados na internet" na ficha. Só o título, o autor ou o ISBN da obra são enviados, sem conta.', switchSetting('onlineLookup')),
      setting('Chave do Google Books (opcional)', 'O Admin usa sempre o Google Books de graça, sem chave. Essa cota é de todo mundo e costuma acabar no meio do dia: a busca volta vazia e as capas de Buscar livros não aparecem. Com uma chave sua aqui, ela entra só nessa hora. Crie em console.cloud.google.com: um projeto, ative a "Books API" e, em Credenciais, crie uma "Chave de API".', secretField('googleBooksKey', { onSaved: () => renderContent({ keepTop: true }) })),
      testerRow('Testar', async () => { const r = await api.meta.testGoogle(); return r?.error ? r : r.test.ok ? r.test : { error: r.test.message }; }, (t) => t.message)),
    h('h2', 'Claude'),
    h('div.card',
      setting('Pesquisar com o Claude', 'O Claude Code (instalado e com a sua conta) pesquisa cada obra na internet e preenche série, número, autores, editora, ano e sinopse. Só os nomes dos arquivos e os dados já encontrados vão para ele.', switchSetting('claudeOn')),
      setting('Onde está o Claude Code', claudeLine, h('div.row', busyButton('Procurar de novo', { size: 'small', iconName: 'search' }, async () => { const r = await api.claude.find(); claudeLine.textContent = r?.path || 'Não encontrado'; }),
        busyButton('Escolher…', { size: 'small', iconName: 'folder' }, async () => { const r = await api.claude.pick(); if (r?.ok) { claudeLine.textContent = r.path; S.settings.claudePath = r.path; } }))),
      setting('Modelo', 'Qual modelo do Claude faz as pesquisas. Também dá para trocar na faixa do Claude, no Acervo.', model),
      setting('Tamanho máximo da sinopse', 'Em caracteres.', descMax),
      setting('Instruções extras', 'Vão junto em todo pedido ao Claude.', instr)));
}

function settingsAbout() {
  return h('section', h('h2', 'Sobre o Alexandria Admin'),
    h('div.card.pad.col',
      h('p', 'O Alexandria Admin cataloga HQs antigas, mangás, revistas e livros num canal privado do Telegram: lê os dados de cada arquivo (ComicInfo.xml, EPUB, PDF, nome do arquivo), completa com o Google Books, a Open Library ou o Claude, envia o arquivo e a capa e publica o catálogo que o Alexandria lê.'),
      h('p.muted', `Versão ${S.info.version} · ${S.info.platform === 'win32' ? 'Windows' : S.info.platform === 'darwin' ? 'macOS' : 'Linux'}`),
      h('p.small.faint', 'PDFs lidos com PDF.js (Apache 2.0); RAR com unrar (WebAssembly); 7z com 7-Zip (WebAssembly). Fontes Geist, Geist Mono e Newsreader (OFL).'),
      h('div.row', button('Página do projeto', { iconName: 'external', onClick: () => api.openExternal('https://github.com/luiscriativo/alexandria') }))));
}

function diagView() {
  return {
    body: h('div.page',
      diagnosticsView({
        showHeader: false,
        onFix: async (id) => {
          if (id === 'publish') { const r = await api.catalog.publish(); if (r?.error) toast('error', r.error); return; }
          if (id === 'retry-uploads') { await api.queue.retryAll(); go('queue'); return; }
          if (id === 'retry-pending') { await retry([]); return; }
          if (id === 'delete-missing') { await deleteMissing(); return; }
          if (id.startsWith('settings:')) { go('settings', { section: id.split(':')[1] }); return; }
          if (id === 'login') go('settings', { section: 'telegram' });
        },
        howItWorks: 'Cada obra vira <b>duas mensagens no canal privado</b>: a capa (foto) e o arquivo (documento: CBZ, CBR, PDF, EPUB…). O <b>catálogo</b> — um arquivo compactado com os dados de todas as obras — fica numa mensagem fixada e é republicado alguns segundos depois de cada mudança. O Alexandria (leitor) lê esse catálogo e busca as capas e os arquivos no canal. Os arquivos originais no seu computador nunca são alterados.',
      })),
  };
}

// ── Boas-vindas ──────────────────────────────────────────────────────────

let welcomeStep = null;
let welcomeLogin = null;

function needsWelcome() {
  const st = S.tg;
  if (!st) return false;
  if (welcomeStep) return true;
  if (!st.hasCredentials) { welcomeStep = 'credentials'; return true; }
  if (st.state === 'logged-out') { welcomeStep = 'login'; return true; }
  if (st.state === 'ready' && !st.channelId) { welcomeStep = 'channel'; return true; }
  return false;
}

const WL_STEPS = [['credentials', 'Credenciais'], ['login', 'Conta'], ['channel', 'Canal'], ['metadata', 'Metadados']];

function renderWelcome() {
  welcomeLogin?.dispose();
  welcomeLogin = null;
  const step = welcomeStep;
  const idx = WL_STEPS.findIndex(([k]) => k === step);
  let body;
  if (step === 'credentials') {
    body = h('div.col', { style: { gap: '16px' } },
      h('p.muted', { style: { lineHeight: 1.55 } }, 'O Admin publica as obras num canal privado do Telegram com a sua conta. Primeiro, as credenciais do aplicativo — um par só, que serve para o Admin e para o Alexandria.'),
      credentialsForm({ settings: S.settings, onSaved: (st) => { S.tg = st; advanceWelcome(); } }),
      h('div.row.small.faint', 'Já tem um arquivo de configuração?', importButton(async (st) => { S.tg = st; advanceWelcome(); })));
  } else if (step === 'login') {
    welcomeLogin = loginPanel({ accountHint: 'Entre com a conta do Telegram que administra o canal do acervo.', onLoggedIn: async (u) => { toast('success', `Conectado como ${u?.name || 'você'}.`); S.tg = await api.tg.status(); advanceWelcome(); } });
    body = welcomeLogin.el;
  } else if (step === 'channel') {
    body = h('div.col', { style: { gap: '14px' } }, h('p.muted', 'Escolha o canal onde as obras serão publicadas. Use um canal privado em que esta conta é administradora — se ainda não tem, crie um no Telegram (Novo canal → Privado) e volte aqui.'),
      channelPicker({ selectedId: S.tg?.channelId, requireAdmin: true, onSelected: async () => { S.tg = await api.tg.status(); advanceWelcome(); } }).el);
  } else {
    const claudeLine = h('div.small.faint', 'Procurando o Claude Code…');
    const claudeChip = h('span.chip', '…');
    api.claude.find().then((r) => {
      clear(claudeLine, r?.path ? `Para HQs antigas: pesquisa série, número, autores e editora na internet. Encontrado em ${r.path}${r.version ? ` (v${r.version})` : ''}.` : 'Para HQs antigas: pesquisa série, número, autores e editora. Não encontrado neste computador — instale o Claude Code e rode "claude" uma vez para entrar (dá para fazer depois).');
      claudeChip.className = `chip ${r?.path ? 'ok' : 'warn'}`;
      claudeChip.textContent = r?.path ? 'encontrado' : 'não encontrado';
    });
    const toggle = (key) => {
      const box = h(`button.check-box${S.settings[key] ? '.on' : ''}`, { onclick: async () => { const r = await api.settings.set({ [key]: !S.settings[key] }); if (r?.settings) S.settings = r.settings; renderWelcome(); } }, S.settings[key] ? icon('check') : null);
      return box;
    };
    body = h('div.col', { style: { gap: '6px' } },
      h('p.muted', { style: { lineHeight: 1.55, marginBottom: '8px' } }, 'Os dados das obras vêm do nome e de dentro dos arquivos. Estas fontes completam o que faltar — dá para mudar depois em Configurações › Metadados.'),
      h('div.check-line', toggle('onlineLookup'), h('div.grow', h('b', 'Google Books e Open Library'), h('div.small.faint', 'Para livros: sinopse, ISBN, editora e capa. Sem conta; só o título ou o ISBN são enviados.')), h('span.chip.ok', 'pronto')),
      h('div.check-line', toggle('claudeOn'), h('div.grow', h('b', 'Claude Code'), claudeLine), claudeChip),
      h('div.row', { style: { gap: '10px', marginTop: '14px' } }, button('Concluir', { kind: 'primary', iconName: 'check', onClick: finishWelcome }), button('Pular por agora', { onClick: finishWelcome })));
  }
  clear(root, h('div.welcome', h('div.drag.welcome-drag'),
    h('div.wl-card',
      h('div.wl-head', adminMark(), h('div.grow', h('div.wl-name', 'ALEXANDRIA ADMIN'), h('div.wl-sub', 'Catalogue HQs e livros: você confere a ficha, o Admin envia e publica.')), h('span.chip', `v${S.info.version}`)),
      h('div.wl-steps', WL_STEPS.map(([, label], i) => h(`div.wl-step${i === idx ? '.on' : i < idx ? '.done' : ''}`, h('b', i < idx ? icon('check') : String(i + 1)), label))),
      h('div.wl-body', body,
        idx > 0 && step !== 'metadata' ? h('div.row', button('Voltar', { kind: 'ghost', iconName: 'arrow-left', onClick: () => { welcomeStep = WL_STEPS[Math.max(0, idx - 1)][0]; renderWelcome(); } })) : null))));
}

function advanceWelcome() {
  const st = S.tg;
  if (!st?.hasCredentials) welcomeStep = 'credentials';
  else if (st.state !== 'ready') welcomeStep = 'login';
  else if (!st.channelId) welcomeStep = 'channel';
  else welcomeStep = 'metadata';
  renderWelcome();
}

function finishWelcome() {
  welcomeStep = null;
  welcomeLogin?.dispose();
  welcomeLogin = null;
  api.settings.set({ welcomeDone: true });
  toast('success', 'Tudo pronto! Importe as primeiras obras.');
  S.view = { name: works().length ? 'library' : 'import', params: {} };
  render();
}

// ── Ocupado (capas sendo enviadas, Claude pesquisando uma obra) ───────────

function paintBusy() {
  document.getElementById('busy')?.remove();
  if (!S.busy) return;
  document.body.append(h('div.busy-overlay', { id: 'busy' }, h('div.busy-card',
    icon('loader', 'spin'), h('div.grow', S.busy.message || 'Aguarde…'),
    S.busy.cancel === 'claude' ? button('Parar', { size: 'small', iconName: 'x', onClick: () => api.work.stopSuggest() }) : null)));
}

// ── Início do app ────────────────────────────────────────────────────────

async function boot() {
  S.info = await api.info();
  document.documentElement.classList.add(`platform-${S.info.platform}`);
  watchTheme(S.info.theme);
  let cat;
  let dls;
  [S.settings, S.tg, cat, S.jobs, S.imp, dls] = await Promise.all([api.settings.get(), api.tg.status(), api.catalog.get(), api.queue.list(), api.importer.state(), api.dl.state()]);
  S.downloads = dls?.items || [];
  S.dlStatus = dls?.status || null;
  S.dlSources = dls?.sources || {};
  S.dlZima = dls?.zima || null;
  S.catalog = cat?.catalog || null;
  S.catStatus = cat?.status || { state: 'idle' };
  if (S.imp?.drafts?.length) S.impSelected = S.imp.drafts[0].id;
  installPasswordPrompt();
  await initUpdates('Alexandria Admin');

  api.on('tg:status', (st) => {
    const before = S.tg;
    S.tg = st;
    if (welcomeStep) { if (welcomeStep === 'login' && st.state === 'ready') advanceWelcome(); return; }
    if (needsWelcome()) { render(); return; }
    if (before?.state !== st.state || before?.channel?.id !== st.channel?.id || before?.channelError !== st.channelError || !!before?.user?.premium !== !!st.user?.premium) render();
    else refreshRail();
  });
  api.on('catalog', (c) => {
    S.catalog = c;
    dupsLater();
    if (welcomeStep) return;
    if (['library', 'series'].includes(S.view.name)) {
      const ae = document.activeElement;
      const typing = ae && (root.querySelector('#panel')?.contains(ae) || (ae.tagName === 'TEXTAREA' && S.view.name === 'series') || root.querySelector('.a-top')?.contains(ae));
      // Digitando na ficha, na busca ou na descrição de uma série: só a lista
      if (typing && S.view.name === 'library') { const scroll = root.querySelector('.a-scroll'); const top = scroll.scrollTop; const pool = coverPool(scroll); current = libraryView(); clear(scroll, current.body); reuseCovers(scroll, pool); scroll.scrollTop = top; refreshRail(); }
      else if (typing) refreshRail();
      else if (S.view.name === 'library' && patchLibrary()) { /* só as obras que mudaram */ }
      else renderContent({ keepTop: true });
    } else refreshRail();
  });
  steadyAnimations(); // andamento sem pisca-pisca: ver shared/renderer/ui.js
  api.on('catalog:status', (s) => {
    const before = S.catStatus;
    S.catStatus = s;
    if (welcomeStep) return;
    if (!!before?.conflict !== !!s.conflict || (before?.pausedUntil || 0) !== (s.pausedUntil || 0) || (before?.state !== s.state && ['error', 'offline', 'synced'].includes(s.state))) root.querySelector('.banners')?.replaceWith(bannersEl());
    refreshRail();
    // A situação escrita no topo do Acervo acompanha (antes só mudava ao redesenhar a lista)
    const label = root.querySelector('.sync-label');
    if (label) { label.textContent = syncText(s); const led = root.querySelector('.sync-led'); if (led) led.className = `led sync-led ${(SYNC[s.state] || ['warn'])[0]}`; }
  });
  api.on('queue:job', (j) => {
    const i = S.jobs.findIndex((x) => x.id === j.id);
    jobsChanged();
    if (i >= 0) S.jobs[i] = j; else S.jobs.push(j);
    if (S.view.name === 'queue') current?.updateJob?.(j);
    else if (S.view.name === 'library') {
      const el = root.querySelector(`[data-work="${j.target?.workId}"]`);
      const w = workById(j.target?.workId);
      if (el && w) { const pool = coverPool(el); const nu = el.tagName === 'TR' ? workRow(w) : workTile(w); reuseCovers(nu, pool); el.replaceWith(nu); }
    }
  });
  api.on('queue:removed', (id) => { jobsChanged(); S.jobs = S.jobs.filter((j) => j.id !== id); if (S.view.name === 'queue') current?.refresh?.(); });
  api.on('queue:reset', (jobs) => { jobsChanged(); S.jobs = jobs; if (S.view.name === 'queue') current?.refresh?.(); });
  api.on('queue:summary', (s) => {
    const changed = s.active !== S.queueSummary.active || s.errors !== S.queueSummary.errors;
    S.queueSummary = s;
    if (changed) refreshRail();
  });
  // Downloads: cada um que anda atualiza a lista, o contador do menu e a capa dele na busca
  const dlChanged = (item, removedId) => {
    if (S.view.name === 'downloads') current?.refreshDownloads?.();
    else if (S.view.name === 'search' && onDownloadChange(item, removedId)) renderContent({ keepTop: true });
    else onDownloadChange(item, removedId);
    refreshRail();
  };
  api.on('dl:item', (r) => { const i = S.downloads.findIndex((x) => x.id === r.id); if (i >= 0) S.downloads[i] = r; else S.downloads.unshift(r); dlChanged(r); });
  api.on('dl:removed', (id) => { S.downloads = S.downloads.filter((x) => x.id !== id); dlChanged(null, id); });
  api.on('dl:reset', (items) => { S.downloads = items || []; dlChanged(); });
  api.on('dl:status', (st) => { const before = S.dlStatus; S.dlStatus = st; if (S.view.name === 'downloads') { if (JSON.stringify(before?.configured) !== JSON.stringify(st.configured)) renderContent(); else current?.refreshDownloads?.(); } });
  api.on('dl:show', () => go('downloads'));
  api.on('requests:show', () => go('requests'));
  watchConvert();
  // Os downloads das Fontes aparecem na página Downloads: o contador do menu e a lista de lá acompanham
  api.on('tgs:state', (st) => {
    const sig = () => { const c = dlCounts(); return `${c.active}|${c.attention}`; };
    const before = sig();
    const had = (S.tgs?.st?.downloads || []).length;
    onTgsState(st);
    if (before !== sig()) refreshRail();
    if (S.view.name !== 'downloads') return;
    if (current?.refreshDownloads) current.refreshDownloads(); else if (!had && (st?.downloads || []).length) renderContent();
  });
  api.on('requests:summary', (s) => { onRequestsSummary(s); refreshRail(); });
  api.requests.list({}).then((st) => { if (st?.ok) { Object.assign(S.requests, { enabled: st.enabled, summary: st.summary }); refreshRail(); } });
  api.on('dl:zima', (z) => { S.dlZima = z; if (S.view.name === 'downloads') current?.refreshDownloads?.(); else if (S.view.name === 'search') renderContent({ keepTop: true }); });
  api.on('import:state', (st) => onImportState(st));
  api.on('import:progress', (p) => {
    S.impProgress = p?.stage === 'done' ? null : p;
    // Listando a pasta: a contagem de obras achadas sobe na faixa de andamento
    if (p?.stage === 'scanning' && S.view.name === 'import') { paintScan(); return; }
    const strip = root.querySelector('.import-list .progress > div');
    if (strip && p?.total) strip.style.width = `${Math.round((p.done / p.total) * 100)}%`;
  });
  api.on('busy', (b) => {
    if (b?.cancel === 'claude') { S.claudeBusy = true; research.busy({ message: b.message, detail: b.detail || '' }); return; }
    if (!b && S.claudeBusy) { S.claudeBusy = false; research.busy(null); }
    S.busy = b;
    paintBusy();
  });
  api.on('toast', ({ kind, message }) => toast(kind, message));

  document.addEventListener('keydown', (e) => {
    if (S.view.name === 'search' && !document.querySelector('.modal-backdrop') && searchKey(e)) return;
    if (S.view.name === 'series' && !document.querySelector('.modal-backdrop') && !isTyping(e) && seriesKey(e)) return;
    if (isTyping(e)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); if (S.view.name !== 'library' && S.view.name !== 'search') go('library'); setTimeout(() => root.querySelector('.a-top .search input')?.focus(), 30); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); pickFiles(); }
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => { const handled = e.defaultPrevented; e.preventDefault(); if (!handled && !welcomeStep) addPaths(filesFromDrop(e)); });

  if (S.info.dev) window.__admin = { S, go, select, render };
  render();
  // Confere de vez em quando se a conta virou (ou deixou de ser) Premium: muda o limite por arquivo
  setInterval(() => { if (S.tg?.state === 'ready') api.limits(); }, 15 * 60 * 1000);
}

boot();
