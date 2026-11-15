// O Claude na interface do servidor: o cartão de Configurações (com o passo a passo do login),
// a barra de andamento da pesquisa, os botões da importação e do acervo e as caixas de
// conferência (sugestões para uma obra e o lote de revisão) — o mesmo desenho do Admin.
import { api } from './api.js';
import { h, icon, button, busyButton, toast, banner, confirmDialog, modal } from './shared/ui.js';
import { coverEl } from './shared/widgets.js';
import { displayTitle } from './shared/catalog-view.js';
import { plural } from './shared/format.js';

/** Estado do Claude nesta aba. */
export const K = {
  status: null,       // { installed, version, hasToken, tokenHint, tokenAt, test, claudeOn, claudeModel, … }
  job: null,          // pesquisa em andamento no servidor (de qualquer aba)
  last: null,         // como terminou a última pesquisa da importação
  review: undefined,  // { total, reviewed, batch, pending } — undefined: ainda não pedido
  changing: false,    // trocando o código de login (mostra o campo mesmo já havendo um)
};

let host = { repaint: () => {}, go: () => {}, view: () => null, libraryOk: () => false, workById: () => null, coverUrl: () => null, putWork: () => {} };
export function setClaudeHost(x) { host = { ...host, ...x }; }

function take(r) {
  if (!r || r.ok === false || typeof r.installed !== 'boolean') return false;
  const { job, last, ok, ...status } = r;
  K.status = status;
  K.job = job || null;
  K.last = last || null;
  return true;
}

export async function loadClaude() {
  take(await api.claude.status());
}

/** Dá para pesquisar agora? Senão, o motivo em poucas palavras. */
export function claudeBlock() {
  const s = K.status;
  if (!s) return 'Conferindo o Claude…';
  if (!s.claudeOn) return 'A pesquisa com o Claude está desligada nas Configurações.';
  if (!s.installed) return 'O Claude Code não está instalado neste servidor.';
  if (!s.hasToken) return 'Falta o login da sua conta do Claude (Configurações › Claude).';
  return '';
}
const usable = () => !claudeBlock();
/** A pesquisa foi desligada de propósito: os botões somem em vez de convidar a configurar. */
const hidden = () => K.status && !K.status.claudeOn;

const dateTime = (iso) => { const t = Date.parse(iso || ''); return t ? new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : ''; };
const showError = (r, fallback) => { if (r?.canceled) return; toast('error', r?.error || fallback); };

// ── Barra de andamento (em qualquer tela) ────────────────────────────────

export function jobBar() {
  const j = K.job;
  if (!j) return h('div.claude-bar');
  return h('div.claude-bar.on', { role: 'status' },
    icon('sparkles'), h('span.led.busy'),
    h('div.grow', { style: { minWidth: 0 } }, h('div.t.ellipsis', `Claude · ${j.title}`), h('div.small.mono.faint.ellipsis', { id: 'claude-log' }, j.log?.at(-1) || 'Começando…')),
    button('Parar', { size: 'small', iconName: 'x', title: 'Interrompe a pesquisa; nada do que já está nas fichas é desfeito', onClick: () => api.claude.stop() }));
}

function paintJob() {
  const el = document.querySelector('.claude-bar');
  if (el) el.replaceWith(jobBar());
}

export function wireClaudeEvents() {
  api.on('claude:job', (x) => {
    const was = K.job;
    K.job = x.job || null;
    K.last = x.last || null;
    const el = document.getElementById('claude-log');
    // Só mudou o passo: troca o texto sem mexer no resto da tela
    if (was && K.job && was.id === K.job.id && el) { el.textContent = K.job.log?.at(-1) || ''; return; }
    paintJob();
    // Começou ou terminou: os botões e os avisos das listas mudam
    if (['import', 'library'].includes(host.view()) && !document.querySelector('.modal-backdrop')) host.repaint({ keepPanel: true, keepScroll: true });
    if (!K.job && was?.kind === 'review' && K.review !== undefined) api.review.state().then((r) => { if (r?.ok) { K.review = r; if (host.view() === 'library') host.repaint({ keepPanel: true, keepScroll: true }); } });
  });
}

// ── Configurações ────────────────────────────────────────────────────────

