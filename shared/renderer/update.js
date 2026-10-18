// Atualização automática na interface: banner, barra fina de download, ponto na versão e
// a seção "Atualizações" das Configurações (padrão Tecius).
import { h, clear, button, banner } from './ui.js';
import { formatBytes } from './format.js';

const api = window.api;
let status = { state: 'idle' };
const listeners = new Set();
const dismissed = new Set();

export async function initUpdates() {
  status = await api.update.status();
  api.on('update', (st) => { status = st; listeners.forEach((fn) => fn(st)); });
  listeners.forEach((fn) => fn(status));
}

export function onUpdate(fn) { listeners.add(fn); fn(status); return () => listeners.delete(fn); }
export const hasUpdate = (st = status) => ['available', 'downloading', 'downloaded'].includes(st.state);

/** Banner acima do conteúdo; some sozinho quando não há nada a dizer. */
export function updateBanner() {
  const host = h('div');
  const bar = h('div.update-bar', h('div', { style: { width: '0%' } }));
  document.body.append(bar);
  onUpdate((st) => {
    bar.style.display = st.state === 'downloading' ? '' : 'none';
    bar.firstChild.style.width = `${st.percent || 0}%`;
    const key = `${st.state}:${st.version}`;
    if (dismissed.has(key)) { clear(host); return; }
    const close = button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Fechar', onClick: () => { dismissed.add(key); clear(host); } });
    if (st.state === 'available') {
      clear(host, banner('info', `Nova versão disponível: ${st.version}`, `Você está na ${st.current}.`,
        button('Ver novidades', { kind: 'ghost', size: 'small', onClick: () => api.openExternal(st.notesUrl) }),
        button(st.manual ? 'Baixar no site' : 'Baixar atualização', { kind: 'primary', size: 'small', iconName: 'download', onClick: () => api.update.download() }), close));
    } else if (st.state === 'downloading') {
      const detail = st.total ? `${formatBytes(st.transferred || 0)} de ${formatBytes(st.total)}${st.bytesPerSecond ? ` · ${formatBytes(st.bytesPerSecond)}/s` : ''}` : 'Iniciando…';
      clear(host, banner('info', `Baixando a versão ${st.version || ''} — ${st.percent || 0}%`, detail));
    } else if (st.state === 'downloaded') {
      clear(host, banner('ok', `Versão ${st.version} pronta para instalar`, 'Ela também é instalada sozinha quando você fechar o app.',
        button('Reiniciar e instalar', { kind: 'primary', size: 'small', iconName: 'refresh', onClick: () => api.update.install() }), close));
    } else if (st.state === 'error' && st.error) {
      clear(host, banner('error', 'A atualização falhou', st.error, button('Tentar de novo', { size: 'small', iconName: 'refresh', onClick: () => api.update.check() }), close));
    } else clear(host);
  });
  return host;
}

/** Linha "App vX.Y.Z" com status e botão que muda conforme o estado. */
export function updateSettingsRow(appName) {
  const host = h('div.setting-row');
  onUpdate((st) => {
    const when = st.checkedAt ? ` · verificado às ${new Date(st.checkedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : '';
    const text = {
      dev: 'Modo de desenvolvimento — atualizações desativadas.',
      idle: `Verificação automática a cada 6 horas${when}.`,
      checking: 'Procurando atualizações…',
      'not-available': `Você está na versão mais recente${when}.`,
      available: `Versão ${st.version} disponível.`,
      downloading: `Baixando a versão ${st.version || ''}… ${st.percent || 0}%`,
      downloaded: `Versão ${st.version} pronta. Reinicie para instalar.`,
      error: st.error || 'Falha ao verificar.',
    }[st.state] || '';
    let action;
    if (st.state === 'available') action = button(st.manual ? 'Baixar no site' : 'Baixar', { kind: 'primary', iconName: 'download', onClick: () => api.update.download() });
    else if (st.state === 'downloaded') action = button('Reiniciar e instalar', { kind: 'primary', iconName: 'refresh', onClick: () => api.update.install() });
    else action = button(st.state === 'checking' ? 'Verificando…' : 'Verificar agora', { iconName: st.state === 'checking' ? 'loader' : 'refresh', disabled: ['checking', 'downloading', 'dev'].includes(st.state), onClick: () => api.update.check() });
    if (st.state === 'checking') action.querySelector('.icon')?.classList.add('spin');
    clear(host,
      h('div.info', h('div.label', `${appName} v${st.current || ''}`), h('div.desc', st.state === 'error' ? h('span', { style: { color: 'var(--err)' } }, text) : text)),
      action);
  });
  return host;
}

export function versionLabel(version) {
  const el = h('button.row.btn.ghost.small', { title: 'Atualizações' });
  onUpdate((st) => clear(el, hasUpdate(st) ? h('span.version-dot') : null, h('span.faint', `v${version}`)));
  return el;
}

