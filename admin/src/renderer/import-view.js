// Importar: escolher arquivos/pastas. O que não depende de uma decisão vai direto para o
// catálogo e para a fila de envio; na lista fica só o que espera você (repetida para escolher,
// arquivo com erro, grande demais). A lista fica à esquerda; a ficha da obra escolhida, à direita.
// Sem o canal aberto nada é enviado sozinho: a lista aparece inteira, com o botão de enviar.
import { h, clear, icon, button, busyButton, toast, modal, confirmDialog, lazyFill, countdown } from './shared/ui.js';
import { formatBytes, plural } from './shared/format.js';
import { coverEl } from './shared/widgets.js';
import { displayTitle, numberLabel, KIND_LABEL } from './shared/catalog-view.js';
import { S, api, go, fileUrl, imageUrl, filesFromDrop, workById, LANGS, FORMAT_NAME, isPremium, fileLimit, limitLabel } from './state.js';
import { metaForm, lookupPanel, lookupPatch } from './form.js';
import { chooseCover, fromFileOptions } from './shared/cover-picker.js';

let repaint = () => {};
export function setImportRepaint(fn) { repaint = fn; }

const allDrafts = () => S.imp?.drafts || [];
/** O que aparece na lista: com o envio direto ligado, só o que espera uma decisão. */
const drafts = () => (S.imp?.auto ? allDrafts().filter((d) => d.needs) : allDrafts());
/** Obras lidas que estão a caminho da fila de envio (não aparecem na lista). */
const onTheWay = () => (S.imp?.auto ? allDrafts().length - drafts().length : 0);
export const importPending = () => drafts().length;
const draftById = (id) => drafts().find((d) => d.id === id) || null;
const asWork = (d) => ({ ...d.meta, format: d.format, id: d.id });
const checkedIds = () => drafts().filter((d) => S.impChecked.has(d.id)).map((d) => d.id);
const tooBig = (d) => !d.pack && d.size > fileLimit();
const readyOf = (list) => list.filter((d) => !d.error && !tooBig(d));

function setState(st) {
  if (st === undefined) return;
  S.imp = st;
  if (!st?.scan) S.impProgress = null;
  for (const id of [...S.impChecked]) if (!draftById(id)) S.impChecked.delete(id);
  if (S.impSelected && !draftById(S.impSelected)) S.impSelected = drafts()[0]?.id || null;
  if (!S.impSelected && drafts().length) S.impSelected = drafts()[0].id;
}

export function onImportState(st) { setState(st); repaint(); }

export async function addPaths(paths) {
  if (!paths?.length) return;
  go('import');
  const r = await api.importer.add(paths);
  if (r?.error) toast('error', r.error);
  else if (r?.state) { setState(r.state); repaint(); }
}

export async function pickFiles() { addPaths(await api.importer.pickFiles()); }
export async function pickFolder() { addPaths(await api.importer.pickFolder()); }

/** Resultado de uma chamada: guarda o estado novo e redesenha (paint: false só guarda). */
async function apply(promise, { paint = true } = {}) {
  const r = await promise;
  if (r?.error) { toast('error', r.error); return r; }
  if (r?.state !== undefined) { setState(r.state); if (paint) repaint(); }
  return r;
}

// ── Lista ────────────────────────────────────────────────────────────────

function statusOf(d) {
  if (d.error) return h('span.badge.err', { title: d.error }, icon('alert'), 'erro');
  if (d.sendError) return h('span.badge.err', { title: d.sendError }, icon('alert'), 'não enviou');
  if (tooBig(d)) return h('span.badge.err', { title: `O Telegram aceita ${limitLabel()}.${isPremium() ? '' : ' Com o Telegram Premium o limite sobe para 4 GB.'}` }, icon('alert'), 'grande demais');
  if (d.duplicateOf) return dupBadge(d);
  if (extrasOf(d).length) return h('span.badge.ok', { title: `Arquivo principal; vai junto: ${extrasOf(d).map((x) => fmtName(x.format)).join(', ')}` }, icon('check'), 'principal');
  if (!d.cover) return h('span.badge.outline', 'sem capa');
  return h('span.badge.outline', 'pronta');
}

// ── Obras repetidas ──────────────────────────────────────────────────────

const fmtName = (f) => FORMAT_NAME[f] || String(f || '?').toUpperCase();
const where = (m) => (m.workId ? 'no acervo' : 'na lista');

/** Selo da lista: o que vai acontecer com a obra repetida. */
function dupBadge(d) {
  const m = d.duplicateOf;
  const tip = `Parece com "${m.title}", que já está ${where(m)}.`;
  if (m.action === 'ask') return h('span.badge.warn', { title: `${tip} Mesmo formato, outro arquivo: escolha qual deixar.` }, icon('alert'), 'escolher versão');
  if (m.action === 'skip') return h('span.badge.outline', { title: `${tip} É o mesmo arquivo: fica de fora do envio.` }, m.workId ? 'já no acervo' : 'já na lista');
  if (m.promote) return h('span.badge.ok', { title: `${tip} Vira o arquivo principal; o que está lá vira opção de download.` }, icon('check'), 'novo principal');
  if (m.action === 'alternate') return h('span.badge.info', { title: `${tip} Vai como mais uma opção de download (${fmtName(d.format)}).` }, icon('plus'), `formato ${fmtName(d.format)}`);
  if (m.action === 'replace') return h('span.badge.info', { title: `${tip} Este arquivo substitui o que está lá.` }, icon('refresh'), 'troca o arquivo');
  return h('span.badge.outline', { title: `${tip} Vai como obra separada.` }, 'obra separada');
}

