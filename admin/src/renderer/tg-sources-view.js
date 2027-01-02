// Fontes do Telegram: os canais e grupos de uma pasta da sua conta como fonte de HQs, livros e
// revistas. O Admin guarda um índice só dos arquivos (a conversa nunca entra) e a busca é feita
// nele. O que você baixa entra na importação de sempre; dá para corrigir os dados antes.
import { h, clear, icon, button, busyButton, toast, banner, emptyState, confirmDialog, modal, countdown } from './shared/ui.js';
import { formatBytes, plural } from './shared/format.js';
import { relativeTime, coverEl, kvTable } from './shared/widgets.js';
import { S, api, go, fileUrl, FORMAT_NAME } from './state.js';

const TARGETS = [['desktop', 'Desktop', 'Entra na importação deste Admin e vai para o canal'], ['zima', 'Zima', 'É copiado para a biblioteca do Zima (o HD de lá)'], ['both', 'Os dois', 'Importa aqui e também copia para o Zima']];
const FORMATS = [['', 'Todos'], ['cbz', 'CBZ'], ['cbr', 'CBR'], ['pdf', 'PDF'], ['epub', 'EPUB'], ['mobi', 'MOBI'], ['other', 'Outros']];
const SORTS = [['date', 'Mais recentes'], ['name', 'Nome (A–Z)'], ['size', 'Maiores']];
const KINDS = [['', 'Deixar o Alexandria reconhecer'], ['comic', 'HQ'], ['manga', 'Mangá'], ['book', 'Livro'], ['magazine', 'Revista']];
const DL_STATE = { waiting: 'Na fila', downloading: 'Baixando', importing: 'Entrando na importação', done: 'Pronto', error: 'Falhou', canceled: 'Cancelado' };
const PAGE = 100;
/** "em 1 dia", "em 5 dias": quanto falta para o índice de uma fonte fora do ar ser apagado. */
const daysLeft = (t) => { const n = Math.max(1, Math.ceil((t - Date.now()) / 86400000)); return n === 1 ? 'em 1 dia' : `em ${n} dias`; };

const T = S.tgs = S.tgs || {
  st: null,           // estado vindo do processo principal (fontes, leitura em andamento, downloads)
  folders: null,      // pastas do Telegram (para escolher)
  q: '', format: '', source: '', sort: 'date', hideOwned: false,
  seen: 'hide',       // 'hide' = só o que falta verificar · 'only' = só os verificados · 'all' = tudo
  results: [], total: 0, loading: false, seq: 0,
  checked: new Set(),
  loaded: false,
  // Como ver os arquivos: grade de capas ou lista (fica guardado neste computador)
  mode: (() => { try { return localStorage.getItem('alexandria-admin-fontes-modo') === 'list' ? 'list' : 'grid'; } catch { return 'grid'; } })(),
};
let repaintImpl = () => {};
let typing = null;
const covers = new Map(); // ref → endereço da capa ('' = a fonte não tem capa para este arquivo)
let coverWatch = null;
// HQ compactada: CBZ, CBR, CB7, CBT e os mesmos arquivos com a extensão de origem (.zip, .rar, .7z, .tar)
const COMIC = ['cbz', 'cbr', 'cb7', 'cbt', 'zip', 'rar', '7z', 'tar'];
const kindOf = (r) => (COMIC.includes(r.ext) ? 'comic' : 'book');
/** O nome do arquivo sem a extensão e sem os pontos e sublinhados no lugar dos espaços. */
const cleanName = (name) => String(name).replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
/** A peça de capa do Acervo: a imagem ou, enquanto ela não vem, o título no lugar. */
const coverOf = (r, url) => coverEl({ kind: kindOf(r), title: cleanName(r.name) }, url || null);

// O que está acontecendo com a capa de cada arquivo que ainda não tem uma na tela:
//   'wait'  foi pedida e ainda não veio;  'none'  nem a fonte nem o arquivo têm capa;
//   'later' não foi buscada agora (pausa do Telegram, rede, saiu da fila): é pedida de novo quando
//           o arquivo aparecer na tela outra vez.
const coverState = new Map();
const COVER_NOTE = {
  wait: ['buscando a capa…', 'A capa foi pedida ao Telegram e ainda não chegou. Poucas são buscadas de cada vez.'],
  paused: ['capa em pausa', 'O Telegram pediu uma pausa: as capas voltam sozinhas quando ela passar.'],
  none: ['sem capa', 'Nem a fonte nem o arquivo têm uma capa para mostrar.'],
  later: ['capa não veio', 'A capa não foi buscada agora (pausa do Telegram ou falha de rede). Ela é pedida de novo quando este arquivo aparecer na tela outra vez.'],
};
// "Sem capa" é o que ficou guardado como resposta (covers com ''): vale em qualquer busca, não só na que perguntou
const coverNoteOf = (ref) => { const s = covers.get(ref) === '' ? 'none' : coverState.get(ref); return s ? COVER_NOTE[s === 'wait' && T.st?.probePause > Date.now() ? 'paused' : s] : null; };

/** Escreve (ou tira) o aviso da capa no cartão ou na linha que está na tela. Só o texto muda: nada pisca. */
function paintCoverNote(ref) {
  const note = coverNoteOf(ref);
  for (const el of document.querySelectorAll(`.page [data-note="${CSS.escape(ref)}"]`)) {
    el.textContent = note ? note[0] : '';
    el.title = note ? note[1] : '';
    el.hidden = !note;
  }
  for (const el of document.querySelectorAll(`.page .tgs-cover[data-cover="${CSS.escape(ref)}"]`)) el.title = note ? note[1] : '';
}

/** A capa de um resultado (pedida ao Telegram uma vez; depois sai do disco). → endereço ou '' */
async function loadCover(ref) {
  if (covers.has(ref)) return covers.get(ref);
  coverState.set(ref, 'wait');
  paintCoverNote(ref);
  const r = await api.tgs.cover(ref);
  if (r?.ok && r.file) { covers.set(ref, fileUrl(r.file)); coverState.delete(ref); }
  // "Não tem" fica guardado; "não veio agora" não: é pedida de novo quando o arquivo voltar à tela
  else if (r?.ok && r.state === 'none') { covers.set(ref, ''); coverState.set(ref, 'none'); }
  else coverState.set(ref, 'later');
  paintCoverNote(ref);
  return covers.get(ref) || '';
}

/** A capa pequena de uma linha da lista: a que já veio ou, até ela chegar, um ícone do tipo. */
function coverBox(r) {
  const box = h('div.tgs-cover', { dataset: { cover: r.ref }, title: coverNoteOf(r.ref)?.[1] || '' }, icon(COMIC.includes(r.ext) ? 'comic' : r.ext === 'pdf' ? 'file-text' : 'book'));
  box._put = (url) => { if (url) clear(box, h('img', { src: url, alt: '' })); };
  box._put(covers.get(r.ref));
  return box;
}

/** A capa de um cartão da grade. */
function coverTile(r) {
  const box = h('div.tgs-tile-cover', { dataset: { cover: r.ref } }, coverOf(r, covers.get(r.ref)));
  box._put = (url) => { if (url) clear(box, coverOf(r, url)); };
  return box;
}

/** Pede a capa de cada item quando ele entra na tela (e só uma vez). */
function watchCovers(listEl) {
  coverWatch?.disconnect();
  coverWatch = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const box = e.target;
      coverWatch.unobserve(box);
      loadCover(box.dataset.cover).then((url) => { if (url && box.isConnected) box._put(url); });
    }
  }, { root: document.querySelector('.a-scroll'), rootMargin: '300px' });
  // O que não veio da última vez (pausa, rede) é pedido de novo agora que está na tela outra vez
  for (const [ref, s] of coverState) if (s === 'later') coverState.delete(ref);
  listEl.querySelectorAll('[data-cover]').forEach((b) => { if (!covers.has(b.dataset.cover)) coverWatch.observe(b); });
}

/**
 * Troca entre "A verificar", "Verificados" e "Todos". Ao entrar nos verificados a lista vem do
 * último marcado para trás; ao sair, volta a ordem que estava antes.
 */
function setSeenView(k) {
  if (k === 'only' && T.seen !== 'only') { T.sortBefore = T.sort; T.sort = 'seen'; }
  if (k !== 'only' && T.sort === 'seen') T.sort = T.sortBefore && T.sortBefore !== 'seen' ? T.sortBefore : 'date';
  T.seen = k;
}

export function setTgsRepaint(fn) { repaintImpl = fn; }
/** Quantos downloads das fontes estão em andamento (o número no menu). */
export const tgsCount = () => (T.st?.downloads || []).filter((d) => ['waiting', 'downloading', 'importing'].includes(d.state)).length;

const target = () => (['desktop', 'zima', 'both'].includes(S.settings?.dlTarget) ? S.settings.dlTarget : 'desktop');
const zimaReady = () => !!S.settings?.zimaInbox;
const liveSources = () => (T.st?.sources || []).filter((s) => s.state === 'ok' && s.enabled && !s.protected);

/** O processo principal avisou que algo mudou (leitura andando, download, fonte fora do ar). */
export function onTgsState(st) {
  const before = T.st;
  T.st = st;
  if (S.view.name !== 'tgsources') return;
  const shape = (x) => `${x?.folderId}|${(x?.sources || []).map((s) => `${s.key}${s.state}${s.enabled}${s.count}`).join(',')}|${!!x?.syncing}|${x?.error || ''}`;
  if (shape(before) !== shape(st)) { search({ keep: true }); return; }
  // Só o andamento mudou: troca a faixa de leitura e a dos downloads, sem mexer na lista
  document.querySelector('.tgs-sync')?.replaceWith(syncStrip());
  if (before?.probePause !== st.probePause) { document.querySelector('.tgs-pause')?.replaceWith(pauseStrip()); for (const [ref, s] of coverState) if (s === 'wait') paintCoverNote(ref); }
  document.querySelector('.tgs-downloads')?.replaceWith(downloadsStrip());
  // Um download mudou de estado (entrou na fila, terminou, falhou): o cartão dele mostra o de agora
  const states = (x) => new Map((x?.downloads || []).map((d) => [d.ref, d.state]));
  const was = states(before);
  const now = states(st);
  for (const ref of new Set([...was.keys(), ...now.keys()])) if (was.get(ref) !== now.get(ref)) refreshItem(ref);
}

