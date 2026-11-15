// Telas de cadastro do servidor: Acervo (o que já está guardado no HD) e Importar (o que está
// na pasta entrada, esperando a sua conferência). A lista fica à esquerda e a ficha da obra
// escolhida, à direita — o mesmo desenho do Admin, com a mesma ficha (shared/meta-form.js).
import { api } from './api.js';
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, lazyFill } from './shared/ui.js';
import { coverEl } from './shared/widgets.js';
import { metaForm, lookupPatch, lookupPanel } from './shared/meta-form.js';
import { displayTitle, numberLabel, searchWorks, sortWorks, filterWorks, KIND_LABEL } from './shared/catalog-view.js';
import { formatBytes, plural } from './shared/format.js';

const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };

/** Estado destas telas (o app.js guarda a navegação e a situação do HD). */
export const C = {
  works: [],            // obras do acervo
  loaded: false,        // o acervo já foi aberto no servidor
  selected: null,       // obra do acervo na ficha
  query: '',
  kind: '',
  sort: 'recent',
  imp: null,            // lista da importação (estado vindo do servidor)
  progress: null,       // andamento de procurar / guardar
  impSelected: null,    // obra da importação na ficha
  impChecked: new Set(),
};

let host = { repaint: () => {}, go: () => {}, libraryOk: () => false };
export function setCatalogHost(h2) { host = { ...host, ...h2 }; }

const workById = (id) => C.works.find((w) => w.id === id) || null;
const draftById = (id) => (C.imp?.drafts || []).find((d) => d.id === id) || null;
const coverUrl = (w, mini = false) => (w?.local?.cover ? `/media/obra/${encodeURIComponent(w.id)}/capa?${mini ? 'p=1&' : ''}v=${encodeURIComponent(w.updatedAt || '')}` : null);
const draftCoverUrl = (d) => (d?.cover?.file ? `/media/rascunho/${encodeURIComponent(d.id)}/capa?v=${encodeURIComponent(d.cover.hash || '')}` : null);
/** A obra como ficaria no acervo (para o título e a capa de reserva da lista). */
const asWork = (d) => ({ ...d.meta, format: d.format, id: d.id });
const badgeText = (w) => (w.number ? (/^\d/.test(w.number) ? `Nº ${w.number}` : w.number.slice(0, 10)) : w.volume != null ? `Vol. ${w.volume}` : KIND_LABEL[w.kind]);

// ── Dados ────────────────────────────────────────────────────────────────

export async function loadCatalog() {
  const r = await api.catalog.get();
  if (!r?.ok) return;
  C.works = r.works || [];
  C.loaded = !!r.loaded;
  if (C.selected && !workById(C.selected)) C.selected = null;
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
  api.on('catalog:reload', async () => { await loadCatalog(); if (onList('library')) host.repaint(); else host.repaint({ chrome: true }); });
  api.on('work:saved', (w) => {
    const i = C.works.findIndex((x) => x.id === w.id);
    if (i >= 0) C.works[i] = w; else C.works.push(w);
    if (onList('library')) { if (i >= 0) refreshTile(w); else host.repaint({ list: true }); } else host.repaint({ chrome: true });
  });
  api.on('work:removed', ({ id }) => {
    C.works = C.works.filter((w) => w.id !== id);
    if (C.selected === id) C.selected = null;
    if (onList('library')) host.repaint();
  });
  api.on('import:state', (st) => { setImportState(st); if (onList('import')) host.repaint({ keepPanel: !!draftById(C.impSelected) }); else host.repaint({ chrome: true }); });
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
export const hasPanel = (view) => (view === 'library' ? !!workById(C.selected) : view === 'import' ? !!draftById(C.impSelected) : false);

// ── Acervo ───────────────────────────────────────────────────────────────

function visibleWorks() {
  let list = C.kind ? filterWorks(C.works, { kind: C.kind }) : C.works;
  if (C.query.trim()) list = searchWorks(list, C.query);
  return sortWorks(list, C.sort);
}

function workTile(w) {
  return h(`article.book.tile${C.selected === w.id ? '.sel' : ''}${w.missing ? '.pending' : ''}`, {
    dataset: { work: w.id }, tabindex: 0, title: displayTitle(w),
    onclick: () => { C.selected = w.id; host.repaint({ keepScroll: true }); },
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); C.selected = w.id; host.repaint({ keepScroll: true }); } },
  },
  h('div.cover-wrap', { style: { position: 'relative' } },
    coverEl(w, coverUrl(w, true)),
    h('span.cover-badge', badgeText(w)),
    w.missing ? h('div.tile-status', h('span.badge.err', icon('alert'), 'arquivo sumiu')) : null),
  h('div.book-title.clamp-2', displayTitle(w)),
  h('div.book-sub.ellipsis', [w.kind === 'book' ? (w.authors || [])[0] : w.publisher || (w.authors || [])[0], FORMAT_NAME[w.format]].filter(Boolean).join(' · ')));
}

