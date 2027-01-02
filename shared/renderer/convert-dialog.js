// Converter ou juntar obras do acervo: a mesma janela no Admin e no Gerenciar do Zima.
//
// Primeiro a pessoa vê a lista do que escolheu (na ordem em que as páginas vão entrar), diz o que
// quer (converter cada um, ou juntar tudo num arquivo só), o formato de saída e para onde vai o
// resultado. Depois a mesma janela mostra o andamento e, no fim, o que aconteceu com cada um.
// Fechar a janela não para a conversão: ela termina sozinha e um aviso aparece no fim.
//
// Quem chama diz o que cada app tem de seu (cfg):
//   api          { run(spec), state(), cancel(), dismiss(), on(canal, fn), pickFolder?(), reveal?(arquivo) }
//   dest         { chave: [nome, explicação, explicação depois de pronto] } — os destinos que o app oferece
//   destsFor     (juntar?) → [chaves], o primeiro é o sugerido
//   formatName   { cbz: 'CBZ', … }
import { h, clear, icon, button, toast, modal, banner } from './ui.js';
import { formatBytes, plural } from './format.js';

export const CONVERT_TARGETS = [
  ['cbz', 'CBZ', 'O mais aceito. No celular abre página a página, sem baixar o arquivo inteiro.'],
  ['cb7', 'CB7', 'O mesmo conteúdo num arquivo 7z. Poucos leitores fora do Alexandria abrem.'],
  ['cbt', 'CBT', 'O mesmo conteúdo num arquivo tar. Poucos leitores fora do Alexandria abrem.'],
  ['pdf', 'PDF', 'Abre em qualquer aparelho. Páginas em JPEG entram como estão; as de outro tipo são regravadas em JPEG.'],
];
const label = (text) => h('label', text);
const baseName = (name) => String(name).replace(/\.[a-z0-9]{2,5}$/i, '');

