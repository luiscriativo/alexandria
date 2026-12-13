// Séries: o lugar de arrumar as séries do acervo. Em cima, o que precisa de atenção, contado
// (nomes escritos de dois jeitos, números faltando, gênero no lugar da série, sem descrição).
// No meio, a lista com busca. À direita, a ficha da série: o nome (mudar renomeia em todas as
// obras), as obras em ordem com os números que faltam, a descrição que aparece no leitor e as
// ações de juntar ou desfazer. Tudo que mexe em várias obras pergunta antes e oferece Desfazer.
import { h, icon, button, busyButton, toast, lazyFill, emptyState, confirmDialog, modal } from './shared/ui.js';
import { plural } from './shared/format.js';
import { coverEl } from './shared/widgets.js';
import { KIND_LABEL, displayTitle, numberLabel } from './shared/catalog-view.js';
import { analyzeSeries, fold } from './shared/series-tools.js';
import { S, api, go, works, imageUrl } from './state.js';

const V = S.seriesView = S.seriesView || { query: '', filter: '', single: false, sort: 'name', open: null };
const SORTS = { name: 'Nome (A–Z)', count: 'Mais obras', recent: 'Mais recentes' };
const FILTERS = [['similar', 'nome escrito de dois jeitos', 'nomes escritos de dois jeitos'], ['missing', 'com números faltando', 'com números faltando'], ['genre', 'parece gênero, não série', 'parecem gênero, não série'], ['noDescription', 'sem descrição', 'sem descrição']];

let repaint = () => {};
export function setSeriesRepaint(fn) { repaint = fn; }

// O que você disse que está certo ("é uma série mesmo", "são séries diferentes") fica guardado neste computador
const stored = (k) => { try { return new Set(JSON.parse(localStorage.getItem(k) || '[]')); } catch { return new Set(); } };
const store = (k, set) => { try { localStorage.setItem(k, JSON.stringify([...set].slice(-2000))); } catch { /* vale só nesta sessão */ } };
const keep = stored('admin-series-sao-series');
const different = stored('admin-series-diferentes');
const pairKey = (a, b) => [a, b].sort().join('|');

let cache = null; // a análise do catálogo atual (refeita quando o catálogo ou as suas marcações mudam)
let cacheFor = null;
function analysis() {
  if (cache && cacheFor === S.catalog) return cache;
  const genres = [...new Set(works().map((w) => w.category).filter(Boolean))];
  cache = analyzeSeries(works(), S.catalog?.series || [], { genres, keepAsSeries: keep, different });
  cacheFor = S.catalog;
  return cache;
}
const reanalyze = () => { cache = null; };
const current = () => analysis().list.find((s) => s.key === V.open) || null;
const infoOf = (name) => (S.catalog?.series || []).find((s) => fold(s.name) === fold(name)) || null;

export const seriesPanelOpen = () => !!current();
export const seriesPanelKey = () => { const s = current(); return s ? `${s.key}|${s.name}|${s.count}|${s.names.length}|${s.similar.map((x) => x.name).join(',')}|${s.missing.join(',')}|${s.genreLike}|${infoOf(s.name)?.description || ''}` : ''; };

const warnsOf = (s) => [
  s.variants ? `escrita de ${s.names.length} jeitos` : '',
  ...s.similar.map((o) => `nome parecido: ${o.name}`),
  s.missing.length ? (s.missing.length === 1 ? `falta o ${s.missing[0]}` : `faltam ${s.missing.length} números`) : '',
  s.genreLike ? 'parece gênero' : '',
].filter(Boolean);

// ── Mudanças em várias obras: sempre com a contagem, o "de → para" e Desfazer ──

async function apply(ids, patch) {
  const r = await api.work.bulk(ids, patch);
  if (r?.error) { toast('error', r.error); return false; }
  return true;
}

/** Devolve uma função que desfaz: cada obra volta para a série (e o gênero) que tinha. */
function snapshot(list, fields = ['series']) {
  const before = list.map((w) => ({ id: w.id, ...Object.fromEntries(fields.map((f) => [f, w[f] || ''])) }));
  return async () => {
    const groups = new Map();
    for (const b of before) { const k = JSON.stringify(fields.map((f) => b[f])); if (!groups.has(k)) groups.set(k, { patch: Object.fromEntries(fields.map((f) => [f, b[f]])), ids: [] }); groups.get(k).ids.push(b.id); }
    for (const g of groups.values()) if (!(await apply(g.ids, g.patch))) return;
    toast('success', 'Desfeito: as obras voltaram para como estavam.');
  };
}

