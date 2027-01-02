// Alexandria no servidor — interface: entrada com senha, acervo e importação (catalog-views.js),
// pesquisa com o Claude (claude-views.js), Telegram (telegram-views.js), painel do HD,
// diagnóstico e configurações.
import { api } from './api.js';
import { h, clear, icon, button, busyButton, toast, banner, confirmDialog, promptDialog, steadyAnimations } from './shared/ui.js';
import { diagnosticsView } from './shared/diagnostics.js';
import { readerMark } from './shared/logos.js';
import { meter, kvTable } from './shared/widgets.js';
import { formatBytes, plural } from './shared/format.js';
import { C, setCatalogHost, wireCatalogEvents, loadCatalog, loadImport, importCount, hasPanel, libraryView, workInspector, importView, draftInspector, workById, coverUrl, putWork } from './catalog-views.js';
import { K, setClaudeHost, wireClaudeEvents, loadClaude, jobBar, claudeCard } from './claude-views.js';
import { watchConvert } from './convert-view.js';
import { T, setTelegramHost, wireTelegramEvents, loadChannel, telegramCard } from './telegram-views.js';

const root = document.getElementById('app');
const MIN_PASSWORD = 8;

const S = {
  view: 'home',     // library | import | home | diag | settings
  info: null,       // versão, nome do servidor
  library: null,    // situação do HD (ver library-volume.js)
  online: true,     // a conexão de avisos com o servidor está de pé
  entered: false,
  hasUsers: false,  // há usuários do visualizador cadastrados (a entrada mostra o campo "Usuário")
};

// ── Peças ────────────────────────────────────────────────────────────────

/** Campo de senha com o botão de mostrar/esconder. */
function passwordField(label, { autocomplete, hint, autofocus = false } = {}) {
  const input = h('input.input', { type: 'password', autocomplete, required: true, spellcheck: false, autofocus });
  const toggle = button('', { iconName: 'eye', kind: 'ghost', size: 'small', title: 'Mostrar a senha', onClick: () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.replaceChildren(icon(show ? 'eye-off' : 'eye'));
    toggle.title = show ? 'Esconder a senha' : 'Mostrar a senha';
    input.focus();
  } });
  const id = `f-${Math.random().toString(36).slice(2, 8)}`;
  input.id = id;
  const el = h('div.field', h('label', { for: id }, label), h('div.input-wrap', input, toggle), hint ? h('div.hint', hint) : null);
  return { el, input };
}

/** Cartão no centro da tela (primeiro acesso e entrada), como o das boas-vindas dos apps. */
function centerCard(sub, ...body) {
  return h('div.welcome',
    h('div.wl-card.narrow',
      h('div.wl-head', readerMark('app-mark'), h('div', h('div.wl-name', 'ALEXANDRIA'), h('div.wl-sub', sub))),
      h('div.wl-body', ...body)));
}

const RESET_HELP = () => h('details.reset-help',
  h('summary', 'Esqueci a senha'),
  h('p', 'A senha não pode ser recuperada, mas dá para criar outra. No ZimaOS, abra as configurações do app Alexandria, adicione a variável ',
    h('code', 'ALEXANDRIA_REDEFINIR_SENHA'), ' com o valor ', h('code', '1'), ' e salve. Abra esta página de novo, crie a senha nova e depois apague a variável. O acervo e as configurações não são afetados.'));

// ── Primeiro acesso e entrada ────────────────────────────────────────────

function renderSetup() {
  const p1 = passwordField('Senha', { autocomplete: 'new-password', hint: `Pelo menos ${MIN_PASSWORD} caracteres.`, autofocus: true });
  const p2 = passwordField('Repetir a senha', { autocomplete: 'new-password' });
  const error = h('div.form-error', { role: 'alert' });
  const submit = button('Criar a senha e entrar', { kind: 'primary', size: 'large', type: 'submit' });
  const form = h('form.form', { onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (p1.input.value.length < MIN_PASSWORD) { error.textContent = `A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`; p1.input.focus(); return; }
    if (p1.input.value !== p2.input.value) { error.textContent = 'As duas senhas não são iguais.'; p2.input.focus(); return; }
    submit.disabled = true;
    const r = await api.auth.setup(p1.input.value);
    submit.disabled = false;
    if (!r?.ok) {
      // Outra aba criou a senha nesse meio-tempo: vai para a entrada
      if (r?.code === 'ALREADY_SETUP') { renderLogin('A senha já tinha sido criada. Entre com ela.'); return; }
      error.textContent = r?.error || 'Não foi possível criar a senha.';
      return;
    }
    enter();
  } }, p1.el, p2.el, error, h('div.row', submit));
  clear(root, centerCard('A sua biblioteca, no seu servidor.',
    h('p.muted', { style: { lineHeight: 1.6, margin: 0 } }, 'Primeiro acesso: crie a senha desta biblioteca. Ela é pedida a quem abrir o Alexandria na sua rede e protege o acervo e, mais adiante, os logins do Telegram e do Claude guardados aqui.'),
    form,
    h('p.small.faint', { style: { margin: 0, lineHeight: 1.5 } }, 'Guarde a senha. Se esquecer, dá para criar outra pelas configurações do app no ZimaOS.')));
  p1.input.focus();
}