function refreshTile(w) {
  const el = document.querySelector(`.tile[data-work="${w.id}"]`);
  if (el) el.replaceWith(workTile(w));
  const t = document.querySelector('.work-insp .panel-title');
  if (t && C.selected === w.id) t.textContent = displayTitle(w);
}

export function libraryView() {
  const list = visibleWorks();
  const search = h('input.input', { type: 'search', placeholder: 'Buscar por título, série, autor, editora, ano…', value: C.query, spellcheck: false, 'aria-label': 'Buscar no acervo' });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { C.query = search.value; host.repaint({ list: true }); }, 180); });
  const kinds = [['', 'Tudo'], ['comic', 'HQs'], ['book', 'Livros'], ['magazine', 'Revistas']];
  const seg = h('div.segmented', kinds.map(([v, label]) => h(`button${C.kind === v ? '.active' : ''}`, { type: 'button', onclick: () => { C.kind = v; host.repaint(); } }, label)));
  const sort = h('select.input.cat-sort', { 'aria-label': 'Ordem', onchange: (e) => { C.sort = e.target.value; host.repaint({ list: true }); } },
    [['recent', 'Mais recentes'], ['title', 'Título'], ['series', 'Série'], ['year', 'Ano']].map(([v, l]) => h('option', { value: v, selected: C.sort === v }, l)));

  let body;
  if (!C.works.length) {
    body = emptyState('library', 'O acervo está vazio',
      host.libraryOk() ? 'Coloque arquivos na pasta entrada da biblioteca e abra Importar: o Alexandria monta a ficha de cada obra para você conferir e guardar.' : 'Ligue a biblioteca no Painel para começar a cadastrar.',
      host.libraryOk() ? button('Ir para Importar', { kind: 'primary', iconName: 'file-in', onClick: () => host.go('import') }) : button('Abrir o Painel', { kind: 'primary', onClick: () => host.go('home') }));
  } else if (!list.length) {
    body = h('div.empty-line', icon('search'), 'Nenhuma obra com essa busca.');
  } else {
    body = h('div.book-grid.tiles');
    lazyFill(body, list, workTile, { batch: 60 });
  }
  return h('div.cat-page',
    h('header.cat-head',
      h('h1', 'Acervo'), h('span.chip', list.length === C.works.length ? plural(C.works.length, 'obra', 'obras') : `${list.length} de ${C.works.length}`),
      h('span.spacer'),
      h('div.input-wrap.cat-search', icon('search'), search), seg, sort,
      busyButton('Conferir com o HD', { size: 'small', iconName: 'refresh', busyLabel: 'Conferindo…', title: 'Compara o acervo com as pastas e fichas que estão no HD', disabled: !host.libraryOk() }, reconcile)),
    !host.libraryOk() && C.works.length ? banner('warn', 'A biblioteca não está ligada', 'O acervo aparece para consulta, mas nada pode ser alterado até o HD voltar.') : null,
    body);
}

