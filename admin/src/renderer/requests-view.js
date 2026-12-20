// Pedidos: o que quem lê pediu (no leitor de desktop e no Android, por mensagem do Telegram; no
// visualizador do Zima, pela pasta da biblioteca). Daqui você procura a obra nas fontes, coloca
// um arquivo à mão ou exclui o pedido. Ele fica atendido sozinho quando a obra entra no acervo.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, modal } from './shared/ui.js';
import { plural } from './shared/format.js';
import { relativeTime } from './shared/widgets.js';
import { REQUEST_KIND_LABEL } from './shared/requests.js';
import { S, api, go } from './state.js';

const TARGETS = [['desktop', 'Desktop', 'Entra na importação deste Admin e vai para o canal'], ['zima', 'Zima', 'É copiado para a biblioteca do Zima (o HD de lá)'], ['both', 'Os dois', 'Importa aqui e também copia para o Zima']];
const R = S.requests = S.requests || { enabled: false, account: { username: '' }, zima: { configured: false }, list: [], summary: { pending: 0 }, loaded: false, loading: false, filter: 'pending' };
const thumbs = new Map(); // chave do pedido → capa (data:) já pedida
let repaintImpl = () => {};

export function setRequestsRepaint(fn) { repaintImpl = fn; }
/** Quantos pedidos esperam (o número no menu). */
export const requestsCount = () => (R.enabled ? R.summary?.pending || 0 : 0);
/** Aviso do processo principal: a lista mudou. */
export function onRequestsSummary(summary) {
  R.summary = summary || R.summary;
  if (S.view.name === 'requests' && !R.loading) load();
}

function apply(st) {
  if (!st || st.error || !st.ok) { if (st?.error) toast('error', st.error); return false; }
  Object.assign(R, { enabled: st.enabled, account: st.account, zima: st.zima, list: st.list || [], summary: st.summary || { pending: 0 }, loaded: true });
  return true;
}

async function load({ fresh = false } = {}) {
  R.loading = true;
  const st = await api.requests.list({ fresh });
  R.loading = false;
  apply(st);
  if (S.view.name === 'requests') repaintImpl({ keepTop: true });
}

const who = (r) => r.requesters.map((x) => (x.source === 'zima' ? `${x.name} (Zima)` : x.username ? `@${x.username}` : x.name || 'Telegram')).join(', ');
const defaultTarget = (r) => (r.need.desktop && r.need.zima ? 'both' : r.need.zima ? 'zima' : 'desktop');

function thumbEl(r) {
  const box = h('div.dl-cover', icon(r.kind === 'comic' ? 'comic' : r.kind === 'magazine' ? 'newspaper' : 'book'));
  const put = (t) => { if (t) clear(box, h('img', { src: t, alt: '', style: { width: '42px', display: 'block' } })); };
  if (thumbs.has(r.key)) put(thumbs.get(r.key));
  else { thumbs.set(r.key, ''); api.requests.cover(r.key).then((x) => { thumbs.set(r.key, x?.thumb || ''); put(x?.thumb); }); }
  return box;
}

/** Leva o pedido para a tela Buscar (Prowlarr, CapybaraBR, Amigos Share) com o título já digitado. */
function searchSources(r) {
  Object.assign(S.search, { kind: r.kind, query: r.title, page: 1, sort: '', open: null, data: null, error: null });
  go('search');
}

/** Leva o pedido para as Fontes do Telegram (os canais e grupos da sua pasta) com o título já digitado. */
function searchTelegram(r) {
  Object.assign(S.tgs, { q: r.title, format: '', source: '', results: [], total: 0 });
  S.tgs.checked?.clear();
  S.tgs.loaded = false; // a tela relê o estado e faz a busca ao abrir
  go('tgsources');
}

