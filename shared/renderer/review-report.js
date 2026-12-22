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

const KIND = { comic: 'HQ', manga: 'mangá', book: 'livro', magazine: 'revista' };
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);

/** O nome de um campo da ficha como a tela mostra ("editora", "sinopse"). */
export const fieldLabel = (f) => FIELD[f] || f;
/** O valor de um campo do relatório como a tela mostra (o tipo vira "HQ", "livro"…). */
export const fieldValue = (f, v) => (f === 'kind' ? KIND[v] || v : v);
/** O selo "confiança alta/média/baixa" de uma ficha pesquisada. */
export const confidenceBadge = (c) => h(`span.badge.${CONF[c] || 'outline'}`, { title: 'Quanto o Claude confia no que achou' }, `confiança ${c === 'media' ? 'média' : c}`);

/** "Quanto esta pesquisa gastou", recolhido: tempo, buscas, tokens e o preço de tabela. */
export function reportCost(last) {
  const st = last.stats;
  const t = totalTokens(st);
  const kv = (k, v) => (v ? [h('dt', k), h('dd', v)] : []);
  return h('details', h('summary.small', { style: { cursor: 'pointer', color: 'var(--text-2)' } }, 'Quanto esta pesquisa gastou'),
    h('dl.kv', { style: { gridTemplateColumns: '150px 1fr', marginTop: '10px' } },
      st ? [
        kv('Tempo', time(st.durationMs)),
        kv('Pesquisa', `${plural(st.searches, 'busca', 'buscas')} e ${plural(st.fetches, 'página lida', 'páginas lidas')}${st.turns ? `, em ${plural(st.turns, 'rodada', 'rodadas')}` : ''}`),
        kv('Tokens lidos', `${formatTokens(st.inputTokens)}${st.cachedTokens ? ` (${formatTokens(st.cachedTokens)} do cache, mais baratos)` : ''}`),
        kv('Tokens escritos', formatTokens(st.outputTokens)),
        kv('Total', `${formatTokens(t)} tokens${last.count > 1 ? ` · ${formatTokens(t / last.count)} por obra` : ''}`),
        kv('Preço de API', st.costUsd != null ? `${cost(st.costUsd)}${last.count > 1 ? ` · ${cost(st.costUsd / last.count)} por obra` : ''}` : ''),
        kv('Modelo', st.model),
      ] : kv('Gasto', 'O Claude Code não informou o gasto desta pesquisa.')),
    st ? h('p.small.faint', { style: { marginTop: '8px' } }, 'Os tokens lidos incluem o que o próprio Claude Code carrega em toda conversa, além do pedido e das páginas abertas. O preço é o de tabela da API para esse uso; com o login de um plano (Pro, Max…) nada é cobrado à parte: sai da cota do plano.') : null);
}

/**
 * A janela do último lote: primeiro o que o Claude mudou em cada ficha (campo, como estava e como
 * ficou; é só para ver, já está gravado) e, recolhido embaixo, quanto a pesquisa gastou.
 */
export function openReport(last, { title } = {}) {
  const changed = last.items.filter((it) => it.fields.length);
  const same = last.items.filter((it) => !it.fields.length);
  const val = (f, v) => (f === 'kind' ? KIND[v] || v : v);
  const change = (c) => h('tr',
    h('td.label', { style: { whiteSpace: 'nowrap', verticalAlign: 'top', width: '120px' } }, cap(FIELD[c.field] || c.field)),
    h('td.small', { style: { verticalAlign: 'top' } }, c.now ? [h('span.faint', { style: { textDecoration: 'line-through' } }, val(c.field, c.now)), h('br')] : null, val(c.field, c.next) || h('span.faint', '—')));
  const card = (it) => h('div.col', { style: { gap: '6px', padding: '12px 0', borderBottom: '1px dashed var(--border)' } },
    h('div.row', { style: { gap: '8px' } }, h('b.grow', it.title || '—'), confidenceBadge(it.confidence)),
    it.note ? h('div.small.muted', it.note) : null,
    it.changes?.length ? h('table.data', h('tbody', it.changes.map(change))) : h('div.small', it.fields.map((f) => FIELD[f] || f).join(', ')));
  return modal({
    title: title || `O que o Claude mudou · ${plural(last.count, 'obra pesquisada', 'obras pesquisadas')}`, iconName: 'sparkles', wide: true,
    body: h('div.col', { style: { gap: '12px' } },
      h('p.small.muted', [`${changed.length ? plural(changed.length, 'ficha foi atualizada', 'fichas foram atualizadas') : 'Nenhuma ficha mudou'} em ${new Date(last.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}. Já está gravado: não é preciso confirmar nada.`, last.summary].filter(Boolean).join(' ')),
      changed.length ? h('div', changed.map(card)) : null,
      same.length ? h('p.small.faint', `Sem mudança (o Claude não achou nada melhor do que já estava): ${same.map((it) => it.title || '—').join(' · ')}.`) : null,
      reportCost(last)),
    actions: [{ label: 'Fechar', kind: 'primary', value: null }],
  });
}

/** Campo "obras por vez". onChange(n) grava a escolha (devolve false se não deu). */
/** Modelos do Claude oferecidos nas telas ('' = o padrão do Claude Code). */
export const MODEL_LABEL = { '': 'Padrão do Claude Code', opus: 'Opus (o mais capaz)', sonnet: 'Sonnet (equilibrado)', haiku: 'Haiku (o mais rápido)' };

/**
 * Lista para escolher o modelo do Claude. onChange(modelo) grava; se devolver false (não gravou),
 * a lista volta ao que estava. Um modelo configurado que não está na lista aparece como está.
 */
export function modelSelect({ value = '', disabled = false, onChange, labels = MODEL_LABEL }) {
  let current = value || '';
  const names = Object.keys(MODEL_LABEL).includes(current) ? Object.keys(MODEL_LABEL) : [...Object.keys(MODEL_LABEL), current];
  const sel = h('select.input.facet', { disabled, 'aria-label': 'Modelo do Claude', title: 'Qual modelo do Claude faz a pesquisa. Os mais capazes acertam mais e gastam mais do seu plano.' },
    names.map((m) => h('option', { value: m, selected: m === current }, labels[m] || MODEL_LABEL[m] || m)));
  sel.addEventListener('change', async () => {
    const ok = await onChange?.(sel.value);
    if (ok === false) sel.value = current; else current = sel.value;
  });
  return sel;
}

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
