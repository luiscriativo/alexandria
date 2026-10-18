// Importador de cursos: lê uma pasta (de qualquer jeito que ela venha) e monta uma proposta
// de curso — módulos, aulas e o que cada aula tem — sem mexer em nada na pasta original.
//
// As regras resolvem a maioria dos casos sozinhas; o que sobrar de dúvida (pastas que juntam
// vários cursos, aulas que são só avisos, ordem estranha) fica para as sugestões do Claude e
// para a revisão na tela. Tudo aqui é determinístico e testado (test/importer.test.js).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const richtext = require('./richtext');

const newId = () => crypto.randomUUID();

// ── Tipos de arquivo ─────────────────────────────────────────────────────

const EXT = {
  video: ['mp4', 'm4v', 'mov', 'mkv', 'avi', 'wmv', 'mpg', 'mpeg', 'ts', 'mts', 'm2ts', 'webm', 'flv', '3gp', 'vob', 'f4v', 'ogv'],
  audio: ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'wma', 'aiff', 'aif', 'amr', 'ac3', 'ape', 'mka'],
  pdf: ['pdf'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'tif', 'tiff', 'heic', 'heif', 'jfif', 'tga'],
  text: ['html', 'htm', 'mhtml', 'mht', 'md', 'markdown', 'txt'],
  subtitle: ['srt', 'vtt', 'ass', 'ssa'],
};
const KIND_OF = new Map(Object.entries(EXT).flatMap(([k, list]) => list.map((e) => [e, k])));
/** Vídeos que o Chromium toca sem converter (mesmo assim o envio confere os codecs). */
const PLAYABLE_VIDEO = new Set(['mp4', 'm4v']);

const CODE_EXT = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'ipynb', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift',
  'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'json', 'yml', 'yaml', 'xml', 'sql', 'sh', 'bat', 'ps1', 'lua', 'dart', 'r', 'ino', 'toml', 'lock', 'env', 'gradle']);
const CODE_MARKERS = new Set(['package.json', 'requirements.txt', 'pyproject.toml', 'cargo.toml', 'go.mod', 'pom.xml', 'composer.json', 'gemfile',
  'build.gradle', 'makefile', 'dockerfile', 'tsconfig.json', 'vite.config.js', 'index.php', 'manage.py', 'pubspec.yaml']);

/** Arquivos e pastas que nunca são conteúdo (lixo de sistema, sincronização, atalhos). */
const JUNK_FILE = /^(\.ds_store|desktop\.ini|thumbs\.db|ehthumbs\.db|icon\r?|\.localized|\._.*)$/i;
const JUNK_EXT = new Set(['ini', 'db', 'lnk', 'url', 'webloc', 'textclipping', 'tmp', 'part', 'crdownload', 'download', 'torrent', 'nfo', 'sfv', 'md5', 'course_id']);
const JUNK_DIR = /^(\.|__macosx$|\$recycle\.bin$|system volume information$|node_modules$)/i;
/** Pastas de anexos de uma aula: o conteúdo delas vai junto da aula de cima. */
const MATERIAL_DIR = /^(materia(l|is)|materiais? (de apoio|complementar(es)?|extras?)|arquivos?|anexos?|downloads?|recursos?|attachments?|resources?|files|apostilas?|exerc[ií]cios?|slides|pdfs?|imagens|images|legendas?|subtitles?|extras?|b[oô]nus)$/i;
/** Pasta com as imagens/estilos de uma página salva ("Pagina_arquivos", "Page_files"). */
const SAVED_PAGE_DIR = /_(arquivos|files)\s*$/i;
/** Descrição da aula (vira o texto da aula, não um item). */
const DESCRIPTION_FILE = /^(descri[cç][aã]o|description|sobre( a aula)?|resumo|leia-?me|readme)\b/i;
/** Nome de arquivo que não diz nada ("1. Aula.mp4", "ext.mp4", "video.mp4"). */
const GENERIC_NAME = /^(aula|v[ií]deo|video|ext|index|main|parte|part|clip|lesson|file|arquivo|media|movie|output|final)?\s*\d*$/i;

