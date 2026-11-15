// Ficha de metadados (a mesma na importação e no acervo, no Admin e no servidor) e a busca em
// Google Books / Open Library. Cada campo salva sozinho ao sair dele (onSave recebe só o que mudou).
import { h, clear, icon, button, busyButton, toast } from './ui.js';
import { categories, tagsOf, publishers, seriesList, KIND_LABEL } from './catalog-view.js';

const api = window.api;

export const LANGS = [['pt', 'Português'], ['en', 'Inglês'], ['es', 'Espanhol'], ['fr', 'Francês'], ['it', 'Italiano'], ['de', 'Alemão'], ['ja', 'Japonês']];
export const SOURCE_LABEL = { file: 'do arquivo', filename: 'do nome do arquivo', comicinfo: 'do ComicInfo.xml', googlebooks: 'do Google Books', openlibrary: 'da Open Library', claude: 'do Claude', manual: 'editado por você', catalog: 'das outras edições da série' };

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
let listSeq = 0;

/** <datalist> com as grafias que já existem no acervo (série, editora, gênero). */
function datalist(values) {
  const id = `dl-${++listSeq}`;
  return { id, el: h('datalist', { id }, values.slice(0, 300).map((v) => h('option', { value: v }))) };
}

const joinList = (v) => (Array.isArray(v) ? v.join(', ') : v || '');

/**
 * meta: os campos da obra; sources: origem de cada campo; onSave(patch) → Promise; works: as
 * obras do acervo (para sugerir as grafias de série, editora e gênero que já existem).
 * Devolve o elemento e set(meta) para repintar sem perder o foco.
 */
export function metaForm({ meta, sources = {}, onSave, edited = [], works = [] }) {
  const all = works;
  const dlSeries = datalist(seriesList(all).map((s) => s.name));
  const dlPub = datalist(publishers(all).map((p) => p.name));
  const dlCat = datalist(categories(all).map((c) => c.name));
  const tagHint = tagsOf(all).slice(0, 12).map((t) => t.name).join(', ');
  const inputs = {};
  let cur = { ...meta };

  const save = async (key, value) => {
    const r = await onSave({ [key]: value });
    if (r?.error) toast('error', r.error);
  };
  const hint = (key) => {
    const s = sources[key];
    if (!s || edited.includes(key)) return null;
    return h('span.src', { title: `Este dado veio ${SOURCE_LABEL[s] || s}` }, SOURCE_LABEL[s] || s);
  };
  const field = (label, key, control, { wide = false, help } = {}) => h(`div.field${wide ? '.wide' : ''}`,
    h('div.label-row', h('label', label), hint(key)), control, help ? h('div.hint', help) : null);
  const text = (key, { list, placeholder = '', type = 'text', min, max, mono } = {}) => {
    const el = h(`input.input${mono ? '.mono' : ''}`, { type, value: key in LIST_KEYS ? joinList(cur[key]) : cur[key] ?? '', placeholder, list, min, max, spellcheck: false });
    el.addEventListener('change', () => save(key, key in LIST_KEYS ? el.value.split(',').map((x) => x.trim()).filter(Boolean) : el.value));
    inputs[key] = el;
    return el;
  };
  const LIST_KEYS = { authors: 1, artists: 1, translators: 1, tags: 1 };

  const kindSeg = h('div.segmented', Object.entries(KIND_LABEL).map(([k, label]) => h(`button${cur.kind === k ? '.active' : ''}`, {
    type: 'button',
    onclick: async (e) => {
      [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget));
      cur.kind = k;
      await save('kind', k);
      if (k === 'manga' && !cur.rtl) { rtl.checked = true; await save('rtl', true); }
    },
  }, label)));

  const month = h('select.input', { onchange: (e) => save('month', e.target.value ? Number(e.target.value) : null) },
    h('option', { value: '' }, '—'), MONTHS.map((m, i) => h('option', { value: i + 1, selected: cur.month === i + 1 }, m)));
  const lang = h('select.input', { onchange: (e) => save('language', e.target.value) },
    h('option', { value: '' }, '—'), LANGS.map(([c, n]) => h('option', { value: c, selected: cur.language === c }, n)),
    cur.language && !LANGS.some(([c]) => c === cur.language) ? h('option', { value: cur.language, selected: true }, cur.language.toUpperCase()) : null);
  const desc = h('textarea.input', { rows: 6, spellcheck: true }, cur.description || '');
  desc.addEventListener('change', () => save('description', desc.value));
  inputs.description = desc;
  const links = h('textarea.input.mono', { rows: 2, spellcheck: false, placeholder: 'Um endereço por linha' }, (cur.links || []).join('\n'));
  links.addEventListener('change', () => save('links', links.value.split(/\s+/).filter(Boolean)));
  const rtl = h('input.check', { type: 'checkbox', checked: !!cur.rtl, onchange: (e) => save('rtl', e.target.checked) });

  const el = h('div.meta-form',
    dlSeries.el, dlPub.el, dlCat.el,
    field('Tipo', 'kind', kindSeg, { wide: true }),
    field('Título', 'title', text('title'), { wide: true }),
    field('Série', 'series', text('series', { list: dlSeries.id, placeholder: 'Ex.: Tex, Turma da Mônica' })),
    h('div.field-pair', field('Nº', 'number', text('number', { placeholder: 'ex.: 12' })), field('Vol.', 'volume', text('volume', { type: 'number', min: 0, max: 9999 }))),
    field('Autoria (roteiro)', 'authors', text('authors', { placeholder: 'Separe com vírgulas' }), { wide: true }),
    field('Arte', 'artists', text('artists', { placeholder: 'Desenho, arte-final, cores' }), { wide: true }),
    field('Editora', 'publisher', text('publisher', { list: dlPub.id })),
    h('div.field-pair', field('Ano', 'year', text('year', { type: 'number', min: 1450, max: 2100 })), field('Mês', 'month', month)),
    field('Idioma', 'language', lang),
    field('Gênero', 'category', text('category', { list: dlCat.id, placeholder: 'Ex.: Faroeste' })),
    field('Tags', 'tags', text('tags', { placeholder: tagHint || 'Separe com vírgulas' }), { wide: true }),
    field('Sinopse', 'description', desc, { wide: true }),
    h('details.field.wide.more',
      h('summary', 'Mais campos'),
      h('div.meta-form',
        field('Título original', 'originalTitle', text('originalTitle'), { wide: true }),
        field('Tradução', 'translators', text('translators', { placeholder: 'Separe com vírgulas' }), { wide: true }),
        field('ISBN', 'isbn', text('isbn', { mono: true })),
        h('label.field.row.check-row', rtl, 'Ler da direita para a esquerda (mangá)'),
        field('Links de referência', 'links', links, { wide: true }))));

  return {
    el,
    /** Atualiza os valores vindos de fora (Claude, busca) sem mexer no campo em edição. */
    set(next) {
      cur = { ...next };
      for (const [k, input] of Object.entries(inputs)) {
        if (document.activeElement === input) continue;
        input.value = k in LIST_KEYS ? joinList(next[k]) : next[k] ?? '';
      }
      if (document.activeElement !== month) month.value = next.month || '';
      if (document.activeElement !== lang) lang.value = next.language || '';
      rtl.checked = !!next.rtl;
      [...kindSeg.children].forEach((b, i) => b.classList.toggle('active', Object.keys(KIND_LABEL)[i] === next.kind));
    },
  };
}