const HOW = () => h('ol.claude-steps',
  h('li', h('b', 'No seu computador'), ' (não no Zima), abra um terminal: no Windows, o ', h('b', 'PowerShell'), '; no Mac, o ', h('b', 'Terminal'), '. Ele precisa ter o Claude Code instalado — o mesmo que o Alexandria Admin usa. Se o comando ', h('code', 'claude'), ' não existir, instale com ', h('code', 'npm install -g @anthropic-ai/claude-code'), '.'),
  h('li', 'Digite ', h('code', 'claude setup-token'), ' e aperte Enter. ', copyButton('claude setup-token')),
  h('li', 'O navegador abre pedindo para autorizar. Entre com a ', h('b', 'sua conta do Claude'), ' (plano Pro, Max, Team ou Enterprise) e confirme.'),
  h('li', 'De volta ao terminal, aparece um código comprido — costuma começar com ', h('code', 'sk-ant-oat01-'), '. Copie o código ', h('b', 'inteiro'), ' (no PowerShell: selecione com o mouse e aperte Enter). Se ele ocupar mais de uma linha, copie todas: as quebras de linha são retiradas aqui.'),
  h('li', 'Cole no campo abaixo e clique em ', h('b', 'Guardar e testar'), '. O teste faz um pedido de verdade ao Claude, com uma busca na internet.'));

/**
 * Copia um texto. O jeito moderno (navigator.clipboard) só existe em endereços https ou
 * localhost — e este servidor é aberto pela rede de casa em http://… Por isso o jeito antigo
 * vem em seguida: um campo fora da tela, selecionado e copiado.
 */
async function copyText(text) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* sem permissão: tenta do outro jeito */ }
  }
  const area = h('textarea', { readOnly: true, 'aria-hidden': 'true', tabindex: -1, style: { position: 'fixed', top: '0', left: '-9999px', opacity: '0' } });
  area.value = text;
  const focused = document.activeElement;
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  focused?.focus?.();
  return ok;
}

function copyButton(text) {
  return button('Copiar', { size: 'small', kind: 'ghost', iconName: 'copy', onClick: async () => {
    if (await copyText(text)) toast('success', 'Copiado.');
    else toast('warn', `O navegador não deixou copiar. Selecione e copie à mão: ${text}`);
  } });
}

function badgeOf(s) {
  if (!s) return h('span.badge.outline', 'conferindo…');
  if (!s.installed) return h('span.badge.err', 'não instalado');
  if (!s.claudeOn) return h('span.badge.outline', 'desligado');
  if (!s.hasToken) return h('span.badge.warn', 'falta o login');
  if (!s.test) return h('span.badge.warn', 'login não testado');
  if (!s.test.ok) return h('span.badge.err', 'login recusado');
  return h(`span.badge.${s.test.search ? 'ok' : 'warn'}`, s.test.search ? 'pronto' : 'sem busca na internet');
}

async function runTest(repaint) {
  const r = await api.claude.test();
  if (!take(r)) { showError(r, 'Não foi possível testar o login.'); return; }
  const t = r.test;
  if (t?.ok && t.search) toast('success', 'Login aceito e pesquisa na internet funcionando.');
  else if (t?.ok) toast('warn', t.error || 'O login funciona, mas a busca na internet não respondeu.');
  else toast('error', t?.error || 'O login não foi aceito.');
  repaint();
}