const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const stemOf = (name) => name.replace(/\.[^.]+$/, '');
const natural = (a, b) => String(a).localeCompare(String(b), 'pt-BR', { numeric: true, sensitivity: 'base' });

/** Tipo de um arquivo pela extensão: video, audio, pdf, image, text, subtitle, file ou null (lixo). */
function classify(name) {
  if (JUNK_FILE.test(name)) return null;
  const ext = extOf(name);
  if (JUNK_EXT.has(ext)) return null;
  return KIND_OF.get(ext) || 'file';
}

// ── Títulos ──────────────────────────────────────────────────────────────

const SMALL_WORDS = new Set(['a', 'à', 'ao', 'aos', 'as', 'às', 'com', 'da', 'das', 'de', 'do', 'dos', 'e', 'em', 'na', 'nas', 'no', 'nos', 'o', 'os', 'ou', 'para', 'por', 'pra', 'sem', 'um', 'uma', 'the', 'of', 'and', 'to', 'in', 'for']);

/** "EPISÓDIO 06 MOLLEJAS E FLAT IRON" → "Episódio 06 Mollejas e Flat Iron" (só quando está todo em maiúsculas). */
function fixCaps(s) {
  const letters = s.replace(/[^\p{L}]/gu, '');
  if (letters.length < 4) return s;
  const upper = letters.replace(/[^\p{Lu}]/gu, '').length;
  if (upper / letters.length < 0.85) return s;
  let first = true;
  return s.toLowerCase().replace(/[\p{L}\p{N}]+/gu, (w) => {
    const keep = !first && SMALL_WORDS.has(w);
    first = false;
    if (keep) return w;
    if (/^(i{1,3}|iv|v|vi{1,3}|ix|x|ia|ti|pc|ui|ux|seo|cnpj|mei|dna|pdf|usa|eua|ebac)$/.test(w)) return w.toUpperCase();
    return w.charAt(0).toUpperCase() + w.slice(1);
  });
}

/**
 * Título limpo a partir do nome de arquivo/pasta: sem extensão, sem a numeração do começo
 * ("1. ", "01 - ", "3-"), com espaços no lugar de "_" e sem tudo em maiúsculas.
 * A ordem já foi tirada do nome original antes de limpar.
 */
function cleanTitle(raw, { isFile = false } = {}) {
  let s = String(raw || '');
  if (isFile) s = stemOf(s);
  if (/%[0-9a-f]{2}/i.test(s)) { try { s = decodeURIComponent(s); } catch { /* nome com % de verdade */ } }
  s = s.replace(/\s+/g, ' ').trim();
  if (!/\s/.test(s) && /_/.test(s)) s = s.replace(/_+/g, ' ');
  else s = s.replace(/_{2,}/g, ' ');
  s = s
    .replace(/^\(?\d{1,3}(?:\.\d{1,3})*\)?\s*[-–—._)]+\s*/, '') // "1. " "01 - " "3-" "1.2) "
    .replace(/^\d{1,3}\s+(?=\p{L})/u, '') // "01 Seja bem-vindo"
    .replace(/^(m[oó]dulo|modulo|aula|li[cç][aã]o|cap[ií]tulo|semana|parte|epis[oó]dio|unidade|se[cç][aã]o|module|lesson|chapter|week|part)\s*(\d+)\s*[-–—:.]\s*/i, (_m, w, n) => `${w.charAt(0).toUpperCase()}${w.slice(1).toLowerCase()} ${n} · `)
    .replace(/\s*\[[^\]]*\]\s*$/, '')
    .trim();
  // Cada parte separadamente: "Módulo 0 · INTRODUÇÃO" → "Módulo 0 · Introdução"
  s = s.split(/(\s[·\-–—]\s)/).map((part) => fixCaps(part)).join('');
  return s || String(raw || '').trim();
}

