// Telas de cadastro do servidor: Acervo (o que já está guardado no HD) e Importar (o que chegou
// à pasta entrada e espera uma decisão sua; o resto é guardado no acervo assim que é lido). A lista fica à esquerda e a ficha da obra
// escolhida, à direita — o mesmo desenho do Admin, com a mesma ficha (shared/meta-form.js).
import { api } from './api.js';
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, modal, lazyFill } from './shared/ui.js';
import { coverEl, bookSub } from './shared/widgets.js';
import { metaForm, lookupPatch, lookupPanel, LANGS } from './shared/meta-form.js';
import { displayTitle, numberLabel, searchWorks, sortWorks, filterWorks, KIND_LABEL } from './shared/catalog-view.js';
import { formatBytes, plural } from './shared/format.js';
import { research, researchWorkButton, reviewStrip, pickImageFile, imageChoice, pickUrl } from './claude-views.js';
import { coverDialog } from './shared/claude-research.js';
import { openCheck } from './shared/check-view.js';
import { convertWorks } from './convert-view.js';
import { repeatedView } from './shared/repeated-view.js';
import { measured, verdictOf, qualityPick, qualityReason, qualityShort, qualityLines, qualityNote, pairView } from './shared/version-quality.js';
import { T, remoteWorks, remoteById, scopeToggle, tgBadge, telegramStrips, sendButton, bringButton, telegramSection, remoteInspector, channelDupPanel, channelDupBadge } from './telegram-views.js';

const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };
const fmtName = (f) => FORMAT_NAME[f] || String(f || '?').toUpperCase();
/** O que vale a pena enviar: obras e imagens (pasta de imagens vira HQ). O resto o servidor recusaria. */
const UPLOAD_EXT = /\.(cbz|cbr|cb7|cbt|zip|rar|7z|tar|pdf|epub|mobi|prc|azw|azw3|kf8|fb2|jpe?g|png|webp|gif|bmp|avif|jfif|xml)$/i;
const JUNK = /^(\.ds_store|thumbs\.db|desktop\.ini|\._.*)$/i;

/** Estado destas telas (o app.js guarda a navegação e a situação do HD). */
export const C = {
  works: [],            // obras do acervo
  series: [],           // descrições das séries
  loaded: false,        // o acervo já foi aberto no servidor
  selected: null,       // obra do acervo na ficha
  checked: new Set(),   // obras do acervo marcadas
  query: '',
  kind: '',
  sort: 'recent',
  dups: [],             // grupos de obras repetidas do acervo: [{ ids, rules }]
  dupsOn: false,        // o Acervo está mostrando só as repetidas
  imp: null,            // lista da importação (estado vindo do servidor)
  progress: null,       // andamento de procurar / guardar
  impSelected: null,    // obra da importação na ficha
  impChecked: new Set(),
  upload: null,         // envio pelo navegador em andamento: { done, total, bytes, bytesTotal, current, skipped, failed, abort }
};

let host = { repaint: () => {}, go: () => {}, libraryOk: () => false, openPanel: () => {} };
export function setCatalogHost(h2) { host = { ...host, ...h2 }; }

export const workById = (id) => C.works.find((w) => w.id === id) || null;
const draftById = (id) => (C.imp?.drafts || []).find((d) => d.id === id) || null;
export const coverUrl = (w, mini = false) => (w?.remote ? (w.cover ? `/media/capa/canal-${w.cover}` : null) : w?.local?.cover ? `/media/obra/${encodeURIComponent(w.id)}/capa?${mini ? 'p=1&' : ''}v=${encodeURIComponent(w.updatedAt || '')}` : null);
/**
 * A janela da capa para uma obra da importação: a mesma do Acervo, sem as capas do Claude (a obra
 * ainda não está no acervo). A gravação tem a própria espera: vai direto, sem a trava de ações.
 */
const draftCoverHost = (applied) => ({
  title: (d) => displayTitle(asWork(d)),
  coverSrc: (d) => draftCoverUrl(d),
  insideCovers: async (d) => { const r = await api.importer.coverPicks(d.id); return r?.ok === false && !r.canceled ? { error: r.error || 'Não foi possível abrir as imagens do arquivo.' } : r; },
  canRemoveCover: true,
  itemSrc: pickUrl,
  pickImage: () => pickImageFile(),
  dropImage: async (file) => imageChoice(file),
  applyCover: async (d, v) => applied(v.kind === 'file' ? await window.api.importer.uploadCover(d.id, v.ref) : await window.api.importer.setCover(d.id, v.kind === 'remove' ? { kind: 'remove' } : { kind: 'pick', set: v.set, name: v.item.name })),
});

const draftCoverUrl = (d) => (d?.cover?.file ? `/media/rascunho/${encodeURIComponent(d.id)}/capa?v=${encodeURIComponent(d.cover.hash || '')}` : null);
/** A obra como ficaria no acervo (para o título e a capa de reserva da lista). */
const asWork = (d) => ({ ...d.meta, format: d.format, id: d.id });
const badgeText = (w) => (w.number ? (/^\d/.test(w.number) ? `Nº ${w.number}` : w.number.slice(0, 10)) : w.volume != null ? `Vol. ${w.volume}` : KIND_LABEL[w.kind]);
export const putWork = (w) => { const i = C.works.findIndex((x) => x.id === w.id); if (i >= 0) C.works[i] = w; else C.works.push(w); };

