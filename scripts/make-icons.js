#!/usr/bin/env node
// Gera os ícones dos dois apps (SVG → PNG) com o sharp, no estilo de arquivo do Alexandria:
//   reader/assets/icon.png (1024) e icon-256.png — Alexandria: "A" de compasso num anel fino,
//     sobre um livro aberto, em papel creme sobre tinta escura
//   admin/assets/icon.png  (1024) e icon-256.png — Alexandria Admin: o mesmo "A" em tinta sobre
//     papel, com a gaveta de fichas do catálogo
// Uso: node scripts/make-icons.js
'use strict';

const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const INK = '#1B1A16';
const PAPER = '#ECE5D3';

// "A" de compasso: dois traços, a barra e o anel com as marcas de grau
function mark(color, { cy = 470 } = {}) {
  const ticks = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * Math.PI * 2;
    const r1 = 300; const r2 = i % 6 === 0 ? 270 : 286;
    return `<line x1="${512 + Math.cos(a) * r1}" y1="${cy + Math.sin(a) * r1}" x2="${512 + Math.cos(a) * r2}" y2="${cy + Math.sin(a) * r2}" stroke="${color}" stroke-width="${i % 6 === 0 ? 10 : 6}" stroke-linecap="round"/>`;
  }).join('');
  return `
    <circle cx="512" cy="${cy}" r="300" fill="none" stroke="${color}" stroke-width="14"/>
    ${ticks}
    <path d="M512 ${cy - 230} L362 ${cy + 196} M512 ${cy - 230} L662 ${cy + 196}" stroke="${color}" stroke-width="34" stroke-linecap="round" fill="none"/>
    <path d="M410 ${cy + 64} L614 ${cy + 64}" stroke="${color}" stroke-width="26" stroke-linecap="round"/>
    <circle cx="512" cy="${cy - 230}" r="22" fill="${color}"/>`;
}

const READER = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect x="64" y="64" width="896" height="896" rx="190" fill="${INK}"/>
  <rect x="96" y="96" width="832" height="832" rx="160" fill="none" stroke="#3A372F" stroke-width="6"/>
  ${mark(PAPER, { cy: 452 })}
  <!-- livro aberto na base -->
  <path d="M262 812 Q387 760 512 812 Q637 760 762 812 L762 846 Q637 796 512 846 Q387 796 262 846 Z" fill="${PAPER}"/>
  <path d="M512 812 L512 846" stroke="${INK}" stroke-width="8"/>
</svg>`;

const ADMIN = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect x="64" y="64" width="896" height="896" rx="190" fill="${PAPER}"/>
  <rect x="96" y="96" width="832" height="832" rx="160" fill="none" stroke="#B9AF97" stroke-width="6"/>
  ${mark(INK, { cy: 430 })}
  <!-- gaveta do fichário -->
  <rect x="300" y="772" width="424" height="104" rx="14" fill="${INK}"/>
  <rect x="452" y="804" width="120" height="30" rx="8" fill="${PAPER}"/>
</svg>`;

async function make(dir, svg) {
  const out = path.join(root, dir, 'assets');
  fs.mkdirSync(out, { recursive: true });
  const buf = Buffer.from(svg);
  await sharp(buf).png().toFile(path.join(out, 'icon.png'));
  await sharp(buf).resize(256, 256).png().toFile(path.join(out, 'icon-256.png'));
  console.log(`✓ ${dir}/assets/icon.png`);
}

(async () => {
  await make('reader', READER);
  await make('admin', ADMIN);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.copyFileSync(path.join(root, 'reader', 'assets', 'icon-256.png'), path.join(root, 'docs', 'icon-256.png'));
  fs.copyFileSync(path.join(root, 'admin', 'assets', 'icon-256.png'), path.join(root, 'docs', 'icon-admin-256.png'));
})().catch((e) => { console.error(e); process.exit(1); });