/** Nome da pasta do curso → { title, author, year }. "Claude na Pratica - Lucas Lopes [2026]" */
function guessCourseMeta(folderName) {
  let s = String(folderName || '').trim();
  let year = null;
  const y = /\[(\d{4})\]|\((\d{4})\)|\b(20[0-4]\d|19[5-9]\d)\b/.exec(s);
  if (y) year = Number(y[1] || y[2] || y[3]);
  s = s.replace(/\[[^\]]*\]|\((?:\d{4})\)/g, '').replace(/\s+/g, ' ').trim();
  const parts = s.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
  let title = s;
  let author = '';
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    if (last.split(/\s+/).length <= 5 && !/\d/.test(last)) {
      author = last;
      title = parts.slice(0, -1).join(' - ');
    }
  }
  return { title: fixCaps(title.replace(/_/g, ' ')).trim() || folderName, author: fixCaps(author), year: year && year >= 1950 && year <= 2100 ? year : null };
}

// ── Leitura da pasta ─────────────────────────────────────────────────────

/**
 * Lê a árvore da pasta. Devolve { name, rel, dir: true, children } com os arquivos
 * { name, rel, size }. Rápido em pasta de rede: várias leituras ao mesmo tempo.
 */
async function scanFolder(root, { onProgress, signal, maxFiles = 50000 } = {}) {
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let lastEmit = 0;
  const emit = (force) => {
    const now = Date.now();
    if (!force && now - lastEmit < 150) return;
    lastEmit = now;
    onProgress?.({ files, dirs, bytes });
  };
  const queue = [];
  let running = 0;
  const limit = 12;
  const run = (fn) => new Promise((resolve, reject) => {
    const go = () => { running++; fn().then(resolve, reject).finally(() => { running--; if (queue.length) queue.shift()(); }); };
    if (running < limit) go(); else queue.push(go);
  });

  async function readDir(abs, rel, name) {
    if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
    const node = { name, rel, dir: true, children: [] };
    let entries;
    try { entries = await run(() => fs.promises.readdir(abs, { withFileTypes: true })); } catch (err) {
      node.error = err.code || String(err.message);
      return node;
    }
    dirs++;
    const tasks = entries.map(async (e) => {
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) return readDir(childAbs, childRel, e.name);
      if (!e.isFile() && !e.isSymbolicLink()) return null;
      let size = 0;
      try { size = (await run(() => fs.promises.stat(childAbs))).size; } catch { return null; }
      files++;
      bytes += size;
      if (files > maxFiles) throw Object.assign(new Error(`A pasta tem mais de ${maxFiles.toLocaleString('pt-BR')} arquivos. Escolha a pasta de um curso só.`), { friendly: true });
      emit();
      return { name: e.name, rel: childRel, size };
    });
    node.children = (await Promise.all(tasks)).filter(Boolean).sort((a, b) => natural(a.name, b.name));
    emit();
    return node;
  }

  const tree = await readDir(root, '', path.basename(root));
  emit(true);
  return { root, tree, files, dirs, bytes };
}

// ── Análise da árvore ────────────────────────────────────────────────────

const isDir = (n) => !!n.dir;

function walkFiles(node, out = []) {
  for (const c of node.children || []) {
    if (isDir(c)) walkFiles(c, out); else out.push(c);
  }
  return out;
}

/** Pasta de código ou cofre do Obsidian: vai inteira, compactada em .zip, como um anexo. */
function isBundleDir(node) {
  if (!isDir(node)) return false;
  const names = (node.children || []).map((c) => c.name.toLowerCase());
  if (names.includes('.git') || names.includes('.obsidian') || names.includes('node_modules') || names.includes('.vscode')) return true;
  if (names.some((n) => CODE_MARKERS.has(n) || n.endsWith('.sln') || n.endsWith('.csproj'))) return true;
  const files = walkFiles(node).filter((f) => classify(f.name) !== null);
  if (files.length < 3) return false;
  const code = files.filter((f) => CODE_EXT.has(extOf(f.name))).length;
  return code / files.length >= 0.6;
}

/** O que acontece com cada pasta: 'ignore' | 'bundle' | 'material' | 'normal'. */
function dirRole(node, parentIsRoot) {
  if (JUNK_DIR.test(node.name) || SAVED_PAGE_DIR.test(node.name)) return 'ignore';
  // "Modo Plataforma": página local que alguns downloads trazem para ver o curso (o manifesto dela é lido à parte)
  if ((node.children || []).some((c) => !isDir(c) && c.name.toLowerCase() === 'files_manifest.json')) return 'ignore';
  if (!walkFiles(node).some((f) => classify(f.name) !== null)) return 'ignore'; // vazia (ou só lixo)
  if (isBundleDir(node)) return 'bundle';
  // Numerada ("1. Apostila") é uma aula com esse nome, não uma pasta de anexos
  if (!parentIsRoot && !/^\s*\d/.test(node.name) && MATERIAL_DIR.test(cleanTitle(node.name))) return 'material';
  return 'normal';
}

