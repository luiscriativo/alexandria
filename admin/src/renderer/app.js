// Pergamus Admin — interface de cadastro de cursos.
import { h, clear, icon, button, busyButton, lazyFill, toast, banner, emptyState, colorFor, initials, confirmDialog, watchTheme, isTyping, extLink } from './shared/ui.js';
import { credentialsForm, loginPanel, channelPicker, accountCard, installPasswordPrompt } from './shared/setup.js';
import { initUpdates, updateBanner, updateSettingsRow } from './shared/update.js';
import { diagnosticsView } from './shared/diagnostics.js';
import { formatBytes, formatDuration, plural } from './shared/format.js';
import { searchCourses, sortKey, catalogStats, courseStats, categories, filterByCategory } from './shared/catalog-view.js';
import { S, api, go, setNavigate, coverEl, courseJobs, filesFromDrop } from './state.js';
import { importView, startImport, pickAndImport, onDraftEvent, onClaudeProgress, onImportProgress } from './import-view.js';
import { courseView } from './course-view.js';
import { queueView } from './queue-view.js';

const root = document.getElementById('app');
let current = null; // tela atual: { el, title, refresh?, updateJob? }
let welcomeStep = null;
let welcomeLogin = null;
let query = '';
let category = '';
let sort = 'recent';

// ── Navegação ────────────────────────────────────────────────────────────

setNavigate(async (name, params = {}) => {
  S.view = { name, params };
  renderMain();
  return true;
});

function rail() {
  const q = S.queueSummary || {};
  const item = (name, label, ic, count, err) => h(`button.rail-btn${S.view.name === name || (name === 'courses' && S.view.name === 'course') ? '.active' : ''}`, { title: label, 'aria-label': label, onclick: () => go(name) },
    icon(ic), count ? h(`span.rail-count${err ? '.err' : ''}`, String(count > 99 ? '99+' : count)) : null);
  const u = S.tg?.user;
  return h('nav.rail', { 'aria-label': 'Menu' },
    h('div.rail-top', h('img.app-logo', { src: '../../assets/icon-256.png', alt: 'Pergamus Admin' })),
    item('courses', 'Cursos', 'grid'),
    item('import', S.draft ? 'Importação em andamento' : 'Importar curso', 'folder-open', S.draft ? '•' : 0),
    item('queue', 'Fila de envio', 'cloud-upload', q.active || q.errors || q.interrupted, !q.active && (q.errors || q.interrupted)),
    h('div.spacer'),
    syncDot(),
    item('diagnostics', 'Diagnóstico', 'stethoscope'),
    item('settings', 'Configurações', 'settings'),
    u ? h('div.rail-av', { title: `${u.name} · ${S.tg?.channel?.title || S.tg?.channelTitle || 'sem canal'}`, style: { background: colorFor(u.name) } }, initials(u.name)) : null);
}

