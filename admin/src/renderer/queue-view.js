// Fila de envio: cada obra com as etapas, progresso, velocidade e tempo restante.
import { h, clear, icon, button, emptyState, remaining } from './shared/ui.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { S, api, go, STAGE_LABEL, isActiveJob, workById } from './state.js';
import { pickFiles } from './import-view.js';

const RUNNING = ['packing', 'uploading'];
const ORDER = { waiting: 0, packing: 1, uploading: 2, done: 3 };

/** Texto do andamento de um envio. */
export function jobDetail(job) {
  if (job.pauseUntil > Date.now()) return `O Telegram pediu uma pausa por excesso de envios: volta sozinho em ${remaining(job.pauseUntil)}`;
  if (job.stage === 'uploading') {
    return [job.size ? `${formatBytes((job.percent / 100) * job.size)} de ${formatBytes(job.size)}` : '', job.speed ? `${formatBytes(job.speed)}/s` : '', job.eta ? `faltam ${formatEta(job.eta)}` : ''].filter(Boolean).join(' · ') || job.detail || '';
  }
  return job.error || job.detail || '';
}

function jobEl(job) {
  const active = RUNNING.includes(job.stage);
  const iconName = { done: 'check', error: 'alert', canceled: 'x', interrupted: 'history', waiting: 'clock', packing: 'file-zip' }[job.stage] || 'cloud-upload';
  const detail = jobDetail(job);
  const steps = [...(job.kind === 'pack' ? [['packing', 'Juntar páginas']] : []), ['uploading', 'Enviar'], ['done', 'Publicado']];
  const stages = h('div.stages', steps.map(([k, label]) => {
    const cur = ORDER[job.stage] ?? -1;
    const state = job.stage === 'done' || cur > ORDER[k] ? 'ok' : job.stage === k ? 'on' : '';
    return h(`span.st${state ? `.${state}` : ''}`, state === 'ok' ? icon('check') : null, label);
  }));
  const work = workById(job.target?.workId);
  const actions = h('div.row', { style: { gap: '4px' } },
    active || job.stage === 'waiting' ? button('Cancelar', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => api.queue.cancel(job.id) }) : null,
    ['error', 'canceled', 'interrupted'].includes(job.stage) ? button(job.stage === 'interrupted' ? 'Retomar' : 'Tentar de novo', { size: 'small', iconName: 'refresh', onClick: () => api.queue.retry(job.id) }) : null,
    work ? button('', { size: 'small', kind: 'ghost', iconName: 'book', title: 'Ver a obra no acervo', onClick: () => { S.selected = work.id; go('library'); } }) : null,
    !active ? button('', { size: 'small', kind: 'ghost', iconName: 'trash', title: 'Tirar da lista', onClick: () => api.queue.remove(job.id) }) : null);
  return h(`div.job${active ? '.active' : ''}${job.stage === 'done' ? '.done' : ''}${job.stage === 'error' ? '.error' : ''}`, { dataset: { id: job.id, stage: job.stage } },
    h('div.ji', icon(iconName, job.stage === 'packing' ? 'spin' : '')),
    h('div', { style: { minWidth: 0 } },
      h('div.row', h('div.name.ellipsis.grow', job.label), h(`span.badge.${job.stage === 'done' ? 'ok' : job.stage === 'error' ? 'err' : active ? 'signal' : 'outline'}`, STAGE_LABEL[job.stage] || job.stage)),
      h('div.detail.ellipsis', { title: `${job.file}\n${detail}` }, `${job.name}${job.size ? ` · ${formatBytes(job.size)}` : ''}${detail ? ` — ${detail}` : ''}`),
      active ? h('div.progress.signal', h('div', { style: { width: `${job.percent || 0}%` } })) : null,
      job.stage !== 'waiting' ? stages : null),
    actions);
}

/** Mesma etapa: só o progresso e o texto mudam. */
function patchJob(el, job) {
  const bar = el.querySelector('.progress > div');
  if (bar) bar.style.width = `${job.percent || 0}%`;
  const det = el.querySelector('.detail');
  if (det) {
    const detail = jobDetail(job);
    det.textContent = `${job.name}${job.size ? ` · ${formatBytes(job.size)}` : ''}${detail ? ` — ${detail}` : ''}`;
    det.title = `${job.file}\n${detail}`;
  }
}

