// Estado da interface do Admin, compartilhado pelas telas.
import { h, icon } from './shared/ui.js';
import { installActionGate } from './shared/action-gate.js';
import { gateApi } from './shared/gate-core.js';

// Trava de ações: enquanto uma gravação que você pediu acontece, a tela não deixa repetir nem
// sair no meio (shared/gate-core.js). No Electron, quem pergunta antes de fechar é o processo
// principal — a página só avisa quando está ocupada.
const gate = installActionGate({ confirmUnload: false, onBusy: (busy) => window.api.gateBusy?.(busy) });

/**
 * As gravações que passam pela trava, com o nome que aparece na espera. Ficam de fora: leituras;
 * a gravação de um campo da ficha ao sair dele; o que abre uma janela do sistema (escolher
 * arquivo); e o que já tem a própria espera com "Parar" (enviar a importação, o Claude).
 */
const GATED = {
  'work.remove': 'Apagando do catálogo e do canal',
  'work.bulk': 'Aplicando as alterações',
  'work.distinct': 'Guardando a escolha',
  'work.retry': 'Colocando na fila de envio',
  'work.makePrimary': 'Trocando o arquivo principal',
  'work.removeAlternate': 'Tirando o formato',
  'work.setCover': (id, source) => (source?.kind === 'remove' ? 'Tirando a capa' : source?.kind === 'pick' || source?.kind === 'url' ? 'Trocando a capa' : null),
  // Linha a linha, clicadas em sequência: só o botão usado fica ocupado (a tela não espera)
  'importer.resolve': { label: 'Aplicando a escolha', light: true },
  'importer.resolveMany': 'Aplicando as escolhas',
  'importer.retry': { label: 'Lendo de novo', light: true },
  'importer.remove': { label: 'Tirando da lista', light: true },
  'importer.clear': 'Descartando a importação',
  'importer.bulk': 'Aplicando as alterações',
  'importer.setCover': (id, source) => (source?.kind === 'remove' ? 'Tirando a capa' : source?.kind === 'pick' || source?.kind === 'url' ? 'Trocando a capa' : null),
  'catalog.resolveConflict': 'Aplicando a escolha no catálogo',
  'catalog.publish': 'Publicando o catálogo',
  'queue.retryAll': 'Recolocando os envios na fila',
  'queue.clearFinished': 'Limpando os concluídos',
  'review.apply': 'Aplicando o lote',
  'review.discard': 'Descartando o lote',
  'dl.grab': (guids) => (Array.isArray(guids) && guids.length > 1 ? `Mandando ${guids.length} livros para o Transmission` : 'Mandando para o Transmission'),
  'dl.remove': 'Excluindo do servidor',
  'dl.reimport': { label: 'Colocando na importação', light: true },
  'dl.setTarget': { label: 'Mudando o destino', light: true },
  'dl.forget': { label: 'Tirando da lista', light: true },
};

// ?lento no endereço ou localStorage "alexandria-lento": atrasa só as gravações travadas, para conferir a trava
const slowMs = Number(new URLSearchParams(location.search).get('lento') || localStorage.getItem('alexandria-lento') || 0) || 0;
export const api = gateApi(gate, window.api, GATED, { slowMs });

/**
 * A ficha (o painel da direita do Acervo e da Importar) pode ser ocultada, para a lista ocupar a
 * janela inteira. A escolha fica guardada neste computador. Clicar numa obra abre a ficha de novo.
 */
export function setPanelHidden(hidden) {
  S.panelHidden = !!hidden;
  try { localStorage.setItem('admin-ficha-oculta', hidden ? '1' : '0'); } catch { /* vale só nesta sessão */ }
}

export const S = {
  panelHidden: (() => { try { return localStorage.getItem('admin-ficha-oculta') === '1'; } catch { return false; } })(),
  info: null,
  settings: null,
  tg: null,
  catalog: null,
  catStatus: { state: 'idle' },
  jobs: [],
  queueSummary: { active: 0, errors: 0 },
  view: { name: 'library', params: {} },
  imp: null,            // importação em andamento (estado vindo do processo principal)
  impProgress: null,
  impSelected: null,    // obra da importação aberta no editor
  impChecked: new Set(),
  selected: null,       // obra do acervo na ficha
  checked: new Set(),   // obras do acervo marcadas
  query: '',
  filters: { kind: '', status: '' },
  busy: null,
  downloads: [],        // o que o Admin baixou e ainda acompanha (Transmission)
  dlStatus: null,       // Transmission ligado? espaço livre, o que está configurado
  dlSources: {},        // fontes diretas com chave (capybara, amigos)
  dlZima: null,         // a biblioteca do Zima: achada? ligada? quantas entregas esperando
  search: null,         // estado da tela Buscar livros (search-view.js)
};

