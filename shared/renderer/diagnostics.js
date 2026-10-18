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

const WORST = ['ok', 'busy', 'warn', 'error'];
const STAMP = { ok: 'Tudo funcionando', warn: 'Funcionando, com avisos', error: 'Precisa de atenção', busy: 'Verificando…' };

/**
 * Diagnóstico no desenho das salas do leitor: um carimbo com o resultado, o caminho que a obra
 * percorre (internet → Telegram → acervo → computador) e cada verificação numa linha do livro-razão.
 * @param {object} o
 * @param {(fixId: string) => Promise<void>|void} o.onFix
 * @param {[string, string, string, string[]][]} o.flow   [título, legenda, ícone, grupos]
 * @param {string} [o.howItWorks]
 */
export function diagnosticsLedger({ onFix, flow = [], howItWorks }) {
  const head = h('section.hero.room.diag-head');
  const list = h('div.col', { style: { gap: '22px' } });
  const paintHead = (checks) => {
    const worst = (states) => states.reduce((a, s) => (WORST.indexOf(s) > WORST.indexOf(a) ? s : a), 'ok');
    const overall = checks ? worst(checks.map((c) => c.state)) : 'busy';
    const bad = checks ? checks.filter((c) => c.state === 'error').length : 0;
    clear(head,
      h('div.hero-body',
        h('div.eyebrow', 'Diagnóstico'),
        h(`div.stamp.${overall}`, STAMP[overall]),
        h('div.hero-sub', !checks ? 'Conferindo cada peça que o app precisa…'
          : bad ? `${bad === 1 ? '1 item precisa' : `${bad} itens precisam`} de você: use o botão ao lado de cada um.`
            : `Verificado às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.`),
        h('div.row', { style: { marginTop: '14px' } }, busyButton('Verificar de novo', { iconName: 'refresh', busyLabel: 'Verificando…', disabled: !checks }, run))),
      h('div.flow', flow.map(([title, sub, ic, groups], i) => {
        const states = checks ? checks.filter((c) => groups.includes(c.group)).map((c) => c.state) : [];
        const st = !checks ? 'busy' : states.length ? worst(states) : 'idle';
        return [i ? h('div.flow-link', icon('arrow-right')) : null,
          h(`div.flow-node.${st}`, h('div.flow-icon', icon(ic)), h('div.flow-title', title), h('div.flow-sub.ellipsis', sub), h(`span.led.${st}`))];
      })));
  };
  const run = async () => {
    paintHead(null);
    clear(list, [1, 2, 3].map(() => h('div.skeleton', { style: { height: '64px' } })));
    const checks = await api.diag.run();
    if (checks?.error) { clear(list, h('p', checks.error)); return; }
    paintHead(checks);
    const groups = [...new Set(checks.map((c) => c.group))];
    clear(list, groups.map((g) => h('section.sec',
      h('div.sec-head', h('h2', g)),
      h('div.ledger', checks.filter((c) => c.group === g).map((c) => h('div.diag-item',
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
  return h('div.col', { style: { gap: '26px' } }, head, list,
    howItWorks ? h('section.sec', h('div.sec-head', h('h2', 'Como funciona')), h('div.prose.how', { html: howItWorks })) : null);
}
