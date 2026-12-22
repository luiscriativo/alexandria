// O Claude na interface do servidor: o cartão de Configurações (com o passo a passo do login),
// a barra de andamento da pesquisa, os botões do acervo (dados e capa) e as caixas de
// conferência (sugestões para uma obra e o lote de revisão) — o mesmo desenho do Admin.
import { api } from './api.js';
import { h, icon, button, busyButton, toast, banner, confirmDialog } from './shared/ui.js';
import { modelSelect } from './shared/review-report.js';
import { createResearch } from './shared/claude-research.js';
import { displayTitle, subtitleOf } from './shared/catalog-view.js';
import { plural } from './shared/format.js';

/** Estado do Claude nesta aba. */
export const K = {
  status: null,       // { installed, version, hasToken, tokenHint, tokenAt, test, claudeOn, claudeModel, … }
  job: null,          // pesquisa em andamento no servidor (de qualquer aba)
  review: undefined,  // { total, reviewed, batch, pending } — undefined: ainda não pedido
  changing: false,    // trocando o código de login (mostra o campo mesmo já havendo um)
};

let host = { repaint: () => {}, go: () => {}, view: () => null, libraryOk: () => false, workById: () => null, works: () => [], coverUrl: () => null, putWork: () => {}, unmark: () => {} };
export function setClaudeHost(x) { host = { ...host, ...x }; }

function take(r) {
  if (!r || r.ok === false || typeof r.installed !== 'boolean') return false;
  const { job, ok, ...status } = r;
  K.status = status;
  K.job = job || null;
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

/** O passo de agora, com quantas buscas e páginas a pesquisa já fez. */
const jobLine = (j) => `${j.searches || j.fetches ? `${plural(j.searches || 0, 'busca', 'buscas')}, ${plural(j.fetches || 0, 'página lida', 'páginas lidas')} · ` : ''}${j.log?.at(-1) || 'Começando…'}`;

export function jobBar() {
  const j = K.job;
  // A pesquisa desta aba mostra o andamento na própria janela (ou na faixa do Acervo, se foi recolhida)
  if (!j || research.running()) return h('div.claude-bar');
  return h('div.claude-bar.on', { role: 'status' },
    icon('sparkles'), h('span.led.busy'),
    h('div.grow', { style: { minWidth: 0 } }, h('div.t.ellipsis', `Claude · ${j.title}`), h('div.small.mono.faint.ellipsis', { id: 'claude-log' }, jobLine(j))),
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
    // O andamento vai para a janela da pesquisa (ou para o aviso de "procurando a capa")
    research.busy(K.job && ['review', 'cover'].includes(K.job.kind) ? { message: `${K.job.title}…`, detail: jobLine(K.job) } : null);
    const el = document.getElementById('claude-log');
    // Só mudou o passo: troca o texto sem mexer no resto da tela
    if (was && K.job && was.id === K.job.id && el) { el.textContent = jobLine(K.job); return; }
    paintJob();
    // Começou ou terminou: os botões e os avisos das listas mudam
    if (host.view() === 'library' && !document.querySelector('.modal-backdrop')) host.repaint({ keepPanel: true, keepScroll: true });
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
  const intro = h('p', 'O Claude pesquisa as obras na internet e preenche série, número, autores, editora, ano, gênero e sinopse — numa obra do acervo ou revisando o acervo em lotes. Ele usa a ', h('b', 'sua conta do Claude'), '. Só os nomes dos arquivos e os dados já encontrados vão para ele: nenhum arquivo sai do servidor.');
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
  const model = modelSelect({ value: s.claudeModel || '', onChange: async (m) => { if (!(await saveSetting({ claudeModel: m }))) return false; toast('success', 'Salvo.'); return true; } });
  const max = h('input.input', { type: 'number', min: 100, max: 2000, step: 50, value: s.descriptionMax || 600, style: { width: '110px' } });
  max.addEventListener('change', async () => { if (await saveSetting({ descriptionMax: Number(max.value) })) toast('success', 'Salvo.'); });
  const instr = h('textarea.input', { rows: 3, placeholder: 'Ex.: prefira os títulos das edições brasileiras; use "Editora Abril" sem "S.A."' }, s.claudeInstructions || '');
  instr.addEventListener('change', async () => { if (await saveSetting({ claudeInstructions: instr.value })) toast('success', 'Salvo.'); });
  const row = (label, desc, control) => h('div.setting-row', h('div.info', h('div.label', label), desc ? h('div.desc', desc) : null), control);

  return h('div.card.set-card.claude-card', head, intro, login,
    h('div.ledger',
      row('Pesquisar com o Claude', 'Desligado, os botões de pesquisa somem do acervo.', h('label.switch', on, h('span'))),
      row('Modelo', 'Em branco, o Claude Code escolhe. Ex.: sonnet, opus, haiku.', model),
      row('Tamanho da sinopse', 'Máximo de caracteres que o Claude escreve em cada sinopse.', max),
      h('div.setting-row.col-row', h('div.info', h('div.label', 'Instruções extras'), h('div.desc', 'Vão junto em todo pedido ao Claude.')), instr)),
    h('div.small.faint', `Claude Code ${s.version || '(versão não informada)'} · ${s.path || ''}`));
}

// ── Pesquisar com o Claude no Acervo ─────────────────────────────────────
//
// A faixa, a janela única (Conferir · Pesquisar · Rever) e a janela da capa são as mesmas do
// leitor e do Admin (shared/renderer/claude-research.js): aqui fica só a ligação com o servidor.
// As gravações de capa daqui têm a própria espera: vão direto, sem a trava de ações (window.api).

const setPendingCovers = (r) => { if (K.review && Array.isArray(r?.pendingIds)) K.review.pendingIds = r.pendingIds; };
const repaintLibrary = () => { if (host.view() === 'library') host.repaint({ keepPanel: true, keepScroll: true }); };

/** Uma imagem do computador escolhida (ou arrastada) para ser a capa: como mostrar e o arquivo a enviar. */
export const imageChoice = (file) => { const url = URL.createObjectURL(file); return { url, name: file.name, ref: file, release: () => URL.revokeObjectURL(url) }; };

/** O seletor de arquivos do navegador, só para imagens. Devolve { url, name, ref, release() }, ou null. */
export function pickImageFile() {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
    const done = (file) => { input.remove(); resolve(file ? imageChoice(file) : null); };
    input.addEventListener('change', () => done(input.files?.[0] || null));
    input.addEventListener('cancel', () => done(null));
    document.body.append(input);
    input.click();
  });
}