function renderLogin(message = '') {
  const user = h('input.input', { type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: false, maxLength: 40 });
  user.id = 'f-login-user';
  const userField = S.hasUsers ? h('div.field', h('label', { for: user.id }, 'Usuário'), user, h('div.hint', 'Administrador da biblioteca: deixe em branco.')) : null;
  const p = passwordField('Senha', { autocomplete: 'current-password', autofocus: !S.hasUsers });
  const error = h('div.form-error', { role: 'alert' }, message);
  const submit = button('Entrar', { kind: 'primary', size: 'large', type: 'submit' });
  const form = h('form.form', { onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    submit.disabled = true;
    const r = await api.auth.login(p.input.value, user.value);
    submit.disabled = false;
    if (!r?.ok) {
      if (r?.code === 'NEEDS_SETUP') { renderSetup(); return; }
      error.textContent = r?.error || 'Não foi possível entrar.';
      p.input.select();
      return;
    }
    // Usuário do visualizador: vai direto para a biblioteca (o Gerenciar é só do administrador)
    if (r.role === 'user') { toReader(); return; }
    enter();
  } }, userField, p.el, error, h('div.row', submit));
  clear(root, centerCard('Entre para abrir a biblioteca.', form, RESET_HELP()));
  (S.hasUsers ? user : p.input).focus();
}

function renderServerDown(error) {
  clear(root, centerCard('Sem resposta do servidor.',
    h('p.muted', { style: { margin: 0, lineHeight: 1.6 } }, error || 'O servidor não respondeu.'),
    h('div.row', busyButton('Tentar de novo', { kind: 'primary', iconName: 'refresh', busyLabel: 'Tentando…' }, boot))));
}

// ── Estrutura ────────────────────────────────────────────────────────────

const NAV = [['library', 'Acervo', 'grid'], ['import', 'Importar', 'file-in'], ['home', 'Painel', 'home'], ['diag', 'Diagnóstico', 'stethoscope'], ['settings', 'Configurações', 'settings']];
/** Telas com a lista à esquerda e a ficha à direita. */
const SPLIT = new Set(['library', 'import']);
let lastScanAt = 0;

/** Como a situação do HD aparece: [cor, título curto para o topo]. */
const HD_SHORT = {
  ok: ['ok', 'HD pronto'], unset: ['warn', 'Biblioteca por preparar'], found: ['warn', 'Biblioteca encontrada'],
  missing: ['error', 'HD não encontrado'], different: ['error', 'Outro HD ligado'], damaged: ['error', 'Marca ilegível'],
  readonly: ['error', 'HD sem gravação'], unreachable: ['error', 'Pasta inacessível'],
};

function go(view) {
  S.view = view;
  renderShell();
  // Abrir Importar já procura o que chegou na pasta entrada (no máximo uma vez por minuto)
  if (view === 'import' && S.library?.state === 'ok' && !C.progress && Date.now() - lastScanAt > 60000) {
    lastScanAt = Date.now();
    api.importer.scan({});
  }
}

function topBar() {
  const [led, label] = HD_SHORT[S.library?.state] || ['busy', 'Conferindo o HD…'];
  return h('header.srv-top',
    h('div.srv-brand', readerMark('app-mark'), h('span.name', 'ALEXANDRIA'), h('span.badge.outline', 'servidor')),
    h('nav.srv-nav', { 'aria-label': 'Seções' }, NAV.map(([id, text, ic]) => h(`button${S.view === id ? '.on' : ''}`, { type: 'button', title: text, 'aria-current': S.view === id ? 'page' : null, onclick: () => go(id) },
      icon(ic), h('span', text), id === 'import' && importCount() ? h('b.cnt', importCount() > 999 ? '999+' : String(importCount())) : null))),
    h('span.spacer'),
    h('button.srv-hd', { type: 'button', title: 'Situação da biblioteca no HD', onclick: () => go('home') }, h(`span.led.${led}`), h('span.label', label)),
    h('nav.mode-switch', { 'aria-label': 'Modo' },
      h('a', { href: '/ler/', title: 'Ler: capas, séries, o leitor e a sua estante' }, icon('book-open'), h('span', 'Ler')),
      h('a.on', { href: '/', 'aria-current': 'page', title: 'Gerenciar: importar, cadastrar e cuidar do acervo' }, icon('edit'), h('span', 'Gerenciar'))),
    button('Sair', { iconName: 'log-out', kind: 'ghost', size: 'small', title: 'Encerrar a sessão neste navegador', onClick: logout }));
}

function bannersEl() {
  const host = h('div.banners');
  if (!S.online) host.append(banner('error', 'Sem resposta do servidor', 'A conexão com o Alexandria caiu. A página tenta de novo sozinha; confira se o app está ligado no Zima.'));
  return host;
}

