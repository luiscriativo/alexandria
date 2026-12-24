// Atualização automática na interface, igual no Alexandria e no Admin:
//  - a janela de atualização: pergunta se quer atualizar, mostra o download com andamento (dá
//    para cancelar ou continuar usando o app) e, no fim, pergunta se reinicia agora ou depois;
//  - o aviso acima do conteúdo (para quem disse "agora não" ou fechou a janela), a barra fina
//    no topo durante o download, o ponto na versão e a linha "Atualizações" das Configurações.
// O app instala sozinho, sem abrir o instalador: "Reiniciar agora" fecha, atualiza e reabre;
// "Mais tarde" instala quando o app for fechado.
// No Android (estado com mobile: true) o caminho é o mesmo até o download terminar; aí quem
// instala é o sistema, pela tela dele: "Instalar agora" chama essa tela e a pessoa confirma. Na
// primeira vez falta a permissão do Android para o app instalar as atualizações dele, e a
// janela explica como dar (needsPermission).
import { h, clear, icon, button, busyButton, banner, toast, modal } from './ui.js';
import { formatBytes, formatEta } from './format.js';

const api = window.api;
let status = { state: 'idle' };
let appName = 'Alexandria';
const listeners = new Set();
const dismissed = new Set(); // avisos fechados nesta sessão (estado:versão)
const asked = new Set();     // versões que a janela já perguntou nesta sessão
const offered = new Set();   // versões cujo "reiniciar agora ou depois" já foi mostrado
let dialog = null;           // a janela aberta: { close }
let waiting = 0;

export async function initUpdates(name) {
  if (name) appName = name;
  status = await api.update.status();
  api.on('update', (st) => {
    const prev = status;
    status = st;
    listeners.forEach((fn) => fn(st));
    react(prev, st);
  });
  listeners.forEach((fn) => fn(status));
  react({ state: 'idle' }, status);
}

export function onUpdate(fn) { listeners.add(fn); fn(status); return () => listeners.delete(fn); }
export const hasUpdate = (st = status) => ['available', 'downloading', 'downloaded', 'installing'].includes(st.state);

/** A tela está livre para uma pergunta? (sem outra janela aberta e sem uma obra aberta para ler) */
const screenFree = () => !document.querySelector('.modal-backdrop') && !document.documentElement.classList.contains('viewer-open');

/** Abre a janela assim que a tela estiver livre, se o estado ainda for o mesmo. */
function openWhenFree(state) {
  clearInterval(waiting);
  const tryOpen = () => {
    if (status.state !== state || dialog) { clearInterval(waiting); return true; }
    if (!screenFree()) return false;
    clearInterval(waiting);
    openUpdateDialog();
    return true;
  };
  if (!tryOpen()) waiting = setInterval(tryOpen, 1500);
}

/** O que a tela faz sozinha quando o estado muda. */
function react(prev, st) {
  // Achou versão nova: pergunta uma vez por versão, a cada abertura do app
  if (st.state === 'available' && !asked.has(st.version)) { asked.add(st.version); openWhenFree('available'); }
  // Terminou de baixar com a janela fechada (a pessoa continuou usando o app): reiniciar agora ou depois?
  if (st.state === 'downloaded' && !offered.has(st.version)) { offered.add(st.version); if (!dialog) openWhenFree('downloaded'); }
  // Download cancelado: a janela fecha e o aviso de "nova versão" continua lá em cima
  if (prev.state === 'downloading' && st.state === 'available') {
    dialog?.close();
    toast('info', 'Atualização cancelada. O que já tinha sido baixado foi apagado.');
  }
}

/** "Atualizar": começa a baixar e mostra o andamento (no modo manual, abre a página da versão). */
function startUpdate() {
  api.update.download();
  if (!status.manual) openUpdateDialog();
}

async function restartNow() {
  const r = await api.update.install();
  // Com algo em andamento (um envio, por exemplo) o app avisa e não reinicia
  return r?.ok !== false;
}

