// Atualização de mentira, só para desenvolvimento (--update-sim): faz o papel do electron-updater
// para dar para ver e testar o fluxo inteiro — perguntar, baixar com andamento, cancelar,
// reiniciar agora ou mais tarde — sem publicar uma versão.
//
// Imita também o que a biblioteca grava no disco (pending/temp-…, o instalador e o
// update-info.json), numa pasta do perfil de desenvolvimento, para a faxina de update-cache.js
// trabalhar de verdade. "Instalar" apaga essa pasta e reabre o app.
//
//   --update-sim          acha a versão 9.9.9 e baixa em uns 8 segundos
//   --update-sim=erro     o download falha na metade
//   --update-sim=nada     não há versão nova
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const VERSION = '9.9.9';
const TOTAL = 128 * 1024 * 1024; // o tamanho "do instalador" que a tela mostra
const TICK_MS = 150;
const TICKS = 54;

class SimUpdater extends EventEmitter {
  constructor({ app, mode = '' }) {
    super();
    this.app = app;
    this.mode = mode;
    this.cacheDir = path.join(app.getPath('userData'), 'update-sim');
    this.fileName = `${String(app.getName()).replace(/\s+/g, '')}-${VERSION}-win-x64-setup.exe`;
  }

  setFeedURL() {}
  async getOrCreateDownloadHelper() { return { cacheDir: this.cacheDir }; }

  async checkForUpdates() {
    this.emit('checking-for-update');
    await new Promise((r) => setTimeout(r, 700));
    this.emit(this.mode === 'nada' ? 'update-not-available' : 'update-available', { version: VERSION });
  }

  downloadUpdate(token) {
    const pending = path.join(this.cacheDir, 'pending');
    const final = path.join(pending, this.fileName);
    const temp = path.join(pending, `temp-${this.fileName}`);
    fs.mkdirSync(pending, { recursive: true });
    return new Promise((resolve, reject) => {
      const done = () => { this.emit('update-downloaded', { version: VERSION }); resolve([final]); };
      if (fs.existsSync(final) && fs.existsSync(path.join(pending, 'update-info.json'))) { setTimeout(done, 400); return; } // já baixado numa abertura anterior
      let tick = 0;
      const timer = setInterval(() => {
        if (token.cancelled) {
          clearInterval(timer);
          reject(Object.assign(new Error('cancelled'), { name: 'CancellationError' }));
          return;
        }
        tick++;
        const transferred = Math.round((TOTAL * tick) / TICKS);
        fs.appendFileSync(temp, Buffer.alloc(2048, 1)); // o download "pela metade" existe de verdade no disco
        this.emit('download-progress', { percent: (tick / TICKS) * 100, transferred, total: TOTAL, bytesPerSecond: Math.round(TOTAL / ((TICKS * TICK_MS) / 1000)) });
        if (this.mode === 'erro' && tick >= TICKS / 2) {
          clearInterval(timer);
          const err = new Error('net::ERR_INTERNET_DISCONNECTED');
          this.emit('error', err);
          reject(err);
        } else if (tick >= TICKS) {
          clearInterval(timer);
          fs.renameSync(temp, final);
          fs.writeFileSync(path.join(pending, 'update-info.json'), JSON.stringify({ fileName: this.fileName, sha512: 'simulado', isAdminRightsRequired: false }));
          done();
        }
      }, TICK_MS);
    });
  }

  /** "Instala": some com o que foi baixado (como se a versão nova já estivesse no lugar) e reabre o app. */
  quitAndInstall() {
    fs.rmSync(this.cacheDir, { recursive: true, force: true });
    this.app.relaunch({ args: process.argv.slice(1).filter((a) => !a.startsWith('--update-sim')) });
    this.app.quit();
  }
}

module.exports = { SimUpdater, SIM_VERSION: VERSION };