// A ficha (painel da direita) pode ser ocultada para a lista ocupar a página inteira; a escolha fica guardada neste
// navegador. Clicar numa obra (ou num arquivo da importação) abre a ficha de novo (openPanel).
let panelHidden = false;
try { panelHidden = localStorage.getItem('alexandria-ficha-oculta') === '1'; } catch { panelHidden = false; }
const showPanel = (view) => hasPanel(view) && !panelHidden;
function setPanelHidden(hidden) {
  panelHidden = hidden;
  try { localStorage.setItem('alexandria-ficha-oculta', panelHidden ? '1' : '0'); } catch { /* vale só nesta aba */ }
}
function togglePanel() {
  setPanelHidden(!panelHidden);
  renderShell({ keepScroll: true });
}

/** A ficha da obra escolhida (painel à direita), com os botões de ocultar e de fechar. */
function panelEl() {
  if (panelHidden) {
    // Oculta: fica só uma aba na beira da página para trazer a ficha de volta (quando há uma obra escolhida)
    return hasPanel(S.view) ? h('div.srv-panel-show', button('Ficha', { iconName: 'panel-right', size: 'small', title: 'Mostrar a ficha da obra escolhida', onClick: togglePanel })) : null;
  }
  const body = S.view === 'library' ? workInspector() : draftInspector();
  if (!body) return null;
  return h('aside.srv-panel', { 'aria-label': 'Ficha da obra' },
    h('div.srv-panel-top', button('', { iconName: 'panel-right', kind: 'ghost', size: 'small', title: 'Ocultar a ficha (clicar numa obra abre de novo)', onClick: togglePanel }), button('', { iconName: 'x', kind: 'ghost', size: 'small', title: 'Fechar a ficha', onClick: () => { if (S.view === 'library') C.selected = null; else C.impSelected = null; renderShell({ keepScroll: true }); } })),
    body);
}

function mainEl() {
  if (!SPLIT.has(S.view)) return h('main.srv-main', S.view === 'diag' ? diagView() : S.view === 'settings' ? settingsView() : homeView());
  return h(`main.srv-main.split${showPanel(S.view) ? '.with-panel' : ''}`, h('div.srv-scroll', S.view === 'library' ? libraryView() : importView()), panelEl());
}

/**
 * Redesenha a tela. Opções (para não atrapalhar quem está usando a tela):
 *   chrome      só o topo e os avisos
 *   list        só a lista (a busca continua com o cursor onde estava)
 *   keepPanel   a lista muda, a ficha aberta fica como está (com o campo em edição)
 *   keepScroll  mantém a posição da lista
 */
function renderShell({ chrome = false, list = false, keepPanel = false, keepScroll = false } = {}) {
  if (!S.entered) return;
  if (chrome) { refreshChrome(); return; }
  const scroll = root.querySelector('.srv-scroll');
  const top = scroll ? scroll.scrollTop : 0;
  const typing = document.activeElement?.closest?.('.cat-search') ? { start: document.activeElement.selectionStart } : null;
  const main = root.querySelector('.srv-main');
  if ((list || keepPanel) && scroll && main && SPLIT.has(S.view)) {
    clear(scroll, S.view === 'library' ? libraryView() : importView());
    main.classList.toggle('with-panel', showPanel(S.view));
    if (!keepPanel || !root.querySelector('.srv-panel')) { root.querySelector('.srv-panel')?.remove(); root.querySelector('.srv-panel-show')?.remove(); const p = panelEl(); if (p) main.append(p); }
    refreshChrome();
  } else {
    clear(root, h('div.srv', topBar(), bannersEl(), mainEl(), jobBar()));
  }
  const next = root.querySelector('.srv-scroll');
  if (next && (keepScroll || list || keepPanel)) next.scrollTop = top;
  if (typing) { const input = root.querySelector('.cat-search input'); if (input) { input.focus(); try { input.setSelectionRange(typing.start, typing.start); } catch { /* campo sem seleção */ } } }
}

/** Atualiza só o topo e os avisos (sem refazer a tela que a pessoa está usando). */
function refreshChrome() {
  root.querySelector('.srv-top')?.replaceWith(topBar());
  root.querySelector('.banners')?.replaceWith(bannersEl());
}

// ── Painel ───────────────────────────────────────────────────────────────

