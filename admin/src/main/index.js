// Pergamus Admin — processo principal do app de cadastro de cursos.
'use strict';

const { app, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AppCore, applyDevProfile } = require('./shared/app-core');
const { friendlyError, userError, isCancel } = require('./shared/errors');
const { plural, formatBytes } = require('./shared/format');
const { serializeCatalog, catalogSizeStatus } = require('./shared/catalog');
const { catalogStats, categories, tagsOf, findLesson, normalize } = require('./shared/catalog-view');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { CatalogStore } = require('./catalog-store');
const { UploadQueue, uploadLimit } = require('./upload-queue');
const importer = require('./importer');
const { applyOps, shortIds } = require('./plan-ops');
const claude = require('./claude');
const covers = require('./covers');
const tools = require('./tools');
const media = require('./media');
const cleanup = require('./channel-cleanup');

applyDevProfile();
// Identidade no Windows (barra de tarefas e notificações). A versão de desenvolvimento
// (electron.exe) usa outra, senão o Windows mostra o ícone do Electron no lugar do app.
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'io.github.luiscriativo.pergamus-admin' : 'io.github.luiscriativo.pergamus-admin.dev');
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const core = new AppCore({
  appName: 'Pergamus Admin',
  defaults: {
    theme: 'dark', quality: 'balanced', maxHeight: 1080, speed: 'fast', audioBitrate: 160, oversize: 'fit',
    claudeOn: true, claudePath: '', claudeModel: '', descriptionMax: 400, imageCount: 10, claudeInstructions: '', lastFolder: '',
  },
  settingsRules: {
    quality: (v) => { if (!['high', 'balanced', 'small'].includes(v)) throw new Error('Qualidade inválida'); return v; },
    maxHeight: (v) => { const n = Number(v); if (![0, 2160, 1080, 720, 480].includes(n)) throw new Error('Resolução inválida'); return n; },
    speed: (v) => { if (!['fast', 'medium', 'slow'].includes(v)) throw new Error('Velocidade inválida'); return v; },
    oversize: (v) => { if (!['fit', 'ask'].includes(v)) throw new Error('Opção inválida'); return v; },
    audioBitrate: (v) => { const n = Number(v); if (![128, 160, 192, 256].includes(n)) throw new Error('Taxa de áudio inválida'); return n; },
    claudeOn: (v) => !!v,
    claudePath: (v) => { const p = String(v || '').trim(); if (p && !fs.existsSync(p)) throw new Error('Esse arquivo não existe.'); return p; },
    claudeModel: (v) => String(v || '').trim().slice(0, 60),
    descriptionMax: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 120 || n > 1500) throw new Error('Use um tamanho entre 120 e 1500 caracteres.'); return n; },
    imageCount: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 3 || n > 20) throw new Error('Use entre 3 e 20 imagens.'); return n; },
    claudeInstructions: (v) => String(v || '').slice(0, 1000),
  },
  rendererDir: path.join(__dirname, '..', 'renderer'),
  preload: path.join(__dirname, 'preload.js'),
  icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
  window: { width: 1440, height: 900, minWidth: 1100, minHeight: 700 },
  extraChecks: () => adminChecks(),
  isBusy: () => (queue?.isBusy() ? 'Há arquivos sendo enviados.' : null),
});

const convertSettings = () => ({ quality: core.settings.get('quality'), maxHeight: core.settings.get('maxHeight'), speed: core.settings.get('speed'), audioBitrate: core.settings.get('audioBitrate'), oversize: core.settings.get('oversize') });
const isPremium = () => !!core.telegram.status?.user?.premium;
const claudeExe = () => claude.findClaude(core.settings.get('claudePath'));
let store;
let queue;
let sources; // courseId → pasta de origem (só neste computador)
let quitConfirmed = false;

const userDir = (...p) => path.join(app.getPath('userData'), ...p);
const suggestionsDir = () => userDir('sugestoes');

// ── Legendas das mensagens no canal (para quem abrir o canal no Telegram) ─

function captionFor(job) {
  const found = store.findItem(job.target);
  if (!found) return job.label;
  const { course, lesson, item } = found;
  const extra = item.title && item.title !== lesson.title ? ` · ${item.title}` : '';
  return `📚 ${course.title} — ${lesson.title}${extra}`;
}

// ── Diagnóstico extra ────────────────────────────────────────────────────

