// Telas de configuração do Telegram, comuns aos dois apps:
//  1. credenciais (api_id e api_hash, criados uma vez em my.telegram.org)
//  2. login (QR code pelo celular, ou número de telefone + código)
//  3. escolha do canal
// Usadas no assistente de boas-vindas e em Configurações.
import { h, clear, icon, button, busyButton, toast, banner, colorFor, initials, promptDialog } from './ui.js';

const api = window.api;

// ── 1. Credenciais ───────────────────────────────────────────────────────

export function credentialsForm({ settings, onSaved, showImport = false, compact = false }) {
  const idInput = h('input.input', { inputmode: 'numeric', placeholder: 'ex.: 1234567', value: settings.apiId ?? '', autocomplete: 'off' });
  const hashInput = h('input.input', { type: 'password', placeholder: settings.has_apiHash ? '•••••••••••••••• (já salvo — deixe vazio para manter)' : '32 caracteres, ex.: 0123456789abcdef0123456789abcdef', autocomplete: 'off', spellcheck: false });
  const reveal = button('', { kind: 'ghost', size: 'small', iconName: 'eye', title: 'Mostrar/ocultar', onClick: () => {
    hashInput.type = hashInput.type === 'password' ? 'text' : 'password';
    clear(reveal, icon(hashInput.type === 'password' ? 'eye' : 'eye-off'));
  } });
  const err = h('div.error-text');

  const save = busyButton('Salvar e conectar', { kind: 'primary', iconName: 'key', busyLabel: 'Conectando ao Telegram…' }, async () => {
    err.textContent = '';
    const apiHash = hashInput.value.trim() || (settings.has_apiHash ? '__keep__' : '');
    if (!apiHash) { err.textContent = 'Preencha o api_hash.'; hashInput.focus(); return; }
    const r = await api.tg.setCredentials({ apiId: idInput.value, apiHash: apiHash === '__keep__' ? null : apiHash });
    if (r?.error) { err.textContent = r.error; return; }
    toast('success', 'Credenciais salvas com segurança.');
    hashInput.value = '';
    onSaved?.(r.status);
  });

  const howto = h('details.card.pad', { open: !compact && !settings.has_apiHash },
    h('summary', { style: { cursor: 'pointer', fontWeight: 650 } }, 'Como conseguir o api_id e o api_hash (uma vez só)'),
    h('ol.howto', { style: { marginTop: '12px' } },
      h('li', 'Abra ', h('a', { href: 'https://my.telegram.org/apps' }, 'my.telegram.org/apps'), ' e entre com o seu número (o código chega no Telegram).'),
      h('li', 'Em ', h('b', 'API development tools'), ', preencha ', h('b', 'App title'), ' (ex.: Alexandria) e ', h('b', 'Short name'), ' (ex.: alexandria). O resto pode ficar como está.'),
      h('li', 'Clique em ', h('b', 'Create application'), ' e copie o ', h('b', 'App api_id'), ' e o ', h('b', 'App api_hash'), ' para cá.'),
      h('li', 'Pode usar o mesmo par no Alexandria e no Alexandria Admin: ele só identifica o aplicativo, não a conta.')));

  return h('div.col', { style: { gap: '14px' } },
    compact ? null : howto,
    h('div.row', { style: { gap: '14px', alignItems: 'flex-start' } },
      h('div.field', { style: { width: '200px' } }, h('label', 'api_id'), idInput),
      h('div.field.grow', h('label', 'api_hash'), h('div.input-wrap', hashInput, reveal))),
    err,
    h('div.row', save, showImport ? importButton(onSaved) : null, h('span.spacer'),
      h('span.faint.small.row', { style: { gap: '6px' } }, icon('key'), `Guardado criptografado neste ${document.documentElement.classList.contains('mobile') ? 'aparelho' : 'computador'}`)),
    compact ? howto : null);
}

export function importButton(onDone) {
  return busyButton('Usar arquivo de configuração', { kind: 'ghost', iconName: 'file-in', busyLabel: 'Abrindo…' }, async () => {
    const r = await api.setup.import();
    if (r?.canceled) return;
    if (r?.error) { toast('error', r.error); return; }
    toast('success', `Configuração importada${r.channelTitle ? ` — canal "${r.channelTitle}"` : ''}.`);
    onDone?.(await api.tg.status());
  });
}