let navigateImpl = () => {};
export function setNavigate(fn) { navigateImpl = fn; }
/** Troca de tela. */
export function go(name, params = {}) { return navigateImpl(name, params); }

export const works = () => S.catalog?.works || [];
export const workById = (id) => works().find((w) => w.id === id) || null;
export const imageUrl = (ref) => (ref ? `${S.info.imageBase}${ref.messageId}` : null);
/** Endereço de um arquivo do computador (capas preparadas na importação). */
export const fileUrl = (p) => (p ? `file:///${String(p).replace(/\\/g, '/').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')}` : null);

/** Uma imagem do computador escolhida (ou arrastada) para ser a capa: como mostrar e o caminho dela no disco. */
export const imageChoice = (file) => { const url = URL.createObjectURL(file); return { url, name: file.name, ref: window.api.filePath(file), release: () => URL.revokeObjectURL(url) }; };

/** O seletor de arquivos do sistema, só para imagens. Devolve { url, name, ref, release() }, ou null. */
export function pickImageFile() {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/bmp', style: { display: 'none' } });
    const done = (file) => { input.remove(); resolve(file ? imageChoice(file) : null); };
    input.addEventListener('change', () => done(input.files?.[0] || null));
    input.addEventListener('cancel', () => done(null));
    document.body.append(input);
    input.click();
  });
}

const ACTIVE = ['waiting', 'packing', 'uploading'];
export const isActiveJob = (j) => ACTIVE.includes(j.stage);

// Envios por obra. Com milhares de envios e milhares de obras, procurar na lista inteira a cada
// capa do Acervo custava dezenas de milhões de comparações por redesenho: o índice é refeito só
// quando a fila muda (jobsChanged) e alguém pergunta.
let jobIndex = null;
/** A fila mudou (um envio entrou, saiu ou mudou de etapa): o índice é refeito na próxima consulta. */
export function jobsChanged() { jobIndex = null; }

/** Último envio de uma obra (ativo, com erro ou concluído). */
export function jobForWork(workId) {
  if (!jobIndex) {
    jobIndex = new Map();
    for (const j of S.jobs) {
      const id = j.target?.workId;
      if (!id || j.stage === 'canceled') continue;
      const cur = jobIndex.get(id) || { active: null, problem: null };
      if (isActiveJob(j)) cur.active = j; else if (j.stage === 'error' || j.stage === 'interrupted') cur.problem = j;
      jobIndex.set(id, cur);
    }
  }
  const e = jobIndex.get(workId);
  return e ? e.active || e.problem : null;
}

export const STAGE_LABEL = { waiting: 'Na fila', packing: 'Juntando páginas', uploading: 'Enviando', done: 'Publicado', error: 'Falhou', canceled: 'Cancelado', interrupted: 'Interrompido' };

/** Situação de uma obra do acervo: badge para listas e fichas. */
export function workStatus(w) {
  const j = jobForWork(w.id);
  if (j && isActiveJob(j)) return h('span.badge.signal', icon('cloud-upload'), j.stage === 'waiting' ? 'na fila' : `${j.percent || 0}%`);
  if (j && ['error', 'interrupted'].includes(j.stage)) return h('span.badge.err', icon('alert'), j.stage === 'interrupted' ? 'interrompido' : 'falhou');
  if (!w.file) return h('span.badge.warn', 'sem arquivo');
  return h('span.badge.ok', 'no canal');
}

export function filesFromDrop(e) {
  return [...(e.dataTransfer?.files || [])].map((f) => api.filePath(f)).filter(Boolean);
}

/** Limite do Telegram por arquivo: 4 GB com Premium, 2 GB na conta comum (o processo principal confere de novo). */
export const isPremium = () => !!S.tg?.user?.premium;
export const fileLimit = () => (isPremium() ? 4000 : 2000) * 1024 * 1024;
export const limitLabel = () => (isPremium() ? '4 GB por arquivo (Premium)' : '2 GB por arquivo');

export const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };
export { LANGS, SOURCE_LABEL } from './shared/meta-form.js';