/** Escolher um arquivo do computador (a caixa do sistema). */
function pickFiles({ accept = '', multiple = false, folder = false } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
    if (folder) input.webkitdirectory = true;
    input.addEventListener('change', () => { resolve([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

// ── Dados ────────────────────────────────────────────────────────────────

export async function loadCatalog() {
  const r = await api.catalog.get();
  if (!r?.ok) return;
  C.works = r.works || [];
  C.series = r.series || [];
  C.loaded = !!r.loaded;
  const ids = new Set(C.works.map((w) => w.id));
  if (C.selected && !ids.has(C.selected)) C.selected = null;
  for (const id of [...C.checked]) if (!ids.has(id) && !remoteById(id)) C.checked.delete(id);
  await loadDups();
}

// ── Repetidas dentro do acervo ───────────────────────────────────────────
//
// Os grupos vêm do servidor (as regras da importação, shared/main/duplicates.js) e são pedidos
// de novo um instante depois de cada obra gravada ou tirada.

let dupsTimer = null;
let dupRows = 0; // quantos grupos a lista de repetidas já tinha desenhado
const dupsSig = (groups) => (groups || []).map((g) => `${g.ids.join(',')}:${g.rules.join(',')}`).join('|');
/** Lê os grupos de repetidas. Devolve true se mudaram. */
async function loadDups() {
  const r = await api.work.duplicates();
  if (!r?.ok) return false;
  const changed = dupsSig(r.groups) !== dupsSig(C.dups);
  C.dups = r.groups || [];
  return changed;
}
function dupsLater(onList) {
  clearTimeout(dupsTimer);
  dupsTimer = setTimeout(async () => { if (await loadDups()) host.repaint(onList('library') ? { keepScroll: true } : { chrome: true }); }, 800);
}

/** Os grupos de repetidas que a busca e o tipo escolhidos deixam ver. */
function visibleDups() {
  const ids = new Set(visibleWorks().map((w) => w.id));
  return C.dups.filter((g) => g.ids.some((id) => ids.has(id)));
}

/** Fica esta obra; as outras do grupo vão para a lixeira da biblioteca. */
async function keepRepeated(group, keep) {
  const others = group.ids.filter((id) => id !== keep.id && workById(id));
  if (!others.length) return;
  const yes = await confirmDialog({
    title: `Ficar só com "${displayTitle(keep)}"?`,
    message: h('div.col', { style: { gap: '10px' } },
      h('p.muted', `${others.length === 1 ? 'A pasta da outra obra do grupo (arquivo, capa e ficha) vai' : `As pastas das outras ${others.length} obras do grupo (arquivo, capa e ficha) vão`} para a lixeira da biblioteca, onde ${others.length === 1 ? 'fica' : 'ficam'} 30 dias antes de ${others.length === 1 ? 'ser apagada' : 'serem apagadas'}.`),
      h('ul.notes', others.map((id) => h('li', displayTitle(workById(id)), workById(id).local?.size ? ` · ${formatBytes(workById(id).local.size)}` : '')))),
    confirmLabel: 'Mover para a lixeira', danger: true,
  });
  if (!yes) return;
  const r = await api.work.trashMany(others);
  if (!r?.ok) toast('error', r?.error || 'Não foi possível mover para a lixeira.'); else toast('success', `${plural(r.count, 'obra movida', 'obras movidas')} para a lixeira.`);
  for (const id of others) C.checked.delete(id);
  await loadCatalog();
  host.repaint({ keepScroll: true });
}

/** As obras do grupo ficam todas e não são mais apontadas como repetidas umas das outras. */
async function distinctRepeated(group) {
  const r = await api.work.distinct(group.ids);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível guardar a escolha.'); return; }
  toast('success', `${plural(group.ids.length, 'obra fica', 'obras ficam')} no acervo como obras diferentes.`);
  await loadCatalog();
  host.repaint({ keepScroll: true });
}

export async function loadImport() {
  const st = await api.importer.state();
  if (st && Array.isArray(st.drafts)) setImportState(st);
}

function setImportState(st) {
  C.imp = st;
  C.progress = st.progress || null;
  const ids = new Set(st.drafts.map((d) => d.id));
  for (const id of [...C.impChecked]) if (!ids.has(id)) C.impChecked.delete(id);
  if (C.impSelected && !ids.has(C.impSelected)) C.impSelected = null;
}

/** Avisos do servidor que mudam estas telas. view() diz qual tela está aberta. */
export function wireCatalogEvents(view) {
  const onList = (name) => view() === name;
  api.on('catalog:reload', async () => { await loadCatalog(); if (onList('library')) host.repaint({ keepScroll: true }); else host.repaint({ chrome: true }); });
  api.on('work:saved', (w) => {
    const isNew = !workById(w.id);
    putWork(w);
    if (onList('library')) { if (isNew) host.repaint({ list: true }); else refreshTile(w); } else host.repaint({ chrome: true });
    dupsLater(onList);
  });
  api.on('work:removed', ({ id }) => {
    C.works = C.works.filter((w) => w.id !== id);
    C.checked.delete(id);
    if (C.selected === id) C.selected = null;
    if (onList('library')) host.repaint({ keepScroll: true });
    dupsLater(onList);
  });
  api.on('import:state', (st) => { setImportState(st); if (onList('import')) host.repaint({ keepPanel: !!draftById(C.impSelected), keepScroll: true }); else host.repaint({ chrome: true }); });
  api.on('import:draft', (d) => {
    if (!C.imp) return;
    if (!C.imp.drafts.some((x) => x.id === d.id)) C.imp.drafts.push(d);
    if (onList('import')) appendRow(d); else host.repaint({ chrome: true });
  });
  api.on('import:saved', ({ draftId }) => {
    if (!C.imp) return;
    C.imp.drafts = C.imp.drafts.filter((d) => d.id !== draftId);
    C.impChecked.delete(draftId);
    if (C.impSelected === draftId) C.impSelected = null;
    if (onList('import')) document.querySelector(`.item[data-draft="${draftId}"]`)?.remove();
  });
  api.on('import:progress', (p) => { C.progress = p; if (onList('import')) paintProgress(); });
}

export const importCount = () => C.imp?.drafts?.length || 0;
export const hasPanel = (view) => (view === 'library' ? !!(workById(C.selected) || remoteById(C.selected)) : view === 'import' ? !!draftById(C.impSelected) : false);

// ── Edição em lote (a mesma caixa na importação e no acervo) ─────────────

/** Devolve { patch, tags, numberFrom } ou null. Só os campos preenchidos entram. */
async function bulkDialog(count) {
  const fields = {};
  const input = (key, attrs = {}) => (fields[key] = h('input.input', { type: 'text', spellcheck: false, ...attrs }));
  fields.kind = h('select.input', h('option', { value: '' }, '— não mudar —'), Object.entries(KIND_LABEL).map(([k, l]) => h('option', { value: k }, l)));
  fields.language = h('select.input', h('option', { value: '' }, '— não mudar —'), LANGS.map(([c, n]) => h('option', { value: c }, n)));
  const numberFrom = h('input.input', { type: 'number', min: 0, placeholder: 'ex.: 1' });
  const f = (label, el) => h('div.field', h('label', label), el);
  const v = await modal({
    title: `Editar ${plural(count, 'obra', 'obras')} de uma vez`, iconName: 'edit', wide: true,
    body: h('div.col', { style: { gap: '12px' } },
      h('p.small.muted', 'Só os campos preenchidos mudam; o resto fica como está em cada obra.'),
      h('div.meta-form', f('Tipo', fields.kind), f('Série', input('series')), f('Editora', input('publisher')), f('Gênero', input('category')),
        f('Autoria', input('authors', { placeholder: 'Separe com vírgulas' })), f('Arte', input('artists', { placeholder: 'Separe com vírgulas' })),
        f('Ano', input('year', { type: 'number', min: 1450, max: 2100 })), f('Idioma', fields.language),
        f('Tags (acrescentar)', input('tags', { placeholder: 'Separe com vírgulas' })),
        f('Numerar em sequência a partir de', numberFrom))),
    actions: [{ label: 'Cancelar', value: null }, { label: 'Aplicar', kind: 'primary', value: 'ok' }],
  });
  if (v !== 'ok') return null;
  const patch = {};
  for (const [k, el] of Object.entries(fields)) if (el.value.trim()) patch[k] = ['authors', 'artists'].includes(k) ? el.value.split(',').map((x) => x.trim()).filter(Boolean) : el.value.trim();
  const tags = patch.tags ? patch.tags.split(',').map((x) => x.trim()).filter(Boolean) : null;
  delete patch.tags;
  return { patch, tags, numberFrom: numberFrom.value === '' ? null : Number(numberFrom.value) };
}

// ── Acervo ───────────────────────────────────────────────────────────────

/** O Acervo mostra o que está no HD; "Só no Telegram" lista o que existe no canal e não aqui. */
const scopeWorks = () => (T.scope === 'remote' ? remoteWorks() : C.works);

function visibleWorks() {
  const all = scopeWorks();
  let list = C.kind ? filterWorks(all, { kind: C.kind }) : all;
  if (C.query.trim()) list = searchWorks(list, C.query);
  return sortWorks(list, C.sort);
}

function workTile(w) {
  const on = C.checked.has(w.id);
  const open = () => { C.selected = w.id; host.openPanel(); host.repaint({ keepScroll: true }); };
  return h(`article.book.tile${C.selected === w.id ? '.sel' : ''}${on ? '.checked' : ''}${w.missing ? '.pending' : ''}`, {
    dataset: { work: w.id }, tabindex: 0, title: displayTitle(w), onclick: open,
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } },
  },
  h('div.cover-wrap', { style: { position: 'relative' } },
    coverEl(w, coverUrl(w, true)),
    h('span.cover-badge', badgeText(w)),
    h(`button.ck.tile-ck${on ? '.on' : ''}`, { type: 'button', title: 'Marcar', 'aria-pressed': on ? 'true' : 'false', onclick: (e) => { e.stopPropagation(); if (on) C.checked.delete(w.id); else C.checked.add(w.id); host.repaint({ keepPanel: true, keepScroll: true }); } }, on ? icon('check') : null),
    h('div.tile-status', w.missing ? h('span.badge.err', icon('alert'), 'arquivo sumiu') : (w.local?.alternates || []).length ? h('span.badge.outline', `+${w.local.alternates.length} ${w.local.alternates.length === 1 ? 'formato' : 'formatos'}`) : null, h('span.tg-slot', tgBadge(w)))),
  h('div.book-title.clamp-2', displayTitle(w)),
  bookSub(w.kind === 'book' ? (w.authors || [])[0] : w.publisher || (w.authors || [])[0], [fmtName(w.format), (w.local?.size || w.file?.size) ? formatBytes(w.local?.size || w.file.size) : '']));
}

function refreshTile(w) {
  const el = document.querySelector(`.tile[data-work="${w.id}"]`);
  if (el) el.replaceWith(workTile(w));
  const t = document.querySelector('.work-insp .panel-title');
  if (t && C.selected === w.id) t.textContent = displayTitle(w);
}

async function bulkEditWorks(ids) {
  const r = await bulkDialog(ids.length);
  if (!r) return;
  if (Object.keys(r.patch).length) { const x = await api.work.bulk(ids, r.patch); if (!x?.ok) { toast('error', x?.error || 'Não foi possível aplicar.'); return; } }
  if (r.tags) for (const id of ids) { const w = workById(id); if (w) await api.work.update(id, { tags: [...(w.tags || []), ...r.tags] }); }
  if (r.numberFrom != null) { let n = r.numberFrom; for (const w of visibleWorks().filter((x) => ids.includes(x.id))) await api.work.update(w.id, { number: String(n++) }); }
  await loadCatalog();
  toast('success', 'Alterações aplicadas.');
  host.repaint({ keepScroll: true });
}

async function tidyFolders() {
  const p = await api.catalog.tidyPlan();
  if (!p?.ok) { toast('error', p?.error || 'Não foi possível conferir as pastas.'); return; }
  if (!p.plan.length) { toast('success', 'As pastas já combinam com as fichas: nada para arrumar.'); return; }
  const shown = p.plan.slice(0, 40);
  const ok = await modal({
    title: `Arrumar ${plural(p.plan.length, 'pasta', 'pastas')}`, iconName: 'folder', wide: true,
    body: h('div.col', { style: { gap: '12px' } },
      h('p.small.muted', 'A série, o título ou o tipo destas obras mudou depois de guardadas. Cada pasta é movida inteira (arquivo, capa e ficha) para o lugar que combina com a ficha. Nada é apagado.'),
      h('div.tidy-list', shown.map((x) => h('div.tidy-row', h('div.mono.small.faint.ellipsis', { title: x.from }, x.from.replace(/^acervo\//, '')), icon('arrow-right'), h('div.mono.small.ellipsis', { title: x.to }, x.to.replace(/^acervo\//, ''))))),
      p.plan.length > shown.length ? h('p.small.faint', `… e mais ${p.plan.length - shown.length}.`) : null),
    actions: [{ label: 'Cancelar', value: null }, { label: `Mover ${plural(p.plan.length, 'pasta', 'pastas')}`, kind: 'primary', value: 'ok' }],
  });
  if (ok !== 'ok') return;
  const r = await api.catalog.tidy([]);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível arrumar as pastas.'); return; }
  if (r.moved) toast('success', `${plural(r.moved, 'pasta movida', 'pastas movidas')}.`);
  if (r.failed.length) toast('error', `${plural(r.failed.length, 'pasta não pôde', 'pastas não puderam')} ser movida${r.failed.length === 1 ? '' : 's'}: ${r.failed[0].title} (${r.failed[0].error}).`);
  await loadCatalog();
  host.repaint({ keepScroll: true });
}

export function libraryView() {
  const list = visibleWorks();
  const ok = host.libraryOk();
  const search = h('input.input', { type: 'search', placeholder: 'Buscar por título, série, autor, editora, ano…', value: C.query, spellcheck: false, 'aria-label': 'Buscar no acervo' });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { C.query = search.value; host.repaint({ list: true }); }, 180); });
  const kinds = [['', 'Tudo'], ['comic', 'HQs'], ['book', 'Livros'], ['magazine', 'Revistas']];
  const seg = h('div.segmented', kinds.map(([v, label]) => h(`button${C.kind === v ? '.active' : ''}`, { type: 'button', onclick: () => { C.kind = v; host.repaint(); } }, label)));
  const sort = h('select.input.cat-sort', { 'aria-label': 'Ordem', onchange: (e) => { C.sort = e.target.value; host.repaint({ list: true }); } },
    [['recent', 'Mais recentes'], ['title', 'Título'], ['series', 'Série'], ['year', 'Ano']].map(([v, l]) => h('option', { value: v, selected: C.sort === v }, l)));
  const remote = T.scope === 'remote';
  const all = scopeWorks();
  const checked = [...C.checked].filter((id) => (remote ? remoteById(id) : workById(id)));

  const dupsOn = C.dupsOn && !remote;
  let body;
  if (dupsOn && C.works.length) {
    body = repeatedView({
      groups: visibleDups(), workById, coverSrc: (w) => coverUrl(w, true), fileOf: (w) => ({ size: w.local?.size || 0, name: w.local?.file || '' }), formatName: fmtName,
      canChange: ok, selected: C.selected, intro: 'as outras vão para a lixeira da biblioteca', initial: dupRows, onGrow: (n) => { dupRows = n; },
      onOpen: (w) => { C.selected = w.id; host.openPanel(); host.repaint({ keepScroll: true }); }, onKeep: keepRepeated, onDistinct: distinctRepeated,
    });
  } else if (!all.length && remote) {
    body = emptyState('send', 'Nada só no Telegram', 'Tudo o que está no canal também está no HD.');
  } else if (!C.works.length && !remote) {
    body = emptyState('library', 'O acervo está vazio',
      ok ? 'Abra Importar e arraste os arquivos para a página (ou coloque-os na pasta entrada da biblioteca): o Alexandria monta a ficha de cada obra e guarda no acervo; só o que precisar de uma decisão sua espera em Importar.' : 'Ligue a biblioteca no Painel para começar a cadastrar.',
      ok ? button('Ir para Importar', { kind: 'primary', iconName: 'file-in', onClick: () => host.go('import') }) : button('Abrir o Painel', { kind: 'primary', onClick: () => host.go('home') }));
  } else if (!list.length) {
    body = h('div.empty-line', icon('search'), 'Nenhuma obra com essa busca.');
  } else {
    body = h('div.book-grid.tiles');
    lazyFill(body, list, workTile, { batch: 60 });
  }
  return h('div.cat-page',
    h('header.cat-head',
      h('h1', 'Acervo'), h('span.chip', list.length === all.length ? plural(all.length, 'obra', 'obras') : `${list.length} de ${all.length}`),
      scopeToggle(C.works.length),
      h('span.spacer'),
      h('div.input-wrap.cat-search', icon('search'), search), seg, sort),
    h('div.toolbar-row',
      button('Conferir arquivos', { size: 'small', iconName: 'stethoscope', disabled: !C.works.length, title: 'Confere se os arquivos das obras abrem e mostra os que estão com problema (download cortado, arquivo corrompido)', onClick: checkFiles }),
      busyButton('Conferir com o HD', { size: 'small', iconName: 'refresh', busyLabel: 'Conferindo…', title: 'Compara o acervo com as pastas e fichas que estão no HD', disabled: !ok }, reconcile),
      busyButton('Arrumar pastas', { size: 'small', iconName: 'folder', busyLabel: 'Conferindo…', title: 'Move para o lugar certo as pastas de obras cuja série ou título mudou', disabled: !ok || !C.works.length }, tidyFolders),
      remote ? null : h(`button.chip${dupsOn ? '.active' : ''}`, { type: 'button', 'aria-pressed': dupsOn ? 'true' : 'false', title: 'Obras do acervo que parecem a mesma: escolha qual fica ou diga que são diferentes', onclick: () => { C.dupsOn = !C.dupsOn; host.repaint(); } }, `Repetidas · ${C.dups.length}`),
      h('span.spacer'),
      checked.length && remote ? [
        h('span.small.muted', plural(checked.length, 'marcada', 'marcadas')),
        bringButton(checked),
        button('Limpar', { size: 'small', kind: 'ghost', onClick: () => { C.checked.clear(); host.repaint({ keepPanel: true, keepScroll: true }); } }),
      ] : checked.length ? [
        h('span.small.muted', plural(checked.length, 'marcada', 'marcadas'), research.selectionNote()),
        sendButton(checked),
        button('Editar', { size: 'small', iconName: 'edit', disabled: !ok, onClick: () => bulkEditWorks(checked) }),
        button('Converter ou juntar', { size: 'small', iconName: 'file-zip', disabled: !ok, title: 'Muda o formato do arquivo das obras marcadas, ou junta as marcadas num arquivo só', onClick: () => convertWorks(checked.map((id) => workById(id)).filter(Boolean)) }),
        button('Mover para a lixeira', { size: 'small', kind: 'ghost danger', iconName: 'trash', disabled: !ok, onClick: async () => {
          const yes = await confirmDialog({ title: `Tirar ${plural(checked.length, 'obra', 'obras')} do acervo?`, message: 'As pastas (arquivo, capa e ficha) vão para a lixeira da biblioteca, onde ficam 30 dias antes de serem apagadas.', confirmLabel: 'Mover para a lixeira', danger: true });
          if (!yes) return;
          const r = await api.work.trashMany(checked);
          if (!r?.ok) toast('error', r?.error || 'Não foi possível mover para a lixeira.'); else toast('success', `${plural(r.count, 'obra movida', 'obras movidas')} para a lixeira.`);
          C.checked.clear();
          await loadCatalog();
          host.repaint({ keepScroll: true });
        } }),
        button('Limpar', { size: 'small', kind: 'ghost', onClick: () => { C.checked.clear(); host.repaint({ keepPanel: true, keepScroll: true }); } }),
      ] : null),
    telegramStrips(),
    remote ? null : reviewStrip(C.works, C.checked),
    !ok && C.works.length ? banner('warn', 'A biblioteca não está ligada', 'O acervo aparece para consulta, mas nada pode ser alterado até o HD voltar.') : null,
    body);
}

/** Varredura do acervo: confere se os arquivos abrem e deixa mover para a lixeira os que não abrem. */
function checkFiles() {
  const all = C.works.filter((w) => w.local && !w.missing);
  return openCheck({
    api: { state: () => api.check.state(), start: (scope) => api.check.start(scope), stop: () => api.check.stop(), on: (fn) => api.on('check:state', fn) },
    counts: { nocover: all.filter((w) => !w.local.cover).length, all: all.length },
    source: 'Os arquivos são lidos direto do HD da biblioteca.',
    removeLabel: 'Mover para a lixeira',
    removeHelp: 'As pastas dessas obras (arquivo, capa e ficha) vão para a lixeira da biblioteca, onde ficam 30 dias antes de serem apagadas.',
    onRemove: async (ids) => {
      const r = await api.work.trashMany(ids);
      if (!r?.ok) return { error: r?.error || 'Não foi possível mover para a lixeira.' };
      for (const id of ids) C.checked.delete(id);
      await loadCatalog();
      host.repaint({ keepScroll: true });
      return { ok: true, removed: r.count };
    },
    onView: (it) => window.open(`/ler/ver.html?kind=work&id=${encodeURIComponent(it.id)}${it.extra ? `&format=${encodeURIComponent(it.format)}` : ''}`, '_blank', 'noopener'),
    exists: (id) => !!workById(id),
  });
}

async function reconcile() {
  const r = await api.catalog.reconcile();
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível conferir o acervo.'); return; }
  const x = r.report;
  const parts = [x.adopted && `${plural(x.adopted, 'obra encontrada', 'obras encontradas')} no HD e incluída${x.adopted === 1 ? '' : 's'} no acervo`, x.moved && `${plural(x.moved, 'pasta mudou', 'pastas mudaram')} de lugar`, x.missing && `${plural(x.missing, 'obra está', 'obras estão')} sem o arquivo`, x.restored && `${plural(x.restored, 'ficha refeita', 'fichas refeitas')}`].filter(Boolean);
  toast(x.missing ? 'warn' : 'success', parts.length ? `Acervo conferido: ${parts.join('; ')}.` : `Acervo conferido: ${plural(x.scanned, 'obra', 'obras')} no HD, tudo no lugar.`);
  await loadCatalog();
  host.repaint({ keepScroll: true });
}

/** O botão da capa na ficha: abre a janela da capa (a mesma do leitor e do Admin). */
const coverButton = ({ has, disabled, open }) => h('div.row.wrap', { style: { gap: '6px' } },
  button('Trocar capa', { size: 'small', iconName: 'image', disabled, title: has ? 'Escolher a capa: uma imagem deste computador, uma de dentro do arquivo ou uma que o Claude achar' : 'Esta obra está sem capa: escolha uma imagem deste computador, uma de dentro do arquivo ou uma que o Claude achar', onClick: open }));

/** Os arquivos da obra: o principal e os outros formatos. */
/** Abre o arquivo na tela de leitura, numa aba nova, só para conferir (não guarda progresso). */
function viewButton(kind, id, format, label = 'Visualizar') {
  const url = `/ler/ver.html?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}${format ? `&format=${encodeURIComponent(format)}` : ''}`;
  return button(label, { size: 'small', kind: label ? '' : 'ghost', iconName: 'book-open', title: 'Abre o arquivo na tela de leitura, numa aba nova, só para conferir se está tudo certo. Nada é guardado (nem a página em que você parou).', onClick: () => window.open(url, '_blank', 'noopener') });
}

function filesSection(w, canEdit) {
  const act = async (fn, done) => { const r = await fn(); if (!r?.ok) { toast('error', r?.error || 'Não foi possível concluir.'); return; } putWork(r.work); if (done) toast('success', done); host.repaint({ keepScroll: true }); };
  return h('div.insp-section', h('div.label', 'No HD'),
    h('div.kv-lines',
      h('div.row', icon('folder'), h('span.ellipsis.grow.mono', { title: w.local?.dir }, w.local?.dir || '—')),
      h('div.row', icon('file'), h('span.ellipsis.grow', { title: w.local?.file }, w.local?.file || '—'), h('span.fmt', fmtName(w.format)), h('span.small.faint.mono', formatBytes(w.local?.size || 0)),
        w.missing ? null : viewButton('work', w.id, ''),
        w.missing ? null : button('Converter', { size: 'small', iconName: 'file-zip', disabled: !canEdit, title: 'Muda o formato do arquivo desta obra (para CBZ, CB7, CBT ou PDF)', onClick: () => convertWorks([w]) })),
      (w.local?.alternates || []).map((a) => h('div.col.alt-file', { style: { gap: '4px' } },
        h('div.row', icon('file'), h('span.ellipsis.grow', { title: a.file }, a.file), h('span.fmt', fmtName(a.format)), h('span.small.faint.mono', formatBytes(a.size || 0))),
        h('div.row', { style: { gap: '6px', paddingLeft: '23px' } },
          viewButton('work', w.id, a.format),
          button('Tornar principal', { size: 'small', disabled: !canEdit, title: 'Passa a ser o arquivo aberto para ler; o atual vira formato extra', onClick: () => act(() => api.work.makePrimary(w.id, a.format), `O ${fmtName(a.format)} agora é o arquivo principal.`) }),
          button('Tirar este formato', { size: 'small', kind: 'ghost', disabled: !canEdit, onClick: async () => {
            const yes = await confirmDialog({ title: `Tirar o ${fmtName(a.format)} desta obra?`, message: 'O arquivo vai para a lixeira da biblioteca (30 dias). A obra continua com os outros formatos.', confirmLabel: 'Tirar', danger: true });
            if (yes) act(() => api.work.removeAlternate(w.id, a.format), 'Formato movido para a lixeira.');
          } }))))));
}

/** Descrição da série da obra (vale para todas as edições dela). */
function seriesSection(w, canEdit) {
  if (!w.series) return null;
  const info = C.series.find((s) => s.name.trim().toLowerCase() === w.series.trim().toLowerCase()) || { description: '', publisher: '' };
  const count = C.works.filter((x) => x.series && x.series.trim().toLowerCase() === w.series.trim().toLowerCase()).length;
  const desc = h('textarea.input', { rows: 3, placeholder: 'Sobre a série (aparece na página dela)', disabled: !canEdit }, info.description || '');
  const pub = h('input.input', { type: 'text', value: info.publisher || '', placeholder: 'Editora da série', disabled: !canEdit, spellcheck: false });
  const save = async () => {
    const r = await api.series.setInfo(w.series, { description: desc.value, publisher: pub.value });
    if (!r?.ok) { toast('error', r?.error || 'Não foi possível salvar a série.'); return; }
    C.series = r.series;
  };
  desc.addEventListener('change', save);
  pub.addEventListener('change', save);
  return h('div.insp-section', h('div.label', `Série · ${w.series} (${plural(count, 'obra', 'obras')})`),
    h('div.meta-form', h('div.field.wide', h('label', 'Descrição da série'), desc), h('div.field.wide', h('label', 'Editora da série'), pub)));
}

export function workInspector() {
  const w = workById(C.selected);
  if (!w) { const r = remoteById(C.selected); return r ? remoteInspector(r) : null; }
  const canEdit = host.libraryOk();
  const save = async (patch) => {
    const r = await api.work.update(w.id, patch);
    if (r?.ok) { putWork(r.work); refreshTile(r.work); }
    return r;
  };
  const applyCover = (r) => { if (r?.ok) { putWork(r.work); host.repaint({ keepScroll: true }); } return r; };
  const form = metaForm({ meta: w, sources: w.sources, works: C.works, onSave: save });
  const lookup = lookupPanel({
    query: () => { const cur = workById(w.id) || w; return { isbn: cur.isbn, title: cur.series && cur.kind !== 'book' ? `${cur.series} ${cur.number || ''}`.trim() : cur.title, authors: cur.authors, language: cur.language }; },
    onApply: async (r, { cover }) => {
      const res = await save(lookupPatch(r));
      if (res?.error) { toast('error', res.error); return; }
      form.set(res.work);
      if (cover && r.coverUrl) { const c = applyCover(await api.work.setCover(w.id, { kind: 'url', url: r.coverUrl })); if (!c?.ok) { toast('error', c?.error || 'Os dados entraram, mas a capa não pôde ser baixada.'); return; } }
      toast('success', 'Dados aplicados.');
    },
  });
  return h('div.panel-body.work-insp',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(w, coverUrl(w), { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Ficha da obra'),
        h('div.panel-title', displayTitle(w)),
        h('div.small.faint', [w.series && numberLabel(w) ? `${w.series} ${numberLabel(w)}` : '', fmtName(w.format), w.pages ? `${w.pages} páginas` : '', formatBytes(w.local?.size || 0)].filter(Boolean).join(' · ')),
        coverButton({ has: !!w.local?.cover, disabled: !canEdit || !!w.missing, open: () => research.coverDialog(workById(w.id) || w, { onChanged: () => host.repaint({ keepScroll: true }) }) }))),
    w.missing ? banner('error', 'O arquivo desta obra não foi encontrado no HD', 'A pasta ou o arquivo saiu do lugar. Se você moveu a pasta dentro do acervo, use "Conferir com o HD".') : null,
    !canEdit ? banner('warn', 'Biblioteca desligada', 'Dá para ver a ficha, mas não para alterar.') : null,
    filesSection(w, canEdit),
    telegramSection(w),
    h('div.insp-section', h('div.label', 'Dados da obra'), form.el),
    seriesSection(w, canEdit),
    h('div.insp-section', h('div.label', 'Buscar dados na internet'), lookup,
      h('div.row', researchWorkButton(w))),
    h('div.insp-section',
      h('div.row', button('Mover para a lixeira', { kind: 'ghost danger', size: 'small', iconName: 'trash', disabled: !canEdit, onClick: async () => {
        const ok = await confirmDialog({ title: 'Tirar esta obra do acervo?', message: `"${displayTitle(w)}" sai do acervo e a pasta dela (arquivo, capa e ficha) vai para a lixeira da biblioteca, onde fica por 30 dias antes de ser apagada.`, confirmLabel: 'Mover para a lixeira', danger: true });
        if (!ok) return;
        const r = await api.work.trash(w.id);
        if (!r?.ok) { toast('error', r?.error || 'Não foi possível mover para a lixeira.'); return; }
        C.works = C.works.filter((x) => x.id !== w.id);
        C.selected = null;
        toast('success', 'Obra movida para a lixeira.');
        host.repaint({ keepScroll: true });
      } }))));
}

// ── Importar: obras repetidas ────────────────────────────────────────────

const where = (m) => (m.workId ? 'no acervo' : 'na lista');

function statusOf(d) {
  if (d.error) return h('span.badge.err', { title: d.error }, icon('alert'), 'erro');
  if (d.saveError) return h('span.badge.err', { title: d.saveError }, icon('alert'), 'não guardou');
  const m = d.duplicateOf;
  if (m?.channel) return channelDupBadge(d);
  if (m) {
    const tip = `Parece com "${m.title}", que já está ${where(m)}.`;
    if (m.action === 'ask') return h('span.badge.warn', { title: `${tip} Mesmo formato, outro arquivo: escolha qual deixar.` }, icon('alert'), 'escolher versão');
    if (m.action === 'skip') return h('span.badge.outline', { title: `${tip} É o mesmo arquivo: não entra de novo. Ao guardar, sai da lista e vai para a lixeira.` }, m.workId ? 'já no acervo' : 'já na lista');
    if (m.promote) return h('span.badge.ok', { title: `${tip} Vira o arquivo principal; o que está lá vira formato extra.` }, icon('check'), 'novo principal');
    if (m.action === 'alternate') return h('span.badge.info', { title: `${tip} Entra na mesma obra, como mais um formato (${fmtName(d.format)}).` }, icon('plus'), `formato ${fmtName(d.format)}`);
    if (m.action === 'replace') return h('span.badge.info', { title: `${tip} Este arquivo substitui o que está lá.` }, icon('refresh'), 'troca o arquivo');
    return h('span.badge.outline', { title: `${tip} Entra como obra separada.` }, 'obra separada');
  }
  if (extrasOf(d).length) return h('span.badge.ok', { title: `Arquivo principal; entra junto: ${extrasOf(d).map((x) => fmtName(x.format)).join(', ')}` }, icon('check'), 'principal');
  if (!d.cover) return h('span.badge.outline', 'sem capa');
  return h('span.badge.outline', 'pronta');
}

/**
 * Resultado do "guardar direto": o que entrou no acervo sem passar pela lista. left: quantas
 * obras ficaram esperando uma decisão. Devolve true se avisou alguma coisa.
 */
function autoToast(a, left = 0) {
  if (!a) return false;
  const done = [a.saved && `${plural(a.saved, 'obra guardada', 'obras guardadas')} no acervo`, a.linked && `${plural(a.linked, 'obra ligada', 'obras ligadas')} à que já está no Telegram`, a.extras && `${plural(a.extras, 'formato juntado', 'formatos juntados')} a obras que já existiam`, a.replaced && `${plural(a.replaced, 'arquivo trocado', 'arquivos trocados')}`].filter(Boolean);
  if (left) done.push(`${plural(left, 'espera', 'esperam')} a sua decisão aqui`);
  if (done.length) toast(left ? 'warn' : 'success', `${done.join('; ')}.`);
  if (a.same) toast('info', `${plural(a.same, 'arquivo já estava', 'arquivos já estavam')} no acervo: ${a.same === 1 ? 'foi' : 'foram'} para a lixeira da biblioteca (30 dias).`);
  if (a.failed?.length) toast('error', `${plural(a.failed.length, 'arquivo não pôde', 'arquivos não puderam')} ser guardado${a.failed.length === 1 ? '' : 's'}: ${a.failed[0].error}`);
  if (a.error) toast('error', `Parei de guardar direto no acervo: ${a.error}`);
  return !!(done.length || a.same || a.failed?.length || a.error);
}

/** Devolve true se a escolha foi aplicada. */
async function resolve(id, resolution) {
  const r = await api.importer.resolve(id, resolution);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível aplicar a escolha.'); return false; }
  setImportState(r.state);
  autoToast(r.auto);
  host.repaint({ keepScroll: true });
  return true;
}

/**
 * "Apagar da entrada": as obras saem da lista e os arquivos vão para a lixeira da biblioteca
 * (30 dias). ask: false quando o arquivo igual já está guardado — não há o que perder.
 */
async function discard(ids, { ask = true } = {}) {
  if (!ids.length) return;
  const one = ids.length === 1;
  if (ask) {
    const name = one ? draftById(ids[0])?.name : '';
    const yes = await confirmDialog({
      title: one ? 'Apagar este arquivo da entrada?' : `Apagar ${plural(ids.length, 'arquivo', 'arquivos')} da entrada?`,
      message: `${one ? `"${name}" sai da lista e da pasta entrada e vai` : 'Eles saem da lista e da pasta entrada e vão'} para a lixeira da biblioteca, onde ${one ? 'fica' : 'ficam'} 30 dias antes de ${one ? 'ser apagado' : 'serem apagados'}. O que já está no acervo não muda.`,
      confirmLabel: 'Apagar da entrada', danger: true,
    });
    if (!yes) return;
  }
  const r = await api.importer.discard(ids);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível apagar da entrada.'); return; }
  setImportState(r.state);
  if (r.discarded) toast('success', `${plural(r.discarded, 'arquivo foi', 'arquivos foram')} para a lixeira da biblioteca (30 dias).`);
  if (r.failed.length) toast('error', `${plural(r.failed.length, 'arquivo não pôde', 'arquivos não puderam')} ser apagado${r.failed.length === 1 ? '' : 's'}: ${r.failed[0].error}`);
  host.repaint({ keepScroll: true });
}

/** Os outros formatos da lista que entram junto com esta obra (ela é a principal). */
const extrasOf = (d) => (C.imp?.drafts || []).filter((x) => x.duplicateOf?.draftId === d.id && x.duplicateOf.type === 'format' && x.duplicateOf.action === 'alternate');

function mainPanel(d, extras) {
  return h('div.banner.ok.dup-banner', icon('check-circle'),
    h('div.grow', h('div.title', 'Arquivo principal'),
      h('div.text', `É o ${fmtName(d.format)} que é aberto para ler. ${extras.map((x) => fmtName(x.format)).join(' e ')} da lista ${extras.length === 1 ? 'entra' : 'entram'} na mesma obra, como formato extra.`),
      h('div.row.wrap', { style: { gap: '6px', marginTop: '8px' } }, extras.map((x) => button(`Usar o ${fmtName(x.format)} como principal`, { size: 'small', onClick: () => resolve(x.id, 'primary') })))));
}

/** Um lado da comparação. */
function versionCard({ label, w, cover, format, size, pages, name, other, note, q }) {
  const diff = other != null && size && other && size !== other ? (size > other ? `${formatBytes(size - other)} maior` : `${formatBytes(other - size)} menor`) : size === other ? 'mesmo tamanho' : '';
  return h('div.dup-card',
    h('div.label', label),
    h('div.dup-cover', coverEl(w, cover, { lazy: false, label: false })),
    // O tamanho não é destacado: arquivo maior não quer dizer melhor (quem diz é a medida, logo abaixo)
    h('div.dup-size', formatBytes(size), diff ? h('span.badge.outline', diff) : null),
    h('div.kv-lines',
      h('div.row', icon('info'), [fmtName(format), pages ? `${pages} páginas` : ''].filter(Boolean).join(' · ')),
      h('div.row', icon('file'), h('span.ellipsis.grow', { title: name }, name || '—')),
      note ? h('div.row.faint', icon('clock'), note) : null),
    // O que a medida achou deste arquivo
    qualityLines(q));
}

const isVersionAsk = (d) => !!d && d.duplicateOf?.type === 'version' && d.duplicateOf.action === 'ask' && !d.duplicateOf.channel;

/** Mesmo formato, outro arquivo: mostra os dois lado a lado e pergunta qual fica. Devolve false se cancelar. */
async function chooseVersion(d) {
  const m = d.duplicateOf;
  const ex = m.existing || {};
  const w = asWork(d);
  const inCatalog = !!m.workId;
  const oldWork = inCatalog ? workById(m.workId) : null;
  const oldDraft = inCatalog ? null : draftById(m.draftId);
  // Em destaque, o que a medida das duas versões (ou, sem ela, o tamanho) sugere
  const keepOld = suggestionOf(d) !== 'replace';
  const first = inCatalog ? 'do acervo' : 'primeiro';
  const reason = qualityReason(d, first);
  const v = await modal({
    title: 'Obra repetida: qual arquivo fica?', iconName: 'copy', wide: true,
    body: h('div.col', { style: { gap: '14px' } },
      h('p.muted', `"${m.title}" já está ${where(m)} em ${fmtName(ex.format)}, mas os arquivos são diferentes. Escolha qual fica${reason ? '.' : ' — sem a medida das duas, o maior costuma ser o scan de melhor qualidade.'}`),
      h('div.dup-compare',
        versionCard({ label: inCatalog ? 'No acervo' : 'Na lista', w: oldWork || (oldDraft ? asWork(oldDraft) : w), cover: inCatalog ? coverUrl(oldWork) : draftCoverUrl(oldDraft), format: ex.format, size: ex.size, pages: ex.pages, name: ex.name, other: d.size, q: measured(d)?.old, note: oldWork?.addedAt ? `Guardada em ${new Date(oldWork.addedAt).toLocaleDateString('pt-BR')}` : null }),
        h('div.dup-vs', 'ou'),
        versionCard({ label: 'Novo arquivo', w, cover: draftCoverUrl(d), format: d.format, size: d.size, pages: d.pages, name: d.name, other: ex.size, q: measured(d)?.fresh, note: null })),
      // O mesmo trecho de uma página das duas versões, o veredito da medida e o que ela não conseguiu dizer
      pairView(d, inCatalog ? 'No acervo' : 'Na lista', (x) => x.url),
      reason ? h(`div.banner.${verdictOf(d)?.caution ? 'warn' : 'info'}`, icon(verdictOf(d)?.caution ? 'alert' : 'info'), h('div.grow', h('div.title', reason[0]), h('div.text', reason[1]))) : null,
      coversDiffer(d) ? null : qualityNote(d, first),
      h('p.small.faint', 'O arquivo que não ficar vai para a lixeira da biblioteca, onde fica 30 dias antes de ser apagado.')),
    actions: [
      { label: 'Manter as duas', value: 'new', kind: 'ghost' },
      { label: inCatalog ? 'Deixar o do acervo' : 'Deixar o primeiro', value: 'keep', kind: keepOld ? 'primary' : '', autofocus: keepOld },
      { label: 'Deixar o novo', value: 'replace', kind: keepOld ? '' : 'primary', autofocus: !keepOld },
    ],
  });
  if (!v) return false;
  if (!(await resolve(d.id, v))) return false;
  if (v === 'keep') toast('info', `"${d.name}" saiu da lista e foi para a lixeira: fica o arquivo que já estava ${where(m)}.`);
  else if (v === 'replace' && !inCatalog) toast('info', `"${ex.name}" saiu da lista e foi para a lixeira: fica o novo arquivo.`);
  return true;
}

/** Aviso na ficha da obra repetida, com as opções (as mesmas do Admin). */
function dupPanel(d) {
  const m = d.duplicateOf;
  if (m.channel) return channelDupPanel(d, resolve);
  const t = `"${m.title}"`;
  const ex = m.existing || {};
  const panel = (kind, title, text, ...actions) => h(`div.banner.${kind}.dup-banner`, icon(kind === 'warn' ? 'alert' : 'copy'),
    h('div.grow', h('div.title', title), h('div.text', text), actions.length ? h('div.row.wrap', { style: { gap: '6px', marginTop: '8px' } }, actions) : null));
  const small = (label, res, kind = '') => button(label, { size: 'small', kind, onClick: () => resolve(d.id, res) });
  if (m.type === 'same') {
    return m.action === 'skip'
      ? panel('info', `O mesmo arquivo já está ${where(m)}`, `É idêntico ao de ${t} e não entra de novo. Ao guardar, sai da lista e esta cópia vai para a lixeira da biblioteca (30 dias).`,
        button('Apagar da entrada', { size: 'small', iconName: 'trash', title: 'Sai da lista agora e a cópia vai para a lixeira da biblioteca', onClick: () => discard([d.id], { ask: false }) }),
        small('Guardar mesmo assim, como outra obra', 'new', 'ghost'))
      : panel('info', 'Entra de novo, como obra separada', `O arquivo é idêntico ao de ${t}.`, small('Deixar de fora', 'skip'));
  }
  if (m.type === 'version') {
    const sizes = `${fmtName(d.format)} de ${formatBytes(ex.size)}${ex.pages ? `, ${ex.pages} páginas` : ''} ${where(m)} × ${formatBytes(d.size)}${d.pages ? `, ${d.pages} páginas` : ''} aqui`;
    if (m.action === 'ask') {
      return panel('warn', 'Obra repetida: qual arquivo fica?', `${t} já está ${where(m)} no mesmo formato, com outro arquivo (${sizes}).`,
        button('Comparar e escolher', { size: 'small', kind: 'primary', iconName: 'layers', onClick: () => chooseVersion(d) }));
    }
    const what = m.action === 'replace' ? `Este arquivo substitui o de ${t}; o antigo vai para a lixeira.` : `Entra como obra separada, além de ${t}.`;
    return panel('info', m.action === 'replace' ? 'Fica este arquivo' : 'As duas versões ficam', `${what} (${sizes})`,
      button('Mudar a escolha', { size: 'small', kind: 'ghost', onClick: () => chooseVersion(d) }));
  }
  // Outro formato
  const separate = small('Cadastrar como obra separada', 'new', 'ghost');
  if (m.promote) return panel('info', `Vai ser o arquivo principal de ${t}`, `Este ${fmtName(d.format)} passa a ser o arquivo aberto para ler; o ${fmtName(ex.format)} continua na obra como formato extra.`, small('Deixar como formato extra', 'alternate'), separate);
  return m.action === 'alternate'
    ? panel('info', `Outro formato de ${t}`, `A obra ${m.workId ? 'já está no acervo' : 'está nesta lista'} em ${fmtName(ex.format)}. Este ${fmtName(d.format)} não cria outra obra: entra na mesma pasta, como mais um formato.`, small('Usar este como principal', 'primary'), separate)
    : panel('info', 'Entra como obra separada', `${t} já está ${where(m)} em ${fmtName(ex.format)}.`, small(`Juntar como formato ${fmtName(d.format)}`, 'alternate'));
}

// ── Importar: lista ──────────────────────────────────────────────────────

// ── Repetidas na lista: as duas capas e a sugestão, para aceitar sem abrir uma a uma ──

/** As capas dos dois arquivos são bem diferentes? (comparadas pelo servidor depois da leitura; sem resposta ainda: não) */
const coversDiffer = (d) => !!d.coverMatch?.different;
/** O arquivo que já está no acervo não abre? (conferido pelo app em segundo plano; sem resposta ainda: não) */
const existingBroken = (d) => d.existingCheck?.ok === false;
/** O do acervo abre, mas tem lixo depois do fim (o app não consegue ler capa e dados de dentro dele); o novo já entra consertado. */
const existingJunk = (d) => !!d.existingCheck?.junk;
/**
 * A sugestão: capas bem diferentes → manter as duas (provavelmente são obras ou edições
 * diferentes); o do acervo não abre, ou tem lixo no final → fica o novo; depois, o que a medida das
 * duas versões achou melhor (qualityPick); sem medida, fica o arquivo maior, que costuma ser o scan melhor.
 */
const suggestionOf = (d) => (coversDiffer(d) ? 'new' : existingBroken(d) || existingJunk(d) ? 'replace' : qualityPick(d) || ((d.duplicateOf.existing?.size || 0) > (d.size || 0) ? 'keep' : 'replace'));
const suggestionText = (d) => (coversDiffer(d) ? 'capas diferentes · sugestão: manter as duas'
  : existingBroken(d) ? 'o do acervo não abre · sugestão: fica o novo'
  : existingJunk(d) ? 'o do acervo tem o final estragado · sugestão: fica o novo'
  : suggestionOf(d) === 'keep' ? `sugestão: fica o ${d.duplicateOf.workId ? 'do acervo' : 'primeiro'}` : 'sugestão: fica o novo');

/** As duas capas lado a lado: a do que já está lá e a do arquivo novo; a que a sugestão mantém fica marcada. */
function coverPair(d) {
  const m = d.duplicateOf;
  const sug = suggestionOf(d);
  const keepOld = sug !== 'replace'; // "manter as duas" destaca as duas
  const keepNew = sug !== 'keep';
  const oldWork = m.workId ? workById(m.workId) : null;
  const oldDraft = m.workId ? null : draftById(m.draftId);
  const side = (label, work, url, keep) => h(`div${keep ? '.keep' : ''}`, h('div.item-cover', coverEl(work, url, { label: false })), h('div.cap', label));
  return h('div.item-pair',
    side(m.workId ? 'No acervo' : 'Na lista', oldWork || (oldDraft ? asWork(oldDraft) : asWork(d)), m.workId ? coverUrl(oldWork, true) : draftCoverUrl(oldDraft), keepOld),
    h('div.dup-vs', 'ou'),
    side('Novo', asWork(d), draftCoverUrl(d), keepNew));
}

/** Linha de uma repetida: capas, tamanhos, a sugestão e os dois cliques mais usados. */
function askRow(d) {
  const w = asWork(d);
  const m = d.duplicateOf;
  const ex = m.existing || {};
  const sug = suggestionOf(d);
  const first = m.workId ? 'do acervo' : 'primeiro';
  // O botão diz o que acontece (antes era "Aceitar", com a resposta numa etiqueta à parte)
  const verb = sug === 'keep' ? `Ficar com o ${first}` : sug === 'replace' ? 'Ficar com o novo' : 'Manter as duas';
  const verbTitle = sug === 'keep' ? 'Fica o arquivo que já estava; o novo vai para a lixeira da biblioteca (30 dias)' : sug === 'replace' ? 'Fica o novo; o que já estava vai para a lixeira da biblioteca (30 dias)' : 'Ficam as duas: o novo entra como obra separada';
  const why = coversDiffer(d) ? 'capas diferentes' : existingBroken(d) ? `o ${first} não abre` : existingJunk(d) ? `o ${first} tem o final estragado` : qualityShort(d, first);
  const whyTitle = coversDiffer(d) ? 'As duas capas são bem diferentes: provavelmente são obras ou edições diferentes' : existingBroken(d) ? d.existingCheck.reason : existingJunk(d) ? 'O arquivo do acervo abre no leitor, mas sobrou lixo depois do fim dele (por isso o tamanho maior). O novo é o mesmo livro, já consertado.' : (qualityReason(d, first) || [])[1] || '';
  const on = C.impChecked.has(d.id);
  const check = h(`button.ck${on ? '.on' : ''}`, { type: 'button', title: 'Marcar', 'aria-pressed': on ? 'true' : 'false', onclick: (e) => { e.stopPropagation(); if (on) C.impChecked.delete(d.id); else C.impChecked.add(d.id); host.repaint({ keepPanel: true, keepScroll: true }); } }, on ? icon('check') : null);
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return h(`div.item${C.impSelected === d.id ? '.sel' : ''}`, { dataset: { draft: d.id }, onclick: () => { C.impSelected = d.id; host.openPanel(); host.repaint({ keepScroll: true }); } },
    check,
    coverPair(d),
    h('div.grow', { style: { minWidth: 0 } },
      h('div.item-title.ellipsis', displayTitle(w)),
      h('div.small.faint.ellipsis', { title: ex.name }, `${m.workId ? 'No acervo' : 'Na lista'}: ${formatBytes(ex.size)} · ${ex.name || '—'}`),
      h('div.small.faint.ellipsis', { title: d.rel }, `Novo: ${formatBytes(d.size)} · ${d.rel || d.name}`)),
    h('span.fmt', fmtName(d.format)),
    h('div.item-ask-actions',
      why ? h('span.small.imp-why', { title: whyTitle }, why) : null,
      h('div.row', { style: { gap: '6px' } },
        button(verb, { size: 'small', kind: 'primary', title: verbTitle, onClick: stop(() => resolve(d.id, sug)) }),
        sug === 'new' ? null : button('Manter as duas', { size: 'small', kind: 'ghost', title: 'São obras diferentes: o novo entra como obra separada', onClick: stop(() => resolve(d.id, 'new')) }),
        button('', { size: 'small', kind: 'ghost', iconName: 'layers', title: 'Comparar em tamanho grande e escolher', onClick: stop(() => chooseVersion(d)) }))));
}

/**
 * A mesma escolha para todas as repetidas de um tipo (ou só para as marcadas dele). Antes um botão
 * só "aceitava as sugestões" e juntava descartar, substituir e manter no mesmo clique.
 * kind: 'keep' (fica o do acervo), 'replace' (fica o novo) ou 'new' (capas diferentes: ficam as duas).
 */
async function resolveKind(kind, list) {
  const n = list.length;
  const one = n === 1;
  const spec = {
    new: { title: one ? 'Manter as duas?' : `Manter as duas em ${n} obras?`, confirm: one ? 'Manter as duas' : `Manter as duas em ${n}`, text: `${one ? 'O arquivo novo entra' : `Os ${n} arquivos novos entram`} como obra separada, além da que já está no acervo.`, done: (k) => `${plural(k, 'obra entrou', 'obras entraram')} como obra separada.` },
    keep: { title: one ? 'Descartar o arquivo novo?' : `Descartar ${n} arquivos novos?`, confirm: one ? 'Descartar o novo' : `Descartar os ${n} novos`, text: `Fica o arquivo que já estava. ${one ? 'O novo vai' : 'Os novos vão'} para a lixeira da biblioteca (30 dias).`, done: (k) => `${plural(k, 'arquivo novo foi', 'arquivos novos foram')} para a lixeira: ficou o que já estava.` },
    replace: { danger: true, title: one ? 'Substituir o arquivo do acervo?' : `Substituir ${n} arquivos do acervo?`, confirm: one ? 'Substituir o do acervo' : `Substituir os ${n} do acervo`, text: `${one ? 'O arquivo novo fica' : `Os ${n} arquivos novos ficam`} no lugar ${one ? 'do que já estava, que vai' : 'dos que já estavam, que vão'} para a lixeira da biblioteca (30 dias).`, done: (k) => `${plural(k, 'arquivo novo ficou', 'arquivos novos ficaram')} no lugar do que já estava.` },
  }[kind];
  if (!spec || !(await confirmDialog({ title: spec.title, message: spec.text, confirmLabel: spec.confirm, danger: !!spec.danger }))) return;
  let done = 0;
  let last = null;
  let failed = '';
  for (const id of list.map((d) => d.id)) {
    const d = draftById(id);
    // Uma escolha anterior pode ter resolvido esta (ou tirado a obra da lista), ou a sugestão mudou
    if (!isVersionAsk(d) || suggestionOf(d) !== kind) continue;
    const r = await api.importer.resolve(id, kind);
    if (!r?.ok) { failed = r?.error || 'não foi possível aplicar'; break; }
    last = r;
    setImportState(r.state);
    done++;
  }
  C.impChecked.clear();
  if (last) autoToast(last.auto);
  if (done) toast('success', spec.done(done));
  if (failed) toast('error', `Parei em uma delas: ${failed}`);
  host.repaint({ keepScroll: true });
}

function row(d) {
  if (isVersionAsk(d)) return askRow(d);
  const w = asWork(d);
  const on = C.impChecked.has(d.id);
  const check = h(`button.ck${on ? '.on' : ''}`, { type: 'button', title: 'Marcar', 'aria-pressed': on ? 'true' : 'false', onclick: (e) => { e.stopPropagation(); if (on) C.impChecked.delete(d.id); else C.impChecked.add(d.id); host.repaint({ keepPanel: true, keepScroll: true }); } }, on ? icon('check') : null);
  const sub = [d.meta.kind === 'book' ? (d.meta.authors || [])[0] : d.meta.publisher, d.meta.year, d.rel || d.name].filter(Boolean).join(' · ');
  return h(`div.item${C.impSelected === d.id ? '.sel' : ''}${d.error ? '.failed' : ''}`, { dataset: { draft: d.id }, onclick: () => { C.impSelected = d.id; host.openPanel(); host.repaint({ keepScroll: true }); } },
    check,
    h('div.item-cover', coverEl(w, draftCoverUrl(d), { label: false })),
    h('div.grow', { style: { minWidth: 0 } }, h('div.item-title.ellipsis', displayTitle(w)), h('div.small.faint.ellipsis', { title: d.rel }, sub)),
    h('span.chip', KIND_LABEL[d.meta.kind] || '—'),
    h('span.fmt', fmtName(d.format)),
    h('span.small.faint.mono', { style: { width: '64px', textAlign: 'right' } }, formatBytes(d.size)),
    h('div', { style: { width: '190px', display: 'flex', justifyContent: 'flex-end', gap: '6px' } }, statusOf(d)));
}

function appendRow(d) {
  const items = document.querySelector('.items');
  if (!items) { host.repaint({ keepPanel: true }); return; }
  items.append(row(d));
  const chip = document.querySelector('.cat-head .chip');
  if (chip) chip.textContent = plural(importCount(), 'obra espera você', 'obras esperam você');
}

function refreshRow(id) {
  const d = draftById(id);
  const el = document.querySelector(`.item[data-draft="${id}"]`);
  if (d && el) el.replaceWith(row(d));
  const t = document.querySelector('.draft-insp .panel-title');
  if (d && t && C.impSelected === id) t.textContent = displayTitle(asWork(d));
}

const STAGE = { scanning: 'Procurando arquivos na pasta entrada…', analyzing: 'Lendo e guardando no acervo', saving: 'Guardando no acervo' };

function progressEl() {
  const u = C.upload;
  if (u) {
    const pct = u.bytesTotal ? Math.round((u.bytes / u.bytesTotal) * 100) : 0;
    return h('div.cat-progress.on',
      h('span.led.busy'), h('span.grow.ellipsis', `Enviando ${Math.min(u.done + 1, u.total)} de ${u.total}: ${u.current} · ${formatBytes(u.bytes)} de ${formatBytes(u.bytesTotal)}`),
      h('div.progress', { style: { width: '160px' } }, h('div', { style: { width: `${pct}%` } })),
      button('Cancelar', { size: 'small', iconName: 'x', onClick: () => { u.canceled = true; u.abort?.(); } }));
  }
  const p = C.progress;
  if (!p) return h('div.cat-progress');
  const text = p.stage === 'scanning' ? STAGE.scanning : `${STAGE[p.stage] || ''} ${Math.min(p.done + 1, p.total)} de ${p.total}${p.current ? `: ${p.current}` : ''}`;
  return h('div.cat-progress.on',
    h('span.led.busy'), h('span.grow.ellipsis', text),
    p.total ? h('div.progress', { style: { width: '160px' } }, h('div', { style: { width: `${Math.round((p.done / p.total) * 100)}%` } })) : null,
    button('Parar', { size: 'small', iconName: 'x', onClick: () => api.importer.stop() }));
}

function paintProgress() {
  document.querySelector('.cat-progress')?.replaceWith(progressEl());
}

async function scan(opts) {
  const r = await api.importer.scan(opts || {});
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível procurar na pasta entrada.'); return; }
  setImportState(r.state);
  host.repaint({ keepScroll: true });
  const told = autoToast(r.state.auto, r.state.drafts.length);
  if (!told && !r.state.drafts.length && !r.state.waiting) toast('info', 'Nada novo na pasta entrada.');
}

async function commit(ids) {
  const mine = () => (C.imp?.drafts || []).filter((d) => ids.includes(d.id) && !d.error && d.format);
  // Repetidas no mesmo formato: pergunta uma a uma qual arquivo fica (uma escolha pode resolver a seguinte)
  for (const id of mine().filter(isVersionAsk).map((d) => d.id)) {
    const d = draftById(id);
    if (!isVersionAsk(d)) continue;
    C.impSelected = id;
    host.repaint({ keepScroll: true });
    if (!(await chooseVersion(d))) return;
  }
  const ready = mine();
  if (!ready.length) return;
  const noCover = ready.filter((d) => !d.cover && (!d.duplicateOf || d.duplicateOf.action === 'new'));
  if (noCover.length && !(await confirmDialog({ title: `Guardar ${plural(noCover.length, 'obra', 'obras')} sem capa?`, message: `${plural(noCover.length, 'obra vai', 'obras vão')} para o acervo sem capa. Dá para pôr a capa depois, na ficha da obra.`, confirmLabel: 'Guardar mesmo assim' }))) return;
  const r = await api.importer.commit(ready.map((d) => d.id));
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível guardar.'); return; }
  C.impChecked.clear();
  const done = [r.saved && `${plural(r.saved, 'obra guardada', 'obras guardadas')} no acervo`, r.linked && `${plural(r.linked, 'obra ligada', 'obras ligadas')} à que já está no Telegram`, r.extras && `${plural(r.extras, 'formato juntado', 'formatos juntados')} a obras que já existiam`, r.replaced && `${plural(r.replaced, 'arquivo trocado', 'arquivos trocados')}`].filter(Boolean);
  if (done.length) toast('success', `${done.join('; ')}.`);
  if (r.same.length) toast('info', `${plural(r.same.length, 'arquivo já estava', 'arquivos já estavam')} no acervo: ${r.same.length === 1 ? 'saiu' : 'saíram'} da lista e ${r.same.length === 1 ? 'foi' : 'foram'} para a lixeira da biblioteca (30 dias).`);
  if (r.ask.length) toast('warn', `${plural(r.ask.length, 'obra repetida espera', 'obras repetidas esperam')} a sua escolha: abra a ficha para decidir.`);
  if (r.waiting.length) toast('info', `${plural(r.waiting.length, 'arquivo fica', 'arquivos ficam')} para depois: ${r.waiting.length === 1 ? 'é' : 'são'} outro formato de uma obra da lista que ainda não foi guardada.`);
  if (r.failed.length) toast('error', `${plural(r.failed.length, 'arquivo não pôde', 'arquivos não puderam')} ser guardado${r.failed.length === 1 ? '' : 's'}: ${r.failed[0].error}`);
  await Promise.all([loadImport(), loadCatalog()]);
  // Tudo guardado e a lista vazia: mostra o acervo, onde as obras novas estão
  if (done.length && !importCount()) host.go('library'); else host.repaint({ keepScroll: true });
}

/** "Guardar no acervo (3)" — conta o que entra de fato; só com cópias do que já está lá, o botão as tira da entrada. */
function saveLabel(target, some) {
  const n = target.filter((d) => d.duplicateOf?.action !== 'skip').length;
  if (!n && target.length) return target.length === 1 ? 'Tirar a repetida da entrada' : `Tirar as ${target.length} repetidas da entrada`;
  return some ? `Guardar no acervo (${n})` : `Guardar todas no acervo (${n})`;
}

async function bulkEditDrafts(ids) {
  const r = await bulkDialog(ids.length);
  if (!r) return;
  if (Object.keys(r.patch).length) { const x = await api.importer.bulk(ids, r.patch); if (!x?.ok) { toast('error', x?.error || 'Não foi possível aplicar.'); return; } }
  if (r.tags) for (const id of ids) { const d = draftById(id); if (d) await api.importer.update(id, { tags: [...(d.meta.tags || []), ...r.tags] }); }
  if (r.numberFrom != null) { let n = r.numberFrom; for (const d of (C.imp?.drafts || []).filter((x) => ids.includes(x.id))) await api.importer.update(d.id, { number: String(n++) }); }
  await loadImport();
  toast('success', 'Alterações aplicadas.');
  host.repaint({ keepScroll: true });
}

// ── Importar: enviar pelo navegador (arrastar para a página) ─────────────

/** Arquivos de uma pasta arrastada, com o caminho relativo (a estrutura das pastas é mantida). */
async function entryFiles(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
    if (file) out.push({ file, rel: `${prefix}${file.name}` });
    return;
  }
  if (!entry.isDirectory) return;
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
    if (!batch.length) break;
    for (const e of batch) await entryFiles(e, `${prefix}${entry.name}/`, out);
  }
}

async function droppedFiles(dt) {
  const entries = [...(dt.items || [])].map((i) => (i.kind === 'file' && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
  if (!entries.length) return [...(dt.files || [])].map((file) => ({ file, rel: file.name }));
  const out = [];
  for (const e of entries) await entryFiles(e, '', out);
  return out;
}

/** Envia os arquivos um a um para a pasta entrada e, no fim, procura as obras. */
export async function uploadFiles(list) {
  if (C.upload) { toast('warn', 'Já há um envio em andamento. Espere terminar.'); return; }
  if (!host.libraryOk()) { toast('error', 'A biblioteca não está ligada: não dá para receber arquivos.'); return; }
  const wanted = list.filter((x) => x.file && x.file.size > 0 && !JUNK.test(x.file.name) && UPLOAD_EXT.test(x.file.name));
  const ignored = list.length - wanted.length;
  if (!wanted.length) { toast('warn', list.length ? 'Nenhum desses arquivos é de um formato aceito (CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3, FB2 ou pasta de imagens).' : 'Nenhum arquivo encontrado.'); return; }
  const u = { done: 0, total: wanted.length, bytes: 0, bytesTotal: wanted.reduce((n, x) => n + x.file.size, 0), current: '', failed: [], canceled: false, abort: null };
  C.upload = u;
  host.repaint({ keepPanel: true, keepScroll: true });
  let sentBefore = 0;
  let last = 0;
  for (const x of wanted) {
    if (u.canceled) break;
    u.current = x.rel;
    paintProgress();
    const up = api.upload(x.file, x.rel, (loaded) => { u.bytes = sentBefore + loaded; const now = Date.now(); if (now - last > 200) { last = now; paintProgress(); } });
    u.abort = up.abort;
    const r = await up.promise;
    u.abort = null;
    if (!r?.ok) {
      if (u.canceled) break;
      u.failed.push(`${x.rel}: ${r?.error || 'falhou'}`);
      // Sem espaço ou sem o HD: os próximos falhariam do mesmo jeito
      if (r?.unauthorized || /espaço|HD da biblioteca|não está ligada/i.test(r?.error || '')) break;
    }
    sentBefore += x.file.size;
    u.bytes = sentBefore;
    u.done++;
  }
  C.upload = null;
  const sent = u.done - u.failed.length;
  if (u.canceled) toast('warn', `Envio cancelado. ${plural(sent, 'arquivo chegou', 'arquivos chegaram')} à pasta entrada.`);
  else if (sent) toast('success', `${plural(sent, 'arquivo enviado', 'arquivos enviados')}.${ignored ? ` ${plural(ignored, 'ficou de fora', 'ficaram de fora')} (formato não aceito).` : ''}`);
  if (u.failed.length) toast('error', `${plural(u.failed.length, 'envio falhou', 'envios falharam')}: ${u.failed[0]}`);
  host.repaint({ keepPanel: true, keepScroll: true });
  if (sent) await scan();
}

/** Liga o "arrastar para a página" a um elemento (a lista da importação). */
function makeDropTarget(el) {
  let depth = 0;
  const has = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  el.addEventListener('dragenter', (e) => { if (!has(e)) return; e.preventDefault(); depth++; el.classList.add('drop'); });
  el.addEventListener('dragover', (e) => { if (!has(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  el.addEventListener('dragleave', (e) => { if (!has(e)) return; depth = Math.max(0, depth - 1); if (!depth) el.classList.remove('drop'); });
  el.addEventListener('drop', async (e) => {
    if (!has(e)) return;
    e.preventDefault();
    depth = 0;
    el.classList.remove('drop');
    uploadFiles(await droppedFiles(e.dataTransfer));
  });
  return el;
}

export function importView() {
  const st = C.imp;
  const drafts = st?.drafts || [];
  const ok = host.libraryOk();
  const busy = !!C.progress || !!C.upload;
  const checked = drafts.filter((d) => C.impChecked.has(d.id));
  const ready = (list) => list.filter((d) => !d.error && d.format);
  const target = checked.length ? ready(checked) : ready(drafts);
  const allOn = drafts.length > 0 && checked.length === drafts.length;
  // Repetidas esperando escolha: todas, ou só as marcadas (se houver alguma marcada)
  const asks = drafts.filter((d) => isVersionAsk(d) && (!checked.length || C.impChecked.has(d.id)));
  const sendButtons = () => [
    button('Enviar arquivos', { iconName: 'upload', disabled: !ok || busy, onClick: async () => uploadFiles((await pickFiles({ multiple: true })).map((file) => ({ file, rel: file.name }))) }),
    button('Enviar pasta', { iconName: 'folder', disabled: !ok || busy, onClick: async () => uploadFiles((await pickFiles({ folder: true })).map((file) => ({ file, rel: file.webkitRelativePath || file.name }))) }),
  ];

  let body;
  if (!ok) {
    body = emptyState('hard-drive', 'A biblioteca não está ligada', 'Para importar, a pasta do HD precisa estar ligada e preparada.', button('Abrir o Painel', { kind: 'primary', onClick: () => host.go('home') }));
  } else if (!drafts.length) {
    body = h('div.import-empty',
      h('div.dropzone', icon('file-in'),
        h('h2', 'Arraste as obras para cá'),
        h('p.muted', 'Arquivos ou pastas inteiras do seu computador. Eles são enviados para a pasta entrada da biblioteca; o Alexandria monta a ficha de cada obra e já guarda no acervo. Aqui fica só o que precisar de uma decisão sua, como uma obra repetida.'),
        h('div.row', sendButtons()),
        h('p.small.faint', 'Aceita CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2. Uma pasta só com imagens vira uma HQ.')),
      h('div.card.import-how',
        h('h2', 'Já está no HD do servidor?'),
        h('p', 'Não envie pelo navegador: o arquivo iria até o seu computador e voltaria, e ficaria duplicado no HD.'),
        h('p', 'Mova os arquivos para a pasta ', h('code', 'entrada'), ' da biblioteca, pelo gerenciador de arquivos do Zima ou pela rede, e clique em ', h('b', 'Procurar na entrada'), '. Dentro do mesmo HD isso é instantâneo e não gasta espaço.')));
  } else {
    const items = h('div.items');
    lazyFill(items, drafts, row, { batch: 80 });
    body = h('div.import-list',
      h('div.toolbar-row',
        h(`button.ck${allOn ? '.on' : ''}`, { type: 'button', title: allOn ? 'Desmarcar todas' : 'Marcar todas', onclick: () => { if (allOn) C.impChecked.clear(); else drafts.forEach((d) => C.impChecked.add(d.id)); host.repaint({ keepPanel: true, keepScroll: true }); } }, allOn ? icon('check') : null),
        h('span.small.muted', checked.length ? `${plural(checked.length, 'marcada', 'marcadas')}` : 'O resto já foi para o acervo. Estas esperam você'),
        h('span.spacer'),
        checked.length ? button('Editar', { size: 'small', iconName: 'edit', title: 'Mudar série, editora, gênero… de todas as marcadas', onClick: () => bulkEditDrafts(checked.map((d) => d.id)) }) : null,
        checked.length ? button('Tirar da lista', { size: 'small', kind: 'ghost', iconName: 'x', title: 'O arquivo continua na pasta entrada; só deixa de aparecer aqui', onClick: async () => {
          const r = await api.importer.remove(checked.map((d) => d.id));
          if (r?.ok) { setImportState(r.state); host.repaint({ keepScroll: true }); } else toast('error', r?.error || 'Não foi possível tirar da lista.');
        } }) : null,
        checked.length ? button('Apagar da entrada', { size: 'small', kind: 'ghost danger', iconName: 'trash', disabled: busy, title: 'Os arquivos saem da pasta entrada e vão para a lixeira da biblioteca (30 dias)', onClick: () => discard(checked.map((d) => d.id)) }) : null,
        // Um botão por tipo de decisão, com o verbo e a quantidade (valem só para as marcadas, se houver)
        ...[['keep', (n) => (n === 1 ? 'Descartar o novo' : `Descartar os ${n} novos`), 'Fica o arquivo que já estava em cada uma; o novo vai para a lixeira (30 dias)'],
          ['replace', (n) => (n === 1 ? 'Substituir o do acervo…' : `Substituir os ${n} do acervo…`), 'O novo fica no lugar do que já estava; o antigo vai para a lixeira (30 dias)'],
          ['new', (n) => (n === 1 ? 'Manter as duas' : `Manter as duas em ${n}`), 'Capas diferentes: o novo entra como obra separada']].map(([kind, label, title]) => {
          const of = asks.filter((d) => suggestionOf(d) === kind);
          return of.length ? busyButton(`${label(of.length)}${checked.length ? ' (marcadas)' : ''}`, { size: 'small', kind: kind === 'new' ? '' : 'primary', busyLabel: 'Aplicando…', disabled: busy, title }, () => resolveKind(kind, of)) : null;
        }),
        busyButton(saveLabel(target, checked.length > 0), { kind: asks.length ? '' : 'primary', iconName: 'archive', busyLabel: 'Guardando…', disabled: !target.length || busy }, () => commit(target.map((d) => d.id)))),
      items);
  }

  return makeDropTarget(h('div.cat-page.import-page',
    h('header.cat-head',
      h('h1', 'Importar'), h('span.chip', drafts.length ? plural(drafts.length, 'obra espera você', 'obras esperam você') : 'nada esperando você'),
      h('span.spacer'),
      st?.ignored ? button(`Mostrar ${plural(st.ignored, 'tirada', 'tiradas')} da lista`, { size: 'small', kind: 'ghost', onClick: () => scan({ includeIgnored: true }) }) : null,
      drafts.length ? sendButtons() : null,
      busyButton('Procurar na entrada', { iconName: 'refresh', busyLabel: 'Procurando…', disabled: !ok || busy }, () => scan())),
    ok && st?.folder ? h('div.small.faint', 'Arraste arquivos ou pastas para esta página, ou coloque-os na pasta de entrada do servidor: ', h('span.mono', st.folder)) : null,
    progressEl(),
    st?.waiting ? banner('info', `${plural(st.waiting, 'arquivo ainda está', 'arquivos ainda estão')} chegando`, 'Parece que a cópia para a pasta entrada não terminou. Procure de novo daqui a pouco para incluí-los.') : null,
    body,
    st?.skipped?.length ? h('details.card.pad.skipped', h('summary', `${plural(st.skipped.length, 'arquivo ficou', 'arquivos ficaram')} de fora`),
      h('ul.notes', st.skipped.slice(0, 80).map((x) => h('li', h('span.mono', x.rel || x.name), ` — ${x.reason}`)))) : null));
}

export function draftInspector() {
  const d = draftById(C.impSelected);
  if (!d) return null;
  const w = asWork(d);
  const put = (draft) => { const i = C.imp.drafts.findIndex((x) => x.id === draft.id); if (i >= 0) C.imp.drafts[i] = draft; };
  const save = async (patch) => {
    const r = await api.importer.update(d.id, patch);
    if (r?.ok) { put(r.draft); refreshRow(d.id); }
    return r;
  };
  const applyCover = (r) => { if (r?.ok) { put({ ...draftById(d.id), ...r.draft, duplicateOf: d.duplicateOf }); host.repaint({ keepScroll: true }); } return r; };
  const form = metaForm({ meta: d.meta, sources: d.sources, edited: d.edited, works: C.works, onSave: save });
  const lookup = lookupPanel({
    query: () => { const cur = draftById(d.id)?.meta || d.meta; return { isbn: cur.isbn, title: cur.series && cur.kind !== 'book' ? `${cur.series} ${cur.number || ''}`.trim() : cur.title, authors: cur.authors, language: cur.language }; },
    onApply: async (r, { cover }) => {
      const res = await save(lookupPatch(r));
      if (res?.error) { toast('error', res.error); return; }
      form.set(res.draft.meta);
      if (cover && r.coverUrl) { const c = applyCover(await api.importer.setCover(d.id, { kind: 'url', url: r.coverUrl })); if (!c?.ok) { toast('error', c?.error || 'Os dados entraram, mas a capa não pôde ser baixada.'); return; } }
      toast('success', 'Dados aplicados.');
    },
  });
  return h('div.panel-body.draft-insp',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(w, draftCoverUrl(d), { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Ficha da obra'),
        h('div.panel-title', displayTitle(w)),
        h('div.small.faint', [fmtName(d.format), d.pages ? `${d.pages} páginas` : '', formatBytes(d.size)].filter(Boolean).join(' · ')),
        coverButton({ has: !!d.cover, disabled: !host.libraryOk() || !!d.error, open: () => coverDialog(draftCoverHost(applyCover), draftById(d.id) || d) }))),
    d.error ? banner('error', 'Este arquivo não pôde ser lido', d.error) : null,
    d.saveError ? banner('error', 'Não foi possível guardar', d.saveError) : null,
    d.duplicateOf ? dupPanel(d) : extrasOf(d).length ? mainPanel(d, extrasOf(d)) : null,
    (d.notes || []).length ? h('ul.notes', d.notes.map((n) => h('li', n.replace('no envio', 'ao guardar')))) : null,
    h('div.insp-section', h('div.label', 'Arquivo'),
      h('div.kv-lines',
        h('div.row', icon('file'), h('span.ellipsis.grow', { title: d.rel }, d.rel || d.name),
          d.error || d.folder ? null : viewButton('draft', d.id, ''),
          button('', { kind: 'ghost', size: 'small', iconName: 'trash', disabled: !host.libraryOk(), title: 'Apagar da entrada: sai da lista e o arquivo vai para a lixeira da biblioteca (30 dias)', onClick: () => discard([d.id]) })),
        h('div.row', icon('info'), `${fmtName(d.format)}${d.pack ? ' (pasta de imagens)' : ''} · ${d.pages ? `${d.pages} páginas · ` : ''}${formatBytes(d.size)}`))),
    h('div.insp-section', h('div.label', 'Dados da obra'), form.el),
    h('div.insp-section', h('div.label', 'Buscar dados na internet'), lookup));
}

export { clear };