/** Refaz só o cartão (ou a linha) de um arquivo que está na tela. */
function refreshItem(ref) {
  const r = T.results.find((x) => x.ref === ref);
  const old = document.querySelector(`.page [data-ref="${CSS.escape(ref)}"]`);
  if (!r || !old) return;
  const el = T.mode === 'grid' ? tile(r) : row(r);
  old.replaceWith(el);
  const box = el.querySelector('[data-cover]');
  if (box && !covers.has(ref)) loadCover(ref).then((url) => { if (url && box.isConnected) box._put(url); });
}

async function loadState() {
  const st = await api.tgs.state();
  if (st?.ok) T.st = st;
  T.loaded = true;
}

async function search({ keep = false, more = false } = {}) {
  if (!T.st || T.st.folderId == null) { repaintImpl({ keepTop: keep }); return; }
  const seq = ++T.seq;
  T.loading = true;
  if (!keep && !more) { api.tgs.coversDrop(); asked.clear(); askedOwn.clear(); coverState.clear(); repaintImpl({}); }
  const offset = more ? T.results.length : 0;
  const r = await api.tgs.search({ q: T.q, format: T.format, source: T.source, sort: T.sort, hideOwned: T.hideOwned, seen: T.seen, offset, limit: more || !keep ? PAGE : Math.max(PAGE, T.results.length) });
  if (seq !== T.seq) return;
  T.loading = false;
  if (r?.ok) { T.results = more ? [...T.results, ...r.results] : r.results; T.total = r.total; }
  for (const x of T.results) if (x.quality && !quality.has(x.ref)) quality.set(x.ref, x.quality);
  recomputeBest();
  const alive = new Set(T.results.map((x) => x.ref));
  for (const ref of [...T.checked]) if (!alive.has(ref)) T.checked.delete(ref);
  repaintImpl({ keepTop: keep || more });
}

const setQuery = (v) => { const q = String(v || '').trim(); if (q === T.q) return; T.q = q; search(); };

// ── Escolher a pasta ─────────────────────────────────────────────────────

function folderPicker() {
  const list = h('div.col', { style: { gap: '8px', alignItems: 'center' } }, h('div.empty-line', icon('loader'), 'Lendo as pastas do seu Telegram…'));
  const paint = (folders, error) => clear(list, error ? h('div.empty-line', icon('alert'), error)
    : !folders.length ? h('div.empty-line', icon('folder'), 'A sua conta ainda não tem pastas de conversas. Crie uma no Telegram (Configurações → Pastas) e ponha nela os canais e grupos.')
      : folders.map((f) => busyButton(`${f.title} · ${plural(f.chats, 'conversa', 'conversas')}`, { iconName: 'folder', busyLabel: 'Lendo as fontes…' }, async () => {
        const st = await api.tgs.setFolder(f.id);
        if (st?.error) { toast('error', st.error); return; }
        T.st = st; T.results = []; T.total = 0; T.checked.clear();
        repaintImpl({});
      })));
  if (T.folders) paint(T.folders); else api.tgs.folders().then((r) => { if (r?.ok) { T.folders = r.folders; paint(r.folders); } else paint([], r?.error || 'Não foi possível ler as pastas. Confira a conexão com o Telegram.'); });
  return emptyState('send', 'Escolha a pasta do Telegram',
    'Os canais e grupos da pasta viram fontes de HQs, livros e revistas. O Admin só lê: guarda um índice dos arquivos (a conversa nunca entra), não posta nada e não marca nada como lido. Para acrescentar ou tirar uma fonte depois, mexa na pasta pelo Telegram.',
    list);
}

// ── Fontes (janela) ──────────────────────────────────────────────────────

function sourcesDialog() {
  const body = h('div.col', { style: { gap: '0' } });
  const paint = () => {
    const list = T.st?.sources || [];
    clear(body, h('p.muted', { style: { margin: '0 0 10px' } }, `Pasta "${T.st?.folderTitle || '—'}" do seu Telegram. Para acrescentar ou tirar uma fonte, mexa na pasta pelo Telegram e atualize aqui.`),
      list.length ? h('div.dl-list', list.map((s) => {
        const gone = s.state === 'gone';
        const note = gone ? `Fora do ar (${s.reason || 'sem acesso'}). Os arquivos dela saíram da busca; o índice é apagado ${s.removeAt ? daysLeft(s.removeAt) : 'em alguns dias'} se ela não voltar.`
          : s.protected ? 'Conteúdo protegido: o Telegram não deixa salvar os arquivos desta fonte. Ela não é lida.'
            : s.error ? s.error
              : `${plural(s.count, 'arquivo', 'arquivos')}${s.complete ? '' : ' até agora (a primeira leitura continua)'}${s.syncedAt ? ` · lida ${relativeTime(s.syncedAt)}` : ''}`;
        return h('div.dl-row',
          h('div.dl-cover', icon(s.kind === 'group' ? 'user' : 'send')),
          h('div.grow.col', { style: { gap: '3px', minWidth: 0 } },
            h('div.row', { style: { gap: '8px' } }, h('div.dl-title.ellipsis', s.title),
              h('span.badge.outline', s.kind === 'group' ? 'Grupo' : 'Canal'),
              gone ? h('span.badge.err', 'Fora do ar') : s.protected ? h('span.badge.warn', 'Protegida') : !s.enabled ? h('span.badge.outline', 'Desligada') : null),
            h('div.small.faint', { style: { whiteSpace: 'normal' } }, note)),
          gone ? busyButton('Esquecer', { size: 'small', kind: 'ghost', title: 'Apaga agora o índice desta fonte' }, async () => { const st = await api.tgs.forget(s.key); if (st?.ok) { T.st = st; paint(); } })
            : s.protected ? null
              : h('label.row.small', { style: { gap: '6px', cursor: 'pointer' }, title: 'Ligada: os arquivos desta fonte aparecem na busca' },
                h('input.check', { type: 'checkbox', checked: s.enabled, onchange: async (e) => { const st = await api.tgs.setEnabled(s.key, e.target.checked); if (st?.ok) { T.st = st; paint(); search({ keep: true }); } } }), 'Usar'));
      })) : h('div.empty-line', icon('folder'), 'A pasta não tem canais nem grupos.'));
  };
  paint();
  return modal({
    title: 'Fontes do Telegram', iconName: 'send', wide: true, body,
    actions: [
      { label: 'Trocar de pasta…', value: 'change' },
      { label: 'Fechar', kind: 'primary', value: null, autofocus: true },
    ],
  }).then(async (v) => {
    if (v !== 'change') return;
    if (!(await confirmDialog({ title: 'Trocar de pasta?', message: 'O índice das fontes da pasta atual é apagado e as da pasta nova são lidas do começo. Nada muda no seu Telegram nem no acervo.', confirmLabel: 'Trocar' }))) return;
    const st = await api.tgs.setFolder(null);
    if (st?.ok) { T.st = st; T.folders = null; T.results = []; T.total = 0; T.checked.clear(); repaintImpl({}); }
  });
}

// ── Faixas: leitura das fontes e downloads ───────────────────────────────

/** "cerca de 4 min", "menos de 1 min", "cerca de 2 h": o tempo que falta, sem falsa precisão. */
const about = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'menos de 1 min' : m < 90 ? `cerca de ${m} min` : `cerca de ${Math.round(m / 60)} h`; };
const num = (n) => Number(n || 0).toLocaleString('pt-BR');

/** A faixa da leitura das fontes: em qual está, a barra, quanto já foi de quanto e o tempo que falta. */
function syncStrip() {
  const s = T.st?.syncing;
  const el = h('div.tgs-sync');
  if (!s) return el;
  const paused = s.pauseUntil && s.pauseUntil > Date.now();
  const stop = button('Parar', { size: 'small', kind: 'ghost', title: 'Para a leitura; ela continua de onde parou na próxima atualização', onClick: async () => { const st = await api.tgs.stop(); if (st?.ok) T.st = st; } });
  if (s.phase === 'folder') {
    el.append(h('div.banner.info', icon('loader'), h('div.grow', h('div.title', 'Conferindo as fontes da pasta…'), h('div.text', 'Vendo quais canais e grupos estão no ar.'), h('div.progress.signal.indeterminate', { style: { marginTop: '8px' } }, h('div'))), stop));
    return el;
  }
  const where = s.of > 1 ? `Fonte ${s.index} de ${s.of}` : 'Fonte';
  const first = s.phase === 'first';
  const pct = Math.max(0, Math.min(100, Math.round((s.fraction || 0) * 100)));
  // A barra de cima é a da fonte que está sendo lida; a de baixo, a de todas as fontes juntas
  const overall = s.of > 0 ? Math.round(((s.index - 1 + (first ? s.fraction || 0 : 1)) / s.of) * 100) : 0;
  const counted = first && s.total ? `${num(Math.min(s.scanned ?? Math.round((s.fraction || 0) * s.total), s.total))} de ${num(s.total)} mensagens com arquivo` : '';
  const detail = paused ? h('span', 'O Telegram pediu uma pausa. A leitura continua em ', countdown(s.pauseUntil), '.')
    : first ? [`${pct}%`, counted, `${num(s.found)} de HQ, livro ou revista no índice`, s.etaMs ? `falta ${about(s.etaMs)} nesta fonte` : ''].filter(Boolean).join(' · ')
      : `Vendo o que chegou de novo · ${num(s.found)} no índice desta fonte`;
  el.append(h('div.banner.info', icon('loader'),
    h('div.grow.col', { style: { gap: '6px', minWidth: 0 } },
      h('div.row', { style: { gap: '10px' } }, h('div.title.ellipsis.grow', `${where} · ${s.title}`), h('span.count-label', first ? 'primeira leitura' : 'atualização')),
      h(`div.progress.signal${first ? '' : '.indeterminate'}`, { title: 'Esta fonte' }, h('div', { style: { width: `${pct}%` } })),
      h('div.text', detail),
      s.of > 1 ? h('div.row', { style: { gap: '10px', alignItems: 'center' } }, h('span.count-label', { style: { flex: 'none' } }, `todas as fontes · ${overall}%`), h('div.progress', { style: { flex: 1 }, title: 'Todas as fontes' }, h('div', { style: { width: `${overall}%` } }))) : null,
      h('div.small.faint', 'Dá para buscar e baixar enquanto isso. A leitura é guardada: fechar o Admin não perde o que já foi lido.')),
    stop));
  return el;
}

