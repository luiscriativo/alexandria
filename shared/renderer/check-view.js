// Varredura do acervo: a janela que confere se os arquivos das obras abrem e mostra os que estão
// com problema para você decidir. A mesma no Admin e no servidor; cada um diz como apagar e como
// visualizar (o Admin tira do catálogo e do canal; o servidor leva para a lixeira da biblioteca).
import { h, clear, icon, button, modal, confirmDialog, toast } from './ui.js';
import { formatBytes, plural } from './format.js';

const FORMAT = (f) => String(f || '?').toUpperCase();
const keyOf = (it) => `${it.id}|${it.format}`;

/**
 * @param {object} o
 * @param {{ start: Function, stop: Function, state: Function, on: (fn) => Function }} o.api  varredura do app
 * @param {{ nocover: number, all: number }} o.counts   quantas obras há em cada escopo
 * @param {string} o.source        de onde os arquivos são lidos (texto para a explicação)
 * @param {string} o.removeLabel   "Apagar do catálogo e do canal" / "Mover para a lixeira"
 * @param {string} o.removeHelp    o que acontece ao apagar
 * @param {(ids: string[]) => Promise<{ ok?: boolean, error?: string, removed?: number }>} o.onRemove
 * @param {(item) => void} o.onView     abre o arquivo na tela de leitura, para você conferir
 * @param {(id: string) => boolean} o.exists  a obra ainda está no acervo?
 */