/** Campos de um resultado da busca online que valem como patch (só os que vieram preenchidos). */
export function lookupPatch(r) {
  const out = {};
  for (const k of ['title', 'authors', 'publisher', 'year', 'isbn', 'language', 'description', 'category', 'tags']) {
    const v = r[k];
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    out[k] = v;
  }
  if (r.link) out.links = [r.link];
  return out;
}

/**
 * Busca em Google Books / Open Library. query(): { isbn, title, authors, language } (lido na
 * hora do clique); onApply(result, { cover }) aplica.
 */
export function lookupPanel({ query, onApply }) {
  const body = h('div.lookup-results');
  const run = async () => {
    const q = query();
    clear(body, h('div.empty-line', icon('loader', 'spin'), `Procurando "${q.isbn || q.title}"…`));
    const r = await api.meta.lookup(q);
    if (r?.error) { clear(body, h('div.empty-line', icon('alert'), r.error)); return; }
    if (!r.results.length) { clear(body, h('div.empty-line', icon('search'), 'Nada encontrado. Ajuste o título (ou o ISBN) e busque de novo.')); return; }
    clear(body, r.results.map((x) => h('div.lookup-item',
      h('div.lk-cover', x.coverUrl ? h('img', { src: x.coverUrl, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : icon('book')),
      h('div.grow.col', { style: { gap: '3px', minWidth: 0 } },
        h('div.lk-title', x.title),
        h('div.small.muted.ellipsis', [(x.authors || []).join(', '), x.publisher, x.year].filter(Boolean).join(' · ')),
        h('div.label', [x.source === 'googlebooks' ? 'Google Books' : 'Open Library', x.isbn && `ISBN ${x.isbn}`, x.language && x.language.toUpperCase(), x.pages && `${x.pages} p.`].filter(Boolean).join(' · ')),
        x.description ? h('div.small.faint.clamp-2', x.description) : null,
        h('div.row', { style: { gap: '6px', marginTop: '4px' } },
          busyButton('Usar dados', { size: 'small' }, () => onApply(x, { cover: false })),
          x.coverUrl ? busyButton('Dados e capa', { size: 'small', iconName: 'image' }, () => onApply(x, { cover: true })) : null)))),
    r.errors?.length ? h('div.small.faint', r.errors.join(' · ')) : null);
  };
  return h('div.lookup',
    h('div.row', busyButton('Buscar em Google Books e Open Library', { size: 'small', iconName: 'globe' }, run)),
    body);
}