/** O começo que os nomes têm em comum, para sugerir o nome do arquivo junto ("Ping Vol.01"). */
export function commonName(names) {
  if (!names.length) return '';
  let p = baseName(names[0]);
  for (const n of names.slice(1)) { const b = baseName(n); let i = 0; while (i < p.length && i < b.length && p[i].toLowerCase() === b[i].toLowerCase()) i++; p = p.slice(0, i); }
  // O corte caiu no meio de um número ("Cap.0" de "Cap.01" e "Cap.02"): o pedaço de número sai
  if (names.some((n) => /\d/.test(baseName(n)[p.length] || ''))) p = p.replace(/\d+$/, '');
  // …e também a palavra que numerava as partes ("Cap.", "nº", "Parte")
  const trim = (s) => s.replace(/[\s._\-–·(#[]+$/g, '');
  p = trim(trim(p).replace(/(^|[\s._\-–·(#[])(cap|capitulo|capítulo|ch|chapter|parte|part|ed|edicao|edição|vol|volume|tomo|v|n|nº)\.?$/i, '')).trim();
  return p.length >= 3 ? p : baseName(names[0]);
}

let openNow = false; // uma janela só

/** O andamento ou o resultado, dentro da janela. */
function runView(host, st, close, cfg) {
  const results = st.results || [];
  if (st.running) {
    const fetching = st.stage === 'fetching';
    const frac = st.total ? st.done / st.total : 0;
    const where = st.mode === 'merge' ? `Juntando ${plural(st.parts || 0, 'obra', 'obras')}` : `Obra ${st.index + 1} de ${st.count}`;
    const what = fetching ? `Baixando do canal · ${formatBytes(st.done || 0)} de ${formatBytes(st.total || 0)}`
      : st.stage === 'converting' ? `${st.mode === 'merge' ? `obra ${(st.part || 0) + 1} de ${st.parts || 1} · ` : ''}página ${st.page} de ${st.pages}`
        : 'Abrindo o arquivo…';
    // Só os números mudam enquanto anda: a janela não é refeita a cada página (nada pisca)
    if (host.dataset.phase === 'running') {
      host.querySelector('[data-cv=where]').textContent = where;
      host.querySelector('[data-cv=name]').textContent = st.label ? ` · ${st.label}` : '';
      host.querySelector('[data-cv=what]').textContent = what;
      const bar = host.querySelector('.progress');
      bar.classList.toggle('indeterminate', !frac);
      bar.firstChild.style.width = `${Math.round(frac * 100)}%`;
      host.querySelector('[data-cv=tally]').textContent = results.length ? `${plural(results.filter((r) => r.ok).length, 'pronta', 'prontas')}${results.some((r) => !r.ok) ? ` · ${results.filter((r) => !r.ok).length} com problema` : ''}` : '';
      return;
    }
    host.dataset.phase = 'running';
    clear(host,
      h('div.col', { style: { gap: '10px' } },
        h('div', h('b', { dataset: { cv: 'where' } }, where), h('span.muted', { dataset: { cv: 'name' } }, st.label ? ` · ${st.label}` : '')),
        h(`div.progress.signal${frac ? '' : '.indeterminate'}`, h('div', { style: { width: `${Math.round(frac * 100)}%` } })),
        h('div.small.faint', { dataset: { cv: 'what' } }, what),
        h('div.small.muted', { dataset: { cv: 'tally' } }, ''),
        h('div.row', h('span.spacer'),
          button('Cancelar', { kind: 'ghost danger', iconName: 'x', onClick: () => cfg.api.cancel() }),
          button('Fechar e deixar terminando', { onClick: () => close(null) }))));
    return;
  }
  host.dataset.phase = 'done';
  const good = results.filter((r) => r.ok && !r.skipped);
  const skipped = results.filter((r) => r.skipped);
  const bad = results.filter((r) => !r.ok);
  const head = st.canceled ? 'Conversão cancelada' : bad.length && !good.length ? 'Nada foi convertido' : st.mode === 'merge' ? 'Obras juntas num arquivo só' : plural(good.length, 'obra convertida', 'obras convertidas');
  const text = [good.length ? cfg.dest[st.dest]?.[2] || '' : '', skipped.length ? `${plural(skipped.length, 'já estava', 'já estavam')} no formato pedido.` : '', bad.length ? `${plural(bad.length, 'não pôde ser convertida', 'não puderam ser convertidas')}: o motivo está em cada uma.` : ''].filter(Boolean).join(' ');
  clear(host,
    h('div.col', { style: { gap: '12px' } },
      banner(bad.length && !good.length ? 'error' : bad.length || st.canceled ? 'warn' : 'success', head, text),
      h('div.kv-lines', { style: { maxHeight: '320px', overflow: 'auto' } }, results.map((r) => h('div.row', { style: { alignItems: 'flex-start' } },
        icon(r.ok ? (r.skipped ? 'info' : 'check') : 'alert'),
        h('div.grow', h('div.ellipsis', { title: r.label }, r.label), h('div.small.faint', r.text)),
        r.ok && r.file && st.dest === 'folder' && cfg.api.reveal ? button('', { kind: 'ghost', size: 'small', iconName: 'folder-open', title: 'Mostrar o arquivo na pasta', onClick: () => cfg.api.reveal(r.file) }) : null))),
      h('div.row', h('span.spacer'), button('Fechar', { kind: 'primary', onClick: async () => { await cfg.api.dismiss(); close(null); } }))));
}

/**
 * Abre a janela. items: [{ key, workId, name, ext, size, pending }] (obras); sem itens, mostra a
 * conversão em andamento ou o último resultado, se houver.
 */
export async function convertDialog(cfg, { items: given = [] } = {}) {
  if (openNow) return;
  const current = await cfg.api.state();
  // De saída, na ordem dos nomes (capítulo 2 antes do 10); as setas da lista mudam a ordem à mão
  let items = [...given].sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR', { numeric: true, sensitivity: 'base' }));
  if (!items.length && !current) return;
  if (current?.running && items.length) { toast('warn', 'Já há uma conversão em andamento. Espere ela terminar ou cancele.'); items = []; }
  const showRun = !!current && !items.length;

  const c = { mode: 'each', to: 'cbz', dest: null, folder: null, name: '', nameTouched: false };
  const host = h('div');
  let closeFn = () => {};

  const paintForm = () => {
    const merge = c.mode === 'merge';
    const dests = cfg.destsFor(merge);
    if (!dests.includes(c.dest)) c.dest = dests[0];
    if (!c.nameTouched) c.name = commonName(items.map((i) => i.name));
    const move = (i, by) => { const j = i + by; if (j < 0 || j >= items.length) return; [items[i], items[j]] = [items[j], items[i]]; paintForm(); };
    const list = h('div.kv-lines', { style: { maxHeight: '240px', overflow: 'auto' } }, items.map((it, i) => h('div.row',
      h('span.mono.small.faint', { style: { minWidth: '22px', textAlign: 'right' } }, String(i + 1)),
      h('span.badge.outline', String(cfg.formatName[it.ext] || it.ext || '?').toUpperCase()),
      h('span.ellipsis.grow', { title: it.name }, it.name),
      it.pending ? h('span.badge.warn', 'sem arquivo') : it.size ? h('span.mono.small.faint', formatBytes(it.size)) : null,
      items.length > 1 ? button('', { kind: 'ghost', size: 'small', iconName: 'arrow-up', title: 'Subir na ordem', disabled: i === 0, onClick: () => move(i, -1) }) : null,
      items.length > 1 ? button('', { kind: 'ghost', size: 'small', iconName: 'arrow-down', title: 'Descer na ordem', disabled: i === items.length - 1, onClick: () => move(i, 1) }) : null,
      button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Tirar da lista', onClick: () => { items = items.filter((x) => x !== it); if (!items.length) closeFn(null); else paintForm(); } }))));
    const seg = (options, value, set) => h('div.segmented', options.map(([v, text, tip, off]) => h(`button${value === v ? '.active' : ''}`, { type: 'button', title: tip || '', disabled: !!off, onclick: () => { set(v); paintForm(); } }, text)));
    const nameInput = h('input.input', { type: 'text', value: c.name, placeholder: 'Nome do arquivo novo' });
    nameInput.addEventListener('input', () => { c.name = nameInput.value; c.nameTouched = true; });
    const folderLine = c.dest === 'folder' && cfg.api.pickFolder ? h('div.row', icon('folder'),
      h('span.ellipsis.grow.small', { title: c.folder || '' }, c.folder || 'Escolha a pasta onde salvar.'),
      button('Escolher pasta…', { size: 'small', iconName: 'folder-open', onClick: async () => { const r = await cfg.api.pickFolder(); if (r?.ok) { c.folder = r.folder; paintForm(); } } })) : null;
    const go = async () => {
      if (merge && !c.name.trim()) { toast('warn', 'Dê um nome ao arquivo novo.'); nameInput.focus(); return; }
      if (c.dest === 'folder' && !c.folder) { toast('warn', 'Escolha a pasta onde salvar.'); return; }
      const r = await cfg.api.run({ mode: c.mode, to: c.to, dest: c.dest, folder: c.folder, name: c.name.trim(), items: items.map((it) => ({ workId: it.workId })) });
      if (r?.error) { toast('error', r.error); return; }
      host.dataset.run = '1'; // daqui em diante a janela mostra o andamento
      runView(host, r.state, closeFn, cfg);
    };
    const count = items.length;
    clear(host,
      h('div.col', { style: { gap: '14px' } },
        h('div.field', label(`${plural(count, 'obra escolhida', 'obras escolhidas')}${count > 1 ? ' · na ordem em que as páginas entram' : ''}`), list),
        h('div.field', label('O que fazer'),
          h('div.row', seg([['each', count > 1 ? 'Converter cada uma' : 'Converter'], ['merge', 'Juntar em uma só', count < 2 ? 'Para juntar, marque pelo menos duas obras' : '', count < 2]], c.mode, (v) => { c.mode = v; })),
          h('div.hint', merge ? `As páginas das ${count} obras entram em sequência, na ordem da lista, num arquivo só. As obras escolhidas continuam no acervo como estão.` : 'Cada obra ganha um arquivo no formato escolhido, com as mesmas páginas.')),
        merge ? h('div.field', label('Nome do arquivo novo'), nameInput) : null,
        h('div.field', label('Formato de saída'),
          h('div.row', seg(CONVERT_TARGETS, c.to, (v) => { c.to = v; })),
          h('div.hint', CONVERT_TARGETS.find((t) => t[0] === c.to)[2]),
          h('div.hint', 'CBR não aparece aqui: o formato RAR é fechado, só o programa RAR grava.'),
          c.to !== 'pdf' && items.some((it) => it.ext === 'pdf') ? h('div.hint', 'Das obras em PDF: a página que é uma imagem JPEG inteira sai como está. As outras são desenhadas de novo, o que demora e pode deixar o arquivo bem maior que o PDF.') : null),
        h('div.field', label('Para onde vai o resultado'),
          h('div.row', seg(dests.map((d) => [d, cfg.dest[d][0], cfg.dest[d][1]]), c.dest, (v) => { c.dest = v; })),
          h('div.hint', cfg.dest[c.dest][1]),
          folderLine),
        h('div.row', h('span.spacer'),
          button('Cancelar', { onClick: () => closeFn(null) }),
          button(merge ? `Juntar ${count} em uma só` : count > 1 ? `Converter ${count}` : 'Converter', { kind: 'primary', iconName: 'file-zip', onClick: go }))));
  };

  openNow = true;
  const off = cfg.api.on('convert:state', (st) => { if (st && host.isConnected && host.dataset.run === '1') runView(host, st, closeFn, cfg); });
  try {
    await modal({
      title: 'Converter ou juntar obras', iconName: 'file-zip', wide: true,
      body: (close) => {
        closeFn = close;
        if (showRun) { host.dataset.run = '1'; runView(host, current, close, cfg); } else paintForm();
        return host;
      },
    });
  } finally {
    if (typeof off === 'function') off();
    openNow = false;
  }
}

/** Fora da janela: quando uma conversão termina, um aviso com o resumo (e "Ver" para abrir o resultado). */
export function watchConvert(cfg) {
  let wasRunning = false;
  cfg.api.on('convert:state', (st) => {
    if (st?.running) { wasRunning = true; return; }
    if (!st || !wasRunning) return;
    wasRunning = false;
    if (openNow) return; // a janela aberta já mostra o resultado
    const ok = (st.results || []).filter((r) => r.ok && !r.skipped).length;
    const bad = (st.results || []).filter((r) => !r.ok).length;
    toast(bad ? 'warn' : 'success', st.canceled ? 'Conversão cancelada.' : `Conversão terminada: ${plural(ok, 'obra pronta', 'obras prontas')}${bad ? `, ${bad} com problema` : ''}.`, { action: { label: 'Ver', run: () => convertDialog(cfg) }, timeout: 12000 });
  });
}
