#!/usr/bin/env node
// Gera dados de demonstração em demo-data/ (ignorada pelo git):
//  - demo-data/channel/…  um "canal" falso com HQs, mangás, revistas e livros já publicados,
//                          para rodar o leitor e o Admin sem Telegram (--demo) e tirar os
//                          prints do README;
//  - demo-data/importar/… arquivos soltos para testar a importação do Admin (CBZ com
//                          ComicInfo.xml, PDF, EPUB, CB7, pasta só com imagens).
//
// As HQs e as capas são inventadas (séries, editoras e autores fictícios) e desenhadas aqui
// mesmo; os livros são clássicos em domínio público, com textos de exemplo escritos para a
// demonstração (não é o texto original).
//
// Uso: node scripts/make-demo-data.js
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const out = path.join(root, 'demo-data');
const channel = path.join(out, 'channel');
const mediaDir = path.join(channel, 'media');
const importDir = path.join(out, 'importar');
const tmp = path.join(out, 'tmp');

const uid = () => crypto.randomUUID();
const day = 24 * 3600 * 1000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * day).toISOString();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── ZIP (sem compressão: imagens já são comprimidas) ────────────────────

function makeZip(file, entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const n = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, cd, end]));
}

// ── PDF com páginas em JPEG ──────────────────────────────────────────────

function jpegSize(buf) {
  for (let i = 2; i < buf.length;) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xc3) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return { w: 800, h: 1200 };
}