function syncDot() {
  const st = S.catStatus || {};
  const map = {
    synced: ['ok', `Catálogo publicado${st.publishedAt ? ` às ${new Date(st.publishedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : ''}`],
    pending: ['busy', 'Publicando em instantes'], publishing: ['busy', 'Publicando o catálogo…'],
    error: ['error', `Falha ao publicar: ${st.error || ''}`], offline: ['error', 'Sem conexão — as alterações ficam guardadas'],
    conflict: ['warn', 'Conflito: o catálogo mudou em outro computador'], empty: ['warn', 'O canal ainda não tem catálogo'],
    loading: ['busy', 'Carregando o catálogo…'], idle: ['warn', 'Não conectado'],
  }[st.state] || ['warn', st.state || ''];
  return h('button.rail-btn.sync-dot', { title: map[1], 'aria-label': map[1], onclick: () => go('diagnostics') }, h(`span.led.${map[0]}`));
}

function render() {
  if (needsWelcome()) { renderWelcome(); return; }
  welcomeLogin?.dispose();
  welcomeLogin = null;
  clear(root, rail(), h('div.main', h('div.main-top'), h('div.banners'), h('div.scroll')));
  renderMain();
}

function refreshRail() {
  const old = root.querySelector('.rail');
  if (old) old.replaceWith(rail());
}

function bannersEl() {
  const host = h('div.banners');
  host.append(updateBanner());
  const st = S.catStatus || {};
  if (st.conflict) {
    host.append(banner('warn', 'O catálogo foi alterado em outro computador',
      `O canal está na revisão ${st.conflict.remoteRevision} e as suas alterações partiram da ${st.conflict.localRevision}. Escolha qual manter.`,
      button('Usar o do canal', { size: 'small', onClick: () => resolveConflict('remote') }),
      button('Manter o meu', { size: 'small', kind: 'primary', onClick: () => resolveConflict('local') })));
  } else if (st.state === 'offline' && st.error) {
    host.append(banner('error', 'Sem conexão com o canal', `${st.error} As alterações ficam guardadas e são publicadas quando a conexão voltar.`,
      busyButton('Reconectar', { size: 'small', iconName: 'refresh' }, async () => { await api.tg.connect(); })));
  } else if (st.state === 'error' && st.error) {
    host.append(banner('error', 'Não foi possível publicar o catálogo', st.error, busyButton('Publicar agora', { size: 'small', iconName: 'refresh' }, async () => { await api.catalog.publish(); })));
  }
  if (S.tg?.channel && !S.tg.channel.canPost) {
    host.append(banner('error', 'Esta conta não pode publicar no canal', 'Use uma conta administradora do canal, ou escolha outro canal.', button('Escolher canal', { size: 'small', onClick: () => go('settings', { section: 'telegram' }) })));
  }
  return host;
}

async function resolveConflict(choice) {
  if (choice === 'remote' && !(await confirmDialog({ title: 'Descartar as suas alterações?', message: 'As alterações feitas neste computador que ainda não foram publicadas serão perdidas.', confirmLabel: 'Usar o do canal', danger: true }))) return;
  const r = await api.catalog.resolveConflict(choice);
  if (r?.error) toast('error', r.error);
}

function renderMain() {
  const main = root.querySelector('.main');
  if (!main) return;
  refreshRail();
  const views = { courses: coursesView, import: importView, course: () => courseView(S.view.params), queue: queueView, settings: settingsView, diagnostics: diagView };
  current = (views[S.view.name] || coursesView)();
  const top = main.querySelector('.main-top');
  const back = current.back ? button('', { kind: 'ghost', iconName: 'arrow-left', title: 'Voltar', onClick: () => go(current.back) }) : null;
  clear(top, back, h('div.top-title.ellipsis', current.title), h('span.spacer'), current.actions || null);
  main.querySelector('.banners').replaceWith(bannersEl());
  const scroll = main.querySelector('.scroll');
  scroll.classList.toggle('flush', !!current.noScrollPad);
  clear(scroll, current.el);
  scroll.scrollTop = 0;
}

// ── Cursos ───────────────────────────────────────────────────────────────

function courseStatus(c) {
  const j = courseJobs(c.id);
  const s = courseStats(c);
  if (j.active) return h('span.badge.accent', icon('cloud-upload'), `enviando ${j.percent}%`);
  if (j.errors) return h('span.badge.err', icon('alert'), plural(j.errors, 'falha', 'falhas'));
  if (s.pending) return h('span.badge.warn', `${s.pending} pendente${s.pending > 1 ? 's' : ''}`);
  return null;
}

function courseCard(c) {
  const status = courseStatus(c);
  return h('button.course-card', { onclick: () => go('course', { id: c.id }), dataset: { id: c.id } },
    h('div.cc-cover', coverEl(c), status ? h('div.cc-status', status) : null),
    h('div.cc-body',
      h('div.cc-title', c.title),
      h('div.cc-sub.ellipsis', [c.author, c.category].filter(Boolean).join(' · ') || 'Sem autor'),
      h('div.cc-meta.mono', courseMeta(c))));
}

function courseMeta(c) {
  const s = courseStats(c);
  return `${plural(s.lessons, 'aula', 'aulas')}${s.durationSec ? ` · ${formatDuration(s.durationSec)}` : ''}`;
}

function coursesView() {
  const actions = button('Importar curso', { kind: 'primary', iconName: 'folder-open', onClick: pickAndImport });
  const st = S.catStatus || {};
  if (!S.catalog) {
    let el;
    if (!S.tg?.channel) el = emptyState('link', 'Escolha o canal', 'Conecte a conta e escolha o canal privado onde ficam os cursos.', button('Configurar Telegram', { kind: 'primary', onClick: () => go('settings', { section: 'telegram' }) }));
    else if (['loading', 'idle'].includes(st.state)) el = h('div.course-grid', [1, 2, 3, 4, 5, 6].map(() => h('div.skeleton', { style: { aspectRatio: '3 / 4.4' } })));
    else el = emptyState('wifi-off', 'Catálogo indisponível', st.error || 'Não foi possível carregar o catálogo do canal.', busyButton('Tentar de novo', { kind: 'primary', iconName: 'refresh' }, () => api.catalog.reload()));
    return { el, title: 'Cursos', actions };
  }
  const grid = h('div.course-grid');
  const cards = new Map();
  const statsEl = h('p.muted');
  const catChips = h('div.cat-chips');
  // Cabeçalho e categorias acompanham o catálogo (ele pode chegar do canal depois do cache)
  const drawHead = () => {
    const s = catalogStats(S.catalog);
    statsEl.textContent = `${plural(s.courses, 'curso', 'cursos')} · ${plural(s.lessons, 'aula', 'aulas')}${s.bytes ? ` · ${formatBytes(s.bytes)} no canal` : ''}`;
    const cats = categories(S.catalog.courses);
    if (category && !cats.some((c) => c.name === category)) category = '';
    catChips.style.display = cats.length < 2 ? "none" : "";
    clear(catChips, [['', 'Todas']].concat(cats.map((c) => [c.name, c.name])).map(([k, label]) =>
      h(`button.chip${category === k ? '.on' : ''}`, { onclick: (e) => { category = k; [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('on', b === e.currentTarget)); fill(); } }, label)));
  };
  let lastSig = '';
  // Aulas e duração mudam durante o envio: ficam fora da assinatura e são trocadas no próprio card
  const gridSignature = () => (S.catalog?.courses || []).map((c) => [c.id, c.title, c.author, c.category, c.cover?.messageId, c.addedAt].join('|')).join('\n');
  // Troca só o selo do card (enviando 40%, falhas, pendentes) e a linha de aulas, sem mexer na capa
  const refreshCardStatus = (courseId) => {
    const card = cards.get(courseId);
    const c = S.catalog?.courses.find((x) => x.id === courseId);
    if (!card || !c) return;
    const meta = card.querySelector('.cc-meta');
    if (meta && meta.textContent !== courseMeta(c)) meta.textContent = courseMeta(c);
    const cover = card.querySelector('.cc-cover');
    const status = courseStatus(c);
    const old = cover.querySelector('.cc-status');
    if (!status) { old?.remove(); return; }
    const next = h('div.cc-status', status);
    if (old) { if (old.innerHTML !== next.innerHTML) old.replaceWith(next); } else cover.append(next);
  };
  const fill = () => {
    lastSig = gridSignature();
    drawHead();
    let list = filterByCategory(S.catalog.courses, category);
    list = searchCourses(list, query);
    list = sort === 'az' ? [...list].sort((a, b) => sortKey(a.title).localeCompare(sortKey(b.title), 'pt-BR'))
      : [...list].sort((a, b) => (Date.parse(b.addedAt) || 0) - (Date.parse(a.addedAt) || 0));
    cards.clear();
    if (!S.catalog.courses.length) {
      clear(grid, h('div.span-all', dropHint(true)));
      return;
    }
    if (!list.length) { clear(grid, h('div.span-all', emptyState('search', 'Nada encontrado', 'Tente outra palavra ou outra categoria.'))); return; }
    lazyFill(grid, list, (c) => { const el = courseCard(c); cards.set(c.id, el); return el; }, { batch: 40, scrollRoot: '.scroll' });
  };
  const search = h('input.input', { type: 'search', placeholder: 'Procurar curso, autor, tag…', value: query });
  let typing = null;
  search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { query = search.value; fill(); }, 150); });
  const sortSeg = h('div.segmented', [['recent', 'Recentes'], ['az', 'A a Z']].map(([k, label]) => h(`button${sort === k ? '.active' : ''}`, { onclick: (e) => {
    sort = k; [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget)); fill();
  } }, label)));
  fill();
  const el = h('div.stack',
    h('div.page-head',
      h('div', h('h1.display', 'Seus cursos'), statsEl),
      h('span.spacer'), h('div.input-wrap.search', icon('search'), search), sortSeg),
    catChips,
    grid);
  el.addEventListener('drop', (e) => { e.preventDefault(); document.body.classList.remove('dragging'); const p = filesFromDrop(e)[0]; if (p) startImport(p); });
  return {
    el, title: 'Cursos', actions,
    // O catálogo muda a cada arquivo publicado: só redesenha a grade quando algo visível mudou
    // (senão as capas eram recriadas e piscavam durante o envio)
    refresh: () => {
      const sig = gridSignature();
      if (sig !== lastSig) { fill(); return; }
      drawHead();
      for (const c of S.catalog?.courses || []) refreshCardStatus(c.id);
    },
    updateJob: (job) => refreshCardStatus(job.target?.courseId),
  };
}

function dropHint(first) {
  return h('div.dropzone.compact',
    h('div.dz-icon', icon('folder-open')),
    h('h2.display', first ? 'Importe o primeiro curso' : 'Importar curso'),
    h('p.muted', 'Arraste a pasta do curso para esta janela, do jeito que ela veio. O Pergamus monta os módulos e as aulas e o Claude sugere capa e descrição.'),
    button('Escolher pasta', { kind: 'primary', iconName: 'folder', onClick: pickAndImport }));
}

// ── Configurações ────────────────────────────────────────────────────────

function settingsView() {
  const section = S.view.params?.section || 'general';
  const nav = h('nav', [['general', 'Geral', 'settings'], ['telegram', 'Telegram', 'link'], ['claude', 'Claude', 'sparkles'], ['conversion', 'Conversão', 'refresh'], ['share', 'Configurar o Pergamus', 'file-out'], ['about', 'Sobre', 'info']].map(([k, label, ic]) =>
    h(`button${section === k ? '.active' : ''}`, { onclick: () => { S.view = { name: 'settings', params: { section: k } }; renderMain(); } }, icon(ic), label)));
  const body = { general: setGeneral, telegram: setTelegram, claude: setClaude, conversion: setConversion, share: setShare, about: setAbout }[section]();
  return { el: h('div.settings', nav, body), title: 'Configurações' };
}

function settingRow(label, desc, control) { return h('div.setting-row', h('div.info', h('div.label', label), desc ? h('div.desc', desc) : null), control); }

async function saveSetting(patch, msg = 'Salvo.') {
  const r = await api.settings.set(patch);
  if (r?.error) { toast('error', r.error); return false; }
  S.settings = r.settings;
  if (msg) toast('success', msg);
  return true;
}

function segSetting(key, options, after) {
  return h('div.segmented', options.map(([v, label, ic]) => h(`button${String(S.settings[key]) === String(v) ? '.active' : ''}`, { onclick: async (e) => {
    [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget));
    if (await saveSetting({ [key]: v })) after?.();
  } }, ic ? icon(ic) : null, label)));
}

function switchSetting(key, after) {
  const input = h('input', { type: 'checkbox', checked: !!S.settings[key], onchange: async (e) => { if (await saveSetting({ [key]: e.target.checked })) after?.(); else e.target.checked = !e.target.checked; } });
  return h('label.switch', input, h('span'));
}

function setGeneral() {
  return h('section', h('h2', 'Atualizações'), h('div.card', updateSettingsRow('Pergamus Admin')),
    h('h2', 'Aparência'), h('div.card', settingRow('Tema', null, segSetting('theme', [['system', 'Automático', 'monitor'], ['light', 'Claro', 'sun'], ['dark', 'Escuro', 'moon']]))));
}

function setTelegram() {
  const st = S.tg || {};
  const sec = h('section', h('h2', 'Conta'));
  if (st.state === 'ready') {
    sec.append(h('div.card.pad', accountCard(st, { onLogout: async () => {
      if (!(await confirmDialog({ title: 'Sair desta conta?', message: 'O catálogo continua no canal. Para cadastrar de novo, entre outra vez.', confirmLabel: 'Sair', danger: true }))) return;
      await api.tg.logout();
    } })));
    sec.append(h('h2', 'Canal dos cursos'), h('div.card.pad.col', h('p.muted.small', 'Use um canal privado em que esta conta é administradora. Os arquivos das aulas, as capas e o catálogo ficam nele.'),
      channelPicker({ selectedId: st.channelId, requireAdmin: true, onSelected: () => {} }).el));
  } else if (st.state === 'logged-out') {
    sec.append(h('div.card.pad', loginPanel({ accountHint: 'Entre com a conta administradora do canal.', onLoggedIn: (u) => toast('success', `Conectado como ${u?.name || 'você'}.`) }).el));
  } else {
    sec.append(h('div.card.pad.muted', st.error || 'Configure as credenciais abaixo para conectar.'));
  }
  sec.append(h('h2', 'Credenciais do aplicativo'), h('div.card.pad', credentialsForm({ settings: S.settings, compact: st.state === 'ready', onSaved: () => {} })),
    h('div.row.small', extLink('Ver ou criar as credenciais em my.telegram.org/apps', 'https://my.telegram.org/apps')));
  return sec;
}

function claudeStatusCard(onChange) {
  const box = h('div.card.pad.col', h('div.row', icon('loader', 'spin'), h('span.muted', 'Procurando o Claude Code…')));
  const fill = async () => {
    const r = await api.claude.find();
    clear(box,
      r?.path
        ? h('div.row', h('span.led.ok'), h('div.grow', h('div', { style: { fontWeight: 600 } }, `Claude Code ${r.version || ''} encontrado`), h('div.small.mono.faint', { style: { wordBreak: 'break-all' } }, r.path)))
        : h('div.row', h('span.led.warn'), h('div.grow', h('div', { style: { fontWeight: 600 } }, 'Claude Code não encontrado'), h('div.small.muted', 'Instale e entre na sua conta (rode "claude" uma vez no terminal), ou indique onde está o executável.'))),
      h('div.row', { style: { flexWrap: 'wrap' } },
        button('Procurar de novo', { size: 'small', iconName: 'refresh', onClick: () => { fill(); onChange?.(); } }),
        button('Indicar o arquivo…', { size: 'small', kind: 'ghost', iconName: 'folder', onClick: async () => { const x = await api.claude.pick(); if (x?.ok) { S.settings = (await api.settings.get()); fill(); onChange?.(); } } }),
        extLink('Como instalar o Claude Code', 'https://docs.claude.com/en/docs/claude-code/setup')));
  };
  fill();
  return box;
}

function setClaude() {
  const sec = h('section', h('h2', 'Sugestões com o Claude'));
  sec.append(h('p.muted', 'Ao importar um curso, o Claude Code pesquisa na internet pelo nome da pasta e sugere título, autor, descrição, categoria e imagens de capa, além de corrigir a estrutura (nomes, aulas que são só avisos, módulos fora de ordem). Só a lista de nomes e tamanhos vai para ele — nenhum arquivo do curso. Usa o limite da sua conta do Claude.'));
  sec.append(claudeStatusCard());
  const model = h('input.input', { value: S.settings.claudeModel || '', placeholder: 'padrão da sua conta (ex.: sonnet, opus)', style: { width: '260px' } });
  model.addEventListener('change', () => saveSetting({ claudeModel: model.value }));
  const descMax = h('input.input.mono', { type: 'number', min: 120, max: 1500, value: S.settings.descriptionMax, style: { width: '110px' } });
  descMax.addEventListener('change', () => saveSetting({ descriptionMax: Number(descMax.value) }));
  const count = h('input.input.mono', { type: 'number', min: 3, max: 20, value: S.settings.imageCount, style: { width: '110px' } });
  count.addEventListener('change', () => saveSetting({ imageCount: Number(count.value) }));
  const instr = h('textarea.input', { placeholder: 'Ex.: descrições em tom informal; prefira categorias amplas como "Tecnologia".', style: { minHeight: '80px' } }, S.settings.claudeInstructions || '');
  instr.addEventListener('change', () => saveSetting({ claudeInstructions: instr.value }));
  sec.append(h('div.card',
    settingRow('Sugerir ao importar', 'Começa sozinho assim que a pasta é lida. Dá para pedir de novo na revisão.', switchSetting('claudeOn')),
    settingRow('Modelo', 'Deixe vazio para usar o padrão do seu Claude Code.', model),
    settingRow('Tamanho da descrição', 'Máximo de caracteres.', descMax),
    settingRow('Imagens de capa', 'Quantas pedir por vez.', count),
    h('div.setting-row', { style: { flexDirection: 'column', alignItems: 'stretch' } }, h('div.info', h('div.label', 'Instruções extras'), h('div.desc', 'Vão junto em todo pedido.')), instr)));
  return sec;
}

function setConversion() {
  const u = S.tg?.user;
  const premium = !!u?.premium;
  const sec = h('section', h('h2', 'Conversão de vídeo'));
  sec.append(h(`div.banner.${premium ? 'ok' : 'info'}`, icon(premium ? 'star' : 'info'),
    h('div.grow',
      h('div.title', u ? (premium ? `${u.name} tem Telegram Premium: até 4 GB por arquivo` : `${u.name} não tem Telegram Premium: até 2 GB por arquivo`) : 'Conecte a conta para saber o limite por arquivo'),
      h('div.text', 'Vídeos maiores que o limite são reduzidos na conversão para caber. PDFs, áudios e outros arquivos maiores que o limite ficam de fora (o app avisa).'))));
  const summary = h('div.small.muted');
  const updateSummary = () => {
    const crf = { high: 19, balanced: 22, small: 25 }[S.settings.quality] ?? 22;
    const preset = { fast: 'faster', medium: 'medium', slow: 'slow' }[S.settings.speed] || 'faster';
    const res = S.settings.maxHeight ? `até ${S.settings.maxHeight}p` : 'resolução original';
    clear(summary, h('b', 'Resultado: '), `MP4 · H.264 CRF ${crf}, preset ${preset}, ${res} · AAC estéreo ${S.settings.audioBitrate} kbps · "faststart" (começa a tocar na hora).`);
  };
  sec.append(h('div.card',
    settingRow('Qualidade da imagem', 'Usada quando o vídeo precisa ser convertido (número menor = imagem melhor e arquivo maior). Vídeos que já estão em H.264 são copiados sem perder nada.',
      segSetting('quality', [['high', 'Alta'], ['balanced', 'Equilibrada'], ['small', 'Arquivo menor']], updateSummary)),
    settingRow('Resolução máxima', 'Vídeos maiores são reduzidos (proporção mantida); menores nunca são aumentados.', segSetting('maxHeight', [[0, 'Original'], [1080, '1080p'], [720, '720p'], [480, '480p']], updateSummary)),
    settingRow('Velocidade da conversão', 'Mais lento comprime melhor, mas demora mais.', segSetting('speed', [['fast', 'Rápida'], ['medium', 'Normal'], ['slow', 'Lenta']], updateSummary)),
    settingRow('Qualidade do som', 'O som é convertido para AAC estéreo quando não é AAC/MP3 ou tem mais de 2 canais.', segSetting('audioBitrate', [[128, '128 kbps'], [160, '160 kbps'], [192, '192 kbps'], [256, '256 kbps']], updateSummary)),
    settingRow('Se o vídeo passar do limite', `Reduzir: o app calcula a taxa que cabe em ${premium ? '4' : '2'} GB. Parar: nada é enviado e você decide.`, segSetting('oversize', [['fit', 'Reduzir para caber'], ['ask', 'Parar e avisar']])),
    h('div', { style: { padding: '12px 18px' } }, summary)));
  updateSummary();
  return sec;
}

function setShare() {
  return h('section', h('h2', 'Configurar o Pergamus (app de quem estuda)'),
    h('div.card.pad.col', { style: { gap: '14px' } },
      h('p.muted', 'Gere um arquivo com as credenciais do aplicativo e o canal. No Pergamus, use "Usar arquivo de configuração" e depois é só escanear o QR code com o celular.'),
      h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', 'Guarde este arquivo com cuidado'), h('div.text', 'Ele contém o api_hash. Não contém a sua sessão nem a sua senha do Telegram.'))),
      h('div.row', busyButton('Gerar arquivo de configuração', { kind: 'primary', iconName: 'file-out', busyLabel: 'Salvando…' }, async () => {
        const r = await api.setup.export();
        if (r?.canceled) return;
        if (r?.error) toast('error', r.error); else toast('success', 'Arquivo salvo. Leve-o para o computador onde o Pergamus vai rodar.');
      }))),
    h('div.card.pad.col', h('h3', 'Passo a passo'),
      h('ol.howto',
        h('li', 'Instale o Pergamus (Windows, Mac ou Linux).'),
        h('li', 'Na tela de boas-vindas, clique em ', h('b', 'Usar arquivo de configuração'), ' e escolha o arquivo gerado aqui.'),
        h('li', 'Aparece um QR code: no celular, Telegram → Configurações → Dispositivos → Conectar dispositivo.'),
        h('li', 'Pronto: os cursos aparecem e o app lembra do login.'))));
}

function setAbout() {
  return h('section', h('h2', 'Sobre'), h('div.card.pad.col',
    h('p', 'O Pergamus Admin cadastra cursos pessoais num canal privado do Telegram: lê pastas de qualquer jeito, organiza com a ajuda do Claude, envia vídeos (convertendo quando preciso), PDFs, áudios e arquivos, e publica o catálogo que o Pergamus lê.'),
    h('p.muted', `Versão ${S.info.version}`),
    h('div.row', button('Página do projeto', { iconName: 'external', onClick: () => api.openExternal('https://github.com/luiscriativo/pergamus') }))));
}

function diagView() {
  return {
    el: diagnosticsView({
      showHeader: false,
      onFix: async (id) => {
        if (id === 'publish') { const r = await api.catalog.publish(); if (r?.error) toast('error', r.error); return; }
        if (id === 'retry-uploads') { await api.queue.retryAll(); return; }
        if (id === 'settings:claude') { go('settings', { section: 'claude' }); return; }
        if (id.startsWith('settings:') || id === 'login') go('settings', { section: 'telegram' });
      },
      howItWorks: 'O Admin guarda tudo num <b>canal privado do Telegram</b>: cada vídeo, PDF, áudio ou arquivo de aula é uma mensagem, cada capa é uma foto, e o <b>catálogo</b> (cursos, módulos, aulas e textos) é um arquivo compactado fixado no canal. Toda alteração é salva primeiro neste computador e publicada no canal em seguida; o Pergamus confere o catálogo e mostra as novidades sozinho.',
    }),
    title: 'Diagnóstico',
  };
}

// ── Boas-vindas ──────────────────────────────────────────────────────────

function needsWelcome() {
  const st = S.tg;
  if (!st) return false;
  if (welcomeStep) return true;
  if (!st.hasCredentials) { welcomeStep = 'credentials'; return true; }
  if (st.state === 'logged-out') { welcomeStep = 'login'; return true; }
  if (st.state === 'ready' && !st.channelId) { welcomeStep = 'channel'; return true; }
  return false;
}

function renderWelcome() {
  welcomeLogin?.dispose();
  welcomeLogin = null;
  const steps = [['credentials', 'Credenciais'], ['login', 'Conta'], ['channel', 'Canal'], ['claude', 'Claude']];
  const idx = steps.findIndex(([k]) => k === welcomeStep);
  const stepper = h('div.steps', steps.flatMap(([, label], i) => [i ? h('div.sep') : null, h(`div.step${i === idx ? '.active' : i < idx ? '.done' : ''}`, h('span.num', i < idx ? icon('check') : `0${i + 1}`), label)]));
  let body;
  if (welcomeStep === 'credentials') {
    body = credentialsForm({ settings: S.settings, showImport: true, onSaved: async (st) => { S.tg = st || await api.tg.status(); advance(); } });
  } else if (welcomeStep === 'login') {
    welcomeLogin = loginPanel({ accountHint: 'Entre com a conta que administra o canal dos cursos.', onLoggedIn: async () => { S.tg = await api.tg.status(); advance(); } });
    body = welcomeLogin.el;
  } else if (welcomeStep === 'channel') {
    body = h('div.col', { style: { gap: '12px' } },
      h('p.muted', 'Escolha o canal privado onde os cursos ficarão. Se ainda não tem, crie no Telegram: Novo canal → Privado (pode ser só seu).'),
      channelPicker({ selectedId: S.tg?.channelId, requireAdmin: true, onSelected: async () => { S.tg = await api.tg.status(); welcomeStep = 'claude'; renderWelcome(); } }).el);
  } else {
    body = h('div.col', { style: { gap: '12px' } },
      h('p.muted', 'Opcional, mas é o que deixa a importação mágica: com o Claude Code instalado e logado neste computador, o Admin sugere capa, descrição e corrige a estrutura de cada curso.'),
      claudeStatusCard(),
      h('div.row', button('Começar', { kind: 'primary', iconName: 'check', onClick: finishWelcome })));
  }
  clear(root, h('div.welcome', h('div.titlebar'),
    h('div.welcome-wrap', h('div.welcome-card',
      h('div.row', { style: { gap: '16px' } }, h('img.app-logo.big', { src: '../../assets/icon-256.png', alt: '' }),
        h('div', h('h1.display', 'Boas-vindas ao Pergamus Admin'), h('p.muted', 'Organize seus cursos num canal privado do Telegram — o Pergamus mostra tudo pronto para estudar.'))),
      stepper, body,
      idx > 0 ? h('div.row', button('Voltar', { kind: 'ghost', iconName: 'arrow-left', onClick: () => { welcomeStep = steps[idx - 1][0]; renderWelcome(); } })) : null))));
}

function advance() {
  const st = S.tg;
  if (!st?.hasCredentials) welcomeStep = 'credentials';
  else if (st.state !== 'ready') welcomeStep = 'login';
  else if (!st.channelId) welcomeStep = 'channel';
  else welcomeStep = 'claude';
  renderWelcome();
}

function finishWelcome() {
  welcomeStep = null;
  api.settings.set({ welcomeDone: true });
  toast('success', 'Tudo pronto! Importe o primeiro curso.');
  S.view = { name: 'courses', params: {} };
  render();
}

// ── Início ───────────────────────────────────────────────────────────────

let busyEl = null;
async function boot() {
  S.info = await api.info();
  document.documentElement.classList.add(`platform-${S.info.platform}`);
  watchTheme(S.info.theme);
  const [settings, tg, cat, jobs, draft] = await Promise.all([api.settings.get(), api.tg.status(), api.catalog.get(), api.queue.list(), api.importer.current()]);
  Object.assign(S, { settings, tg, catalog: cat.catalog, catStatus: cat.status, jobs, draft: draft && !draft.error ? draft : null });
  installPasswordPrompt();
  await initUpdates();

  api.on('tg:status', (st) => {
    const prev = S.tg;
    S.tg = st;
    if (welcomeStep) { if (welcomeStep === 'login' && st.state === 'ready') advance(); return; }
    if (needsWelcome()) { render(); return; }
    refreshRail();
    if ((prev?.state !== st.state || prev?.channel?.id !== st.channel?.id) && !['import', 'course'].includes(S.view.name)) renderMain();
  });
  api.on('catalog', (c) => {
    S.catalog = c;
    if (welcomeStep) return;
    if (current?.refresh) current.refresh(); else if (S.view.name !== 'import') renderMain();
  });
  api.on('catalog:status', (s) => {
    const prev = S.catStatus;
    S.catStatus = s;
    if (welcomeStep) return;
    refreshRail();
    const bannerChanged = prev?.state !== s.state || !!prev?.conflict !== !!s.conflict;
    if (bannerChanged) { const b = root.querySelector('.banners'); if (b) b.replaceWith(bannersEl()); }
    if (S.view.name === 'courses' && !S.catalog) renderMain();
  });
  api.on('queue:job', (job) => {
    const i = S.jobs.findIndex((j) => j.id === job.id);
    if (i >= 0) S.jobs[i] = job; else S.jobs.push(job);
    if (current?.updateJob) current.updateJob(job);
  });
  api.on('queue:removed', (id) => { S.jobs = S.jobs.filter((j) => j.id !== id); current?.refresh?.(); });
  api.on('queue:reset', (jobs) => { S.jobs = jobs; current?.refresh?.(); });
  api.on('queue:summary', (s) => {
    const changed = S.queueSummary.active !== s.active || S.queueSummary.errors !== s.errors || S.queueSummary.interrupted !== s.interrupted;
    S.queueSummary = s;
    if (changed && !welcomeStep) refreshRail();
  });
  api.on('import:draft', (d) => { onDraftEvent(d); refreshRail(); });
  api.on('import:progress', onImportProgress);
  api.on('claude:progress', onClaudeProgress);
  api.on('toast', ({ kind, message }) => toast(kind, message));
  api.on('busy', (b) => {
    busyEl?.remove();
    busyEl = b ? h('div.busy-overlay', h('div.box', icon('loader', 'spin'), b.message)) : null;
    if (busyEl) document.body.append(busyEl);
  });

  // Arrastar uma pasta para a janela em qualquer tela: importa
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
  document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    if (e.defaultPrevented && e.target.closest?.('.dropzone, .stack')) return;
    if (welcomeStep) return;
    const p = filesFromDrop(e)[0];
    if (p && !e.target.closest?.('.dropzone')) startImport(p);
  });
  document.addEventListener('keydown', (e) => {
    if (isTyping(e)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); pickAndImport(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && S.view.name === 'courses') { e.preventDefault(); root.querySelector('.search input')?.focus(); }
  });
  // Ganchos para os testes no app rodando (só em desenvolvimento)
  if (S.info.dev) window.__pergamus = { S, go, startImport };
  render();
}

boot();
