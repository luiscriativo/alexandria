// O Telegram na interface do servidor: o cartão de Configurações (credenciais, login por QR e
// canal — as mesmas peças dos apps de desktop, shared/setup.js), a situação de cada obra do
// Acervo em relação ao canal, os botões de enviar / atualizar / trazer para o HD e os avisos
// de andamento. Nada vai para o Telegram sem um clique.
import { api } from './api.js';
import { h, clear, icon, button, busyButton, toast, banner, confirmDialog, countdown } from './shared/ui.js';
import { credentialsForm, importButton, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { coverEl } from './shared/widgets.js';
import { displayTitle, numberLabel, KIND_LABEL } from './shared/catalog-view.js';
import { formatBytes, plural } from './shared/format.js';

/** Estado do Telegram nesta aba. */
export const T = {
  st: null,      // resposta de channel:state (situação da conta, do catálogo, da fila e de cada obra)
  scope: 'hd',   // o que o Acervo mostra: 'hd' (no meu HD) ou 'remote' (só no Telegram)
};

let host = { repaint: () => {}, go: () => {}, view: () => null, libraryOk: () => false };
export function setTelegramHost(x) { host = { ...host, ...x }; }

export async function loadChannel() {
  const r = await api.channel.state();
  if (r?.ok) T.st = r;
}

export const tgConfigured = () => !!T.st?.tg?.hasCredentials;
export const tgReady = () => !!T.st?.ready;
export const remoteWorks = () => (T.st?.remote || []).map((r) => ({ ...r, remote: true }));
export const remoteById = (id) => { const r = (T.st?.remote || []).find((x) => x.id === id); return r ? { ...r, remote: true } : null; };
export const stateOf = (id) => T.st?.states?.[id] || null;
const fail = (r, fallback) => { if (!r?.canceled) toast('error', r?.error || fallback); };
const fmt = (f) => String(f || '?').toUpperCase();

// ── Avisos do servidor ───────────────────────────────────────────────────

let wired = false;
export function wireTelegramEvents() {
  if (wired) return;
  wired = true;
  installPasswordPrompt();
  api.on('channel:state', (st) => {
    const before = T.st;
    // A lista do que só está no canal só vem quando mudou; senão vale a que já está aqui
    if (!('remote' in st)) st.remote = before?.remote || [];
    T.st = st;
    if (T.scope === 'remote' && !st.remote.length && !st.bringing) T.scope = 'hd';
    paintCard();
    const v = host.view();
    if (document.querySelector('.modal-backdrop')) return;
    if (v === 'library') {
      // Só o andamento de um envio mudou: troca os selos e as faixas, sem redesenhar a lista
      const sameSet = before && Object.keys(before.states || {}).length === Object.keys(st.states || {}).length && (before.remote || []).length === st.remote.length && before.ready === st.ready;
      if (sameSet) { refreshBadges(); paintStrips(); refreshSection(); } else host.repaint({ keepScroll: true });
    } else if (v === 'import') host.repaint({ chrome: true });
  });
  api.on('tg:status', (tg) => { if (T.st) T.st.tg = tg; else T.st = { ok: true, tg, ready: false, states: null, remote: [], queue: { jobs: [] }, catalog: {}, bringing: null }; paintCard(); });
  api.on('channel:bring', (p) => {
    const el = document.getElementById('tg-bring-text');
    if (el) el.textContent = `Trazendo do Telegram ${Math.min(p.done + 1, p.total)} de ${p.total}: ${p.title} · ${p.percent}%`;
    const bar = document.getElementById('tg-bring-bar');
    if (bar) bar.style.width = `${p.percent}%`;
  });
}

// ── Configurações ────────────────────────────────────────────────────────

let card = null; // { el, phase, dispose } — o cartão continua o mesmo enquanto a etapa não muda (o QR não recomeça)

function phaseOf(tg) {
  if (!tg) return 'loading';
  if (!tg.hasCredentials) return 'credentials';
  if (tg.state === 'ready') return tg.channelId ? (tg.channel || tg.channelError ? 'ready' : 'opening') : 'channel';
  if (['logged-out', 'awaiting-password', 'awaiting-code'].includes(tg.state)) return 'login';
  return tg.state === 'error' ? 'error' : 'connecting';
}

const HOW_CREDS = () => h('ol.claude-steps',
  h('li', 'Se você já usa o ', h('b', 'Alexandria Admin'), ' no computador, o caminho mais curto: nele, abra ', h('b', 'Configurações › Telegram'), ', gere o arquivo ', h('code', 'configuracao.alexandria'), ' e use o botão ', h('b', 'Usar arquivo de configuração'), ' aqui embaixo. Ele traz as credenciais e o canal.'),
  h('li', 'Senão, crie as credenciais uma vez em ', h('code', 'my.telegram.org'), ' › ', h('b', 'API development tools'), ' e copie o ', h('code', 'api_id'), ' e o ', h('code', 'api_hash'), ' para os campos abaixo.'),
  h('li', 'Depois é só entrar com a sua conta (QR code pelo celular) e escolher o canal do acervo.'));

function buildCard(phase) {
  const tg = T.st?.tg;
  const settings = { apiId: tg?.apiId ?? '', has_apiHash: !!tg?.hasCredentials };
  const refresh = async () => { await loadChannel(); paintCard(true); };
  const head = (badge) => h('div.row', h('h2.grow', 'Telegram'), badge);
  const intro = h('p', 'Opcional. O acervo fica no HD e funciona sem o Telegram. Ligando a sua conta, você pode ', h('b', 'enviar obras ao seu canal'), ' quando quiser (nunca sozinho), ver o que já está lá e trazer para o HD. O Alexandria Admin e o leitor de desktop continuam funcionando no mesmo canal.');
  let dispose = null;
  let body;
  if (phase === 'loading') body = [head(h('span.badge.outline', 'conferindo…')), h('div.skeleton', { style: { height: '70px' } })];
  else if (phase === 'credentials') {
    body = [head(h('span.badge.outline', 'não configurado')), intro, h('div.label', 'Como ligar'), HOW_CREDS(),
      credentialsForm({ settings, compact: true, showImport: false, onSaved: refresh }),
      h('div.row', importButton(refresh))];
  } else if (phase === 'login') {
    const panel = loginPanel({ accountHint: 'Entre com a conta do Telegram que administra o canal do acervo.', onLoggedIn: async (u) => { toast('success', `Conectado como ${u?.name || 'você'}.`); await refresh(); } });
    dispose = () => panel.dispose();
    body = [head(h('span.badge.warn', 'falta entrar')), intro, panel.el,
      h('details.reset-help', h('summary', 'Trocar as credenciais'), h('div', { style: { marginTop: '10px' } }, credentialsForm({ settings, compact: true, onSaved: refresh })))];
  } else if (phase === 'channel') {
    body = [head(h('span.badge.warn', 'falta o canal')), intro, accountCard(tg, { onLogout: logout }),
      h('div.label', 'Canal do acervo'),
      h('p.small.muted', 'Escolha o canal privado onde as obras ficam. Se você já usa o Alexandria Admin, é o mesmo canal dele.'),
      channelPicker({ selectedId: tg.channelId, requireAdmin: true, onSelected: refresh }).el];
  } else if (phase === 'ready') {
    const c = T.st?.catalog || {};
    const n = (T.st?.remote || []).length + Object.values(T.st?.states || {}).filter((s) => s.state !== 'local').length;
    const line = tg.channelError ? banner('error', 'O canal não abriu', tg.channelError)
      : c.conflict ? banner('warn', 'A mesma obra foi editada aqui e em outro app', 'Abra o Acervo para escolher qual versão fica.')
        : c.pausedUntil > Date.now() ? banner('warn', 'O Telegram pediu uma pausa', h('span', 'Foram muitos envios em pouco tempo. O catálogo é publicado sozinho em ', countdown(c.pausedUntil), '. Não precisa fazer nada; as obras e os envios ficam guardados.'))
        : c.state === 'error' ? banner('error', 'A última publicação no canal falhou', `${c.error || ''} O servidor tenta de novo sozinho.`)
          : c.state === 'offline' ? banner('warn', 'Não foi possível ler o catálogo do canal', c.error || '')
            : banner('ok', `Canal "${tg.channel?.title || tg.channelTitle}"`, `${plural(n, 'obra', 'obras')} no catálogo do canal. Nada é enviado sem você pedir: use "Enviar ao Telegram" no Acervo.`);
    const picker = h('div');
    body = [head(h(`span.badge.${tg.channelError ? 'err' : 'ok'}`, tg.channelError ? 'canal com problema' : 'conectado')), intro, accountCard(tg, { onLogout: logout }), line,
      h('div.row.wrap', { style: { gap: '8px' } },
        busyButton('Ler o canal de novo', { iconName: 'refresh', busyLabel: 'Lendo o canal…', disabled: !tgReady(), title: 'Traz agora o que mudou no canal (por exemplo, pelo Alexandria Admin)' }, async () => {
          const r = await api.channel.refresh();
          if (r?.ok) { T.st = r; toast('success', 'Catálogo do canal conferido.'); paintCard(true); } else fail(r, 'Não foi possível ler o canal.');
        }),
        button('Trocar de canal', { iconName: 'edit', onClick: () => { clear(picker, h('div.label', { style: { marginTop: '6px' } }, 'Escolher outro canal'), channelPicker({ selectedId: tg.channelId, requireAdmin: true, onSelected: refresh }).el); } })),
      picker];
  } else if (phase === 'error') {
    body = [head(h('span.badge.err', 'sem conexão')), intro, banner('error', 'Não foi possível conectar ao Telegram', tg.error || 'Confira a internet do servidor no Diagnóstico.'),
      h('div.row', busyButton('Tentar de novo', { kind: 'primary', iconName: 'refresh', busyLabel: 'Conectando…' }, async () => { await api.tg.connect(); await refresh(); })),
      h('details.reset-help', h('summary', 'Trocar as credenciais'), h('div', { style: { marginTop: '10px' } }, credentialsForm({ settings, compact: true, onSaved: refresh })))];
  } else {
    body = [head(h('span.badge.outline', phase === 'opening' ? 'abrindo o canal…' : 'conectando…')), intro, h('div.row', h('span.led.busy'), h('span.muted.grow', phase === 'opening' ? 'Abrindo o canal e lendo o catálogo…' : 'Conectando ao Telegram…'),
        busyButton('Tentar de novo', { size: 'small', kind: 'ghost', iconName: 'refresh', busyLabel: 'Conectando…' }, async () => { await api.tg.connect(); await refresh(); }))];
  }
  return { el: h('div.card.set-card.claude-card.tg-card', body), phase, dispose };
}

async function logout() {
  const ok = await confirmDialog({ title: 'Sair desta conta do Telegram?', message: 'O acervo do HD não muda. Para enviar obras ou ver o que está no canal, será preciso entrar de novo. Envios em andamento param.', confirmLabel: 'Sair', danger: true });
  if (!ok) return;
  const r = await api.tg.logout();
  if (!r?.ok) fail(r, 'Não foi possível sair.');
  await loadChannel();
  paintCard(true);
}

/** Atualiza o cartão das Configurações se ele está na tela e a etapa mudou (ou force). */
function paintCard(force = false) {
  if (!card || !card.el.isConnected) return;
  const phase = phaseOf(T.st?.tg);
  if (!force && phase === card.phase) return;
  // Durante o login a conexão oscila ("conectando") por dentro: o painel do QR continua o mesmo
  if (!force && card.phase === 'login' && phase === 'connecting') return;
  const old = card;
  old.dispose?.();
  card = buildCard(phase);
  old.el.replaceWith(card.el);
}

/** O cartão do Telegram nas Configurações. */
export function telegramCard() {
  const phase = phaseOf(T.st?.tg);
  if (!T.st) loadChannel().then(() => paintCard());
  if (card && card.phase === 'login' && ['login', 'connecting'].includes(phase)) return card.el; // o QR em andamento continua o mesmo
  card?.dispose?.();
  card = buildCard(phase);
  return card.el;
}

// ── Acervo: o que mostrar e a situação de cada obra ──────────────────────

/** "No meu HD" × "Só no Telegram" (só aparece quando há algo no canal que não está no HD). */
export function scopeToggle(localCount) {
  const remote = (T.st?.remote || []).length;
  if (!remote && T.scope === 'hd') return null;
  const opt = (v, label) => h(`button${T.scope === v ? '.active' : ''}`, { type: 'button', onclick: () => { T.scope = v; host.clearSelection?.(); host.repaint(); } }, label);
  return h('div.segmented', { title: 'O Acervo mostra o que está no HD; o que só existe no canal do Telegram fica à parte' }, opt('hd', `No meu HD (${localCount})`), opt('remote', `Só no Telegram (${remote})`));
}

const BADGE = {
  sending: (s) => ['info', 'send', s.percent ? `enviando ${s.percent}%` : 'na fila', s.detail || 'Indo para o Telegram'],
  failed: (s) => ['err', 'alert', 'envio falhou', s.error || 'O envio ao Telegram falhou'],
  synced: () => ['ok', 'send', 'no Telegram', 'Está no canal, igual ao HD'],
  'changed-here': () => ['warn', 'upload', 'atualizar', 'Mudou aqui depois do envio: o canal ainda tem a versão anterior'],
  'changed-there': () => ['info', 'download', 'mudou no canal', 'Foi alterada no canal por outro app'],
  'changed-both': () => ['warn', 'alert', 'mudou nos dois', 'Foi alterada aqui e também no canal'],
};

/** Selo da obra na grade (as que estão só no HD não ganham selo: é o normal). */
export function tgBadge(w) {
  if (w.remote) return h('span.badge.info.tg-badge', { title: 'Está no canal do Telegram e não no HD' }, icon('send'), 'só no Telegram');
  const s = stateOf(w.id);
  const b = s && BADGE[s.state]?.(s);
  if (!b) return null;
  return h(`span.badge.${b[0]}.tg-badge`, { title: b[3], dataset: { tg: w.id } }, icon(b[1]), b[2]);
}

function refreshBadges() {
  for (const el of document.querySelectorAll('.tile[data-work]')) {
    const id = el.dataset.work;
    const slot = el.querySelector('.tg-slot');
    if (slot) clear(slot, tgBadge({ id }));
  }
}

// ── Acervo: faixas de aviso (conflito, envio, trazendo) ──────────────────

function stripsContent() {
  const st = T.st;
  if (!st || !tgConfigured()) return [];
  const out = [];
  const c = st.catalog?.conflict;
  if (c) {
    const what = c.massRemoval ? `O catálogo do canal perdeu ${plural(c.massRemoval, 'obra', 'obras')} de uma vez${c.writer ? ` (publicado por ${c.writer})` : ''}.` : `${plural(c.count, 'obra foi editada', 'obras foram editadas')} aqui e também em outro app${c.writer ? ` (${c.writer})` : ''}: ${c.titles.join(', ')}${c.count > c.titles.length ? '…' : ''}.`;
    const choose = async (choice) => { const r = await api.channel.resolveConflict(choice); if (!r?.ok) fail(r, 'Não foi possível resolver.'); else { await loadChannel(); host.repaint({ keepScroll: true }); } };
    out.push(h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', 'O catálogo do canal mudou em outro app'), h('div.text', `${what} Enquanto você não escolher, nada é publicado no canal.`)),
      button('Ficar com o do canal', { size: 'small', onClick: () => choose('remote') }), button('Ficar com o daqui', { size: 'small', kind: 'primary', onClick: () => choose('local') })));
  }
  const q = st.queue;
  if (q?.current) {
    out.push(h('div.cat-progress.on', icon('send'), h('span.led.busy'),
      h('span.grow.ellipsis', `Enviando ao Telegram: ${q.current.label} · ${q.current.percent || 0}%${q.active > 1 ? ` · mais ${q.active - 1} na fila` : ''}`),
      h('div.progress.signal', { style: { width: '160px' } }, h('div', { style: { width: `${q.current.percent || 0}%` } })),
      button('Cancelar', { size: 'small', iconName: 'x', title: 'Cancela o envio desta obra', onClick: () => { const j = q.jobs.find((x) => x.id === q.current.id); if (j?.workId) api.channel.cancel(j.workId); } })));
  } else if (q?.active && q.paused) {
    out.push(banner('info', `${plural(q.active, 'envio esperando', 'envios esperando')} o Telegram conectar`, 'Eles continuam sozinhos quando a conta e o canal estiverem abertos.'));
  }
  const b = st.bringing;
  if (b) {
    const cur = b.current;
    out.push(h('div.cat-progress.on', icon('download'), h('span.led.busy'),
      h('span.grow.ellipsis', { id: 'tg-bring-text' }, cur ? `Trazendo do Telegram ${Math.min(b.done + 1, b.total)} de ${b.total}: ${cur.title} · ${cur.percent}%` : `Trazendo do Telegram ${Math.min(b.done + 1, b.total)} de ${b.total}…`),
      h('div.progress', { style: { width: '160px' } }, h('div', { id: 'tg-bring-bar', style: { width: `${cur?.percent || 0}%` } })),
      button('Parar', { size: 'small', iconName: 'x', onClick: () => api.channel.cancelBring() })));
  }
  if (st.tg?.state === 'ready' && st.tg.channelError) out.push(banner('error', 'O canal do Telegram não abriu', st.tg.channelError, button('Abrir Configurações', { size: 'small', onClick: () => host.go('settings') })));
  return out;
}

