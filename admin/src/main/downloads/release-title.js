// O nome de um torrent de livro → título, autor, formato e ano, para a grade e para reconhecer o que
// já está no acervo. Cada site escreve de um jeito:
//   "As bactérias que nos curam (Alexandra Vasconcelos).epub"          Amigos Share
//   "Xiran Jay Zhao - Viuva de ferro.mobi"                             Amigos Share (autor primeiro)
//   "Orixas_ Os Deuses que Habitam e - Reginaldo Prandi.epub"          BJ-Share (título cortado, "_" no lugar de ":")
//   "Como e Dificil Ser Gente!_ Um N - Bueno, Sandra.epub"             BJ-Share ("Sobrenome, Nome")
//   "O Hobbit - J.R.R. Tolkien, Reinaldo José Lopes [2019] [AUDIOBOOK]" CapybaraBR (título primeiro, ano, etiquetas)
// Quem é o autor e quem é o título num "A - B" não dá para saber com certeza: o palpite serve para
// mostrar; a comparação com o acervo (owned.js) olha os pedaços nas duas ordens.
'use strict';

const FORMATS = ['epub', 'pdf', 'mobi', 'azw3', 'azw', 'kfx', 'fb2', 'cbr', 'cbz', 'djvu', 'docx', 'txt', 'rar', 'zip'];
const AUDIO = /\b(audio\s?books?|audiolivros?|audiobook|mp3|m4b|m4a|narrad[oa]|narra[cç][aã]o)\b/i;
const NOT_NAME = /^(o|a|os|as|um|uma|the|de|da|do|das|dos|em|no|na|como|por|para|que|e|el|la|los|las|le|les)$/i;

