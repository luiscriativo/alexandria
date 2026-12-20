#!/usr/bin/env node
// Baixa o Node.js para Android (nodejs-mobile) para android/app/libnode/: a biblioteca
// libnode.so de cada arquitetura e os cabeçalhos usados pela ponte em C++.
//
// Não vai para o git (são ~200 MB). Roda sozinho antes do build (scripts/android-build.js)
// e no GitHub Actions. Se a versão já estiver lá, não baixa de novo.
//
// Uso: node scripts/android-libnode.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const VERSION = '18.20.4';
const URL = `https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v${VERSION}/nodejs-mobile-v${VERSION}-android.zip`;
const DEST = path.join(__dirname, '..', 'android', 'app', 'libnode');
const MARK = path.join(DEST, 'VERSION');

function extract(zip, dir) {
  // unzip no Linux/macOS; no Windows o tar do sistema (bsdtar) também abre .zip
  const tries = [['unzip', ['-q', '-o', zip, '-d', dir]], ['tar', ['-xf', zip, '-C', dir]]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { stdio: 'inherit' });
    if (!r.error && r.status === 0) return;
  }
  throw new Error('Não foi possível abrir o .zip (instale o unzip).');
}

/** A pasta do zip pode ter um nível a mais: acha a que contém bin/ e include/. */
function findRoot(dir) {
  if (fs.existsSync(path.join(dir, 'bin')) && fs.existsSync(path.join(dir, 'include'))) return dir;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const r = findRoot(path.join(dir, e.name));
    if (r) return r;
  }
  return null;
}

async function main() {
  if (fs.existsSync(MARK) && fs.readFileSync(MARK, 'utf8').trim() === VERSION) {
    console.log(`✓ nodejs-mobile ${VERSION} já está em android/app/libnode`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alexandria-libnode-'));
  try {
    const zip = path.join(tmp, 'libnode.zip');
    console.log(`Baixando nodejs-mobile ${VERSION}…`);
    const res = await fetch(URL, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Download falhou: HTTP ${res.status}`);
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    extract(zip, out);
    const root = findRoot(out);
    if (!root) throw new Error('O pacote do nodejs-mobile não tem as pastas bin/ e include/.');
    fs.rmSync(DEST, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(DEST), { recursive: true });
    fs.cpSync(root, DEST, { recursive: true });
    fs.writeFileSync(MARK, `${VERSION}\n`);
    const abis = fs.readdirSync(path.join(DEST, 'bin'));
    console.log(`✓ nodejs-mobile ${VERSION} (${abis.join(', ')}) em android/app/libnode`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(`✗ ${err.message}`); process.exit(1); });