const resolve = (id, resolution) => apply(api.importer.resolve(id, resolution));

/** Aviso na ficha, com as opções. */
function dupPanel(d) {
  const m = d.duplicateOf;
  const t = `"${m.title}"`;
  const ex = m.existing || {};
  const panel = (kind, title, text, ...actions) => h(`div.banner.${kind}.dup-banner`, icon(kind === 'warn' ? 'alert' : 'copy'),
    h('div.grow', h('div.title', title), h('div.text', text), actions.length ? h('div.row.wrap', { style: { gap: '6px', marginTop: '8px' } }, actions) : null));
  const small = (label, onClick, kind = '') => button(label, { size: 'small', kind, onClick });
  if (m.type === 'same') {
    return m.action === 'skip'
      ? panel('info', `O mesmo arquivo já está ${where(m)}`, `É idêntico ao de ${t}. Fica de fora do envio.`, small('Enviar mesmo assim', () => resolve(d.id, 'new'), 'ghost'))
      : panel('info', 'Vai de novo, como obra separada', `O arquivo é idêntico ao de ${t}.`, small('Deixar de fora', () => resolve(d.id, 'skip')));
  }
  if (m.type === 'version') {
    const sizes = `${fmtName(d.format)} de ${formatBytes(ex.size)} ${where(m)} × ${formatBytes(d.size)} aqui`;
    if (m.action === 'ask') return panel('warn', 'Obra repetida: qual arquivo deixar?', `${t} já está ${where(m)} no mesmo formato, com outro arquivo (${sizes}).`, button('Comparar e escolher', { size: 'small', kind: 'primary', iconName: 'layers', onClick: () => chooseVersion(d) }));
    const what = m.action === 'replace' ? `Este arquivo substitui o de ${t}; o antigo sai do canal quando o novo chegar.` : `Vai como obra separada, além de ${t}.`;
    return panel('info', m.action === 'replace' ? 'Fica este arquivo' : 'As duas versões ficam', `${what} (${sizes})`, small('Mudar a escolha', () => chooseVersion(d), 'ghost'));
  }
  // Outro formato
  const separate = small('Cadastrar como obra separada', () => resolve(d.id, 'new'), 'ghost');
  if (m.promote) {
    return panel('info', `Vai ser o arquivo principal de ${t}`, `O Alexandria passa a abrir este ${fmtName(d.format)} para ler; o ${fmtName(ex.format)} que está no acervo continua como opção de download.`,
      small('Deixar como formato extra', () => resolve(d.id, 'alternate')), separate);
  }
  return m.action === 'alternate'
    ? panel('info', `Outro formato de ${t}`, `A obra ${m.workId ? 'já está no acervo' : 'vai'} em ${fmtName(ex.format)}, que é o arquivo principal (o que o Alexandria abre para ler). Este ${fmtName(d.format)} não cria outra obra: entra nela como mais uma opção de download.`,
      small('Usar este como principal', () => resolve(d.id, 'primary')), separate)
    : panel('info', 'Vai como obra separada', `${t} já está ${where(m)} em ${fmtName(ex.format)}.`, small(`Juntar como formato ${fmtName(d.format)}`, () => resolve(d.id, 'alternate')));
}

/** Os outros formatos da lista que vão junto com esta obra (ela é a principal). */
const extrasOf = (d) => drafts().filter((x) => x.duplicateOf?.draftId === d.id && x.duplicateOf.type === 'format' && x.duplicateOf.action === 'alternate');

function mainPanel(d, extras) {
  return h('div.banner.ok.dup-banner', icon('check-circle'),
    h('div.grow', h('div.title', 'Arquivo principal'),
      h('div.text', `É o ${fmtName(d.format)} que o Alexandria abre para ler. ${extras.map((x) => fmtName(x.format)).join(' e ')} da lista ${extras.length === 1 ? 'vai' : 'vão'} junto como opção de download.`),
      h('div.row.wrap', { style: { gap: '6px', marginTop: '8px' } }, extras.map((x) => button(`Usar o ${fmtName(x.format)} como principal`, { size: 'small', onClick: () => resolve(x.id, 'primary') })))));
}

/** Um lado da comparação. */
function versionCard({ label, w, coverUrl, format, size, pages, name, other, note }) {
  const diff = other != null && size && other && size !== other ? (size > other ? `${formatBytes(size - other)} maior` : `${formatBytes(other - size)} menor`) : size === other ? 'mesmo tamanho' : '';
  return h('div.dup-card',
    h('div.label', label),
    h('div.dup-cover', coverEl(w, coverUrl, { lazy: false, label: false })),
    h('div.dup-size', formatBytes(size), diff ? h(`span.badge.${size > other ? 'ok' : 'outline'}`, diff) : null),
    h('div.kv-lines',
      h('div.row', icon('info'), [fmtName(format), pages ? `${pages} páginas` : ''].filter(Boolean).join(' · ')),
      h('div.row', icon('file'), h('span.ellipsis.grow', { title: name }, name || '—')),
      note ? h('div.row.faint', icon('clock'), note) : null));
}

