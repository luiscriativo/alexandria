// Tela de Diagnóstico: o que está funcionando, o que não está, e um botão para corrigir.
import { h, clear, icon, busyButton, toast, linkify } from './ui.js';

const api = window.api;
const STATE_TEXT = { ok: 'OK', warn: 'Atenção', error: 'Problema', busy: 'Verificando' };

/**
 * @param {object} o
 * @param {(fixId: string) => Promise<void>|void} o.onFix   ações específicas do app
 * @param {string} [o.howItWorks]
 * @param {boolean} [o.showHeader]   título dentro da tela (o Admin já tem na barra)
 */
export function diagnosticsView({ onFix, howItWorks, showHeader = true }) {
  const list = h('div.col', { style: { gap: 0 } });
  const summary = h('div');
  const run = async () => {
    clear(list, [1, 2, 3, 4].map(() => h('div.skeleton', { style: { height: '56px', margin: '8px 0' } })));
    const checks = await api.diag.run();
    if (checks?.error) { clear(list, h('p', checks.error)); return; }
    const bad = checks.filter((c) => c.state === 'error').length;
    const warn = checks.filter((c) => c.state === 'warn').length;
    clear(summary, h(`div.banner.${bad ? 'error' : warn ? 'warn' : 'ok'}`,
      icon(bad ? 'x-circle' : warn ? 'alert' : 'check-circle'),
      h('div.grow',
        h('div.title', bad ? (bad === 1 ? '1 problema encontrado' : `${bad} problemas encontrados`) : warn ? 'Funcionando, com avisos' : 'Tudo funcionando'),
        h('div.text', bad ? 'Use os botões ao lado de cada item para corrigir.' : `Verificado às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.`)),
      busyButton('Verificar de novo', { size: 'small', iconName: 'refresh', busyLabel: 'Verificando…' }, run)));
    const groups = [...new Set(checks.map((c) => c.group))];
    clear(list, groups.map((g) => h('div.diag-group',
      h('h3', g),
      h('div.card', checks.filter((c) => c.group === g).map((c) => h('div.diag-item',
        h(`span.led.${c.state}`),
        h('div.grow', h('div.label', c.label), h('div.detail', linkify(c.detail))),
        h(`span.badge.${c.state === 'error' ? 'err' : c.state === 'busy' ? 'info' : c.state}`, STATE_TEXT[c.state] || c.state),
        c.fix ? busyButton(c.fix.label, { size: 'small', kind: c.state === 'error' ? 'primary' : '' }, async () => {
          await fix(c.fix.id);
          setTimeout(run, 400);
        }) : null))))));
  };

  async function fix(id) {
    if (id === 'retry') return;
    if (id === 'reconnect') { const r = await api.tg.connect(); if (r?.error) toast('error', r.error); return; }
    if (id === 'clear-cache') { await api.cache.clear(); toast('success', 'Cache de capas limpo.'); return; }
    await onFix?.(id);
  }

  run();
  return h('div.col', { style: { gap: '16px', maxWidth: '860px', margin: '0 auto' } },
    showHeader ? h('div.row', h('div.grow', h('h1', 'Diagnóstico'), h('p.muted', 'Confere cada peça que o app precisa para funcionar.'))) : null,
    summary, list,
    howItWorks ? h('details.card.pad', h('summary', { style: { cursor: 'pointer', fontWeight: 650 } }, 'Como funciona'), h('div.muted', { style: { marginTop: '10px', lineHeight: 1.6 }, html: howItWorks })) : null);
}