export function telegramStrips() { return h('div.tg-strips.col', { style: { gap: '10px' } }, stripsContent()); }
function paintStrips() { const el = document.querySelector('.tg-strips'); if (el) clear(el, stripsContent()); }

// ── Acervo: botões das obras marcadas ────────────────────────────────────

async function send(ids) {
  const r = await api.channel.send(ids);
  if (!r?.ok) { fail(r, 'Não foi possível enviar ao Telegram.'); return; }
  if (r.queued) toast('success', `${plural(r.queued, 'obra indo', 'obras indo')} para o Telegram.`);
  if (r.skipped?.length) toast('warn', `${plural(r.skipped.length, 'obra ficou', 'obras ficaram')} de fora: ${r.skipped[0].title} (${r.skipped[0].reason}).`);
}

/** "Enviar ao Telegram (n)" para as marcadas que ainda estão só no HD. */
export function sendButton(ids) {
  if (!tgConfigured()) return null;
  const todo = ids.filter((id) => stateOf(id)?.state === 'local');
  if (!todo.length) return null;
  return busyButton(`Enviar ao Telegram (${todo.length})`, { size: 'small', iconName: 'send', busyLabel: 'Enviando…', disabled: !tgReady(), title: tgReady() ? 'Envia a capa, a ficha e o arquivo de cada obra ao canal' : 'O Telegram não está conectado' }, () => send(todo));
}