/** Mesmo formato, outro arquivo: mostra os dois lado a lado e pergunta qual deixar. Devolve false se cancelar. */
async function chooseVersion(d) {
  const m = d.duplicateOf;
  const ex = m.existing || {};
  const w = asWork(d);
  const inCatalog = !!m.workId;
  const oldWork = inCatalog ? (S.catalog?.works || []).find((x) => x.id === m.workId) : null;
  // Em destaque, o maior (costuma ser o scan melhor)
  const keepOld = (ex.size || 0) > (d.size || 0);
  const v = await modal({
    title: 'Obra repetida: qual arquivo deixar?', iconName: 'copy', wide: true,
    body: h('div.col', { style: { gap: '14px' } },
      h('p.muted', `"${m.title}" já está ${where(m)} em ${fmtName(ex.format)}, mas os arquivos são diferentes. Escolha qual fica — o maior costuma ser o scan de melhor qualidade.`),
      h('div.dup-compare',
        versionCard({ label: inCatalog ? 'No acervo' : 'Na lista', w: oldWork || w, coverUrl: inCatalog ? imageUrl(m.coverRef) : fileUrl(m.coverFile), format: ex.format, size: ex.size, pages: ex.pages, name: ex.name, other: d.size, note: oldWork?.addedAt ? `Cadastrada em ${new Date(oldWork.addedAt).toLocaleDateString('pt-BR')}` : null }),
        h('div.dup-vs', 'ou'),
        versionCard({ label: 'Novo arquivo', w, coverUrl: fileUrl(d.cover?.file), format: d.format, size: d.size, pages: d.pages, name: d.name, other: ex.size, note: null }))),
    actions: [
      { label: 'Manter as duas', value: 'new', kind: 'ghost' },
      { label: inCatalog ? 'Deixar o do acervo' : 'Deixar o primeiro', value: 'keep', kind: keepOld ? 'primary' : '', autofocus: keepOld },
      { label: 'Deixar o novo', value: 'replace', kind: keepOld ? '' : 'primary', autofocus: !keepOld },
    ],
  });
  if (!v) return false;
  await resolve(d.id, v);
  if (v === 'keep') toast('info', `"${d.name}" saiu da lista: fica o arquivo que já estava ${where(m)}.`);
  return true;
}

// A lista é redesenhada a cada arquivo lido. Linha que não mudou volta como estava (sem piscar
// a capa nem refazer centenas de linhas), e só as primeiras são desenhadas: o resto, ao rolar.
let rowsShown = 0;
const rowSig = (d) => `${JSON.stringify(d)}|${S.impChecked.has(d.id) ? 'c' : ''}|${extrasOf(d).map((x) => x.format).join(',')}`;
function drawnRows() {
  const pool = new Map();
  document.querySelectorAll('.import-list .item[data-draft][data-sig]').forEach((el) => pool.set(`${el.dataset.draft}|${el.dataset.sig}`, el));
  return pool;
}
/** Texto curto que muda quando a linha muda (o texto inteiro seria grande demais para guardar em cada linha). */
function shortSig(text) { let a = 0; let b = 0; for (let i = 0; i < text.length; i++) { a = (a * 31 + text.charCodeAt(i)) | 0; b = (b * 131 + text.charCodeAt(i)) | 0; } return `${text.length}.${a}.${b}`; }

// ── Repetidas na lista: as duas capas e a sugestão, para aceitar sem abrir uma a uma ──

/** Repetida no mesmo formato, esperando a escolha de qual arquivo fica. */
const isAsk = (d) => d.duplicateOf?.type === 'version' && d.duplicateOf.action === 'ask';
/** As capas dos dois arquivos são bem diferentes? (comparadas pelo app em segundo plano; sem resposta ainda: não) */
const coversDiffer = (d) => !!d.coverMatch?.different;
/** O arquivo que já está no acervo não abre? (conferido pelo app em segundo plano; sem resposta ainda: não) */
const existingBroken = (d) => d.existingCheck?.ok === false;
/** O do acervo abre, mas tem lixo depois do fim (o app não consegue ler capa e dados de dentro dele); o novo já entra consertado. */
const existingJunk = (d) => !!d.existingCheck?.junk;
/**
 * A sugestão: capas bem diferentes → manter as duas (provavelmente são obras ou edições
 * diferentes); o do acervo não abre, ou tem lixo no final → fica o novo; senão, fica o arquivo maior, que costuma
 * ser o scan melhor.
 */
const suggestionOf = (d) => (coversDiffer(d) ? 'new' : existingBroken(d) || existingJunk(d) ? 'replace' : (d.duplicateOf.existing?.size || 0) > (d.size || 0) ? 'keep' : 'replace');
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
  const old = m.workId ? workById(m.workId) : null;
  const side = (label, work, url, keep) => h(`div${keep ? '.keep' : ''}`, h('div.item-cover', coverEl(work, url, { label: false })), h('div.cap', label));
  return h('div.item-pair',
    side(m.workId ? 'No acervo' : 'Na lista', old || asWork(d), m.workId ? imageUrl(m.coverRef) : fileUrl(m.coverFile), keepOld),
    h('div.dup-vs', 'ou'),
    side('Novo', asWork(d), fileUrl(d.cover?.file), keepNew));
}