function makeImagePdf(file, jpegs, { title = '', author = '' } = {}) {
  const chunks = [];
  const offsets = [];
  let len = 0;
  const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); chunks.push(buf); len += buf.length; };
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const n = jpegs.length;
  // 1 catálogo, 2 páginas, 3 info; cada página: página, conteúdo, imagem
  const pageId = (i) => 4 + i * 3;
  const obj = (id, body) => { offsets[id] = len; push(`${id} 0 obj\n`); push(body); push('\nendobj\n'); };
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${jpegs.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${n} >>`);
  obj(3, `<< /Title (${title.replace(/[()\\]/g, '')}) /Author (${author.replace(/[()\\]/g, '')}) /Producer (Alexandria demo) >>`);
  jpegs.forEach((jpg, i) => {
    const { w, h } = jpegSize(jpg);
    const pw = 595; const ph = Math.round((595 * h) / w);
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(pageId(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Contents ${pageId(i) + 1} 0 R /Resources << /XObject << /Im0 ${pageId(i) + 2} 0 R >> >> >>`);
    obj(pageId(i) + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    offsets[pageId(i) + 2] = len;
    push(`${pageId(i) + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
    push(jpg);
    push('\nendstream\nendobj\n');
  });
  const total = 4 + n * 3;
  const xref = len;
  push(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let id = 1; id < total; id++) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${total} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  fs.writeFileSync(file, Buffer.concat(chunks));
}

// ── Capas e páginas desenhadas ───────────────────────────────────────────

const FONT = 'Impact, Haettenschweiler, Arial Black, sans-serif';
const SERIF = 'Georgia, Times New Roman, serif';

function halftone(id, color, size = 14, r = 3.2) {
  return `<pattern id="${id}" width="${size}" height="${size}" patternUnits="userSpaceOnUse" patternTransform="rotate(30)"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="${color}"/></pattern>`;
}

/** Ilustração simples de cada série (silhuetas geométricas). */
function art(kind, c) {
  switch (kind) {
    case 'western': return `<circle cx="450" cy="640" r="190" fill="${c.sun}"/><path d="M0 820 L180 620 L300 760 L420 600 L600 800 L760 640 L900 760 L900 1200 L0 1200 Z" fill="${c.dark}"/>
      <path d="M520 700 l18 -90 l40 0 l18 90 l70 0 l-10 18 l-196 0 l-10 -18 Z M548 610 q30 -40 60 0" fill="#1a120c"/><rect x="535" y="718" width="90" height="170" fill="#1a120c"/><rect x="545" y="880" width="26" height="120" fill="#1a120c"/><rect x="590" y="880" width="26" height="120" fill="#1a120c"/>`;
    case 'space': return `<circle cx="660" cy="430" r="150" fill="${c.sun}"/><circle cx="660" cy="430" r="230" fill="none" stroke="${c.light}" stroke-width="10" transform="rotate(-20 660 430) scale(1 .35) translate(0 800)"/>
      ${Array.from({ length: 40 }, (_, i) => `<circle cx="${(i * 197) % 900}" cy="${300 + ((i * 131) % 600)}" r="${1 + (i % 3)}" fill="#fff"/>`).join('')}
      <path d="M300 980 L380 640 L460 980 Z" fill="${c.light}"/><path d="M380 600 L410 660 L350 660 Z" fill="${c.accent}"/><path d="M330 900 L270 1000 L340 960 Z M430 900 L490 1000 L420 960 Z" fill="${c.accent}"/>`;
    case 'noir': return `<rect x="0" y="300" width="900" height="900" fill="${c.dark}"/>${Array.from({ length: 9 }, (_, i) => `<rect x="${i * 100}" y="${300 + (i % 3) * 60}" width="80" height="900" fill="${i % 2 ? '#1c1c22' : '#24242c'}"/>`).join('')}
      ${Array.from({ length: 12 }, (_, i) => `<rect x="${30 + i * 75}" y="${420 + (i % 4) * 110}" width="20" height="30" fill="${c.sun}"/>`).join('')}
      <path d="M560 1200 L560 860 q0 -60 60 -70 l50 -10 q60 10 60 80 L730 1200 Z" fill="#0b0b0d"/><path d="M590 800 L700 800 L690 760 q-50 -40 -100 0 Z" fill="#0b0b0d"/><rect x="560" y="790" width="170" height="16" fill="#0b0b0d"/>`;
    case 'humor': return `<circle cx="450" cy="720" r="250" fill="${c.sun}"/><circle cx="370" cy="660" r="30" fill="#222"/><circle cx="530" cy="660" r="30" fill="#222"/><path d="M330 790 q120 120 240 0" stroke="#222" stroke-width="24" fill="none" stroke-linecap="round"/>
      <path d="M120 420 l40 30 l-50 10 Z M760 460 l40 -30 l0 50 Z M150 1000 l50 -20 l-10 50 Z" fill="${c.accent}"/>`;
    case 'manga': return `<circle cx="450" cy="600" r="260" fill="${c.sun}" opacity=".9"/><path d="M0 900 Q200 760 450 880 T900 860 L900 1200 L0 1200 Z" fill="${c.dark}"/>
      <path d="M430 500 l40 0 l30 330 l-100 0 Z" fill="#222"/><path d="M380 520 q70 -80 140 0 q-70 -30 -140 0 Z" fill="#222"/><path d="M100 300 L800 300" stroke="${c.accent}" stroke-width="6"/>`;
    case 'sertao': return `<rect x="0" y="300" width="900" height="900" fill="${c.light}"/><circle cx="680" cy="470" r="120" fill="${c.sun}"/>
      <path d="M0 980 Q450 860 900 980 L900 1200 L0 1200 Z" fill="${c.dark}"/><path d="M200 980 l0 -200 m0 70 l-40 -30 m40 60 l50 -40 M700 990 l0 -150 m0 50 l40 -40" stroke="${c.dark}" stroke-width="22" stroke-linecap="round"/>`;
    default: return '';
  }
}

async function comicCover(file, s, w) {
  const c = s.colors;
  const num = w.number ? `Nº ${w.number}` : w.volume ? `VOL. ${w.volume}` : '';
  const title = s.cover || s.name;
  const words = title.toUpperCase().split(' ');
  const lines = [];
  for (const x of words) { const last = lines[lines.length - 1]; if (last && `${last} ${x}`.length <= 11) lines[lines.length - 1] = `${last} ${x}`; else lines.push(x); }
  const size = lines.some((l) => l.length > 9) ? 96 : 118;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200">
  <defs>${halftone('ht', c.dot)}</defs>
  <rect width="900" height="1200" fill="${c.bg}"/>
  <rect width="900" height="1200" fill="url(#ht)" opacity=".35"/>
  ${art(s.art, c)}
  <rect x="0" y="0" width="900" height="${110 + lines.length * size}" fill="${c.band}"/>
  <rect x="34" y="28" width="210" height="44" fill="${c.bg}"/><text x="139" y="59" font-family="${FONT}" font-size="26" text-anchor="middle" fill="${c.band}">${esc(s.publisher.toUpperCase())}</text>
  <text x="866" y="62" font-family="${FONT}" font-size="40" text-anchor="end" fill="${c.bg}">${esc(num)}</text>
  ${lines.map((l, i) => `<text x="40" y="${86 + (i + 1) * size}" font-family="${FONT}" font-size="${size}" fill="${c.title}" stroke="#111" stroke-width="3" letter-spacing="2">${esc(l)}</text>`).join('')}
  ${w.title !== s.name ? `<rect x="40" y="1060" width="820" height="90" fill="${c.band}"/><text x="60" y="1120" font-family="${FONT}" font-size="44" fill="${c.bg}">${esc(w.title.toUpperCase().slice(0, 28))}</text>` : ''}
  <rect x="740" y="${130 + lines.length * size}" width="130" height="58" fill="#fff"/><text x="805" y="${170 + lines.length * size}" font-family="${FONT}" font-size="30" text-anchor="middle" fill="#111">Cr$ ${3 + (Number(w.number) || 1) % 5},00</text>
  <rect x="8" y="8" width="884" height="1184" fill="none" stroke="#111" stroke-width="6"/>
</svg>`;
  await sharp(Buffer.from(svg)).jpeg({ quality: 84 }).toFile(file);
}

async function bookCover(file, b) {
  const c = b.colors;
  const lines = [];
  for (const x of b.title.split(' ')) { const last = lines[lines.length - 1]; if (last && `${last} ${x}`.length <= 14) lines[lines.length - 1] = `${last} ${x}`; else lines.push(x); }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200">
  <rect width="800" height="1200" fill="${c.bg}"/>
  <rect x="40" y="40" width="720" height="1120" fill="none" stroke="${c.fg}" stroke-width="3"/>
  <rect x="56" y="56" width="688" height="1088" fill="none" stroke="${c.fg}" stroke-width="1.5"/>
  <text x="400" y="190" font-family="${SERIF}" font-size="34" letter-spacing="6" text-anchor="middle" fill="${c.fg}">${esc(b.authors[0].toUpperCase())}</text>
  <line x1="300" y1="230" x2="500" y2="230" stroke="${c.fg}" stroke-width="2"/>
  ${lines.map((l, i) => `<text x="400" y="${420 + i * 92}" font-family="${SERIF}" font-size="80" font-style="italic" text-anchor="middle" fill="${c.fg}">${esc(l)}</text>`).join('')}
  <g transform="translate(400 ${560 + lines.length * 92})" stroke="${c.fg}" fill="none" stroke-width="3">
    <circle r="70"/><circle r="52" stroke-width="1.5"/><path d="M0 -40 L-26 34 M0 -40 L26 34 M-15 6 L15 6"/>
  </g>
  <text x="400" y="1060" font-family="${SERIF}" font-size="26" letter-spacing="8" text-anchor="middle" fill="${c.fg}">${esc((b.publisher || 'DOMÍNIO PÚBLICO').toUpperCase())} · ${b.year}</text>
</svg>`;
  await sharp(Buffer.from(svg)).jpeg({ quality: 86 }).toFile(file);
}

const BALLOONS = ['Depressa, antes que anoiteça!', 'Você ouviu isso?', 'Nada é o que parece nesta cidade…', 'Segure firme!', 'Então era você o tempo todo!', 'O mapa leva até a serra.', 'Ninguém atravessa o deserto sozinho.', 'Preparem os motores!', 'Hahaha! Essa foi boa!', 'Silêncio… eles estão chegando.'];

async function comicPage(s, i, n) {
  const c = s.colors;
  const layouts = [[[0, 0, 1, .5], [0, .5, .5, .5], [.5, .5, .5, .5]], [[0, 0, .5, .4], [.5, 0, .5, .4], [0, .4, 1, .6]], [[0, 0, 1, .33], [0, .33, 1, .34], [0, .67, 1, .33]], [[0, 0, .6, .5], [.6, 0, .4, .5], [0, .5, .4, .5], [.4, .5, .6, .5]]];
  const L = layouts[i % layouts.length];
  const W = 800; const H = 1200; const m = 30; const g = 16;
  const panels = L.map(([x, y, w, h], k) => {
    const px = m + x * (W - 2 * m) + (x ? g / 2 : 0); const py = m + y * (H - 2 * m) + (y ? g / 2 : 0);
    const pw = w * (W - 2 * m) - (x ? g / 2 : 0) - (x + w < 1 ? g / 2 : 0); const ph = h * (H - 2 * m) - (y ? g / 2 : 0) - (y + h < 1 ? g / 2 : 0);
    const hue = [c.bg, c.sun, c.light, c.band][(i + k) % 4];
    const text = BALLOONS[(i * 3 + k) % BALLOONS.length];
    // Quebra o texto em linhas que cabem no quadrinho (~12 px por letra, com folga)
    const perLine = Math.max(8, Math.floor((pw - 72) / 12));
    const tl = [];
    for (const x of text.split(' ')) { const last = tl[tl.length - 1]; if (last && `${last} ${x}`.length <= perLine) tl[tl.length - 1] = `${last} ${x}`; else tl.push(x); }
    const bw = Math.min(pw - 32, 40 + Math.max(...tl.map((l) => l.length)) * 12);
    const bh = 30 + tl.length * 27;
    return `<g><rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="${hue}"/><rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="url(#ht)" opacity=".3"/>
      <circle cx="${px + pw * (.3 + ((i + k) % 3) * .2)}" cy="${py + ph * .62}" r="${Math.min(pw, ph) * .22}" fill="${c.dark}" opacity=".85"/>
      <path d="M${px} ${py + ph} L${px + pw * .35} ${py + ph * .7} L${px + pw * .7} ${py + ph * .85} L${px + pw} ${py + ph * .66} L${px + pw} ${py + ph} Z" fill="${c.dark}"/>
      <rect x="${px + 16}" y="${py + 16}" rx="22" width="${bw}" height="${bh}" fill="#fff" stroke="#111" stroke-width="3"/>
      ${tl.map((l, j) => `<text x="${px + 34}" y="${py + 52 + j * 27}" font-family="Comic Sans MS, Segoe Print, sans-serif" font-size="21" fill="#111">${esc(l)}</text>`).join('')}
      <rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="none" stroke="#111" stroke-width="5"/></g>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs>${halftone('ht', c.dot, 12, 2.6)}</defs><rect width="${W}" height="${H}" fill="#f4eedf"/>${panels}
    <text x="${W / 2}" y="${H - 8}" font-family="${FONT}" font-size="18" text-anchor="middle" fill="#555">${i + 1}</text></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 72 }).toBuffer();
}