/** A descrição acompanha a série quando o nome muda. */
async function moveInfo(from, to) {
  const a = infoOf(from);
  if (!a || fold(from) === fold(to)) return;
  const b = infoOf(to);
  if (!b?.description) await api.series.setInfo(to, { description: a.description, publisher: b?.publisher || a.publisher });
  await api.series.setInfo(from, { description: '', publisher: '' });
}

async function rename(s, raw) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!name || name === s.name && !s.variants) return false;
  const target = analysis().list.find((o) => o.key === fold(name) && o.key !== s.key);
  const ok = await confirmDialog({
    title: target ? 'Juntar com a série que já existe?' : 'Renomear a série?', confirmLabel: target ? `Juntar as ${s.count}` : `Renomear nas ${s.count}`,
    message: target ? `"${name}" já existe, com ${plural(target.count, 'obra', 'obras')}. ${s.count === 1 ? 'A obra' : `As ${s.count} obras`} de "${s.name}" ${s.count === 1 ? 'passa' : 'passam'} para ela.` : `${plural(s.count, 'obra muda', 'obras mudam')} de "${s.name}" para "${name}".`,
  });
  if (!ok) return false;
  const undo = snapshot(s.works);
  if (!(await apply(s.works.map((w) => w.id), { series: target ? target.name : name }))) return false;
  await moveInfo(s.name, target ? target.name : name);
  V.open = fold(target ? target.name : name);
  toast('success', target ? `Juntado: ${plural(s.count, 'obra passou', 'obras passaram')} para "${target.name}".` : `Série renomeada em ${plural(s.count, 'obra', 'obras')}.`, { action: { label: 'Desfazer', run: undo }, timeout: 12000 });
  return true;
}

/** As obras de `from` passam a ser da série `into`. */
async function merge(from, into) {
  const list = analysis().list.find((o) => o.key === fold(from.name))?.works || from.works;
  const ok = await confirmDialog({ title: 'Juntar as duas séries?', confirmLabel: `Juntar as ${list.length}`, message: `${plural(list.length, 'obra muda', 'obras mudam')} de "${from.name}" para "${into.name}".\n\n"${into.name}" fica com ${plural(list.length + into.count, 'obra', 'obras')}.` });
  if (!ok) return;
  const undo = snapshot(list);
  if (!(await apply(list.map((w) => w.id), { series: into.name }))) return;
  await moveInfo(from.name, into.name);
  V.open = into.key;
  toast('success', `Juntado: ${plural(list.length, 'obra passou', 'obras passaram')} para "${into.name}".`, { action: { label: 'Desfazer', run: undo }, timeout: 12000 });
}

/** Escolher com qual série juntar (busca pelo nome). */
async function mergePick(s) {
  const others = analysis().list.filter((o) => o.key !== s.key).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  const input = h('input.input', { type: 'search', placeholder: 'Nome da outra série', list: 'sr-outras', autofocus: true, style: { width: '100%' } });
  const hint = h('div.small.muted', `As ${plural(s.count, 'obra', 'obras')} de "${s.name}" passam para a série que você escolher.`);
  const answer = await modal({
    title: `Juntar "${s.name}" com…`, iconName: 'layers',
    body: h('div.col', { style: { gap: '10px' } }, input, h('datalist', { id: 'sr-outras' }, others.slice(0, 3000).map((o) => h('option', { value: o.name }, `${o.count} obras`))), hint),
    actions: [{ label: 'Juntar', kind: 'primary', value: 'ok' }, { label: 'Cancelar', value: null }],
  });
  if (answer !== 'ok') return;
  const into = others.find((o) => o.key === fold(input.value));
  if (!into) { toast('warn', 'Não achei uma série com esse nome. Escolha uma da lista.'); return; }
  await merge(s, into);
}