/** Linha de uma repetida: capas, tamanhos, a sugestão e os dois cliques mais usados. */
function askRow(d) {
  const w = asWork(d);
  const m = d.duplicateOf;
  const ex = m.existing || {};
  const keepOld = suggestionOf(d) === 'keep';
  const on = S.impChecked.has(d.id);
  const check = h(`button.ck${on ? '.on' : ''}`, { title: 'Marcar', onclick: (e) => { e.stopPropagation(); if (on) S.impChecked.delete(d.id); else S.impChecked.add(d.id); repaint(); } }, on ? icon('check') : null);
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return h(`div.item${S.impSelected === d.id ? '.sel' : ''}`, { dataset: { draft: d.id, sig: shortSig(rowSig(d)) }, onclick: () => { S.impSelected = d.id; repaint(); } },
    check,
    coverPair(d),
    h('div.grow', { style: { minWidth: 0 } },
      h('div.item-title.ellipsis', displayTitle(w)),
      h('div.small.faint.ellipsis', { title: ex.name }, `${where(m) === 'no acervo' ? 'No acervo' : 'Na lista'}: ${formatBytes(ex.size)} · ${ex.name || '—'}`),
      h('div.small.faint.ellipsis', { title: d.path }, `Novo: ${formatBytes(d.size)} · ${d.name}`)),
    h('span.fmt', FORMAT_NAME[d.format] || '?'),
    h('div.item-ask-actions',
      h('span.badge.warn', { title: coversDiffer(d) ? 'As duas capas são bem diferentes: provavelmente são obras ou edições diferentes' : existingBroken(d) ? d.existingCheck.reason : existingJunk(d) ? 'O arquivo do acervo abre no leitor, mas sobrou lixo depois do fim dele (por isso o tamanho maior). O novo é o mesmo livro, já consertado.' : 'As capas são parecidas; o arquivo maior costuma ser o scan de melhor qualidade' }, suggestionText(d)),
      h('div.row', { style: { gap: '6px' } },
        button('Aceitar', { size: 'small', kind: 'primary', iconName: 'check', title: coversDiffer(d) ? 'Ficam as duas: o novo entra como obra separada' : keepOld ? 'Fica o arquivo que já estava; o novo sai da lista' : 'Fica o novo; ele substitui o que já estava', onClick: stop(() => resolve(d.id, suggestionOf(d))) }),
        button('Manter as duas', { size: 'small', kind: 'ghost', title: 'São obras diferentes (capas diferentes): o novo entra como obra separada', onClick: stop(() => resolve(d.id, 'new')) }),
        button('', { size: 'small', kind: 'ghost', iconName: 'layers', title: 'Comparar em tamanho grande', onClick: stop(() => chooseVersion(d)) }))));
}

/** Aceita de uma vez a sugestão de todas as repetidas (ou só das marcadas). */
async function acceptSuggestions(list) {
  const keep = list.filter((d) => suggestionOf(d) === 'keep').length;
  const both = list.filter((d) => suggestionOf(d) === 'new').length;
  const swap = list.length - keep - both;
  const lines = [
    keep ? `Em ${plural(keep, 'obra', 'obras')} fica o arquivo que já estava: o novo sai da lista (o arquivo no seu computador não é tocado).` : '',
    swap ? `Em ${plural(swap, 'obra', 'obras')} fica o arquivo novo: ele vai para a fila e substitui o que já estava no canal.` : '',
    both ? `Em ${plural(both, 'obra', 'obras')} as capas são bem diferentes: ficam as duas, e o novo entra como obra separada.` : '',
  ].filter(Boolean);
  if (!(await confirmDialog({ title: `Aceitar ${plural(list.length, 'sugestão', 'sugestões')}?`, message: h('div.col', { style: { gap: '8px' } }, lines.map((t) => h('p.muted', t)), h('p.small.faint', 'Antes de aceitar, use "Manter as duas" nas linhas em que as capas são de obras diferentes.')), confirmLabel: `Aceitar ${plural(list.length, 'sugestão', 'sugestões')}` }))) return;
  const r = await apply(api.importer.resolveMany(list.map((d) => [d.id, suggestionOf(d)])));
  if (r?.error) return;
  S.impChecked.clear();
  toast('success', `${plural(r.done, 'sugestão aceita', 'sugestões aceitas')}.${r.done < list.length ? ` ${plural(list.length - r.done, 'ficou', 'ficaram')} para você ver (mudaram com as escolhas anteriores).` : ''}`);
}