/** O Telegram pediu uma pausa: as capas e as medidas em segundo plano estão paradas, e até quando. */
function pauseStrip() {
  const until = T.st?.probePause;
  const el = h('div.tgs-pause');
  if (!until || until <= Date.now()) return el;
  el.append(h('div.banner.info', icon('clock'), h('div.grow', h('div.title', 'O Telegram pediu uma pausa'),
    h('div.text', 'As capas e as medidas voltam sozinhas em ', countdown(until), '. Buscar e baixar continuam funcionando.'))));
  return el;
}

function downloadsStrip() {
  const list = T.st?.downloads || [];
  const el = h('div.tgs-downloads');
  if (!list.length) return el;
  const active = list.some((d) => ['waiting', 'downloading', 'importing'].includes(d.state));
  el.append(h('div.panel.pad',
    h('div.row', { style: { marginBottom: '6px' } }, h('span.count-label', active ? 'baixando das fontes' : 'downloads das fontes'), h('span.spacer'),
      list.some((d) => ['done', 'error', 'canceled'].includes(d.state)) ? button('Limpar concluídos', { size: 'small', kind: 'ghost', iconName: 'check', onClick: async () => { const st = await api.tgs.clear(); if (st?.ok) { T.st = st; onTgsState(st); } } }) : null,
      button('Ver a importação', { size: 'small', kind: 'ghost', iconName: 'file-in', onClick: () => go('import') })),
    h('div.dl-list', list.map((d) => {
      const pct = d.size ? Math.round((d.done / d.size) * 100) : 0;
      return h('div.dl-row',
        h('div.grow.col', { style: { gap: '4px', minWidth: 0 } },
          h('div.row', { style: { gap: '8px' } }, h('div.ellipsis.grow', { title: d.name }, d.name), h(`span.badge.${d.state === 'error' ? 'err' : d.state === 'done' ? 'ok' : d.state === 'canceled' ? 'outline' : 'signal'}`, DL_STATE[d.state] || d.state)),
          d.state === 'downloading' ? h('div.progress.signal', h('div', { style: { width: `${pct}%` } })) : null,
          h('div.small.faint.ellipsis', d.state === 'error' ? d.error : d.state === 'downloading' ? `${pct}% de ${formatBytes(d.size)} · ${d.source}` : `${formatBytes(d.size)} · ${d.source}`)),
        ['waiting', 'downloading'].includes(d.state) ? button('', { size: 'small', kind: 'ghost', iconName: 'x', title: 'Cancelar', onClick: async () => { const st = await api.tgs.cancel(d.ref); if (st?.ok) { T.st = st; onTgsState(st); } } }) : null);
    }))));
  return el;
}

// ── Baixar e identificar ─────────────────────────────────────────────────

async function download(items) {
  const r = await api.tgs.download(items, target());
  if (!r || r.error) { toast('error', r?.error || 'Não foi possível baixar.'); return false; }
  T.st = r.state;
  for (const it of items) T.checked.delete(it.ref);
  if (!r.queued) toast('info', 'Isso já está na fila de download.');
  else toast('success', `${plural(r.queued, 'arquivo entrou', 'arquivos entraram')} na fila. ${target() === 'zima' ? 'Vão para a biblioteca do Zima.' : 'Depois de baixar, entram na importação.'}`);
  repaintImpl({ keepTop: true });
  return true;
}

/** Corrigir os dados antes de baixar: o que for preenchido aqui vale na ficha da importação. */
async function identify(r) {
  const guess = r.name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  const field = (label, input, hint) => { input.id = `tgs-${Math.random().toString(36).slice(2, 8)}`; return h('div.field', h('label', { for: input.id }, label), input, hint ? h('div.hint', hint) : null); };
  const title = h('input.input', { type: 'text', value: guess, maxLength: 300, spellcheck: false });
  const authors = h('input.input', { type: 'text', placeholder: 'Separe por vírgula', maxLength: 300, spellcheck: false });
  const series = h('input.input', { type: 'text', maxLength: 200, spellcheck: false });
  const number = h('input.input', { type: 'text', maxLength: 24, style: { width: '110px' } });
  const year = h('input.input', { type: 'number', min: 1450, max: 2100, style: { width: '110px' } });
  const kind = h('select.input', KINDS.map(([v, label]) => h('option', { value: v }, label)));
  const ok = await modal({
    title: 'Identificar antes de baixar', iconName: 'edit', wide: true,
    body: h('div.col', { style: { gap: '12px' } },
      h('p.muted', { style: { margin: 0 } }, 'O que você preencher vale na ficha da obra. O que ficar vazio o Alexandria reconhece pelo arquivo, como sempre.'),
      h('div.small.faint', { style: { whiteSpace: 'normal', overflowWrap: 'anywhere' } }, h('b', 'Arquivo: '), r.name, r.caption ? h('span', h('br'), h('b', 'Legenda: '), r.caption.slice(0, 300)) : null),
      field('Título', title),
      field('Autor(es)', authors),
      h('div.row', { style: { gap: '12px', alignItems: 'flex-start', flexWrap: 'wrap' } }, h('div.grow', field('Série', series)), field('Número', number), field('Ano', year)),
      field('Tipo', kind)),
    actions: [{ label: 'Cancelar', value: null }, { label: 'Baixar com estes dados', kind: 'primary', iconName: 'download', value: true }],
    onOpen: () => setTimeout(() => title.select(), 40),
  });
  if (!ok) return;
  const meta = {};
  if (title.value.trim() && title.value.trim() !== guess) meta.title = title.value.trim();
  else if (title.value.trim() && (authors.value.trim() || series.value.trim() || kind.value)) meta.title = title.value.trim();
  if (authors.value.trim()) meta.authors = authors.value;
  if (series.value.trim()) meta.series = series.value.trim();
  if (number.value.trim()) meta.number = number.value.trim();
  if (year.value) meta.year = Number(year.value);
  if (kind.value) meta.kind = kind.value;
  await download([{ ref: r.ref, meta }]);
}

// ── Qualidade: o que cada arquivo tem por dentro, sem baixar ──────────────
// Só numa busca, e só para o que aparece na tela (como as capas). O processo principal espia o
// arquivo na fonte (páginas, tamanho em pixels, compressão) e guarda a medida; aqui ela vira uma
// linha no cartão e os selos. Comparar versões baixa uma página de cada e mede pelos pixels.

const quality = new Map();   // ref → a medida (vinda com a busca ou pedida quando o cartão apareceu)
const asked = new Set();     // refs já pedidos nesta busca (uma medida que falhou não é pedida a cada redesenho)
let qualityWatch = null;
let best = new Set();        // refs com a melhor imagem entre as versões da mesma obra que estão na tela
const IMG_TYPE = { jpeg: 'JPEG', png: 'PNG', webp: 'WebP', gif: 'GIF', bmp: 'BMP', pdf: 'PDF' };
/** Este arquivo e as cópias iguais dele em outras fontes. */
const refsOf = (r) => [r.ref, ...(r.copies || []).map((c) => c.ref)];
const qOf = (r) => quality.get(r.ref) || r.quality || null;
const pxText = (q) => (q?.w ? `${q.w}×${q.h}` : '');
const pagesText = (q) => (q?.pages ? `${q.exact ? '' : '~'}${q.pages.toLocaleString('pt-BR')} pág.` : '');

/** Com quanta compressão as páginas foram salvas, em palavras. → { text, strong } */
function compressionOf(q) {
  if (!q || q.kind !== 'pages' || !q.type) return null;
  if (q.type === 'pdf') return { text: 'não aparece em PDF', short: 'PDF', strong: false };
  const name = IMG_TYPE[q.type] || q.type;
  if (q.lossless) return { text: `${name}, sem perda`, short: `${name} sem perda`, strong: false };
  if (q.q == null) return { text: name, short: name, strong: false };
  const word = q.q >= 85 ? 'pouca compressão' : q.q >= 70 ? 'compressão moderada' : q.q >= 55 ? 'bem comprimida' : 'compressão forte';
  return { text: `${name}, qualidade ~${q.q} (${word})`, short: `${name} ~${q.q}`, strong: q.q < 55 };
}

/** A altura da página que é detalhe de verdade (depois de medida uma página pelos pixels). */
const realHeight = (q) => (q?.h && q.px && !q.px.unknown ? Math.round((q.h * q.px.scale) / 10) * 10 : null);

/** Os avisos de um arquivo: [{ kind, text, tip }] */
function warningsOf(q) {
  const out = [];
  if (!q) return out;
  if (q.note === 'broken') out.push({ kind: 'err', text: 'Arquivo cortado', tip: 'O arquivo não abre: o envio dele para a fonte parou no meio ou ele está corrompido.' });
  if (q.note === 'locked') out.push({ kind: 'warn', text: 'Com senha', tip: 'O arquivo está protegido por senha.' });
  if (q.kind !== 'pages') return out;
  const strong = q.q != null && q.q < 55;
  if (q.px?.blocky && !strong) out.push(q.lossless || q.q == null || q.q >= 75
    ? { kind: 'warn', text: 'Regravada', tip: 'A página foi salva antes com compressão forte e regravada depois em qualidade alta: os quadradinhos da compressão ficaram na imagem.' }
    : { kind: 'warn', text: 'Muito comprimida', tip: 'A página mostra os quadradinhos de uma compressão forte.' });
  else if (strong) out.push({ kind: 'warn', text: 'Muito comprimida', tip: `As páginas foram salvas em JPEG de qualidade ~${q.q}: a compressão aparece na imagem.` });
  if (q.px?.soft) out.push({ kind: 'warn', text: 'Ampliada ou borrada', tip: `O detalhe da página equivale a uma de uns ${realHeight(q)} px de altura, não aos ${q.h} px do arquivo. Ou ela foi ampliada a partir de uma menor, ou o scan está borrado.` });
  return out;
}

