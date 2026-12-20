// Buscar livros: os e-books do Amigos Share, do BJ-Share e do CapybaraBR numa grade de capas igual à
// do Acervo. Um campo só: vazio mostra as novidades, digitando procura. O que já está no acervo vem
// marcado (e pode ficar escondido); clicar na capa marca para baixar, clicar no título abre a ficha.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog } from './shared/ui.js';
import { formatBytes, plural } from './shared/format.js';
import { coverEl } from './shared/widgets.js';
import { S, api, go, imageUrl, FORMAT_NAME } from './state.js';
import { needsSetup } from './downloads-view.js';

const KINDS = [['book', 'Livros', 'book'], ['magazine', 'Revistas', 'newspaper'], ['comic', 'HQs', 'comic']];
const KIND_NOUN = { book: ['livro', 'livros'], magazine: ['revista', 'revistas'], comic: ['HQ', 'HQs'] };
const FORMATS_OF = { book: ['epub', 'pdf', 'mobi'], magazine: ['pdf', 'cbr', 'cbz'], comic: ['cbr', 'cbz', 'pdf'] };
const formatChips = (kind) => [['', 'Todos'], ...FORMATS_OF[kind].map((f) => [f, f.toUpperCase()]), ['other', 'Outros']];
const TARGETS = [['desktop', 'Desktop', 'Entra na importação deste Admin e vai para o canal'], ['zima', 'Zima', 'É copiado para a biblioteca do Zima (o HD de lá)'], ['both', 'Os dois', 'Importa aqui e também copia para o Zima']];
const SORT_LABEL = { date: 'Mais recentes', seeders: 'Mais semeados', size: 'Maiores', name: 'Título (A–Z)' };
const LIVE = ['downloading', 'downloaded', 'importing', 'uploading', 'sent'];
const found = new Map(); // guid → capa achada na internet ('' = não achou)

/** O estado da busca fica guardado: sair e voltar para a tela não perde a página nem os marcados. */
const Q = S.search = S.search || { kind: 'book', query: '', page: 1, source: 'all', sort: '', format: '', seen: 'hide', loading: false, error: null, data: null, picked: new Map(), open: null, details: null, seq: 0 };

let repaint = () => {};
/** O app (app.js) diz como redesenhar a tela e a ficha. */
export function setSearchRepaint(fn) { repaint = fn; }

const fmtName = (f) => (f ? FORMAT_NAME?.[f] || f.toUpperCase() : '');
const isLive = (r) => r.download && LIVE.includes(r.download.state);
const ago = (iso) => {
  const t = Date.parse(iso);
  if (!t) return '';
  const d = Math.floor((Date.now() - t) / 86400000);
  return d <= 0 ? 'hoje' : d === 1 ? 'ontem' : d < 31 ? `há ${d} dias` : d < 365 ? `há ${Math.floor(d / 30)} ${Math.floor(d / 30) === 1 ? 'mês' : 'meses'}` : `há ${Math.floor(d / 365)} ${Math.floor(d / 365) === 1 ? 'ano' : 'anos'}`;
};

// ── Carregar ─────────────────────────────────────────────────────────────

async function load({ fresh = false, keepScroll = false } = {}) {
  const seq = ++Q.seq;
  Q.loading = true;
  Q.error = null;
  repaint({ keepTop: keepScroll });
  const r = await api.dl.browse({ kind: Q.kind, query: Q.query, page: Q.page, source: Q.source, sort: Q.sort, fresh });
  if (seq !== Q.seq) return; // chegou a resposta de um pedido antigo
  Q.loading = false;
  if (r?.error) { Q.error = r.error; Q.errorCode = r.code || ''; } else { Q.data = r; Q.sort = r.sort; }
  repaint({ keepTop: keepScroll });
}

function setQuery(q) {
  const v = String(q || '').trim();
  if (v === Q.query) return;
  Q.query = v; Q.page = 1; Q.sort = ''; Q.open = null;
  load();
}

const goPage = (n) => { Q.page = Math.max(1, n); Q.open = null; load(); };

/** Um resultado mudou (foi para os downloads, ganhou capa): troca na lista guardada. */
function patchResults(list) {
  if (!Q.data) return;
  const by = new Map((list || []).map((r) => [r.guid, r]));
  Q.data.results = Q.data.results.map((r) => by.get(r.guid) || r);
  for (const [g, r] of by) if (Q.picked.has(g)) Q.picked.set(g, r);
}