function row(d) {
  if (isAsk(d)) return askRow(d);
  const w = asWork(d);
  const check = h(`button.ck${S.impChecked.has(d.id) ? '.on' : ''}`, { title: 'Marcar', onclick: (e) => { e.stopPropagation(); if (S.impChecked.has(d.id)) S.impChecked.delete(d.id); else S.impChecked.add(d.id); repaint(); } }, S.impChecked.has(d.id) ? icon('check') : null);
  const sub = [d.meta.kind === 'book' ? (d.meta.authors || [])[0] : d.meta.publisher, d.meta.year, d.name].filter(Boolean).join(' · ');
  return h(`div.item${S.impSelected === d.id ? '.sel' : ''}${d.error ? '.failed' : ''}`, { dataset: { draft: d.id, sig: shortSig(rowSig(d)) }, onclick: () => { S.impSelected = d.id; repaint(); } },
    check,
    h('div.item-cover', coverEl(w, fileUrl(d.cover?.file), { label: false })),
    h('div.grow', { style: { minWidth: 0 } }, h('div.item-title.ellipsis', displayTitle(w)), h('div.small.faint.ellipsis', { title: d.path }, sub)),
    h('span.chip', KIND_LABEL[d.meta.kind] || '—'),
    h('span.fmt', FORMAT_NAME[d.format] || '?'),
    h('span.small.faint.mono', { style: { width: '64px', textAlign: 'right' } }, formatBytes(d.size)),
    h('div', { style: { width: '150px', display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '6px' } }, statusOf(d),
      // Com erro não há o que decidir: sai da lista com um clique (o arquivo original não é tocado)
      d.error ? button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Tirar da lista (o arquivo original não é tocado)', onClick: (e) => { e.stopPropagation(); apply(api.importer.remove([d.id])); } }) : null));
}

function scanStrip() {
  const sc = S.impProgress || S.imp?.scan;
  if (!sc) return null;
  const pct = sc.total ? Math.round((sc.done / sc.total) * 100) : 0;
  const way = onTheWay();
  const reading = (sc.done || 0) < (sc.total || 0);
  const title = sc.stage === 'scanning' ? (sc.found ? `Procurando obras… ${plural(sc.found, 'encontrada', 'encontradas')}` : 'Abrindo a pasta…')
    : reading ? `Analisando ${Math.min((sc.done || 0) + 1, sc.total || 1)} de ${sc.total}` : `Mandando para a fila de envio… ${plural(way, 'obra', 'obras')}`;
  const looking = sc.stage === 'scanning' ? `Lendo a lista de arquivos da pasta${sc.scanned ? ` · ${sc.scanned.toLocaleString('pt-BR')} itens vistos` : ''}. Em pasta de rede isso pode levar alguns segundos.` : '';
  return h('div.panel.pad.col.scan-strip', { style: { gap: '8px' } },
    h('div.row', icon('loader', 'spin'), h('b', title), h('span.small.muted.ellipsis.grow', sc.stage === 'scanning' ? looking : reading ? sc.current || '' : ''),
      way && reading ? h('span.small.faint', `${plural(way, 'obra', 'obras')} a caminho da fila de envio`) : null),
    sc.stage === 'analyzing' ? h('div.progress', h('div', { style: { width: `${pct}%` } })) : h('div.progress.indeterminate', h('div')));
}

/** Atualiza só a faixa de andamento (a contagem sobe enquanto a pasta é listada). */
export function paintScan() {
  const el = document.querySelector('.scan-strip');
  const nu = scanStrip();
  if (el && nu) el.replaceWith(nu);
}

/** Primeiros passos (aparece com a importação vazia). */
export function firstSteps() {
  const has = (S.catalog?.works || []).length > 0;
  const line = (done, text, sub, action) => h('div.check-line', h(`span.check-box${done ? '.on' : ''}`, done ? icon('check') : null),
    h('div.grow', h('div', text), sub ? h('div.small.faint', sub) : null), done ? null : action);
  return h('div.card.pad.steps-card',
    h('div.label', { style: { marginBottom: '6px' } }, 'Primeiros passos'),
    line(!!S.tg?.channel, 'Conectar o canal do acervo', S.tg?.channelTitle || null, button('Escolher', { size: 'small', onClick: () => go('settings', { section: 'telegram' }) })),
    line(has, 'Importar as primeiras obras', 'Arraste arquivos ou uma pasta para cá', null),
    line(!!S.settings?.setupExported, 'Gerar o arquivo para o Alexandria', 'Para abrir o acervo no app de leitura', busyButton('Gerar', { size: 'small' }, async () => {
      const r = await api.setup.export();
      if (r?.error) toast('error', r.error); else if (r?.ok) { toast('success', `Salvo em ${r.file}`); S.settings = await api.settings.get(); repaint(); }
    })),
    line(!!S.settings?.claudeOn || false, 'Pesquisa automática dos dados', S.settings?.claudeOn ? 'Claude ligado em Configurações › Metadados' : 'Opcional: ligue o Claude em Configurações › Metadados', button('Configurar', { size: 'small', onClick: () => go('settings', { section: 'metadata' }) })));
}

function dropzone() {
  return h('div.dropzone',
    icon('inbox'),
    h('h2', 'Solte aqui HQs, livros ou pastas'),
    h('p.muted', 'CBZ, CBR, CB7, CBT, PDF, EPUB, MOBI, AZW3 e FB2. Uma pasta só com imagens vira uma HQ. Pastas com várias obras são percorridas — os originais não são alterados.'),
    h('div.row', { style: { gap: '8px', justifyContent: 'center' } },
      button('Escolher arquivos', { kind: 'primary', iconName: 'file-in', onClick: pickFiles }),
      button('Escolher pasta', { iconName: 'folder-open', onClick: pickFolder })),
    h('p.small.faint', 'Cada obra vai direto para a fila de envio com os dados do nome do arquivo e de dentro dele (ComicInfo.xml, EPUB, PDF). Só fica aqui o que precisar de uma decisão sua, como uma obra repetida. Depois dá para completar a ficha no Acervo.'));
}

function bulkDialog(ids) {
  const fields = {};
  const input = (key, attrs = {}) => (fields[key] = h('input.input', { type: 'text', ...attrs }));
  const kind = (fields.kind = h('select.input', h('option', { value: '' }, '— não mudar —'), Object.entries(KIND_LABEL).map(([k, l]) => h('option', { value: k }, l))));
  const lang = (fields.language = h('select.input', h('option', { value: '' }, '— não mudar —'), LANGS.map(([c, n]) => h('option', { value: c }, n))));
  const numberFrom = h('input.input', { type: 'number', min: 0, placeholder: 'ex.: 1' });
  const f = (label, el) => h('div.field', h('label', label), el);
  return modal({
    title: `Editar ${plural(ids.length, 'obra', 'obras')} de uma vez`, iconName: 'edit', wide: true,
    body: h('div.col', { style: { gap: '12px' } },
      h('p.small.muted', 'Só os campos preenchidos mudam; o resto fica como está em cada obra.'),
      h('div.meta-form', f('Tipo', kind), f('Série', input('series')), f('Editora', input('publisher')), f('Gênero', input('category')),
        f('Autoria', input('authors', { placeholder: 'Separe com vírgulas' })), f('Arte', input('artists', { placeholder: 'Separe com vírgulas' })),
        f('Ano', input('year', { type: 'number', min: 1450, max: 2100 })), f('Idioma', lang),
        f('Tags (acrescentar)', input('tags', { placeholder: 'Separe com vírgulas' })),
        f('Numerar em sequência a partir de', numberFrom))),
    actions: [{ label: 'Cancelar', value: null }, { label: 'Aplicar', kind: 'primary', value: 'ok' }],
  }).then(async (v) => {
    if (v !== 'ok') return;
    const patch = {};
    for (const [k, el] of Object.entries(fields)) if (el.value.trim()) patch[k] = ['authors', 'artists'].includes(k) ? el.value.split(',').map((x) => x.trim()).filter(Boolean) : el.value.trim();
    const tags = patch.tags ? patch.tags.split(',').map((x) => x.trim()).filter(Boolean) : null;
    delete patch.tags;
    if (Object.keys(patch).length) await apply(api.importer.bulk(ids, patch));
    if (tags) for (const id of ids) { const d = draftById(id); if (d) await apply(api.importer.update(id, { tags: [...(d.meta.tags || []), ...tags] })); }
    if (numberFrom.value !== '') {
      let n = Number(numberFrom.value);
      const ordered = drafts().filter((d) => ids.includes(d.id));
      for (const d of ordered) await apply(api.importer.update(d.id, { number: String(n++) }));
    }
    toast('success', 'Alterações aplicadas.');
  });
}

async function commit(ids) {
  const list = ids.length ? drafts().filter((d) => ids.includes(d.id)) : drafts();
  let ready = readyOf(list);
  if (!ready.length) { toast('warn', 'Nenhuma obra pronta (as com erro ficam de fora).'); return; }
  // Repetidas no mesmo formato: pergunta uma a uma qual arquivo deixar
  for (const d of ready.filter((x) => x.duplicateOf?.action === 'ask')) {
    S.impSelected = d.id;
    repaint();
    if (!(await chooseVersion(draftById(d.id) || d))) return;
  }
  ready = readyOf(drafts().filter((d) => ready.some((x) => x.id === d.id)));
  if (!ready.length) return;
  const noCover = ready.filter((d) => !d.cover && (!d.duplicateOf || d.duplicateOf.action === 'new'));
  if (noCover.length && !(await confirmDialog({ title: `Enviar ${plural(ready.length, 'obra', 'obras')}?`, message: `${plural(noCover.length, 'obra vai', 'obras vão')} sem capa. Enviar mesmo assim?`, confirmLabel: 'Enviar' }))) return;
  const r = await api.importer.commit(ready.map((d) => d.id));
  if (r?.error) { toast('error', r.error); return; }
  S.impChecked.clear();
  const parts = [
    r.works ? plural(r.works, 'obra cadastrada', 'obras cadastradas') : '',
    r.extras ? plural(r.extras, 'formato novo para obra que já existe', 'formatos novos para obras que já existem') : '',
    r.replaced ? plural(r.replaced, 'arquivo trocado', 'arquivos trocados') : '',
    r.resent ? plural(r.resent, 'obra que estava sem arquivo voltou para a fila', 'obras que estavam sem arquivo voltaram para a fila') : '',
  ].filter(Boolean);
  if (parts.length) toast('success', `${parts.join(', ')}. Os arquivos estão sendo enviados.`);
  if (r.same) toast('info', `${plural(r.same, 'obra já estava', 'obras já estavam')} no acervo (o mesmo arquivo) e ${r.same === 1 ? 'ficou' : 'ficaram'} de fora.`);
  if (r.waiting?.length) toast('warn', `Ficaram na lista esperando a obra principal: ${r.waiting.join(', ')}`);
  if (r.skipped?.length) toast('warn', `Ficaram de fora por passar do limite do Telegram: ${r.skipped.join(', ')}`);
  const st = await api.importer.state();
  setState(st);
  // Foi algo para a fila: mostra o envio; o que ficou na lista continua em Importar
  if (parts.length) go('queue');
  else if (!drafts().length) go('library'); else repaint();
}

/**
 * Tela Importar: { actions (cabeçalho), body (lista), foot (rodapé com o envio) }.
 * Sem obras: área para soltar os arquivos e os primeiros passos.
 */
export function importView() {
  const list = drafts();
  const dropTarget = (el) => {
    el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('drop'); });
    el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('drop'); });
    el.addEventListener('drop', (e) => { e.preventDefault(); el.classList.remove('drop'); addPaths(filesFromDrop(e)); });
    return el;
  };
  if (!list.length && !S.imp?.scan && !onTheWay()) {
    return {
      chips: [h('span.chip', (S.catalog?.works || []).length ? 'nada na importação' : 'acervo vazio')],
      actions: [],
      body: dropTarget(h('div.import-empty', dropzone(), h('div.col', { style: { gap: '14px' } }, firstSteps(), S.imp?.skipped?.length ? skippedPanel() : null))),
      foot: null,
    };
  }
  const checked = checkedIds();
  const target = checked.length ? checked : list.map((d) => d.id);
  const ready = readyOf(list.filter((d) => target.includes(d.id)));
  const allOn = checked.length > 0 && checked.length === list.length;
  const totalSize = list.reduce((n, d) => n + (d.size || 0), 0);
  const auto = !!S.imp?.auto;
  // Repetidas esperando escolha: todas, ou só as marcadas (se houver alguma marcada)
  const asks = list.filter((d) => isAsk(d) && (!checked.length || checked.includes(d.id)));
  const drawn = drawnRows();
  const items = h('div.items');
  if (list.length) {
    lazyFill(items, list, (d) => {
      const el = drawn.get(`${d.id}|${shortSig(rowSig(d))}`);
      if (!el) return row(d);
      el.classList.toggle('sel', S.impSelected === d.id);
      return el;
    }, { batch: 60, initial: Math.max(60, Math.min(rowsShown, list.length)), scrollRoot: '.a-scroll', onGrow: (n) => { rowsShown = n; } });
  }
  const body = dropTarget(h('div.import-list',
    scanStrip(),
    S.imp?.autoNote ? h('div.banner.warn', icon('clock'), h('div.text', S.imp.autoNote,
      S.imp.autoUntil ? [' O envio continua sozinho em ', countdown(S.imp.autoUntil), '. Não precisa fazer nada; é só deixar o app aberto.'] : null,
      auto && onTheWay() ? ` ${plural(onTheWay(), 'obra lida espera', 'obras lidas esperam')} para entrar na fila de envio.` : null)) : null,
    auto ? h('div.small.faint', list.length
      ? 'O que não depende de você já foi para a fila de envio. Aqui fica só o que espera uma decisão sua.'
      : 'Nada espera você até agora: o que é lido vai direto para a fila de envio.') : null,
    !list.length ? null : [
    h('div.row.list-tools',
      h(`button.ck${allOn ? '.on' : ''}`, { title: allOn ? 'Desmarcar todas' : 'Marcar todas', onclick: () => { if (allOn) S.impChecked.clear(); else list.forEach((d) => S.impChecked.add(d.id)); repaint(); } }, allOn ? icon('check') : null),
      h('span.small.muted', checked.length ? `${checked.length} marcada(s)` : 'Marque para editar várias de uma vez'),
      checked.length > 1 ? button('Editar em lote', { size: 'small', iconName: 'edit', onClick: () => bulkDialog(checked) }) : null,
      checked.length ? button('Tirar da lista', { size: 'small', kind: 'ghost', iconName: 'trash', onClick: () => apply(api.importer.remove(checked)) }) : null,
      h('span.spacer'),
      asks.length ? button(checked.length ? `Aceitar a sugestão das ${asks.length} marcadas` : `Aceitar as ${asks.length} sugestões`, { size: 'small', kind: 'primary', iconName: 'check', title: 'Fica o arquivo maior em cada repetida. Antes, use "Manter as duas" onde as capas forem de obras diferentes.', onClick: () => acceptSuggestions(asks) }) : h('span.small.faint', 'Arraste mais arquivos para cá')),
    items],
    S.imp?.skipped?.length ? skippedPanel() : null));
  return {
    chips: [h('span.chip', auto ? (list.length ? plural(list.length, 'obra espera você', 'obras esperam você') : 'nada esperando você') : plural(list.length, 'obra', 'obras'))],
    actions: [
      button('Arquivos', { size: 'small', iconName: 'file-in', onClick: pickFiles, title: 'Acrescentar arquivos' }),
      button('Pasta', { size: 'small', iconName: 'folder-open', onClick: pickFolder, title: 'Acrescentar uma pasta' }),
    ],
    body,
    foot: h('div.a-foot',
      h('span.small.faint', `Os arquivos originais não são alterados (só EPUB com o final estragado é consertado) · ${plural(list.length, 'obra', 'obras')} · ${formatBytes(totalSize)}`),
      h(`span.badge.${isPremium() ? 'signal' : 'outline'}`, { title: isPremium() ? 'Conta do Telegram Premium' : 'Com o Telegram Premium o limite sobe para 4 GB — o app percebe sozinho.' }, isPremium() ? icon('star') : null, `Até ${limitLabel()}`),
      h('span.spacer'),
      button('Descartar', { kind: 'ghost', onClick: async () => {
        if (!(await confirmDialog({ title: 'Descartar a importação?', message: 'A lista e o que você editou aqui são descartados. Os arquivos originais não são tocados.', confirmLabel: 'Descartar', danger: true }))) return;
        await api.importer.clear(); S.imp = null; S.impChecked.clear(); S.impSelected = null; repaint();
      } }),
      busyButton(sendLabel(ready), { kind: 'primary', iconName: 'cloud-upload', disabled: !ready.length || (!auto && !!S.imp?.scan) }, () => commit(checked))),
  };
}

