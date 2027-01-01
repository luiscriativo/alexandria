// A comparação de qualidade das duas versões de uma obra repetida, como as telas de Importar do
// Admin e do servidor mostram. Quem mede é o processo principal (shared/main/file-quality.js); o
// resultado chega no rascunho, em d.quality:
//   { state: 'measuring' | 'downloading' | 'failed' | 'done', error,
//     old, fresh: { kind, lines: [[rótulo, valor]], warnings: [{ kind, text, tip }] },
//     verdict: { better: 'old' | 'new' | 'same' | null, why, caution: { side, text } | null },
//     pair: { old, fresh: { index, width, height, file | url }, matched } | null }
import { h, clear, icon, modal } from './ui.js';

/** As medidas prontas de uma repetida, ou null. */
export const measured = (d) => (d.quality?.state === 'done' ? d.quality : null);
/** O veredito, ou null enquanto não há. */
export const verdictOf = (d) => measured(d)?.verdict || null;

/** O que a medida manda fazer ('keep' | 'replace'), ou null se não há veredito (aí vale o tamanho). */
export function qualityPick(d) {
  const v = verdictOf(d);
  if (!v?.better) return null;
  // Nunca troca sozinho por um arquivo com bem menos páginas, mesmo de imagem melhor
  return v.better === 'new' && v.caution?.side !== 'new' ? 'replace' : 'keep';
}

const upper = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

/** O título e a frase do veredito, ou null se a medida não decidiu. first: 'do acervo' | 'primeiro'. */
export function qualityReason(d, first) {
  const v = verdictOf(d);
  if (!v?.better) return null;
  const caution = v.caution ? ` Atenção: o ${v.caution.side === 'new' ? 'novo' : first} ${v.caution.text}.` : '';
  if (v.better === 'same') return ['As duas se equivalem', `${upper(v.why)}. Não há por que trocar.${caution}`];
  const who = v.better === 'new' ? 'novo' : first;
  const held = v.better === 'new' && v.caution?.side === 'new' ? ' Por isso a sugestão é ficar com o que já estava.' : '';
  return [`O ${who} é melhor`, `O ${who} ${v.why}.${caution}${held}`];
}

/** O veredito em poucas palavras, para a linha da lista ('' se não há). */
export function qualityShort(d, first) {
  const v = verdictOf(d);
  if (v?.better === 'same') return 'as duas se equivalem';
  if (v?.better) return `o ${v.better === 'new' ? 'novo' : first} é melhor${v.caution ? ', mas confira as páginas' : ''}`;
  return d.quality?.state === 'measuring' || d.quality?.state === 'downloading' ? 'medindo as duas…' : '';
}

/** O que a medida achou de um dos arquivos, para o cartão dele (q: d.quality.old ou .fresh). */
export function qualityLines(q) {
  if (!q) return null;
  return [
    q.lines?.length ? h('div.dup-q', q.lines.map(([k, v]) => h('div', h('span.faint', k), h('span', v)))) : null,
    q.warnings?.length ? h('div.row.wrap', { style: { gap: '4px' } }, q.warnings.map((x) => h(`span.badge.${x.kind}`, { title: x.tip }, x.text))) : null,
  ];
}

/**
 * O que a medida tem a dizer quando não decidiu: medindo, baixando, falhou, sem medida de um dos
 * lados. extra(q): um botão a mais para o caso sem medida (o Admin oferece baixar o do canal).
 */
export function qualityNote(d, first, extra = () => null) {
  const q = d.quality;
  if (!q) return null;
  const line = (iconName, text, more) => h('div.row.small.muted.dup-qnote', { style: { gap: '8px', flexWrap: 'wrap' } }, icon(iconName, iconName === 'loader' ? 'spin' : ''), h('span.grow', text), more || null);
  if (q.state === 'measuring') return line('loader', 'Medindo as duas versões…');
  if (q.state === 'downloading') return line('loader', `Baixando o ${first} para medir. Ele é apagado do computador assim que a medida termina.`);
  if (q.state === 'failed') return line('alert', `Não deu para medir as duas versões: ${q.error || 'erro ao ler um dos arquivos.'}`);
  if (q.state !== 'done' || q.verdict?.better) return null;
  return line('info', q.verdict?.why || 'Não deu para comparar as duas versões.', extra(q));
}

const REGIONS = [['top', 'Topo', 0.22], ['mid', 'Meio', 0.5], ['low', 'Baixo', 0.78]];
const ZOOMS = [['near', 'Perto', 0.13], ['mid', 'Médio', 0.22], ['far', 'Longe', 0.4]];
const cropAt = { region: 'mid', zoom: 'mid' }; // vale para todas as comparações, enquanto a tela está aberta

/** A página inteira de uma amostra: cabe na janela; um clique mostra no tamanho real. */
function samplePage(src, s, label) {
  const box = h('div.dup-page', h('img', { src, alt: label, draggable: false, title: 'Clique para ver no tamanho real', onclick: () => box.classList.toggle('real') }));
  return modal({
    title: `${label} · página ${s.index + 1}`, iconName: 'image', wide: true, onOpen: (el) => el.classList.add('dup-wide'),
    body: h('div.col', { style: { gap: '10px' } }, h('div.row.small.muted', { style: { gap: '10px' } }, h('span.mono', `${s.width} × ${s.height}`), h('span.spacer'), h('span.faint', 'Clique na página para ver no tamanho real')), box),
    actions: [{ label: 'Fechar', kind: 'primary', value: null, autofocus: true }],
  });
}

/**
 * O mesmo trecho de uma página de cada versão, lado a lado (as páginas de amostra da medida).
 * srcOf(s): o endereço da imagem de uma amostra (arquivo do disco no Admin, rota do servidor na web).
 */
export function pairView(d, oldLabel, srcOf) {
  const p = measured(d)?.pair;
  if (!p) return null;
  const crops = h('div.dup-crops');
  const crop = (s, label) => {
    const [, , cy] = REGIONS.find((x) => x[0] === cropAt.region);
    const [, , rw] = ZOOMS.find((x) => x[0] === cropAt.zoom);
    const rh = Math.min(1, rw * (s.width / s.height)); // o quadro é quadrado
    const y = rh >= 1 ? 0 : (Math.max(0, Math.min(1 - rh, cy - rh / 2)) / (1 - rh)) * 100;
    const src = srcOf(s);
    return h('div.col', { style: { gap: '4px', minWidth: 0 } },
      h('button.dup-crop', { type: 'button', title: 'Clique para ver a página inteira', style: { backgroundImage: `url("${src}")`, backgroundSize: `${100 / rw}% auto`, backgroundPosition: `50% ${y}%` }, onclick: () => samplePage(src, s, label) }),
      h('div.small.faint', `${label} · página ${s.index + 1}`));
  };
  const fill = () => clear(crops, crop(p.old, oldLabel), crop(p.fresh, 'Novo'));
  const seg = (options, key) => { const el = h('div.segmented'); const draw = () => clear(el, options.map(([k, text]) => h(`button${cropAt[key] === k ? '.active' : ''}`, { type: 'button', onclick: () => { cropAt[key] = k; draw(); fill(); } }, text))); draw(); return el; };
  fill();
  return h('div.col', { style: { gap: '8px' } },
    h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } }, h('span.count-label', 'trecho'), seg(REGIONS, 'region'), seg(ZOOMS, 'zoom')),
    crops,
    p.matched === false ? h('div.small.faint', 'As duas páginas não são o mesmo desenho (as versões nem sempre têm as páginas na mesma posição). As medidas de cada arquivo continuam valendo.') : null);
}