/** Um download andou: os resultados que são ele mostram o estado novo. */
export function onDownloadChange(item, removedId) {
  if (!Q.data) return false;
  let changed = false;
  for (const r of Q.data.results) {
    if (removedId && r.download?.id === removedId) { r.download = { ...r.download, state: 'cleared' }; changed = true; }
    if (item && r.guid === item.guid && r.download?.state !== item.state) { r.download = { id: item.id, state: item.state }; changed = true; }
  }
  return changed;
}

// ── Para onde vai o que baixar ──

const target = () => S.settings?.dlTarget || 'desktop';
const zimaOff = () => S.dlZima && S.dlZima.configured && S.dlZima.online === false;

/** "Enviar para: Desktop · Zima · Os dois", com o estado do Zima ao lado. A escolha vale para os próximos. */
function targetPicker() {
  const cur = target();
  const z = S.dlZima;
  const needs = cur !== 'desktop';
  const note = !needs ? null
    : !z?.configured ? h('span.small.dl-zima.warn', icon('alert'), 'Falta dizer onde fica o Zima', button('Configurar', { size: 'small', kind: 'ghost', onClick: () => go('settings', { section: 'downloads' }) }))
      : z.online === false ? h('span.small.dl-zima.warn', { title: z.reason }, icon('wifi-off'), 'Zima desligado: baixa agora e copia quando ele voltar')
        : z.online ? h('span.small.dl-zima.ok', icon('check'), `Zima ligado${z.free != null ? ` · ${formatBytes(z.free)} livres` : ''}`) : null;
  return h('div.row.dl-target', { style: { gap: '8px' } },
    h('span.small.muted', 'Enviar para'),
    h('div.segmented', TARGETS.map(([v, label, tip]) => h(`button${cur === v ? '.active' : ''}`, { title: tip, onclick: async () => { if (cur === v) return; const r = await api.settings.set({ dlTarget: v }); if (!r?.error) S.settings = r.settings; api.dl.zima(); repaint({ keepTop: true }); } }, label))),
    note);
}

// ── Marcar e baixar ──────────────────────────────────────────────────────

async function toggle(r) {
  if (isLive(r)) { go('downloads'); return; }
  if (Q.picked.has(r.guid)) { Q.picked.delete(r.guid); repaint({ keepTop: true }); return; }
  if (r.owned) {
    const mine = [r.owned.formats?.map(fmtName).join(' e '), r.owned.size ? formatBytes(r.owned.size) : ''].filter(Boolean).join(', ');
    const ok = await confirmDialog({
      title: 'Você já tem este livro', iconName: 'info', confirmLabel: 'Marcar mesmo assim',
      message: `No acervo: "${r.owned.title}"${mine ? ` (${mine})` : ''}.\nEste: ${[fmtName(r.format) || 'formato não informado', formatBytes(r.size), r.siteName].join(', ')}.\n\nDepois de baixado, a importação compara os dois arquivos e pergunta qual fica.`,
    });
    if (!ok) return;
  }
  Q.picked.set(r.guid, r);
  repaint({ keepTop: true });
}

async function grab(list) {
  const guids = list.map((r) => r.guid);
  const r = await api.dl.grab(guids, target());
  if (r?.error) { toast('error', r.error); return; }
  patchResults(r.updated);
  for (const x of r.items || []) { const i = S.downloads.findIndex((d) => d.id === x.id); if (i >= 0) S.downloads[i] = x; else S.downloads.unshift(x); }
  const ok = r.results.filter((x) => x.id);
  const failed = r.results.filter((x) => x.error);
  const skipped = r.results.filter((x) => x.skipped).length;
  for (const x of ok) Q.picked.delete(x.guid);
  const where = { desktop: 'Depois de baixar, entram na importação daqui.', zima: zimaOff() ? 'O Zima está desligado: a cópia para lá fica esperando ele voltar.' : 'Depois de baixar, são copiados para o Zima.', both: zimaOff() ? 'Entram na importação daqui; a cópia para o Zima espera ele voltar.' : 'Entram na importação daqui e são copiados para o Zima.' }[r.target || 'desktop'];
  if (ok.length) toast(failed.length ? 'warn' : 'success', `${plural(ok.length, 'item foi', 'itens foram')} para o Transmission. ${where}${failed.length ? ` ${plural(failed.length, 'não foi', 'não foram')}: ${failed[0].error}` : ''}${skipped ? ` ${plural(skipped, 'ficou marcado', 'ficaram marcados')} para tentar de novo.` : ''}`, { action: { label: 'Ver downloads', run: () => go('downloads') }, timeout: failed.length ? 15000 : 7000 });
  else toast('error', failed[0]?.error || 'Nada foi para o Transmission.', { timeout: 15000 });
  repaint({ keepTop: true });
}