/** O cartão do Claude nas Configurações. repaint() redesenha a tela de Configurações. */
export function claudeCard(repaint) {
  const s = K.status;
  if (!s) {
    loadClaude().then(() => { if (K.status && host.view() === 'settings') repaint(); });
    return h('div.card.set-card', h('h2', 'Claude'), h('div.skeleton', { style: { height: '90px' } }));
  }
  const busy = !!K.job;
  const intro = h('p', 'O Claude pesquisa cada obra na internet e preenche série, número, autores, editora, ano, gênero e sinopse — na importação, numa obra do acervo ou revisando o acervo em lotes. Ele usa a ', h('b', 'sua conta do Claude'), '. Só os nomes dos arquivos e os dados já encontrados vão para ele: nenhum arquivo sai do servidor.');
  const head = h('div.row', h('h2.grow', 'Claude'), badgeOf(s));
  if (!s.installed) {
    return h('div.card.set-card.claude-card', head, intro,
      banner('warn', 'O Claude Code não está nesta instalação', 'A imagem do app que está rodando não traz o Claude Code. Atualize o app Alexandria no ZimaOS para a versão mais recente.'));
  }

  // Login
  let login;
  if (s.hasToken && !K.changing) {
    const t = s.test;
    const line = !t ? ['warn', 'Código guardado, ainda não testado', 'Clique em Testar para conferir se a sua conta aceita o código.']
      : !t.ok ? ['error', 'O login não foi aceito', `${(t.error || '').replace(/^O login não foi aceito: /, '').replace(/ — confira o código de login em Configurações › Claude \((.*)\)\.$/, '. Confira o código: $1.')} (testado em ${dateTime(t.at)})`]
        : t.search ? ['ok', 'Login funcionando', `Conferido em ${dateTime(t.at)}, com pesquisa na internet.`]
          : ['warn', 'Login aceito, mas sem busca na internet', `${t.error || ''} (testado em ${dateTime(t.at)})`];
    login = h('div.col', { style: { gap: '12px' } },
      banner(...line),
      h('div.small.muted', `Código guardado em ${dateTime(s.tokenAt) || '—'}${s.tokenHint ? ` · termina em …${s.tokenHint}` : ''} · vale por um ano a partir do dia em que foi gerado. Fica criptografado na pasta de configurações e não é mostrado de novo.`),
      h('div.row.wrap', { style: { gap: '8px' } },
        busyButton('Testar', { kind: t?.ok ? '' : 'primary', iconName: 'refresh', busyLabel: 'Testando com o Claude…', disabled: busy, title: busy ? 'Espere a pesquisa em andamento terminar' : 'Faz um pedido de verdade ao Claude, com uma busca na internet (leva até um minuto)' }, () => runTest(repaint)),
        button('Trocar o código', { iconName: 'key', onClick: () => { K.changing = true; repaint(); } }),
        button('Apagar o código', { kind: 'ghost danger', iconName: 'trash', disabled: busy, onClick: async () => {
          const ok = await confirmDialog({ title: 'Apagar o login do Claude?', message: 'O código some deste servidor e a pesquisa com o Claude para de funcionar até você colar outro. As fichas já preenchidas não mudam.', confirmLabel: 'Apagar', danger: true });
          if (!ok) return;
          const r = await api.claude.clearToken();
          if (!take(r)) { showError(r, 'Não foi possível apagar o código.'); return; }
          toast('success', 'Código apagado.');
          repaint();
        } })));
  } else {
    const input = h('input.input.mono', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: 'sk-ant-oat01-…', 'aria-label': 'Código do claude setup-token' });
    const error = h('div.form-error', { role: 'alert' });
    const save = busyButton('Guardar e testar', { kind: 'primary', iconName: 'check', busyLabel: 'Testando com o Claude…' }, async () => {
      error.textContent = '';
      if (!input.value.trim()) { error.textContent = 'Cole o código gerado pelo "claude setup-token".'; input.focus(); return; }
      const r = await api.claude.setToken(input.value);
      input.value = '';
      if (!take(r)) { error.textContent = r?.error || 'Não foi possível guardar o código.'; return; }
      K.changing = false;
      await runTest(repaint);
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });
    login = h('div.col', { style: { gap: '12px' } },
      h('div.label', s.hasToken ? 'Trocar o código de login' : 'Como ligar a sua conta'),
      HOW(),
      h('div.field', h('label', 'Código do claude setup-token'), h('div.row', { style: { gap: '8px' } }, h('div.grow', input), save, s.hasToken ? button('Cancelar', { kind: 'ghost', onClick: () => { K.changing = false; repaint(); } }) : null), error),
      h('p.small.faint', 'O código só serve para fazer pedidos ao Claude com a sua conta e vale por um ano. Ele fica criptografado neste servidor, é entregue apenas ao Claude Code na hora de cada pesquisa e não volta para o navegador. Não é uma chave de API: o uso entra no limite do seu plano.'));
  }

  // Preferências
  const saveSetting = async (patch) => {
    const r = await api.claude.settings(patch);
    if (!take(r)) { showError(r, 'Não foi possível salvar.'); repaint(); return false; }
    return true;
  };
  const on = h('input', { type: 'checkbox', checked: !!s.claudeOn, onchange: async (e) => { await saveSetting({ claudeOn: e.target.checked }); repaint(); } });
  const model = h('input.input', { type: 'text', value: s.claudeModel || '', placeholder: 'padrão do Claude Code', spellcheck: false, style: { width: '220px' } });
  model.addEventListener('change', async () => { if (await saveSetting({ claudeModel: model.value })) toast('success', 'Salvo.'); });
  const max = h('input.input', { type: 'number', min: 100, max: 2000, step: 50, value: s.descriptionMax || 600, style: { width: '110px' } });
  max.addEventListener('change', async () => { if (await saveSetting({ descriptionMax: Number(max.value) })) toast('success', 'Salvo.'); });
  const instr = h('textarea.input', { rows: 3, placeholder: 'Ex.: prefira os títulos das edições brasileiras; use "Editora Abril" sem "S.A."' }, s.claudeInstructions || '');
  instr.addEventListener('change', async () => { if (await saveSetting({ claudeInstructions: instr.value })) toast('success', 'Salvo.'); });
  const row = (label, desc, control) => h('div.setting-row', h('div.info', h('div.label', label), desc ? h('div.desc', desc) : null), control);

  return h('div.card.set-card.claude-card', head, intro, login,
    h('div.ledger',
      row('Pesquisar com o Claude', 'Desligado, os botões de pesquisa somem da importação e do acervo.', h('label.switch', on, h('span'))),
      row('Modelo', 'Em branco, o Claude Code escolhe. Ex.: sonnet, opus, haiku.', model),
      row('Tamanho da sinopse', 'Máximo de caracteres que o Claude escreve em cada sinopse.', max),
      h('div.setting-row.col-row', h('div.info', h('div.label', 'Instruções extras'), h('div.desc', 'Vão junto em todo pedido ao Claude.')), instr)),
    h('div.small.faint', `Claude Code ${s.version || '(versão não informada)'} · ${s.path || ''}`));
}