/** Colocar um arquivo à mão: escolhe para onde ele vai e depois o arquivo. */
async function addFile(r) {
  let target = !R.zima.configured ? 'desktop' : defaultTarget(r);
  const seg = h('div.segmented', { style: { alignSelf: 'flex-start' } }, TARGETS.map(([k, label, tip]) => h(`button${k === target ? '.active' : ''}`, { type: 'button', title: tip, disabled: k !== 'desktop' && !R.zima.configured, onclick: (e) => { target = k; [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget)); } }, label)));
  const go_ = await modal({
    title: `Arquivo para "${r.title}"`, iconName: 'file-in',
    body: h('div.col', { style: { gap: '12px' } },
      h('p.muted', { style: { margin: 0 } }, 'Para onde vai o arquivo que você vai escolher?'),
      seg,
      h('p.small.faint', { style: { margin: 0 } }, r.need.desktop && r.need.zima ? 'Este pedido veio do Telegram e do Zima: a obra precisa chegar aos dois.' : r.need.zima ? 'Este pedido veio de um usuário do Zima: a obra precisa chegar à biblioteca de lá.' : 'Este pedido veio pelo Telegram: a obra precisa chegar ao canal.',
        !R.zima.configured ? ' A pasta do Zima ainda não está configurada (Configurações → Downloads).' : '')),
    actions: [{ label: 'Cancelar', value: null }, { label: 'Escolher arquivo…', kind: 'primary', iconName: 'folder-open', value: true, autofocus: true }],
  });
  if (!go_) return;
  const out = await api.requests.addFile(r.key, target);
  if (!out || out.error) { toast('error', out?.error || 'Não foi possível colocar o arquivo.'); return; }
  if (out.canceled) return;
  if (out.zimaError) toast('error', `Zima: ${out.zimaError}`);
  const parts = [out.imported ? `${plural(out.imported, 'arquivo entrou', 'arquivos entraram')} na importação` : '', out.zima ? `${plural(out.zima, 'arquivo copiado', 'arquivos copiados')} para o Zima` : ''].filter(Boolean);
  if (parts.length) toast('success', `${parts.join(' e ')}. O pedido fica atendido quando a obra entrar no acervo.`, out.imported ? { action: { label: 'Ver a importação', run: () => go('import') } } : undefined);
}

async function remove(r) {
  if (!(await confirmDialog({ title: 'Excluir este pedido?', message: `"${r.title}" sai da lista e ${r.requesters.length === 1 ? 'quem pediu é avisado' : 'os que pediram são avisados'} de que o pedido foi retirado. Só volta se alguém pedir de novo.`, confirmLabel: 'Excluir', danger: true, iconName: 'trash' }))) return;
  const st = await api.requests.remove(r.key);
  if (apply(st)) { toast('success', 'Pedido excluído.'); repaintImpl({ keepTop: true }); }
}