// ── Capas achadas na internet (para as fontes que não mandam imagem) ─────

let coverWatch = null;
/**
 * Marca (ou desmarca) como verificado: é o que você já olhou e decidiu não baixar agora. O que
 * está verificado some da grade e só volta pelo filtro "Verificados" ou "Todos".
 */
async function markSeen(list, on = true) {
  const guids = list.map((r) => r.guid);
  const r = await api.dl.seen(guids, on);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível marcar.'); return; }
  const set = new Set(guids);
  if (Q.data) for (const x of Q.data.results) if (set.has(x.guid)) x.seen = on;
  if (Q.details?.result && set.has(Q.details.result.guid)) Q.details.result.seen = on;
  // O que foi verificado deixa de estar marcado para baixar
  if (on) for (const g of guids) Q.picked.delete(g);
  if (list.length > 1) toast('success', on ? `${plural(r.changed, 'marcado como verificado', 'marcados como verificados')}.` : `${plural(r.changed, 'voltou', 'voltaram')} para "A verificar".`);
  if (on && Q.seen === 'hide' && set.has(Q.open)) { Q.open = null; Q.details = null; }
  repaint({ keepTop: true });
}

function watchCovers(grid) {
  coverWatch?.disconnect();
  if (!S.settings?.dlCoverLookup) return;
  coverWatch = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      coverWatch.unobserve(e.target);
      const guid = e.target.dataset.guid;
      if (found.has(guid)) continue;
      found.set(guid, '');
      api.dl.cover(guid).then((x) => {
        if (!x?.url) return;
        found.set(guid, x.url);
        const r = Q.data?.results.find((y) => y.guid === guid);
        if (r && !r.poster) { r.poster = x.url; r.posterFound = true; }
        const tile = document.querySelector(`.dl-tile[data-guid="${CSS.escape(guid)}"]`);
        if (tile && r) tile.replaceWith(tileEl(r));
      });
    }
  }, { root: document.querySelector('.a-scroll'), rootMargin: '300px' });
  grid.querySelectorAll('.dl-tile[data-nocover]').forEach((t) => coverWatch.observe(t));
}

// ── Peças ────────────────────────────────────────────────────────────────

function statusBadges(r) {
  const out = [];
  const st = r.download?.state;
  if (st === 'downloading') out.push(h('span.badge.info', icon('download'), 'Baixando'));
  else if (st === 'sent') out.push(h('span.badge.info', icon('upload'), 'Semeando'));
  else if (st && LIVE.includes(st)) out.push(h('span.badge.info', 'Nos downloads'));
  else if (st) out.push(h('span.badge.outline', 'Baixado antes'));
  if (r.owned) out.push(h('span.badge.ok', icon('check'), 'No acervo'));
  return out;
}

