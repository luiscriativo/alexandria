#!/usr/bin/env node
// Copia a pasta shared/ para dentro de cada app (reader/, admin/ e server/). Nos dois apps de
// desktop vão junto o script de assinatura do Mac, a licença e o trecho extra do instalador
// (em <app>/build/); o servidor (Docker) não tem instalador, mas recebe também as telas do
// leitor (reader/src/renderer), que ele serve no navegador em /ler/. O app de Android (android/)
// recebe as telas do leitor e também a parte dele que guarda o catálogo, o progresso e as
// cópias de leitura (reader/src/main), que lá roda num Node embutido no APK.
//
// Cada app é empacotado sozinho, sem acesso a pastas de fora dele; por isso o código comum
// é copiado para src/main/shared e src/renderer/shared antes de rodar, testar ou empacotar.
// As cópias são ignoradas pelo git — edite sempre os arquivos em shared/.
//
// Os módulos sem require() listados em ESM_FROM_MAIN também ganham uma versão em módulo ES
// para a interface (que não usa require).
//
// Uso: node scripts/sync-shared.js [reader|admin|server|android]   (sem argumento: todos)
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const shared = path.join(root, 'shared');
const ESM_FROM_MAIN = ['format.js', 'catalog-view.js', 'gate-core.js', 'series-tools.js', 'requests.js', 'image-quality.js'];
/** Telas do leitor copiadas para o servidor (server/src/web/ler/). */
const READER_UI = ['app.js', 'viewer.js', 'styles.css', 'touch.css', 'small.css'];
/** Parte principal do leitor que o app de Android usa como está (android/node-src/). */
const READER_MAIN = ['catalog-manager.js', 'library.js', 'books.js', 'progress-store.js'];
const NOTE = 'Pasta gerada automaticamente por scripts/sync-shared.js a partir de shared/.\nNão edite aqui: as mudanças seriam apagadas. Edite em shared/ na raiz do projeto.\n';

function copyDir(from, to) {
  fs.rmSync(to, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b);
  }
  fs.writeFileSync(path.join(to, 'LEIA-ME.txt'), NOTE);
}

function toEsm(src, name) {
  if (/\brequire\(\s*['"]/.test(src)) throw new Error(`${name} não pode usar require() (é convertido para módulo ES)`);
  const m = /module\.exports\s*=\s*\{([\s\S]*?)\};?\s*$/.exec(src);
  if (!m) throw new Error(`${name}: module.exports = { ... } não encontrado no fim do arquivo`);
  return `// Gerado a partir de shared/main/${name} — não edite.\n${src.slice(0, m.index).replace(/^'use strict';\n/m, '')}export {${m[1]}};\n`;
}

/** Onde fica a interface de cada app e se ele é empacotado pelo electron-builder. */
const APPS = {
  reader: { ui: 'renderer', desktop: true },
  admin: { ui: 'renderer', desktop: true },
  server: { ui: 'web', desktop: false },
};

/**
 * App de Android: as mesmas telas e a mesma parte principal do leitor de desktop. Só a ponte
 * (web/api.js), o núcleo sem Electron (node-src/android-core.js) e os ajustes de tela pequena
 * (web/android.css) são dele.
 */
function syncAndroid() {
  const main = path.join(root, 'android', 'node-src');
  const web = path.join(root, 'android', 'web');
  if (!fs.existsSync(main) || !fs.existsSync(web)) throw new Error('Pasta android/ não encontrada');
  copyDir(path.join(shared, 'main'), path.join(main, 'shared'));
  copyDir(path.join(shared, 'renderer'), path.join(web, 'shared'));
  for (const f of ESM_FROM_MAIN) fs.writeFileSync(path.join(web, 'shared', f), toEsm(fs.readFileSync(path.join(shared, 'main', f), 'utf8'), f));
  for (const f of READER_UI) fs.copyFileSync(path.join(root, 'reader', 'src', 'renderer', f), path.join(web, f));
  for (const f of READER_MAIN) fs.copyFileSync(path.join(root, 'reader', 'src', 'main', f), path.join(main, f));
  fs.copyFileSync(path.join(root, 'server', 'src', 'main', 'secret-box.js'), path.join(main, 'secret-box.js'));
  fs.copyFileSync(path.join(root, 'server', 'src', 'web', 'theme.js'), path.join(web, 'theme.js'));
}

function sync(appName) {
  if (appName === 'android') { syncAndroid(); return; }
  const app = APPS[appName];
  const appDir = path.join(root, appName);
  if (!app || !fs.existsSync(appDir)) throw new Error(`Pasta ${appName}/ não encontrada`);
  copyDir(path.join(shared, 'main'), path.join(appDir, 'src', 'main', 'shared'));
  const rDir = path.join(appDir, 'src', app.ui, 'shared');
  copyDir(path.join(shared, 'renderer'), rDir);
  for (const f of ESM_FROM_MAIN) {
    fs.writeFileSync(path.join(rDir, f), toEsm(fs.readFileSync(path.join(shared, 'main', f), 'utf8'), f));
  }
  if (appName === 'server') {
    // As telas do leitor rodam no navegador como estão; a ponte (ler/api.js) e a página são do servidor
    const ler = path.join(appDir, 'src', 'web', 'ler');
    fs.mkdirSync(ler, { recursive: true });
    for (const f of READER_UI) fs.copyFileSync(path.join(root, 'reader', 'src', 'renderer', f), path.join(ler, f));
  }
  if (appName === 'admin') {
    // O Admin abre os arquivos com a mesma tela de leitura do Alexandria, só para conferir (visualizar.html)
    const r = path.join(appDir, 'src', 'renderer');
    fs.copyFileSync(path.join(root, 'reader', 'src', 'renderer', 'viewer.js'), path.join(r, 'leitor-viewer.js'));
    fs.copyFileSync(path.join(root, 'reader', 'src', 'renderer', 'styles.css'), path.join(r, 'leitor.css'));
  }
  if (!app.desktop) return;
  // O electron-builder só aceita arquivos de dentro da pasta do app
  fs.mkdirSync(path.join(appDir, 'build'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'adhoc-sign.js'), path.join(appDir, 'build', 'adhoc-sign.js'));
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(appDir, 'build', 'LICENSE.txt'));
  fs.copyFileSync(path.join(root, 'scripts', 'installer.nsh'), path.join(appDir, 'build', 'installer.nsh'));
}

if (require.main === module) {
  const which = process.argv[2];
  const apps = which ? [which] : [...Object.keys(APPS), 'android'];
  for (const a of apps) sync(a);
  console.log(`✓ shared/ copiado para ${apps.join(', ')}`);
}

module.exports = { toEsm };