// ── EPUB ─────────────────────────────────────────────────────────────────

const LOREM = [
  'A chuva caía mansa sobre os telhados quando a carta chegou, dobrada em quatro e com o lacre já meio desfeito pelo caminho. Ninguém na casa sabia de onde viera, e cada um tinha uma teoria diferente.',
  'Havia na cidade um costume antigo de sentar às portas no fim da tarde, e era ali, entre cadeiras de palhinha e conversas sem pressa, que as notícias corriam mais depressa do que o próprio vento.',
  'Ele guardava os livros em pilhas tortas, que pareciam sempre a ponto de cair, mas nunca caíam. Dizia que cada pilha tinha a sua ordem secreta, e que só ele conhecia o fio que as mantinha de pé.',
  'O trem atrasou duas horas, e nesse tempo ela leu a mesma página três vezes sem entender uma palavra. Pensava no que diria ao chegar, e cada frase ensaiada lhe parecia mais tola do que a anterior.',
  'Na manhã seguinte o rio amanheceu mais alto, e os barqueiros se reuniram no cais para decidir se valia a pena arriscar a travessia. Venceu, como sempre, a teimosia do mais velho.',
  'Não há nada mais difícil do que contar uma história que todos acham que já conhecem. Cada um traz a sua versão, e a verdade, se é que existe, fica escondida em algum ponto entre elas.',
];

