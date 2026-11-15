// Peças comuns aos testes do cadastro: arquivos de exemplo e um servidor com a biblioteca pronta.
'use strict';

const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { ServerCore } = require('../src/main/server-core');
const { zipFolder } = require('../src/main/shared/zip');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** JPEG de verdade (as capas passam pelo sharp). */
async function jpeg(width = 60, height = 90, color = { r: 200, g: 60, b: 40 }) {
  return require('sharp')({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

/** Uma HQ em CBZ com `pages` páginas (e ComicInfo.xml, se vier). */
async function makeCbz(file, { pages = 3, comicInfo = '', color } = {}) {
  const src = tmpDir('alexandria-cbz-');
  const img = await jpeg(60, 90, color);
  for (let i = 1; i <= pages; i++) fs.writeFileSync(path.join(src, `pag ${String(i).padStart(2, '0')}.jpg`), img);
  if (comicInfo) fs.writeFileSync(path.join(src, 'ComicInfo.xml'), comicInfo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  // Como se tivesse chegado há tempo (a importação espera arquivos que ainda estão sendo copiados)
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(file, old, old);
}

/** Servidor com uma biblioteca já preparada, em pastas temporárias. */
function boot({ settleMs = 0 } = {}) {
  const configDir = tmpDir('alexandria-cat-cfg-');
  const libraryDir = tmpDir('alexandria-cat-hd-');
  const make = () => {
    const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir, manageTmp: false, volume: { inContainer: false }, inbox: { settleMs }, store: { saveDelayMs: 5, snapshotDelayMs: 20 } });
    core.init();
    core.start();
    return core;
  };
  const core = make();
  core.library.init();
  core._afterLibraryChange(core.library.current());
  return { core, configDir, libraryDir, entrada: path.join(libraryDir, 'entrada'), acervo: path.join(libraryDir, 'acervo'), reopen: make };
}

const tree = (dir, base = dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) tree(p, base, out); else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out.sort();
};

module.exports = { wait, jpeg, makeCbz, boot, tree };