async function reconcile() {
  const r = await api.catalog.reconcile();
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível conferir o acervo.'); return; }
  const x = r.report;
  const parts = [x.adopted && `${plural(x.adopted, 'obra encontrada', 'obras encontradas')} no HD e incluída no acervo`, x.moved && `${plural(x.moved, 'pasta mudou', 'pastas mudaram')} de lugar`, x.missing && `${plural(x.missing, 'obra está', 'obras estão')} sem o arquivo`, x.restored && `${plural(x.restored, 'ficha refeita', 'fichas refeitas')}`].filter(Boolean);
  toast(x.missing ? 'warn' : 'success', parts.length ? `Acervo conferido: ${parts.join('; ')}.` : `Acervo conferido: ${plural(x.scanned, 'obra', 'obras')} no HD, tudo no lugar.`);
  await loadCatalog();
  host.repaint();
}

export function workInspector() {
  const w = workById(C.selected);
  if (!w) return null;
  const canEdit = host.libraryOk();
  const save = async (patch) => {
    const r = await api.work.update(w.id, patch);
    if (r?.ok) { const i = C.works.findIndex((x) => x.id === w.id); if (i >= 0) C.works[i] = r.work; refreshTile(r.work); }
    return r;
  };
  const form = metaForm({ meta: w, sources: w.sources, works: C.works, onSave: save });
  const lookup = lookupPanel({
    query: () => { const cur = workById(w.id) || w; return { isbn: cur.isbn, title: cur.series && cur.kind !== 'book' ? `${cur.series} ${cur.number || ''}`.trim() : cur.title, authors: cur.authors, language: cur.language }; },
    onApply: async (r, { cover }) => {
      const res = await save(lookupPatch(r));
      if (res?.error) { toast('error', res.error); return; }
      form.set(res.work);
      toast(cover ? 'info' : 'success', cover ? 'Dados aplicados. Trocar a capa de uma obra já guardada chega numa próxima versão.' : 'Dados aplicados.');
    },
  });
  return h('div.panel-body.work-insp',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(w, coverUrl(w), { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Ficha da obra'),
        h('div.panel-title', displayTitle(w)),
        h('div.small.faint', [w.series && numberLabel(w) ? `${w.series} ${numberLabel(w)}` : '', FORMAT_NAME[w.format] || '?', w.pages ? `${w.pages} páginas` : '', formatBytes(w.local?.size || 0)].filter(Boolean).join(' · ')))),
    w.missing ? banner('error', 'O arquivo desta obra não foi encontrado no HD', 'A pasta ou o arquivo saiu do lugar. Se você moveu a pasta dentro do acervo, use "Conferir com o HD".') : null,
    !canEdit ? banner('warn', 'Biblioteca desligada', 'Dá para ver a ficha, mas não para alterar.') : null,
    h('div.insp-section', h('div.label', 'No HD'),
      h('div.kv-lines',
        h('div.row', icon('folder'), h('span.ellipsis.grow.mono', { title: w.local?.dir }, w.local?.dir || '—')),
        h('div.row', icon('file'), h('span.ellipsis.grow', { title: w.local?.file }, w.local?.file || '—')))),
    h('div.insp-section', h('div.label', 'Dados da obra'), form.el),
    h('div.insp-section', h('div.label', 'Buscar dados na internet'), lookup),
    h('div.insp-section',
      h('div.row', button('Mover para a lixeira', { kind: 'ghost danger', size: 'small', iconName: 'trash', disabled: !canEdit, onClick: async () => {
        const ok = await confirmDialog({ title: 'Tirar esta obra do acervo?', message: `"${displayTitle(w)}" sai do acervo e a pasta dela (arquivo, capa e ficha) vai para a lixeira da biblioteca, onde fica por 30 dias antes de ser apagada.`, confirmLabel: 'Mover para a lixeira', danger: true });
        if (!ok) return;
        const r = await api.work.trash(w.id);
        if (!r?.ok) { toast('error', r?.error || 'Não foi possível mover para a lixeira.'); return; }
        C.works = C.works.filter((x) => x.id !== w.id);
        C.selected = null;
        toast('success', 'Obra movida para a lixeira.');
        host.repaint();
      } }))));
}

