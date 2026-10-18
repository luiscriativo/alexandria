// Fila de envio: cada arquivo com as etapas, progresso, velocidade e tempo restante.
import { h, clear, icon, button, emptyState } from './shared/ui.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { S, api, go, STAGE_LABEL, isActiveJob } from './state.js';
import { pickAndImport } from './import-view.js';
import { kindChip } from './structure.js';

const STAGES = {
  video: [['analyzing', 'Analisar'], ['converting', 'Converter'], ['uploading', 'Enviar'], ['done', 'Publicado']],
  bundle: [['packing', 'Compactar'], ['uploading', 'Enviar'], ['done', 'Publicado']],
  file: [['uploading', 'Enviar'], ['done', 'Publicado']],
};
const ORDER = { waiting: 0, analyzing: 1, converting: 2, packing: 2, uploading: 3, done: 4 };
const RUNNING = ['analyzing', 'converting', 'packing', 'uploading'];

/** Texto do andamento de um envio. */
export function jobDetail(job) {
  if (job.stage === 'uploading') {
    return [job.uploadSize ? `${formatBytes((job.percent / 100) * job.uploadSize)} de ${formatBytes(job.uploadSize)}` : '', job.speed ? `${formatBytes(job.speed)}/s` : '', job.eta ? `faltam ${formatEta(job.eta)}` : ''].filter(Boolean).join(' · ') || job.detail || '';
  }
  if (job.stage === 'converting') {
    return [job.detail, job.speedX ? `${job.speedX.toLocaleString('pt-BR')}x a velocidade normal` : '', job.projectedBytes ? `tamanho previsto ${formatBytes(job.projectedBytes)}` : '', job.eta ? `faltam ${formatEta(job.eta)}` : ''].filter(Boolean).join(' · ');
  }
  return job.error || job.detail || '';
}

function jobEl(job) {
  const active = RUNNING.includes(job.stage);
  const iconName = { done: 'check', error: 'alert', canceled: 'x', interrupted: 'history', waiting: 'clock' }[job.stage] || (job.stage === 'uploading' ? 'cloud-upload' : job.stage === 'converting' ? 'refresh' : 'loader');
  const detail = jobDetail(job);
  const kind = job.kind === 'video' ? 'video' : job.kind === 'bundle' ? 'file' : (/\.pdf$/i.test(job.name) ? 'pdf' : /\.(mp3|m4a|aac|ogg|opus|wav|flac|wma)$/i.test(job.name) ? 'audio' : /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(job.name) ? 'image' : 'file');
  const steps = (STAGES[job.kind] || STAGES.file).filter(([k]) => k !== 'converting' || !job.plan || job.plan.mode !== 'ok');
  const stages = h('div.stages', steps.map(([k, label]) => {
    const cur = ORDER[job.stage] ?? -1;
    const state = job.stage === 'done' || cur > ORDER[k] ? 'ok' : job.stage === k ? 'on' : '';
    return h(`span.st${state ? `.${state}` : ''}`, state === 'ok' ? icon('check') : null, label);
  }));
  const actions = h('div.row', { style: { gap: '4px' } },
    active || job.stage === 'waiting' ? button('Cancelar', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => api.queue.cancel(job.id) }) : null,
    ['error', 'canceled', 'interrupted'].includes(job.stage) ? button(job.stage === 'interrupted' ? 'Retomar' : 'Tentar de novo', { size: 'small', iconName: 'refresh', onClick: () => api.queue.retry(job.id) }) : null,
    job.target?.courseId ? button('', { size: 'small', kind: 'ghost', iconName: 'book', title: 'Abrir o curso', onClick: () => go('course', { id: job.target.courseId }) }) : null,
    !active ? button('', { size: 'small', kind: 'ghost', iconName: 'trash', title: 'Tirar da lista', onClick: () => api.queue.remove(job.id) }) : null);
  return h(`div.job${active ? '.active' : ''}${job.stage === 'done' ? '.done' : ''}${job.stage === 'error' ? '.error' : ''}`, { dataset: { id: job.id, stage: job.stage } },
    h('div.ji', icon(iconName, active && job.stage !== 'uploading' && job.stage !== 'converting' ? 'spin' : '')),
    h('div', { style: { minWidth: 0 } },
      h('div.row', kindChip(kind), h('div.name.ellipsis', job.label), h('span.badge', { class: job.stage === 'done' ? 'ok' : job.stage === 'error' ? 'err' : active ? 'accent' : '' }, STAGE_LABEL[job.stage])),
      h('div.detail.ellipsis', { title: `${job.file}\n${detail}` }, `${job.name}${job.size ? ` · ${formatBytes(job.size)}` : ''}${detail ? ` — ${detail}` : ''}`),
      active ? h('div.progress', h('div', { style: { width: `${job.percent || 0}%` } })) : null,
      job.stage !== 'waiting' ? stages : null,
      job.plan?.video ? h('details.small', { style: { marginTop: '6px' } }, h('summary.muted', { style: { cursor: 'pointer' } }, 'Detalhes técnicos'),
        h('div.col.muted', { style: { gap: '2px', marginTop: '4px' } },
          h('div', h('b', 'Imagem: '), `${job.plan.video.from} → ${job.plan.video.to}`),
          h('div', h('b', 'Som: '), `${job.plan.audio.from} → ${job.plan.audio.to}`),
          h('div', h('b', 'Legenda: '), `${job.plan.subtitle.from} → ${job.plan.subtitle.to}`),
          (job.notes || []).length ? h('div', { style: { color: 'var(--warn)' } }, job.notes.join(' ')) : null)) : null),
    actions);
}

