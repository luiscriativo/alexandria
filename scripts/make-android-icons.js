#!/usr/bin/env node
// Ícones do app Android, a partir de reader/assets/icon.png (gerado por make-icons.js):
//   mipmap-*/ic_launcher.png   ícone na lista de apps (celular e tablet)
//   drawable/logo.png          logo da tela de abertura
// Uso: node scripts/make-android-icons.js
'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const res = path.join(root, 'android', 'app', 'src', 'main', 'res');
const icon = path.join(root, 'reader', 'assets', 'icon.png');
const SIZES = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };

async function main() {
  for (const [density, size] of Object.entries(SIZES)) {
    const dir = path.join(res, `mipmap-${density}`);
    fs.mkdirSync(dir, { recursive: true });
    await sharp(icon).resize(size, size).png().toFile(path.join(dir, 'ic_launcher.png'));
  }
  fs.mkdirSync(path.join(res, 'drawable'), { recursive: true });
  await sharp(icon).resize(288, 288).png().toFile(path.join(res, 'drawable', 'logo.png'));
  console.log('✓ ícones do Android em android/app/src/main/res');
}

main().catch((err) => { console.error(err); process.exit(1); });