function row(r) {
  const pending = r.status === 'pending';
  return h('div.dl-row', { dataset: { request: r.key } },
    thumbEl(r),
    h('div.grow.col', { style: { gap: '4px', minWidth: 0 } },
      h('div.row', { style: { gap: '8px' } }, h('div.dl-title.ellipsis', r.title),
        pending && r.need.desktop ? h('span.badge.signal', { title: 'Pedido pelo Telegram: falta a obra no canal' }, 'Falta no canal') : null,
        pending && r.need.zima ? h('span.badge.signal', { title: 'Pedido por um usuário do Zima: falta a obra na biblioteca de lá' }, 'Falta no Zima') : null,
        !pending ? h('span.badge.ok', icon('check'), 'Atendido') : null),
      h('div.small.faint.ellipsis', [r.author, REQUEST_KIND_LABEL[r.kind], r.year].filter(Boolean).join(' · ') || 'Sem autor informado'),
      h('div.small.muted.ellipsis', { title: who(r) }, `${r.count > 1 ? `${plural(r.requesters.length, 'pessoa', 'pessoas')}: ` : ''}${who(r)} · ${relativeTime(r.lastAt)}`)),
    h('div.row', { style: { gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' } },
      pending ? button('Buscar nos sites', { size: 'small', kind: 'primary', iconName: 'search', title: 'Procura esta obra no Prowlarr, no CapybaraBR e no Amigos Share', onClick: () => searchSources(r) }) : null,
      pending ? button('Buscar no Telegram', { size: 'small', iconName: 'send', title: 'Procura esta obra nos canais e grupos da sua pasta do Telegram', onClick: () => searchTelegram(r) }) : null,
      pending ? button('Colocar arquivo…', { size: 'small', iconName: 'file-in', title: 'Escolhe um arquivo do computador para atender o pedido', onClick: () => addFile(r) }) : null,
      button('', { size: 'small', kind: 'ghost danger', iconName: 'trash', title: 'Excluir o pedido', onClick: () => remove(r) })));
}

function offPage() {
  return emptyState('inbox', 'Os pedidos estão desligados',
    'Com os pedidos ligados, quem lê pode pedir um livro, uma HQ ou uma revista que não está no acervo. No leitor de desktop e no Android o pedido chega por mensagem do Telegram a esta conta; no visualizador do Zima, pela pasta da biblioteca. Uma nota fica no canal dizendo aos leitores para quem mandar.',
    busyButton('Ligar os pedidos', { kind: 'primary', iconName: 'check', busyLabel: 'Ligando…' }, async () => {
      const st = await api.requests.setEnabled(true);
      if (apply(st)) { toast('success', `Pedidos ligados. Eles chegam para @${R.account.username}.`); repaintImpl(); }
    }));
}

export function requestsView() {
  if (!R.loaded && !R.loading) setTimeout(() => load({ fresh: true }), 0);
  if (!R.loaded) return { body: h('div.page', h('div.empty-line', icon('loader'), 'Lendo os pedidos…'), h('div.progress.signal.indeterminate', h('div'))) };
  if (!R.enabled) return { body: h('div.page', offPage()) };

  const pending = R.list.filter((r) => r.status === 'pending');
  const done = R.list.filter((r) => r.status === 'done');
  const shown = R.filter === 'done' ? done : pending;
  const tabs = h('div.segmented', [['pending', `Pendentes (${pending.length})`], ['done', `Atendidos (${done.length})`]].map(([k, label]) =>
    h(`button${R.filter === k ? '.active' : ''}`, { type: 'button', onclick: () => { R.filter = k; repaintImpl(); } }, label)));
  const actions = [
    busyButton('', { size: 'small', kind: 'ghost', iconName: 'refresh', title: 'Atualizar a lista' }, () => load({ fresh: true })),
    busyButton('Desligar', { size: 'small', kind: 'ghost', title: 'Desliga os pedidos: a nota sai do canal e os leitores deixam de ver a opção de pedir' }, async () => {
      if (!(await confirmDialog({ title: 'Desligar os pedidos?', message: 'A nota sai do canal e a opção de pedir some dos leitores. Os pedidos já feitos continuam nas conversas e voltam a aparecer se você ligar de novo.', confirmLabel: 'Desligar' }))) return;
      const st = await api.requests.setEnabled(false);
      if (apply(st)) repaintImpl();
    }),
  ];
  const s = R.summary || {};
  return {
    actions,
    body: h('div.page',
      s.error ? banner('warn', 'O Telegram não respondeu', `Os pedidos do leitor de desktop e do Android podem estar desatualizados. ${s.error}`) : null,
      s.zimaError ? banner('warn', 'A pasta do Zima não respondeu', `Os pedidos dos usuários do Zima podem estar desatualizados. ${s.zimaError}`) : null,
      h('div.page-head', tabs, h('span.spacer'),
        h('span.count-label', `chegam para @${R.account.username || '—'}${R.zima.configured ? ' e pela biblioteca do Zima' : ''}`)),
      h('p.small.muted', 'Buscar nos sites procura a obra no Prowlarr, no CapybaraBR e no Amigos Share; Buscar no Telegram, nos canais e grupos da sua pasta; Colocar arquivo usa um arquivo do computador. O pedido fica atendido sozinho quando a obra entra no acervo, e quem pediu é avisado no próprio app.'),
      h('div.panel.pad', shown.length ? h('div.dl-list', shown.map(row))
        : R.filter === 'done' ? h('div.empty-line', icon('check'), 'Nenhum pedido atendido ainda.') : h('div.empty-line', icon('inbox'), 'Nenhum pedido esperando.'))),
  };
}