function tileEl(r) {
  const on = Q.picked.has(r.guid);
  const d = r.display || {};
  const live = isLive(r);
  const few = r.seeders != null && r.seeders <= 1;
  const open = (e) => { e.stopPropagation(); openDetails(r.guid); };
  return h(`article.book.tile.dl-tile${on ? '.checked' : ''}${r.owned ? '.owned' : ''}${live ? '.live' : ''}${Q.open === r.guid ? '.sel' : ''}${r.seen ? '.seen' : ''}`, {
    dataset: { guid: r.guid, ...(r.poster || found.has(r.guid) ? {} : { nocover: '1' }) }, tabindex: 0,
    title: live ? 'Já está nos downloads: clique para ver' : on ? 'Clique para desmarcar' : 'Clique para marcar e baixar',
    onclick: () => toggle(r),
    onkeydown: (e) => { if (e.key === ' ') { e.preventDefault(); toggle(r); } else if (e.key === 'Enter') { e.preventDefault(); openDetails(r.guid); } },
  },
  h('div.cover-wrap', { style: { position: 'relative' } },
    coverEl({ kind: r.kind || 'book', title: d.title || r.title }, r.poster || null),
    r.format ? h('span.cover-badge', fmtName(r.format)) : null,
    live ? null : h(`span.ck.tile-ck${on ? '.on' : ''}`, { 'aria-hidden': 'true' }, on ? icon('check') : null),
    live ? null : h('button.tgs-seen-btn', { type: 'button', title: r.seen ? 'Voltar para "A verificar"' : 'Já verifiquei: não vou baixar agora (some da grade)', 'aria-label': r.seen ? 'Voltar para a verificar' : 'Já verifiquei', onclick: (e) => { e.stopPropagation(); markSeen([r], !r.seen); } }, icon(r.seen ? 'undo' : 'eye-off')),
    h('div.dl-status', statusBadges(r)),
    r.freeleech ? h('span.dl-free', { title: 'Freeleech: não conta no seu ratio' }, 'Free') : null),
  h('button.book-title.clamp-2.dl-title', { type: 'button', title: `${r.title}\nClique para ver os detalhes`, onclick: open }, d.title || r.title),
  h('div.book-sub.ellipsis', d.author || ' '),
  h('div.dl-meta', h('span.mono', formatBytes(r.size)), r.seeders != null ? h(`span${few ? '.few' : ''}`, { title: few ? 'Pouca gente enviando: pode demorar ou não baixar' : `${r.seeders} enviando` }, icon('arrow-up'), String(r.seeders)) : null, h('span.spacer'), h('span.ellipsis', { title: r.siteName }, r.siteName)));
}

const skeleton = () => h('div.book-grid.tiles.dl-grid', Array.from({ length: 21 }, () => h('div.book.tile', h('div.cover.skeleton'), h('div.skeleton', { style: { height: '14px', marginTop: '10px', width: '90%' } }), h('div.skeleton', { style: { height: '11px', marginTop: '6px', width: '55%' } }))));

function pagerEl() {
  const d = Q.data;
  if (!d || (Q.page === 1 && !d.hasNext)) return null;
  const single = d.sources.filter((s) => (Q.source === 'all' || s.key === Q.source) && !s.paged).map((s) => s.name);
  return h('div.dl-pager',
    button('Anterior', { size: 'small', kind: Q.page > 1 ? '' : 'ghost', iconName: 'chevron-left', disabled: Q.page <= 1 || Q.loading, onClick: () => goPage(Q.page - 1) }),
    h('span', 'Página ', h('b', String(Q.page))),
    button('Próxima', { size: 'small', iconName: 'chevron-right', disabled: !d.hasNext || Q.loading, onClick: () => goPage(Q.page + 1) }),
    single.length && Q.page === 1 ? h('span.small.faint', `${single.join(' e ')}: só ${single.length > 1 ? 'mostram' : 'mostra'} a primeira página`) : null);
}

// ── Ficha (painel da direita) ────────────────────────────────────────────

async function openDetails(guid) {
  if (Q.open === guid) { closeDetails(); return; }
  Q.open = guid;
  Q.details = null;
  repaint({ keepTop: true });
  const r = await api.dl.details(guid);
  if (Q.open !== guid) return;
  Q.details = r?.error ? { error: r.error } : r;
  repaint({ keepTop: true, panel: true });
}

function closeDetails() { Q.open = null; Q.details = null; repaint({ keepTop: true }); }

export const searchPanelOpen = () => !!Q.open;
export const searchPanelKey = () => `${Q.open}|${Q.details ? 'd' : ''}|${Q.details?.files ? 'f' : ''}|${Q.picked.has(Q.open)}|${JSON.stringify(Q.data?.results.find((r) => r.guid === Q.open)?.download || null)}`;