/** Endereço de uma imagem candidata a capa (de dentro do arquivo ou achada pelo Claude). */
export const pickUrl = (set, item) => `/media/escolha/${encodeURIComponent(set)}/${encodeURIComponent(item.name)}`;

export const research = createResearch({
  where: 'Acervo',
  works: () => host.works(),
  workById: (id) => host.workById(id),
  title: displayTitle,
  subtitle: subtitleOf,
  coverSrc: (w) => host.coverUrl(w),
  claude: () => {
    if (hidden()) return { hidden: true };
    if (!K.status) return null;
    if (!usable()) return { usable: false, setup: [h('span.small.muted.grow', claudeBlock()), button('Configurar o Claude', { size: 'small', iconName: 'settings', onClick: () => host.go('settings') })] };
    return K.review ? { usable: true, batch: K.review.batch, batchMax: K.review.batchMax, model: K.status.claudeModel || '', last: K.review.last, pendingIds: K.review.pendingIds } : null;
  },
  saveModel: async (m) => { const r = await api.claude.settings({ claudeModel: m }); if (!take(r)) { toast('error', r?.error || 'Não foi possível salvar.'); return false; } return true; },
  saveBatch: async (n) => {
    const r = await api.claude.settings({ reviewBatch: n });
    if (!take(r)) { toast('error', r?.error || 'Não foi possível salvar.'); return false; }
    if (K.review) K.review.batch = n;
    return true;
  },
  run: async (ids) => {
    if (!host.libraryOk()) return { error: 'A biblioteca não está ligada: nada pode ser alterado até o HD voltar.' };
    const r = await api.review.run(ids ? { ids } : undefined);
    if (!r || r.canceled || r.ok === false || r.error) return r?.canceled ? r : { error: r?.error || 'O Claude não conseguiu pesquisar.' };
    const { covers, ...state } = r;
    K.review = state;
    return r.empty ? r : { last: r.last, covers: covers || [] };
  },
  stop: () => api.claude.stop(),
  undo: async (id) => { const r = await api.review.undo(id); if (r?.last && K.review) K.review.last = r.last; return r?.ok === false && !r.error ? { error: 'Não foi possível desfazer.' } : r; },
  covers: async (ids) => (await api.review.covers(ids))?.covers || [],
  dropCover: async (id, name) => { const r = await api.review.dropCover(id, name); setPendingCovers(r); return r; },
  coversDone: async (ids) => setPendingCovers(await api.review.coversDone(ids)),
  findCover: async (w) => {
    const r = await api.work.findCover(w.id);
    if (!r || r.canceled) return r;
    if (!r.ok) return { error: r.error || 'O Claude não conseguiu procurar a capa.' };
    setPendingCovers(r);
    return { set: r.set, items: r.items, summary: r.summary };
  },
  insideCovers: async (w) => { const r = await api.work.coverPicks(w.id); return r?.ok === false && !r.canceled ? { error: r.error || 'Não foi possível abrir as imagens do arquivo.' } : r; },
  canRemoveCover: true,
  canAskCover: () => usable() && !K.job && host.libraryOk(),
  itemSrc: pickUrl,
  pickImage: () => pickImageFile(),
  dropImage: async (file) => imageChoice(file),
  applyCover: async (w, v) => {
    const r = v.kind === 'file' ? await window.api.work.uploadCover(w.id, v.ref) : await window.api.work.setCover(w.id, v.kind === 'remove' ? { kind: 'remove' } : { kind: 'pick', set: v.set, name: v.item.name });
    if (r?.ok && r.work) host.putWork(r.work);
    return r;
  },
  unmark: (ids) => host.unmark(ids),
  repaint: repaintLibrary,
});

/** A faixa do Claude no Acervo. checked: as obras marcadas (Set de ids). */
export function reviewStrip(all, checked) {
  if (hidden() || !all.length) return null;
  if (K.review === undefined) {
    K.review = null;
    api.review.state().then((r) => { if (r?.ok) { K.review = r; repaintLibrary(); } });
  }
  return research.panel({ works: all, checked });
}

/** "Pesquisar com o Claude" na ficha de uma obra: a mesma janela, com essa obra só. */
export function researchWorkButton(w) {
  if (hidden()) return null;
  if (!usable()) return button('Pesquisar com o Claude', { size: 'small', iconName: 'sparkles', title: `${claudeBlock()} Clique para configurar.`, onClick: () => host.go('settings') });
  return busyButton('Pesquisar com o Claude', { size: 'small', iconName: 'sparkles', busyLabel: 'Abrindo…', disabled: (!!K.job && !research.hidden()) || !host.libraryOk(), title: 'O Claude pesquisa esta obra na internet, preenche a ficha e procura a capa. No fim você revê o que mudou e escolhe a capa.' }, async () => {
    if (!K.review) { const r = await api.review.state(); if (r?.ok) K.review = r; }
    research.start([w.id]);
  });
}