/** Android: chama a tela de instalação do sistema (ou explica a permissão que falta). */
async function installNow() {
  const r = await api.update.install();
  if (r?.needsPermission) { if (!dialog) openUpdateDialog(); return false; }
  // Quando o arquivo não serve, o aviso já vem da parte principal (junto com o estado de erro)
  if (r?.error && status.state !== 'error') toast('error', r.error);
  return r?.ok !== false;
}

const downloadDetail = (st) => {
  if (!st.total) return 'Começando…';
  const left = st.bytesPerSecond > 0 ? formatEta((st.total - (st.transferred || 0)) / st.bytesPerSecond) : '';
  return [`${formatBytes(st.transferred || 0)} de ${formatBytes(st.total)}`, st.bytesPerSecond ? `${formatBytes(st.bytesPerSecond)}/s` : '', left ? `falta ${left}` : ''].filter(Boolean).join(' · ');
};

// ── A janela de atualização ──────────────────────────────────────────────

/** Uma tela da janela por estado; `update` só troca os números (o andamento chega várias vezes por segundo). */
function viewFor(st, close) {
  const actions = (...kids) => h('div.upd-actions', ...kids);
  const versions = () => h('div.upd-versions', h('span.upd-from', `v${st.current}`), icon('arrow-right'), h('span.upd-to', `v${st.version}`));

  if (st.state === 'available') {
    const notes = st.notesUrl ? button('Ver as novidades', { kind: 'ghost', size: 'small', iconName: 'external', onClick: () => api.openExternal(st.notesUrl) }) : null;
    if (st.manual) {
      return { el: h('div.upd', versions(),
        h('p', `Há uma versão nova do ${appName}. Neste tipo de instalação o app não consegue se atualizar sozinho: a versão nova é baixada na página do ${appName}.`),
        actions(notes, h('span.spacer'), button('Agora não', { onClick: close }), button('Abrir a página de download', { kind: 'primary', iconName: 'external', onClick: () => { api.update.download(); close(); } }))) };
    }
    return { el: h('div.upd', versions(),
      h('p', st.mobile
        ? `Há uma versão nova do ${appName}. Ela baixa aqui mesmo, com o andamento na tela. No fim, o Android pede a sua confirmação para instalar. A sua conta, o que você já leu e as obras baixadas continuam.`
        : `Há uma versão nova do ${appName}. Ela baixa aqui mesmo, com o andamento na tela, e o app reinicia sozinho: não é preciso acompanhar nenhum instalador.`),
      actions(notes, h('span.spacer'), button('Agora não', { onClick: close }), button('Atualizar', { kind: 'primary', iconName: 'download', onClick: () => api.update.download() }))) };
  }

  if (st.state === 'downloading') {
    const percent = h('span.upd-percent');
    const label = h('span.upd-label');
    const bar = h('div.progress.signal', h('div'));
    const detail = h('div.upd-detail');
    // Fica em "Cancelando…" até o download parar de fato (aí a janela fecha sozinha, em react())
    const cancel = busyButton('Cancelar', { kind: 'ghost danger', iconName: 'x', busyLabel: 'Cancelando…', title: 'Para o download e apaga o que já foi baixado' }, async () => { await api.update.cancel(); await new Promise((r) => setTimeout(r, 4000)); });
    const update = (s) => {
      const checking = s.resumed || (s.percent >= 100 && s.total > 0); // conferindo o arquivo já baixado
      percent.textContent = `${s.percent || 0}%`;
      label.textContent = s.resumed ? `Conferindo a versão ${s.version}, já baixada…` : checking ? 'Conferindo o download…' : `Baixando a versão ${s.version}`;
      bar.classList.toggle('indeterminate', checking || !s.total);
      bar.firstChild.style.width = `${s.percent || 0}%`;
      detail.textContent = s.resumed ? 'Não é preciso baixar de novo.' : downloadDetail(s);
    };
    update(st);
    return { update, el: h('div.upd',
      h('div.upd-head', percent, label), bar, detail,
      h('p.small.muted', `Pode continuar usando o ${appName}: quando o download terminar, você escolhe se ${st.mobile ? 'instala' : 'reinicia'} na hora ou depois.`),
      actions(cancel, h('span.spacer'), button('Continuar usando o app', { kind: 'primary', onClick: close }))) };
  }

  if (st.state === 'downloaded' && st.mobile) {
    // Primeira vez: o Android ainda não deixa o app instalar as atualizações dele
    if (st.needsPermission) {
      return { el: h('div.upd',
        h('div.upd-ready', icon('info'), h('div', h('div.upd-title', 'Falta uma permissão do Android'), h('div.small.muted', 'É uma vez só.'))),
        h('p', `O Android só instala a versão nova se você permitir que o ${appName} instale as atualizações dele.`),
        h('ol.upd-steps',
          h('li', 'Toque em "Abrir a permissão".'),
          h('li', 'Na tela do Android, ligue "Permitir desta fonte".'),
          h('li', `Volte para o ${appName}: a instalação continua sozinha.`)),
        actions(h('span.spacer'), button('Mais tarde', { onClick: close }), button('Abrir a permissão', { kind: 'primary', iconName: 'external', onClick: () => api.update.allowInstall() }))) };
    }
    return { el: h('div.upd',
      h('div.upd-ready', icon('check-circle'), h('div', h('div.upd-title', `Versão ${st.version} pronta`), h('div.small.muted', 'Falta só instalar.'))),
      h('p', 'O Android abre a tela de instalação dele: toque em "Atualizar" e, quando terminar, em "Abrir". A sua conta, o que você já leu e as obras baixadas continuam.'),
      h('p.small.muted', 'Se preferir depois, a versão fica guardada no aparelho e este aviso continua aqui.'),
      actions(h('span.spacer'), button('Mais tarde', { onClick: close }), busyButton('Instalar agora', { kind: 'primary', iconName: 'download', busyLabel: 'Abrindo a instalação…' }, installNow))) };
  }

  if (st.state === 'downloaded') {
    return { el: h('div.upd',
      h('div.upd-ready', icon('check-circle'), h('div', h('div.upd-title', `Versão ${st.version} pronta`), h('div.small.muted', 'Falta só reiniciar.'))),
      h('p', `O ${appName} fecha, atualiza e abre de novo sozinho, em alguns segundos. Se preferir depois, é só continuar: a versão nova entra quando você fechar o app, e na próxima abertura ele já estará atualizado.`),
      actions(h('span.spacer'), button('Mais tarde', { onClick: close }), busyButton('Reiniciar agora', { kind: 'primary', iconName: 'refresh', busyLabel: 'Reiniciando…' }, restartNow))) };
  }

  if (st.state === 'installing') {
    return { el: h('div.upd',
      h('div.upd-ready', icon('loader', 'spin'), h('div', h('div.upd-title', 'Reiniciando para atualizar…'), h('div.small.muted', `O ${appName} vai fechar e abrir de novo sozinho. Não é preciso fazer nada.`))),
      h('div.progress.signal.indeterminate', h('div'))) };
  }

  if (st.state === 'error') {
    return { el: h('div.upd',
      banner('error', 'A atualização não terminou', st.error || 'Algo deu errado.'),
      h('p.small.muted', 'Nada ficou pela metade: o que tinha sido baixado foi apagado e o app continua na versão atual.'),
      actions(h('span.spacer'), button('Fechar', { onClick: close }), button('Tentar de novo', { kind: 'primary', iconName: 'refresh', onClick: () => api.update.check() }))) };
  }

  if (st.state === 'checking') {
    return { el: h('div.upd', h('div.upd-ready', icon('loader', 'spin'), h('div', h('div.upd-title', 'Procurando a versão nova…')))) };
  }

  return { el: h('div.upd',
    h('div.upd-ready', icon('check-circle'), h('div', h('div.upd-title', 'Você está na versão mais recente'), h('div.small.muted', `${appName} v${st.current || ''}`))),
    actions(h('span.spacer'), button('Fechar', { kind: 'primary', onClick: close }))) };
}