/** Uma nota para comparar versões: a altura com detalhe de verdade, descontada a compressão. 0 = sem medida. */
function scoreOf(q) {
  if (!q || q.kind !== 'pages' || !q.h) return 0;
  let s = q.h * (q.px && !q.px.unknown ? q.px.scale : 1);
  s *= q.lossless ? 1 : q.q == null ? 0.95 : q.q >= 85 ? 1 : q.q >= 70 ? 0.93 : q.q >= 55 ? 0.82 : 0.65;
  return q.px?.blocky ? s * 0.8 : s;
}

// Palavras que não ajudam a dizer se dois arquivos são a mesma obra
const FILLER = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'a', 'o', 'as', 'os', 'em', 'um', 'uma', 'the', 'of', 'and', 'hq', 'hqs', 'cbr', 'cbz', 'pdf', 'epub', 'mobi', 'azw3', 'br', 'scan', 'scans', 'digital', 'hd', 'completo', 'completa', 'edicao', 'volume', 'vol', 'n', 'n°', 'nº']);
function workKey(r) {
  const tokens = cleanName(r.name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return { words: new Set(tokens.filter((t) => !/^\d+$/.test(t) && !FILLER.has(t))), nums: tokens.filter((t) => /^\d+$/.test(t)).map(Number).sort((a, b) => a - b).join(',') };
}
/** A mesma obra em outro arquivo: os mesmos números (edição, volume, ano) e quase as mesmas palavras. */
function sameWork(a, b) {
  if (a.nums !== b.nums) return false;
  let inter = 0;
  for (const w of a.words) if (b.words.has(w)) inter++;
  const small = Math.min(a.words.size, b.words.size);
  if (!small) return false;
  return small === 1 ? inter === 1 && a.words.size === b.words.size : inter >= 2 && inter / small >= 0.75;
}

/** As versões da mesma obra entre os resultados: grupos de resultados (cada um com um ou mais). */
function versionGroups(list) {
  const keys = list.map(workKey);
  const parent = list.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (find(i) !== find(j) && sameWork(keys[i], keys[j])) parent[find(j)] = find(i);
  const groups = new Map();
  list.forEach((r, i) => { const g = find(i); groups.set(g, [...(groups.get(g) || []), r]); });
  return [...groups.values()];
}
const versionsOf = (r) => versionGroups(T.results).find((g) => g.includes(r)) || [r];

const FORMAT_RANK = ['cbz', 'zip', 'cbr', 'rar', 'pdf', 'epub', 'azw3', 'mobi'];
const rankOf = (r) => { const i = FORMAT_RANK.indexOf(r.ext); return i < 0 ? 9 : i; };
/** A melhor de um grupo de versões (ou null se menos de duas têm medida). Empate: o formato mais direto, depois o arquivo menor. */
function bestOf(group) {
  const scored = group.map((r) => ({ r, s: scoreOf(qOf(r)) })).filter((x) => x.s > 0);
  if (scored.length < 2) return null;
  const top = Math.max(...scored.map((x) => x.s));
  return scored.filter((x) => x.s >= top * 0.97).sort((a, b) => rankOf(a.r) - rankOf(b.r) || a.r.size - b.r.size)[0].r;
}
/**
 * O selo "Melhor imagem" só vale para quem teve uma página conferida pelos pixels: pelos números
 * do arquivo, uma versão esticada (página enorme, detalhe nenhum) ficaria na frente. E a página só
 * é conferida quando a pessoa pede (comparar versões, ver uma página): baixar uma sozinho para
 * cada obra pesava na cota do Telegram. Enquanto a versão que lidera pelos números não foi
 * conferida, ninguém do grupo leva o selo.
 */
function recomputeBest() {
  best = new Set();
  if (!T.q) return;
  for (const group of versionGroups(T.results)) {
    const top = bestOf(group);
    if (top && qOf(top).px) best.add(top.ref);
  }
}

const badgeOf = (w) => h(`span.badge.${w.kind}`, { title: w.tip }, w.text);
const bestBadge = () => h('span.badge.ok', { title: 'Entre as versões desta obra que estão na tela, é a de página com mais detalhe e menos compressão, já com uma página conferida. O selo só aparece depois de "Comparar qualidade" ou "Ver uma página".' }, icon('check'), 'Melhor imagem');

/** O que se sabe do arquivo, numa frase (a dica do cartão e da linha). */
function qualityTip(q) {
  if (!q) return '';
  if (q.kind === 'text') return q.pages ? `${q.pages.toLocaleString('pt-BR')} páginas. Livro de texto: não há página em imagem para medir.` : 'Livro de texto: não há página em imagem para medir.';
  if (q.kind !== 'pages') return q.note === 'broken' ? 'O arquivo não abre (cortado ou corrompido).' : q.note === 'packed' ? 'As páginas deste CBR estão compactadas dentro dele: o tamanho delas só aparece baixando o arquivo.' : q.note === 'costly' ? 'Este PDF obriga a ler muito do arquivo para abrir uma página. Para medir mesmo assim, use "Ver uma página" na ficha ou "Comparar qualidade".' : 'Não deu para ler este arquivo por dentro sem baixar.';
  const c = compressionOf(q);
  return [
    q.pages ? `${q.exact ? '' : 'cerca de '}${q.pages.toLocaleString('pt-BR')} páginas` : '',
    q.w ? `página de ${q.w} × ${q.h} pixels` : q.note === 'packed' ? 'páginas compactadas dentro do CBR: o tamanho delas só aparece baixando' : '',
    realHeight(q) && q.px.scale < 1 ? `detalhe real de uns ${realHeight(q)} px de altura` : '',
    c ? c.text : '',
    q.pageBytes ? `${formatBytes(q.pageBytes)} por página` : '',
  ].filter(Boolean).join(' · ');
}

/** Preenche a linha de qualidade de um cartão ou de uma linha da lista. */
function fillQuality(el, r) {
  const q = qOf(r);
  el.title = qualityTip(q);
  if (!q) { clear(el, asked.has(r.ref) && !quality.has(r.ref) ? h('span.faint', 'medindo…') : null); return; }
  const parts = q.kind === 'pages' ? [pagesText(q), pxText(q) || (q.note === 'packed' ? 'compactado' : '')] : q.kind === 'text' ? [pagesText(q), 'texto'] : q.note === 'costly' ? ['PDF pesado de ler'] : q.note === 'packed' ? ['só baixando'] : [];
  clear(el, parts.filter(Boolean).length ? h('span.mono', parts.filter(Boolean).join(' · ')) : null,
    best.has(r.ref) ? bestBadge() : null, warningsOf(q).map(badgeOf));
}

const qualityLine = (r) => { const el = h('div.tgs-q', { dataset: { q: r.ref } }); fillQuality(el, r); return el; };

/** Uma medida chegou: as linhas que estão na tela são refeitas no lugar (o "melhor" depende de todas). */
function repaintQuality() {
  recomputeBest();
  for (const el of document.querySelectorAll('.page [data-q]')) { const r = T.results.find((x) => x.ref === el.dataset.q); if (r) fillQuality(el, r); }
}

async function loadQuality(ref) {
  if (quality.has(ref)) return quality.get(ref);
  asked.add(ref);
  const r = await api.tgs.quality(ref);
  if (r?.ok && r.quality) quality.set(ref, r.quality);
  return quality.get(ref) || null;
}

/** Pede a medida de cada arquivo quando ele entra na tela (só numa busca). */
function watchQuality(listEl) {
  qualityWatch?.disconnect();
  if (!T.q) return;
  let soon = 0;
  qualityWatch = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target;
      qualityWatch.unobserve(el);
      const ref = el.dataset.q;
      const r = T.results.find((x) => x.ref === ref);
      if (!r || qOf(r) || asked.has(ref)) continue;
      const wait = loadQuality(ref);
      fillQuality(el, r); // "medindo…"
      wait.then(() => { clearTimeout(soon); soon = setTimeout(repaintQuality, 60); });
    }
  }, { root: document.querySelector('.a-scroll'), rootMargin: '200px' });
  listEl.querySelectorAll('[data-q]').forEach((el) => qualityWatch.observe(el));
}

// ── Já no acervo: vale a troca? ──────────────────────────────────────────

const owned = new Map();     // ref → a comparação com o arquivo do acervo (api.tgs.owned)
const askedOwn = new Set();  // refs já pedidos nesta busca
let ownedWatch = null;

const sentence = (text) => `${String(text).replace(/[.\s]+$/, '')}.`;

