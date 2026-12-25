// O fluxo da atualização (shared/main/updater.js) com uma biblioteca de atualização de mentira:
// perguntar, baixar, cancelar, falhar, instalar sem assistente e não deixar nada no disco.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Updater } = require('../main/updater');

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
class Token { constructor() { this.cancelled = false; } cancel() { this.cancelled = true; this.onCancel?.(); } }

/** Faz o papel do electron-updater: o teste decide o que ele acha e quando o download termina. */
class FakeLib extends EventEmitter {
  constructor(cacheDir, latest = '0.7.0') {
    super();
    this.cacheDir = cacheDir;
    this.latest = latest;
    this.calls = [];
    this.file = (v) => `Alexandria-${v}-win-x64-setup.exe`;
  }
  async getOrCreateDownloadHelper() { return { cacheDir: this.cacheDir }; }
  async checkForUpdates() {
    this.calls.push('check');
    this.emit('checking-for-update');
    if (this.checkError) { this.emit('error', this.checkError); throw this.checkError; }
    this.emit(this.latest ? 'update-available' : 'update-not-available', { version: this.latest });
  }
  downloadUpdate(token) {
    this.calls.push('download');
    const pending = path.join(this.cacheDir, 'pending');
    fs.mkdirSync(pending, { recursive: true });
    const temp = path.join(pending, `temp-${this.file(this.latest)}`);
    fs.writeFileSync(temp, 'metade do instalador');
    this.emit('download-progress', { percent: 41.6, transferred: 50, total: 120, bytesPerSecond: 10 });
    return new Promise((resolve, reject) => {
      token.onCancel = () => reject(Object.assign(new Error('cancelled'), { name: 'CancellationError' }));
      this.finish = () => {
        fs.renameSync(temp, path.join(pending, this.file(this.latest)));
        fs.writeFileSync(path.join(pending, 'update-info.json'), JSON.stringify({ fileName: this.file(this.latest) }));
        this.emit('update-downloaded', { version: this.latest });
        resolve();
      };
      this.fail = (err) => { this.emit('error', err); reject(err); };
    });
  }
  quitAndInstall(...args) { this.calls.push(['quitAndInstall', ...args]); }
}

function setup(t, { version = '0.6.0', latest = '0.7.0', manual = null, files = {}, packaged = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-updater-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'alexandria-updater');
  for (const [name, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(cacheDir, name)), { recursive: true }); fs.writeFileSync(path.join(cacheDir, name), body); }
  const lib = new FakeLib(cacheDir, latest);
  const opened = [];
  const electron = { app: { isPackaged: packaged, getVersion: () => version }, shell: { openExternal: async (url) => { opened.push(url); } } };
  const up = new Updater({ electron, loadUpdater: packaged ? () => lib : undefined, newToken: () => new Token(), manual, argv: [], timers: false, installDelayMs: 0 });
  const events = [];
  for (const e of ['available', 'downloaded', 'canceled', 'failed', 'up-to-date']) up.on(e, () => events.push(e));
  const states = [];
  up.on('status', (s) => { if (states[states.length - 1] !== s.state) states.push(s.state); });
  return { up, lib, cacheDir, opened, events, states };
}
const pendingFiles = (dir) => { try { return fs.readdirSync(path.join(dir, 'pending')).sort(); } catch { return []; } };