/** Abre a janela de atualização (uma só), que acompanha o estado até ser fechada. */
export function openUpdateDialog() {
  if (dialog) return;
  const host = h('div');
  let view = null;
  let kind = '';
  let stop = () => {};
  modal({
    title: `Atualização do ${appName}`, iconName: 'download',
    body: (close) => {
      dialog = { close };
      stop = onUpdate((st) => {
        // Estado novo: troca a tela; o mesmo estado: só atualiza os números
        const k = `${st.state}:${st.manual ? 'manual' : ''}:${st.needsPermission ? 'permissao' : ''}`;
        if (k === kind && view?.update) { view.update(st); return; }
        kind = k;
        view = viewFor(st, close);
        clear(host, view.el);
      });
      return host;
    },
  }).then(() => { stop(); dialog = null; });
}

// ── Aviso, Configurações e versão ────────────────────────────────────────

/** Aviso acima do conteúdo; some sozinho quando não há nada a dizer. */
export function updateBanner() {
  const host = h('div');
  const bar = h('div.update-bar', h('div', { style: { width: '0%' } }));
  document.body.append(bar);
  let shown = '';  // o aviso que está na tela
  let live = null; // durante o download: troca só o que muda (os números)
  onUpdate((st) => {
    bar.style.display = st.state === 'downloading' ? '' : 'none';
    bar.firstChild.style.width = `${st.percent || 0}%`;
    const key = `${st.state}:${st.version}`;
    if (dismissed.has(key)) { clear(host); shown = ''; live = null; return; }
    // O estado chega de novo muitas vezes (no download, várias por segundo). Refazer o aviso a
    // cada vez repetia a animação de entrada dele e o deixava piscando: com o mesmo aviso na
    // tela, só os números mudam
    const sig = [st.state, st.version, st.manual, st.mobile, st.resumed, st.error].join('|');
    if (sig === shown) { live?.(st); return; }
    shown = sig;
    live = null;
    const close = button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Fechar', onClick: () => { dismissed.add(key); clear(host); } });
    if (st.state === 'available') {
      clear(host, banner('info', `Nova versão disponível: ${st.version}`, `Você está na ${st.current}.`,
        st.notesUrl ? button('Ver novidades', { kind: 'ghost', size: 'small', onClick: () => api.openExternal(st.notesUrl) }) : null,
        button(st.manual ? 'Baixar no site' : 'Atualizar', { kind: 'primary', size: 'small', iconName: 'download', onClick: startUpdate }), close));
    } else if (st.state === 'downloading') {
      const title = (s2) => (s2.resumed ? `Conferindo a versão ${s2.version || ''}, já baixada…` : `Baixando a versão ${s2.version || ''}: ${s2.percent || 0}%`);
      const el = banner('info', title(st), st.resumed ? '' : downloadDetail(st), button('Ver andamento', { size: 'small', onClick: openUpdateDialog }));
      const titleEl = el.querySelector('.title');
      const textEl = el.querySelector('.text');
      live = (s2) => { titleEl.textContent = title(s2); if (textEl) textEl.textContent = downloadDetail(s2); };
      clear(host, el);
    } else if (st.state === 'downloaded' && st.mobile) {
      clear(host, banner('ok', `Versão ${st.version} pronta para instalar`, 'O Android pede a sua confirmação.',
        busyButton('Instalar agora', { kind: 'primary', size: 'small', iconName: 'download', busyLabel: 'Abrindo…' }, installNow), close));
    } else if (st.state === 'downloaded') {
      clear(host, banner('ok', `Versão ${st.version} pronta`, 'Ela entra quando você reiniciar, ou sozinha quando fechar o app.',
        busyButton('Reiniciar agora', { kind: 'primary', size: 'small', iconName: 'refresh', busyLabel: 'Reiniciando…' }, restartNow), close));
    } else if (st.state === 'installing') {
      clear(host, banner('info', 'Reiniciando para atualizar…', `O ${appName} vai fechar e abrir de novo sozinho.`));
    } else if (st.state === 'error' && st.error) {
      clear(host, banner('error', 'A atualização falhou', st.error, button('Tentar de novo', { size: 'small', iconName: 'refresh', onClick: () => api.update.check() }), close));
    } else clear(host);
  });
  return host;
}