const dateText = (iso) => { const t = Date.parse(iso); return t ? new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' }) : ''; };

async function libraryAction(fn, done) {
  const r = await fn();
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível concluir.'); return; }
  S.library = r.status;
  if (done) toast('success', done);
  if (S.view === 'home') renderShell(); else refreshChrome();
}

async function recheck() {
  const st = await api.library.status();
  if (st?.error && !st.state) { toast('error', st.error); return; }
  S.library = st;
  if (S.view === 'home') renderShell(); else refreshChrome();
}

function libraryCard(st) {
  if (!st) return h('div.card.pad', h('div.skeleton', { style: { height: '120px' } }));
  const items = st.items ? plural(st.items, 'item que não é do Alexandria', 'itens que não são do Alexandria') : '';
  const again = () => busyButton('Verificar de novo', { iconName: 'refresh', busyLabel: 'Verificando…' }, recheck);
  const V = {
    ok: {
      tone: 'ok', title: 'Biblioteca pronta', badge: ['ok', 'ligada'],
      text: 'O HD está ligado, a marca da biblioteca confere e a gravação funciona. O servidor confere de novo sozinho a cada 20 segundos.',
      actions: [again()],
    },
    unset: st.onContainerDisk ? {
      tone: 'error', title: 'Nenhuma pasta do Zima está ligada à biblioteca',
      text: h('span', 'O app está rodando sem uma pasta do Zima ligada a ', h('code', '/biblioteca'), ': o que fosse gravado aqui sumiria na próxima atualização. No ZimaOS, abra as configurações do app Alexandria e aponte ', h('code', '/biblioteca'), ' para a pasta do seu HD.'),
      actions: [again()],
    } : {
      tone: 'warn', title: 'Esta pasta ainda não é uma biblioteca',
      text: h('span', 'Confira abaixo se o disco e o tamanho são os do seu HD. Se forem, prepare a pasta: o Alexandria cria nela as pastas ', h('code', 'acervo'), ', ', h('code', 'entrada'), ' e ', h('code', 'lixeira'), ' e um arquivo de marca. Nada que já existe é alterado.'),
      note: st.sameDiskAsConfig ? ['warn', 'Parece o disco do Zima, não o HD externo', 'Esta pasta está no mesmo disco das configurações do app. Se o acervo deve ficar num HD externo, corrija no ZimaOS a pasta ligada a /biblioteca antes de preparar.']
        : items ? ['info', `A pasta já tem ${items}`, 'Eles ficam onde estão; a biblioteca é criada ao lado.'] : null,
      actions: [busyButton('Preparar esta pasta', { kind: 'primary', iconName: 'hard-drive', busyLabel: 'Preparando…' }, async () => {
        const where = st.mount?.source ? `${st.mount.source}, ${formatBytes(st.total)}` : formatBytes(st.total);
        const ok = await confirmDialog({
          title: 'Preparar esta pasta como biblioteca?',
          message: `Disco: ${where} (${formatBytes(st.free)} livres).${items ? ` A pasta já tem ${items}; eles não são alterados.` : ''} O Alexandria cria as pastas dele e um arquivo de marca. Daqui em diante, o acervo é gravado aqui.`,
          confirmLabel: 'Preparar',
        });
        if (ok) await libraryAction(() => api.library.init({ confirmNotEmpty: true }), 'Biblioteca preparada.');
      }), again()],
    },
    found: {
      tone: 'warn', title: 'Encontrei uma biblioteca neste HD',
      text: `Esta pasta já é uma biblioteca do Alexandria${st.createdAt ? `, criada em ${dateText(st.createdAt)}` : ''}. Use-a para continuar com o acervo que está nela.`,
      actions: [busyButton('Usar esta biblioteca', { kind: 'primary', iconName: 'check', busyLabel: 'Ligando…' }, () => libraryAction(() => api.library.adopt({}), 'Biblioteca ligada.')), again()],
    },
    missing: {
      tone: 'error', title: 'O HD da biblioteca não foi encontrado',
      text: 'A pasta está sem a marca da sua biblioteca: o HD pode estar desligado ou desmontado, ou a pasta do app foi trocada no ZimaOS. Nada é gravado enquanto isso. Quando o HD voltar, o servidor percebe sozinho; se em um minuto ele não perceber, reinicie o app no ZimaOS.',
      actions: [again(), button('Começar outra biblioteca nesta pasta…', { kind: 'ghost', onClick: async () => {
        const ok = await confirmDialog({
          title: 'Esquecer a biblioteca anterior?',
          message: 'O servidor deixa de esperar pelo HD anterior e esta pasta poderá ser preparada como uma biblioteca nova, vazia. Nada é apagado do outro HD: se ele voltar, dá para usá-lo de novo.',
          confirmLabel: 'Esquecer e começar outra', danger: true,
        });
        if (ok) await libraryAction(() => api.library.forget());
      } })],
    },
    different: {
      tone: 'error', title: 'Este HD tem outra biblioteca',
      text: `A marca desta pasta é de uma biblioteca diferente da que este servidor vinha usando${st.createdAt ? ` (esta foi criada em ${dateText(st.createdAt)})` : ''}. Se você trocou de HD de propósito, passe a usar a que está aqui.`,
      actions: [button('Usar a biblioteca deste HD…', { kind: 'primary', onClick: async () => {
        const ok = await confirmDialog({ title: 'Trocar para a biblioteca deste HD?', message: 'O servidor passa a gravar nesta biblioteca. A anterior não é alterada.', confirmLabel: 'Trocar' });
        if (ok) await libraryAction(() => api.library.adopt({ confirm: true }), 'Biblioteca trocada.');
      } }), again()],
    },
    damaged: {
      tone: 'error', title: 'A marca da biblioteca está ilegível',
      text: h('span', 'O arquivo ', h('code', '.alexandria-volume'), ' existe, mas não pôde ser lido (disco com problema ou arquivo alterado). Enquanto isso, nada é gravado.'),
      actions: [st.id ? busyButton('Refazer a marca', { kind: 'primary', busyLabel: 'Refazendo…' }, () => libraryAction(() => api.library.repair(), 'Marca refeita.')) : null, again()],
    },
    readonly: {
      tone: 'error', title: 'O HD não aceita gravação',
      text: `${st.error || 'A gravação falhou.'} Confira se o disco não foi montado só para leitura e se o usuário do app (PUID/PGID) tem permissão na pasta.`,
      actions: [again()],
    },
    unreachable: {
      tone: 'error', title: 'A pasta da biblioteca não pode ser lida',
      text: st.error || 'O servidor não conseguiu abrir a pasta.',
      actions: [again()],
    },
  }[st.state] || { tone: 'warn', title: st.state, text: '', actions: [again()] };

  const used = st.total ? 1 - st.free / st.total : 0;
  const low = st.total ? st.free / st.total < 0.05 || st.free < 10 * 1024 ** 3 : false;
  const m = meter(used, 28);
  if (low) m.classList.add('low');
  return h(`div.card.hd-card.${V.tone}`,
    h('div.hd-head',
      h('div.hd-icon', icon('hard-drive')),
      h('div.grow', h('div.hd-title', V.title, V.badge ? h(`span.badge.${V.badge[0]}`, V.badge[1]) : null), h('div.hd-text', V.text))),
    V.note ? h('div.hd-note', banner(V.note[0], V.note[1], V.note[2])) : null,
    st.state !== 'unreachable' ? h('div.hd-facts',
      // Sem a marca, o espaço mostrado seria o de outro disco (o do Zima): só confunde
      st.total && st.state !== 'missing' ? h('div.hd-space', m, h('div.small', h('b', `${formatBytes(st.free)} livres`), ` de ${formatBytes(st.total)}`, low ? ' · pouco espaço' : '')) : null,
      kvTable([
        ['Pasta no servidor', h('span.mono', st.path)],
        ['Disco', st.mount ? h('span.mono', `${st.mount.source || '—'} · ${st.mount.fsType || '?'}`) : null],
        ['Criada em', st.state === 'ok' ? dateText(st.createdAt) : null],
        ['Código', st.state === 'ok' && st.id ? h('span.mono', st.id.slice(0, 8)) : null],
      ])) : null,
    h('div.hd-actions', V.actions));
}

/**
 * Primeiros passos: o que já está pronto NESTA instalação e o que falta, com o atalho para
 * cada coisa. Os dois últimos são opcionais.
 */
function firstSteps() {
  const ok = S.library?.state === 'ok';
  const works = C.works.length;
  const waiting = importCount();
  const cl = K.status;
  const claudeOk = !!(cl?.installed && cl.hasToken && cl.test?.ok);
  const tg = T.st?.tg;
  const tgOk = !!T.st?.ready;
  const link = (label, view) => button(label, { size: 'small', onClick: () => go(view) });
  return [
    { t: 'Biblioteca no HD', done: ok, d: ok ? 'A pasta do HD está ligada e preparada. É nela que o acervo fica.' : 'Ligue a pasta do HD ao app e prepare-a no cartão acima.' },
    { t: 'Cadastrar as obras', done: works > 0,
      d: works ? `${plural(works, 'obra', 'obras')} no acervo${waiting ? ` e ${plural(waiting, 'esperando', 'esperando')} na lista de importação` : ''}.` : 'Arraste arquivos ou pastas para a tela Importar (ou coloque-os na pasta entrada do HD), confira as fichas e guarde no acervo.',
      action: ok ? link(works ? 'Importar mais' : 'Ir para Importar', 'import') : null },
    { t: 'Ler no navegador', done: works > 0, d: 'Em Ler ficam as capas, as séries, a sua estante e o leitor de HQs, PDFs e livros, que lembra onde você parou.',
      action: works ? h('a.btn.small', { href: '/ler/' }, icon('book-open'), 'Abrir Ler') : null },
    { t: 'Pesquisar com o Claude', optional: true, done: claudeOk,
      d: claudeOk ? 'A sua conta está ligada: o Claude pesquisa os dados das obras na importação, numa obra ou em lotes.' : !cl ? 'Conferindo…' : !cl.installed ? 'O Claude Code não está nesta instalação: atualize o app no ZimaOS.' : cl.hasToken ? 'Há um código de login guardado, mas ele ainda não foi aceito num teste.' : 'Com a sua conta do Claude, o servidor preenche série, autores, editora, ano e sinopse.',
      action: claudeOk ? null : link(cl?.hasToken ? 'Testar o login' : 'Ligar a conta', 'settings') },
    { t: 'Telegram', optional: true, done: tgOk,
      d: tgOk ? `Ligado ao canal "${tg.channel?.title || tg.channelTitle}". Nada é enviado sem você pedir.` : !T.st ? 'Conferindo…' : !tg?.hasCredentials ? 'Para enviar obras ao seu canal quando quiser, ver o que já está lá e trazer para o HD.' : tg.channelError || 'A conta está configurada, mas não conectada agora.',
      action: tgOk ? null : link(tg?.hasCredentials ? 'Ver a conexão' : 'Ligar a conta', 'settings') },
  ];
}

function homeView() {
  return h('div.srv-page',
    h('header', h('h1', 'Painel'), h('p', 'A biblioteca fica numa pasta do seu HD. O Alexandria só grava nela quando encontra a marca da biblioteca — se o HD estiver desligado, ele espera em vez de gravar no disco do Zima.')),
    libraryCard(S.library),
    h('section.col', { style: { gap: '10px' } },
      h('h2', { style: { fontFamily: 'var(--font-mono)', fontSize: '11.5px', letterSpacing: '.12em', textTransform: 'uppercase', color: 'var(--text-2)' } }, 'Primeiros passos'),
      h('div.card.steps', firstSteps().map((x) => h('div.check-line',
        h(`span.check-box${x.done ? '.on' : ''}`, x.done ? icon('check') : null),
        h('div.grow', h('div.t', x.t, x.optional ? h('span.small.faint', { style: { fontWeight: 400, marginLeft: '8px' } }, 'opcional') : null), h('div.d', x.d)),
        x.action || (x.done ? h('span.badge.ok', 'pronto') : null))))));
}

// ── Diagnóstico ──────────────────────────────────────────────────────────

function diagView() {
  return h('div.srv-page', diagnosticsView({ onFix: (id) => { if (id === 'open:home') go('home'); if (id === 'open:settings') go('settings'); } }));
}

// ── Configurações ────────────────────────────────────────────────────────

function passwordCard() {
  const cur = passwordField('Senha atual', { autocomplete: 'current-password' });
  const p1 = passwordField('Senha nova', { autocomplete: 'new-password', hint: `Pelo menos ${MIN_PASSWORD} caracteres.` });
  const p2 = passwordField('Repetir a senha nova', { autocomplete: 'new-password' });
  const error = h('div.form-error', { role: 'alert' });
  const submit = button('Trocar a senha', { kind: 'primary', type: 'submit' });
  const form = h('form.form', { onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (p1.input.value.length < MIN_PASSWORD) { error.textContent = `A senha nova precisa ter pelo menos ${MIN_PASSWORD} caracteres.`; p1.input.focus(); return; }
    if (p1.input.value !== p2.input.value) { error.textContent = 'As duas senhas novas não são iguais.'; p2.input.focus(); return; }
    submit.disabled = true;
    const r = await api.auth.change(cur.input.value, p1.input.value);
    submit.disabled = false;
    if (!r?.ok) { error.textContent = r?.error || 'Não foi possível trocar a senha.'; return; }
    form.reset();
    toast('success', 'Senha trocada. Os outros navegadores precisam entrar de novo.');
  } }, cur.el, p1.el, p2.el, error, h('div.row', submit));
  return h('div.card.set-card', h('h2', 'Senha da interface'), h('p', 'Trocar a senha encerra a sessão dos outros navegadores; este continua aberto.'), form);
}