// ── Importação ───────────────────────────────────────────────────────────

/** Selo na linha da obra: os dados vieram do Claude, com que confiança. */
export function draftBadge(d) {
  if (!d.claude) return null;
  const c = d.claude.confidence;
  return h(`span.badge.${c === 'alta' ? 'ok' : c === 'media' ? 'info' : 'outline'}`, { title: d.claude.note || 'Dados pesquisados pelo Claude' }, icon('sparkles'), c);
}

/** Aviso de como terminou a última pesquisa da importação. */
export function importStrip() {
  const c = K.last;
  if (!c || K.job) return null;
  if (c.state === 'error') return h('div.banner.error', icon('alert'), h('div.grow', h('div.title', 'O Claude não conseguiu pesquisar'), h('div.text', c.error)),
    ['AUTH', 'NO_TOKEN', 'OFF'].includes(c.code) ? button('Abrir Configurações', { size: 'small', onClick: () => host.go('settings') }) : null);
  if (c.state === 'done') return h('div.banner.ok', icon('sparkles'), h('div.grow', h('div.title', `Claude: ${plural(c.applied || 0, 'obra pesquisada', 'obras pesquisadas')}`), h('div.text', [c.summary, 'Confira as fichas: o que você editou à mão não foi trocado.'].filter(Boolean).join(' '))));
  return null;
}

/** Botão "Pesquisar com o Claude" da lista de importação. ids: as marcadas (vazio = todas). */
export function suggestDraftsButton(ids, total) {
  if (hidden()) return null;
  const n = ids.length || total;
  if (!usable()) return button('Pesquisar com o Claude', { size: 'small', kind: 'signal-line', iconName: 'sparkles', title: `${claudeBlock()} Clique para configurar.`, onClick: () => host.go('settings') });
  const running = !!K.job;
  return busyButton(running ? 'Claude pesquisando…' : `Pesquisar com o Claude (${n})`, { size: 'small', kind: 'signal-line', iconName: 'sparkles', busyLabel: 'Pesquisando…', disabled: running || !n,
    title: 'O Claude pesquisa estas obras na internet e preenche as fichas. Só os nomes dos arquivos e os dados já encontrados vão para ele.' }, async () => {
    const r = await api.importer.suggest(ids);
    if (r?.ok === false && !r.canceled) toast('error', r.error || 'O Claude não conseguiu pesquisar.');
    else if (r?.ok) toast('success', `${plural(r.applied, 'ficha preenchida', 'fichas preenchidas')} pelo Claude.`);
  });
}

// ── Uma obra do acervo ───────────────────────────────────────────────────

