// Estado da interface do Admin, compartilhado pelas telas.
import { h, icon, colorFor } from './shared/ui.js';

export const api = window.api;

export const S = {
  info: null,
  settings: null,
  tg: null,
  catalog: null,
  catStatus: { state: 'idle' },
  jobs: [],
  queueSummary: { active: 0, errors: 0 },
  view: { name: 'courses', params: {} },
  draft: null, // importação em andamento
  importProgress: null,
  claudeLog: [],
};

let navigateImpl = () => {};
export function setNavigate(fn) { navigateImpl = fn; }
/** Troca de tela. */
export function go(name, params = {}) { return navigateImpl(name, params); }

export const imageUrl = (ref) => (ref ? `${S.info.imageBase}${ref.messageId}` : null);
export const fileUrl = (path) => `file:///${String(path).replace(/\\/g, '/').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')}`;

/** Capa do curso (ou um bloco com as iniciais na cor do título). */
export function coverEl(course, { size = '' } = {}) {
  if (course?.cover) {
    const img = h('img', { src: imageUrl(course.cover), alt: '', loading: 'lazy', draggable: false });
    img.addEventListener('error', () => img.replaceWith(fallbackCover(course, size)));
    return img;
  }
  return fallbackCover(course, size);
}

export function fallbackCover(course, size = '') {
  const t = course?.title || '?';
  return h(`div.cover-fallback${size ? `.${size}` : ''}`, { style: { background: colorFor(t) } }, h('span', t));
}

const ACTIVE = ['waiting', 'analyzing', 'converting', 'packing', 'uploading'];
export const isActiveJob = (j) => ACTIVE.includes(j.stage);

/** Envios de um curso: { active, errors, done, total, percent } (para a lista e o editor). */
export function courseJobs(courseId) {
  const list = S.jobs.filter((j) => j.target?.courseId === courseId);
  const active = list.filter(isActiveJob);
  const errors = list.filter((j) => ['error', 'interrupted'].includes(j.stage));
  // Progresso do lote: os que estão na fila + os que já terminaram desde que o lote começou,
  // pesados pelo tamanho. (Só a média dos ativos fazia a barra voltar quando um arquivo terminava.)
  const since = Math.min(...active.map((j) => j.createdAt || 0));
  const batch = active.length ? list.filter((j) => isActiveJob(j) || (j.stage === 'done' && (j.finishedAt || 0) >= since)) : [];
  const weight = (j) => Math.max(1, j.size || 0);
  const total = batch.reduce((n, j) => n + weight(j), 0);
  const percent = total ? Math.min(100, Math.round(batch.reduce((n, j) => n + weight(j) * (j.stage === 'done' ? 1 : (j.overall || 0)), 0) / total * 100)) : 0;
  return { active: active.length, errors: errors.length, list, percent, current: active.find((j) => j.stage !== 'waiting') || null };
}

/** Último envio de um item de aula (ativo, com erro ou concluído). */
export function jobForItem(itemId) {
  const list = S.jobs.filter((j) => j.target?.itemId === itemId && j.stage !== 'canceled');
  return list.filter(isActiveJob).pop() || list.filter((j) => j.stage === 'error' || j.stage === 'interrupted').pop() || null;
}

export const STAGE_LABEL = {
  waiting: 'Na fila', analyzing: 'Analisando', converting: 'Convertendo', packing: 'Compactando', uploading: 'Enviando', done: 'Concluído', error: 'Falhou', canceled: 'Cancelado', interrupted: 'Interrompido',
};

export function filesFromDrop(e) {
  return [...(e.dataTransfer?.files || [])].map((f) => api.filePath(f)).filter(Boolean);
}

export function iconLabel(name, text) { return h('span.row', { style: { gap: '6px' } }, icon(name), text); }