function makeEpub(file, b, coverJpg) {
  const id = `urn:uuid:${uid()}`;
  const chapters = Array.from({ length: 5 }, (_, i) => ({ id: `cap${i + 1}`, title: `Capítulo ${['I', 'II', 'III', 'IV', 'V'][i]}`, paras: Array.from({ length: 14 }, (__, k) => LOREM[(i + k) % LOREM.length]) }));
  const xhtml = (title, body) => `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR"><head><title>${esc(title)}</title><link rel="stylesheet" href="estilo.css"/></head><body>${body}</body></html>`;
  const entries = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip') },
    { name: 'META-INF/container.xml', data: Buffer.from('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>') },
    { name: 'OEBPS/content.opf', data: Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="pt-BR">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">${id}</dc:identifier><dc:title>${esc(b.title)}</dc:title><dc:creator>${esc(b.authors[0])}</dc:creator>
<dc:language>pt-BR</dc:language><dc:date>${b.year}</dc:date><dc:publisher>Alexandria (demonstração)</dc:publisher>
<dc:description>${esc(b.description)}</dc:description><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta><meta name="cover" content="capa"/>
</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="estilo.css" media-type="text/css"/>
<item id="capa" href="capa.jpg" media-type="image/jpeg" properties="cover-image"/><item id="rosto" href="rosto.xhtml" media-type="application/xhtml+xml"/>
${chapters.map((c) => `<item id="${c.id}" href="${c.id}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest>
<spine><itemref idref="rosto"/>${chapters.map((c) => `<itemref idref="${c.id}"/>`).join('')}</spine></package>`) },
    { name: 'OEBPS/estilo.css', data: Buffer.from('body{margin:0 4%;} h1{font-size:1.6em;text-align:center;margin:2em 0 1em;font-weight:normal;letter-spacing:.05em} p{text-indent:1.4em;margin:0 0 .4em} .rosto{text-align:center;margin-top:30%} .rosto p{text-indent:0}') },
    { name: 'OEBPS/capa.jpg', data: coverJpg },
    { name: 'OEBPS/nav.xhtml', data: Buffer.from(xhtml('Sumário', `<nav epub:type="toc"><h1>Sumário</h1><ol>${chapters.map((c) => `<li><a href="${c.id}.xhtml">${c.title}</a></li>`).join('')}</ol></nav>`)) },
    { name: 'OEBPS/rosto.xhtml', data: Buffer.from(xhtml(b.title, `<div class="rosto"><h1>${esc(b.title)}</h1><p>${esc(b.authors[0])}</p><p>${b.year}</p><p><em>Texto de exemplo para a demonstração do Alexandria.</em></p></div>`)) },
    ...chapters.map((c) => ({ name: `OEBPS/${c.id}.xhtml`, data: Buffer.from(xhtml(c.title, `<h1>${c.title}</h1>${c.paras.map((p) => `<p>${esc(p)}</p>`).join('')}`)) })),
  ];
  makeZip(file, entries);
}

// ── Acervo fictício ──────────────────────────────────────────────────────

const SERIES = [
  { name: 'O Cavaleiro de Prata', publisher: 'Editora Estrela', art: 'western', category: 'Faroeste', authors: ['Marco Tavares'], artists: ['Luigi Ferraro'], years: [1972, 1976], count: 8, kind: 'comic', tags: ['faroeste', 'aventura', 'bonelli'],
    colors: { bg: '#E9B44C', band: '#9B2915', title: '#F6E7C1', dot: '#7a3b14', sun: '#F3D27A', dark: '#5C2E12', light: '#F6E7C1', accent: '#1f1a14' },
    description: 'Mensal de faroeste dos anos 70: o cavaleiro de prata atravessa o sertão americano atrás de justiça, sempre com um cavalo cansado e um mapa incompleto.' },
  { name: 'Patrulha Estelar', publisher: 'Editora Órbita', art: 'space', category: 'Ficção científica', authors: ['Helena Vasques'], artists: ['Rui Matsuda'], years: [1978, 1980], count: 6, kind: 'comic', tags: ['ficção científica', 'espaço'],
    colors: { bg: '#1E2A4A', band: '#E8C547', title: '#FFFFFF', dot: '#3b4e85', sun: '#E07A3F', dark: '#0F1630', light: '#C9D6F2', accent: '#E8C547' },
    description: 'Ficção científica de banca: a tripulação da nave Aurora patrulha as rotas entre as colônias de Júpiter, com uma capa mais exagerada que a outra.' },
  { name: 'Detetive Sombra', publisher: 'Editora Noturna', art: 'noir', category: 'Policial', authors: ['Otávio Brandão'], artists: ['Celso Amaral'], years: [1965, 1968], count: 5, kind: 'comic', tags: ['policial', 'noir'],
    colors: { bg: '#2B2B33', band: '#C8102E', title: '#F2F2F2', dot: '#46464f', sun: '#F2C14E', dark: '#15151a', light: '#9a9aa6', accent: '#C8102E' },
    description: 'Policial noir em preto, branco e vermelho: um detetive sem nome resolve casos nas ruas molhadas de uma metrópole que nunca dorme.' },
  { name: 'Almanaque do Riso', publisher: 'Editora Alegria', art: 'humor', category: 'Humor', authors: ['Vários autores'], artists: ['Vários artistas'], years: [1979, 1982], count: 4, kind: 'magazine', tags: ['humor', 'almanaque'],
    colors: { bg: '#4FB3BF', band: '#F25C54', title: '#FFF6D5', dot: '#2d8c97', sun: '#FFD166', dark: '#1d6a73', light: '#FFF6D5', accent: '#F25C54' },
    description: 'Almanaque anual de humor com tiras, passatempos, piadas e histórias curtas — daqueles que a gente lia nas férias.' },
  { name: 'Viajante do Vento', publisher: 'Editora Sakura', art: 'manga', category: 'Aventura', authors: ['Aiko Moriyama'], artists: ['Aiko Moriyama'], years: [1994, 1995], count: 3, kind: 'manga', rtl: true, cover: 'Viajante do Vento', tags: ['mangá', 'aventura', 'fantasia'],
    colors: { bg: '#F2E8CF', band: '#386641', title: '#F2E8CF', dot: '#c9b98f', sun: '#BC4749', dark: '#386641', light: '#A7C957', accent: '#BC4749' },
    description: 'Mangá de fantasia: uma jovem cartógrafa viaja de vila em vila seguindo o vento, desenhando mapas de lugares que ainda não existem.' },
];