const FIELD_LABEL = { kind: 'Tipo', title: 'Título', originalTitle: 'Título original', series: 'Série', number: 'Nº', volume: 'Volume', authors: 'Autoria', artists: 'Arte', translators: 'Tradução', publisher: 'Editora', year: 'Ano', month: 'Mês', language: 'Idioma', isbn: 'ISBN', category: 'Gênero', tags: 'Tags', description: 'Sinopse', rtl: 'Direita → esquerda', links: 'Links' };
const KIND_PT = { comic: 'HQ', manga: 'Mangá', book: 'Livro', magazine: 'Revista' };
const show = (v, k) => (k === 'kind' ? KIND_PT[v] || '' : Array.isArray(v) ? v.join(', ') : v === true ? 'sim' : v === false ? 'não' : v == null ? '' : String(v));
const CONF_BADGE = { alta: 'ok', media: 'info', baixa: 'outline' };

const suggestTable = (rows) => h('table.data.suggest-table', h('thead', h('tr', h('th', ''), h('th', 'Campo'), h('th', 'Agora'), h('th', 'Sugerido'))), h('tbody', rows));

/** Botão da ficha: pesquisa esta obra e mostra as sugestões para você escolher. */
export function suggestWorkButton(w, onApplied) {
  if (hidden()) return null;
  if (!usable()) return button('Pesquisar com o Claude', { size: 'small', iconName: 'sparkles', title: `${claudeBlock()} Clique para configurar.`, onClick: () => host.go('settings') });
  return busyButton('Pesquisar com o Claude', { size: 'small', iconName: 'sparkles', busyLabel: 'Pesquisando…', disabled: !!K.job || !host.libraryOk(), title: 'O Claude pesquisa esta obra na internet; você escolhe o que usar' }, async () => {
    const r = await api.work.suggest(w.id);
    if (r?.canceled) return;
    if (!r?.ok) { toast('error', r?.error || 'O Claude não conseguiu pesquisar.'); return; }
    const cur = host.workById(w.id) || w;
    const sug = r.suggestion;
    const rows = Object.keys(FIELD_LABEL).filter((k) => k in sug && show(sug[k], k) && show(sug[k], k) !== show(cur[k], k));
    if (!rows.length) { toast('info', `O Claude não achou nada para mudar.${sug.confidence ? ` (confiança ${sug.confidence})` : ''}`); return; }
    const boxes = {};
    const ok = await modal({
      title: 'Sugestões do Claude', iconName: 'sparkles', wide: true,
      body: h('div.col', { style: { gap: '10px' } },
        h('p.small.muted', [r.summary, sug.note, `Confiança: ${sug.confidence}.`, 'O que você editou à mão vem desmarcado.'].filter(Boolean).join(' ')),
        suggestTable(rows.map((k) => h('tr', h('td', (boxes[k] = h('input.check', { type: 'checkbox', checked: cur.sources?.[k] !== 'manual' && (!show(cur[k], k) || sug.confidence !== 'baixa') }))), h('td.label', FIELD_LABEL[k]), h('td.small.faint', show(cur[k], k) || '—'), h('td.small', show(sug[k], k)))))),
      actions: [{ label: 'Cancelar', value: false }, { label: 'Usar os marcados', kind: 'primary', value: true }],
      dismissValue: false,
    });
    if (!ok) return;
    const patch = {};
    for (const k of rows) if (boxes[k].checked) patch[k] = sug[k];
    if (!Object.keys(patch).length) return;
    const res = await api.work.update(w.id, patch, { source: 'claude' });
    if (!res?.ok) { toast('error', res?.error || 'Não foi possível salvar.'); return; }
    host.putWork(res.work);
    toast('success', 'Dados atualizados.');
    onApplied?.(res.work);
  });
}

// ── Revisão do acervo em lotes ───────────────────────────────────────────

export function reviewStrip(all) {
  if (hidden() || !all.length) return null;
  if (K.review === undefined) {
    K.review = null;
    api.review.state().then((r) => { if (r?.ok) { K.review = r; if (host.view() === 'library') host.repaint({ keepPanel: true, keepScroll: true }); } });
  }
  const done = all.filter((w) => w.claudeReview).length;
  const left = all.length - done;
  const pending = K.review?.pending;
  const batch = K.review?.batch || 10;
  const pct = (done / Math.max(1, all.length)) * 100;
  let action;
  if (pending) action = button(`Ver lote revisado (${plural(pending.items.length, 'obra', 'obras')})`, { kind: 'primary', size: 'small', iconName: 'sparkles', onClick: openReview });
  else if (!left) action = h('span.small.faint', 'Todo o acervo já foi revisado');
  else if (!usable()) action = button('Configurar o Claude', { size: 'small', iconName: 'sparkles', title: claudeBlock(), onClick: () => host.go('settings') });
  else action = busyButton(`Revisar com o Claude (próximas ${Math.min(batch, left)})`, { size: 'small', kind: 'signal-line', iconName: 'sparkles', busyLabel: 'Revisando…', disabled: !!K.job || !host.libraryOk(),
    title: 'O Claude pesquisa na internet as obras ainda não revisadas, começando pelas que têm menos dados. Nada muda sem você conferir.' }, runReviewBatch);
  return h('div.toolbar-row.review-strip',
    icon('sparkles'),
    h('span.small', `Revisadas pelo Claude: ${done} de ${all.length}`),
    h('div.review-meter', { title: `${Math.round(pct)}%` }, h('div', { style: { width: `${pct}%` } })),
    h('span.spacer'), action);
}