async function adminChecks() {
  const checks = [];
  const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix });
  try {
    const v = await media.ffmpegVersion();
    add('Ferramentas', 'ffmpeg', 'Conversor de vídeo (ffmpeg)', 'ok', `Versão ${v}.`, null);
  } catch (err) {
    add('Ferramentas', 'ffmpeg', 'Conversor de vídeo (ffmpeg)', 'error', friendlyError(err), null);
  }
  const exe = claudeExe();
  if (!core.settings.get('claudeOn')) add('Ferramentas', 'claude', 'Sugestões com o Claude', 'warn', 'Desligadas em Configurações › Claude.', { id: 'settings:claude', label: 'Configurar' });
  else if (!exe) add('Ferramentas', 'claude', 'Sugestões com o Claude', 'warn', 'Não encontrei o Claude Code (claude). Sem ele dá para cadastrar tudo, só que sem capa, descrição e revisão automáticas.', { id: 'settings:claude', label: 'Configurar' });
  else {
    const v = claude.claudeVersion(exe);
    add('Ferramentas', 'claude', 'Sugestões com o Claude', v ? 'ok' : 'warn', v ? `Claude Code ${v} (${exe}).` : `Encontrado em ${exe}, mas não respondeu ao "--version".`, v ? null : { id: 'settings:claude', label: 'Configurar' });
  }
  const ch = core.telegram.channelInfo;
  if (ch && core.telegram.channel) {
    add('Telegram', 'admin', 'Permissão para publicar', ch.canPost ? 'ok' : 'error', ch.canPost ? 'Esta conta pode postar no canal.' : 'Esta conta não é administradora do canal: não consegue publicar.', ch.canPost ? null : { id: 'settings:channel', label: 'Escolher outro canal' });
  }
  if (store) {
    const st = store.publicStatus();
    const map = {
      synced: ['ok', `Publicado (revisão ${st.revision})${st.publishedAt ? ` às ${new Date(st.publishedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : ''}.`],
      empty: ['warn', 'O canal ainda não tem catálogo: ele é criado ao enviar o primeiro curso.'],
      pending: ['busy', 'Alterações aguardando publicação…'],
      publishing: ['busy', 'Publicando…'],
      error: ['error', st.error || 'Falha ao publicar.'],
      offline: ['error', st.error || 'Sem conexão.'],
      conflict: ['warn', 'O catálogo foi alterado em outro computador. Escolha qual versão manter.'],
      loading: ['busy', 'Carregando…'],
      idle: ['warn', 'Aguardando a conexão com o canal.'],
    }[st.state] || ['warn', st.state];
    if (store.catalog) {
      const s = catalogStats(store.catalog);
      map[1] += ` ${plural(s.courses, 'curso', 'cursos')}, ${plural(s.lessons, 'aula', 'aulas')}.`;
    }
    add('Catálogo', 'catalog', 'Catálogo no canal', map[0], map[1], st.state === 'error' || st.state === 'offline' ? { id: 'publish', label: 'Publicar agora' } : null);
    if (store.catalog) {
      let bytes = 0;
      try { bytes = serializeCatalog(store.catalog).length; } catch { /* catálogo inválido: o item acima já avisa */ }
      if (bytes) {
        const lv = catalogSizeStatus(bytes);
        const detail = lv.level === 'ok' ? `${formatBytes(bytes)} compactado. Publica e abre rápido no Pergamus.`
          : `${formatBytes(bytes)} compactado. Ainda funciona, mas cada publicação demora mais e o Pergamus baixa o arquivo todo a cada novidade.`;
        add('Catálogo', 'catalog-size', 'Tamanho do catálogo', lv.state, detail, null);
      }
    }
  }
  if (queue) {
    const q = queue.summary();
    add('Catálogo', 'queue', 'Envios', q.errors || q.interrupted ? 'warn' : 'ok',
      q.active ? `${plural(q.active, 'arquivo', 'arquivos')} na fila.` : q.errors || q.interrupted ? `${plural(q.errors + q.interrupted, 'envio precisa', 'envios precisam')} de atenção.` : 'Nada pendente.',
      q.errors || q.interrupted ? { id: 'retry-uploads', label: 'Tentar de novo' } : null);
  }
  return checks;
}

// ── Importação de um curso ───────────────────────────────────────────────

/** Item de aula (rascunho) a partir de um arquivo escolhido à mão. Pastas viram .zip (allowDir). */
function draftItemFromPath(p, root, allowDir = false) {
  const st = fs.statSync(p);
  const name = path.basename(p);
  const inRoot = root && path.resolve(p).startsWith(path.resolve(root) + path.sep);
  const rel = inRoot ? path.relative(root, p).split(path.sep).join('/') : '';
  const id = crypto.randomUUID();
  if (st.isDirectory()) {
    if (!allowDir) return null;
    const size = require('./zip').listFiles(p).reduce((n, f) => n + fs.statSync(f.abs).size, 0);
    return { id, kind: 'file', title: importer.cleanTitle(name), rel, path: p, size, ext: 'zip', bundle: true, subtitles: [] };
  }
  const kind = importer.classify(name);
  if (!kind) return null;
  const ext = importer.extOf(name);
  const k = kind === 'subtitle' ? 'file' : kind === 'text' && st.size > 2 * 1024 * 1024 ? 'file' : kind;
  return { id, kind: k, title: importer.cleanTitle(name, { isFile: true }), rel, path: p, size: st.size, ext, needsConvert: k === 'video' && !['mp4', 'm4v'].includes(ext), subtitles: [] };
}

/** Lê o texto dos itens de texto adicionados à mão. */
async function fillDraftTexts(items) {
  for (const it of items) if (it.kind === 'text' && it.path) it.text = await require('./richtext').fileToMarkdown(it.path).catch(() => '');
  return items;
}

/** A importação em andamento (uma por vez). */
let session = null;

function publicDraft() {
  if (!session) return null;
  const d = session.draft;
  return {
    ...d,
    stats: importer.draftStats(d),
    suggestion: session.suggestion,
    questions: session.questions,
    covers: session.covers,
    cover: session.cover,
    claude: session.claude,
    hasBefore: !!session.before,
    duplicateOf: session.duplicateOf,
  };
}

const sendDraft = () => core.send('import:draft', publicDraft());

async function startImport(folder) {
  if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw userError('Escolha uma pasta que exista.', 'NOT_FOUND');
  cancelImport();
  core.settings.set({ lastFolder: path.dirname(folder) });
  const ac = new AbortController();
  session = { id: crypto.randomUUID(), draft: null, suggestion: null, questions: [], covers: [], cover: null, claude: { state: 'idle', log: [] }, ac, before: null };
  const mine = session;
  covers.cleanSuggestions(suggestionsDir());
  core.send('import:progress', { stage: 'scanning', files: 0, dirs: 0, bytes: 0, folder });
  const draft = await importer.importFolder(folder, {
    signal: ac.signal,
    onProgress: (p) => core.send('import:progress', { stage: 'scanning', ...p, folder }),
  });
  if (session !== mine) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
  session.draft = draft;
  // Mesmo nome de pasta ou mesmo título (sem ligar para maiúsculas e acentos): provavelmente já foi enviado
  const same = (a, b) => !!a && !!b && normalize(a) === normalize(b);
  const existing = store?.catalog?.courses.find((c) => same(c.sourceName, draft.sourceName) || same(c.title, draft.title));
  session.duplicateOf = existing ? { id: existing.id, title: existing.title } : null;
  if (draft.coverPath) {
    try { session.cover = await covers.prepareLocalImage(draft.coverPath, suggestionsDir()); session.covers.push(session.cover); session.coverPicked = true; } catch { /* sem capa */ }
  }
  core.send('import:progress', { stage: 'done' });
  return publicDraft();
}

function cancelImport() {
  if (!session) return;
  session.ac.abort();
  session.claudeAc?.abort();
  session = null;
}

function requireSession() {
  if (!session?.draft) throw userError('Nenhum curso sendo importado. Escolha a pasta de novo.', 'NO_SESSION');
  return session;
}

/** Sugestões do Claude: metadados, capa e revisão da estrutura. */
async function suggest({ moreImages = false } = {}) {
  const s = requireSession();
  if (s.claude.state === 'running') return publicDraft();
  const exe = claudeExe();
  const ac = new AbortController();
  s.claudeAc = ac;
  s.claude = { state: 'running', log: [], startedAt: Date.now(), mode: moreImages ? 'images' : 'all' };
  sendDraft();
  const progress = (text) => {
    if (session !== s) return;
    s.claude.log = [...s.claude.log.slice(-30), text];
    core.send('claude:progress', { text, log: s.claude.log });
  };
  const opts = {
    categories: categories(store?.catalog?.courses || []).map((c) => c.name),
    tags: tagsOf(store?.catalog?.courses || []).map((t) => t.name),
    descriptionMax: core.settings.get('descriptionMax'),
    imageCount: core.settings.get('imageCount'),
    instructions: core.settings.get('claudeInstructions'),
  };
  try {
    progress('Abrindo o Claude Code…');
    const ids = shortIds(s.draft.modules);
    let prompt = claude.buildPrompt(s.draft, ids.short, opts);
    if (moreImages) {
      prompt = [
        `Curso: "${s.draft.title}"${s.draft.author ? ` de ${s.draft.author}` : ''} (pasta "${s.draft.sourceName}").`,
        `Quero apenas MAIS IMAGENS para a capa: até ${opts.imageCount} URLs diretas de imagens com boa resolução (thumbnail/banner do curso, página de vendas, foto do instrutor) e até 4 páginas.`,
        'Devolva title, author, description, category, tags, operations, questions e summary vazios.',
        s.covers.length ? `Não repita estas (já tenho):\n${s.covers.map((c) => `- ${c.url}`).filter((l) => l !== '- ').join('\n')}` : '',
        'Use só URLs que você realmente viu. Seja rápido.',
      ].join('\n');
    }
    const raw = await claude.runClaude({ exe, prompt, model: core.settings.get('claudeModel'), workDir: userDir('claude'), onProgress: progress, signal: ac.signal });
    if (session !== s) return null;
    const sug = claude.cleanSuggestion(raw, { descriptionMax: opts.descriptionMax });
    if (!moreImages) {
      s.before = s.before || JSON.parse(JSON.stringify({ draft: s.draft }));
      const d = s.draft;
      // O que você já editou à mão não é trocado pela sugestão
      const free = (k) => !s.edited?.has(k);
      if (sug.title && free('title')) d.title = sug.title;
      if (sug.author && free('author')) d.author = sug.author;
      if (sug.description && free('description')) d.description = sug.description;
      const canon = canonicalMeta({ category: sug.category, tags: sug.tags });
      if (canon.category && free('category')) d.category = canon.category;
      if (canon.tags.length && free('tags')) d.tags = canon.tags;
      const r = applyOps(d, ids.translate(sug.operations));
      s.suggestion = { summary: sug.summary, applied: r.applied, skipped: r.skipped, at: Date.now() };
      s.questions = sug.questions.map((q, i) => ({ id: `q${i}`, text: q.text, options: q.options.map((o) => ({ label: o.label, operations: ids.translate(o.operations) })), answered: null }));
    }
    s.claude = { state: 'images', log: s.claude.log };
    sendDraft();
    progress(sug.images.length || sug.pages.length ? 'Baixando as imagens sugeridas…' : 'Nenhuma imagem encontrada.');
    const seen = new Set(s.covers.map((c) => c.hash));
    const n = await covers.fetchCandidates({
      images: sug.images, pages: sug.pages, dir: suggestionsDir(), signal: ac.signal, seenHashes: seen,
      onFound: (c) => {
        if (session !== s) return;
        s.covers.push(c);
        // Escolhe sozinho a melhor candidata (maior, com formato de capa) até o usuário escolher
        if (!s.coverPicked) s.cover = bestCover(s.covers);
        sendDraft();
      },
    });
    if (session !== s) return null;
    s.claude = { state: 'done', log: s.claude.log, images: n };
    sendDraft();
    return publicDraft();
  } catch (err) {
    if (session !== s) return null;
    s.claude = { state: isCancel(err) ? 'idle' : 'error', log: s.claude.log, error: isCancel(err) ? null : friendlyError(err) };
    sendDraft();
    if (!isCancel(err)) throw err;
    return publicDraft();
  } finally {
    if (session === s) s.claudeAc = null;
  }
}

/** Candidata com mais cara de capa: grande e sem formato extremo (faixas finas, ícones). */
function bestCover(list) {
  const score = (c) => {
    const ratio = c.width / Math.max(1, c.height);
    const shape = ratio >= 0.55 && ratio <= 1.9 ? 1 : 0.35;
    return Math.min(c.width * c.height, 1600 * 1600) * shape;
  };
  return [...list].sort((a, b) => score(b) - score(a))[0] || null;
}

function answerQuestion(qid, optionIndex) {
  const s = requireSession();
  const q = s.questions.find((x) => x.id === qid);
  if (!q || q.answered != null) return publicDraft();
  const opt = q.options[optionIndex];
  if (!opt) return publicDraft();
  applyOps(s.draft, opt.operations);
  q.answered = optionIndex;
  return publicDraft();
}

function undoSuggestion() {
  const s = requireSession();
  if (!s.before) return publicDraft();
  s.draft = s.before.draft;
  s.before = null;
  s.suggestion = null;
  s.questions = [];
  return publicDraft();
}

const META_FIELDS = ['title', 'author', 'category', 'year', 'description', 'tags'];

function cleanMeta(patch) {
  const out = {};
  for (const k of META_FIELDS) {
    if (!(k in (patch || {}))) continue;
    const v = patch[k];
    if (k === 'year') { const n = Number(v); out.year = v === '' || v == null ? null : (Number.isInteger(n) && n >= 1950 && n <= 2100 ? n : null); } else if (k === 'tags') {
      // "#Python, python , web" → ['Python', 'web']: sem # e sem repetir a mesma tag com outra grafia
      const seen = new Set();
      out.tags = (Array.isArray(v) ? v : String(v).split(/[,;\n]/)).map((t) => String(t).trim().replace(/^#+/, '').trim()).filter((t) => {
        const key = t.toLocaleLowerCase('pt-BR');
        if (!t || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 10);
    }
    else out[k] = String(v ?? '').trim();
  }
  return canonicalMeta(out);
}

/** Categoria e tags com a grafia que já existe no canal ("fotografia" vira "Fotografia"), para não duplicar. */
function canonicalMeta(meta) {
  const courses = store?.catalog?.courses || [];
  if (meta.category) {
    const hit = categories(courses).find((c) => normalize(c.name) === normalize(meta.category));
    if (hit) meta.category = hit.name;
  }
  if (Array.isArray(meta.tags) && meta.tags.length) {
    const known = new Map(tagsOf(courses).map((t) => [normalize(t.name), t.name]));
    meta.tags = meta.tags.map((t) => known.get(normalize(t)) || t);
  }
  return meta;
}

/** Vira curso no catálogo + fila de envio dos arquivos. */
async function commitImport() {
  const s = requireSession();
  const d = s.draft;
  if (!d.title.trim()) throw userError('Dê um título ao curso antes de enviar.', 'NO_TITLE');
  const visible = d.modules.flatMap((m) => m.lessons.filter((l) => !l.hidden));
  if (!visible.length) throw userError('Não há nenhuma aula para enviar (todas estão ocultas ou vazias).', 'EMPTY');
  if (!core.telegram.channel) throw userError('Conecte o Telegram e escolha o canal antes de enviar.', 'NO_CHANNEL');
  // Antes de mandar a capa: sem o catálogo carregado o curso não seria salvo (e a capa ficaria solta no canal)
  if (!store.catalog) throw userError('O catálogo do canal ainda não foi carregado. Confira a conexão e tente de novo.', 'NO_CATALOG');
  if (store.publicStatus().conflict) throw userError('Resolva primeiro o conflito do catálogo (aviso no topo).', 'CONFLICT');
  s.claudeAc?.abort(); // sugestões que ainda não chegaram ficam de fora
  const limit = uploadLimit(isPremium());
  core.send('busy', { message: 'Criando o curso…' });
  try {
    let cover = null;
    if (s.cover?.file && fs.existsSync(s.cover.file)) {
      core.send('busy', { message: 'Enviando a capa para o canal…' });
      cover = await core.telegram.sendPhoto(fs.readFileSync(s.cover.file), `🖼 Capa — ${d.title}`);
    }
    const jobs = [];
    const course = {
      title: d.title.trim(), author: d.author || '', category: d.category || '', year: d.year ?? null, description: d.description || '', tags: d.tags || [],
      cover, sourceName: d.sourceName || '',
      modules: d.modules.map((m) => ({
        id: m.id, title: m.title || '',
        lessons: m.lessons.map((l) => ({
          id: l.id, title: l.title, text: l.text || '', hidden: !!l.hidden, source: l.rel || '',
          items: l.items.map((it) => {
            const base = { id: it.id, kind: it.kind, title: it.title || '', file: null, text: it.kind === 'text' ? (it.text || '') : '', durationSec: it.durationSec || 0, source: it.rel || '' };
            // Arquivos que não são vídeo não podem passar do limite (vídeos são reduzidos na conversão)
            if (it.kind !== 'text' && it.kind !== 'video' && it.size > limit) base.tooBig = true;
            return base;
          }),
        })),
      })),
    };
    for (const m of course.modules) for (const l of m.lessons) l.items = l.items.filter((it) => !it.tooBig);
    const saved = store.saveCourse(course);
    sources[saved.id] = d.sourcePath;
    writeJsonAtomic(userDir('sources.json'), sources);
    // Ocultas também vão: o Admin pode mostrar depois sem precisar da pasta
    for (const m of d.modules) {
      for (const l of m.lessons) {
        for (const it of l.items) {
          if (it.kind === 'text' || (it.kind !== 'video' && it.size > limit)) continue;
          jobs.push({ kind: it.kind === 'video' ? 'video' : it.bundle ? 'bundle' : 'file', file: it.path, size: it.size, target: { courseId: saved.id, lessonId: l.id, itemId: it.id }, label: `${saved.title} — ${l.title}${it.title && it.title !== l.title ? ` · ${it.title}` : ''}` });
        }
      }
    }
    if (jobs.length) queue.add(jobs);
    const skipped = d.modules.flatMap((m) => m.lessons.flatMap((l) => l.items)).filter((it) => it.kind !== 'text' && it.kind !== 'video' && it.size > limit);
    session = null;
    covers.cleanSuggestions(suggestionsDir()); // a capa já foi enviada
    return { ok: true, courseId: saved.id, jobs: jobs.length, skipped: skipped.map((it) => `${path.basename(it.path)} (${formatBytes(it.size)})`) };
  } finally {
    core.send('busy', null);
  }
}

// ── Cursos já cadastrados ────────────────────────────────────────────────

async function setCourseCover(courseId, source) {
  const c = store.getCourse(courseId);
  if (!c) throw userError('Este curso não existe mais.', 'NOT_FOUND');
  let file = null;
  if (source?.kind === 'file') file = (await covers.prepareLocalImage(source.path, suggestionsDir())).file;
  else if (source?.kind === 'suggestion') file = source.file;
  core.send('busy', { message: 'Enviando a capa…' });
  try {
    const ref = source?.kind === 'remove' ? null : await core.telegram.sendPhoto(fs.readFileSync(file), `🖼 Capa — ${c.title}`);
    const old = c.cover?.messageId;
    store.updateCourse(courseId, { cover: ref });
    if (old) core.telegram.deleteMessages([old]).catch(() => {});
    return { ok: true };
  } finally {
    core.send('busy', null);
  }
}

/** Remove aulas/itens/cursos e (se pedido) apaga do canal os arquivos que só eles usavam. */
async function cleanChannel(removedCourses) {
  const { ids, kept } = cleanup.messagesToDelete(removedCourses, store.catalog);
  if (!ids.length) return { deleted: 0, failed: 0, kept };
  try {
    const r = await cleanup.deleteInBatches(core.telegram, ids, {
      onProgress: ({ done, total }) => { if (total > 100) core.send('busy', { message: `Apagando do canal… ${done} de ${total}` }); },
    });
    return { deleted: r.deleted, failed: r.failed, kept, error: r.error ? friendlyError(r.error) : null };
  } finally {
    if (ids.length > 100) core.send('busy', null);
  }
}

async function deleteCourse(id, { deleteMessages }) {
  const c = store.getCourse(id);
  if (!c) return { ok: true };
  queue.cancelForTarget((t) => t.courseId === id);
  store.removeCourse(id);
  delete sources[id];
  writeJsonAtomic(userDir('sources.json'), sources);
  if (!deleteMessages) return { ok: true };
  return { ok: true, ...(await cleanChannel([c])) };
}

/** Operações de estrutura num curso cadastrado. Remoções podem apagar os arquivos do canal. */
async function courseOps(id, ops, { deleteMessages = true } = {}) {
  const before = store.getCourse(id);
  if (!before) throw userError('Este curso não existe mais.', 'NOT_FOUND');
  const removed = { lessons: [], items: [] };
  for (const o of ops || []) {
    if (o.op === 'removeLesson') { const f = findLesson(before, o.id); if (f) removed.lessons.push(f.lesson); }
    if (o.op === 'removeItem') { const f = findLesson(before, o.lessonId); const it = f?.lesson.items.find((x) => x.id === o.itemId); if (it) removed.items.push(it); }
  }
  const r = store.editCourse(id, (c) => applyOps(c, ops));
  for (const l of removed.lessons) queue.cancelForTarget((t) => t.lessonId === l.id);
  for (const it of removed.items) queue.cancelForTarget((t) => t.itemId === it.id);
  let clean = null;
  if (deleteMessages && (removed.lessons.length || removed.items.length)) clean = await cleanChannel([cleanup.asCourse(removed)]);
  return { ok: true, ...r, clean };
}

/** Reenvia os itens de um curso que ficaram sem arquivo (falha, app fechado no meio). */
function retryPending(courseId) {
  const c = store.getCourse(courseId);
  if (!c) throw userError('Este curso não existe mais.', 'NOT_FOUND');
  const root = sources[courseId];
  if (!root || !fs.existsSync(root)) throw userError('A pasta original deste curso não foi encontrada neste computador. Conecte o disco ou a pasta de rede e tente de novo.', 'NO_SOURCE');
  const busy = new Set(queue.list().filter((j) => !['done', 'error', 'canceled', 'interrupted'].includes(j.stage)).map((j) => j.target?.itemId));
  const jobs = [];
  const missing = [];
  for (const m of c.modules) {
    for (const l of m.lessons) {
      for (const it of l.items) {
        if (it.kind === 'text' || it.file || busy.has(it.id) || !it.source) continue;
        const p = path.join(root, ...it.source.split('/'));
        if (!fs.existsSync(p)) { missing.push(it.source); continue; }
        const isDir = fs.statSync(p).isDirectory();
        jobs.push({ kind: it.kind === 'video' ? 'video' : isDir ? 'bundle' : 'file', file: p, size: isDir ? 0 : fs.statSync(p).size, target: { courseId, lessonId: l.id, itemId: it.id }, label: `${c.title} — ${l.title}` });
      }
    }
  }
  // Os que já estavam com erro na fila saem para não duplicar
  for (const j of queue.list().filter((x) => ['error', 'interrupted', 'canceled'].includes(x.stage) && x.target?.courseId === courseId)) queue.remove(j.id);
  if (jobs.length) queue.add(jobs);
  return { ok: true, queued: jobs.length, missing: missing.length };
}

async function exportSetup() {
  const apiId = Number(core.settings.get('apiId'));
  const apiHash = core.settings.get('apiHash');
  const channelId = core.settings.get('channelId');
  if (!apiId || !apiHash || !channelId) return { ok: false, error: 'Configure as credenciais e escolha o canal antes de gerar o arquivo.' };
  const r = await dialog.showSaveDialog(core.win, {
    title: 'Salvar configuração para o Pergamus',
    defaultPath: path.join(app.getPath('desktop'), 'configuracao.pergamus'),
    filters: [{ name: 'Configuração do Pergamus', extensions: ['pergamus'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  const data = { kind: 'pergamus-setup', version: 1, apiId, apiHash, channelId: String(channelId), channelTitle: core.settings.get('channelTitle') || '' };
  fs.writeFileSync(r.filePath, JSON.stringify(data, null, 2));
  return { ok: true, file: r.filePath };
}

// ── IPC ──────────────────────────────────────────────────────────────────

function registerIpc() {
  const handle = (ch, fn) => core.handle(ch, fn);
  handle('catalog:get', () => ({ catalog: store.catalog, status: store.publicStatus() }));
  handle('catalog:reload', () => store.load());
  handle('catalog:publish', () => store.publishNow());
  handle('catalog:resolveConflict', (choice) => store.resolveConflict(choice));

  handle('import:pickFolder', async () => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Escolher a pasta do curso', defaultPath: core.settings.get('lastFolder') || undefined, properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('import:start', async (folder) => ({ ok: true, draft: await startImport(folder) }));
  handle('import:current', () => publicDraft());
  handle('import:cancel', () => { cancelImport(); covers.cleanSuggestions(suggestionsDir()); return { ok: true }; });
  // Mexeu à mão: "Desfazer sugestões" sairia junto com o seu trabalho, então deixa de existir
  handle('import:ops', (ops) => { const s = requireSession(); const r = applyOps(s.draft, ops); s.before = null; return { ok: true, ...r, draft: publicDraft() }; });
  handle('import:meta', (patch) => {
    const s = requireSession();
    const clean = cleanMeta(patch);
    Object.assign(s.draft, clean);
    s.edited = new Set([...(s.edited || []), ...Object.keys(clean)]);
    return { ok: true, draft: publicDraft() };
  });
  handle('import:suggest', async (opts) => ({ ok: true, draft: await suggest(opts || {}) }));
  handle('import:stopSuggest', () => { session?.claudeAc?.abort(); return { ok: true }; });
  handle('import:answer', (qid, i) => ({ ok: true, draft: answerQuestion(qid, i) }));
  handle('import:undoSuggestion', () => ({ ok: true, draft: undoSuggestion() }));
  handle('import:setCover', (hash) => { const s = requireSession(); s.coverPicked = true; s.cover = hash ? s.covers.find((c) => c.hash === hash) || null : null; return { ok: true, draft: publicDraft() }; });
  handle('import:coverFromFile', async () => {
    const s = requireSession();
    const r = await dialog.showOpenDialog(core.win, { title: 'Escolher imagem de capa', properties: ['openFile'], filters: [{ name: 'Imagens', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const c = await covers.prepareLocalImage(r.filePaths[0], suggestionsDir());
    if (!s.covers.some((x) => x.hash === c.hash)) s.covers.unshift(c);
    s.cover = c;
    s.coverPicked = true;
    return { ok: true, draft: publicDraft() };
  });
  handle('import:commit', () => commitImport());
  handle('import:openSource', (rel) => {
    const s = requireSession();
    const p = path.join(s.draft.sourcePath, ...String(rel || '').split('/'));
    if (!p.startsWith(s.draft.sourcePath)) return { ok: false };
    shell.showItemInFolder(p);
    return { ok: true };
  });

  // ── Ferramentas da revisão ──
  const workDir = () => userDir('preparados', session?.id || 'x');
  const lessonOf = (lessonId) => {
    const s = requireSession();
    s.before = null; // ferramenta usada: o "Desfazer sugestões" não pode apagar o que ela fez
    for (const m of s.draft.modules) { const l = m.lessons.find((x) => x.id === lessonId); if (l) return l; }
    throw userError('A aula não foi encontrada.', 'NOT_FOUND');
  };
  const busy = (message) => core.send('busy', message ? { message } : null);
  const generatedItem = (kind, title, file) => ({ id: crypto.randomUUID(), kind, title, rel: '', path: file, size: fs.statSync(file).size, ext: path.extname(file).slice(1).toLowerCase(), generated: true, subtitles: [] });

  handle('tool:addFiles', async (lessonId) => {
    lessonOf(lessonId);
    const r = await dialog.showOpenDialog(core.win, { title: 'Adicionar arquivos à aula', defaultPath: session.draft.sourcePath, properties: ['openFile', 'multiSelections'] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const items = await fillDraftTexts(r.filePaths.map((p) => draftItemFromPath(p, session.draft.sourcePath)).filter(Boolean));
    if (!items.length) return { ok: false, error: 'Esses arquivos são de sistema e não entram no curso.' };
    applyOps(session.draft, [{ op: 'addItems', lessonId, items }]);
    return { ok: true, added: items.length, draft: publicDraft() };
  });
  handle('tool:includeIgnored', async (rel, lessonId) => {
    const s = requireSession();
    const p = path.join(s.draft.sourcePath, ...String(rel).split('/'));
    if (!p.startsWith(s.draft.sourcePath) || !fs.existsSync(p)) throw userError('O arquivo não foi encontrado na pasta.', 'NOT_FOUND');
    lessonOf(lessonId);
    const [item] = await fillDraftTexts([draftItemFromPath(p, s.draft.sourcePath, true)].filter(Boolean));
    if (!item) throw userError('Esse arquivo é de sistema e não entra no curso.', 'JUNK');
    applyOps(s.draft, [{ op: 'addItems', lessonId, items: [item] }]);
    s.draft.ignored = (s.draft.ignored || []).filter((i) => i.rel !== rel);
    return { ok: true, draft: publicDraft() };
  });
  handle('tool:zip', async (lessonId, itemIds, name) => {
    const l = lessonOf(lessonId);
    const items = l.items.filter((it) => itemIds.includes(it.id) && it.path);
    if (!items.length) throw userError('Escolha pelo menos um arquivo.', 'EMPTY');
    busy(`Compactando ${items.length} ${items.length === 1 ? 'item' : 'itens'}…`);
    try {
      const out = path.join(workDir(), `${tools.safeFile(name || l.title)}.zip`);
      const r = await tools.zipPaths(items.map((it) => it.path), out, { onProgress: ({ fraction }) => busy(`Compactando… ${Math.round(fraction * 100)}%`) });
      applyOps(session.draft, [{ op: 'replaceItems', lessonId, itemIds: items.map((i) => i.id), item: { ...generatedItem('file', name || l.title, r.file), bundle: false } }]);
      return { ok: true, files: r.files, size: r.size, draft: publicDraft() };
    } finally { busy(null); }
  });
  handle('tool:pdf', async (lessonId, itemIds, mode) => {
    const l = lessonOf(lessonId);
    busy('Gerando o PDF…');
    try {
      if (mode === 'images') {
        const imgs = l.items.filter((it) => itemIds.includes(it.id) && it.kind === 'image');
        if (!imgs.length) throw userError('Escolha as imagens.', 'EMPTY');
        const out = path.join(workDir(), `${tools.safeFile(l.title)} (imagens).pdf`);
        await tools.imagesToPdf(imgs.map((i) => i.path), out, workDir(), { title: `${l.title} (imagens)` });
        applyOps(session.draft, [{ op: 'replaceItems', lessonId, itemIds: imgs.map((i) => i.id), item: generatedItem('pdf', `${l.title} (imagens)`, out) }]);
        return { ok: true, draft: publicDraft() };
      }
      if (mode === 'description') {
        if (!l.text) throw userError('A aula não tem descrição.', 'EMPTY');
        const out = path.join(workDir(), `${tools.safeFile(l.title)}.pdf`);
        await tools.markdownToPdf(l.text, l.title, out, workDir());
        applyOps(session.draft, [{ op: 'addItems', lessonId, items: [generatedItem('pdf', l.title, out)] }]);
        return { ok: true, draft: publicDraft() };
      }
      // Cada página/texto escolhido vira um PDF no lugar dele
      const targets = l.items.filter((it) => itemIds.includes(it.id) && (it.kind === 'text' || /^(html?|mhtml|mht)$/.test(it.ext || '')));
      if (!targets.length) throw userError('Escolha páginas HTML ou textos.', 'EMPTY');
      for (const [i, it] of targets.entries()) {
        busy(targets.length > 1 ? `Gerando o PDF ${i + 1} de ${targets.length}…` : 'Gerando o PDF…');
        const out = path.join(workDir(), `${tools.safeFile(it.title || l.title)}-${i + 1}.pdf`);
        if (it.path && /^(html?|mhtml|mht)$/.test(it.ext || '')) await tools.htmlFileToPdf(it.path, out);
        else await tools.markdownToPdf(it.text || '', it.title || l.title, out, workDir());
        applyOps(session.draft, [{ op: 'replaceItems', lessonId, itemIds: [it.id], item: generatedItem('pdf', it.title || l.title, out) }]);
      }
      return { ok: true, count: targets.length, draft: publicDraft() };
    } finally { busy(null); }
  });
  handle('tool:allHtmlToPdf', async () => {
    const s = requireSession();
    const targets = s.draft.modules.flatMap((m) => m.lessons.flatMap((l) => l.items.filter((it) => /^(html?|mhtml|mht)$/.test(it.ext || '') && it.path).map((it) => ({ l, it }))));
    if (!targets.length) throw userError('Não há páginas HTML no curso.', 'EMPTY');
    s.before = null;
    let failed = 0;
    try {
      for (const [i, { l, it }] of targets.entries()) {
        busy(`Transformando páginas em PDF… ${i + 1} de ${targets.length}`);
        const out = path.join(workDir(), `${tools.safeFile(it.title || l.title)}-${i + 1}.pdf`);
        try {
          await tools.htmlFileToPdf(it.path, out);
          applyOps(s.draft, [{ op: 'replaceItems', lessonId: l.id, itemIds: [it.id], item: generatedItem('pdf', it.title || l.title, out) }]);
        } catch { failed++; }
      }
    } finally { busy(null); }
    return { ok: true, count: targets.length - failed, failed, draft: publicDraft() };
  });

  handle('course:addFiles', async (id, lessonId) => {
    const c = store.getCourse(id);
    if (!c || !findLesson(c, lessonId)) throw userError('A aula não foi encontrada.', 'NOT_FOUND');
    const r = await dialog.showOpenDialog(core.win, { title: 'Adicionar arquivos à aula', defaultPath: sources[id] || undefined, properties: ['openFile', 'multiSelections'] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const draftItems = r.filePaths.map((p) => draftItemFromPath(p, sources[id] || '')).filter(Boolean);
    const items = draftItems.map((it) => ({ id: it.id, kind: it.kind, title: it.title, file: null, text: it.kind === 'text' ? '' : '', durationSec: 0, source: it.rel || '' }));
    // Textos (html, md, txt) entram já como texto; o resto vai para a fila
    for (const [i, it] of draftItems.entries()) if (it.kind === 'text') items[i].text = await require('./richtext').fileToMarkdown(it.path).catch(() => '');
    store.editCourse(id, (copy) => applyOps(copy, [{ op: 'addItems', lessonId, items }]));
    const l = findLesson(store.getCourse(id), lessonId).lesson;
    const jobs = draftItems.filter((it) => it.kind !== 'text').map((it) => ({ kind: it.kind === 'video' ? 'video' : 'file', file: it.path, size: it.size, target: { courseId: id, lessonId, itemId: it.id }, label: `${c.title} — ${l.title}` }));
    if (jobs.length) queue.add(jobs);
    return { ok: true, added: items.length, queued: jobs.length };
  });

  handle('course:update', (id, patch) => ({ ok: true, course: store.updateCourse(id, cleanMeta(patch)) }));
  handle('course:ops', (id, ops, opts) => courseOps(id, ops, opts || {}));
  handle('course:delete', (id, opts) => deleteCourse(id, opts || {}));
  handle('course:setCover', (id, source) => setCourseCover(id, source));
  handle('course:pickCover', async (id) => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Escolher imagem de capa', properties: ['openFile'], filters: [{ name: 'Imagens', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    return setCourseCover(id, { kind: 'file', path: r.filePaths[0] });
  });
  handle('course:retryPending', (id) => retryPending(id));
  handle('course:source', (id) => ({ ok: true, path: sources[id] || null, exists: !!(sources[id] && fs.existsSync(sources[id])) }));
  handle('course:openSource', (id) => { if (sources[id] && fs.existsSync(sources[id])) shell.openPath(sources[id]); return { ok: true }; });

  handle('claude:find', () => ({ ok: true, path: claudeExe() || null, version: claudeExe() ? claude.claudeVersion(claudeExe()) : null }));
  handle('claude:pick', async () => {
    const r = await dialog.showOpenDialog(core.win, { title: 'Onde está o claude?', properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    core.settings.set({ claudePath: r.filePaths[0] });
    return { ok: true, path: r.filePaths[0], version: claude.claudeVersion(r.filePaths[0]) };
  });

  handle('media:limits', () => ({ ok: true, premium: isPremium(), limitBytes: uploadLimit(isPremium()), settings: convertSettings() }));

  handle('queue:list', () => queue.list());
  handle('queue:cancel', (id) => { queue.cancel(id); return { ok: true }; });
  handle('queue:retry', (id) => { queue.retry(id); return { ok: true }; });
  handle('queue:retryAll', () => { queue.retryAll(); return { ok: true }; });
  handle('queue:remove', (id) => { queue.remove(id); return { ok: true }; });
  handle('queue:clearFinished', () => { queue.clearFinished(); return { ok: true }; });

  handle('setup:export', () => exportSetup());
}

// ── Inicialização ────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  core.init();
  const ud = app.getPath('userData');
  sources = readJson(path.join(ud, 'sources.json'), {});
  covers.cleanSuggestions(path.join(ud, 'sugestoes'));
  store = new CatalogStore({ dir: ud, telegram: core.telegram, getChannelId: () => core.settings.get('channelId') });
  queue = new UploadQueue({ dir: ud, telegram: core.telegram, store, getSettings: convertSettings, isPremium, captionFor });

  store.on('catalog', (c) => core.send('catalog', c));
  store.on('status', (s) => core.send('catalog:status', s));
  store.on('conflict', () => core.notify('O catálogo mudou em outro computador', 'Abra o Pergamus Admin para escolher qual versão manter.'));
  store.on('warnings', (w) => core.toast('warn', `${plural(w.length, 'curso do catálogo do canal foi ignorado', 'cursos do catálogo do canal foram ignorados')} por estar com problema.`));
  queue.on('job', (j) => core.send('queue:job', j));
  queue.on('removed', (id) => core.send('queue:removed', id));
  queue.on('reset', (jobs) => core.send('queue:reset', jobs));
  queue.on('changed', (s) => {
    core.send('queue:summary', s);
    if (core.win && !core.win.isDestroyed()) core.win.setProgressBar(s.overall == null ? -1 : Math.max(0.01, s.overall));
  });
  let doneInBatch = 0;
  queue.on('done', () => { doneInBatch++; });
  queue.on('failed', (job) => core.notify('Um envio falhou', `${job.label}: ${job.error}`));
  queue.on('idle', () => {
    if (doneInBatch) core.notify('Envios concluídos', `${plural(doneInBatch, 'arquivo enviado', 'arquivos enviados')} e publicado${doneInBatch === 1 ? '' : 's'} no catálogo.`);
    doneInBatch = 0;
  });

  core.on('channel-ready', async () => {
    await store.load();
    queue.setPaused(false);
  });
  core.on('channel-changed', () => { queue.setPaused(true); store.reset(); });
  core.on('logged-out', () => { queue.setPaused(true); store.reset(); });

  registerIpc();
  core.createWindow();
  core.win.on('close', (e) => {
    if (quitConfirmed || core.quitting || !queue.isBusy()) return;
    e.preventDefault();
    const n = queue.activeCount();
    dialog.showMessageBox(core.win, {
      type: 'warning',
      buttons: ['Continuar enviando', 'Fechar mesmo assim'],
      defaultId: 0,
      cancelId: 0,
      title: 'Envio em andamento',
      message: `${plural(n, 'arquivo ainda está', 'arquivos ainda estão')} na fila de envio.`,
      detail: 'Se fechar agora, o envio atual é interrompido e pode ser retomado depois (ele recomeça do início).',
    }).then(({ response }) => {
      if (response === 1) { quitConfirmed = true; core.win.close(); }
    });
  });
  if (store.catalog) core.send('catalog', store.catalog);
  core.start().catch(() => {});
});

app.on('second-instance', () => core.showMain());
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  cancelImport();
  queue?.flush();
  core.shutdown();
});
