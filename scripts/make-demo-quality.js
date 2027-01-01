#!/usr/bin/env node
// Põe nas Fontes do Telegram de demonstração a mesma HQ em várias versões, para conferir a
// medição de qualidade do Admin: a nítida (repostada em três fontes), uma esticada, uma regravada,
// uma muito comprimida e as conversões (PDF, EPUB, MOBI, CBR).
//
// Uso: node scripts/make-demo-quality.js   (depois de node scripts/make-demo-data.js)
'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const F = require('./quality-fixtures');

const root = path.join(__dirname, '..', 'demo-data');
const PAGES = 18;
const W = 1400;
const H = 2152;
const TITLE = 'A Cidade Submersa';

function rnd(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

/** Uma página de HQ de mentira: quadros, traço, letras, retícula e um degradê. */
function pageSvg(seed, n) {
  const r = rnd(seed);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#f5f0e2"/>`;
  s += '<defs><pattern id="dots" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(25)"><circle cx="3.5" cy="3.5" r="1.7" fill="#2a2a2a"/></pattern><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d5a7a"/><stop offset="1" stop-color="#7fc6c0"/></linearGradient></defs>';
  const cols = 2;
  const rows = 3;
  const m = W * 0.04;
  const pw = (W - m * (cols + 1)) / cols;
  const ph = (H - m * (rows + 1)) / rows;
  for (let i = 0; i < cols * rows; i++) {
    const x = m + (i % cols) * (pw + m);
    const y = m + Math.floor(i / cols) * (ph + m);
    s += `<rect x="${x}" y="${y}" width="${pw}" height="${ph}" fill="${['url(#g)', '#e7d8ae', '#cfe3ea', '#f1c7bd', '#dcdcdc', '#ffffff'][(i + n) % 6]}" stroke="#111" stroke-width="5"/>`;
    if (i % 2 === 0) s += `<rect x="${x + pw * 0.5}" y="${y + ph * 0.1}" width="${pw * 0.45}" height="${ph * 0.5}" fill="url(#dots)"/>`;
    for (let k = 0; k < 34; k++) {
      const x1 = x + r() * pw;
      const y1 = y + r() * ph;
      s += `<path d="M${x1} ${y1} Q${x + r() * pw} ${y + r() * ph} ${x + r() * pw} ${y + r() * ph}" stroke="#111" stroke-width="${0.8 + r() * 2.6}" fill="none"/>`;
    }
    for (let k = 0; k < 5; k++) s += `<circle cx="${x + pw * (0.15 + r() * 0.7)}" cy="${y + ph * (0.2 + r() * 0.6)}" r="${pw * (0.03 + r() * 0.07)}" fill="${['#222', '#b5302a', '#26608f', '#f2c23c'][k % 4]}" stroke="#111" stroke-width="2.5"/>`;
    s += `<rect x="${x + pw * 0.05}" y="${y + ph * 0.05}" width="${pw * 0.62}" height="${ph * 0.2}" rx="10" fill="#fff" stroke="#111" stroke-width="3"/>`;
    const lines = ['A MARÉ SUBIU DE NOVO.', 'NINGUÉM AVISOU O FAROL?', `FALTAM ${Math.floor(r() * 90) + 10} DEGRAUS…`];
    lines.forEach((t, k) => { s += `<text x="${x + pw * 0.08}" y="${y + ph * (0.105 + k * 0.05)}" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="${W / 62}" fill="#111">${t}</text>`; });
  }
  s += `<text x="${W - m}" y="${H - m * 0.35}" text-anchor="end" font-family="Arial, sans-serif" font-size="${W / 70}" fill="#555">${n}</text>`;
  return `${s}</svg>`;
}

async function main() {
  const sourcesFile = path.join(root, 'fontes.json');
  if (!fs.existsSync(sourcesFile)) throw new Error('demo-data/fontes.json não existe: as Fontes de demonstração ainda não foram criadas.');
  const chats = Object.entries(JSON.parse(fs.readFileSync(sourcesFile, 'utf8')).chats).filter(([, c]) => !c.gone && !c.protected).map(([k]) => k);
  if (chats.length < 3) throw new Error('As Fontes de demonstração precisam de pelo menos três conversas no ar.');
  console.log(`Desenhando ${PAGES} páginas…`);
  const masters = [];
  for (let i = 1; i <= PAGES; i++) masters.push(await sharp(Buffer.from(pageSvg(100 + i * 7, i))).png().toBuffer());
  const named = (list) => list.map((data, i) => ({ name: `${TITLE} - pag ${String(i + 1).padStart(3, '0')}.jpg`, data }));
  const each = (fn) => Promise.all(masters.map(fn));

  const sharpPages = await each((p) => sharp(p).jpeg({ quality: 90 }).toBuffer());
  const stretched = await each(async (p) => sharp(await sharp(p).resize(Math.round(W / 2)).png().toBuffer()).resize(2000, Math.round((2000 * H) / W), { kernel: 'cubic' }).jpeg({ quality: 93 }).toBuffer());
  const resaved = await each(async (p) => sharp(await sharp(p).jpeg({ quality: 24 }).toBuffer()).jpeg({ quality: 95 }).toBuffer());
  const squeezed = await each((p) => sharp(p).resize(1100).jpeg({ quality: 38 }).toBuffer());
  const medium = await each((p) => sharp(p).resize(1000).jpeg({ quality: 72 }).toBuffer());
  const small = await each((p) => sharp(p).resize(860).jpeg({ quality: 62 }).toBuffer());
  const thumb = await sharp(masters[0]).resize(320).jpeg({ quality: 80 }).toBuffer();

  const epub = F.zipOf([{ name: 'mimetype', data: Buffer.from('application/epub+zip') }, { name: 'OEBPS/content.opf', data: Buffer.from('<package/>') }, ...small.map((data, i) => ({ name: `OEBPS/images/${String(i + 1).padStart(3, '0')}.jpg`, data }))]);
  const versions = [
    { chat: 0, name: `${TITLE} - Marina Lobo.cbz`, data: F.zipOf(named(sharpPages)), caption: 'Scan original, 1400 px de largura', days: 500 },
    { chat: 1, name: `${TITLE} - Marina Lobo.cbz`, data: F.zipOf(named(sharpPages)), caption: '', days: 410 }, // a mesma cópia, repostada
    { chat: 2, name: `A.Cidade.Submersa.Marina.Lobo.HQ.BR.cbz`, data: F.zipOf(named(sharpPages)), caption: '', days: 90 },
    { chat: 1, name: `${TITLE} - Marina Lobo [HD 2000px].cbz`, data: F.zipOf(named(stretched)), caption: 'Versão em alta resolução!', days: 60 },
    { chat: 2, name: `A Cidade Submersa - Lobo Marina.cbz`, data: F.zipOf(named(resaved)), caption: '', days: 300 },
    { chat: 0, name: `${TITLE} - Marina Lobo (leve).cbz`, data: F.zipOf(named(squeezed)), caption: 'Versão leve para celular', days: 200 },
    { chat: 0, name: `${TITLE} - Marina Lobo.cbr`, data: F.rar4Of(named(sharpPages)), caption: '', days: 640 },
    { chat: 1, name: `${TITLE} - Marina Lobo.pdf`, data: F.pdfOf(medium), caption: '', days: 150 },
    { chat: 2, name: `${TITLE} - Marina Lobo.epub`, data: epub, caption: '', days: 120 },
    { chat: 2, name: `${TITLE} - Marina Lobo.mobi`, data: F.mobiOf(small, { dual: true }), caption: '', days: 120 },
  ];
  const now = Math.floor(Date.now() / 1000);
  for (let c = 0; c < 3; c++) {
    const key = chats[c];
    const dir = path.join(root, 'fontes', key.replace(/[^a-z0-9]/gi, ''));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'messages.json');
    let msgs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    for (const m of msgs.filter((x) => x.demo === 'qualidade')) for (const f of [m.file, m.thumb]) if (f) fs.rmSync(path.join(dir, f), { force: true });
    msgs = msgs.filter((x) => x.demo !== 'qualidade');
    let id = msgs.reduce((n, m) => Math.max(n, m.id), 0);
    for (const v of versions.filter((x) => x.chat === c)) {
      id += 2;
      const stored = `qualidade-${id}${path.extname(v.name)}`;
      fs.writeFileSync(path.join(dir, stored), v.data);
      fs.writeFileSync(path.join(dir, `qualidade-${id}.thumb.jpg`), thumb);
      msgs.push({ id, name: v.name, caption: v.caption, date: now - v.days * 86400, file: stored, thumb: `qualidade-${id}.thumb.jpg`, demo: 'qualidade' });
      console.log(`  ${key}  ${(v.data.length / 1048576).toFixed(1).padStart(5)} MB  ${v.name}`);
    }
    fs.writeFileSync(file, JSON.stringify(msgs));
  }
  console.log(`✓ ${versions.length} arquivos de "${TITLE}" nas Fontes de demonstração. No Admin de demonstração, atualize as Fontes e busque "cidade submersa".`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