export function searchInspector() {
  const r = Q.data?.results.find((x) => x.guid === Q.open) || Q.details?.result;
  if (!r) return h('div.panel-body', h('div.empty-insp', icon('search'), h('div.label', 'Nenhum livro aberto')));
  const d = r.display || {};
  const det = Q.details;
  const on = Q.picked.has(r.guid);
  const live = isLive(r);
  const sec = (title, ...kids) => h('div.insp-section', h('div.label', title), ...kids);
  const w = det?.ownedWork;
  const files = det?.files;
  return h('div.panel-body.dl-ficha',
    h('div.row', h('span.label', 'Detalhes'), h('span.spacer'), button('', { size: 'small', kind: 'ghost', iconName: 'x', title: 'Fechar (Esc)', onClick: closeDetails })),
    h('div.dl-ficha-top',
      coverEl({ kind: r.kind || 'book', title: d.title || r.title }, r.poster || null, { lazy: false }),
      h('div', { style: { minWidth: 0 } },
        h('h2.dl-ficha-title', d.title || r.title),
        d.author ? h('div.muted', d.author) : null,
        h('div.row.wrap', { style: { gap: '6px', marginTop: '10px' } }, r.format ? h('span.fmt', fmtName(r.format)) : null, h('span.mono.small', formatBytes(r.size)), r.freeleech ? h('span.badge.ok', 'freeleech') : null),
        r.posterFound ? h('div.small.faint', { style: { marginTop: '8px' } }, 'Capa achada na internet pelo título: pode não ser a desta edição.') : null)),
    live
      ? button('Ver nos downloads', { kind: 'primary', iconName: 'download', onClick: () => go('downloads') })
      : h('div.col', { style: { gap: '6px' } },
        h('div.row', { style: { gap: '8px' } },
          busyButton('Baixar agora', { kind: 'primary', iconName: 'download' }, () => grab([r])),
          button(on ? 'Desmarcar' : 'Marcar', { iconName: on ? 'x' : 'check', onClick: () => toggle(r) }),
          button(r.seen ? 'Voltar para a verificar' : 'Já verifiquei', { kind: 'ghost', iconName: r.seen ? 'undo' : 'eye-off', title: r.seen ? 'Volta a aparecer na grade' : 'Não vou baixar agora: some da grade até o filtro pedir', onClick: () => markSeen([r], !r.seen) })),
        h('div.small.faint', `Vai para: ${TARGETS.find(([v]) => v === target())[1].toLowerCase()} (a escolha fica na barra de baixo).`)),
    h('dl.kv', [
      ['Fonte', r.siteName],
      ['Enviando', r.seeders != null ? `${r.seeders}${r.leechers ? ` · ${r.leechers} baixando` : ''}` : '—'],
      ['Publicado', r.publishDate ? `${new Date(r.publishDate).toLocaleDateString('pt-BR')} (${ago(r.publishDate)})` : '—'],
      det?.goalDays ? ['Sua meta', `semear por ${plural(det.goalDays, 'dia', 'dias')}`] : null,
      ['Nome', r.title],
    ].filter(Boolean).flatMap(([k, v]) => [h('dt', k), h('dd', v)])),
    r.infoUrl ? button(`Abrir a página no ${r.siteName}`, { size: 'small', kind: 'ghost', iconName: 'external', onClick: () => api.openExternal(r.infoUrl) }) : null,
    det?.error ? banner('error', 'Não consegui os detalhes', det.error) : null,
    sec('No acervo', !det ? h('div.small.faint', 'Conferindo…')
      : w ? h('div.dl-owned',
        coverEl(w, imageUrl(w.cover), { label: false }),
        h('div', { style: { minWidth: 0 } },
          h('div.ellipsis', { style: { fontWeight: 500 } }, w.title),
          h('div.small.muted.ellipsis', (w.authors || []).join(', ')),
          h('div.small.muted', [(w.formats || [w.format]).map(fmtName).join(' e '), w.size ? formatBytes(w.size) : ''].filter(Boolean).join(' · ')),
          button('Ver no Acervo', { size: 'small', kind: 'ghost', iconName: 'arrow-right', onClick: () => { S.selected = w.id; go('library'); } })))
        : h('div.small.muted', 'Nada parecido no acervo.')),
    det?.others?.length ? sec('Em outras fontes', h('div.col', { style: { gap: '6px' } }, det.others.map((o) => h('div.row.small', { style: { gap: '8px' } },
      h('span.grow.ellipsis', `${o.siteName} · ${[fmtName(o.format), formatBytes(o.size)].filter(Boolean).join(' · ')}${o.seeders != null ? ` · ${o.seeders} enviando` : ''}`),
      isLive(o) ? h('span.badge.info', 'Nos downloads') : button(Q.picked.has(o.guid) ? 'Desmarcar' : 'Marcar este', { size: 'small', onClick: () => toggle(o) }))))) : null,
    sec('Arquivos do torrent', files
      ? h('div.col', { style: { gap: '4px' } }, h('div.small.muted', `${plural(files.count, 'arquivo', 'arquivos')} · ${formatBytes(files.size)}`), files.files.slice(0, 60).map((f) => h('div.small.mono.dl-file', h('span.ellipsis', { title: f.name }, f.name), h('span.faint', formatBytes(f.size)))), files.count > 60 ? h('div.small.faint', `… e mais ${files.count - 60}`) : null)
      : busyButton('Ver os arquivos', { size: 'small', iconName: 'list', title: 'Pede o .torrent ao site para listar o que vem dentro (nada é baixado)' }, async () => {
        const x = await api.dl.files(r.guid);
        if (x?.error) { toast('error', x.error); return; }
        if (Q.open === r.guid && Q.details) { Q.details.files = x; repaint({ keepTop: true, panel: true }); }
      })));
}