// ── Importar ─────────────────────────────────────────────────────────────

function statusOf(d) {
  if (d.error) return h('span.badge.err', { title: d.error }, icon('alert'), 'erro');
  if (d.saveError) return h('span.badge.err', { title: d.saveError }, icon('alert'), 'não guardou');
  if (d.duplicateOf?.action === 'skip') return h('span.badge.warn', { title: `É o mesmo arquivo de "${d.duplicateOf.title}": não entra de novo.` }, 'já no acervo');
  if (d.duplicateOf) return h('span.badge.info', { title: `Parece a mesma obra que "${d.duplicateOf.title}". Será guardada como uma obra à parte.` }, 'parecida');
  if (!d.cover) return h('span.badge.outline', 'sem capa');
  return h('span.badge.outline', 'pronta');
}

function row(d) {
  const w = asWork(d);
  const on = C.impChecked.has(d.id);
  const check = h(`button.ck${on ? '.on' : ''}`, { type: 'button', title: 'Marcar', 'aria-pressed': on ? 'true' : 'false', onclick: (e) => { e.stopPropagation(); if (on) C.impChecked.delete(d.id); else C.impChecked.add(d.id); host.repaint({ keepPanel: true, keepScroll: true }); } }, on ? icon('check') : null);
  const sub = [d.meta.kind === 'book' ? (d.meta.authors || [])[0] : d.meta.publisher, d.meta.year, d.rel || d.name].filter(Boolean).join(' · ');
  return h(`div.item${C.impSelected === d.id ? '.sel' : ''}${d.error ? '.failed' : ''}`, { dataset: { draft: d.id }, onclick: () => { C.impSelected = d.id; host.repaint({ keepScroll: true }); } },
    check,
    h('div.item-cover', coverEl(w, draftCoverUrl(d), { label: false })),
    h('div.grow', { style: { minWidth: 0 } }, h('div.item-title.ellipsis', displayTitle(w)), h('div.small.faint.ellipsis', { title: d.rel }, sub)),
    h('span.chip', KIND_LABEL[d.meta.kind] || '—'),
    h('span.fmt', FORMAT_NAME[d.format] || '?'),
    h('span.small.faint.mono', { style: { width: '64px', textAlign: 'right' } }, formatBytes(d.size)),
    h('div', { style: { width: '120px', display: 'flex', justifyContent: 'flex-end' } }, statusOf(d)));
}

function appendRow(d) {
  const items = document.querySelector('.items');
  if (!items) { host.repaint({ keepPanel: true }); return; }
  items.append(row(d));
  const chip = document.querySelector('.cat-head .chip');
  if (chip) chip.textContent = plural(importCount(), 'obra na lista', 'obras na lista');
}

function refreshRow(id) {
  const d = draftById(id);
  const el = document.querySelector(`.item[data-draft="${id}"]`);
  if (d && el) el.replaceWith(row(d));
  const t = document.querySelector('.draft-insp .panel-title');
  if (d && t && C.impSelected === id) t.textContent = displayTitle(asWork(d));
}

const STAGE = { scanning: 'Procurando arquivos na pasta entrada…', analyzing: 'Lendo', saving: 'Guardando no acervo' };

function progressEl() {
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
  host.repaint();
  const n = r.state.drafts.length;
  if (!n && !r.state.waiting) toast('info', 'Nada novo na pasta entrada.');
}