/** O que dizer da comparação: { kind: 'ok' | 'faint', text, detail, tip }. */
function ownText(o) {
  const a = o.mine;
  const b = o.theirs;
  const both = (f) => (f(a) && f(b) ? `${f(a)} · acervo ${f(b)}` : '');
  const detail = o.reason === 'pages' ? both(pagesText) : both(pxText);
  const fmt = (FORMAT_NAME[o.owned.format] || o.owned.format || '').toUpperCase();
  const tip = [`No acervo: "${o.owned.title}"${fmt ? ` (${fmt}${o.owned.size ? `, ${formatBytes(o.owned.size)}` : ''})` : ''}.`,
    a ? `Este arquivo: ${sentence(qualityTip(a))}` : '', b ? `O do acervo: ${sentence(qualityTip(b))}` : '',
    'A comparação é pelas páginas (tamanho em pixels e compressão) e pela quantidade delas. O tamanho em MB não conta.'].filter(Boolean).join('\n');
  if (o.verdict === 'same-file') return { kind: 'faint', text: 'É o mesmo arquivo do acervo', detail: '', tip: `Mesmo formato e mesmo tamanho, byte a byte, de "${o.owned.title}".` };
  if (o.verdict === 'better') return { kind: 'ok', text: 'Melhor que o do acervo', detail, tip: `${o.reason === 'pages' ? 'A página é equivalente, e este arquivo tem mais páginas.' : 'A página deste arquivo é maior ou menos comprimida.'}\n${tip}` };
  if (o.verdict === 'worse') return { kind: 'faint', text: 'Pior que o do acervo', detail, tip: `${o.reason === 'pages' ? 'A página é equivalente, e o do acervo tem mais páginas.' : 'A página do acervo é maior ou menos comprimida.'}\n${tip}` };
  if (o.verdict === 'same') return { kind: 'faint', text: 'Igual ao do acervo', detail, tip: `Página equivalente e a mesma quantidade de páginas.\n${tip}` };
  // Sem medida dos dois: ficam à vista os dados do arquivo do acervo, para comparar com os deste (que estão logo acima)
  const facts = [fmt, o.owned.size ? formatBytes(o.owned.size) : '', o.owned.pages ? `${o.owned.pages.toLocaleString('pt-BR')} pág.` : ''].filter(Boolean).join(' · ');
  return { kind: 'faint', text: 'Sem medida para comparar', detail: facts ? `acervo: ${facts}` : '', tip: `Não deu para comparar pelas páginas: ${sentence(o.reason)}\n${tip}` };
}

/** Preenche a linha "vale a troca?" de um cartão ou de uma linha. */
function fillOwn(el, r) {
  const o = owned.get(r.ref);
  if (!o) { el.title = ''; clear(el, askedOwn.has(r.ref) && !owned.has(r.ref) ? h('span.faint', 'comparando com o acervo…') : null); return; }
  const t = ownText(o);
  el.title = t.tip;
  clear(el, t.kind === 'ok' ? h('span.badge.ok', icon('arrow-up'), t.text) : h('span.faint', t.text), t.detail ? h('span.mono', t.detail) : null);
}

const ownLine = (r) => { const el = h('div.tgs-q.tgs-own', { dataset: { own: r.ref } }); fillOwn(el, r); return el; };

/** Compara com o acervo cada arquivo "No acervo" quando ele entra na tela (uma vez por busca). */
function watchOwned(listEl) {
  ownedWatch?.disconnect();
  ownedWatch = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target;
      ownedWatch.unobserve(el);
      const ref = el.dataset.own;
      const r = T.results.find((x) => x.ref === ref);
      if (!r || owned.has(ref) || askedOwn.has(ref)) continue;
      askedOwn.add(ref);
      fillOwn(el, r); // "comparando…"
      api.tgs.owned(ref).then((res) => {
        const o = res?.ok ? res.owned : null;
        // Faltou uma das medidas agora (pausa do Telegram, rede, saiu da fila): o aviso aparece, e a
        // comparação é pedida de novo quando o arquivo voltar à tela
        const final = !!o && !(o.verdict === 'unknown' && (!o.mine || !o.theirs));
        if (final) owned.set(ref, o); else askedOwn.delete(ref);
        const live = document.querySelector(`.page [data-own="${CSS.escape(ref)}"]`);
        const now = T.results.find((x) => x.ref === ref);
        if (!live || !now) return;
        if (final) fillOwn(live, now);
        else if (o) { const t = ownText(o); live.title = t.tip; clear(live, h('span.faint', t.text)); } else { live.title = ''; clear(live); }
      });
    }
  }, { root: document.querySelector('.a-scroll'), rootMargin: '200px' });
  listEl.querySelectorAll('[data-own]').forEach((el) => { if (!owned.has(el.dataset.own)) ownedWatch.observe(el); });
}

/** A página inteira de uma amostra: cabe na janela; um clique mostra no tamanho real. */
async function pageViewer(r, s) {
  // Pode abrir por cima da comparação: o Esc fecha só esta janela
  let shut = () => {};
  const onEsc = (e) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); shut(null); } };
  window.addEventListener('keydown', onEsc, true);
  try { await pageWindow(r, s, (close) => { shut = close; }); } finally { window.removeEventListener('keydown', onEsc, true); }
}

function pageWindow(r, s, onClose) {
  const c = compressionOf({ kind: 'pages', type: s.type, q: s.q, lossless: s.lossless });
  const box = h('div.tgs-page', h('img', { src: fileUrl(s.file), alt: `Página ${s.index + 1}`, draggable: false, title: 'Clique para ver no tamanho real', onclick: () => box.classList.toggle('real') }));
  return modal({
    title: `${cleanName(r.name)} · página ${s.index + 1}${s.pages ? ` de ${s.pages}` : ''}`, iconName: 'image', wide: true,
    onOpen: (el, close) => { el.classList.add('tgs-wide'); onClose(close); },
    body: h('div.col', { style: { gap: '10px' } },
      h('div.row.small.muted', { style: { gap: '10px', flexWrap: 'wrap' } },
        h('span.badge.outline', (r.ext || '?').toUpperCase()),
        h('span.mono', `${s.width} × ${s.height}`), c ? h('span', c.short) : null, s.bytes ? h('span', formatBytes(s.bytes)) : null,
        warningsOf({ kind: 'pages', h: s.height, q: s.q, lossless: s.lossless, px: s.judge }).map(badgeOf),
        h('span.spacer'), h('span.faint', 'Clique na página para ver no tamanho real')),
      box),
    actions: [{ label: 'Fechar', kind: 'primary', value: null, autofocus: true }],
  });
}

/** "Ver uma página" de um arquivo: busca uma do miolo na fonte (fica guardada) e mostra. */
async function viewSample(r) {
  const close = toast('info', 'Buscando uma página do miolo na fonte…', { timeout: 60000 });
  const s = await api.tgs.sample(r.ref, null);
  close?.();
  if (!s?.ok) { toast('error', s?.error || 'Não foi possível abrir uma página deste arquivo.'); return; }
  if (s.measure) { quality.set(r.ref, s.measure); repaintQuality(); }
  await pageViewer(r, s);
}

const REGIONS = [['top', 'Topo', 0.22], ['mid', 'Meio', 0.5], ['low', 'Baixo', 0.78]];
const ZOOMS = [['near', 'Perto', 0.13], ['mid', 'Médio', 0.22], ['far', 'Longe', 0.4]];

/**
 * Comparar versões: uma página de cada uma, o mesmo trecho lado a lado, com os números de cada
 * arquivo. As páginas vêm da fonte (uma por versão) e ficam guardadas.
 */