/** Não é série: o campo Série fica vazio nas obras; se for um gênero, o nome vai para o Gênero de quem não tem. */
async function notSeries(s, { asGenre }) {
  const empty = s.works.filter((w) => !w.category);
  const ok = await confirmDialog({
    title: asGenre ? `Passar "${s.name}" para o gênero?` : 'Tirar a série destas obras?', danger: !asGenre, confirmLabel: asGenre ? `Passar nas ${s.count}` : `Tirar das ${s.count}`,
    message: asGenre
      ? `${plural(s.count, 'obra deixa', 'obras deixam')} de ter "${s.name}" como série.\n${empty.length ? `${plural(empty.length, 'ganha', 'ganham')} "${s.name}" no campo Gênero` : 'Nenhuma muda de gênero'}${s.count - empty.length ? `; ${plural(s.count - empty.length, 'já tem um gênero e fica', 'já têm um gênero e ficam')} com o seu` : ''}.`
      : `${plural(s.count, 'obra fica', 'obras ficam')} sem série (o campo Série é esvaziado). As obras continuam no acervo.`,
  });
  if (!ok) return;
  const undo = snapshot(s.works, ['series', 'category']);
  if (asGenre && empty.length && !(await apply(empty.map((w) => w.id), { category: s.name }))) return;
  if (!(await apply(s.works.map((w) => w.id), { series: '' }))) return;
  await api.series.setInfo(s.name, { description: '', publisher: '' });
  V.open = null;
  toast('success', asGenre ? `"${s.name}" virou gênero de ${plural(empty.length, 'obra', 'obras')} e saiu do campo Série de ${s.count}.` : `${plural(s.count, 'obra ficou', 'obras ficaram')} sem série.`, { action: { label: 'Desfazer', run: undo }, timeout: 12000 });
}

// ── Ficha da série (painel da direita) ───────────────────────────────────

const openWork = (id) => { S.selected = id; go('library'); };
const seeAll = (s) => { S.query = s.name; S.filters.kind = ''; S.filters.status = ''; S.filters.sort = 'series'; go('library'); };

function worksInOrder(s) {
  const numbered = s.works.filter((w) => /^\d{1,4}$/.test(String(w.number || '').trim()));
  // Sem numeração de verdade: os títulos
  if (numbered.length < Math.max(1, s.works.length / 2)) {
    return h('div.col', { style: { gap: '4px' } }, s.works.slice(0, 12).map((w) => h('button.sr-work', { type: 'button', title: 'Abrir a ficha desta obra no Acervo', onclick: () => openWork(w.id) }, h('span.mono.faint', numberLabel(w) || '·'), h('span.ellipsis', displayTitle(w)))), s.works.length > 12 ? h('div.small.faint', `… e mais ${s.works.length - 12}`) : null);
  }
  const byNum = new Map(numbered.map((w) => [Number(w.number), w]));
  const all = [...new Set([...byNum.keys(), ...s.missing])].sort((a, b) => a - b);
  const rest = s.works.filter((w) => !numbered.includes(w));
  return h('div.col', { style: { gap: '8px' } },
    h('div.sr-nums', all.slice(0, 120).map((n) => (byNum.has(n)
      ? h('button.sr-num', { type: 'button', title: `${displayTitle(byNum.get(n))}\nAbrir a ficha no Acervo`, onclick: () => openWork(byNum.get(n).id) }, String(n))
      : h('span.sr-num.miss', { title: `Falta o número ${n}` }, String(n))))),
    s.missing.length ? h('div.small.sr-warn', icon('alert'), s.missing.length === 1 ? `Falta o número ${s.missing[0]}` : `Faltam os números ${s.missing.slice(0, 12).join(', ')}${s.missing.length > 12 ? ` e mais ${s.missing.length - 12}` : ''}`) : null,
    rest.length ? h('div.small.faint', `${plural(rest.length, 'obra sem número', 'obras sem número')}: ${rest.slice(0, 4).map(displayTitle).join(' · ')}${rest.length > 4 ? '…' : ''}`) : null);
}

