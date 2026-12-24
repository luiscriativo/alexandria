// Obras repetidas dentro do acervo (Admin e Gerenciar do servidor): cada grupo com as obras lado
// a lado, para escolher qual fica ou dizer que são obras diferentes. Os grupos vêm de
// shared/main/duplicates.js (repeatedGroups), as mesmas regras da importação.
import { h, icon, button, emptyState, lazyFill } from './ui.js';
import { coverEl } from './widgets.js';
import { displayTitle, subtitleOf } from './catalog-view.js';
import { formatBytes, plural } from './format.js';

/** Por que as obras de um grupo foram apontadas como a mesma. */
export const RULE_TEXT = { print: 'o mesmo arquivo', stem: 'mesmo nome de arquivo', isbn: 'mesmo ISBN', sn: 'mesma série e número', book: 'mesmo título e autor' };

/** "mesma série e número · mesmo ISBN" */
export const rulesText = (rules) => (rules || []).map((r) => RULE_TEXT[r]).filter(Boolean).join(' · ');

/** Uma obra do grupo: capa, tamanho, dados do arquivo e o botão de ficar com ela. */
function repeatedCard(w, { biggest, sizesDiffer, group, o }) {
  const f = o.fileOf(w) || {};
  const open = () => o.onOpen?.(w);
  return h(`div.dup-card.rep-card${o.selected === w.id ? '.sel' : ''}`, { dataset: { work: w.id } },
    h('button.dup-cover.rep-cover', { type: 'button', title: 'Abrir a ficha', onclick: open }, coverEl(w, o.coverSrc(w), { label: false })),
    h('div.rep-name',
      h('div.book-title.clamp-2', { title: displayTitle(w) }, displayTitle(w)),
      h('div.small.faint.ellipsis', subtitleOf(w) || '\u00a0')),
    h('div.dup-size', f.size ? formatBytes(f.size) : 'sem arquivo', sizesDiffer && biggest ? h('span.badge.ok', 'maior') : null),
    h('div.kv-lines',
      h('div.row', icon('info'), [o.formatName(w.format), w.pages ? `${w.pages} páginas` : ''].filter(Boolean).join(' · ') || '—'),
      h('div.row', icon('file'), h('span.ellipsis.grow', { title: f.name || '' }, f.name || '—')),
      w.addedAt ? h('div.row.faint', icon('clock'), `Cadastrada em ${new Date(w.addedAt).toLocaleDateString('pt-BR')}`) : null),
    h('span.spacer'),
    button(o.keepLabel, { size: 'small', kind: sizesDiffer && biggest ? 'primary' : '', disabled: !o.canChange, onClick: () => o.onKeep(group, w) }));
}

/** Um grupo de obras repetidas. */
function repeatedGroup(group, o) {
  const works = group.ids.map(o.workById).filter(Boolean);
  if (works.length < 2) return null;
  const sizes = works.map((w) => o.fileOf(w)?.size || 0);
  const top = Math.max(...sizes);
  const sizesDiffer = sizes.some((s) => s !== top);
  const first = sizes.indexOf(top);
  return h('section.card.pad.rep-group', { dataset: { group: group.ids.join(' ') } },
    h('div.row.wrap.rep-head',
      h('div.rep-title.ellipsis', displayTitle(works[0])),
      h('span.chip', plural(works.length, 'obra', 'obras')),
      h('span.small.faint', rulesText(group.rules)),
      h('span.spacer'),
      button('São obras diferentes', { size: 'small', kind: 'ghost', iconName: 'x', disabled: !o.canChange, title: 'Ficam todas no acervo e este grupo não aparece mais', onClick: () => o.onDistinct(group, works) })),
    h('div.rep-list', works.map((w, i) => repeatedCard(w, { biggest: i === first, sizesDiffer, group, o }))));
}

/**
 * A lista de grupos de obras repetidas.
 * @param {object} o
 * @param {Array<{ ids: string[], rules: string[] }>} o.groups
 * @param {(id: string) => object|null} o.workById
 * @param {(w: object) => string|null} o.coverSrc
 * @param {(w: object) => { size: number, name: string }} o.fileOf  o arquivo principal da obra
 * @param {(format: string) => string} o.formatName
 * @param {string|null} [o.selected]  a obra que está aberta na ficha
 * @param {boolean} [o.canChange]   false: só consulta (a biblioteca não está ligada)
 * @param {string} [o.keepLabel]
 * @param {string} [o.intro]        o que acontece com as outras ao escolher uma
 * @param {string} [o.scrollRoot]   seletor do elemento que rola (para desenhar aos poucos)
 * @param {number} [o.initial]      quantos grupos já estavam desenhados (a tela foi redesenhada)
 * @param {(n: number) => void} [o.onGrow]  quantos grupos estão desenhados agora
 * @param {(w: object) => void} [o.onOpen]
 * @param {(group: object, keep: object) => void} o.onKeep
 * @param {(group: object, works: object[]) => void} o.onDistinct
 */
export function repeatedView(o) {
  const opts = { canChange: true, keepLabel: 'Ficar com esta', ...o };
  const groups = (o.groups || []).filter((g) => g.ids.map(o.workById).filter(Boolean).length > 1);
  if (!groups.length) {
    return emptyState('check-circle', 'Nenhuma obra repetida',
      'Quando duas obras do acervo parecerem a mesma (mesmo título e autor, mesma série e número, mesmo ISBN ou o mesmo arquivo), elas aparecem aqui para você escolher qual fica.');
  }
  const list = h('div.rep-groups');
  lazyFill(list, groups, (g) => repeatedGroup(g, opts), { batch: 12, initial: Math.max(12, o.initial || 0), scrollRoot: o.scrollRoot, onGrow: o.onGrow });
  return h('div.col.rep-page', { style: { gap: '12px' } },
    h('p.small.muted', `${plural(groups.length, 'grupo de obras que parecem', 'grupos de obras que parecem')} a mesma. Em cada um, escolha qual fica${o.intro ? ` (${o.intro})` : ''} ou diga que são obras diferentes.`),
    list);
}