async function commit(ids) {
  const r = await api.importer.commit(ids);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível guardar.'); return; }
  if (r.saved) toast('success', `${plural(r.saved, 'obra guardada', 'obras guardadas')} no acervo.`);
  if (r.same.length) toast('info', `${plural(r.same.length, 'arquivo já estava', 'arquivos já estavam')} no acervo e ${r.same.length === 1 ? 'ficou' : 'ficaram'} na pasta entrada.`);
  if (r.failed.length) toast('error', `${plural(r.failed.length, 'obra não pôde', 'obras não puderam')} ser guardada${r.failed.length === 1 ? '' : 's'}: ${r.failed[0].error}`);
  await loadImport();
  host.repaint();
}

export function importView() {
  const st = C.imp;
  const drafts = st?.drafts || [];
  const ok = host.libraryOk();
  const checked = drafts.filter((d) => C.impChecked.has(d.id));
  const ready = (list) => list.filter((d) => !d.error && d.format);
  const target = checked.length ? ready(checked) : ready(drafts);
  const allOn = drafts.length > 0 && checked.length === drafts.length;

  let body;
  if (!ok) {
    body = emptyState('hard-drive', 'A biblioteca não está ligada', 'Para importar, a pasta do HD precisa estar ligada e preparada.', button('Abrir o Painel', { kind: 'primary', onClick: () => host.go('home') }));
  } else if (!drafts.length) {
    body = h('div.card.import-how',
      h('h2', 'Como trazer as suas obras'),
      h('ol',
        h('li', 'Copie ou mova os arquivos para a pasta ', h('code', 'entrada'), ' da biblioteca, pelo gerenciador de arquivos do Zima ou pela rede. Pode ser uma pasta inteira, com subpastas.'),
        h('li', 'Clique em ', h('b', 'Procurar na entrada'), '. O Alexandria lê cada arquivo e monta a ficha: tipo, série e número, autores, capa.'),
        h('li', 'Confira, corrija o que precisar e clique em ', h('b', 'Guardar no acervo'), '. O arquivo é movido para a pasta da obra, sem gastar espaço a mais.')),
      h('p.small.faint', 'Aceita CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2. Uma pasta só com imagens vira uma HQ (CBZ).'));
  } else {
    const items = h('div.items');
    lazyFill(items, drafts, row, { batch: 80 });
    body = h('div.import-list',
      h('div.toolbar-row',
        h(`button.ck${allOn ? '.on' : ''}`, { type: 'button', title: allOn ? 'Desmarcar todas' : 'Marcar todas', onclick: () => { if (allOn) C.impChecked.clear(); else drafts.forEach((d) => C.impChecked.add(d.id)); host.repaint({ keepPanel: true, keepScroll: true }); } }, allOn ? icon('check') : null),
        h('span.small.muted', checked.length ? `${plural(checked.length, 'marcada', 'marcadas')}` : 'Marque para escolher, ou guarde todas'),
        h('span.spacer'),
        checked.length ? button('Tirar da lista', { size: 'small', kind: 'ghost', iconName: 'x', title: 'O arquivo continua na pasta entrada; só deixa de aparecer aqui', onClick: async () => {
          const r = await api.importer.remove(checked.map((d) => d.id));
          if (r?.ok) { setImportState(r.state); host.repaint(); } else toast('error', r?.error || 'Não foi possível tirar da lista.');
        } }) : null,
        busyButton(checked.length ? `Guardar no acervo (${target.length})` : `Guardar todas no acervo (${target.length})`, { kind: 'primary', iconName: 'archive', busyLabel: 'Guardando…', disabled: !target.length || !!C.progress }, () => commit(target.map((d) => d.id)))),
      items);
  }

  return h('div.cat-page',
    h('header.cat-head',
      h('h1', 'Importar'), h('span.chip', plural(drafts.length, 'obra na lista', 'obras na lista')),
      h('span.spacer'),
      st?.ignored ? button(`Mostrar ${plural(st.ignored, 'tirada', 'tiradas')} da lista`, { size: 'small', kind: 'ghost', onClick: () => scan({ includeIgnored: true }) }) : null,
      busyButton('Procurar na entrada', { iconName: 'refresh', busyLabel: 'Procurando…', disabled: !ok || !!C.progress }, () => scan())),
    ok && st?.folder ? h('div.small.faint', 'Pasta de entrada no servidor: ', h('span.mono', st.folder)) : null,
    progressEl(),
    st?.waiting ? banner('info', `${plural(st.waiting, 'arquivo ainda está', 'arquivos ainda estão')} chegando`, 'Parece que a cópia para a pasta entrada não terminou. Procure de novo daqui a pouco para incluí-los.') : null,
    body,
    st?.skipped?.length ? h('details.card.pad.skipped', h('summary', `${plural(st.skipped.length, 'arquivo ficou', 'arquivos ficaram')} de fora`),
      h('ul.notes', st.skipped.slice(0, 80).map((x) => h('li', h('span.mono', x.rel || x.name), ` — ${x.reason}`)))) : null);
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
  const setCover = async (source) => {
    const r = await api.importer.setCover(d.id, source);
    if (!r?.ok) { toast('error', r?.error || 'Não foi possível trocar a capa.'); return r; }
    put(r.draft);
    host.repaint({ keepScroll: true });
    return r;
  };
  const form = metaForm({ meta: d.meta, sources: d.sources, edited: d.edited, works: C.works, onSave: save });
  const lookup = lookupPanel({
    query: () => { const cur = draftById(d.id)?.meta || d.meta; return { isbn: cur.isbn, title: cur.series && cur.kind !== 'book' ? `${cur.series} ${cur.number || ''}`.trim() : cur.title, authors: cur.authors, language: cur.language }; },
    onApply: async (r, { cover }) => {
      const res = await save(lookupPatch(r));
      if (res?.error) { toast('error', res.error); return; }
      form.set(res.draft.meta);
      if (cover && r.coverUrl) await setCover({ kind: 'url', url: r.coverUrl });
      toast('success', 'Dados aplicados.');
    },
  });
  const dup = d.duplicateOf;
  return h('div.panel-body.draft-insp',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(w, draftCoverUrl(d), { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Ficha da obra'),
        h('div.panel-title', displayTitle(w)),
        h('div.small.faint', [FORMAT_NAME[d.format] || '?', d.pages ? `${d.pages} páginas` : '', formatBytes(d.size)].filter(Boolean).join(' · ')),
        d.cover ? h('div.row', button('Sem capa', { size: 'small', kind: 'ghost', onClick: () => setCover({ kind: 'remove' }) })) : null)),
    d.error ? banner('error', 'Este arquivo não pôde ser lido', d.error) : null,
    d.saveError ? banner('error', 'Não foi possível guardar', d.saveError) : null,
    dup ? (dup.action === 'skip'
      ? banner('warn', 'Este arquivo já está no acervo', `É exatamente o mesmo arquivo de "${dup.title}". Ele não é guardado de novo e fica na pasta entrada.`)
      : banner('info', 'Parece uma obra que já existe', `"${dup.title}" ${dup.workId ? 'já está no acervo' : 'também está nesta lista'}. Se guardar, esta entra como uma obra à parte.`)) : null,
    (d.notes || []).length ? h('ul.notes', d.notes.map((n) => h('li', n.replace('no envio', 'ao guardar')))) : null,
    h('div.insp-section', h('div.label', 'Arquivo'),
      h('div.kv-lines',
        h('div.row', icon('file'), h('span.ellipsis.grow', { title: d.rel }, d.rel || d.name)),
        h('div.row', icon('info'), `${FORMAT_NAME[d.format] || '?'}${d.pack ? ' (pasta de imagens)' : ''} · ${d.pages ? `${d.pages} páginas · ` : ''}${formatBytes(d.size)}`))),
    h('div.insp-section', h('div.label', 'Dados da obra'), form.el),
    h('div.insp-section', h('div.label', 'Buscar dados na internet'), lookup));
}

export { clear };