async function runReviewBatch() {
  const r = await api.review.run();
  if (r?.canceled) return;
  if (!r?.ok) { toast('error', r?.error || 'O Claude não conseguiu revisar.'); return; }
  K.review = r;
  host.repaint({ keepPanel: true, keepScroll: true });
  if (r.empty) { toast('info', 'Não há obras para revisar.'); return; }
  openReview();
}

async function openReview() {
  const p = K.review?.pending;
  if (!p) return;
  const boxes = new Map(); // obra → { campo: caixa de marcar }
  const items = p.items.map((it) => ({ ...it, w: host.workById(it.id) })).filter((it) => it.w);
  const withRows = items.filter((it) => it.rows.length);
  const without = items.filter((it) => !it.rows.length);
  const section = (it) => {
    const b = {};
    boxes.set(it.id, b);
    return h('div.review-item',
      h('div.review-head', h('div.review-cover', coverEl(it.w, host.coverUrl(it.w, true), { label: false })),
        h('div.grow', h('b', displayTitle(it.w)), it.note ? h('div.small.muted', it.note) : null),
        h(`span.badge.${CONF_BADGE[it.confidence] || 'outline'}`, { title: 'Confiança do Claude' }, it.confidence)),
      suggestTable(it.rows.map((r) => h('tr', h('td', (b[r.field] = h('input.check', { type: 'checkbox', checked: r.checked }))),
        h('td.label', FIELD_LABEL[r.field] || r.field), h('td.small.faint', show(r.now, r.field) || '—'), h('td.small', show(r.next, r.field))))));
  };
  const markFills = () => { for (const it of withRows) for (const r of it.rows) if (r.fill) boxes.get(it.id)[r.field].checked = true; };
  const v = await modal({
    title: `Lote revisado pelo Claude · ${plural(items.length, 'obra', 'obras')}`, iconName: 'sparkles', wide: true,
    body: h('div.col.review-body', { style: { gap: '14px' } },
      h('p.small.muted', [p.summary, 'Já vem marcado só o que preenche um campo vazio com confiança alta. Trocar um dado que já existe fica desmarcado; o que você editou à mão não aparece aqui.'].filter(Boolean).join(' ')),
      withRows.length ? h('div.row', button('Marcar todos os campos vazios', { size: 'small', kind: 'ghost', iconName: 'check', onClick: markFills })) : null,
      ...withRows.map(section),
      without.length ? h('p.small.faint', `Sem nada para mudar: ${without.map((it) => displayTitle(it.w)).join(' · ')}.`) : null),
    actions: [{ label: 'Descartar lote', kind: 'ghost danger', value: 'discard' }, { label: 'Depois', value: null }, { label: 'Aplicar marcados', kind: 'primary', value: 'apply' }],
    dismissValue: null,
  });
  if (v === 'discard') {
    const ok = await confirmDialog({ title: 'Descartar este lote?', message: 'As sugestões somem e estas obras não ganham a marca de revisadas: entram de novo nos próximos lotes.', confirmLabel: 'Descartar', danger: true });
    if (!ok) return;
    const r = await api.review.discard();
    if (r?.ok) K.review = r;
    host.repaint({ keepPanel: true, keepScroll: true });
    return;
  }
  if (v !== 'apply') return;
  const choices = {};
  for (const [id, b] of boxes) choices[id] = Object.entries(b).filter(([, el]) => el.checked).map(([k]) => k);
  const r = await api.review.apply(choices);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível aplicar o lote.'); return; }
  K.review = r;
  toast('success', `${plural(r.applied, 'obra atualizada', 'obras atualizadas')} · ${plural(items.length, 'marcada', 'marcadas')} como revisada${items.length === 1 ? '' : 's'}.`);
  host.repaint({ keepScroll: true });
}
