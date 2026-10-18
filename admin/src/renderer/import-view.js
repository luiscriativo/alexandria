// Importar: escolher arquivos/pastas, revisar os dados de cada obra (com a busca online e o
// Claude) e enviar. A lista fica à esquerda; a ficha da obra escolhida, à direita.
import { h, clear, icon, button, busyButton, toast, modal, confirmDialog } from './shared/ui.js';
import { formatBytes, plural } from './shared/format.js';
import { coverEl } from './shared/widgets.js';
import { displayTitle, numberLabel, KIND_LABEL } from './shared/catalog-view.js';
import { S, api, go, fileUrl, filesFromDrop, LANGS, FORMAT_NAME, isPremium, fileLimit, limitLabel } from './state.js';
import { metaForm, lookupPanel, lookupPatch } from './form.js';

let repaint = () => {};
export function setImportRepaint(fn) { repaint = fn; }

const drafts = () => S.imp?.drafts || [];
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
  if (tooBig(d)) return h('span.badge.err', { title: `O Telegram aceita ${limitLabel()}.${isPremium() ? '' : ' Com o Telegram Premium o limite sobe para 4 GB.'}` }, icon('alert'), 'grande demais');
  if (d.duplicateOf) return h('span.badge.warn', { title: `Parece com "${d.duplicateOf.title}", que já está no acervo${d.duplicateOf.exact ? ' (o mesmo arquivo)' : ''}.` }, d.duplicateOf.exact ? 'já enviada' : 'repetida?');
  if (d.claude) return h(`span.badge.${d.claude.confidence === 'alta' ? 'ok' : d.claude.confidence === 'media' ? 'info' : 'outline'}`, { title: d.claude.note || 'Dados pesquisados pelo Claude' }, icon('sparkles'), d.claude.confidence);
  if (!d.cover) return h('span.badge.outline', 'sem capa');
  return h('span.badge.outline', 'pronta');
}

function row(d) {
  const w = asWork(d);
  const check = h(`button.ck${S.impChecked.has(d.id) ? '.on' : ''}`, { title: 'Marcar', onclick: (e) => { e.stopPropagation(); if (S.impChecked.has(d.id)) S.impChecked.delete(d.id); else S.impChecked.add(d.id); repaint(); } }, S.impChecked.has(d.id) ? icon('check') : null);
  const sub = [d.meta.kind === 'book' ? (d.meta.authors || [])[0] : d.meta.publisher, d.meta.year, d.name].filter(Boolean).join(' · ');
  return h(`div.item${S.impSelected === d.id ? '.sel' : ''}${d.error ? '.failed' : ''}`, { dataset: { draft: d.id }, onclick: () => { S.impSelected = d.id; repaint(); } },
    check,
    h('div.item-cover', coverEl(w, fileUrl(d.cover?.file), { label: false })),
    h('div.grow', { style: { minWidth: 0 } }, h('div.item-title.ellipsis', displayTitle(w)), h('div.small.faint.ellipsis', { title: d.path }, sub)),
    h('span.chip', KIND_LABEL[d.meta.kind] || '—'),
    h('span.fmt', FORMAT_NAME[d.format] || '?'),
    h('span.small.faint.mono', { style: { width: '64px', textAlign: 'right' } }, formatBytes(d.size)),
    h('div', { style: { width: '120px', display: 'flex', justifyContent: 'flex-end' } }, statusOf(d)));
}

function scanStrip() {
  const sc = S.impProgress || S.imp?.scan;
  if (!sc) return null;
  const pct = sc.total ? Math.round((sc.done / sc.total) * 100) : 0;
  return h('div.panel.pad.col', { style: { gap: '8px' } },
    h('div.row', icon('loader', 'spin'), h('b', sc.stage === 'scanning' ? `Procurando obras… ${plural(sc.found || 0, 'encontrada', 'encontradas')}` : `Analisando ${Math.min((sc.done || 0) + 1, sc.total || 1)} de ${sc.total}`), h('span.small.muted.ellipsis.grow', sc.current || '')),
    sc.stage === 'analyzing' ? h('div.progress', h('div', { style: { width: `${pct}%` } })) : h('div.progress.indeterminate', h('div')));
}