/** Mesma etapa: só o progresso e o texto mudam (recriar a linha reiniciava o ícone e fechava os detalhes). */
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
  const head = h('div.toolbar');
  const render = () => {
    // Em andamento e na fila: na ordem em que vão ser enviados; os terminados: os mais recentes primeiro
    const order = (j) => (RUNNING.includes(j.stage) ? 0 : j.stage === 'waiting' ? 1 : ['error', 'interrupted'].includes(j.stage) ? 2 : 3);
    const pos = new Map(S.jobs.map((j, i) => [j.id, i]));
    const jobs = [...S.jobs].sort((a, b) => order(a) - order(b) || (order(a) < 2 ? pos.get(a.id) - pos.get(b.id) : (b.updatedAt || 0) - (a.updatedAt || 0)));
    if (!jobs.length) {
      clear(list, emptyState('cloud-upload', 'Nada na fila', 'Os arquivos entram aqui quando você envia um curso. Enquanto enviam, dá para importar o próximo.',
        button('Importar curso', { kind: 'primary', iconName: 'folder-open', onClick: pickAndImport })));
      return;
    }
    // Muitos arquivos: os que já terminaram ficam resumidos
    const done = jobs.filter((j) => j.stage === 'done');
    const rest = jobs.filter((j) => j.stage !== 'done');
    clear(list, rest.slice(0, 300).map(jobEl), rest.length > 300 ? h('div.small.faint', `… e mais ${rest.length - 300} na fila`) : null,
      done.length ? h('details.done-group', h('summary', icon('check'), ` ${plural(done.length, 'arquivo publicado', 'arquivos publicados')}`), done.slice(0, 200).map(jobEl)) : null);
  };
  const renderHead = () => {
    const active = S.jobs.filter(isActiveJob).length;
    clear(head,
      h('div.grow.muted', active && S.queueSummary.paused ? `${plural(active, 'arquivo', 'arquivos')} na fila · aguardando a conexão com o canal` : active ? `${plural(active, 'arquivo', 'arquivos')} na fila · um de cada vez` : 'Nenhum envio em andamento.'),
      S.jobs.some((j) => ['error', 'interrupted'].includes(j.stage)) ? button('Tentar todos de novo', { iconName: 'refresh', onClick: () => api.queue.retryAll() }) : null,
      S.jobs.some((j) => ['done', 'canceled'].includes(j.stage)) ? button('Limpar concluídos', { kind: 'ghost', iconName: 'check', onClick: () => api.queue.clearFinished() }) : null);
  };
  const renderAll = () => { render(); renderHead(); };
  // Chamado também a cada catálogo publicado (um por arquivo enviado): só redesenha se a fila mudou
  const jobsKey = () => S.jobs.map((j) => `${j.id}:${j.stage}`).join(',');
  let shownKey = jobsKey();
  const refresh = () => { const k = jobsKey(); if (k !== shownKey) { shownKey = k; render(); } renderHead(); };
  renderAll();
  const root = h('div.stack', head,
    h('div.banner.info', icon('info'), h('div.text', 'Vídeos que não estão em MP4 (H.264) são convertidos antes de enviar; pastas de código vão em .zip. Fechar o app interrompe o envio atual — dá para retomar depois.')),
    list);
  return {
    el: root, title: 'Fila de envio', refresh,
    updateJob: (job) => {
      const el = list.querySelector(`[data-id="${job.id}"]`);
      const group = list.querySelector('.done-group');
      if (el && job.stage !== 'done' && el.dataset.stage === job.stage) patchJob(el, job);
      else if (el && job.stage !== 'done') el.replaceWith(jobEl(job));
      else if (el && job.stage === 'done' && group && el.dataset.stage !== 'done') {
        // Terminou: passa para o topo dos publicados sem redesenhar a lista (nem fechar o grupo aberto)
        el.remove();
        group.querySelector('summary').after(jobEl(job));
        const n = S.jobs.filter((j) => j.stage === 'done').length;
        group.querySelector('summary').replaceChildren(icon('check'), ` ${plural(n, 'arquivo publicado', 'arquivos publicados')}`);      } else if (el && job.stage === 'done') patchJob(el, job);
      else render();
      shownKey = jobsKey();
      renderHead();
    },
  };
}