// ── 2. Login ─────────────────────────────────────────────────────────────

/**
 * Painel de login. Chama onLoggedIn(user) no fim. Cancela o QR ao sair da tela
 * (o retorno tem .dispose()).
 */
export function loginPanel({ onLoggedIn, accountHint = '', preferPhone = false }) {
  // No celular o QR code não serve (seria preciso outro aparelho para ler): começa pelo número
  let mode = preferPhone ? 'phone' : 'qr';
  let disposed = false;
  let unsubQr = null;
  const host = h('div.col', { style: { gap: '16px' } });
  const tabs = h('div.segmented',
    h('button', { class: preferPhone ? '' : 'active', onclick: () => setMode('qr') }, icon('qr'), 'QR code'),
    h('button', { class: preferPhone ? 'active' : '', onclick: () => setMode('phone') }, icon('phone'), 'Número de telefone'));
  const body = h('div');
  host.append(accountHint ? h('p.muted', accountHint) : null, tabs, body);

  function setMode(m) {
    mode = m;
    [...tabs.children].forEach((b, i) => b.classList.toggle('active', (i === 0) === (m === 'qr')));
    api.tg.cancelLogin();
    unsubQr?.();
    if (m === 'qr') renderQr(); else renderPhone();
  }

  function renderQr() {
    const qrBox = h('div.qr-box', h('div.skeleton', { style: { width: '100%', height: '100%' } }));
    const status = h('div.row.muted', icon('loader', 'spin'), 'Gerando o QR code…');
    const expires = h('div.faint.small');
    clear(body, h('div.row', { style: { gap: '28px', alignItems: 'center', flexWrap: 'wrap' } },
      qrBox,
      h('div.col.grow', { style: { minWidth: '260px', gap: '14px' } },
        h('h3', 'Escaneie com o Telegram do celular'),
        h('ol.howto',
          h('li', 'Abra o ', h('b', 'Telegram'), ' no celular.'),
          h('li', 'Toque em ', h('b', 'Configurações'), ' → ', h('b', 'Dispositivos'), ' → ', h('b', 'Conectar dispositivo'), '.'),
          h('li', 'Aponte a câmera para este código.')),
        status, expires)));
    let timer = null;
    unsubQr = api.on('tg:qr', ({ dataUrl, expiresAt }) => {
      clear(qrBox, h('img', { src: dataUrl, alt: 'QR code para entrar no Telegram' }), h('div.qr-logo', icon('tv')));
      clear(status, icon('clock'), 'Esperando a leitura do código…');
      clearInterval(timer);
      const tick = () => {
        const s = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
        expires.textContent = s ? `O código muda sozinho em ${s} s.` : 'Gerando um novo código…';
      };
      tick();
      timer = setInterval(tick, 1000);
    });
    api.tg.loginQr().then((r) => {
      clearInterval(timer);
      if (disposed || mode !== 'qr') return;
      if (r?.canceled) return;
      if (r?.error) {
        clear(status, icon('x-circle'), r.error);
        status.style.color = 'var(--err)';
        clear(expires, button('Tentar de novo', { size: 'small', iconName: 'refresh', onClick: renderQr }));
        return;
      }
      onLoggedIn?.(r.user);
    });
  }

  function renderPhone() {
    const phone = h('input.input', { type: 'tel', placeholder: '+55 11 91234-5678', autocomplete: 'off' });
    const code = h('input.input', { inputmode: 'numeric', placeholder: 'código de 5 dígitos', autocomplete: 'one-time-code', disabled: true, style: { letterSpacing: '.2em' } });
    const err = h('div.error-text');
    const info = h('div.muted.small');
    let sent = false;
    const send = busyButton('Enviar código', { iconName: 'phone', busyLabel: 'Enviando…' }, async () => {
      err.textContent = '';
      if (!/\d{8,}/.test(phone.value.replace(/\D/g, ''))) { err.textContent = 'Digite o número com DDI e DDD, ex.: +55 11 91234-5678.'; return; }
      const r = await api.tg.sendCode(phone.value);
      if (r?.error) { err.textContent = r.error; return; }
      sent = true;
      code.disabled = false;
      enter.disabled = false;
      code.focus();
      info.textContent = r.viaApp ? 'O código foi enviado para o app do Telegram (procure a conversa "Telegram").' : 'O código foi enviado por SMS.';
    });
    const enter = busyButton('Entrar', { kind: 'primary', iconName: 'log-out', busyLabel: 'Entrando…' }, async () => {
      err.textContent = '';
      if (!sent) return;
      const r = await api.tg.signIn(code.value);
      if (r?.canceled) return;
      if (r?.error) { err.textContent = r.error; return; }
      onLoggedIn?.(r.user);
    });
    enter.disabled = true;
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') enter.click(); });
    phone.addEventListener('keydown', (e) => { if (e.key === 'Enter') send.click(); });
    clear(body, h('div.col', { style: { gap: '14px', maxWidth: '440px' } },
      h('div.field', h('label', 'Número de telefone da conta'), h('div.row', phone, send)),
      h('div.field', h('label', 'Código recebido'), h('div.row', code, enter)),
      info, err));
    setTimeout(() => phone.focus(), 30);
  }

  if (preferPhone) renderPhone(); else renderQr();
  return {
    el: host,
    dispose() { disposed = true; unsubQr?.(); api.tg.cancelLogin(); },
  };
}