function claudeStrip() {
  const c = S.imp?.claude;
  if (!c || c.state === 'idle') return null;
  if (c.state === 'running') {
    return h('div.banner.info', icon('sparkles'),
      h('div.grow', h('div.title', `O Claude está pesquisando ${plural(c.count || 0, 'obra', 'obras')}…`), h('div.text.mono.small', { id: 'claude-log' }, (S.claudeLog.at(-1) || c.log?.at(-1) || 'Começando…'))),
      button('Parar', { size: 'small', iconName: 'x', onClick: () => api.importer.stopSuggest() }));
  }
  if (c.state === 'error') return h('div.banner.error', icon('alert'), h('div.grow', h('div.title', 'O Claude não conseguiu pesquisar'), h('div.text', c.error)));
  if (c.state === 'done') return h('div.banner.ok', icon('sparkles'), h('div.grow', h('div.title', `Claude: ${plural(c.applied || 0, 'obra revisada', 'obras revisadas')}`), c.summary ? h('div.text', c.summary) : null));
  return null;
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
    h('p.small.faint', 'Os dados vêm do nome do arquivo e de dentro dele (ComicInfo.xml, EPUB, PDF). Depois dá para completar com o Google Books, a Open Library ou o Claude.'));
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
  const ready = readyOf(list);
  if (!ready.length) { toast('warn', 'Nenhuma obra pronta (as com erro ficam de fora).'); return; }
  const dups = ready.filter((d) => d.duplicateOf?.exact);
  const noCover = ready.filter((d) => !d.cover);
  const warn = [dups.length ? `${plural(dups.length, 'obra parece já estar', 'obras parecem já estar')} no acervo (o mesmo arquivo).` : '', noCover.length ? `${plural(noCover.length, 'obra vai', 'obras vão')} sem capa.` : ''].filter(Boolean).join(' ');
  if (warn && !(await confirmDialog({ title: `Enviar ${plural(ready.length, 'obra', 'obras')}?`, message: `${warn} Enviar mesmo assim?`, confirmLabel: 'Enviar' }))) return;
  const r = await api.importer.commit(ready.map((d) => d.id));
  if (r?.error) { toast('error', r.error); return; }
  S.impChecked.clear();
  toast('success', `${plural(r.works, 'obra cadastrada', 'obras cadastradas')}. Os arquivos estão sendo enviados.`, { action: { label: 'Ver fila', run: () => go('queue') } });
  if (r.skipped?.length) toast('warn', `Ficaram de fora por passar do limite do Telegram: ${r.skipped.join(', ')}`);
  const st = await api.importer.state();
  setState(st);
  if (!drafts().length) go('library'); else repaint();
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
  if (!list.length && !S.imp?.scan) {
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
  const running = S.imp?.claude?.state === 'running';
  const allOn = checked.length > 0 && checked.length === list.length;
  const totalSize = list.reduce((n, d) => n + (d.size || 0), 0);
  const body = dropTarget(h('div.import-list',
    scanStrip(), claudeStrip(),
    h('div.row.list-tools',
      h(`button.ck${allOn ? '.on' : ''}`, { title: allOn ? 'Desmarcar todas' : 'Marcar todas', onclick: () => { if (allOn) S.impChecked.clear(); else list.forEach((d) => S.impChecked.add(d.id)); repaint(); } }, allOn ? icon('check') : null),
      h('span.small.muted', checked.length ? `${checked.length} marcada(s)` : 'Marque para editar várias de uma vez'),
      checked.length > 1 ? button('Editar em lote', { size: 'small', iconName: 'edit', onClick: () => bulkDialog(checked) }) : null,
      checked.length ? button('Tirar da lista', { size: 'small', kind: 'ghost', iconName: 'trash', onClick: () => apply(api.importer.remove(checked)) }) : null,
      h('span.spacer'), h('span.small.faint', 'Arraste mais arquivos para cá')),
    h('div.items', list.map(row)),
    S.imp?.skipped?.length ? skippedPanel() : null));
  return {
    chips: [h('span.chip', plural(list.length, 'obra', 'obras'))],
    actions: [
      button('Arquivos', { size: 'small', iconName: 'file-in', onClick: pickFiles, title: 'Acrescentar arquivos' }),
      button('Pasta', { size: 'small', iconName: 'folder-open', onClick: pickFolder, title: 'Acrescentar uma pasta' }),
      busyButton(running ? 'Pesquisando…' : `Pesquisar com o Claude${checked.length ? ` (${checked.length})` : ''}`, { size: 'small', kind: 'signal-line', iconName: 'sparkles', disabled: running || !S.settings.claudeOn }, async () => {
        S.claudeLog = [];
        const r = await api.importer.suggest(checked);
        if (r?.error) toast('error', r.error);
        else if (r?.state) { setState(r.state); repaint(); }
      }),
    ],
    body,
    foot: h('div.a-foot',
      h('span.small.faint', `Nada é alterado nos arquivos originais · ${plural(list.length, 'obra', 'obras')} · ${formatBytes(totalSize)}`),
      h(`span.badge.${isPremium() ? 'signal' : 'outline'}`, { title: isPremium() ? 'Conta do Telegram Premium' : 'Com o Telegram Premium o limite sobe para 4 GB — o app percebe sozinho.' }, isPremium() ? icon('star') : null, `Até ${limitLabel()}`),
      h('span.spacer'),
      button('Descartar', { kind: 'ghost', onClick: async () => {
        if (!(await confirmDialog({ title: 'Descartar a importação?', message: 'A lista e o que você editou aqui são descartados. Os arquivos originais não são tocados.', confirmLabel: 'Descartar', danger: true }))) return;
        await api.importer.clear(); S.imp = null; S.impChecked.clear(); S.impSelected = null; repaint();
      } }),
      busyButton(`Enviar ${plural(ready.length, 'obra', 'obras')} para o canal`, { kind: 'primary', iconName: 'cloud-upload', disabled: !ready.length || !!S.imp?.scan }, () => commit(checked))),
  };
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
          button('Trocar capa', { size: 'small', iconName: 'image', onClick: () => setCover({ kind: 'file' }) }),
          d.cover ? button('Sem capa', { size: 'small', kind: 'ghost', onClick: () => setCover({ kind: 'remove' }) }) : null))),
    d.error ? h('div.banner.error', icon('alert'), h('div.text', d.error)) : null,
    d.duplicateOf ? h('div.banner.warn', icon('alert'), h('div.text', `Parece com "${d.duplicateOf.title}", que já está no acervo${d.duplicateOf.exact ? ' — é o mesmo arquivo' : ''}.`)) : null,
    d.claude?.note ? h('div.banner.info', icon('sparkles'), h('div.text', d.claude.note)) : null,
    (d.notes || []).length ? h('ul.notes', d.notes.map((n) => h('li', n))) : null,
    h('div.insp-section', h('div.label', 'Arquivo'),
      h('div.kv-lines',
        h('div.row', icon('file'), h('span.ellipsis.grow', { title: d.path }, d.name), button('', { kind: 'ghost', size: 'small', iconName: 'folder', title: 'Mostrar na pasta', onClick: () => api.importer.reveal(d.id) })),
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