export async function openCheck({ api, counts, source, removeLabel, removeHelp, onRemove, onView, exists }) {
  let st = await api.state();
  if (st?.error) { toast('error', st.error); return; }
  const off = [];
  const picked = new Set();   // os marcados para apagar
  const seen = new Set();     // os que já apareceram (um novo entra marcado)
  const host = h('div.col', { style: { gap: '14px' } });

  const start = async (scope) => { const r = await api.start(scope); if (r?.error) toast('error', r.error); else { st = r; render(); } };

  function render() {
    const bad = (st.bad || []).filter((it) => exists(it.id));
    const main = bad.filter((it) => !it.extra);
    for (const it of main) if (!seen.has(keyOf(it))) { seen.add(keyOf(it)); picked.add(keyOf(it)); }
    const chosen = main.filter((it) => picked.has(keyOf(it)));
    const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
    const ran = !!st.startedAt;

    const intro = h('p.small.muted', `Confere se o arquivo de cada obra abre: um arquivo cortado no meio de um download entra no acervo e só mostra o problema quando alguém tenta ler. ${source} Nada é apagado sem você confirmar.`);
    const choose = h('div.row.wrap', { style: { gap: '8px' } },
      button(`Conferir as ${counts.nocover} sem capa`, { kind: ran ? '' : 'primary', iconName: 'stethoscope', disabled: !counts.nocover, title: 'Um arquivo que não abre nunca tem capa (ela vem de dentro dele): é onde os quebrados costumam estar. Rápido.', onClick: () => start('nocover') }),
      button(`Conferir todo o acervo (${counts.all})`, { iconName: 'stethoscope', disabled: !counts.all, title: 'Confere todas as obras. Num acervo grande demora; dá para parar a qualquer momento.', onClick: () => start('all') }));

    let progress = null;
    if (st.running) {
      progress = h('div.col', { style: { gap: '8px' } },
        h('div.row', icon('loader', 'spin'), h('b', `Conferindo ${Math.min(st.done + 1, st.total)} de ${st.total}`), h('span.small.muted', `${plural(bad.length, 'com problema', 'com problema')} até agora`), h('span.spacer'),
          button('Parar', { size: 'small', iconName: 'x', onClick: async () => { st = await api.stop(); render(); } })),
        h('div.progress', h('div', { style: { width: `${pct}%` } })));
    }

    let summary = null;
    if (ran && !st.running) {
      const parts = [
        `${plural(st.done, 'arquivo conferido', 'arquivos conferidos')}${st.stopped ? ` de ${st.total} (parou antes do fim)` : ''}`,
        bad.length ? `${plural(bad.length, 'não abre', 'não abrem')}` : 'todos abrem',
        st.unchecked ? `${plural(st.unchecked, 'é de um formato', 'são de formatos')} que não dá para conferir assim` : '',
        st.failedCount ? `${plural(st.failedCount, 'não pôde ser lido agora', 'não puderam ser lidos agora')} (não quer dizer que estejam quebrados)` : '',
      ].filter(Boolean);
      summary = h(`div.banner.${bad.length ? 'warn' : 'ok'}`, icon(bad.length ? 'alert' : 'check-circle'), h('div.grow', h('div.title', bad.length ? `${plural(bad.length, 'arquivo com problema', 'arquivos com problema')}` : 'Nenhum arquivo com problema'), h('div.text', `${parts.join('; ')}.${st.stopReason ? ` ${st.stopReason}` : ''}`)));
    }

    const row = (it) => {
      const k = keyOf(it);
      const on = picked.has(k);
      return h('tr',
        h('td', it.extra ? null : h(`button.ck${on ? '.on' : ''}`, { type: 'button', title: 'Marcar para apagar', onclick: () => { if (on) picked.delete(k); else picked.add(k); render(); } }, on ? icon('check') : null)),
        h('td', h('b', it.title || '—'), it.extra ? h('div.small.faint', `É o formato extra ${FORMAT(it.format)} desta obra: tire só ele, na ficha.`) : null, h('div.small.muted', it.reason)),
        h('td.small.mono', `${FORMAT(it.format)} · ${formatBytes(it.size || 0)}${it.where ? ` · ${it.where}` : ''}`),
        h('td', button('', { size: 'small', kind: 'ghost', iconName: 'book-open', title: 'Visualizar: abre o arquivo na tela de leitura para você conferir', onClick: () => onView(it) })));
    };
    const list = bad.length ? h('div', { style: { maxHeight: '46vh', overflow: 'auto' } },
      h('table.data', h('thead', h('tr', h('th', ''), h('th', 'Obra'), h('th', 'Arquivo'), h('th', ''))), h('tbody', bad.map(row)))) : null;

    const remove = main.length ? h('div.row.wrap', { style: { gap: '8px' } },
      h('span.small.muted', `${plural(chosen.length, 'marcada', 'marcadas')} de ${main.length}`),
      button(chosen.length === main.length ? 'Desmarcar todas' : 'Marcar todas', { size: 'small', kind: 'ghost', onClick: () => { if (chosen.length === main.length) picked.clear(); else main.forEach((it) => picked.add(keyOf(it))); render(); } }),
      h('span.spacer'),
      button(`${removeLabel} (${chosen.length})`, { kind: 'danger', iconName: 'trash', disabled: !chosen.length || st.running, onClick: async () => {
        const yes = await confirmDialog({ title: `${removeLabel}: ${plural(chosen.length, 'obra', 'obras')}?`, message: `${removeHelp} São as obras cujo arquivo não abre. Se você tiver um arquivo bom de alguma delas, importe-o de novo depois.`, confirmLabel: removeLabel, danger: true });
        if (!yes) return;
        const r = await onRemove([...new Set(chosen.map((it) => it.id))]);
        if (r?.error && !r.removed) { toast('error', r.error); return; }
        chosen.forEach((it) => picked.delete(keyOf(it)));
        toast('success', `${plural(r?.removed ?? chosen.length, 'obra saiu', 'obras saíram')} do acervo.`);
        render();
      } })) : null;

    clear(host, intro, st.running ? null : choose, progress, summary, list, remove);
  }

  off.push(api.on((s) => { st = s; render(); }));
  render();
  await modal({ title: 'Conferir os arquivos do acervo', iconName: 'stethoscope', wide: true, body: host, actions: [{ label: 'Fechar', value: null }], dismissValue: null });
  off.forEach((fn) => { try { fn(); } catch { /* fechando */ } });
}