async function compareVersions(list) {
  const versions = list.slice(0, 8);
  const early = versions.some((r) => r.ext === 'cbr' || r.ext === 'rar' || r.ext === 'pdf');
  const state = { turn: 0, region: 'mid', zoom: 'mid', samples: new Map(), seq: 0 };
  let order = versions; // a ordem dos cartões: a da busca até todas as páginas chegarem; depois, da melhor para a pior
  const grid = h('div.tgs-cmp');
  const status = h('span.small.faint');
  let closed = false;

  // A mesma página para todas: a do meio da versão mais curta. Com um CBR ou um PDF entre elas (que
  // só deixam chegar barato às primeiras páginas), uma das primeiras.
  const pageIndex = () => {
    if (early) return [4, 2, 6, 1][state.turn % 4];
    const counts = versions.map((r) => qOf(r)?.pages).filter(Boolean);
    const n = counts.length ? Math.min(...counts) : 0;
    if (!n) return null;
    return (Math.floor(n / 2) + state.turn * Math.max(3, Math.round(n / 7))) % n;
  };

  const crop = (r, s) => {
    const [, , cy] = REGIONS.find((x) => x[0] === state.region);
    const [, , rw] = ZOOMS.find((x) => x[0] === state.zoom);
    const rh = Math.min(1, rw * (s.width / s.height)); // o quadro é quadrado
    const x = 50;
    const y = rh >= 1 ? 0 : (Math.max(0, Math.min(1 - rh, cy - rh / 2)) / (1 - rh)) * 100;
    return h('button.tgs-crop', { type: 'button', title: 'Clique para ver a página inteira', style: { backgroundImage: `url("${fileUrl(s.file)}")`, backgroundSize: `${100 / rw}% auto`, backgroundPosition: `${x}% ${y}%` }, onclick: () => pageViewer(r, s) });
  };

  const card = (r) => {
    const q = qOf(r);
    const s = state.samples.get(r.ref);
    const c = compressionOf(q);
    const real = realHeight(q);
    const busy = busyOf(r);
    const top = bestOf(versions);
    return h(`div.tgs-cmp-card${top === r ? '.best' : ''}`, { dataset: { cmp: r.ref } },
      h('div.row', { style: { gap: '6px', flexWrap: 'wrap' } }, h('span.badge.outline', (r.ext || '?').toUpperCase()), h('span.mono.small', formatBytes(r.size)), top === r ? bestBadge() : null),
      !s ? h('div.tgs-crop.wait', icon('loader', 'spin'), h('span.small', 'Buscando a página…'))
        : s.error ? h('div.tgs-crop.wait', icon('alert'), h('span.small', s.error))
          : crop(r, s),
      h('div.small.faint', s && !s.error ? `página ${s.index + 1}${s.pages ? ` de ${s.pages}` : ''} · ${s.width} × ${s.height}` : ' ',
        s && !s.error && s.matched === false ? h('span.tgs-other-page', { title: 'Nesta versão a página desta posição é outra (as versões nem sempre têm as páginas na mesma ordem): o trecho ao lado não é o mesmo desenho. As medidas do arquivo continuam valendo; use "Outra página" para tentar de novo.' }, ' · outra página') : null),
      kvTable([
        ['Páginas', q?.pages ? `${q.exact ? '' : 'cerca de '}${q.pages.toLocaleString('pt-BR')}` : ''],
        ['Página', pxText(q) ? `${pxText(q)} px` : q?.note === 'packed' ? 'compactada: só aparece baixando' : ''],
        ['Detalhe real', q?.px && !q.px.unknown ? (q.px.scale >= 1 ? 'o tamanho todo' : `uns ${real} px de altura (${Math.round(q.px.scale * 100)}%)`) : ''],
        ['Compressão', c ? c.text : ''],
        ['Por página', q?.pageBytes ? formatBytes(q.pageBytes) : ''],
        ['Fonte', r.copies?.length ? `${r.source} e mais ${r.copies.length}` : r.source],
      ]),
      h('div.row', { style: { gap: '6px', flexWrap: 'wrap' } }, warningsOf(q).map(badgeOf)),
      h('span.spacer'),
      busy ? h('span.badge.signal', DL_STATE[busy.state]) : doneOf(r) ? h('span.badge.ok', icon('download'), 'Baixado')
        : busyButton('Baixar esta', { size: 'small', kind: top === r ? 'primary' : '', iconName: 'download', busyLabel: 'Pondo na fila…' }, async () => { await download([{ ref: r.ref }]); paint(); }));
  };

  const paint = () => {
    if (closed) return;
    const waiting = versions.filter((r) => !state.samples.has(r.ref)).length;
    status.textContent = waiting ? `Buscando uma página de cada versão… falta${waiting === 1 ? '' : 'm'} ${waiting}` : 'As páginas ficam guardadas: comparar de novo não volta à fonte.';
    clear(grid, order.map(card));
  };

  const load = async () => {
    const seq = ++state.seq;
    state.samples = new Map();
    paint();
    // As medidas baratas primeiro (dizem quantas páginas cada versão tem), depois uma página de cada, duas por vez
    await Promise.all(versions.map((r) => (qOf(r) ? null : loadQuality(r.ref))));
    if (seq !== state.seq || closed) return;
    const index = pageIndex();
    const put = (r, s) => {
      if (s?.ok) { state.samples.set(r.ref, s); if (s.measure) quality.set(r.ref, s.measure); } else state.samples.set(r.ref, { error: s?.error || 'Não foi possível abrir uma página desta versão.' });
      paint();
    };
    // A página de referência vem de uma versão só (de preferência um CBZ, que tem as páginas em
    // ordem certa); das outras vem a da mesma posição, e o cartão avisa quando ela é outra página
    // (capa dupla, créditos de quem escaneou)
    const first = versions.find((r) => r.ext === 'cbz' || r.ext === 'zip') || versions[0];
    const s0 = await api.tgs.sample(first.ref, index);
    if (seq !== state.seq || closed) return;
    put(first, s0);
    const look = s0?.ok ? s0.look : null;
    const todo = versions.filter((r) => r !== first);
    const worker = async () => {
      for (;;) {
        const r = todo.shift();
        if (!r || seq !== state.seq || closed) return;
        const s = await api.tgs.sampleLike(r.ref, s0?.ok ? s0.index : index, look);
        if (seq !== state.seq || closed) return;
        put(r, s);
      }
    };
    await Promise.all([worker(), worker()]);
    if (seq !== state.seq || closed) return;
    order = [...versions].sort((a, b) => scoreOf(qOf(b)) - scoreOf(qOf(a)));
    paint();
    repaintQuality();
  };

  const seg = (options, key) => { const el = h('div.segmented'); const fill = () => clear(el, options.map(([k, label]) => h(`button${state[key] === k ? '.active' : ''}`, { type: 'button', onclick: () => { state[key] = k; fill(); paint(); } }, label))); fill(); return el; };
  load();
  await modal({
    title: `Comparar ${versions.length} versões`, iconName: 'image', wide: true,
    onOpen: (el) => el.classList.add('tgs-wide'),
    body: h('div.col', { style: { gap: '12px' } },
      h('p.muted', { style: { margin: 0 } }, 'Uma página de cada versão, com o mesmo trecho lado a lado (o cartão avisa quando a página é outra). Páginas e tamanho vêm do arquivo; "detalhe real" e os avisos vêm das páginas já medidas de cada um. Os números derrubam as versões ruins; para escolher a melhor, olhe o trecho.'),
      h('div.row', { style: { gap: '10px', flexWrap: 'wrap' } },
        h('span.count-label', 'trecho'), seg(REGIONS, 'region'), seg(ZOOMS, 'zoom'),
        button('Outra página', { size: 'small', iconName: 'refresh', title: 'Troca a página comparada em todas as versões', onClick: () => { state.turn++; load(); } }),
        status),
      grid),
    actions: [{ label: 'Fechar', kind: 'primary', value: null, autofocus: true }],
  });
  closed = true;
  repaintImpl({ keepTop: true });
}

// ── Lista ────────────────────────────────────────────────────────────────

/**
 * Marca (ou desmarca) como verificado: é o que você já olhou e decidiu não baixar agora. O que
 * está verificado some da tela e só volta pelo filtro "Verificados" ou "Todos".
 */
async function markSeen(refs, on = true) {
  const r = await api.tgs.seen(refs, on);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível marcar.'); return; }
  T.st = r.state;
  const set = new Set(refs);
  for (const ref of refs) T.checked.delete(ref);
  if (T.seen === 'all') { for (const x of T.results) if (set.has(x.ref)) x.seen = on; } else {
    // Saem da lista na hora, sem procurar tudo de novo
    const before = T.results.length;
    T.results = T.results.filter((x) => !set.has(x.ref));
    T.total = Math.max(0, T.total - (before - T.results.length));
  }
  repaintImpl({ keepTop: true });
  // A tela ficou curta: busca mais para completar
  if (T.results.length < Math.min(PAGE, T.total)) search({ keep: true });
}

/** Marca de uma vez tudo o que a busca e os filtros de agora mostram (depois de você confirmar). */
async function markSeenAll() {
  const on = T.seen !== 'only';
  const n = T.total.toLocaleString('pt-BR');
  const what = [T.q ? `a busca "${T.q}"` : '', T.format ? 'o formato escolhido' : '', T.source ? 'a fonte escolhida' : ''].filter(Boolean).join(', ');
  if (!(await confirmDialog({
    title: on ? `Marcar ${n} como verificados?` : `Voltar ${n} para "A verificar"?`,
    message: on ? `Tudo o que aparece agora (${what}) some da tela e só volta pelo filtro "Verificados". Nada é apagado e dá para desfazer.` : `Tudo o que aparece agora (${what || 'todos os verificados'}) volta para a lista normal.`,
    confirmLabel: on ? 'Marcar como verificados' : 'Voltar para a verificar',
  }))) return;
  const r = await api.tgs.seenQuery({ q: T.q, format: T.format, source: T.source, hideOwned: T.hideOwned }, on);
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível marcar.'); return; }
  T.st = r.state;
  T.checked.clear();
  toast('success', on ? `${r.changed.toLocaleString('pt-BR')} marcados como verificados.` : `${r.changed.toLocaleString('pt-BR')} voltaram para "A verificar".`);
  search();
}

/** O botão de um item: "já verifiquei" (ou "voltar para a verificar", quando ele já está verificado). */
const seenButton = (r, extra = {}) => button(extra.label || '', { size: 'small', kind: 'ghost', iconName: r.seen ? 'undo' : 'eye-off', title: r.seen ? 'Voltar para "A verificar"' : 'Já verifiquei: não vou baixar agora (some da tela)', onClick: () => markSeen(refsOf(r), !r.seen) });

const busyOf = (r) => (T.st?.downloads || []).find((d) => d.ref === r.ref && ['waiting', 'downloading', 'importing'].includes(d.state));
/** Já foi baixado nesta sessão (e ainda não foi tirado da lista de downloads). */
const doneOf = (r) => (T.st?.downloads || []).some((d) => d.ref === r.ref && d.state === 'done');
/** Por que o arquivo aparece como "No acervo": o nome parecido ou o tamanho idêntico. */
const ownedWhy = (o) => (o.bySize ? `Mesmo formato e mesmo tamanho, byte a byte, de "${o.title}"` : `Parece ser "${o.title}"`);
/** A etiqueta de um arquivo: baixando, já no acervo ou já baixado. */
const statusBadge = (r, busy) => (busy ? h('span.badge.signal', DL_STATE[busy.state])
  : r.owned ? h('span.badge.ok', { title: `${ownedWhy(r.owned)}, que já está no acervo` }, icon('check'), 'No acervo')
    : doneOf(r) ? h('span.badge.ok', { title: 'Você já baixou este arquivo' }, icon('download'), 'Baixado') : null);

function setChecked(r, on) {
  if (on) T.checked.add(r.ref); else T.checked.delete(r.ref);
  document.querySelector('.tgs-bulk')?.replaceWith(bulkBar());
}

/**
 * A ficha de um arquivo, para ver antes de baixar: a capa grande, o nome, a legenda inteira, de
 * onde veio e se já está no acervo. Ao abrir, confere se o arquivo ainda está na fonte.
 */