const ALBUMS = [
  { title: 'Contos do Sertão', publisher: 'Editora Mandacaru', art: 'sertao', category: 'Drama', authors: ['Severino Lima'], artists: ['Rosa Andrade'], year: 1986, tags: ['nacional', 'sertão', 'álbum'],
    colors: { bg: '#D9A05B', band: '#6B3E26', title: '#F7E3C3', dot: '#a8733a', sun: '#F2C14E', dark: '#6B3E26', light: '#E8C79A', accent: '#2a1a12' },
    description: 'Álbum de histórias curtas sobre o sertão nordestino — a seca, as festas, os encontros e as partidas — em traço seco e cores de terra.' },
  { title: 'A Cidade Submersa', publisher: 'Editora Órbita', art: 'space', category: 'Ficção científica', authors: ['Helena Vasques'], artists: ['Rui Matsuda'], year: 1981, tags: ['ficção científica', 'álbum'],
    colors: { bg: '#0F4C5C', band: '#E36414', title: '#FFFFFF', dot: '#1d6a7d', sun: '#FB8B24', dark: '#0a2f39', light: '#9AD1D4', accent: '#E36414' },
    description: 'Graphic novel de ficção científica: uma expedição encontra, no fundo do oceano, uma cidade que ainda espera visitantes.' },
];

const BOOKS = [
  { title: 'Dom Casmurro', authors: ['Machado de Assis'], year: 1899, category: 'Romance', tags: ['clássico', 'literatura brasileira', 'realismo'], format: 'epub', colors: { bg: '#2F3E46', fg: '#E9E3D3' },
    description: 'Bento Santiago, já velho, reconstrói a própria vida e o amor por Capitu — e deixa ao leitor a dúvida que atravessa gerações.' },
  { title: 'Memórias Póstumas de Brás Cubas', authors: ['Machado de Assis'], year: 1881, category: 'Romance', tags: ['clássico', 'literatura brasileira', 'realismo'], format: 'epub', colors: { bg: '#6B2737', fg: '#F3E9D2' },
    description: 'Um defunto-autor narra, com ironia e sem pressa, a vida que levou — e o que deixou de fazer com ela.' },
  { title: 'Quincas Borba', authors: ['Machado de Assis'], year: 1891, category: 'Romance', tags: ['clássico', 'literatura brasileira'], format: 'pdf', colors: { bg: '#40513B', fg: '#EDF1D6' },
    description: 'Rubião herda uma fortuna, um cachorro e uma filosofia — e descobre no Rio de Janeiro o preço de cada um.' },
  { title: 'Iracema', authors: ['José de Alencar'], year: 1865, category: 'Romance', tags: ['clássico', 'literatura brasileira', 'romantismo'], format: 'epub', colors: { bg: '#3A5A40', fg: '#F1E9D2' },
    description: 'A lenda da virgem dos lábios de mel e do guerreiro estrangeiro, contada como um poema em prosa sobre a fundação do Ceará.' },
  { title: 'O Cortiço', authors: ['Aluísio Azevedo'], year: 1890, category: 'Romance', tags: ['clássico', 'literatura brasileira', 'naturalismo'], format: 'epub', colors: { bg: '#8C5A3C', fg: '#F6EAD7' },
    description: 'A vida coletiva de um cortiço carioca, onde trabalho, ambição e desejo se misturam como num organismo vivo.' },
  { title: 'Triste Fim de Policarpo Quaresma', authors: ['Lima Barreto'], year: 1915, category: 'Romance', tags: ['clássico', 'literatura brasileira'], format: 'epub', colors: { bg: '#264653', fg: '#E9F5DB' },
    description: 'O major Quaresma ama o Brasil com uma devoção tão sincera quanto desastrada — e paga caro por cada projeto patriótico.' },
  { title: 'Viagem ao Centro da Terra', authors: ['Júlio Verne'], year: 1864, category: 'Aventura', series: 'Viagens Extraordinárias', number: '3', tags: ['clássico', 'aventura', 'ficção científica'], format: 'epub', colors: { bg: '#5C3D2E', fg: '#F4E3C1' },
    description: 'Um professor obstinado, seu sobrinho e um guia islandês descem por um vulcão extinto em busca do centro do planeta.' },
  { title: 'Vinte Mil Léguas Submarinas', authors: ['Júlio Verne'], year: 1870, category: 'Aventura', series: 'Viagens Extraordinárias', number: '6', tags: ['clássico', 'aventura', 'ficção científica'], format: 'epub', colors: { bg: '#1D3557', fg: '#F1FAEE' },
    description: 'A bordo do Nautilus, o professor Aronnax conhece o misterioso capitão Nemo e um oceano que ninguém tinha visto.' },
  { title: 'Um Estudo em Vermelho', authors: ['Arthur Conan Doyle'], year: 1887, category: 'Policial', series: 'Sherlock Holmes', number: '1', tags: ['clássico', 'policial'], format: 'epub', colors: { bg: '#7F1D1D', fg: '#FDF2E9' },
    description: 'O primeiro encontro entre Sherlock Holmes e o doutor Watson, e um crime em Londres cuja origem está do outro lado do mundo.' },
  { title: 'O Signo dos Quatro', authors: ['Arthur Conan Doyle'], year: 1890, category: 'Policial', series: 'Sherlock Holmes', number: '2', tags: ['clássico', 'policial'], format: 'pdf', colors: { bg: '#3D405B', fg: '#F4F1DE' },
    description: 'Um tesouro, um pacto e um desaparecimento levam Holmes e Watson a uma perseguição pelo Tâmisa.' },
];