/** Sem acento, minúsculo, só letras e números separados por um espaço. */
function key(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const tidy = (s) => String(s || '').replace(/_/g, ': ').replace(/\s*:\s*:/g, ':').replace(/\s+([:,;!?])/g, '$1').replace(/\s+/g, ' ').replace(/^[\s\-–—:,.;]+|[\s\-–—:,;]+$/g, '').trim();

/** "Bueno, Sandra" → "Sandra Bueno" (só quando é um nome invertido, não uma lista de autores). */
function flipName(s) {
  const m = /^([^,]{2,40}),\s*([^,]{2,40})$/.exec(s);
  if (!m) return s;
  const [, last, first] = m;
  if (last.trim().split(/\s+/).length > 2 || first.trim().split(/\s+/).length > 3) return s;
  // "J.R.R. Tolkien, Christopher Tolkien" é uma lista: os dois lados têm cara de nome completo
  if (last.trim().split(/\s+/).length >= 2 && first.trim().split(/\s+/).length >= 2) return s;
  return `${first.trim()} ${last.trim()}`;
}

/** Tem cara de nome de pessoa? (0 = não, quanto maior, mais) */
function nameScore(s) {
  const t = String(s || '').trim();
  if (!t || /\d{2,}/.test(t) || /[:!?#]/.test(t)) return 0;
  const words = t.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 7) return 0;
  if (NOT_NAME.test(words[0])) return 0;
  let score = 1;
  if (/^([^,]{2,30}),\s*[^,]{2,30}$/.test(t)) score += 2; // "Sobrenome, Nome"
  if (/\b[A-Z]\.(\s?[A-Z]\.)*/.test(t)) score += 2; // iniciais: "J.R.R."
  if (words.length >= 2 && words.length <= 4) score += 1;
  if (words.every((w) => /^[A-ZÀ-Ý]/.test(w) || /^(de|da|do|dos|das|e|von|van|del|di|le|la)$/i.test(w))) score += 1;
  return score;
}

/**
 * @param {string} raw     nome do torrent
 * @param {object} [o]
 * @param {(name: string) => boolean} [o.knownAuthor]  este texto é um autor do acervo?
 * @returns {{ title, author, format, year, audio, pack, series, parts: string[] }}
 */
function parseRelease(raw, { knownAuthor = null } = {}) {
  let s = String(raw || '').replace(/[\u0000-\u001f]/g, ' ').trim();
  const out = { title: '', author: '', format: '', year: null, audio: AUDIO.test(s), pack: /\b(pack|cole[cç][aã]o|collection|box|obras completas|complete works|s[ée]rie completa)\b/i.test(s), series: '', parts: [] };

  // Extensão no fim ("….epub", "….English.pdf")
  const ext = /\.([a-z0-9]{2,5})$/i.exec(s);
  if (ext && FORMATS.includes(ext[1].toLowerCase())) { out.format = ext[1].toLowerCase(); s = s.slice(0, ext.index); }
  s = s.replace(/\.(English|Portuguese|Brazilian|Spanish|Portugu[eê]s|Ingl[eê]s)$/i, '');

  // Etiquetas entre colchetes e chaves: ano, formato, grupo, série
  s = s.replace(/\[([^\]]*)\]|\{([^}]*)\}/g, (m, sq, cu) => {
    const t = (sq ?? cu ?? '').trim();
    const y = /^(1[5-9]\d\d|20\d\d)(\.\w+)?$/.exec(t);
    if (y) { out.year = Number(y[1]); return ' '; }
    if (FORMATS.includes(t.toLowerCase())) { if (!out.format) out.format = t.toLowerCase(); return ' '; }
    if (cu != null && /#\s*\d+|vol/i.test(t)) { out.series = tidy(t); return ' '; }
    // "[Box] Trilogia…", "[Volume Único]" fazem parte do nome; o resto é grupo ou qualidade
    return /^(box|volume [uú]nico|vol\.? ?\d+|livro \d+)$/i.test(t) ? ` ${t} ` : ' ';
  });
  if (!out.year) { const y = /(?:^|[\s(])((?:19|20)\d\d)(?:[\s).]|$)/.exec(s.slice(-12)); if (y) { out.year = Number(y[1]); s = s.replace(new RegExp(`[\\s(]*${y[1]}[)\\s.]*$`), ''); } }
  s = s.replace(/^-\w{1,3}-\s+/, ''); // "-s- Histórias…" (marca de quem postou)

  // Nome sem espaços: "JRRTolkien-OSilmarillion", "Autor.Nome.-.Titulo"
  if (!/\s/.test(s)) s = s.replace(/[._]+/g, ' ').replace(/([a-zà-ÿ])([A-ZÀ-Ý])/g, '$1 $2').replace(/-/g, ' - ');

  // "(Autor)" no fim
  let paren = '';
  const pm = /\s*\(([^()]{3,60})\)\s*$/.exec(s);
  if (pm && nameScore(pm[1]) >= 2) { paren = pm[1].trim(); s = s.slice(0, pm.index); }

  const parts = s.split(/\s+[-–—]\s+/).map(tidy).filter(Boolean);
  out.parts = [...parts, ...(paren ? [paren] : [])];

  const isAuthor = (p) => (knownAuthor && knownAuthor(p) ? 10 : 0) + nameScore(p);
  if (paren) { out.author = paren; out.title = parts.join(' - '); } else if (parts.length <= 1) { out.title = parts[0] || tidy(s); } else {
    const first = isAuthor(parts[0]);
    // Um sobrenome sozinho no fim ("… - Greene") também é autor
    const last = isAuthor(parts[parts.length - 1]) + (/^[A-ZÀ-Ý][a-zà-ÿ]+$/.test(parts[parts.length - 1]) ? 1 : 0);
    // Empate: o costume mais comum é "Título - Autor"
    const authorLast = last >= first && last > 0;
    if (authorLast && last > 0) { out.author = parts[parts.length - 1]; out.title = parts.slice(0, -1).join(' - '); } else if (first > 0) { out.author = parts[0]; out.title = parts.slice(1).join(' - '); } else out.title = parts.join(' - ');
  }
  out.author = flipName(out.author).replace(/\s+/g, ' ').trim();
  out.title = tidy(out.title) || tidy(String(raw || ''));
  return out;
}

const ISSUE_NOISE = /\b(cbr|cbz|cb7|pdf|epub|hq|hqs|scan|scans|digital|c2c|retail|completo|completa|complete|pt|br|ptbr|portugues|ed|edicao|edition|n|no|num|numero|vol|volume|v|tomo)\b/g;

/**
 * Chave de uma HQ ou revista para comparar com o acervo: sem acento, sem ano, sem as palavras de
 * formato e de numeração, e com os números sem zeros à esquerda.
 * "Tex.012_(1975)_[CRG].cbr", "Tex nº 12" e "Tex 12" → "tex 12".
 */
function issueKey(raw) {
  const s = String(raw || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ').replace(/\([^)]*\)/g, ' ').replace(/[#º°ª]/g, ' ');
  return key(s).replace(ISSUE_NOISE, ' ').replace(/\b0+(\d)/g, '$1').replace(/\s+/g, ' ').trim();
}

/**
 * O nome de um torrent de HQ ou revista: não tem "título - autor", então fica o nome limpo.
 * { title, author: '', format, year, audio: false, pack, series: '', parts }
 */
function parseIssue(raw) {
  let s = String(raw || '').replace(/[\u0000-\u001f]/g, ' ').trim();
  const out = { title: '', author: '', format: '', year: null, audio: false, pack: /\b(pack|cole[cç][aã]o|collection|completa?|s[ée]rie completa|\d+\s*a\s*\d+|#?\d+\s*-\s*#?\d+)\b/i.test(s), series: '', parts: [] };
  const ext = /\.([a-z0-9]{2,5})$/i.exec(s);
  if (ext && FORMATS.includes(ext[1].toLowerCase())) { out.format = ext[1].toLowerCase(); s = s.slice(0, ext.index); }
  const y = /[([]((?:19|20)\d\d)[)\]]/.exec(s);
  if (y) out.year = Number(y[1]);
  const fm = /[([](cbr|cbz|pdf|epub)[)\]]/i.exec(s);
  if (!out.format && fm) out.format = fm[1].toLowerCase();
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');
  if (!/\s/.test(s.trim())) s = s.replace(/[._]+/g, ' ');
  out.title = tidy(s.replace(/_/g, ' ')) || tidy(String(raw || ''));
  out.parts = [out.title];
  return out;
}

module.exports = { parseRelease, parseIssue, issueKey, key, nameScore, flipName, FORMATS };
