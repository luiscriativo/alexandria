// Faxina da pasta da atualização (shared/main/update-cache.js): o que sai e o que pode ficar.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweepUpdateCache, versionOf, isNewer } = require('../main/update-cache');

/** Uma pasta "<app>-updater" de mentira. files: { 'pending/arquivo': conteúdo } */
function cache(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alx-upd-'));
  const dir = path.join(root, 'alexandria-updater');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}
const tree = (dir) => {
  const out = [];
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r); } };
  if (fs.existsSync(dir)) walk(dir, '');
  return out.sort();
};
const info = (fileName) => JSON.stringify({ fileName, sha512: 'x', isAdminRightsRequired: false });

test('versão no nome do instalador, dos dois apps e do AppImage', () => {
  assert.equal(versionOf('Alexandria-0.7.0-win-x64-setup.exe'), '0.7.0');
  assert.equal(versionOf('AlexandriaAdmin-1.12.3-win-arm64-setup.exe'), '1.12.3');
  assert.equal(versionOf('Alexandria-0.7.0-linux-x86_64.AppImage'), '0.7.0');
  assert.equal(versionOf('instalador.exe'), null);
  assert.equal(isNewer('0.10.0', '0.9.9'), true);
  assert.equal(isNewer('0.7.0', '0.7.0'), false);
  assert.equal(isNewer('0.6.9', '0.7.0'), false);
  assert.equal(isNewer('1.0.0', '0.99.99'), true);
});

test('depois de atualizar: o instalador já usado e a cópia que o Windows guarda saem, e nem a pasta fica', (t) => {
  const dir = cache(t, {
    'pending/Alexandria-0.7.0-win-x64-setup.exe': 'instalador da versão que já está instalada',
    'pending/update-info.json': info('Alexandria-0.7.0-win-x64-setup.exe'),
    'installer.exe': 'cópia do instalador atual',
    'current.blockmap': 'mapa',
    'package.7z': 'pacote',
  });
  const r = sweepUpdateCache({ cacheDir: dir, currentVersion: '0.7.0' });
  assert.equal(r.pendingVersion, null);
  assert.deepEqual(r.removed.sort(), ['Alexandria-0.7.0-win-x64-setup.exe', 'current.blockmap', 'installer.exe', 'package.7z', 'update-info.json']);
  assert.equal(fs.existsSync(dir), false, 'a pasta vazia também sai');
});

test('download pela metade (cancelado ou interrompido): o pedaço sai', (t) => {
  const dir = cache(t, { 'pending/temp-Alexandria-0.7.0-win-x64-setup.exe': 'metade', 'pending/0-temp-Alexandria-0.7.0-win-x64-setup.exe': 'outra tentativa' });
  const r = sweepUpdateCache({ cacheDir: dir, currentVersion: '0.6.0' });
  assert.equal(r.pendingVersion, null);
  assert.equal(r.removed.length, 2);
  assert.equal(fs.existsSync(dir), false);
});

test('"reiniciar mais tarde" e o computador foi desligado: a versão mais nova, já baixada, fica para terminar', (t) => {
  const dir = cache(t, {
    'pending/Alexandria-0.7.0-win-x64-setup.exe': 'instalador completo',
    'pending/update-info.json': info('Alexandria-0.7.0-win-x64-setup.exe'),
    'pending/temp-Alexandria-0.6.5-win-x64-setup.exe': 'sobra antiga',
    'pending/current.blockmap': 'mapa',
    'installer.exe': 'cópia',
  });
  const r = sweepUpdateCache({ cacheDir: dir, currentVersion: '0.6.0' });
  assert.equal(r.pendingVersion, '0.7.0');
  assert.deepEqual(tree(dir), ['pending/Alexandria-0.7.0-win-x64-setup.exe', 'pending/update-info.json']);
  // …a não ser que não sirva mais (saiu outra versão, ou a pessoa cancelou)
  assert.equal(sweepUpdateCache({ cacheDir: dir, currentVersion: '0.6.0', keepPending: false }).pendingVersion, null);
  assert.equal(fs.existsSync(dir), false);
});