const SUBTITLES = {
  'O Cavaleiro de Prata': ['O Vale da Poeira', 'Ouro de Tolo', 'A Trilha dos Apaches', 'Justiça ao Meio-Dia', 'O Último Comboio', 'Sombras no Cânion', 'A Cidade Fantasma', 'Duelo na Fronteira'],
  'Patrulha Estelar': ['Rota para Io', 'O Sinal de Ganimedes', 'Tempestade Solar', 'Os Desertores', 'Calisto em Chamas', 'Retorno à Terra'],
  'Detetive Sombra': ['Chuva sobre o Cais', 'O Homem do Chapéu Cinza', 'Bilhete sem Remetente', 'Noite no Hotel Central', 'O Caso do Relógio Parado'],
  'Almanaque do Riso': ['Almanaque 1979', 'Almanaque 1980', 'Almanaque 1981', 'Almanaque 1982'],
  'Viajante do Vento': ['O Primeiro Mapa', 'A Vila das Pipas', 'Além das Montanhas'],
};

// ── Geração ──────────────────────────────────────────────────────────────

(async () => {
  fs.rmSync(channel, { recursive: true, force: true });
  fs.rmSync(importDir, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const d of [mediaDir, importDir, tmp]) fs.mkdirSync(d, { recursive: true });

  const messages = [];
  let nextId = 10;
  const now = Math.floor(Date.now() / 1000);
  const addMsg = (m) => { const id = nextId++; messages.push({ id, date: now - (500 - id) * 3600, ...m }); return id; };
  const works = [];

  // Arquivos-base de HQ (reaproveitados por várias obras para a demonstração ficar leve)
  const baseFiles = {};
  for (const s of [...SERIES, ...ALBUMS.map((a) => ({ ...a, name: a.title }))]) {
    const pages = await Promise.all(Array.from({ length: 14 }, (_, i) => comicPage(s, i, 14)));
    const coverBuf = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`)).jpeg().toBuffer();
    baseFiles[s.name] = { pages, coverBuf };
  }

  async function addComic(s, w, idx) {
    const coverFile = path.join(mediaDir, `capa-${idx}.jpg`);
    await comicCover(coverFile, s, w);
    const cover = fs.readFileSync(coverFile);
    const pages = [cover, ...baseFiles[s.name].pages];
    const fmt = w.format;
    const name = `${s.name.replace(/\s+/g, '-').toLowerCase()}-${w.number || w.volume || idx}.${fmt}`;
    const file = path.join(mediaDir, name);
    if (fmt === 'pdf') makeImagePdf(file, pages, { title: w.title, author: s.authors[0] });
    else if (fmt === 'cb7') {
      const src = path.join(tmp, `cb7-${idx}`);
      fs.mkdirSync(src, { recursive: true });
      pages.forEach((p, i) => fs.writeFileSync(path.join(src, `${String(i + 1).padStart(3, '0')}.jpg`), p));
      const SevenZip = require(path.join(root, 'reader', 'node_modules', '7z-wasm'));
      const sz = await SevenZip({ print: () => {}, printErr: () => {} });
      sz.FS.mkdir('/w'); sz.FS.mount(sz.NODEFS, { root: tmp }, '/w'); sz.FS.chdir('/w');
      sz.callMain(['a', '-t7z', '-mx=1', path.basename(file), `cb7-${idx}/*`]);
      fs.renameSync(path.join(tmp, path.basename(file)), file);
    } else {
      const info = `<?xml version="1.0"?><ComicInfo><Title>${esc(w.title)}</Title><Series>${esc(s.name)}</Series><Number>${w.number || ''}</Number><Year>${w.year}</Year><Writer>${esc(s.authors.join(', '))}</Writer><Penciller>${esc(s.artists.join(', '))}</Penciller><Publisher>${esc(s.publisher)}</Publisher><LanguageISO>pt</LanguageISO><PageCount>${pages.length}</PageCount></ComicInfo>`;
      makeZip(file, [...pages.map((p, i) => ({ name: `${String(i + 1).padStart(3, '0')}.jpg`, data: p })), { name: 'ComicInfo.xml', data: Buffer.from(info) }]);
    }
    const size = fs.statSync(file).size;
    const coverId = addMsg({ type: 'photo', file: `media/${path.basename(coverFile)}`, caption: `🖼 Capa — ${w.title}` });
    const mime = { pdf: 'application/pdf', cbz: 'application/vnd.comicbook+zip', cb7: 'application/x-cb7' }[fmt];
    const fileId = addMsg({ type: 'document', file: `media/${name}`, caption: `📚 ${w.title}`, size, mimeType: mime, fileName: name });
    works.push({
      id: uid(), kind: s.kind || 'comic', format: fmt, title: w.title, originalTitle: '', series: w.series || '', number: w.number || '', volume: w.volume ?? null,
      authors: s.authors, artists: s.artists, translators: [], publisher: s.publisher, year: w.year, month: w.month || null, language: 'pt', isbn: '',
      category: s.category, tags: s.tags, description: w.description || s.description, rtl: !!s.rtl, pages: pages.length,
      cover: { messageId: coverId, width: 900, height: 1200 }, file: { messageId: fileId, size, mimeType: mime, name },
      links: [], sources: { title: 'comicinfo', series: 'comicinfo', description: 'claude' }, sourceName: name, fingerprint: crypto.createHash('sha1').update(name).digest('hex').slice(0, 16),
      addedAt: iso(w.addedDaysAgo), updatedAt: iso(w.addedDaysAgo),
    });
  }

  let idx = 1;
  let added = 1;
  for (const s of SERIES) {
    for (let n = 1; n <= s.count; n++) {
      const year = s.years[0] + Math.floor(((n - 1) * (s.years[1] - s.years[0] + 1)) / s.count);
      const sub = SUBTITLES[s.name][n - 1];
      const isMag = s.kind === 'magazine';
      await addComic(s, {
        title: isMag ? sub : `${sub}`, series: s.name, number: s.kind === 'manga' ? '' : String(n), volume: s.kind === 'manga' ? n : null, year, month: isMag ? 12 : ((n * 3) % 12) + 1,
        format: n % 5 === 0 ? 'pdf' : n === 3 && s.name === 'Patrulha Estelar' ? 'cb7' : 'cbz', addedDaysAgo: 40 - added * 0.9,
      }, idx++);
      added++;
    }
  }
  for (const a of ALBUMS) {
    await addComic({ ...a, name: a.title, kind: 'comic' }, { title: a.title, series: '', number: '', year: a.year, format: 'cbz', addedDaysAgo: 3 + idx * 0.1, description: a.description }, idx++);
  }

  // Livros
  for (const [i, b] of BOOKS.entries()) {
    const coverFile = path.join(mediaDir, `capa-livro-${i}.jpg`);
    await bookCover(coverFile, b);
    const cover = fs.readFileSync(coverFile);
    const name = `${b.title.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').toLowerCase()}.${b.format}`;
    const file = path.join(mediaDir, name);
    if (b.format === 'epub') makeEpub(file, b, cover);
    else {
      const pages = [cover];
      for (let p = 0; p < 6; p++) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1131"><rect width="800" height="1131" fill="#fbf8f1"/>
          <text x="400" y="110" font-family="${SERIF}" font-size="30" text-anchor="middle" fill="#222">${esc(b.title)}</text>
          ${Array.from({ length: 24 }, (_, l) => `<text x="80" y="${180 + l * 36}" font-family="${SERIF}" font-size="21" fill="#2a2a2a">${esc(LOREM[(p + l) % LOREM.length].slice((l * 7) % 40, (l * 7) % 40 + 58))}</text>`).join('')}
          <text x="400" y="1090" font-family="${SERIF}" font-size="18" text-anchor="middle" fill="#666">${p + 1}</text></svg>`;
        pages.push(await sharp(Buffer.from(svg)).jpeg({ quality: 70 }).toBuffer());
      }
      makeImagePdf(file, pages, { title: b.title, author: b.authors[0] });
    }
    const size = fs.statSync(file).size;
    const mime = b.format === 'pdf' ? 'application/pdf' : 'application/epub+zip';
    const coverId = addMsg({ type: 'photo', file: `media/${path.basename(coverFile)}`, caption: `🖼 Capa — ${b.title}` });
    const fileId = addMsg({ type: 'document', file: `media/${name}`, caption: `📖 ${b.title}`, size, mimeType: mime, fileName: name });
    works.push({
      id: uid(), kind: 'book', format: b.format, title: b.title, originalTitle: '', series: b.series || '', number: b.number || '', volume: null,
      authors: b.authors, artists: [], translators: [], publisher: 'Domínio público', year: b.year, month: null, language: 'pt', isbn: '',
      category: b.category, tags: b.tags, description: b.description, rtl: false, pages: b.format === 'pdf' ? 7 : 0,
      cover: { messageId: coverId, width: 800, height: 1200 }, file: { messageId: fileId, size, mimeType: mime, name },
      links: [], sources: { title: 'file', description: 'googlebooks' }, sourceName: name, fingerprint: crypto.createHash('sha1').update(name).digest('hex').slice(0, 16),
      addedAt: iso(20 - i * 1.7), updatedAt: iso(20 - i * 1.7),
    });
  }
  // Uma obra ainda chegando (o Admin está enviando)
  works.push({ ...works[0], id: uid(), title: 'Edição Especial de Natal', number: 'Especial', file: null, cover: works[0].cover, addedAt: iso(0.1), updatedAt: iso(0.1), year: 1975, pages: 0 });

  const catalog = {
    schemaVersion: 1, revision: 12, updatedAt: new Date().toISOString(), works,
    series: [
      { name: 'O Cavaleiro de Prata', description: SERIES[0].description, publisher: 'Editora Estrela' },
      { name: 'Patrulha Estelar', description: SERIES[1].description, publisher: 'Editora Órbita' },
      { name: 'Viagens Extraordinárias', description: 'A coleção de romances de aventura e ciência de Júlio Verne.', publisher: '' },
    ],
  };
  fs.writeFileSync(path.join(channel, 'catalog.json.gz'), zlib.gzipSync(JSON.stringify(catalog)));
  addMsg({ type: 'catalog', file: 'catalog.json.gz', caption: '📚 Catálogo do Alexandria — não apague esta mensagem.', editDate: now });
  fs.writeFileSync(path.join(channel, 'messages.json'), JSON.stringify(messages, null, 1));

  // Progresso de leitura de exemplo (perfil do leitor de demonstração)
  const prof = path.join(out, 'reader-profile');
  fs.mkdirSync(prof, { recursive: true });
  const dayStart = (d) => { const t = new Date(Date.now() - d * day); t.setHours(0, 0, 0, 0); return t.getTime(); };
  const progress = {};
  const byTitle = (t) => works.find((w) => w.title === t);
  const reading = [['Chuva sobre o Cais', 9, 15, 0.1], ['Rota para Io', 4, 15, 0.4], ['Dom Casmurro', null, null, 1.2], ['Viagem ao Centro da Terra', null, null, 2.5], ['A Cidade Submersa', 11, 15, 3]];
  for (const [t, page, pages, ago] of reading) {
    const w = byTitle(t);
    if (!w) continue;
    const fraction = pages ? (page + 1) / pages : 0.37;
    progress[w.id] = { fraction, page, pages: pages || 0, cfi: null, label: pages ? `Pág. ${page + 1}` : 'Capítulo III', finished: false, startedAt: Date.now() - (ago + 5) * day, updatedAt: Date.now() - ago * day, days: [dayStart(ago), dayStart(ago + 1)] };
  }
  for (const [t, ago] of [['O Vale da Poeira', 6], ['Ouro de Tolo', 5], ['A Trilha dos Apaches', 2], ['Iracema', 4], ['Almanaque 1979', 1], ['O Primeiro Mapa', 3]]) {
    const w = byTitle(t);
    if (w) progress[w.id] = { fraction: 1, page: 14, pages: 15, cfi: null, label: '', finished: true, startedAt: Date.now() - (ago + 2) * day, updatedAt: Date.now() - ago * day, days: [dayStart(ago)] };
  }
  fs.writeFileSync(path.join(prof, 'progress.json'), JSON.stringify(progress, null, 1));

  // Arquivos para testar a importação no Admin
  const s0 = SERIES[1];
  const pagesA = [await (async () => { const f = path.join(tmp, 'c.jpg'); await comicCover(f, s0, { title: 'Os Desertores', number: '4' }); return fs.readFileSync(f); })(), ...baseFiles[s0.name].pages.slice(0, 8)];
  makeZip(path.join(importDir, 'Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz'), [...pagesA.map((p, i) => ({ name: `PE004_${String(i).padStart(2, '0')}.jpg`, data: p })),
    { name: 'ComicInfo.xml', data: Buffer.from(`<?xml version="1.0"?><ComicInfo><Series>Patrulha Estelar</Series><Number>4</Number><Year>1979</Year><Writer>Helena Vasques</Writer><Penciller>Rui Matsuda</Penciller><Publisher>Editora Órbita</Publisher><LanguageISO>pt</LanguageISO></ComicInfo>`) }]);
  const s1 = SERIES[0];
  const pagesB = [await (async () => { const f = path.join(tmp, 'd.jpg'); await comicCover(f, s1, { title: 'O Forasteiro', number: '9' }); return fs.readFileSync(f); })(), ...baseFiles[s1.name].pages.slice(0, 6)];
  makeImagePdf(path.join(importDir, 'cavaleiro_de_prata_09.pdf'), pagesB, { title: '', author: '' });
  makeZip(path.join(importDir, 'Cavaleiro.de.Prata.n10.[CRG].cbr'), pagesB.map((p, i) => ({ name: `${i}.jpg`, data: p }))); // ".cbr" que na verdade é ZIP
  const loose = path.join(importDir, 'Almanaque do Riso 1983');
  fs.mkdirSync(loose, { recursive: true });
  const s2 = SERIES[3];
  const looseCover = path.join(loose, '00 capa.jpg');
  await comicCover(looseCover, s2, { title: 'Almanaque 1983', number: '5' });
  baseFiles[s2.name].pages.slice(0, 5).forEach((p, i) => fs.writeFileSync(path.join(loose, `pag ${i + 1}.jpg`), p));
  const bk = { title: 'O Guarani', authors: ['José de Alencar'], year: 1857, description: 'Peri, Cecília e a casa de dom Antônio de Mariz, entre a mata e o rio Paquequer.', colors: { bg: '#2D6A4F', fg: '#F1FAEE' } };
  const bkCover = path.join(tmp, 'guarani.jpg');
  await bookCover(bkCover, bk);
  makeEpub(path.join(importDir, 'alencar - o guarani.epub'), bk, fs.readFileSync(bkCover));

  fs.rmSync(tmp, { recursive: true, force: true });
  const total = fs.readdirSync(mediaDir).reduce((n, f) => n + fs.statSync(path.join(mediaDir, f)).size, 0);
  console.log(`✓ ${works.length} obras no canal de demonstração (${(total / 1024 / 1024).toFixed(1)} MB) e ${fs.readdirSync(importDir).length} itens em demo-data/importar`);
})().catch((e) => { console.error(e); process.exit(1); });