/** Usuários do visualizador: pessoas que entram só para ler (em /ler/), cada uma com nome e senha. */
function usersCard() {
  const list = h('div.col', { style: { gap: '8px' } }, h('p.muted', { style: { margin: 0 } }, 'Conferindo…'));
  const address = window.location.origin + '/ler/';
  const paint = (users) => {
    S.hasUsers = users.length > 0;
    clear(list, users.length ? kvTable(users.map((u) => [
      u.name,
      h('div.row', { style: { flexWrap: 'wrap', gap: '8px' } },
        h('span.small.faint', { style: { flex: '1 1 160px' } }, u.sessions ? plural(u.sessions, 'navegador com a sessão aberta', 'navegadores com a sessão aberta') : 'Sem sessão aberta'),
        button('Trocar a senha', { size: 'small', iconName: 'key', onClick: () => changeUserPassword(u, paint) }),
        busyButton('Remover', { size: 'small', kind: 'ghost danger', iconName: 'trash', busyLabel: 'Removendo…' }, async () => {
          if (!(await confirmDialog({ title: 'Remover ' + u.name + '?', message: u.name + ' não entra mais no visualizador e o progresso de leitura e os favoritos dessa pessoa são apagados. O acervo não muda.', confirmLabel: 'Remover', danger: true, iconName: 'trash' }))) return;
          const r = await api.auth.removeUser(u.id);
          if (!r?.ok) { toast('error', r?.error || 'Não foi possível remover o usuário.'); return; }
          paint(r.users);
          toast('success', u.name + ' foi removido.');
        })),
    ])) : h('p.muted', { style: { margin: 0 } }, 'Nenhum usuário cadastrado. Só você entra, com a senha da interface.'));
  };
  api.auth.users().then((r) => { if (r?.ok) paint(r.users); else clear(list, h('p.muted', { style: { margin: 0 } }, r?.error || 'Não foi possível ler os usuários.')); });

  const name = h('input.input', { type: 'text', autocomplete: 'off', required: true, maxLength: 40, spellcheck: false });
  name.id = 'f-user-name';
  const pass = passwordField('Senha', { autocomplete: 'new-password', hint: 'Pelo menos ' + MIN_PASSWORD + ' caracteres. Passe a senha para a pessoa; você pode trocar depois.' });
  const error = h('div.form-error', { role: 'alert' });
  const submit = button('Cadastrar usuário', { kind: 'primary', type: 'submit', iconName: 'plus' });
  const form = h('form.form', { onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (name.value.trim().length < 2) { error.textContent = 'O nome do usuário precisa ter pelo menos 2 letras.'; name.focus(); return; }
    if (pass.input.value.length < MIN_PASSWORD) { error.textContent = 'A senha precisa ter pelo menos ' + MIN_PASSWORD + ' caracteres.'; pass.input.focus(); return; }
    submit.disabled = true;
    const r = await api.auth.addUser(name.value, pass.input.value);
    submit.disabled = false;
    if (!r?.ok) { error.textContent = r?.error || 'Não foi possível cadastrar o usuário.'; return; }
    form.reset();
    paint(r.users);
    toast('success', r.user.name + ' já pode entrar no visualizador.');
  } }, h('div.field', h('label', { for: name.id }, 'Nome do usuário'), name), pass.el, error, h('div.row', submit));

  return h('div.card.set-card', h('h2', 'Usuários do visualizador'),
    h('p', 'Pessoas que entram só para ler, com nome e senha, em ', h('code', address), '. Elas não veem o Gerenciar e cada uma tem o próprio progresso de leitura e os próprios favoritos.'),
    list, form);
}