/** Pasta que é uma aula: só arquivos (e pastas de anexos/código) dentro — nenhuma subpasta "de verdade". */
function isLessonDir(node, isRoot) {
  if (isRoot) return false;
  const subdirs = node.children.filter(isDir);
  if (subdirs.some((d) => dirRole(d, false) === 'normal')) return false;
  const direct = node.children.filter((c) => !isDir(c) && classify(c.name) !== null);
  // Vários vídeos com nomes próprios ("Aula 1 - Introdução.mp4", "Aula 2 - …") = um módulo, não uma aula
  const named = new Set(direct.filter((c) => classify(c.name) === 'video' && !GENERIC_NAME.test(cleanTitle(c.name, { isFile: true }).replace(/^parte\s*\d+$/i, '')))
    .map((c) => cleanTitle(c.name, { isFile: true }).toLowerCase()));
  if (named.size >= 2) return false;
  return direct.length > 0 || subdirs.some((d) => ['material', 'bundle'].includes(dirRole(d, false)));
}

/** Agrupa arquivos soltos pelo nome sem extensão: "Aula 1.mp4" + "Aula 1.pdf" + "Aula 1.pt.srt" = uma aula. */
function groupLoose(files) {
  const groups = new Map();
  for (const f of files) {
    const kind = classify(f.name);
    if (!kind) continue;
    let key = stemOf(f.name);
    if (kind === 'subtitle') key = key.replace(/\.(pt|br|pt-br|por|en|eng|es|spa|[a-z]{2,3}(-[a-z]{2})?)$/i, '');
    key = key.toLowerCase();
    if (!groups.has(key)) groups.set(key, { key, name: stemOf(f.name), files: [] });
    groups.get(key).files.push(f);
  }
  // Legenda sozinha (sem vídeo com o mesmo nome) não vira aula: vai para o grupo do único vídeo, se houver
  const out = [...groups.values()];
  const subOnly = out.filter((g) => g.files.every((f) => classify(f.name) === 'subtitle'));
  const withVideo = out.filter((g) => g.files.some((f) => classify(f.name) === 'video'));
  for (const g of subOnly) {
    if (withVideo.length === 1) { withVideo[0].files.push(...g.files); out.splice(out.indexOf(g), 1); }
  }
  return out;
}

/** Itens de uma aula a partir dos arquivos dela (ordem: vídeos, áudios, PDFs, imagens, textos, arquivos). */
function itemsFromFiles(files, bundles, root, lessonTitle) {
  const items = [];
  const subs = [];
  let descriptionFile = null;
  const sorted = [...files].sort((a, b) => natural(a.rel, b.rel));
  for (const f of sorted) {
    const kind = classify(f.name);
    if (!kind) continue;
    if (kind === 'subtitle') { subs.push(f); continue; }
    if (kind === 'text' && !descriptionFile && DESCRIPTION_FILE.test(stemOf(f.name))) { descriptionFile = f; continue; }
    const ext = extOf(f.name);
    const title = GENERIC_NAME.test(cleanTitle(f.name, { isFile: true })) ? '' : cleanTitle(f.name, { isFile: true });
    items.push({
      id: newId(), kind: kind === 'text' && f.size > 2 * 1024 * 1024 ? 'file' : kind,
      title, rel: f.rel, path: path.join(root, ...f.rel.split('/')), size: f.size, ext,
      needsConvert: kind === 'video' && !PLAYABLE_VIDEO.has(ext), subtitles: [],
    });
  }
  for (const b of bundles) {
    const size = walkFiles(b).reduce((n, f) => n + f.size, 0);
    items.push({ id: newId(), kind: 'file', title: cleanTitle(b.name), rel: b.rel, path: path.join(root, ...b.rel.split('/')), size, ext: 'zip', bundle: true, subtitles: [] });
  }
  // Legendas: vão para o vídeo de mesmo nome; sem par, para o único vídeo da aula
  const videos = items.filter((i) => i.kind === 'video');
  for (const s of subs) {
    const base = stemOf(s.name).toLowerCase();
    const target = videos.find((v) => base.startsWith(stemOf(path.basename(v.rel)).toLowerCase())) || (videos.length === 1 ? videos[0] : null);
    const sub = { rel: s.rel, path: path.join(root, ...s.rel.split('/')), name: s.name, size: s.size };
    if (target) target.subtitles.push(sub);
    else items.push({ id: newId(), kind: 'file', title: cleanTitle(s.name, { isFile: true }), rel: s.rel, path: sub.path, size: s.size, ext: extOf(s.name), subtitles: [] });
  }
  const order = { video: 0, audio: 1, pdf: 2, image: 3, text: 4, file: 5 };
  items.sort((a, b) => order[a.kind] - order[b.kind]);
  // Vários vídeos na mesma aula: "Parte 1", "Parte 2" quando o nome não diz nada
  if (videos.length > 1) videos.forEach((v, i) => { if (!v.title) v.title = `Parte ${i + 1}`; });
  for (const it of items) if (!it.title) it.title = it.kind === 'video' || it.kind === 'audio' ? lessonTitle : cleanTitle(path.basename(it.rel), { isFile: true });
  return { items, descriptionFile };
}