test('do começo ao fim: acha a versão, baixa com andamento e reinicia sem o assistente do instalador', async (t) => {
  const { up, lib, events, states } = setup(t);
  up.start();
  assert.equal(lib.autoDownload, false, 'nada baixa sem a pessoa pedir');
  assert.equal(lib.autoInstallOnAppQuit, true, '"mais tarde": instala sozinho quando o app fechar');
  if (process.platform === 'win32') assert.equal(lib.disableDifferentialDownload, true);

  await up.check(false);
  assert.equal(up.status.state, 'available');
  assert.equal(up.status.version, '0.7.0');
  assert.equal(up.status.current, '0.6.0');
  assert.match(up.status.notesUrl, /releases\/tag\/v0\.7\.0$/);
  assert.equal(up.install(), false, 'não há o que instalar antes de baixar');

  const dl = up.download();
  await tick();
  assert.equal(up.status.state, 'downloading');
  assert.deepEqual([up.status.percent, up.status.transferred, up.status.total], [42, 50, 120]);
  lib.finish();
  await dl;
  assert.equal(up.status.state, 'downloaded');
  assert.equal(up.status.percent, 100);
  assert.deepEqual(events, ['available', 'downloaded']);

  assert.equal(up.install(), true);
  assert.equal(up.status.state, 'installing', 'a tela mostra "Reiniciando…" antes de o app fechar');
  await tick();
  assert.deepEqual(lib.calls.pop(), ['quitAndInstall', true, true], 'silencioso (sem janela do instalador) e reabrindo o app');
  assert.equal(up.install(), false, 'um segundo clique não instala duas vezes');
  assert.deepEqual(states, ['checking', 'available', 'downloading', 'downloaded', 'installing']);
  // Verificações agendadas não atrapalham uma instalação em andamento
  await up.check(false);
  assert.equal(up.status.state, 'installing');
});

test('cancelar no meio: volta a "disponível", sem erro, e o pedaço baixado sai do disco', async (t) => {
  const { up, lib, cacheDir, events } = setup(t);
  up.start();
  await up.check(true);
  const dl = up.download();
  await tick();
  assert.deepEqual(pendingFiles(cacheDir), ['temp-Alexandria-0.7.0-win-x64-setup.exe']);
  up.cancel();
  await dl;
  assert.equal(up.status.state, 'available');
  assert.equal(up.status.error, null);
  assert.equal(up.status.percent, 0);
  assert.deepEqual(events, ['available', 'canceled']);
  assert.equal(fs.existsSync(cacheDir), false, 'nada do download cancelado fica no computador');

  // Dá para pedir de novo depois de cancelar
  const again = up.download();
  await tick();
  lib.finish();
  await again;
  assert.equal(up.status.state, 'downloaded');
  up.cancel(); // tarde demais: não desfaz o que já está pronto
  assert.equal(up.status.state, 'downloaded');
  assert.deepEqual(pendingFiles(cacheDir), ['Alexandria-0.7.0-win-x64-setup.exe', 'update-info.json']);
});

test('download que falha: explica o motivo, limpa o que baixou e deixa tentar de novo', async (t) => {
  const { up, lib, cacheDir, events } = setup(t);
  up.start();
  await up.check(true);
  const dl = up.download();
  await tick();
  lib.fail(new Error('net::ERR_INTERNET_DISCONNECTED'));
  await dl;
  await tick(20);
  assert.equal(up.status.state, 'error');
  assert.match(up.status.error, /Sem conexão com o GitHub/);
  assert.deepEqual(events, ['available', 'failed']);
  assert.equal(fs.existsSync(cacheDir), false);
  await up.check(true);
  assert.equal(up.status.state, 'available');
});

test('ao abrir o app: o instalador da versão já instalada e a cópia do Windows são apagados', async (t) => {
  const { up, cacheDir } = setup(t, { version: '0.7.0', latest: null, files: {
    'pending/Alexandria-0.7.0-win-x64-setup.exe': 'usado na última atualização',
    'pending/update-info.json': JSON.stringify({ fileName: 'Alexandria-0.7.0-win-x64-setup.exe' }),
    'installer.exe': 'cópia do instalador atual',
  } });
  up.start();
  await up.ready;
  assert.equal(fs.existsSync(cacheDir), false);
  await up.check(true);
  assert.equal(up.status.state, 'not-available');
});

test('"mais tarde" e o computador foi desligado: na abertura seguinte não pergunta nem baixa de novo, só oferece reiniciar', async (t) => {
  const { up, lib, cacheDir, events, states } = setup(t, { files: {
    'pending/Alexandria-0.7.0-win-x64-setup.exe': 'instalador completo, baixado na abertura anterior',
    'pending/update-info.json': JSON.stringify({ fileName: 'Alexandria-0.7.0-win-x64-setup.exe' }),
  } });
  // A biblioteca de verdade reconhece o arquivo já baixado e avisa na hora
  lib.downloadUpdate = async function () { this.calls.push('download'); this.emit('update-downloaded', { version: this.latest }); };
  up.start();
  await up.ready;
  assert.equal(up.pendingVersion, '0.7.0');
  await up.check(false);
  await tick();
  assert.equal(up.status.state, 'downloaded');
  assert.equal(up.status.resumed, true);
  assert.deepEqual(events, ['downloaded'], 'sem a pergunta "quer atualizar?": a pessoa já tinha dito que sim');
  assert.equal(states.includes('available'), false);
  assert.deepEqual(pendingFiles(cacheDir), ['Alexandria-0.7.0-win-x64-setup.exe', 'update-info.json']);
});