async function changeUserPassword(u, paint) {
  const next = await promptDialog({ title: 'Senha nova de ' + u.name, message: 'Os navegadores em que ' + u.name + ' entrou vão pedir a senha nova.', label: 'Senha nova (pelo menos ' + MIN_PASSWORD + ' caracteres)', type: 'password', confirmLabel: 'Trocar a senha' });
  if (next == null) return;
  const r = await api.auth.setUserPassword(u.id, next);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível trocar a senha.'); return; }
  paint(r.users);
  toast('success', 'Senha de ' + u.name + ' trocada.');
}

function sessionsCard() {
  const count = h('span', 'Conferindo…');
  const refresh = async () => { const r = await api.auth.sessions(); if (r?.ok) count.textContent = r.sessions === 1 ? 'Só este navegador está com a sessão aberta.' : `${r.sessions} navegadores estão com a sessão aberta (contando este).`; };
  refresh();
  return h('div.card.set-card', h('h2', 'Sessões'), h('p', count),
    h('div.row', { style: { flexWrap: 'wrap' } },
      button('Sair deste navegador', { iconName: 'log-out', onClick: logout }),
      busyButton('Sair dos outros navegadores', { busyLabel: 'Encerrando…' }, async () => {
        const r = await api.auth.logoutAll();
        if (!r?.ok) { toast('error', r?.error || 'Não foi possível encerrar as sessões.'); return; }
        toast('success', 'As outras sessões foram encerradas.');
        refresh();
      })));
}