/**
 * Monta a proposta de curso a partir da árvore lida. Pura (sem disco): os textos das aulas
 * são lidos depois, por fillTexts().
 */
// Pastas que só guardam cursos ("Cursos", "Downloads", "Cloud Drive"…) não dizem a categoria
const GENERIC_PARENT = /^(cursos?|courses?|curso[s]? pessoais|meus cursos|downloads?|desktop|área de trabalho|area de trabalho|documentos?|documents?|v[ií]deos?|arquivos?|files?|backup|novo|nova pasta|new folder|temp|tmp|cloud drive|google drive|onedrive|dropbox|icloud drive|hd\d*(_\d+)?|[a-z]:?|torrents?|mega|udemy|hotmart|alura|nerd ?academy)$/i;

function categoryFromParent(parentName) {
  const name = cleanTitle(parentName || '');
  if (!name || GENERIC_PARENT.test(name.trim())) return '';
  return name;
}

function buildDraft(scan, { parentName = '' } = {}) {
  const { root, tree } = scan;
  const lessons = []; // { segs: [nomes crus], files, bundles, rel }
  const ignored = [];

  function visit(node, segs, isRoot) {
    if (!isRoot && isLessonDir(node, false)) {
      const files = node.children.filter((c) => !isDir(c));
      const bundles = [];
      for (const d of node.children.filter(isDir)) {
        const role = dirRole(d, false);
        if (role === 'material') files.push(...walkFiles(d).filter((f) => !f.rel.split('/').some((p) => JUNK_DIR.test(p) || SAVED_PAGE_DIR.test(p))));
        else if (role === 'bundle') bundles.push(d);
        else ignored.push({ rel: d.rel, reason: 'pasta vazia ou de sistema' });
      }
      for (const f of files) if (classify(f.name) === null) ignored.push({ rel: f.rel, reason: 'arquivo de sistema' });
      lessons.push({ segs, files, bundles, rel: node.rel });
      return;
    }
    // Pasta com subpastas: cada grupo de arquivos soltos vira uma aula; as subpastas seguem
    const loose = node.children.filter((c) => !isDir(c));
    for (const f of loose) if (classify(f.name) === null) ignored.push({ rel: f.rel, reason: 'arquivo de sistema' });
    const entries = [
      ...groupLoose(loose).map((g) => ({ sortName: g.files[0].name, group: g })),
      ...node.children.filter(isDir).map((d) => ({ sortName: d.name, dir: d })),
    ].sort((a, b) => natural(a.sortName, b.sortName));
    for (const e of entries) {
      if (e.group) {
        lessons.push({ segs: [...segs, e.group.name], files: e.group.files, bundles: [], rel: e.group.files[0].rel, loose: true });
        continue;
      }
      const role = dirRole(e.dir, isRoot);
      if (role === 'ignore') { ignored.push({ rel: e.dir.rel, reason: SAVED_PAGE_DIR.test(e.dir.name) ? 'imagens de página salva' : 'pasta vazia ou de sistema' }); continue; }
      if (role === 'bundle') { lessons.push({ segs: [...segs, e.dir.name], files: [], bundles: [e.dir], rel: e.dir.rel }); continue; }
      visit(e.dir, [...segs, e.dir.name], false);
    }
  }
  visit(tree, [], true);

  // Imagem de capa solta na raiz ("cover.jpg", "capa.png"): é a capa do curso, não uma aula
  let coverPath = null;
  for (let i = lessons.length - 1; i >= 0; i--) {
    const l = lessons[i];
    if (l.segs.length === 1 && l.loose && l.files.length === 1 && classify(l.files[0].name) === 'image' && COVER_NAME.test(stemOf(l.files[0].name))) {
      coverPath = coverPath || path.join(root, ...l.files[0].rel.split('/'));
      lessons.splice(i, 1);
    }
  }

  // Módulos: tudo menos o último nível; aulas soltas na raiz ficam num módulo sem nome
  const modules = [];
  const byKey = new Map();
  for (const l of lessons) {
    const modSegs = l.segs.slice(0, -1);
    const key = modSegs.join('/');
    if (!byKey.has(key)) {
      const m = { id: newId(), title: modSegs.map((s) => cleanTitle(s)).join(' · '), rel: key, lessons: [] };
      byKey.set(key, m);
      modules.push(m);
    }
    const rawName = l.segs[l.segs.length - 1];
    const title = cleanTitle(rawName) || rawName; // aulas de arquivo solto já vêm sem extensão
    const { items, descriptionFile } = itemsFromFiles(l.files, l.bundles, root, title);
    byKey.get(key).lessons.push({ id: newId(), title, text: '', hidden: false, rel: l.rel, items, descriptionFile: descriptionFile ? { rel: descriptionFile.rel, path: path.join(root, ...descriptionFile.rel.split('/')), size: descriptionFile.size } : null });
  }
  stripCommonSuffix(modules);

  const meta = guessCourseMeta(tree.name);
  const draft = {
    sourcePath: root, sourceName: tree.name, coverPath,
    title: meta.title, author: meta.author, year: meta.year, category: categoryFromParent(parentName), description: '', tags: [],
    modules, ignored,
  };
  draft.stats = draftStats(draft);
  return draft;
}