export function queueView() {
  const list = h('div.jobs');
  const head = h('div.page-head');
  const render = () => {
    // Em andamento e na fila: na ordem em que vão ser enviados; os terminados: os mais recentes primeiro
    const order = (j) => (RUNNING.includes(j.stage) ? 0 : j.stage === 'waiting' ? 1 : ['error', 'interrupted'].includes(j.stage) ? 2 : 3);
    const pos = new Map(S.jobs.map((j, i) => [j.id, i]));
    const jobs = [...S.jobs].sort((a, b) => order(a) - order(b) || (order(a) < 2 ? pos.get(a.id) - pos.get(b.id) : (b.updatedAt || 0) - (a.updatedAt || 0)));
    if (!jobs.length) {
      clear(list, emptyState('cloud-upload', 'Nada na fila', 'As obras entram aqui quando você as envia na tela Importar. Enquanto enviam, dá para importar as próximas.',
        button('Importar', { kind: 'primary', iconName: 'file-in', onClick: pickFiles })));
      return;
    }
    const done = jobs.filter((j) => j.stage === 'done');
    const rest = jobs.filter((j) => j.stage !== 'done');
    clear(list, rest.slice(0, 300).map(jobEl), rest.length > 300 ? h('div.small.faint', `… e mais ${rest.length - 300} na fila`) : null,
      done.length ? h('details.done-group', h('summary', icon('check'), ` ${plural(done.length, 'obra publicada', 'obras publicadas')}`), done.slice(0, 200).map(jobEl)) : null);
  };
  const renderHead = () => {
    const active = S.jobs.filter(isActiveJob).length;
    clear(head,
      h('span.count-label', active && S.queueSummary.paused ? `${plural(active, 'obra', 'obras')} · aguardando a conexão com o canal` : active ? `${plural(active, 'obra', 'obras')} · uma de cada vez` : 'nada em andamento'),
      h('span.spacer'),
      S.jobs.some((j) => ['error', 'interrupted'].includes(j.stage)) ? button('Tentar todos de novo', { iconName: 'refresh', onClick: () => api.queue.retryAll() }) : null,
      S.jobs.some((j) => ['done', 'canceled'].includes(j.stage)) ? button('Limpar concluídos', { kind: 'ghost', iconName: 'check', onClick: () => api.queue.clearFinished() }) : null);
  };
  // Durante um envio grande entram e terminam vários envios por segundo: a lista é redesenhada
  // no máximo 3 vezes por segundo, em vez de inteira a cada um
  let timer = null;
  const renderSoon = () => { if (timer) return; timer = setTimeout(() => { timer = null; if (root.isConnected) { render(); renderHead(); } }, 300); };
  render();
  renderHead();
  // Envio em pausa pedida pelo Telegram: o tempo que falta desce a cada segundo
  const tick = setInterval(() => {
    if (!root.isConnected) { if (shownOnce) clearInterval(tick); return; }
    shownOnce = true;
    const paused = S.jobs.find((j) => j.pauseUntil > Date.now());
    const el = paused && list.querySelector(`[data-id="${paused.id}"]`);
    if (el) patchJob(el, paused);
  }, 1000);
  let shownOnce = false;
  const root = h('div.page', head,
    h('p.small.muted', 'As capas vão para o canal na hora do envio; os arquivos, um de cada vez, nesta fila. Pastas de imagens viram CBZ antes. Fechar o app interrompe o envio atual — dá para retomar depois.'),
    h('div.panel.pad', list));
  return {
    el: root,
    refresh: renderSoon,
    updateJob: (job) => {
      const el = list.querySelector(`[data-id="${job.id}"]`);
      // Só o progresso mudou: troca o texto e a barra, sem mexer no resto
      if (el && job.stage !== 'done' && el.dataset.stage === job.stage) { patchJob(el, job); return; }
      if (el && job.stage !== 'done') el.replaceWith(jobEl(job)); else renderSoon();
      renderHead();
    },
  };
}
