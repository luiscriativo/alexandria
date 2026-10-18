#!/usr/bin/env node
// Gera os ícones dos dois apps (SVG → PNG) com o sharp, no estilo de arquivo do Alexandria
// (as mesmas marcas de shared/renderer/logos.js, desenhadas aqui em 1024 px):
//   reader/assets/icon.png (1024) e icon-256.png — Alexandria: livro aberto com um balão de
//     gibi, tinta sobre papel
//   admin/assets/icon.png  (1024) e icon-256.png — Alexandria Admin: gaveta de fichas com a
//     seta de envio, papel sobre tinta
// Uso: node scripts/make-icons.js
'use strict';

const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const INK = '#1B1A16';
const PAPER = '#F1ECDF';
const RUST = '#B0522B';
const RUST_DARK = '#D9774B';

// Desenho em 64 × 64 (o mesmo de logos.js), ampliado para 1024 com margem para o sistema
const wrap = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-4 -4 72 72">${inner}</svg>`;

const READER = wrap(`<rect x="1" y="1" width="62" height="62" rx="12" fill="${PAPER}" stroke="${INK}" stroke-width="2"/>
<path d="M10 24c7-3 15-3 22 2v26c-7-5-15-5-22-2z" fill="none" stroke="${INK}" stroke-width="2.6" stroke-linejoin="round"/>
<path d="M54 24c-7-3-15-3-22 2v26c7-5 15-5 22-2z" fill="${INK}"/>
<path d="M38 8h16a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-7l-5 4v-4h-4a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3z" fill="${RUST}"/>
<path d="M41 14h12M41 18h8" stroke="${PAPER}" stroke-width="2" stroke-linecap="round"/>`);

const ADMIN = wrap(`<rect x="1" y="1" width="62" height="62" rx="12" fill="${INK}" stroke="#4A463C" stroke-width="2"/>
<rect x="10" y="14" width="44" height="36" rx="2" fill="none" stroke="${PAPER}" stroke-width="2.4"/>
<path d="M10 26h44M10 38h44" stroke="${PAPER}" stroke-width="2"/>
<rect x="26" y="18" width="12" height="4" rx="1" fill="${PAPER}"/><rect x="26" y="30" width="12" height="4" rx="1" fill="${PAPER}"/><rect x="26" y="42" width="12" height="4" rx="1" fill="${RUST_DARK}"/>
<circle cx="50" cy="50" r="10" fill="${RUST_DARK}" stroke="${INK}" stroke-width="2.5"/>
<path d="M50 55v-9m-3.5 3.5L50 46l3.5 3.5" stroke="${INK}" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`);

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
