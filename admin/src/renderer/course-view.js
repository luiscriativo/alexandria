// Curso já cadastrado: dados, capa, andamento dos envios e a mesma edição de estrutura da
// importação (cada mudança é publicada no canal em seguida).
import { h, clear, icon, button, busyButton, toast, modal } from './shared/ui.js';
import { formatBytes, formatDuration, plural } from './shared/format.js';
import { courseStats, categories, findCourse } from './shared/catalog-view.js';
import { S, api, go, coverEl, courseJobs, jobForItem, STAGE_LABEL } from './state.js';
import { structureEditor } from './structure.js';

export function courseView({ id }) {
  const course = () => findCourse(S.catalog, id);
  if (!course()) {
    return { el: h('div.empty', h('div.empty-icon', icon('book')), h('h2', 'Curso não encontrado'), h('p', 'Ele pode ter sido apagado em outro computador.'), button('Voltar aos cursos', { kind: 'primary', onClick: () => go('courses') })), title: 'Curso' };
  }

  const itemStatus = (item) => {
    const job = jobForItem(item.id);
    if (job) {
      const err = ['error', 'interrupted'].includes(job.stage);
      return h(`span.badge.${err ? 'err' : 'accent'}`, { title: job.error || job.detail || '' }, icon(err ? 'alert' : 'cloud-upload'), `${STAGE_LABEL[job.stage]}${!err && job.percent ? ` ${job.percent}%` : ''}`);
    }
    if (item.kind === 'text') return null;
    if (item.file) return h('span.ok-mark', { title: 'No canal' }, icon('check'));
    return h('span.badge.warn', { title: 'O arquivo ainda não está no canal' }, 'pendente');
  };
  const lessonStatus = (l) => {
    const pending = l.items.filter((i) => i.kind !== 'text' && !i.file).length;
    if (!pending) return null;
    const sending = l.items.some((i) => jobForItem(i.id) && !['error', 'interrupted'].includes(jobForItem(i.id).stage));
    return h(`span.badge.${sending ? 'accent' : 'warn'}`, sending ? 'enviando' : `${pending} pendente${pending > 1 ? 's' : ''}`);
  };

  const editor = structureEditor({
    mode: 'course', itemStatus, lessonStatus,
    tools: {
      addFiles: async (l) => {
        const r = await api.course.addFiles(id, l.id);
        if (r?.canceled) return;
        if (r?.error) toast('error', r.error); else toast('success', `${plural(r.added, 'arquivo adicionado', 'arquivos adicionados')}${r.queued ? ` · ${r.queued} na fila de envio` : ''}.`);
      },
    },
    onOps: async (ops) => {
      const r = await api.course.ops(id, ops);
      if (r?.error) { toast('error', r.error); return; }
      if (r.clean?.error) toast('warn', `Saiu do curso, mas nem tudo foi apagado do canal: ${r.clean.error}`);
    },
  });

  const hero = h('section.hero');
  const statusEl = h('div');
  const fieldsCard = h('div.side-card');
  const dangerCard = h('div.side-card');

  // A capa só é recriada quando muda (cada arquivo publicado atualiza o catálogo e redesenha o resto)
  let coverBtn = null;
  let coverKey = null;
  function renderHero() {
    const c = course();
    const s = courseStats(c);
    const key = `${c.cover?.messageId || ''}|${c.title}`;
    if (!coverBtn || key !== coverKey) {
      coverKey = key;
      coverBtn = h('button.hero-cover.clickable', { title: 'Trocar a capa', onclick: changeCover }, coverEl(c, { size: 'big' }), h('span.cover-edit', icon('image'), 'Trocar'));
    }
    const info = h('div.hero-info',
        h('div.row', { style: { flexWrap: 'wrap', gap: '8px' } },
          c.category ? h('span.chip.accent', c.category) : null,
          c.author ? h('span.chip', c.author) : null,
          c.year ? h('span.chip.mono', String(c.year)) : null),
        h('h1.hero-title', c.title),
        h('div.hero-stats',
          h('span', h('b.mono', String(s.modules)), ` ${s.modules === 1 ? 'módulo' : 'módulos'}`),
          h('span', h('b.mono', String(s.lessons)), ` ${s.lessons === 1 ? 'aula' : 'aulas'}`),
          s.durationSec ? h('span', h('b.mono', formatDuration(s.durationSec)), ' de vídeo e áudio') : null,
          h('span', h('b.mono', formatBytes(s.bytes)), ' no canal'),
          s.hidden ? h('span', h('b.mono', String(s.hidden)), ` ${s.hidden === 1 ? 'oculta' : 'ocultas'}`) : null));
    // Sem tirar a capa do lugar quando ela não mudou
    if (hero.firstChild !== coverBtn) clear(hero, coverBtn, info);
    else if (hero.lastChild !== coverBtn) hero.lastChild.replaceWith(info);
    else hero.append(info);
  }

  // A faixa de envio é criada uma vez e depois só tem o texto e a barra atualizados:
  // recriar a cada evento da fila repetia a animação de entrada e a barra "piscava".
  let sending = null; // { el, title, text, bar }
  function renderStatus() {
    const c = course();
    const s = courseStats(c);
    const j = courseJobs(id);
    let el = null;
    if (j.active) {
      if (!sending || !statusEl.contains(sending.el)) {
        const title = h('div.title');
        const text = h('div.text');
        const bar = h('div', { style: { width: '0%' } });
        sending = {
          title, text, bar,
          el: h('div.banner.info', icon('cloud-upload', ''),
            h('div.grow', title, text, h('div.progress', { style: { marginTop: '8px' } }, bar)),
            button('Ver fila', { size: 'small', onClick: () => go('queue') })),
        };
        clear(statusEl, sending.el);
      }
      sending.title.textContent = `Enviando: ${plural(j.active, 'arquivo na fila', 'arquivos na fila')}`;
      sending.text.textContent = j.current ? `${STAGE_LABEL[j.current.stage]} ${j.current.percent || 0}% — ${j.current.label}` : 'Aguardando a vez…';
      // Só avança: um arquivo novo entrando na fila não faz a barra recuar enquanto a faixa está na tela
      sending.max = Math.max(sending.max || 0, j.percent);
      sending.bar.style.width = `${sending.max}%`;
      return;
    }
    sending = null;
    if (j.errors) {
      el = h('div.banner.error', icon('alert'), h('div.grow', h('div.title', plural(j.errors, 'envio falhou', 'envios falharam')), h('div.text', 'Veja o motivo na fila e tente de novo.')),
        button('Tentar de novo', { size: 'small', iconName: 'refresh', onClick: () => api.queue.retryAll() }), button('Ver fila', { size: 'small', kind: 'ghost', onClick: () => go('queue') }));
    } else if (s.pending) {
      el = h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', `${plural(s.pending, 'arquivo ainda não está', 'arquivos ainda não estão')} no canal`), h('div.text', 'O envio foi interrompido ou removido da fila. Reenvie a partir da pasta original.')),
        busyButton('Reenviar pendentes', { size: 'small', iconName: 'cloud-upload' }, async () => {
          const r = await api.course.retryPending(id);
          if (r?.error) toast('error', r.error);
          else toast(r.queued ? 'success' : 'warn', r.queued ? `${plural(r.queued, 'arquivo voltou', 'arquivos voltaram')} para a fila.${r.missing ? ` ${r.missing} não foram encontrados na pasta.` : ''}` : 'Nenhum arquivo encontrado na pasta original.');
        }));
    }
    clear(statusEl, el);
  }

  let timer = null;
  let pending = {};
  function renderFields() {
    if (fieldsCard.contains(document.activeElement)) return;
    const c = course();
    // Junta as mudanças de vários campos digitados em sequência num envio só (nenhuma se perde)
    const save = (patch) => {
      pending = { ...pending, ...patch };
      clearTimeout(timer);
      timer = setTimeout(async () => { const p = pending; pending = {}; const r = await api.course.update(id, p); if (r?.error) toast('error', r.error); }, 600);
    };
    const field = (label, el) => h('label.field', h('span.small.faint', label), el);
    const cats = categories(S.catalog?.courses || []).map((x) => x.name);
    clear(fieldsCard,
      h('div.side-head', h('h3', 'Dados do curso'), h('span.small.faint', { style: { marginLeft: 'auto' } }, 'salva sozinho')),
      field('Título', h('input.input', { value: c.title, oninput: (e) => { if (e.target.value.trim()) save({ title: e.target.value }); } })),
      h('div.grid-2', field('Autor', h('input.input', { value: c.author, oninput: (e) => save({ author: e.target.value }) })), field('Ano', h('input.input.mono', { value: c.year ?? '', oninput: (e) => save({ year: e.target.value }) }))),
      field('Categoria', h('input.input', { value: c.category, list: 'course-cats', oninput: (e) => save({ category: e.target.value }) })),
      h('datalist', { id: 'course-cats' }, cats.map((x) => h('option', { value: x }))),
      field('Descrição', h('textarea.input', { style: { minHeight: '110px' }, oninput: (e) => save({ description: e.target.value }) }, c.description)),
      field('Tags', h('input.input', { value: (c.tags || []).join(', '), placeholder: 'separadas por vírgula: python, iniciante', oninput: (e) => save({ tags: e.target.value }) })));
  }

  async function changeCover() {
    const r = await api.course.pickCover(id);
    if (r?.error) toast('error', r.error); else if (r?.ok) toast('success', 'Capa trocada.');
  }

  async function renderDanger() {
    const src = await api.course.source(id);
    clear(dangerCard,
      h('div.side-head', h('h3', 'Pasta e curso')),
      src?.path ? h('div.small.mono.faint', { style: { wordBreak: 'break-all' } }, src.path) : h('div.small.faint', 'Importado em outro computador.'),
      h('div.row', { style: { flexWrap: 'wrap' } },
        src?.exists ? button('Abrir pasta', { size: 'small', iconName: 'folder-open', onClick: () => api.course.openSource(id) }) : null,
        button('Apagar curso', { size: 'small', kind: 'ghost danger', iconName: 'trash', onClick: deleteCourse })));
  }

  async function deleteCourse() {
    const c = course();
    const box = h('input', { type: 'checkbox', checked: true });
    const ok = await modal({
      title: 'Apagar o curso?', iconName: 'trash',
      body: h('div.col', h('p', `"${c.title}" sai do Pergamus de todos os computadores.`), h('label.row.small', box, 'Apagar também os vídeos e arquivos do canal')),
      actions: [{ label: 'Cancelar', value: false }, { label: 'Apagar', kind: 'danger solid', value: true }],
    });
    if (!ok) return;
    const r = await api.course.remove(id, { deleteMessages: box.checked });
    if (r?.error) { toast('error', r.error); return; }
    toast('success', `Curso apagado${r.deleted ? ` (${plural(r.deleted, 'mensagem', 'mensagens')} apagadas do canal)` : ''}.`);
    go('courses');
  }

  const refresh = () => {
    if (!course()) { go('courses'); return; }
    renderHero(); renderStatus(); renderFields(); editor.update(course().modules);
  };
  refresh();
  renderDanger();

  const el = h('div.import-review.course-page',
    hero, statusEl,
    h('div.review-cols',
      h('section.review-main', h('div.section-head', h('h2', 'Estrutura'), h('span.small.faint', 'as mudanças são publicadas no canal em seguida')), editor.el),
      h('aside.review-side', fieldsCard, dangerCard)));
  return {
    el, title: course().title, back: 'courses', noScrollPad: true,
    refresh,
    updateJob: () => { renderStatus(); editor.update(course()?.modules || []); },
  };
}
