// Estado da interface do Admin, compartilhado pelas telas.
import { h, icon } from './shared/ui.js';

export const api = window.api;

export const S = {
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
  claudeLog: [],
  selected: null,       // obra do acervo na ficha
  checked: new Set(),   // obras do acervo marcadas
  query: '',
  filters: { kind: '', status: '' },
  busy: null,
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

const ACTIVE = ['waiting', 'packing', 'uploading'];
export const isActiveJob = (j) => ACTIVE.includes(j.stage);

/** Último envio de uma obra (ativo, com erro ou concluído). */
export function jobForWork(workId) {
  const list = S.jobs.filter((j) => j.target?.workId === workId && j.stage !== 'canceled');
  return list.filter(isActiveJob).pop() || list.filter((j) => j.stage === 'error' || j.stage === 'interrupted').pop() || null;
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

export const LANGS = [['pt', 'Português'], ['en', 'Inglês'], ['es', 'Espanhol'], ['fr', 'Francês'], ['it', 'Italiano'], ['de', 'Alemão'], ['ja', 'Japonês']];
export const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };
export const SOURCE_LABEL = { file: 'do arquivo', filename: 'do nome do arquivo', comicinfo: 'do ComicInfo.xml', googlebooks: 'do Google Books', openlibrary: 'da Open Library', claude: 'do Claude', manual: 'editado por você', catalog: 'das outras edições da série' };