function themeCard() {
  const current = window.alexandriaTheme?.get() || 'system';
  const opt = (v, label, ic) => h(`button${current === v ? '.active' : ''}`, { type: 'button', onclick: () => { window.alexandriaTheme?.set(v); api.settings.set({ theme: v }); renderShell(); } }, icon(ic), h('span', label));
  return h('div.card.set-card', h('h2', 'Aparência'), h('p', 'Vale para este navegador.'),
    h('div.segmented', { style: { alignSelf: 'flex-start' } }, opt('system', 'Automático', 'monitor'), opt('light', 'Papel', 'sun'), opt('dark', 'Tinta', 'moon')));
}

/** Chave própria do Google Books: sem ela, a busca de dados usa a cota anônima, que acaba no meio do dia. */
let googleKeyHas = null;
function googleCard() {
  if (googleKeyHas === null) { googleKeyHas = false; api.meta.googleKey().then((r) => { googleKeyHas = !!r?.has; if (S.view === 'settings') renderShell(); }); }
  const out = h('span.small.muted');
  const input = h('input.input.mono', { type: 'password', value: '', placeholder: googleKeyHas ? '•••••••• guardada' : 'cole aqui a chave', autocomplete: 'off', spellcheck: false, style: { width: '300px' } });
  const save = async (key) => {
    const r = await api.meta.setGoogleKey(key);
    if (!r?.ok) { toast('error', r?.error || 'Não foi possível salvar.'); return; }
    googleKeyHas = !!r.has;
    toast('success', key ? 'Chave guardada no servidor.' : 'Chave esquecida.');
    renderShell();
  };
  input.addEventListener('change', () => { if (input.value) save(input.value); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
  const test = busyButton('Testar', { size: 'small', iconName: 'gauge' }, async () => {
    out.textContent = 'testando…';
    const r = await api.meta.testGoogle();
    out.replaceChildren(icon(r?.test?.ok ? 'check' : 'alert'), ` ${r?.test?.message || r?.error || 'Sem resposta.'}`);
  });
  return h('div.card.set-card', h('h2', 'Google Books'),
    h('p', 'A busca de dados na internet (título, autor, capa) usa o Google Books. O servidor usa sempre o gratuito, sem chave; essa cota é de todo mundo e costuma acabar no meio do dia. Com uma chave sua aqui, ela entra só nessa hora: em console.cloud.google.com, crie um projeto, ative a "Books API" e, em Credenciais, crie uma "Chave de API".'),
    h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } }, input, googleKeyHas ? button('Esquecer', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => save('') }) : null, test, out));
}