test('guardada estava outra versão (saiu uma mais nova): a antiga sai e a pergunta é pela nova', async (t) => {
  const { up, cacheDir, events } = setup(t, { latest: '0.8.0', files: {
    'pending/Alexandria-0.7.0-win-x64-setup.exe': 'instalador da 0.7.0',
    'pending/update-info.json': JSON.stringify({ fileName: 'Alexandria-0.7.0-win-x64-setup.exe' }),
  } });
  up.start();
  await up.check(false);
  await tick(20);
  assert.equal(up.status.state, 'available');
  assert.equal(up.status.version, '0.8.0');
  assert.deepEqual(events, ['available']);
  assert.equal(fs.existsSync(cacheDir), false);
});

test('Mac sem certificado, portátil e .deb: "atualizar" abre a página da versão e nada é baixado pelo app', async (t) => {
  const { up, lib, opened } = setup(t, { manual: 'mac' });
  up.start();
  assert.equal(lib.autoInstallOnAppQuit, false);
  await up.check(true);
  assert.equal(up.status.manual, true);
  await up.download();
  assert.deepEqual(opened, ['https://github.com/luiscriativo/alexandria/releases/tag/v0.7.0']);
  assert.equal(lib.calls.includes('download'), false);
  assert.equal(up.status.state, 'available');
});

test('verificação automática que falha não incomoda; a pedida pela pessoa explica', async (t) => {
  const { up, lib, events } = setup(t);
  lib.checkError = new Error('getaddrinfo ENOTFOUND github.com');
  up.start();
  await up.check(false);
  assert.equal(up.status.state, 'idle');
  assert.deepEqual(events, []);
  await up.check(true);
  assert.equal(up.status.state, 'error');
  assert.match(up.status.error, /Sem conexão com o GitHub/);
  assert.deepEqual(events, ['failed']);
  lib.checkError = null;
  lib.latest = null;
  await up.check(true);
  assert.deepEqual(events, ['failed', 'up-to-date']);
});

test('com o aviso de versão nova na tela, a procura automática não o tira nem avisa de novo', async (t) => {
  const { up, lib, events, states } = setup(t);
  up.start();
  await up.check(false);
  assert.equal(up.status.state, 'available');
  // Seis horas depois, a mesma versão: o aviso fica como está, sem "procurando" no meio
  await up.check(false);
  assert.equal(up.status.state, 'available');
  assert.deepEqual(states, ['checking', 'available'], 'o estado não passou por "procurando" de novo');
  assert.deepEqual(events, ['available'], 'o aviso do sistema não se repete para a mesma versão');
  // A procura automática falhou (sem internet): a versão já achada continua oferecida
  lib.checkError = new Error('getaddrinfo ENOTFOUND github.com');
  await up.check(false);
  assert.equal(up.status.state, 'available');
  assert.equal(up.status.version, '0.7.0');
  // Saiu outra versão nesse meio-tempo: aí sim avisa
  lib.checkError = null;
  lib.latest = '0.8.0';
  await up.check(false);
  assert.equal(up.status.version, '0.8.0');
  assert.deepEqual(events, ['available', 'available']);
  // A pedido da pessoa, a procura aparece
  await up.check(true);
  assert.deepEqual(states, ['checking', 'available', 'checking', 'available']);
});

test('em desenvolvimento não há atualização', (t) => {
  const { up } = setup(t, { packaged: false });
  up.start();
  assert.equal(up.status.state, 'dev');
  assert.equal(up.install(), false);
  assert.equal(up.cancel().state, 'dev');
});