async function bring(ids) {
  if (!host.libraryOk()) { toast('error', 'A biblioteca não está ligada: não dá para gravar no HD.'); return; }
  const list = ids.map(remoteById).filter(Boolean);
  const size = list.reduce((n, r) => n + (r.size || 0), 0);
  if (list.length > 1 || size > 500 * 1024 * 1024) {
    const ok = await confirmDialog({ title: `Trazer ${plural(list.length, 'obra', 'obras')} para o HD?`, message: `São cerca de ${formatBytes(size)} baixados do Telegram para o acervo no HD. Dá para parar no meio; o que já chegou fica.`, confirmLabel: 'Trazer' });
    if (!ok) return;
  }
  const r = await api.channel.bring(ids);
  if (!r?.ok) fail(r, 'Não foi possível trazer do Telegram.');
}

export function bringButton(ids) {
  const todo = ids.filter((id) => remoteById(id)?.hasFile);
  if (!todo.length) return null;
  return busyButton(`Trazer para o HD (${todo.length})`, { size: 'small', kind: 'primary', iconName: 'download', busyLabel: 'Pedindo…', disabled: !tgReady() || !host.libraryOk() }, () => bring(todo));
}

// ── Ficha da obra do HD: a seção "Telegram" ──────────────────────────────

const WHAT = { dados: 'os dados', capa: 'a capa', arquivo: 'o arquivo' };
const whatText = (list) => (list || []).map((x) => WHAT[x] || x).join(', ').replace(/, ([^,]*)$/, ' e $1');