async function openDetails(r) {
  const coverHost = h('div.tgs-detail-cover', coverOf(r, covers.get(r.ref)));
  loadCover(r.ref).then((url) => { if (url && coverHost.isConnected) clear(coverHost, coverOf(r, url)); });
  const status = h('div.small.faint', 'Conferindo se o arquivo ainda está na fonte…');
  let gone = false;
  api.tgs.verify([r.ref]).then((v) => {
    gone = !!v?.gone?.includes(r.ref);
    if (status.isConnected) clear(status, gone ? h('span.badge.err', 'Apagado na fonte') : h('span.badge.ok', icon('check'), 'Está na fonte'));
    if (gone) { toast('info', 'Este arquivo foi apagado na fonte e saiu da busca.'); search({ keep: true }); }
  });
  const busy = busyOf(r);
  // A qualidade: o que já foi medido aparece na hora; senão, mede agora (é um arquivo só)
  const qHost = h('div.col', { style: { gap: '8px' } });
  const others = T.q ? versionsOf(r).filter((x) => x !== r) : [];
  const paintQ = (close) => {
    const q = qOf(r);
    const c = compressionOf(q);
    clear(qHost,
      h('div.label', 'Qualidade'),
      !q ? h('div.small.faint', asked.has(r.ref) ? 'Não deu para medir agora. Tente de novo daqui a pouco.' : 'Lendo o arquivo por dentro, sem baixar…')
        : q.kind !== 'pages' ? h('div.small.faint', qualityTip(q))
          : [kvTable([
            ['Páginas', q.pages ? `${q.exact ? '' : 'cerca de '}${q.pages.toLocaleString('pt-BR')}` : ''],
            ['Página', pxText(q) ? `${pxText(q)} px` : q.note === 'packed' ? 'compactada dentro do CBR: só aparece baixando' : ''],
            ['Detalhe real', q.px && !q.px.unknown ? (q.px.scale >= 1 ? 'o tamanho todo' : `uns ${realHeight(q)} px de altura (${Math.round(q.px.scale * 100)}%)`) : ''],
            ['Compressão', c ? c.text : ''],
            ['Por página', q.pageBytes ? formatBytes(q.pageBytes) : ''],
          ]), h('div.row', { style: { gap: '6px', flexWrap: 'wrap' } }, best.has(r.ref) ? bestBadge() : null, warningsOf(q).map(badgeOf))],
      h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } },
        q?.kind === 'pages' && q.note !== 'packed' ? button('Ver uma página', { size: 'small', iconName: 'image', title: 'Busca na fonte uma página do miolo, sem baixar o arquivo, e mede se ela foi ampliada ou regravada', onClick: () => close('sample') }) : null,
        others.length ? button(`Comparar com ${others.length === 1 ? 'a outra versão' : `as outras ${others.length} versões`}`, { size: 'small', iconName: 'image', title: 'Uma página de cada versão desta obra, com o mesmo trecho lado a lado', onClick: () => close('compare') }) : null));
  };
  const v = await modal({
    title: cleanName(r.name), iconName: COMIC.includes(r.ext) ? 'comic' : 'book', wide: true,
    body: (close) => { paintQ(close); if (!qOf(r)) loadQuality(r.ref).then(() => { if (qHost.isConnected) { paintQ(close); repaintQuality(); } }); return h('div.tgs-detail',
      coverHost,
      h('div.col', { style: { gap: '12px', minWidth: 0 } },
        h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } },
          h('span.badge.outline', (r.ext || '?').toUpperCase()),
          r.owned ? h('span.badge.ok', icon('check'), 'No acervo') : null,
          busy ? h('span.badge.signal', DL_STATE[busy.state]) : doneOf(r) ? h('span.badge.ok', icon('download'), 'Baixado') : null),
        kvTable([
          ['Arquivo', h('span', { style: { overflowWrap: 'anywhere' } }, r.name)],
          ['Fonte', r.copies?.length ? [...new Set([r.source, ...r.copies.map((c) => c.source)])].join(', ') : r.source],
          ['Tamanho', formatBytes(r.size)],
          ['Publicado', r.date ? `${new Date(r.date).toLocaleDateString('pt-BR')} · ${relativeTime(r.date)}` : ''],
          ['No acervo', r.owned ? ownedWhy(r.owned) : ''],
        ]),
        qHost,
        r.caption ? h('div.col', { style: { gap: '4px' } }, h('div.label', 'Legenda da mensagem'), h('div.tgs-caption', r.caption)) : null,
        status)); },
    actions: [
      { label: 'Fechar', value: null },
      { label: r.seen ? 'Voltar para a verificar' : 'Já verifiquei', iconName: r.seen ? 'undo' : 'eye-off', value: 'seen' },
      { label: 'Visualizar', iconName: 'book-open', value: 'view' },
      busy ? null : { label: 'Identificar…', iconName: 'edit', value: 'identify' },
      busy ? null : { label: 'Baixar', kind: 'primary', iconName: 'download', value: 'download', autofocus: true },
    ].filter(Boolean),
  });
  if (gone || !v) return;
  if (v === 'sample') await viewSample(r);
  else if (v === 'view') await viewFile(r);
  else if (v === 'compare') await compareVersions([r, ...others]);
  else if (v === 'seen') await markSeen(refsOf(r), !r.seen); else if (v === 'identify') await identify(r); else await download([{ ref: r.ref }]);
}

/**
 * Visualizar: abre o arquivo na tela de leitura, numa janela à parte, sem baixar para a lista nem
 * importar. O arquivo vai para uma pasta temporária e é apagado quando a janela fecha.
 */
async function viewFile(r) {
  const res = await api.preview.show('tgs', r.ref);
  if (res?.error) toast('error', res.error);
}

/** O cartão da grade: clicar na capa marca para baixar; clicar no título abre a ficha. */
function tile(r) {
  const busy = busyOf(r);
  const on = T.checked.has(r.ref);
  const toggle = (e) => {
    if (busy) { openDetails(r); return; }
    const now = !T.checked.has(r.ref);
    setChecked(r, now);
    const el = e.currentTarget;
    el.classList.toggle('checked', now);
    const ck = el.querySelector('.tile-ck');
    if (ck) { ck.classList.toggle('on', now); clear(ck, now ? icon('check') : null); }
  };
  return h(`article.book.tile.dl-tile.tgs-tile${on ? '.checked' : ''}${r.owned ? '.owned' : ''}${busy ? '.live' : ''}${r.seen ? '.seen' : ''}`, {
    dataset: { ref: r.ref }, tabindex: 0,
    title: busy ? 'Já está baixando: clique para ver' : 'Clique na capa para marcar; no título, para ver antes de baixar',
    onclick: toggle,
    onkeydown: (e) => { if (e.key === ' ') { e.preventDefault(); toggle(e); } else if (e.key === 'Enter') { e.preventDefault(); openDetails(r); } },
  },
  h('div.cover-wrap', { style: { position: 'relative' } },
    coverTile(r),
    h('span.cover-badge', (r.ext || '?').toUpperCase()),
    busy ? null : h(`span.ck.tile-ck${on ? '.on' : ''}`, { 'aria-hidden': 'true' }, on ? icon('check') : null),
    coverNote(r),
    h('button.tgs-seen-btn', { type: 'button', title: r.seen ? 'Voltar para "A verificar"' : 'Já verifiquei: não vou baixar agora (some da tela)', 'aria-label': r.seen ? 'Voltar para a verificar' : 'Já verifiquei', onclick: (e) => { e.stopPropagation(); markSeen(refsOf(r), !r.seen); } }, icon(r.seen ? 'undo' : 'eye-off')),
    h('div.dl-status', statusBadge(r, busy))),
  h('button.book-title.clamp-2.dl-title', { type: 'button', title: `${r.name}\nClique para ver antes de baixar`, onclick: (e) => { e.stopPropagation(); openDetails(r); } }, cleanName(r.name)),
  sourceLine(r),
  h('div.dl-meta', h('span.mono', formatBytes(r.size)), whenOf(r)),
  T.q ? qualityLine(r) : null,
  r.owned ? ownLine(r) : null);
}

/** O aviso da capa de um cartão (o texto entra quando a capa é pedida; com a capa na tela, some). */
function coverNote(r) {
  const note = covers.get(r.ref) ? null : coverNoteOf(r.ref);
  return h('span.tgs-cover-note', { dataset: { note: r.ref }, title: note ? note[1] : '', hidden: !note }, note ? note[0] : '');
}

/** Quando: a data do arquivo na fonte ou, na lista dos verificados, há quanto tempo foi marcado. */
const whenOf = (r) => (T.seen === 'only' && r.seenAt ? h('span', { title: 'Quando você marcou como verificado' }, `verificado ${relativeTime(r.seenAt)}`) : r.date ? h('span', relativeTime(r.date)) : null);

/** De onde o arquivo vem; com cópias iguais em outras fontes, diz em quantas está. */
function sourceLine(r) {
  const n = r.copies?.length || 0;
  if (!n) return h('div.book-sub.ellipsis', r.source);
  const all = [...new Set([r.source, ...r.copies.map((c) => c.source)])];
  return h('div.book-sub.ellipsis', { title: `O mesmo arquivo (mesmo formato e mesmo tamanho, byte a byte) está em: ${all.join(', ')}` }, `${n + 1} cópias iguais · ${r.source}`);
}

function row(r) {
  const busy = busyOf(r);
  return h(`div.dl-row${r.seen ? '.tgs-seen-row' : ''}`, { dataset: { ref: r.ref } },
    h('input.check', { type: 'checkbox', checked: T.checked.has(r.ref), 'aria-label': `Marcar ${r.name}`, onchange: (e) => setChecked(r, e.target.checked) }),
    h('button.tgs-open', { type: 'button', title: 'Ver antes de baixar', onclick: () => openDetails(r) }, coverBox(r)),
    h('span.badge.outline', { style: { flex: 'none', minWidth: '44px', justifyContent: 'center' } }, (r.ext || '?').toUpperCase()),
    h('div.grow.col', { style: { gap: '3px', minWidth: 0 } },
      h('div.row', { style: { gap: '8px' } }, h('button.tgs-name.ellipsis', { type: 'button', title: `${r.name}\nClique para ver antes de baixar`, onclick: () => openDetails(r) }, r.name),
        busy ? null : statusBadge(r, null)),
      h('div.small.faint.ellipsis', { title: r.caption || '' }, [r.copies?.length ? `${r.copies.length + 1} cópias iguais · ${r.source}` : r.source, formatBytes(r.size), T.seen === 'only' && r.seenAt ? `verificado ${relativeTime(r.seenAt)}` : r.date ? relativeTime(r.date) : '', r.caption ? r.caption.replace(/\s+/g, ' ').slice(0, 140) : ''].filter(Boolean).join(' · ')),
      T.q ? qualityLine(r) : null,
      r.owned ? ownLine(r) : null),
    busy ? h('div.row', { style: { gap: '6px', flex: 'none' } }, h('span.badge.signal', DL_STATE[busy.state]), seenButton(r))
      : h('div.row', { style: { gap: '6px', flex: 'none' } },
        seenButton(r),
        button('', { size: 'small', kind: 'ghost', iconName: 'book-open', title: `Visualizar: abre o arquivo para ler (${formatBytes(r.size)}) e apaga do computador quando a janela fechar`, onClick: () => viewFile(r) }),
        button('Identificar…', { size: 'small', iconName: 'edit', title: 'Corrigir título, autor, série, número e tipo antes de baixar', onClick: () => identify(r) }),
        busyButton('Baixar', { size: 'small', kind: 'primary', iconName: 'download', busyLabel: '' }, () => download([{ ref: r.ref }]))));
}

