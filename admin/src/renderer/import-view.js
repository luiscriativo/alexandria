// Importar um curso: escolher a pasta → leitura automática → sugestões do Claude → revisão →
// enviar. A pasta original nunca é alterada; tudo o que muda aqui é a "proposta".
import { h, clear, icon, button, busyButton, toast, confirmDialog, modal } from './shared/ui.js';
import { formatBytes, formatDuration, plural } from './shared/format.js';
import { categories } from './shared/catalog-view.js';
import { S, api, go, fileUrl, filesFromDrop, fallbackCover } from './state.js';
import { structureEditor } from './structure.js';

let review = null; // tela de revisão aberta: { refresh(draft) }

export function onDraftEvent(draft) {
  S.draft = draft;
  if (S.view.name === 'import') review?.refresh(draft);
}

export function onClaudeProgress({ log }) {
  S.claudeLog = log || [];
  if (S.view.name === 'import') review?.refreshClaude();
}

export function onImportProgress(p) {
  S.importProgress = p.stage === 'done' ? null : p;
  if (S.view.name === 'import' && !S.draft) review?.refreshScan?.();
}

/** Começa a importação de uma pasta (de qualquer tela). */
export async function startImport(folder) {
  if (!folder) return;
  if (S.draft && !(await confirmDialog({ title: 'Trocar de curso?', message: `A importação de "${S.draft.title}" ainda não foi enviada e será descartada.`, confirmLabel: 'Trocar', danger: true }))) return;
  S.draft = null;
  S.claudeLog = [];
  S.importProgress = { stage: 'scanning', files: 0, dirs: 0, bytes: 0, folder };
  go('import');
  const r = await api.importer.start(folder);
  S.importProgress = null;
  // Só volta para a importação se você ainda estiver nela (não puxa de outra tela)
  const here = S.view.name === 'import';
  if (r?.canceled) { if (here) go('import'); return; }
  if (r?.error) { toast('error', r.error); if (here) go('import'); return; }
  S.draft = r.draft;
  if (here) go('import'); else toast('success', `Pasta lida: "${r.draft.title}". Abra "Importar" para revisar.`);
  // Sugestões automáticas, como no Prepara Telegram
  if (S.settings.claudeOn && r.draft) {
    api.importer.suggest().then((x) => { if (x?.error) toast('error', x.error); });
  }
}

export async function pickAndImport() {
  const folder = await api.importer.pickFolder();
  if (folder) startImport(folder);
}

// ── Tela inicial (sem curso) e leitura da pasta ──────────────────────────

function startScreen() {
  const zone = h('div.dropzone',
    h('div.dz-icon', icon('folder-open')),
    h('h2.display', 'Arraste a pasta de um curso'),
    h('p.muted', 'Pode ser do jeito que ela veio: vídeos soltos ou em subpastas, PDFs, áudios, textos, códigos. O Pergamus monta os módulos e as aulas e você revisa antes de enviar.'),
    h('div.row', { style: { justifyContent: 'center' } }, button('Escolher pasta', { kind: 'primary', iconName: 'folder', onClick: pickAndImport })),
    h('div.small.faint', 'Nada é alterado na pasta original.'));
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    document.body.classList.remove('dragging');
    const paths = filesFromDrop(e);
    if (paths.length > 1) toast('info', 'Solte uma pasta de cada vez: importando a primeira.');
    if (paths[0]) startImport(paths[0]);
  });
  const how = h('div.how-grid',
    howCard('01', 'Leitura', 'Regras identificam módulos, aulas, anexos, legendas e o que não é conteúdo (.DS_Store, páginas salvas).'),
    howCard('02', 'Sugestões', 'O Claude Code pesquisa o curso: título, autor, descrição, capa — e corrige a estrutura.'),
    howCard('03', 'Revisão', 'Arraste aulas, renomeie, oculte avisos. Responda às dúvidas que o Claude tiver.'),
    howCard('04', 'Envio', 'Vídeos são convertidos se precisar, pastas de código viram .zip, e tudo vai para o canal.'));
  return h('div.import-start', zone, how);
}

function howCard(n, title, text) {
  return h('div.how', h('span.mono.accent-text', n), h('div.how-title', title), h('div.small.muted', text));
}