function sectionContent(w) {
  if (!T.st) return [h('div.small.faint', 'Conferindo o Telegram…')];
  if (!tgConfigured()) return [h('div.small.muted', 'Opcional: ligue a sua conta para enviar esta obra ao seu canal.'), h('div.row', button('Configurar o Telegram', { size: 'small', iconName: 'send', onClick: () => host.go('settings') }))];
  if (!tgReady()) return [h('div.small.muted', T.st.tg?.channelError || 'O Telegram não está conectado agora.'), h('div.row', button('Abrir Configurações', { size: 'small', onClick: () => host.go('settings') }))];
  const s = stateOf(w.id);
  if (!s) return [h('div.small.faint', 'Conferindo…')];
  const act = (label, opts, fn, done) => busyButton(label, { size: 'small', ...opts }, async () => {
    const r = await fn();
    if (!r?.ok) { fail(r, 'Não foi possível concluir.'); return; }
    if (r.work) host.putWork?.(r.work);
    if (done) toast('success', done);
    await loadChannel();
    host.repaint({ keepScroll: true });
  });
  const pushBtn = (kind = 'primary') => act('Atualizar no Telegram', { kind, iconName: 'upload', busyLabel: 'Atualizando…', title: 'O canal passa a ter os dados (e a capa) que estão aqui' }, () => api.channel.push(w.id), 'Canal atualizado.');
  const pullBtn = (kind = '') => act('Usar os dados do canal', { kind, iconName: 'download', busyLabel: 'Trazendo…', disabled: !host.libraryOk(), title: 'A ficha (e a capa) daqui passam a ser as do canal' }, () => api.channel.pull(w.id), 'Ficha atualizada com os dados do canal.');
  const line = (kind, text) => h('div.row.tg-line', h(`span.led.${kind}`), h('span.grow', text));
  switch (s.state) {
    case 'local':
      return [line('idle', 'Só no HD. Não foi enviada ao Telegram.'), s.error ? h('div.small.error-text', `A última tentativa falhou: ${s.error}`) : null,
        h('div.row', act('Enviar ao Telegram', { iconName: 'send', busyLabel: 'Enviando…', disabled: !!w.missing, title: 'Envia a capa, a ficha e o arquivo ao canal' }, () => api.channel.send([w.id])))];
    case 'sending':
      return [s.pauseUntil > Date.now()
        ? h('div.row.small', { style: { gap: '6px' } }, h('span.led.busy'), h('span', 'O Telegram pediu uma pausa por excesso de envios: volta sozinho em ', countdown(s.pauseUntil), '.'))
        : line('busy', `${s.detail || 'Enviando ao Telegram…'}${s.percent ? ` · ${s.percent}%` : ''}`),
        h('div.progress.signal', h('div', { style: { width: `${s.percent || 0}%` } })),
        h('div.row', button('Cancelar o envio', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => api.channel.cancel(w.id) }))];
    case 'failed':
      return [line('error', 'O envio ao Telegram não terminou.'), h('div.small.error-text', s.error || ''),
        h('div.row.wrap', { style: { gap: '6px' } }, act('Tentar de novo', { kind: 'primary', iconName: 'refresh', busyLabel: 'Tentando…' }, () => api.channel.retry(w.id)))];
    case 'synced':
      return [line('ok', 'No Telegram, igual ao HD.')];
    case 'changed-here':
      return [line('warn', `Mudou aqui depois do envio (${whatText(s.what)}). O canal ainda tem a versão anterior.`), h('div.row', pushBtn())];
    case 'changed-there':
      return [line('warn', `Foi alterada no canal por outro app (${whatText(s.what)}).`), h('div.row.wrap', { style: { gap: '6px' } }, pullBtn('primary'), pushBtn(''))];
    default:
      return [line('warn', `Mudou aqui e também no canal (${whatText(s.what)}). Escolha qual versão fica.`), h('div.row.wrap', { style: { gap: '6px' } }, pushBtn(''), pullBtn(''))];
  }
}