/** Pedido de senha (verificação em duas etapas), ligado uma vez por app. */
export function installPasswordPrompt() {
  let lastError = '';
  api.on('tg:password-error', ({ message }) => { lastError = message; });
  api.on('tg:password-needed', async ({ hint }) => {
    const pw = await promptDialog({
      title: 'Verificação em duas etapas',
      message: 'Esta conta tem uma senha extra no Telegram. Digite-a para continuar.',
      label: hint ? `Senha (dica: ${hint})` : 'Senha',
      type: 'password',
      confirmLabel: 'Entrar',
      errorText: lastError,
    });
    lastError = '';
    api.tg.password(pw);
  });
}

// ── 3. Canal ─────────────────────────────────────────────────────────────

/**
 * Lista para escolher o canal do acervo. Grupos e canais públicos nunca aparecem.
 * - Admin (requireAdmin): só os canais que a conta criou (se não criou nenhum, os que ela pode postar).
 * - Leitor: os canais que a conta criou e os canais privados de que ela participa (o acervo para
 *   o qual foi convidada está entre eles). O canal da estante pessoal ("Minhas obras") nunca
 *   aparece: o app cuida dele sozinho e ele não é um acervo. Antes, quem tinha criado qualquer
 *   canal (a própria estante, por exemplo) via só os seus e não achava o acervo num aparelho novo.
 * O canal já escolhido aparece sempre.
 */
// O nome do canal da estante pessoal (o mesmo de shared/main/shelf.js)
const SHELF_TITLE = 'Alexandria · Minha estante';
// O canal em que o app guarda o progresso de leitura da pessoa (shared/main/progress-sync.js):
// também é cuidado só pelo app e nunca é um acervo, nem para quem lê nem para o Admin
const PROGRESS_TITLE = 'Alexandria · Leitura';