/** Os marcados e as cópias iguais de cada um (verificar um arquivo vale para as cópias dele). */
const checkedRefs = () => T.results.filter((x) => T.checked.has(x.ref)).flatMap(refsOf);

function bulkBar() {
  const el = h('div.tgs-bulk');
  if (!T.checked.size) return el;
  el.append(h('div.row', { style: { gap: '10px', padding: '8px 2px' } },
    h('span.count-label', `${plural(T.checked.size, 'marcado', 'marcados')}`),
    busyButton(`Baixar ${T.checked.size}`, { size: 'small', kind: 'primary', iconName: 'download', busyLabel: 'Pondo na fila…' }, () => download([...T.checked].map((ref) => ({ ref })))),
    T.q && T.checked.size >= 2 ? button(`Comparar qualidade (${Math.min(8, T.checked.size)})`, { size: 'small', iconName: 'image', title: 'Busca uma página de cada arquivo marcado e mostra o mesmo trecho lado a lado, com as medidas de cada um', onClick: () => compareVersions(T.results.filter((x) => T.checked.has(x.ref))) }) : null,
    T.seen === 'only' ? busyButton(`Voltar ${T.checked.size} para a verificar`, { size: 'small', iconName: 'undo', busyLabel: 'Marcando…' }, () => markSeen(checkedRefs(), false))
      : busyButton(`Já verifiquei ${T.checked.size}`, { size: 'small', iconName: 'eye-off', busyLabel: 'Marcando…', title: 'Marca como verificados: somem da tela e só voltam pelo filtro' }, () => markSeen(checkedRefs(), true)),
    button('Desmarcar', { size: 'small', kind: 'ghost', onClick: () => { T.checked.clear(); repaintImpl({ keepTop: true }); } })));
  return el;
}

export function tgSourcesView() {
  if (!T.loaded) { loadState().then(() => search()); return { body: h('div.page', h('div.empty-line', icon('loader'), 'Abrindo as fontes…')) }; }
  const st = T.st || {};
  if (S.tg?.state !== 'ready' && st.folderId == null) return { body: h('div.page', emptyState('wifi-off', 'Sem conexão com o Telegram', 'As fontes são canais e grupos da sua conta. Conecte o Admin ao Telegram para escolher a pasta.', button('Abrir o Diagnóstico', { iconName: 'stethoscope', onClick: () => go('diagnostics') }))) };
  if (st.folderId == null) return { body: h('div.page', folderPicker()) };

  const input = h('input.input', { type: 'search', placeholder: 'Buscar nos arquivos das fontes', value: T.q, 'aria-label': 'Buscar nas fontes do Telegram' });
  input.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => setQuery(input.value), 350); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(typing); setQuery(input.value); } else if (e.key === 'Escape' && input.value) { input.value = ''; clearTimeout(typing); setQuery(''); } });
  const sources = st.sources || [];
  const off = sources.filter((s) => s.state === 'gone').length;
  const actions = [
    h('div.input-wrap.search.dl-search.tgs-search', icon('search'), input),
    busyButton('', { size: 'small', kind: 'ghost', iconName: 'refresh', title: 'Ler o que chegou de novo nas fontes', disabled: !!st.syncing }, async () => { const r = await api.tgs.refresh(); if (r?.error) toast('error', r.error); else if (r?.ok) T.st = r; }),
    button(`Fontes (${liveSources().length})`, { size: 'small', iconName: 'send', title: off ? `${plural(off, 'fonte está', 'fontes estão')} fora do ar` : 'Ver as fontes, ligar e desligar', onClick: sourcesDialog }),
  ];

  const live = liveSources();
  const srcSelect = h('select.input', { 'aria-label': 'Fonte', style: { width: 'auto', maxWidth: '260px' }, onchange: (e) => { T.source = e.target.value; search(); } },
    h('option', { value: '' }, `Todas as fontes (${live.length})`), live.map((s) => h('option', { value: s.key, selected: T.source === s.key }, `${s.title} (${s.count})`)));
  // Nos verificados há uma ordem a mais: do último que você marcou para trás
  const sorts = T.seen === 'only' ? [['seen', 'Verificados por último'], ...SORTS] : SORTS;
  const sortSelect = h('select.input', { 'aria-label': 'Ordem', style: { width: 'auto' }, onchange: (e) => { T.sort = e.target.value; search(); } }, sorts.map(([v, label]) => h('option', { value: v, selected: T.sort === v }, label)));
  const hide = h('label.row.small.dl-hide', { title: 'Esconde o que já está no acervo' },
    h('input.check', { type: 'checkbox', checked: T.hideOwned, onchange: (e) => { T.hideOwned = e.target.checked; search(); } }), 'Ocultar os que já tenho');
  const targetSeg = h('div.segmented', { title: 'Para onde vai o que você baixar' }, TARGETS.map(([k, label, tip]) => h(`button${target() === k ? '.active' : ''}`, { type: 'button', title: tip, disabled: k !== 'desktop' && !zimaReady(), onclick: async () => { const r = await api.settings.set({ dlTarget: k }); if (!r?.error) { S.settings = r.settings; repaintImpl({ keepTop: true }); } } }, label)));

  const setMode = (m) => { T.mode = m; try { localStorage.setItem('alexandria-admin-fontes-modo', m); } catch { /* sem armazenamento: vale só agora */ } repaintImpl({ keepTop: true }); };
  const modeSeg = h('div.segmented', { title: 'Como ver os arquivos' },
    h(`button${T.mode === 'grid' ? '.active' : ''}`, { type: 'button', title: 'Grade de capas', 'aria-label': 'Grade de capas', onclick: () => setMode('grid') }, icon('grid')),
    h(`button${T.mode === 'list' ? '.active' : ''}`, { type: 'button', title: 'Lista', 'aria-label': 'Lista', onclick: () => setMode('list') }, icon('list')));
  const list = T.results;
  const body = h('div.page',
    st.error ? banner('warn', 'As fontes não puderam ser lidas', st.error) : null,
    off ? banner('info', `${plural(off, 'fonte fora do ar', 'fontes fora do ar')}`, 'Os arquivos delas saíram da busca. Veja em Fontes.', button('Ver as fontes', { size: 'small', onClick: sourcesDialog })) : null,
    syncStrip(),
    pauseStrip(),
    downloadsStrip(),
    h('div.page-head', { style: { flexWrap: 'wrap', gap: '10px' } },
      h('div.segmented', FORMATS.map(([v, label]) => h(`button${T.format === v ? '.active' : ''}`, { type: 'button', onclick: () => { T.format = v; search(); } }, label))),
      srcSelect, sortSelect, modeSeg, hide, h('span.spacer'), h('span.count-label', 'baixar para'), targetSeg),
    h('div.row', { style: { gap: '10px', flexWrap: 'wrap' } },
      h('div.segmented', { title: 'O que você já verificou fica escondido até você pedir' }, [['hide', 'A verificar'], ['only', `Verificados (${(st.seen || 0).toLocaleString('pt-BR')})`], ['all', 'Todos']].map(([k, label]) =>
        h(`button${T.seen === k ? '.active' : ''}`, { type: 'button', onclick: () => { setSeenView(k); T.checked.clear(); search(); } }, label))),
      // Marcar tudo de uma vez só vale com uma busca ou um filtro: sem eles seria o acervo inteiro das fontes
      T.seen !== 'all' && T.total > 0 && (T.q || T.format || T.source)
        ? button(T.seen === 'only' ? `Voltar ${T.total === 1 ? 'o' : `os ${T.total.toLocaleString('pt-BR')}`} desta busca para a verificar` : `Já verifiquei ${T.total === 1 ? 'o' : `os ${T.total.toLocaleString('pt-BR')}`} desta busca`, { size: 'small', kind: 'ghost', iconName: T.seen === 'only' ? 'undo' : 'eye-off', title: 'Vale para tudo o que a busca e os filtros de agora mostram, não só para a página que está na tela', onClick: markSeenAll })
        : null,
      T.loading && list.length ? h('span.count-label.tgs-wait', { role: 'status' }, icon('loader', 'spin'), T.hideOwned ? 'Conferindo as fontes com o acervo…' : 'Procurando…') : null),
    bulkBar(),
    h(`div.panel.pad${T.loading && list.length ? '.tgs-stale' : ''}`,
      !live.length ? h('div.empty-line', icon('send'), sources.length ? 'Nenhuma fonte ligada e no ar. Veja em Fontes.' : 'A pasta não tem canais nem grupos. Ponha as fontes nela pelo Telegram e atualize.')
        : T.loading && !list.length ? h('div.empty-line', icon('loader'), 'Procurando…')
          : !list.length ? h('div.empty-line', icon('search'), T.q || T.format || T.source || T.hideOwned ? 'Nada encontrado com essa busca e esses filtros.' : st.syncing ? 'As fontes ainda estão sendo lidas. Os arquivos aparecem aqui conforme entram no índice.' : 'Nenhum arquivo de HQ, livro ou revista nas fontes.')
            : (() => { const el = T.mode === 'grid' ? h('div.book-grid.tiles.dl-grid', list.map(tile)) : h('div.dl-list', list.map(row)); setTimeout(() => { if (el.isConnected) { watchCovers(el); watchQuality(el); watchOwned(el); } }, 0); return el; })()),
    list.length < T.total ? h('div.row', { style: { justifyContent: 'center' } }, busyButton(`Mostrar mais (${(T.total - list.length).toLocaleString('pt-BR')} restantes)`, { busyLabel: 'Carregando…' }, () => search({ more: true }))) : null);
  return {
    actions,
    chips: [h('span.count-label', `${T.total.toLocaleString('pt-BR')} de ${(st.total || 0).toLocaleString('pt-BR')} arquivos${T.seen === 'hide' && st.seen ? ` · ${st.seen.toLocaleString('pt-BR')} ${st.seen === 1 ? 'verificado escondido' : 'verificados escondidos'}` : ''} · pasta "${st.folderTitle || '—'}"`)],
    body,
  };
}