export function telegramSection(w) {
  return h('div.insp-section.tg-section', { dataset: { tgWork: w.id } }, h('div.label', 'Telegram'), h('div.col.tg-body', { style: { gap: '8px' } }, sectionContent(w)));
}

function refreshSection() {
  const el = document.querySelector('.tg-section[data-tg-work]');
  const w = el && host.workById?.(el.dataset.tgWork);
  if (el && w) clear(el.querySelector('.tg-body'), sectionContent(w));
}

// ── Ficha de uma obra que só está no Telegram ────────────────────────────

export function remoteInspector(r) {
  const cover = r.cover ? `/media/capa/canal-${r.cover}` : null;
  const rows = [['Tipo', KIND_LABEL[r.kind]], ['Série', r.series ? `${r.series}${numberLabel(r) ? ` ${numberLabel(r)}` : ''}` : ''], ['Autoria', (r.authors || []).join(', ')], ['Arte', (r.artists || []).join(', ')], ['Editora', r.publisher], ['Ano', r.year], ['Gênero', r.category], ['Tags', (r.tags || []).join(', ')]].filter(([, v]) => v);
  return h('div.panel-body.work-insp',
    h('div.panel-hero',
      h('div.panel-cover', coverEl(r, cover, { lazy: false, cls: 'lifted' })),
      h('div.col', { style: { gap: '7px', minWidth: 0 } },
        h('div.label', 'Só no Telegram'),
        h('div.panel-title', displayTitle(r)),
        h('div.small.faint', [(r.formats || [r.format]).map(fmt).join(' + '), r.pages ? `${r.pages} páginas` : '', formatBytes(r.size || 0)].filter(Boolean).join(' · ')))),
    banner('info', 'Esta obra está no canal, não no HD', r.hasFile ? 'Para ler aqui ou editar a ficha, traga-a para o acervo: o arquivo, a capa e a ficha são baixados do Telegram.' : 'O arquivo dela ainda está chegando ao canal (enviado por outro app). Tente trazer daqui a pouco.'),
    h('div.insp-section', h('div.row', busyButton('Trazer para o HD', { kind: 'primary', iconName: 'download', busyLabel: 'Pedindo…', disabled: !r.hasFile || !tgReady() || !host.libraryOk() }, () => bring([r.id])))),
    h('div.insp-section', h('div.label', 'Dados no canal'),
      h('dl.kv', rows.flatMap(([k, v]) => [h('dt', k), h('dd', String(v))])),
      r.description ? h('p.small.muted', { style: { marginTop: '10px', lineHeight: 1.55 } }, r.description) : null,
      h('p.small.faint', { style: { marginTop: '10px' } }, 'A ficha das obras que só estão no canal é editada pelo Alexandria Admin, ou aqui depois de trazer para o HD.')));
}

