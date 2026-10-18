// Ferramentas da revisão: preparar os arquivos sem precisar do Windows Explorer.
//  - Compactar arquivos/pastas de uma aula num .zip
//  - Transformar páginas HTML (inclusive páginas salvas .mhtml, com as imagens) em PDF
//  - Transformar um texto (Markdown/txt) em PDF
//  - Juntar várias imagens num PDF (uma por página)
//  - Converter áudios e imagens que o Player não abre (fila de envio)
// Tudo gera arquivos novos numa pasta de trabalho do app; a pasta original não é alterada.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { zipFolder, listFiles } = require('./zip');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const safeFile = (name) => String(name || 'arquivo').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'arquivo';
const fileUrl = (p) => `file:///${path.resolve(p).replace(/\\/g, '/').split('/').map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s))).join('/')}`;

/** Pasta comum mais longa de vários caminhos. */
function commonDir(paths) {
  const split = paths.map((p) => path.resolve(p).split(path.sep));
  const out = [];
  for (let i = 0; ; i++) {
    const part = split[0][i];
    if (part == null || !split.every((s) => s[i] === part)) break;
    out.push(part);
  }
  return out.join(path.sep) || path.parse(path.resolve(paths[0])).root;
}

/**
 * Compacta arquivos e pastas (itens da aula) num .zip, mantendo as subpastas relativas.
 * Devolve { file, size, files }.
 */
async function zipPaths(paths, out, { onProgress, signal } = {}) {
  const abs = [];
  for (const p of paths) {
    const st = fs.statSync(p);
    if (st.isDirectory()) abs.push(...listFiles(p).map((f) => f.abs));
    else abs.push(path.resolve(p));
  }
  if (!abs.length) throw Object.assign(new Error('Não há arquivos para compactar.'), { friendly: true });
  // Base = pasta de cima da pasta comum, para o zip abrir com uma pasta dentro (mais organizado)
  const base = commonDir(paths.map((p) => (fs.statSync(p).isDirectory() ? p : path.dirname(p))));
  const r = await zipFolder(base, out, { withRoot: false, files: abs, onProgress, signal });
  return { file: out, size: fs.statSync(out).size, files: r.files };
}

// ── Markdown simples → HTML (para os PDFs de texto) ──────────────────────

function inlineHtml(t) {
  return esc(t)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\*([^*\n]+)\*/g, '<i>$1</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, '$1<a href="$2">$2</a>');
}

function markdownToHtml(md) {
  return String(md || '').replace(/\r/g, '').split(/\n{2,}/).map((block) => {
    const lines = block.split('\n').filter((l) => l.trim());
    if (!lines.length) return '';
    if (lines.every((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inlineHtml(l.replace(/^\s*([-*•]|\d+[.)])\s+/, ''))}</li>`).join('')}</ul>`;
    const head = /^(#{1,3})\s+(.*)$/.exec(lines[0]);
    if (head && lines.length === 1) return `<h${Math.min(3, head[1].length + 1)}>${inlineHtml(head[2])}</h${Math.min(3, head[1].length + 1)}>`;
    return `<p>${lines.map(inlineHtml).join('<br>')}</p>`;
  }).join('\n');
}

const PAGE_CSS = `
  @page { size: A4; margin: 22mm 20mm; }
  body { font-family: "Segoe UI", -apple-system, "Helvetica Neue", Arial, sans-serif; font-size: 11.5pt; line-height: 1.6; color: #17171A; }
  h1 { font-size: 22pt; margin: 0 0 14pt; letter-spacing: -.01em; }
  h2 { font-size: 15pt; margin: 18pt 0 6pt; } h3 { font-size: 12.5pt; margin: 14pt 0 4pt; }
  a { color: #0B8F6B; } ul { padding-left: 1.3em; } li + li { margin-top: 3pt; }
  .img-page { page-break-after: always; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 245mm; }
  .img-page:last-child { page-break-after: auto; }
  .img-page img { max-width: 100%; max-height: 235mm; object-fit: contain; }
  .img-page figcaption { font-size: 9pt; color: #6B6B74; margin-top: 6pt; }
`;

/**
 * Imprime uma página num PDF com o Chromium do próprio Electron, sem JavaScript e sem
 * internet (só arquivos locais carregam: as imagens de uma página salva aparecem).
 */
async function printToPdf(load, output, { timeoutMs = 60000 } = {}) {
  const { BrowserWindow, session } = require('electron');
  const ses = session.fromPartition('pergamus-pdf');
  if (!ses.__pergamusBlocked) {
    ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !/^(file|data|blob|about|devtools|cid):/i.test(details.url) }));
    ses.__pergamusBlocked = true;
  }
  const win = new BrowserWindow({ show: false, width: 1000, height: 1400, webPreferences: { javascript: false, sandbox: true, session: ses, images: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  try {
    await Promise.race([
      load(win),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('A página demorou demais para abrir.'), { friendly: true })), timeoutMs)),
    ]).catch((err) => { if (!/ERR_ABORTED|ERR_BLOCKED/.test(String(err?.message))) throw err; });
    const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'default' } });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, pdf);
    return { file: output, size: pdf.length };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/** Página HTML ou .mhtml do curso → PDF (com as imagens da pasta "_arquivos"). */