function aboutCard() {
  const i = S.info || {};
  return h('div.card.set-card', h('h2', 'Sobre este servidor'),
    kvTable([
      ['Alexandria', i.version ? `versão ${i.version}` : null],
      ['Servidor', i.hostname ? h('span.mono', i.hostname) : null],
      ['Sistema', i.platform ? `${i.platform} · ${i.arch} · Node ${i.node}` : null],
      ['Ligado desde', i.startedAt ? new Date(i.startedAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : null],
    ]));
}

function settingsView() {
  return h('div.srv-page', h('header', h('h1', 'Configurações')), claudeCard(() => { if (S.view === 'settings') renderShell(); }), telegramCard(), googleCard(), usersCard(), passwordCard(), sessionsCard(), themeCard(), aboutCard());
}

// ── Entrar, sair e avisos do servidor ────────────────────────────────────

/** Para onde vai quem entrou só para ler. */
function toReader() {
  const back = new URLSearchParams(window.location.search).get('voltar');
  window.location.replace(back && /^\/ler(\/|$)/.test(back) ? back : '/ler/');
}

async function logout() {
  S.entered = false;
  api.events.stop();
  await api.auth.logout();
  renderLogin();
}

async function enter() {
  S.entered = true;
  S.view = 'home';
  S.online = true;
  api.events.start();
  renderShell();
  // Se o Zima não informou o fuso, o servidor passa a usar o deste navegador
  api.invoke('app:timezone', Intl.DateTimeFormat().resolvedOptions().timeZone || '');
  const [info, library] = await Promise.all([api.info(), api.library.status(), loadCatalog(), loadImport(), loadClaude(), loadChannel()]);
  if (!S.entered) return;
  if (info && !info.error) S.info = info;
  if (library?.state) S.library = library;
  // Veio da biblioteca (/ler/) sem estar com a sessão aberta: depois da senha, volta para lá
  const back = new URLSearchParams(window.location.search).get('voltar');
  if (back && /^\/ler(\/|$)/.test(back)) { window.location.replace(back); return; }
  // Com a biblioteca pronta, a porta de entrada é o acervo; senão, o Painel (onde se resolve o HD)
  if (S.library?.state === 'ok') S.view = 'library';
  renderShell();
}

setCatalogHost({ repaint: (opts) => renderShell(opts), go, libraryOk: () => S.library?.state === 'ok', openPanel: () => { if (panelHidden) setPanelHidden(false); } });
wireCatalogEvents(() => (S.entered ? S.view : null));
setClaudeHost({ repaint: (opts) => renderShell(opts), go, view: () => (S.entered ? S.view : null), libraryOk: () => S.library?.state === 'ok', workById, coverUrl, putWork, works: () => C.works, unmark: (ids) => { for (const id of ids) C.checked.delete(id); } });
wireClaudeEvents();
setTelegramHost({ repaint: (opts) => renderShell(opts), go, view: () => (S.entered ? S.view : null), libraryOk: () => S.library?.state === 'ok', workById, putWork, clearSelection: () => { C.selected = null; C.checked.clear(); } });
wireTelegramEvents();

// Nada pisca quando um pedaço da tela é refeito (shared/renderer/ui.js). Uma vez só: boot()
// roda de novo depois de entrar com a senha e ao tentar de novo
let steady = false;
function steadyOnce() { if (!steady) { steady = true; steadyAnimations(); } }

api.on('library:status', (st) => {
  if (!S.entered) return;
  const before = S.library?.state;
  S.library = st;
  // No Painel a tela acompanha o HD; nas outras, só o indicador do topo
  if (S.view === 'home' && !document.querySelector('.modal-backdrop, dialog[open]')) renderShell(); else refreshChrome();
  // A biblioteca ligou ou desligou: o acervo e a importação mudam junto
  if (before !== st.state && (before === 'ok' || st.state === 'ok')) {
    Promise.all([loadCatalog(), loadImport()]).then(() => { if (S.entered && SPLIT.has(S.view) && !document.querySelector('.modal-backdrop')) renderShell({ keepScroll: true }); });
  }
  if (before && before !== st.state) {
    if (st.state === 'ok') toast('success', 'O HD da biblioteca está ligado.');
    else if (before === 'ok') toast('error', 'O HD da biblioteca saiu do ar. Nada será gravado até ele voltar.');
  }
});
api.on('toast', ({ kind, message }) => toast(kind, message));
watchConvert();
api.on('server:connection', ({ online }) => {
  if (!S.entered) return;
  S.online = online;
  refreshChrome();
  if (online) loadChannel();
  if (online) loadClaude().then(() => { if (S.entered) root.querySelector('.claude-bar')?.replaceWith(jobBar()); });
  if (online) api.library.status().then((st) => { if (st?.state && S.entered) { S.library = st; if (S.view === 'home') renderShell(); else refreshChrome(); } });
});
window.addEventListener('alexandria:sessao-encerrada', () => {
  if (!S.entered) return;
  S.entered = false;
  api.events.stop();
  renderLogin('A sessão foi encerrada. Entre de novo.');
});

async function boot() {
  steadyOnce();
  const st = await api.auth.state();
  if (!st || st.offline || typeof st.needsSetup !== 'boolean') { renderServerDown(st?.error); return; }
  S.hasUsers = !!st.hasUsers;
  if (st.needsSetup) renderSetup();
  else if (!st.authenticated) renderLogin();
  else if (st.role === 'user') toReader();
  else enter();
}

boot();
