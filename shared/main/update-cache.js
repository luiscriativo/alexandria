// O que a atualização automática deixa no computador, e a limpeza disso.
//
// A biblioteca de atualização (electron-updater) guarda tudo numa pasta só dela
// (no Windows, %LOCALAPPDATA%\<app>-updater; no Linux, ~/.cache/<app>-updater):
//   pending/                    o instalador da versão nova, baixado e ainda não usado, com um
//                               update-info.json ao lado; e o temp-* de um download pela metade
//   installer.exe, package.7z   cópia do instalador da versão ATUAL, que o instalador do Windows
//   current.blockmap            grava para a atualização seguinte baixar só a diferença
//
// Sem cuidado, isso fica para sempre: o instalador da última atualização (já instalada), o
// pedaço de um download cancelado e a cópia do instalador atual — mais de 100 MB por app.
// Aqui a regra é não deixar nada: só fica um download completo de uma versão MAIS NOVA que a
// instalada, que é o caso de quem escolheu "reiniciar mais tarde" e desligou o computador antes
// de fechar o app (ele termina de atualizar na próxima abertura, sem baixar de novo).
//
// Só dados e arquivos (fácil de testar); quem chama é o updater.js.
'use strict';

const fs = require('fs');
const path = require('path');

/** Cópias que o instalador do Windows deixa na pasta para o download "só da diferença". */
const INSTALLER_COPIES = ['installer.exe', 'package.7z', 'current.blockmap'];

/** "Alexandria-0.7.0-win-x64-setup.exe" → "0.7.0" (null se o nome não trouxer versão). */
function versionOf(fileName) {
  const m = /-(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.]+)?-(?:win|linux|mac)/.exec(String(fileName || ''));
  return m ? m[1] : null;
}

/** a é uma versão mais nova que b? (só os três números: 0.10.0 > 0.9.9) */
function isNewer(a, b) {
  const n = (v) => String(v || '').split('-')[0].split('.').map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };

function remove(target, removed) {
  if (!fs.existsSync(target)) return;
  try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); removed.push(path.basename(target)); } catch { /* arquivo preso: sai na próxima abertura */ }
}

/** Apaga a pasta se ela ficou vazia (para não sobrar nem a pasta). */
function removeIfEmpty(dir) {
  try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* não existe ou não está vazia */ }
}

/**
 * Faxina da pasta da atualização. Chamada ao abrir o app e depois de um download cancelado
 * ou que falhou.
 * @param {object} o
 * @param {string} o.cacheDir        a pasta da biblioteca (…/<app>-updater)
 * @param {string} o.currentVersion  a versão do app que está rodando
 * @param {boolean} [o.keepPending]  false: apaga também um download completo de versão mais nova
 * @returns {{ pendingVersion: string | null, removed: string[], left: string[] }} a versão mais
 *          nova que ficou guardada (pronta para instalar), o que foi apagado e o que devia ter
 *          saído mas ainda está lá (arquivo em uso: o instalador terminando, um antivírus)
 */
function sweepUpdateCache({ cacheDir, currentVersion, keepPending = true }) {
  const removed = [];
  if (!cacheDir) return { pendingVersion: null, removed, left: [] };
  const pending = path.join(cacheDir, 'pending');
  let pendingVersion = null;
  const keep = new Set();
  if (keepPending) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(pending, 'update-info.json'), 'utf8'));
      const name = typeof info?.fileName === 'string' ? path.basename(info.fileName) : '';
      const version = versionOf(name);
      if (name && version && isNewer(version, currentVersion) && fs.statSync(path.join(pending, name)).size > 0) {
        pendingVersion = version;
        keep.add('update-info.json').add(name);
      }
    } catch { /* sem download completo guardado */ }
  }
  for (const name of list(pending)) if (!keep.has(name)) remove(path.join(pending, name), removed);
  for (const name of INSTALLER_COPIES) remove(path.join(cacheDir, name), removed);
  removeIfEmpty(pending);
  removeIfEmpty(cacheDir);
  const left = [...list(pending).filter((name) => !keep.has(name)), ...INSTALLER_COPIES.filter((name) => fs.existsSync(path.join(cacheDir, name)))];
  return { pendingVersion, removed, left };
}

module.exports = { sweepUpdateCache, versionOf, isNewer, INSTALLER_COPIES };