function htmlFileToPdf(input, output) {
  return printToPdf((win) => win.loadFile(input), output);
}

/** Texto (Markdown simples) → PDF. */
function markdownToPdf(markdown, title, output, workDir) {
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body>${title ? `<h1>${esc(title)}</h1>` : ''}${markdownToHtml(markdown)}</body></html>`;
  const tmp = path.join(workDir, `${crypto.randomUUID()}.html`);
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(tmp, html);
  return printToPdf((win) => win.loadFile(tmp), output).finally(() => fs.rm(tmp, { force: true }, () => {}));
}

/** Várias imagens → um PDF, uma por página, com o nome embaixo. */
function imagesToPdf(images, output, workDir, { captions = true, title = '' } = {}) {
  const body = images.map((p) => `<figure class="img-page"><img src="${fileUrl(p)}">${captions ? `<figcaption>${esc(path.basename(p))}</figcaption>` : ''}</figure>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title || 'Imagens')}</title><style>${PAGE_CSS} @page { margin: 12mm; }</style></head><body>${body}</body></html>`;
  const tmp = path.join(workDir, `${crypto.randomUUID()}.html`);
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(tmp, html);
  return printToPdf((win) => win.loadFile(tmp), output).finally(() => fs.rm(tmp, { force: true }, () => {}));
}

// ── Formatos que o Player não toca/mostra: convertidos na fila de envio ──

const AUDIO_CONVERT = new Set(['wma', 'aiff', 'aif', 'amr', 'ac3', 'ape', 'mka', 'ra', 'au']);
const IMAGE_CONVERT = new Set(['tif', 'tiff', 'heic', 'heif', 'jfif', 'tga', 'ico', 'psd']);

/** Áudio → M4A (AAC), que toca em qualquer lugar. */
async function audioToM4a(media, input, output, { signal, onProgress, durationSec } = {}) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (!durationSec) {
    // Duração (para o progresso): o ffmpeg informa ao abrir o arquivo
    const r = await media.runFfmpeg(['-hide_banner', '-i', input], { signal }).catch(() => null);
    const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(r?.stderr || '');
    if (m) durationSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  const { code, stderr } = await media.runFfmpeg(['-hide_banner', '-nostdin', '-y', '-i', input, '-vn', '-c:a', 'aac', '-b:a', '160k', '-progress', 'pipe:1', '-nostats', output], {
    signal,
    onLine: (l) => { const m = /^out_time_us=(\d+)/.exec(l); if (m && durationSec) onProgress?.({ fraction: Math.min(1, Number(m[1]) / 1e6 / durationSec) }); },
  });
  if (code !== 0 || !fs.existsSync(output)) throw Object.assign(new Error(`Não foi possível converter o áudio: ${(stderr.trim().split('\n').pop() || '').slice(0, 160)}`), { friendly: true });
  return output;
}

module.exports = { zipPaths, htmlFileToPdf, markdownToPdf, imagesToPdf, markdownToHtml, audioToM4a, commonDir, safeFile, AUDIO_CONVERT, IMAGE_CONVERT };