const COVER_NAME = /^(cover|capa|poster|folder|thumb(nail)?|banner|logo|imagem do curso|course)$/i;

/**
 * Sufixo repetido em quase todos os nomes ("Lição 1 - OInimigo.wtf", "Lição 2 - OInimigo.wtf"):
 * é marca de quem distribuiu, não parte do título. Sai dos módulos, aulas e itens.
 */
function stripCommonSuffix(modules) {
  const titles = [];
  for (const m of modules) {
    if (m.title) titles.push(m.title);
    for (const l of m.lessons) titles.push(l.title);
  }
  if (titles.length < 3) return;
  const suffixOf = (t) => { const m = /\s+[-–—·]\s+([^-–—·]{2,40})$/.exec(t); return m ? m[1].trim() : null; };
  const count = new Map();
  for (const t of titles) { const sfx = suffixOf(t); if (sfx) count.set(sfx, (count.get(sfx) || 0) + 1); }
  const [best, n] = [...count.entries()].sort((a, b) => b[1] - a[1])[0] || [];
  if (!best || n < Math.max(3, titles.length * 0.6)) return;
  const escaped = best.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\s+[-–—·]\\s+${escaped}$`);
  const strip = (t) => { const r = t.replace(re, '').trim(); return r || t; };
  for (const m of modules) {
    m.title = strip(m.title).replace(re, '');
    for (const l of m.lessons) {
      l.title = strip(l.title);
      for (const it of l.items) it.title = strip(it.title);
    }
  }
}

/** Durações que o files_manifest.json de alguns downloads de plataforma já traz. */
function manifestDurations(manifest, manifestRel) {
  const baseRel = manifestRel.split('/').slice(0, -1).join('/');
  const out = new Map();
  const walk = (lessons) => {
    for (const l of lessons || []) {
      for (const f of l.files || []) {
        const rel = path.posix.normalize(path.posix.join(baseRel, String(f.path || '').replace(/\\/g, '/')));
        if (Number(f.duration) > 0) out.set(rel, Math.round(Number(f.duration)));
      }
      walk(l.lessons);
    }
  };
  for (const m of manifest?.modules || []) walk(m.lessons);
  return out;
}

function findManifest(tree) {
  for (const c of tree.children || []) {
    if (isDir(c)) {
      const m = c.children.find((f) => !isDir(f) && f.name.toLowerCase() === 'files_manifest.json');
      if (m) return m;
    } else if (c.name.toLowerCase() === 'files_manifest.json') return c;
  }
  return null;
}

/** Lê a pasta e monta a proposta (com as durações do manifesto da plataforma, quando houver). */
async function importFolder(root, { onProgress, signal, parentName } = {}) {
  const scan = await scanFolder(root, { onProgress, signal });
  const parent = parentName ?? path.basename(path.dirname(root));
  const draft = buildDraft(scan, { parentName: parent });
  const mf = findManifest(scan.tree);
  if (mf) {
    try {
      const durations = manifestDurations(JSON.parse(await fs.promises.readFile(path.join(root, ...mf.rel.split('/')), 'utf8')), mf.rel);
      for (const m of draft.modules) for (const l of m.lessons) for (const it of l.items) if (durations.has(it.rel)) it.durationSec = durations.get(it.rel);
    } catch { /* manifesto ilegível: segue sem as durações */ }
  }
  await fillTexts(draft, { signal });
  draft.stats = draftStats(draft);
  draft.scan = { files: scan.files, dirs: scan.dirs, bytes: scan.bytes };
  return draft;
}

/** Lê as descrições das aulas e os textos (html, mhtml, md, txt) e guarda como Markdown simples. */
async function fillTexts(draft, { signal } = {}) {
  for (const m of draft.modules) {
    for (const l of m.lessons) {
      if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
      if (l.descriptionFile) {
        l.text = await richtext.fileToMarkdown(l.descriptionFile.path).catch(() => '');
        l.descriptionSource = l.descriptionFile.rel;
      }
      delete l.descriptionFile;
      for (const it of l.items) {
        if (it.kind !== 'text') continue;
        it.text = await richtext.fileToMarkdown(it.path).catch(() => '');
        if (!it.text.trim()) it.empty = true;
      }
      // Itens de texto vazios (páginas salvas sem conteúdo) saem
      l.items = l.items.filter((it) => !(it.kind === 'text' && it.empty));
    }
    m.lessons = m.lessons.filter((l) => l.items.length || l.text.trim());
  }
  draft.modules = draft.modules.filter((m) => m.lessons.length);
}

function draftStats(draft) {
  const s = { modules: draft.modules.length, lessons: 0, hidden: 0, items: 0, videos: 0, audios: 0, pdfs: 0, images: 0, texts: 0, files: 0, bundles: 0, convert: 0, oversize: 0, bytes: 0, uploadBytes: 0, ignored: (draft.ignored || []).length };
  const key = { video: 'videos', audio: 'audios', pdf: 'pdfs', image: 'images', text: 'texts', file: 'files' };
  for (const m of draft.modules) {
    for (const l of m.lessons) {
      if (l.hidden) { s.hidden++; continue; }
      s.lessons++;
      for (const it of l.items) {
        s.items++;
        s[key[it.kind]]++;
        if (it.bundle) s.bundles++;
        if (it.needsConvert) s.convert++;
        if (it.kind === 'video' && it.size > 2000 * 1024 * 1024) s.oversize++;
        s.bytes += it.size || 0;
        if (it.kind !== 'text') s.uploadBytes += it.size || 0;
      }
    }
  }
  return s;
}

module.exports = {
  EXT, classify, cleanTitle, fixCaps, guessCourseMeta, scanFolder, buildDraft, stripCommonSuffix, manifestDurations, findManifest, importFolder, fillTexts, draftStats,
  isBundleDir, isLessonDir, groupLoose, natural, extOf, MATERIAL_DIR, categoryFromParent,
};