// ── Importação: a obra já está no canal ──────────────────────────────────

/** Aviso na ficha da obra da lista que já existe no canal (e não no HD). resolve(id, 'link' | 'new'). */
export function channelDupPanel(d, resolve) {
  const m = d.duplicateOf;
  const t = `"${m.title}"`;
  const small = (label, res, kind = '') => button(label, { size: 'small', kind, onClick: () => resolve(d.id, res) });
  const box = (kind, title, text, ...actions) => h(`div.banner.${kind}.dup-banner`, icon(kind === 'warn' ? 'alert' : 'send'), h('div.grow', h('div.title', title), h('div.text', text), h('div.row.wrap', { style: { gap: '6px', marginTop: '8px' } }, actions)));
  if (m.action === 'link') return box('info', 'É a mesma obra que já está no seu canal', `${t} já está no Telegram${m.type === 'same' ? ' com este mesmo arquivo' : ''}. Ao guardar, o arquivo entra no HD ligado à obra do canal, com a ficha de lá — sem criar outra nem reenviar nada.`, small('Cadastrar como outra obra', 'new', 'ghost'));
  if (m.action === 'new') return box('info', 'Entra como obra separada', `Parece com ${t}, que está no seu canal do Telegram, mas você escolheu cadastrar à parte.`, small('É a mesma obra do canal', 'link'));
  return box('warn', 'Parece uma obra que já está no seu canal', `${t} está no Telegram (e não no HD). É a mesma obra? Se for, o arquivo entra no HD ligado a ela, com a ficha de lá.`, small('É a mesma obra', 'link', 'primary'), small('É outra obra', 'new'));
}

/** Selo da linha da importação quando a obra já está no canal. */
export function channelDupBadge(d) {
  const m = d.duplicateOf;
  if (!m?.channel) return null;
  if (m.action === 'ask') return h('span.badge.warn', { title: `Parece com "${m.title}", que já está no seu canal do Telegram: abra a ficha e diga se é a mesma obra.` }, icon('alert'), 'já no Telegram?');
  if (m.action === 'link') return h('span.badge.info', { title: `É "${m.title}", que já está no canal: entra no HD ligada a ela.` }, icon('send'), 'liga ao canal');
  return h('span.badge.outline', { title: `Parece com "${m.title}" do canal, mas entra como obra separada.` }, 'obra separada');
}
