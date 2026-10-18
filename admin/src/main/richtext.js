// Textos das aulas: converte HTML (inclusive páginas salvas .mhtml), Markdown e .txt para um
// Markdown simples e seguro — parágrafos, títulos, listas, links, negrito e itálico. O Player
// desenha esse Markdown sem nunca executar HTML vindo das pastas.
'use strict';

const fs = require('fs');

const MAX_CHARS = 180000;

/** Texto de um arquivo, em UTF-8 ou, se não for, Windows-1252/Latin-1 (comum em .txt antigos). */
function decodeBuffer(buf) {
  let b = buf;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
  const utf8 = b.toString('utf8');
  if (!utf8.includes('�')) return utf8;
  return new TextDecoder('windows-1252').decode(b);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', deg: '°', ordf: 'ª', ordm: 'º', euro: '€' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    const k = e.toLowerCase();
    if (k in ENTITIES) return ENTITIES[k];
    return latinEntity(e) ?? m;
  });
}

// Letras acentuadas (&aacute; &ccedil; &atilde; …)
function latinEntity(e) {
  const m = /^([a-z])(acute|grave|circ|tilde|uml|cedil)$/i.exec(e);
  if (!m) return null;
  const marks = { acute: '́', grave: '̀', circ: '̂', tilde: '̃', uml: '̈', cedil: '̧' };
  return (m[1] + marks[m[2].toLowerCase()]).normalize('NFC');
}

/** HTML → Markdown simples. Ignora scripts, estilos, imagens e formulários. */
function htmlToMarkdown(html) {
  let s = String(html || '');
  const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(s);
  if (body) s = body[1];
  s = s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|head|template|iframe|object|form|select|button|nav|footer)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(img|input|meta|link)\b[^>]*>/gi, '')
    .replace(/\r/g, '');
  const linkText = (inner) => inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  s = s
    .replace(/<a\b[^>]*href\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_m, _q, h1, h2, inner) => {
      const href = decodeEntities((h1 ?? h2 ?? '').trim());
      const t = linkText(inner);
      if (!/^https?:\/\//i.test(href)) return t;
      const label = (t || href).replace(/[[\]]/g, '');
      // Plataformas encurtam o texto do link ("https://site.com/pt/se..."): usa o endereço inteiro
      // (endereço solto: o Player transforma em link; "<…>" seria apagado junto com as tags)
      return /^https?:\/\/\S+(\.\.\.|…)$/.test(label) || label === href ? ` ${href} ` : `[${label}](${href})`;
    })
    .replace(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, _l, inner) => `\n\n## ${linkText(inner)}\n\n`)
    .replace(/<h([4-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, _l, inner) => `\n\n### ${linkText(inner)}\n\n`)
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => { const t = inner.trim(); return t ? `**${t}**` : ''; })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => { const t = inner.trim(); return t ? `*${t}*` : ''; })
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|article|ul|ol|table|tr|blockquote|pre|header|main|aside|figure|h\d)\b[^>]*>/gi, '\n\n')
    .replace(/<\/?(td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\*\*\s*\*\*/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.slice(0, MAX_CHARS);
}

/** Página salva .mhtml → o HTML principal dela (decodifica quoted-printable/base64). */
function mhtmlToHtml(raw) {
  const text = String(raw);
  const boundary = /boundary="?([^";\r\n]+)"?/i.exec(text)?.[1];
  const parts = boundary ? text.split(`--${boundary}`) : [text];
  for (const part of parts) {
    const sep = part.search(/\r?\n\r?\n/);
    if (sep < 0) continue;
    const head = part.slice(0, sep);
    if (!/content-type:\s*text\/html/i.test(head)) continue;
    let body = part.slice(sep).replace(/^\r?\n\r?\n/, '');
    const charset = /charset="?([\w-]+)/i.exec(head)?.[1] || 'utf-8';
    let bytes;
    if (/content-transfer-encoding:\s*quoted-printable/i.test(head)) {
      body = body.replace(/=\r?\n/g, '');
      const out = [];
      for (let i = 0; i < body.length; i++) {
        if (body[i] === '=' && /^[0-9A-F]{2}$/i.test(body.substr(i + 1, 2))) { out.push(parseInt(body.substr(i + 1, 2), 16)); i += 2; } else out.push(body.charCodeAt(i) & 0xff);
      }
      bytes = Buffer.from(out);
    } else if (/content-transfer-encoding:\s*base64/i.test(head)) {
      bytes = Buffer.from(body.replace(/\s+/g, ''), 'base64');
    } else {
      bytes = Buffer.from(body, 'latin1');
    }
    try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString('utf8'); }
  }
  return '';
}

/** Markdown do Obsidian/GitHub → o subconjunto que o Player desenha. */
function cleanMarkdown(md) {
  return String(md || '')
    .replace(/\r/g, '')
    .replace(/^---\n[\s\S]*?\n---\n/, '') // propriedades (front matter)
    .replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, '') // imagens embutidas
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/^#{4,6}\s/gm, '### ')
    .replace(/^#\s/gm, '## ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CHARS);
}

async function fileToMarkdown(file) {
  const buf = await fs.promises.readFile(file);
  const ext = file.split('.').pop().toLowerCase();
  if (ext === 'mhtml' || ext === 'mht') return htmlToMarkdown(mhtmlToHtml(buf.toString('latin1')));
  const text = decodeBuffer(buf);
  if (ext === 'html' || ext === 'htm') return htmlToMarkdown(text);
  if (ext === 'md' || ext === 'markdown') return cleanMarkdown(text);
  return text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_CHARS);
}

module.exports = { decodeBuffer, decodeEntities, htmlToMarkdown, mhtmlToHtml, cleanMarkdown, fileToMarkdown };