function scanScreen() {
  const box = h('div.scan-box');
  const fill = () => {
    const p = S.importProgress || {};
    clear(box,
      h('div.dz-icon.busy', icon('loader', 'spin')),
      h('h2.display', 'Lendo a pasta…'),
      h('div.mono.small.faint.ellipsis', { style: { maxWidth: '640px' } }, p.folder || ''),
      h('div.scan-stats',
        h('div', h('b.mono', (p.files || 0).toLocaleString('pt-BR')), h('span', 'arquivos')),
        h('div', h('b.mono', (p.dirs || 0).toLocaleString('pt-BR')), h('span', 'pastas')),
        h('div', h('b.mono', formatBytes(p.bytes || 0)), h('span', 'no total'))),
      h('div.progress.indeterminate', { style: { width: '320px' } }, h('div')),
      button('Cancelar', { kind: 'ghost', onClick: async () => { await api.importer.cancel(); S.importProgress = null; go('import'); } }));
  };
  fill();
  return { el: h('div.import-start', box), fill };
}

// ── Revisão ──────────────────────────────────────────────────────────────

function heroCover(d) {
  if (d.cover?.file) return h('img', { src: fileUrl(d.cover.file), alt: '' });
  return fallbackCover({ title: d.title }, 'big');
}

export function importView() {
  if (!S.draft) {
    if (S.importProgress) {
      const s = scanScreen();
      review = { refreshScan: s.fill };
      return { el: s.el, title: 'Importar curso' };
    }
    review = null;
    return { el: startScreen(), title: 'Importar curso' };
  }

  let d = S.draft;
  const editor = structureEditor({
    mode: 'draft',
    onOps: async (ops) => { const r = await api.importer.ops(ops); if (r?.error) toast('error', r.error); else { S.draft = r.draft; refresh(r.draft); } },
    onReveal: (rel) => api.importer.openSource(rel),
    tools: {
      addFiles: async (l) => done(await api.tools.addFiles(l.id), (r) => `${plural(r.added, 'arquivo adicionado', 'arquivos adicionados')} a "${l.title}".`),
      zip: async (l, ids, name) => done(await api.tools.zip(l.id, ids, name), (r) => `${plural(r.files, 'arquivo compactado', 'arquivos compactados')} em "${name}.zip" (${formatBytes(r.size)}).`),
      pdf: async (l, ids, mode) => done(await api.tools.pdf(l.id, ids, mode), () => 'PDF pronto: ele vai no lugar do original quando você enviar.'),
      allHtmlToPdf: async () => done(await api.tools.allHtmlToPdf(), (r) => `${plural(r.count, 'página virou PDF', 'páginas viraram PDF')}${r.failed ? ` · ${r.failed} não abriram` : ''}.`),
    },
  });
  function done(r, msg) {
    if (r?.canceled) return;
    if (r?.error) { toast('error', r.error); return; }
    if (r?.draft) { S.draft = r.draft; refresh(r.draft); }
    toast('success', msg(r));
  }

  const hero = h('section.hero');
  const stepsEl = h('ol.steps-pill');
  const claudeCard = h('div.side-card');
  const coversCard = h('div.side-card');
  const fieldsCard = h('div.side-card');
  const questionsCard = h('div.side-card');
  const ignoredEl = h('div');
  const footer = h('footer.import-foot');

  function renderSteps() {
    const c = d.claude?.state;
    const cur = c === 'running' || c === 'images' ? 3 : 4;
    clear(stepsEl, [['01', 'Pasta'], ['02', 'Leitura'], ['03', 'Sugestões'], ['04', 'Revisão']].map(([n, label], i) =>
      h(`li.chip${i + 1 === cur ? '.on' : ''}`, h('span.mono', n), label)));
  }

  function renderHero() {
    const s = d.stats;
    const stat = (n, label, warn) => h('span', h(`b.mono${warn ? '.warn-text' : ''}`, n), ` ${label}`);
    clear(hero,
      h('div.hero-cover', heroCover(d)),
      h('div.hero-info',
        h('div.row', { style: { flexWrap: 'wrap', gap: '8px' } },
          d.category ? h('span.chip.accent', d.category) : null,
          d.author ? h('span.chip', d.author) : null,
          d.year ? h('span.chip.mono', String(d.year)) : null,
          d.duplicateOf ? h('span.badge.warn', { title: `Parece que este curso já foi enviado: "${d.duplicateOf.title}". Confira antes de enviar de novo.` }, icon('alert'), 'já cadastrado?') : null),
        h('h1.hero-title', d.title || 'Sem título'),
        h('div.hero-stats',
          stat(String(s.modules), plural(s.modules, 'módulo', 'módulos').replace(/^\S+ /, '')),
          stat(String(s.lessons), s.lessons === 1 ? 'aula' : 'aulas'),
          s.videos ? stat(String(s.videos), s.videos === 1 ? 'vídeo' : 'vídeos') : null,
          s.pdfs ? stat(String(s.pdfs), s.pdfs === 1 ? 'PDF' : 'PDFs') : null,
          s.audios ? stat(String(s.audios), s.audios === 1 ? 'áudio' : 'áudios') : null,
          s.files ? stat(String(s.files), s.files === 1 ? 'arquivo' : 'arquivos') : null,
          stat(formatBytes(s.uploadBytes), 'para enviar'),
          s.convert ? stat(String(s.convert), 'para converter', true) : null,
          s.hidden ? stat(String(s.hidden), s.hidden === 1 ? 'oculta' : 'ocultas') : null)));
  }

  function renderClaude() {
    const c = d.claude || { state: 'idle' };
    const running = c.state === 'running' || c.state === 'images';
    const log = (S.claudeLog.length ? S.claudeLog : c.log || []).slice(-4);
    const head = h('div.side-head', h('span.dot', { class: running ? 'busy' : c.state === 'error' ? 'err' : 'ok' }), h('h2', 'Sugestões'),
      h('span.mono.small.faint', { style: { marginLeft: 'auto' } }, running ? 'Claude Code · trabalhando' : c.state === 'done' ? 'Claude Code' : ''));
    let body;
    if (!S.settings.claudeOn) {
      body = h('div.col', h('p.small.muted', 'As sugestões com o Claude estão desligadas.'), button('Ligar em Configurações', { size: 'small', onClick: () => go('settings', { section: 'claude' }) }));
    } else if (running) {
      body = h('div.col', { style: { gap: '8px' } },
        h('div.progress.indeterminate', h('div')),
        h('div.claude-log', log.map((l, i) => h(`div.small${i === log.length - 1 ? '' : '.faint'}`, l))),
        h('div.row', h('span.small.faint', 'Leva de 30 s a 2 min.'), h('span.spacer'), button('Parar', { size: 'small', kind: 'ghost', iconName: 'x', onClick: () => api.importer.stopSuggest() })));
    } else if (c.state === 'error') {
      body = h('div.col', h('div.banner.error', icon('alert'), h('div.text', c.error)),
        h('div.row', busyButton('Tentar de novo', { size: 'small', iconName: 'refresh' }, async () => { const r = await api.importer.suggest(); if (r?.error) toast('error', r.error); }),
          button('Configurar', { size: 'small', kind: 'ghost', onClick: () => go('settings', { section: 'claude' }) })));
    } else if (d.suggestion) {
      body = h('div.col', { style: { gap: '10px' } },
        d.suggestion.summary ? h('p.small.muted', d.suggestion.summary) : null,
        h('div.small.faint', d.suggestion.applied ? `${plural(d.suggestion.applied, 'correção aplicada', 'correções aplicadas')} na estrutura.` : 'Nenhuma correção na estrutura.'),
        h('div.row', { style: { flexWrap: 'wrap' } },
          busyButton('Pedir de novo', { size: 'small', iconName: 'refresh' }, async () => { const r = await api.importer.suggest(); if (r?.error) toast('error', r.error); }),
          d.hasBefore ? button('Desfazer sugestões', { size: 'small', kind: 'ghost', iconName: 'undo', onClick: async () => { const r = await api.importer.undoSuggestion(); if (!r?.error) refresh(r.draft); } }) : null));
    } else {
      body = h('div.col', h('p.small.muted', 'O Claude pesquisa o curso na internet e sugere título, autor, descrição e capa, além de corrigir a estrutura.'),
        busyButton('Pedir sugestões', { size: 'small', kind: 'primary', iconName: 'sparkles' }, async () => { const r = await api.importer.suggest(); if (r?.error) toast('error', r.error); }));
    }
    clear(claudeCard, head, body);
  }

  function renderCovers() {
    const list = d.covers || [];
    const running = d.claude?.state === 'running' || d.claude?.state === 'images';
    clear(coversCard,
      h('div.side-head', h('h3', 'Capa'), h('span.small.faint', { style: { marginLeft: 'auto' } }, list.length ? plural(list.length, 'opção', 'opções') : '')),
      list.length ? h('div.cover-grid', list.map((c) => h(`button.cover-opt${d.cover?.hash === c.hash ? '.on' : ''}`, {
        title: `${c.width}×${c.height}${c.source ? ` · ${c.source}` : ''}`,
        onclick: async () => { const r = await api.importer.setCover(d.cover?.hash === c.hash ? null : c.hash); if (!r?.error) refresh(r.draft); },
      }, h('img', { src: fileUrl(c.file), alt: '' }), d.cover?.hash === c.hash ? h('span.check', icon('check')) : null)))
        : h('div.small.faint', running ? 'As imagens aparecem aqui assim que o Claude encontrar.' : 'Sem capa ainda: o Player mostra o título num bloco colorido.'),
      h('div.row', { style: { flexWrap: 'wrap' } },
        button('Do computador', { size: 'small', iconName: 'image', onClick: async () => { const r = await api.importer.coverFromFile(); if (r?.error) toast('error', r.error); else if (r?.draft) refresh(r.draft); } }),
        S.settings.claudeOn && d.suggestion && !running ? busyButton('Mais imagens', { size: 'small', kind: 'ghost', iconName: 'refresh' }, async () => { const r = await api.importer.suggest({ moreImages: true }); if (r?.error) toast('error', r.error); }) : null));
  }

  let metaTimer = null;
  function renderFields() {
    if (fieldsCard.contains(document.activeElement)) return; // não atrapalha quem está digitando
    const save = (patch) => {
      Object.assign(d, patch);
      clearTimeout(metaTimer);
      metaTimer = setTimeout(async () => {
        const r = await api.importer.meta(patch);
        if (r?.error) toast('error', r.error); else { S.draft = r.draft; d = r.draft; renderHero(); renderFooter(); }
      }, 300);
    };
    const field = (label, el) => h('label.field', h('span.small.faint', label), el);
    const title = h('input.input', { value: d.title || '', oninput: (e) => save({ title: e.target.value }) });
    const author = h('input.input', { value: d.author || '', placeholder: 'Quem ensina', oninput: (e) => save({ author: e.target.value }) });
    const cats = categories(S.catalog?.courses || []).map((c) => c.name);
    const listId = 'cat-list';
    const category = h('input.input', { value: d.category || '', list: listId, placeholder: 'Ex.: Culinária', oninput: (e) => save({ category: e.target.value }) });
    const year = h('input.input.mono', { value: d.year ?? '', inputmode: 'numeric', placeholder: 'Ano', oninput: (e) => save({ year: e.target.value }) });
    const desc = h('textarea.input', { style: { minHeight: '96px' }, placeholder: 'Sobre o que é o curso', oninput: (e) => save({ description: e.target.value }) }, d.description || '');
    const tags = h('input.input', { value: (d.tags || []).join(', '), placeholder: 'Separadas por vírgula', oninput: (e) => save({ tags: e.target.value }) });
    clear(fieldsCard,
      h('div.side-head', h('h3', 'Dados do curso')),
      field('Título', title),
      h('div.grid-2', field('Autor', author), field('Ano', year)),
      field('Categoria', category), h('datalist', { id: listId }, cats.map((c) => h('option', { value: c }))),
      field('Descrição', desc),
      field('Tags', tags));
  }

  function renderQuestions() {
    const qs = d.questions || [];
    if (!qs.length) { clear(questionsCard); questionsCard.classList.add('hidden'); return; }
    questionsCard.classList.remove('hidden');
    const open = qs.filter((q) => q.answered == null).length;
    clear(questionsCard,
      h('div.side-head', h('h3', open ? plural(open, 'pergunta', 'perguntas') : 'Perguntas respondidas')),
      qs.map((q) => h(`div.question${q.answered != null ? '.answered' : ''}`,
        h('p', q.text),
        q.answered != null
          ? h('div.small.faint', icon('check'), ` ${q.options[q.answered]?.label}`)
          : h('div.row', { style: { flexWrap: 'wrap' } }, q.options.map((opt, i) => button(opt.label, { size: 'small', onClick: async () => { const r = await api.importer.answer(q.id, i); if (r?.error) toast('error', r.error); else refresh(r.draft); } }))))));
  }

  function renderIgnored() {
    const ig = d.ignored || [];
    if (!ig.length) { clear(ignoredEl); return; }
    clear(ignoredEl, h('details.ignored',
      h('summary', icon('eye-off'), `Fora do curso: ${plural(ig.length, 'item', 'itens')}`, h('span.small.faint', ' — arquivos de sistema, pastas vazias, páginas salvas')),
      h('div.ignored-list', ig.slice(0, 200).map((i) => h('div.ignored-row.small', h('span.mono.faint.grow.ellipsis', i.rel), h('span.faint', i.reason), button('Incluir…', { size: 'small', kind: 'ghost', iconName: 'plus', onClick: () => includeIgnored(i) }))), ig.length > 200 ? h('div.small.faint', `… e mais ${ig.length - 200}`) : null)));
  }

  async function includeIgnored(i) {
    const sel = h('select.input', d.modules.flatMap((m) => m.lessons.map((l) => h('option', { value: l.id }, `${m.title ? `${m.title} › ` : ''}${l.title}`))));
    const ok = await modal({ title: 'Incluir no curso', iconName: 'plus', body: h('div.col', h('p.small.muted', `"${i.rel}" entra como anexo da aula escolhida${/\.[^/.]+$/.test(i.rel) ? '' : ' (a pasta vai compactada em .zip)'}.`), h('label.field', h('span', 'Aula'), sel)), actions: [{ label: 'Cancelar', value: false }, { label: 'Incluir', kind: 'primary', value: true }] });
    if (!ok) return;
    done(await api.tools.includeIgnored(i.rel, sel.value), () => 'Incluído no curso.');
  }

  function renderFooter() {
    const s = d.stats;
    const dur = d.modules.reduce((n, m) => n + m.lessons.filter((l) => !l.hidden).reduce((k, l) => k + l.items.reduce((x, i) => x + (i.durationSec || 0), 0), 0), 0);
    clear(footer,
      h('span.small.muted', 'Nada é alterado na pasta original. ', h('span.mono', `${plural(s.items, 'arquivo', 'arquivos')} · ${formatBytes(s.uploadBytes)}${dur ? ` · ${formatDuration(dur)} de vídeo já medidos` : ''}`)),
      h('span.spacer'),
      button('Descartar', { kind: 'ghost', onClick: async () => {
        if (!(await confirmDialog({ title: 'Descartar esta importação?', message: 'Nada foi enviado ainda. A pasta original continua como estava.', confirmLabel: 'Descartar', danger: true }))) return;
        await api.importer.cancel();
        S.draft = null;
        go('import');
      } }),
      busyButton('Enviar para o canal', { kind: 'primary', size: 'large', iconName: 'cloud-upload', busyLabel: 'Criando o curso…' }, async () => {
        if (d.claude?.state === 'running' && !(await confirmDialog({ title: 'O Claude ainda está trabalhando', message: 'Se enviar agora, as sugestões que ainda não chegaram ficam de fora.', confirmLabel: 'Enviar assim mesmo' }))) return;
        const open = (d.questions || []).filter((q) => q.answered == null).length;
        if (open && !(await confirmDialog({ title: `${plural(open, 'pergunta sem resposta', 'perguntas sem resposta')}`, message: 'A estrutura fica como está agora. Dá para mudar depois na tela do curso.', confirmLabel: 'Enviar assim mesmo' }))) return;
        const r = await api.importer.commit();
        if (r?.error) { toast('error', r.error); return; }
        S.draft = null;
        toast('success', `Curso criado: ${plural(r.jobs, 'arquivo na fila', 'arquivos na fila')} de envio. Pode importar o próximo enquanto envia.`);
        if (r.skipped?.length) toast('warn', `Ficaram de fora por passar do limite do Telegram: ${r.skipped.slice(0, 3).join(', ')}${r.skipped.length > 3 ? '…' : ''}`);
        go('course', { id: r.courseId });
      }));
  }

  function refresh(next) {
    if (next) d = next;
    renderSteps();
    renderHero();
    editor.update(d.modules);
    renderClaude();
    renderCovers();
    renderFields();
    renderQuestions();
    renderIgnored();
    renderFooter();
  }

  review = { refresh, refreshClaude: renderClaude };
  refresh();

  const el = h('div.import-review',
    h('div.review-top', h('div.col', { style: { gap: '2px', minWidth: 0 } }, h('span.mono.small.faint.ellipsis', d.sourcePath)), h('span.spacer'), stepsEl),
    hero,
    h('div.review-cols',
      h('section.review-main', h('div.section-head', h('h2', 'Estrutura'), h('span.small.faint', 'arraste para reordenar · clique no nome para renomear')), editor.el, ignoredEl),
      h('aside.review-side', claudeCard, questionsCard, coversCard, fieldsCard)),
    footer);
  return { el, title: 'Importar curso', noScrollPad: true };
}