export function seriesInspector() {
  const s = current();
  if (!s) return h('div.panel-body', h('div.empty-insp', icon('layers'), h('div.label', 'Nenhuma série aberta')));
  const info = infoOf(s.name) || {};
  const sec = (title, ...kids) => h('div.insp-section', h('div.label', title), ...kids);
  const name = h('input.input.sr-name', { type: 'text', value: s.name, 'aria-label': 'Nome da série', spellcheck: false });
  const commit = async () => { if (name.value.replace(/\s+/g, ' ').trim() === s.name) return; if (!(await rename(s, name.value))) name.value = s.name; };
  name.addEventListener('change', commit);
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); else if (e.key === 'Escape') { name.value = s.name; name.blur(); e.stopPropagation(); } });
  const desc = h('textarea.input', { rows: 4, placeholder: 'Um parágrafo sobre a série. Aparece na página dela no Alexandria (leitor).' }, info.description || '');
  desc.addEventListener('change', async () => { const r = await api.series.setInfo(s.name, { description: desc.value, publisher: info.publisher || '' }); if (r?.error) toast('error', r.error); else { reanalyze(); toast('success', desc.value.trim() ? 'Descrição salva.' : 'Descrição apagada.'); repaint({ keepTop: true }); } });
  const first = s.works.find((w) => w.cover) || s.works[0];

  const alerts = [];
  if (s.variants) {
    alerts.push(h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', `O nome está escrito de ${s.names.length} jeitos nas obras`), h('div.text', s.names.map((n) => `"${n.name}" (${n.count})`).join(' · '))),
      busyButton(`Padronizar para "${s.name}"`, { size: 'small', kind: 'primary' }, () => rename(s, s.name))));
  }
  for (const o of s.similar) {
    const other = analysis().list.find((x) => x.name === o.name);
    alerts.push(h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', `Existe "${o.name}", com ${plural(o.count, 'obra', 'obras')}`), h('div.text', 'Parece a mesma série escrita de outro jeito.')),
      h('div.col', { style: { gap: '6px', alignItems: 'stretch' } },
        other ? busyButton(`Juntar: ${o.count === 1 ? 'a obra passa' : `as ${o.count} passam`} para "${s.name}"`, { size: 'small', kind: 'primary' }, () => merge(other, s)) : null,
        other ? button('São séries diferentes', { size: 'small', kind: 'ghost', onClick: () => { different.add(pairKey(s.key, other.key)); store('admin-series-diferentes', different); reanalyze(); repaint({ keepTop: true }); } }) : null)));
  }
  if (s.genreLike) {
    alerts.push(h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', 'Isto parece um gênero, não uma série'), h('div.text', `São ${plural(s.count, 'obra', 'obras')} de ${plural(s.authors, 'autor', 'autores diferentes')}. O nome costuma vir assim de dentro dos arquivos.`)),
      h('div.col', { style: { gap: '6px', alignItems: 'stretch' } },
        busyButton(`Passar "${s.name}" para o gênero`, { size: 'small', kind: 'primary' }, () => notSeries(s, { asGenre: true })),
        button('É uma série mesmo', { size: 'small', kind: 'ghost', onClick: () => { keep.add(s.key); store('admin-series-sao-series', keep); reanalyze(); repaint({ keepTop: true }); } }))));
  }

  return h('div.panel-body.sr-ficha',
    h('div.row', h('span.label', 'Ficha da série'), h('span.spacer'), button('', { size: 'small', kind: 'ghost', iconName: 'x', title: 'Fechar (Esc)', onClick: () => { V.open = null; repaint({ keepTop: true }); } })),
    h('div.sr-top', coverEl(first, imageUrl(first?.cover), { label: false, lazy: false }),
      h('div', { style: { minWidth: 0 } }, name,
        h('div.small.muted', { style: { marginTop: '6px' } }, [plural(s.count, 'obra', 'obras'), KIND_LABEL[s.kind], s.years ? (s.years[0] === s.years[1] ? s.years[0] : `${s.years[0]}–${s.years[1]}`) : ''].filter(Boolean).join(' · ')),
        h('div.small.faint', { style: { marginTop: '4px' } }, 'Mudar o nome aqui renomeia a série em todas as obras dela.'))),
    alerts,
    sec('As obras, em ordem', worksInOrder(s),
      h('div.row.wrap', { style: { gap: '6px' } },
        button(`Ver ${s.count === 1 ? 'a obra' : `as ${s.count}`} no Acervo`, { size: 'small', iconName: 'arrow-right', onClick: () => seeAll(s) }),
        s.missing.length && S.dlStatus?.configured?.prowlarr ? button('Procurar os que faltam em Buscar', { size: 'small', kind: 'ghost', iconName: 'search', onClick: () => { if (S.search) Object.assign(S.search, { query: s.name, page: 1, sort: '', open: null, data: null }); go('search'); } }) : null)),
    sec('Descrição (aparece no leitor)', desc),
    sec('Arrumar',
      h('div.row.wrap', { style: { gap: '6px' } },
        button('Juntar com outra série…', { size: 'small', iconName: 'layers', onClick: () => mergePick(s) }),
        button('Não é uma série…', { size: 'small', kind: 'ghost danger', onClick: () => notSeries(s, { asGenre: false }) }))));
}

// ── Tela ─────────────────────────────────────────────────────────────────