export function channelPicker({ selectedId, requireAdmin = false, onSelected, autofocus = true }) {
  const list = h('div.channel-list', [1, 2, 3].map(() => h('div.skeleton', { style: { height: '62px' } })));
  const status = h('div');
  const search = h('input.input', { type: 'search', placeholder: 'Procurar canal pelo nome…', autocomplete: 'off', 'aria-label': 'Procurar canal' });
  const count = h('span.small.faint');
  const filters = h('div.row', { style: { gap: '12px', flexWrap: 'wrap' } },
    h('div.input-wrap.grow', { style: { minWidth: '220px' } }, icon('search'), search),
    count);
  const host = h('div.col', { style: { gap: '12px' } }, status, filters, list);
  let channels = [];
  let selected = String(selectedId ?? '');

  const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  /** Os canais que entram na lista (ver o comentário acima). */
  function candidates() {
    const isSel = (c) => String(c.id) === selected;
    const usable = channels.filter((c) => c.title !== PROGRESS_TITLE);
    const own = usable.filter((c) => c.isBroadcast && c.isCreator);
    let base = own;
    if (requireAdmin) { if (!own.length) base = usable.filter((c) => c.isBroadcast && c.canPost); }
    else base = usable.filter((c) => c.isBroadcast && (c.isCreator || c.isPrivate) && c.title !== SHELF_TITLE);
    const cur = channels.find(isSel);
    return cur && !base.includes(cur) ? [cur, ...base] : base;
  }

  function render() {
    const q = norm(search.value.trim());
    const base = candidates();
    const shown = base.filter((c) => !q || norm(c.title).includes(q));
    count.textContent = q ? `${shown.length} de ${base.length}` : (base.length === 1 ? '1 canal' : `${base.length} canais`);
    if (!shown.length) {
      clear(list, h('div.empty', { style: { padding: '24px' } }, icon('search'),
        h('p', q ? `Nenhum canal com "${search.value.trim()}".` : requireAdmin ? 'Nenhum canal criado por esta conta. Crie um canal privado no Telegram (Novo canal → Privado) e volte aqui.' : 'Nenhum canal privado nesta conta. Peça para ser adicionado(a) ao canal do acervo e aceite o convite.'),
        q ? null : button('Atualizar', { size: 'small', iconName: 'refresh', onClick: load })));
      return;
    }
    clear(list, shown.map((c) => {
      const isSel = String(c.id) === selected;
      const el = h(`button.channel-option${isSel ? '.selected' : ''}`,
        h('div.avatar', { style: { background: colorFor(c.title) } }, initials(c.title)),
        h('div.grow',
          h('div', { style: { fontWeight: 650 } }, c.title),
          h('div.small.muted', [c.isPrivate ? 'Canal privado' : 'Canal público', c.isCreator ? '· criado por você' : c.isAdmin ? '· você é administrador' : ''].join(' '))),
        c.isCreator ? h('span.badge.ok', 'seu canal') : null,
        isSel ? icon('check-circle') : null);
      el.addEventListener('click', async () => {
        [...list.children].forEach((x) => x.classList.remove('selected'));
        el.classList.add('selected');
        const rr = await api.tg.selectChannel(c.id);
        if (rr?.error) { toast('error', rr.error); el.classList.remove('selected'); return; }
        selected = String(c.id);
        toast('success', `Canal "${c.title}" escolhido.`);
        onSelected?.(rr.channel);
      });
      return el;
    }));
  }

  async function load() {
    clear(status);
    const r = await api.tg.channels();
    if (r?.error) {
      clear(list);
      clear(status, banner('error', 'Não foi possível listar os canais', r.error, button('Tentar de novo', { size: 'small', iconName: 'refresh', onClick: load })));
      return;
    }
    channels = r.channels;
    if (!channels.length) {
      clear(list);
      filters.classList.add('hidden');
      clear(status, banner('warn', 'Nenhum canal encontrado nesta conta',
        requireAdmin ? 'Crie um canal privado no Telegram (Novo canal → Privado) e volte aqui.' : 'Peça para ser adicionado(a) ao canal do acervo e aceite o convite.',
        button('Atualizar', { size: 'small', iconName: 'refresh', onClick: load })));
      return;
    }
    filters.classList.remove('hidden');
    render();
    if (autofocus) setTimeout(() => search.focus(), 30);
  }

  search.addEventListener('input', render);
  load();
  return { el: host, reload: load };
}

// ── Cartão "conta conectada" (Configurações) ─────────────────────────────

export function accountCard(status, { onLogout }) {
  const u = status.user;
  return h('div.row', { style: { gap: '14px' } },
    h('div.avatar', { style: { width: '44px', height: '44px', borderRadius: '4px', display: 'grid', placeItems: 'center', fontFamily: 'var(--font-mono)', fontWeight: 600, color: '#fff', background: colorFor(u?.name || '?') } }, initials(u?.name)),
    h('div.grow',
      h('div.row', { style: { gap: '8px' } }, h('span', { style: { fontWeight: 650 } }, u?.name || '—'), u?.premium ? h('span.badge.signal', { title: 'Conta do Telegram Premium' }, icon('star'), 'Premium') : null),
      h('div.small.muted', [u?.phone, u?.username ? `@${u.username}` : ''].filter(Boolean).join(' · ') || 'Conta do Telegram')),
    busyButton('Sair desta conta', { kind: 'ghost danger', iconName: 'log-out', busyLabel: 'Saindo…' }, async () => { await onLogout?.(); }));
}