/** "Enviar 3 obras" — com repetidas, conta o que vai de fato (as idênticas ao acervo ficam de fora). */
function sendLabel(ready) {
  if (!ready.some((d) => d.duplicateOf)) return `Enviar ${plural(ready.length, 'obra', 'obras')} para o canal`;
  const n = ready.filter((d) => d.duplicateOf?.action !== 'skip').length;
  return n ? `Enviar ${plural(n, 'arquivo', 'arquivos')} para o canal` : 'Tirar as repetidas da lista';
}

function skippedPanel() {
  const sk = S.imp.skipped;
  return h('details.panel.pad',
    h('summary', { style: { cursor: 'pointer' } }, h('span.label', `Fora da importação (${sk.length})`)),
    h('div.col', { style: { gap: '4px', marginTop: '8px' } }, sk.slice(0, 80).map((x) => h('div.small.row', h('span.mono.ellipsis.grow', { title: x.path }, x.name), h('span.faint', x.reason)))));
}

// ── Ficha (à direita) ────────────────────────────────────────────────────

export function draftInspector() {
  const d = draftById(S.impSelected);
  if (!d) return h('div.empty-insp', icon('archive'), h('div.label', 'Nenhuma obra escolhida'), h('p.small', 'Escolha uma obra na lista para ver e corrigir os dados.'));
  const w = asWork(d);
  const save = (patch) => apply(api.importer.update(d.id, patch), { paint: false }).then((r) => { if (!r?.error) refreshRow(d.id); return r; });
  const form = metaForm({ meta: d.meta, sources: d.sources, edited: d.edited, onSave: save });
  const setCover = (source) => apply(api.importer.setCover(d.id, source));
  const lookup = lookupPanel({
    query: () => { const cur = draftById(d.id)?.meta || d.meta; return { isbn: cur.isbn, title: cur.series && cur.kind !== 'book' ? `${cur.series} ${cur.number || ''}`.trim() : cur.title, authors: cur.authors, language: cur.language }; },
    onApply: async (r, { cover }) => {
      const res = await apply(api.importer.update(d.id, lookupPatch(r)), { paint: !cover });
      if (cover && r.coverUrl) await setCover({ kind: 'url', url: r.coverUrl });
      if (!res?.error) toast('success', 'Dados aplicados.');
    },
  });
  return h('div.panel-body.draft-insp',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(w, fileUrl(d.cover?.file), { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Ficha da obra'),
        h('div.panel-title', displayTitle(w)),
        h('div.small.faint', [FORMAT_NAME[d.format] || '?', d.pages ? `${d.pages} páginas` : '', formatBytes(d.size)].filter(Boolean).join(' · ')),
        h('div.row.wrap', { style: { gap: '6px' } },
          button('Trocar capa', { size: 'small', iconName: 'image', title: 'Escolher uma imagem do seu computador', onClick: () => setCover({ kind: 'file' }) }),
          d.error ? null : busyButton('Do arquivo', { size: 'small', iconName: 'file', title: 'Escolher entre as imagens de dentro do arquivo (capa do EPUB, primeiras páginas da HQ ou do PDF)' },
            () => chooseCover(fromFileOptions({ load: () => api.importer.coverPicks(d.id), apply: async (source) => { const r = await api.importer.setCover(d.id, source); if (r?.state !== undefined) { setState(r.state); repaint(); } return r; }, srcOf: (set, it) => fileUrl(it.file) }))),
          d.cover ? button('Sem capa', { size: 'small', kind: 'ghost', onClick: () => setCover({ kind: 'remove' }) }) : null))),
    d.error ? h('div.banner.error', icon('alert'), h('div.text', d.error), button('Tirar da lista', { size: 'small', iconName: 'x', title: 'O arquivo original não é tocado', onClick: () => apply(api.importer.remove([d.id])) })) : null,
    d.sendError ? h('div.banner.error', icon('alert'), h('div.text', `${d.sendError} Corrija o dado na ficha abaixo: a obra vai para a fila assim que for aceita.`)) : null,
    d.duplicateOf ? dupPanel(d) : extrasOf(d).length ? mainPanel(d, extrasOf(d)) : null,
    (d.notes || []).length ? h('ul.notes', d.notes.map((n) => h('li', n))) : null,
    h('div.insp-section', h('div.label', 'Arquivo'),
      h('div.kv-lines',
        h('div.row', icon('file'), h('span.ellipsis.grow', { title: d.path }, d.name),
          d.error || d.folder ? null : button('Visualizar', { size: 'small', iconName: 'book-open', title: 'Abre o arquivo na tela de leitura, só para conferir se está tudo certo. Nada é guardado.', onClick: async () => { const r = await api.preview.show('draft', d.id); if (r?.error) toast('error', r.error); } }),
          button('', { kind: 'ghost', size: 'small', iconName: 'folder', title: 'Mostrar na pasta', onClick: () => api.importer.reveal(d.id) })),
        h('div.row', icon('info'), `${FORMAT_NAME[d.format] || '?'}${d.pack ? ' (pasta de imagens)' : ''} · ${d.pages ? `${d.pages} páginas · ` : ''}${formatBytes(d.size)}`))),
    h('div.insp-section', h('div.label', 'Dados da obra'), form.el),
    h('div.insp-section', h('div.label', 'Buscar dados na internet'), lookup));
}

/** Atualiza só a linha da tabela (o editor fica como está, sem perder o foco). */
function refreshRow(id) {
  const d = draftById(id);
  const el = document.querySelector(`.item[data-draft="${id}"]`);
  if (d && el) el.replaceWith(row(d));
  const t = document.querySelector('.draft-insp .panel-title');
  if (d && t && S.impSelected === id) t.textContent = displayTitle(asWork(d));
}