test('registro de download sem o arquivo, vazio ou estragado: nada é guardado', (t) => {
  const semArquivo = cache(t, { 'pending/update-info.json': info('Alexandria-0.7.0-win-x64-setup.exe') });
  assert.equal(sweepUpdateCache({ cacheDir: semArquivo, currentVersion: '0.6.0' }).pendingVersion, null);
  assert.equal(fs.existsSync(semArquivo), false);
  const vazio = cache(t, { 'pending/update-info.json': info('Alexandria-0.7.0-win-x64-setup.exe'), 'pending/Alexandria-0.7.0-win-x64-setup.exe': '' });
  assert.equal(sweepUpdateCache({ cacheDir: vazio, currentVersion: '0.6.0' }).pendingVersion, null);
  const estragado = cache(t, { 'pending/update-info.json': '{ não é json', 'pending/Alexandria-0.7.0-win-x64-setup.exe': 'x' });
  assert.equal(sweepUpdateCache({ cacheDir: estragado, currentVersion: '0.6.0' }).pendingVersion, null);
  assert.equal(fs.existsSync(estragado), false);
  // Nome de arquivo com caminho (não pode apontar para fora da pasta)
  const fora = cache(t, { 'pending/update-info.json': info('../../Alexandria-0.7.0-win-x64-setup.exe') });
  assert.equal(sweepUpdateCache({ cacheDir: fora, currentVersion: '0.6.0' }).pendingVersion, null);
});

test('sem pasta nenhuma (primeira abertura, Mac, portátil): não faz nada e não dá erro', (t) => {
  const dir = path.join(cache(t), 'nao-existe');
  assert.deepEqual(sweepUpdateCache({ cacheDir: dir, currentVersion: '0.6.0' }), { pendingVersion: null, removed: [], left: [] });
  assert.deepEqual(sweepUpdateCache({ cacheDir: null, currentVersion: '0.6.0' }), { pendingVersion: null, removed: [], left: [] });
});

test('arquivo em uso (o instalador ainda terminando): avisa o que ficou, para a próxima passada', { skip: process.platform !== 'win32' }, (t) => {
  const dir = cache(t, {
    'pending/Alexandria-0.7.0-win-x64-setup.exe': 'instalador em uso',
    'pending/update-info.json': info('Alexandria-0.7.0-win-x64-setup.exe'),
    'installer.exe': 'cópia',
  });
  // No Windows, um arquivo aberto sem permissão de apagar não sai enquanto estiver em uso
  const busy = path.join(dir, 'pending', 'Alexandria-0.7.0-win-x64-setup.exe');
  const { spawn } = require('child_process');
  const holder = spawn('powershell', ['-NoProfile', '-Command', `$f=[System.IO.File]::Open('${busy}','Open','Read','Read'); [Console]::Out.WriteLine('preso'); [Console]::In.ReadLine() | Out-Null; $f.Close()`], { stdio: ['pipe', 'pipe', 'ignore'] });
  return new Promise((resolve, reject) => {
    holder.on('error', reject);
    holder.stdout.once('data', () => {
      try {
        const first = sweepUpdateCache({ cacheDir: dir, currentVersion: '0.7.0' });
        assert.deepEqual(first.left, ['Alexandria-0.7.0-win-x64-setup.exe']);
        assert.ok(first.removed.includes('installer.exe') && first.removed.includes('update-info.json'), 'o resto sai mesmo assim');
        holder.stdin.end('\n');
        holder.on('close', () => {
          try {
            const second = sweepUpdateCache({ cacheDir: dir, currentVersion: '0.7.0' });
            assert.deepEqual(second.left, []);
            assert.equal(fs.existsSync(dir), false, 'na passada seguinte, com o arquivo livre, não sobra nada');
            resolve();
          } catch (e) { reject(e); }
        });
      } catch (e) { holder.kill(); reject(e); }
    });
  });
});
