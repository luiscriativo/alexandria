// Revisão do acervo com o Claude: o campo "obras por vez" e o relatório do último lote (quanto
// gastou e o que mudou em cada obra). O mesmo no Admin e no servidor.
import { h, icon, button, modal } from './ui.js';
import { plural } from './format.js';

const FIELD = { kind: 'tipo', title: 'título', originalTitle: 'título original', series: 'série', number: 'nº', volume: 'volume', authors: 'autoria', artists: 'arte', translators: 'tradução', publisher: 'editora', year: 'ano', month: 'mês', language: 'idioma', isbn: 'ISBN', category: 'gênero', tags: 'tags', description: 'sinopse', rtl: 'sentido de leitura', links: 'links' };
const CONF = { alta: 'ok', media: 'info', baixa: 'outline' };

/** 1234 → "1,2 mil"; 196762 → "197 mil"; 2500000 → "2,5 milhões" */
export function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  const br = (x) => (x >= 100 ? String(Math.round(x)) : x.toFixed(1).replace('.', ',').replace(/,0$/, ''));
  return n < 1e6 ? `${br(n / 1000)} mil` : `${br(n / 1e6)} ${n < 2e6 ? 'milhão' : 'milhões'}`;
}

const time = (ms) => { const s = Math.round((ms || 0) / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`; };
const cost = (v) => `US$ ${v.toFixed(2).replace('.', ',')}`;
const totalTokens = (st) => (st?.inputTokens || 0) + (st?.outputTokens || 0);

/** "10 obras · 4 min 12 s · 152 mil tokens (15 mil por obra) · US$ 0,84 em preço de API" */
export function reportLine(last) {
  const st = last?.stats;
  const parts = [plural(last.count, 'obra', 'obras')];
  if (st) {
    parts.push(time(st.durationMs));
    const t = totalTokens(st);
    if (t) parts.push(`${formatTokens(t)} tokens${last.count > 1 ? ` (${formatTokens(t / last.count)} por obra)` : ''}`);
    if (st.costUsd != null) parts.push(`${cost(st.costUsd)} em preço de API`);
  }
  return parts.join(' · ');
}

/** A janela com tudo do último lote. */
export function openReport(last) {
  const st = last.stats;
  const t = totalTokens(st);
  const kv = (k, v) => (v ? [h('dt', k), h('dd', v)] : []);
  const changed = last.items.filter((it) => it.fields.length);
  const row = (it) => h('tr',
    h('td', h('b', it.title || '—'), it.note ? h('div.small.muted', it.note) : null),
    h('td', h(`span.badge.${CONF[it.confidence] || 'outline'}`, it.confidence)),
    h('td.small', it.fields.length ? it.fields.map((f) => FIELD[f] || f).join(', ') : h('span.faint', 'nada mudou')));
  return modal({
    title: `Último lote revisado pelo Claude · ${plural(last.count, 'obra', 'obras')}`, iconName: 'sparkles', wide: true,
    body: h('div.col', { style: { gap: '14px' } },
      last.summary ? h('p.small.muted', last.summary) : null,
      h('dl.kv', { style: { gridTemplateColumns: '150px 1fr' } },
        kv('Quando', new Date(last.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })),
        kv('Fichas atualizadas', `${changed.length} de ${last.count}`),
        st ? [
          kv('Tempo', time(st.durationMs)),
          kv('Pesquisa', `${plural(st.searches, 'busca', 'buscas')} e ${plural(st.fetches, 'página lida', 'páginas lidas')}${st.turns ? `, em ${plural(st.turns, 'rodada', 'rodadas')}` : ''}`),
          kv('Tokens lidos', `${formatTokens(st.inputTokens)}${st.cachedTokens ? ` (${formatTokens(st.cachedTokens)} do cache, mais baratos)` : ''}`),
          kv('Tokens escritos', formatTokens(st.outputTokens)),
          kv('Total', `${formatTokens(t)} tokens${last.count > 1 ? ` · ${formatTokens(t / last.count)} por obra` : ''}`),
          kv('Preço de API', st.costUsd != null ? `${cost(st.costUsd)}${last.count > 1 ? ` · ${cost(st.costUsd / last.count)} por obra` : ''}` : ''),
          kv('Modelo', st.model),
        ] : kv('Gasto', 'O Claude Code não informou o gasto deste lote.')),
      st ? h('p.small.faint', 'Os tokens lidos incluem o que o próprio Claude Code carrega em toda conversa, além do pedido e das páginas abertas. O preço é o de tabela da API para esse uso; com o login de um plano (Pro, Max…) nada é cobrado à parte: sai da cota do plano.') : null,
      h('table.data', h('thead', h('tr', h('th', 'Obra'), h('th', 'Confiança'), h('th', 'O que mudou'))), h('tbody', last.items.map(row)))),
    actions: [{ label: 'Fechar', kind: 'primary', value: null }],
  });
}

/** Campo "obras por vez". onChange(n) grava a escolha (devolve false se não deu). */
export function batchInput({ value, max = 50, disabled = false, onChange }) {
  const input = h('input.input', { type: 'number', min: 1, max, step: 1, value, disabled, 'aria-label': 'Obras por vez', title: `Quantas obras o Claude pesquisa de cada vez (1 a ${max}). Lotes maiores gastam mais tokens e demoram mais.`, style: { width: '64px' } });
  input.addEventListener('change', async () => {
    const n = Math.round(Number(input.value));
    if (!Number.isFinite(n) || n < 1 || n > max) { input.value = value; return; }
    if ((await onChange(n)) === false) input.value = value;
  });
  return input;
}

/** Linha abaixo da faixa da revisão: resumo do último lote e o botão dos detalhes. */
export function lastReportRow(last) {
  if (!last) return null;
  return h('div.row.small.faint', { style: { gap: '8px', padding: '0 12px' } },
    icon('clock'), h('span.ellipsis', `Último lote: ${reportLine(last)}`),
    button('Detalhes', { size: 'small', kind: 'ghost', onClick: () => openReport(last) }));
}