// ── Tela ─────────────────────────────────────────────────────────────────

let typing = null;

export function searchView() {
  const setup = needsSetup();
  if (setup) return { body: h('div.page', setup) };
  if (!Q.data && !Q.loading && !Q.error) setTimeout(() => load(), 0);

  const input = h('input.input', { type: 'search', placeholder: 'Buscar por título ou autor', value: Q.query, 'aria-label': 'Buscar livros nas fontes' });
  input.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => setQuery(input.value), 700); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(typing); setQuery(input.value); } else if (e.key === 'Escape' && input.value) { input.value = ''; clearTimeout(typing); setQuery(''); } });
  const hide = !!S.settings?.dlHideOwned;
  // Junto dos outros filtros da grade (antes ficava no topo, longe deles, e passava despercebido)
  const hideCheck = h('label.row.small.dl-hide', { title: 'Esconde da grade os livros que já estão no acervo' },
    h('input.check', { type: 'checkbox', checked: hide, onchange: async (e) => { const r = await api.settings.set({ dlHideOwned: e.target.checked }); if (!r?.error) S.settings = r.settings; repaint({ keepTop: true }); } }),
    'Ocultar os que já tenho');
  const actions = [h('div.input-wrap.search.dl-search', icon('search'), input),
    button('', { size: 'small', kind: 'ghost', iconName: 'refresh', title: 'Atualizar a lista', disabled: Q.loading, onClick: () => load({ fresh: true }) })];

  const d = Q.data;
  const all = d?.results || [];
  const byFormat = (r) => !Q.format || (Q.format === 'other' ? !FORMATS_OF[Q.kind].includes(r.format) : r.format === Q.format);
  // Verificados: escondidos (o normal), só eles, ou tudo. O que está marcado para baixar continua à vista.
  const bySeen = (r) => Q.seen === 'all' || Q.picked.has(r.guid) || (Q.seen === 'only') === !!r.seen;
  const inFormat = all.filter(byFormat);
  const visible = inFormat.filter((r) => bySeen(r) && !(hide && r.owned && !Q.picked.has(r.guid)));
  const seenHidden = Q.seen === 'hide' ? inFormat.filter((r) => r.seen && !Q.picked.has(r.guid)).length : 0;
  const hidden = inFormat.filter(bySeen).length - visible.length;
  const seenSeg = h('div.segmented', { title: 'O que você já verificou fica escondido até você pedir' }, [['hide', 'A verificar'], ['only', 'Verificados'], ['all', 'Todos']].map(([k, label]) =>
    h(`button${Q.seen === k ? '.active' : ''}`, { type: 'button', onclick: () => { Q.seen = k; Q.open = null; repaint({ keepTop: true }); } }, label)));

  const srcChip = (key, label, s) => h(`button.chip${Q.source === key ? '.active' : ''}${s?.error && !s.soft ? '.warn' : ''}`, {
    title: s?.error ? `${label}: ${s.error}` : s?.paged ? `${label}: com páginas` : s ? `${label}: só o que entrou por último` : undefined,
    onclick: () => { if (Q.source === key) return; Q.source = key; Q.page = 1; Q.open = null; load(); },
  }, s?.error && !s.soft ? icon('alert') : null, label, s?.count != null && !s.beyond ? h('span.mono.faint', ` ${s.count}`) : null);
  const failing = (d?.sources || []).filter((s) => s.error && (Q.source === 'all' || s.key === Q.source));
  const sortSel = h('select.facet', { 'aria-label': 'Ordenar', onchange: (e) => { Q.sort = e.target.value; Q.page = 1; load(); } }, Object.entries(SORT_LABEL).map(([v, label]) => h('option', { value: v, selected: (Q.sort || d?.sort) === v }, label)));

  // Livros, Revistas e HQs: cada um é uma categoria nos sites; trocar guarda o que estava marcado
  const kindTabs = h('div.dl-kinds', { role: 'tablist', 'aria-label': 'Tipo de obra' }, KINDS.map(([v, label, ic]) => h(`button${Q.kind === v ? '.active' : ''}`, {
    role: 'tab', 'aria-selected': String(Q.kind === v),
    onclick: () => { if (Q.kind === v) return; Q.kind = v; Q.page = 1; Q.source = 'all'; Q.format = ''; Q.sort = ''; Q.open = null; Q.data = null; load(); },
  }, icon(ic), label)));
  const filters = h('div.row.wrap', { style: { gap: '6px' } },
    srcChip('all', 'Todas'), ...(d?.sources || []).map((s) => srcChip(s.key, s.name, s)),
    h('span.spacer'),
    hideCheck,
    h('div.segmented', formatChips(Q.kind).map(([v, label]) => h(`button${Q.format === v ? '.active' : ''}`, { onclick: () => { Q.format = v; repaint({ keepTop: true }); } }, label))),
    sortSel);

  let content;
  if (Q.loading && !d) content = skeleton();
  else if (Q.error && !d) {
    content = Q.errorCode === 'NO_SOURCE'
      ? emptyState('search', `Nenhuma fonte de ${KIND_NOUN[Q.kind][1]}`, Q.error, button('Configurar', { kind: 'primary', iconName: 'settings', onClick: () => go('settings', { section: 'downloads' }) }))
      : emptyState('wifi-off', 'Não consegui buscar', Q.error, button('Tentar de novo', { kind: 'primary', iconName: 'refresh', onClick: () => load({ fresh: true }) }));
  } else if (!visible.length) {
    const answered = (d?.sources || []).filter((s) => !s.error && (Q.source === 'all' || s.key === Q.source)).length;
    content = seenHidden
      ? emptyState('check-circle', 'Você já verificou todos desta página', `${plural(seenHidden, 'item desta página está marcado', 'itens desta página estão marcados')} como verificado${hidden ? ` e ${plural(hidden, 'já está', 'já estão')} no acervo` : ''}.`, button('Próxima página', { kind: 'primary', iconName: 'chevron-right', onClick: () => goPage(Q.page + 1) }), button('Ver os verificados', { onClick: () => { Q.seen = 'only'; repaint({ keepTop: true }); } }))
      : hidden
      ? emptyState('check-circle', 'Você já tem todos desta página', `${plural(hidden, 'item desta página já está', 'itens desta página já estão')} no acervo e ${hidden === 1 ? 'ficou escondido' : 'ficaram escondidos'}.`, button('Mostrar os que já tenho', { onClick: async () => { const r = await api.settings.set({ dlHideOwned: false }); if (!r?.error) S.settings = r.settings; repaint(); } }), d?.hasNext ? button('Próxima página', { kind: 'primary', iconName: 'chevron-right', onClick: () => goPage(Q.page + 1) }) : null)
      : Q.query
        ? emptyState('search', `Nada encontrado para “${Q.query}”`, `${answered ? `${plural(answered, 'fonte respondeu', 'fontes responderam')} e nenhuma tem` : 'Nenhuma fonte respondeu com'} esse título ou autor${Q.format ? ' neste formato' : ''}. Tente o sobrenome do autor ou uma palavra só do título.`, button('Limpar a busca e ver as novidades', { onClick: () => { input.value = ''; setQuery(''); } }))
        : emptyState('search', Q.page > 1 ? 'Não há mais páginas' : 'Nada por aqui agora', Q.format ? 'Nada neste formato nesta página.' : `As fontes não devolveram ${KIND_NOUN[Q.kind][1]}.`, Q.page > 1 ? button('Voltar para a primeira página', { onClick: () => goPage(1) }) : button('Atualizar', { iconName: 'refresh', onClick: () => load({ fresh: true }) }));
  } else {
    const grid = h('div.book-grid.tiles.dl-grid', visible.map(tileEl));
    content = grid;
    setTimeout(() => { if (grid.isConnected) watchCovers(grid); }, 0);
  }

  // Na frente da contagem, como nas Fontes do Telegram: o que ver e, ao lado, marcar em bloco
  const line = d ? h('div.row.small.faint', { style: { gap: '10px', flexWrap: 'wrap' } },
    seenSeg,
    h('span', `${plural(visible.length, ...KIND_NOUN[Q.kind])}${Q.query ? ` para “${Q.query}”` : ' · novidades'}${Q.page > 1 ? ` · página ${Q.page}` : ''}`),
    hidden ? h('span', `· ${plural(hidden, 'escondido por já estar', 'escondidos por já estarem')} no acervo`) : null,
    seenHidden ? h('span', `· ${plural(seenHidden, 'verificado escondido', 'verificados escondidos')} nesta página`) : null,
    // A busca dos sites vem por páginas: marcar de uma vez vale para o que esta página mostra
    visible.length && Q.seen !== 'all' ? button(Q.seen === 'only' ? `Voltar ${visible.length === 1 ? 'o' : `os ${visible.length}`} desta página para a verificar` : `Já verifiquei ${visible.length === 1 ? 'o' : `os ${visible.length}`} desta página`, { size: 'small', kind: 'ghost', iconName: Q.seen === 'only' ? 'undo' : 'eye-off', title: 'Vale para o que esta página mostra agora (menos o que está baixando)', onClick: async () => {
      const list = visible.filter((r) => !isLive(r) && (Q.seen === 'only') === !!r.seen);
      if (!list.length) return;
      const on = Q.seen !== 'only';
      if (!(await confirmDialog({ title: on ? `Marcar ${list.length} como verificados?` : `Voltar ${list.length} para "A verificar"?`, message: on ? 'Tudo o que esta página mostra some da grade e só volta pelo filtro "Verificados". Nada é apagado e dá para desfazer.' : 'Tudo o que esta página mostra volta para a grade normal.', confirmLabel: on ? 'Marcar como verificados' : 'Voltar para a verificar' }))) return;
      await markSeen(list, on);
    } }) : null,
    Q.loading ? h('span.row', { style: { gap: '6px' } }, icon('loader', 'spin'), 'atualizando…') : null) : null;

  const body = h(`div.page.wide.dl-search-page${Q.loading && d ? '.loading' : ''}`,
    filters,
    failing.map((s) => banner(s.soft ? 'info' : 'warn', s.soft ? `${s.name}: só a primeira página agora` : `${s.name} não respondeu`, s.error, s.soft ? null : button('Tentar de novo', { size: 'small', onClick: () => load({ fresh: true }) }))),
    Q.error && d ? banner('error', 'Não consegui atualizar', Q.error) : null,
    line, content, visible.length ? pagerEl() : null);

  // Rodapé: o que está marcado (vale entre páginas) e o botão de baixar
  const picked = [...Q.picked.values()];
  const bytes = picked.reduce((n, r) => n + (r.size || 0), 0);
  const ownedN = picked.filter((r) => r.owned).length;
  const free = S.dlStatus?.freeSpace;
  const noRoom = free != null && bytes > free;
  // A barra existe sempre: o destino fica à vista antes de marcar, colado ao botão de baixar
  const foot = h('div.a-foot.dl-foot',
    picked.length ? [
      h('b', plural(picked.length, 'selecionado', 'selecionados')),
      h('span.small.muted', [formatBytes(bytes), ownedN ? `${ownedN} já no acervo` : '', free != null ? `livre no servidor: ${formatBytes(free)}` : ''].filter(Boolean).join(' · ')),
      noRoom ? h('span.badge.err', icon('alert'), 'Não cabe no servidor') : null,
      button('Limpar', { size: 'small', kind: 'ghost', onClick: () => { Q.picked.clear(); repaint({ keepTop: true }); } }),
    ] : h('span.small.muted', 'Clique nas capas para marcar o que quer baixar.'),
    h('span.spacer'),
    targetPicker(),
    busyButton(picked.length ? `Baixar ${plural(picked.length, 'selecionado', 'selecionados')}` : 'Baixar', { kind: 'primary', iconName: 'download', disabled: noRoom || !picked.length }, () => grab(picked)));

  return { chips: [kindTabs], actions, body, foot };
}

/** Esc fecha a ficha; "/" leva ao campo de busca. */
export function searchKey(e) {
  if (e.key === 'Escape' && Q.open) { closeDetails(); return true; }
  return false;
}