/** Linha "App vX.Y.Z" com status e botão que muda conforme o estado. */
export function updateSettingsRow(name) {
  const host = h('div.setting-row');
  let shown = '';
  let desc = null;
  onUpdate((st) => {
    // No download só o texto muda: o botão "Ver andamento" não é refeito a cada aviso
    const sig = [st.state, st.version, st.manual, st.mobile, st.error, st.checkedAt, st.current].join('|');
    if (sig === shown && st.state !== 'downloading') return;
    if (sig === shown && desc) { desc.textContent = `Baixando a versão ${st.version || ''}… ${st.percent || 0}%`; return; }
    shown = sig;
    const when = st.checkedAt ? ` · verificado às ${new Date(st.checkedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : '';
    const text = {
      dev: st.mobile ? 'Versão de teste: não procura atualizações.' : 'Modo de desenvolvimento — atualizações desativadas.',
      idle: `Verificação automática ao abrir o app e a cada 6 horas${when}.`,
      checking: 'Procurando atualizações…',
      'not-available': `Você está na versão mais recente${when}.`,
      available: `Versão ${st.version} disponível.`,
      downloading: `Baixando a versão ${st.version || ''}… ${st.percent || 0}%`,
      downloaded: st.mobile ? `Versão ${st.version} pronta para instalar.` : `Versão ${st.version} pronta. Entra ao reiniciar, ou sozinha ao fechar o app.`,
      installing: 'Reiniciando para atualizar…',
      error: st.error || 'Falha ao verificar.',
    }[st.state] || '';
    let action;
    if (st.state === 'available') action = button(st.manual ? 'Baixar no site' : 'Atualizar', { kind: 'primary', iconName: 'download', onClick: startUpdate });
    else if (st.state === 'downloading') action = button('Ver andamento', { onClick: openUpdateDialog });
    else if (st.state === 'downloaded' && st.mobile) action = busyButton('Instalar agora', { kind: 'primary', iconName: 'download', busyLabel: 'Abrindo…' }, installNow);
    else if (st.state === 'downloaded') action = busyButton('Reiniciar agora', { kind: 'primary', iconName: 'refresh', busyLabel: 'Reiniciando…' }, restartNow);
    else action = button(st.state === 'checking' ? 'Verificando…' : 'Verificar agora', { iconName: st.state === 'checking' ? 'loader' : 'refresh', disabled: ['checking', 'installing', 'dev'].includes(st.state), onClick: () => api.update.check() });
    if (st.state === 'checking') action.querySelector('.icon')?.classList.add('spin');
    desc = h('div.desc', st.state === 'error' ? h('span', { style: { color: 'var(--err)' } }, text) : text);
    clear(host, h('div.info', h('div.label', `${name} v${st.current || ''}`), desc), action);
  });
  return host;
}

export function versionLabel(version) {
  const el = h('button.row.btn.ghost.small', { title: 'Atualizações' });
  onUpdate((st) => clear(el, hasUpdate(st) ? h('span.version-dot') : null, h('span.faint', `v${version}`)));
  return el;
}