function rowEl(s) {
  const warns = warnsOf(s);
  const first = s.works.find((w) => w.cover) || s.works[0];
  return h(`div.sr-row${V.open === s.key ? '.sel' : ''}`, { tabindex: 0, dataset: { serie: s.key }, title: 'Abrir a ficha da série', onclick: () => { V.open = V.open === s.key ? null : s.key; repaint({ keepTop: true }); }, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } } },
    h('div.sr-cover', coverEl(first, imageUrl(first?.cover), { label: false })),
    h('div', { style: { minWidth: 0 } }, h('div.sr-title.ellipsis', s.name), h('div.small.muted.ellipsis', [KIND_LABEL[s.kind], s.years ? (s.years[0] === s.years[1] ? s.years[0] : `${s.years[0]}–${s.years[1]}`) : ''].filter(Boolean).join(' · '))),
    h('span.mono.small', plural(s.count, 'obra', 'obras')),
    h('span.small.faint', s.described ? 'com descrição' : 'sem descrição'),
    h('span.small.sr-warn.ellipsis', { title: warns.join('\n') }, warns.length ? [icon('alert'), warns[0], warns.length > 1 ? ` +${warns.length - 1}` : ''] : null));
}

export function seriesView() {
  const { list: all, counts } = analysis();
  const search = h('input.input', { type: 'search', placeholder: 'Buscar série', value: V.query, 'aria-label': 'Buscar série' });
  let t = null;
  search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { V.query = search.value; repaint({ keepTop: false }); }, 250); });
  const sort = h('select.facet', { 'aria-label': 'Ordenar', onchange: (e) => { V.sort = e.target.value; repaint(); } }, Object.entries(SORTS).map(([v, label]) => h('option', { value: v, selected: V.sort === v }, label)));
  const single = h('label.row.small.sr-single', { title: 'Séries com uma obra só costumam ser livros avulsos que vieram com o campo Série preenchido' },
    h('input.check', { type: 'checkbox', checked: V.single, onchange: (e) => { V.single = e.target.checked; repaint(); } }), `Mostrar as ${counts.single} de uma obra só`);
  const actions = [h('div.input-wrap.search.sr-search', icon('search'), search), single, sort];
  const chips = [h('span.chip', plural(all.length, 'série', 'séries'))];
  if (!all.length) return { chips, body: h('div.page', emptyState('layers', 'Nenhuma obra com série ainda', 'As séries vêm do campo "Série" das obras. Quando uma obra tiver esse campo preenchido, a série aparece aqui.')) };

  const q = fold(V.query);
  const match = { similar: (s) => s.variants || s.similar.length, missing: (s) => s.missing.length, genre: (s) => s.genreLike, noDescription: (s) => !s.described }[V.filter];
  // Com um filtro de pendência ou uma busca, as de uma obra só entram: o que se procura pode estar nelas
  let list = all.filter((s) => (!q || fold(s.name).includes(q)) && (!match || match(s)) && (V.single || s.count > 1 || !!q || (match && V.filter !== 'noDescription') || s.key === V.open));
  const by = { name: (a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }), count: (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'), recent: (a, b) => b.lastAdded - a.lastAdded }[V.sort] || (() => 0);
  list = list.sort(by);

  const pend = h('div.sr-pends', FILTERS.filter(([k]) => counts[k] > 0).map(([k, one, many]) => h(`button.sr-pend${V.filter === k ? '.on' : ''}${k === 'noDescription' ? '.quiet' : ''}`, { 'aria-pressed': String(V.filter === k), title: V.filter === k ? 'Clique para ver todas de novo' : 'Clique para ver só estas', onclick: () => { V.filter = V.filter === k ? '' : k; repaint(); } },
    h('b', counts[k].toLocaleString('pt-BR')), h('span', counts[k] === 1 ? one : many))));
  const rows = h('div.sr-list');
  if (list.length) lazyFill(rows, list, rowEl, { batch: 80, scrollRoot: '.a-scroll' });
  const hidden = all.length - list.length;
  const body = h('div.page.wide.sr-page', pend,
    h('div.small.faint', `${plural(list.length, 'série', 'séries')}${V.filter ? ` · ${FILTERS.find(([k]) => k === V.filter)[2]}` : ''}${q ? ` com "${V.query}"` : ''}${!V.single && !q && !V.filter && hidden ? ` · ${hidden} de uma obra só fora da lista` : ''}`),
    list.length ? h('div.panel', rows) : emptyState('layers', V.filter ? 'Nada pendente aqui' : 'Nenhuma série com esse nome', V.filter ? 'Nenhuma série está nessa situação agora.' : 'Tente outra palavra, ou marque "Mostrar as de uma obra só".', button('Ver todas', { onClick: () => { V.filter = ''; V.query = ''; repaint(); } })));
  return { chips, actions, body };
}

/** Esc fecha a ficha. */
export function seriesKey(e) {
  if (e.key === 'Escape' && V.open) { V.open = null; repaint({ keepTop: true }); return true; }
  return false;
}
