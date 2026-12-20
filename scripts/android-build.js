#!/usr/bin/env node
// Prepara o que o app Android leva dentro do APK (android/app/src/main/assets/nodejs-project):
//   main.js        a parte principal do leitor (android-core + Telegram + dependências) num
//                  arquivo só, para o Node embutido abrir rápido (sem milhares de arquivos)
//   node_modules/  só os leitores de RAR e 7z, que carregam um arquivo .wasm ao lado deles
//   www/           as telas do leitor (as mesmas do desktop), com a ponte do Android (api.js)
//                  e os ajustes de celular e tablet (android.css)
//   pdfjs/         o PDF.js (o leitor de PDF, as fontes e os mapas de caracteres)
// Também baixa o nodejs-mobile (scripts/android-libnode.js) se ainda não estiver aqui.
//
// Uso: node scripts/android-build.js            só prepara (o Gradle faz o resto)
//      node scripts/android-build.js --apk      prepara e gera o APK de teste (debug)
//      node scripts/android-build.js --release  prepara e gera o APK assinado
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const androidDir = path.join(root, 'android');
const out = path.join(androidDir, 'app', 'src', 'main', 'assets', 'nodejs-project');
const modules = path.join(root, 'reader', 'node_modules');

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} falhou`);
}

function copyDir(from, to, skip = () => false) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    if (skip(a, e)) continue;
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b, skip); else fs.copyFileSync(a, b);
  }
}

/** Tamanho de uma pasta, em MB. */
function sizeOf(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.size / 1024 / 1024;
  return fs.readdirSync(p).reduce((n, f) => n + sizeOf(path.join(p, f)), 0);
}

async function buildNode() {
  await esbuild.build({
    entryPoints: [path.join(androidDir, 'node-src', 'main.js')],
    outfile: path.join(out, 'main.js'),
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    minify: true,
    keepNames: true, // os erros do Telegram são reconhecidos pelo nome da classe
    legalComments: 'none',
    nodePaths: [modules],
    // Carregam um .wasm que mora na pasta deles: vão inteiros em node_modules/
    external: ['node-unrar-js', '7z-wasm'],
    // Aceleradores nativos do WebSocket (a biblioteca do Telegram exige): no Android, a versão em JS puro
    alias: {
      bufferutil: path.join(modules, 'bufferutil', 'fallback.js'),
      'utf-8-validate': path.join(modules, 'utf-8-validate', 'fallback.js'),
    },
    logLevel: 'warning',
  });
  // O Node do Android não tem o suporte a idiomas: uma expressão regular com \p{…} escrita
  // direto no código impede o núcleo inteiro de abrir (o app fecha ao iniciar, sem mensagem)
  const bundle = fs.readFileSync(path.join(out, 'main.js'), 'utf8');
  const bad = /(^|[^\\])\\p\{[^}]*\}/.exec(bundle);
  if (bad) throw new Error(`O núcleo usa uma expressão regular com \\p{…}, que o Node do Android não aceita: …${bundle.slice(Math.max(0, bad.index - 60), bad.index + 40)}…`);
  const skipDocs = (p, e) => e.isFile() && /\.(d\.ts|map|md)$/i.test(e.name);
  copyDir(path.join(modules, 'node-unrar-js'), path.join(out, 'node_modules', 'node-unrar-js'), (p, e) => skipDocs(p, e) || (e.isDirectory() && e.name === 'esm') || /\.esm\.js$/.test(e.name));
  const seven = path.join(out, 'node_modules', '7z-wasm');
  fs.mkdirSync(seven, { recursive: true });
  for (const f of ['package.json', '7zz.umd.js', '7zz.wasm', 'License.txt', 'unRarLicense.txt']) fs.copyFileSync(path.join(modules, '7z-wasm', f), path.join(seven, f));
}

function buildWeb() {
  copyDir(path.join(androidDir, 'web'), path.join(out, 'www'), (p, e) => e.name === 'LEIA-ME.txt');
  // Do PDF.js, só o que o leitor usa (o pacote inteiro tem 40 MB de versões que não entram)
  const from = path.join(modules, 'pdfjs-dist');
  const to = path.join(out, 'pdfjs');
  fs.mkdirSync(path.join(to, 'build'), { recursive: true });
  for (const f of ['package.json', 'LICENSE']) fs.copyFileSync(path.join(from, f), path.join(to, f));
  for (const f of ['pdf.mjs', 'pdf.worker.mjs']) fs.copyFileSync(path.join(from, 'build', f), path.join(to, 'build', f));
  for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) copyDir(path.join(from, d), path.join(to, d));
}

async function main() {
  const args = process.argv.slice(2);
  run(process.execPath, [path.join(__dirname, 'android-libnode.js')], { shell: false });
  run(process.execPath, [path.join(__dirname, 'sync-shared.js'), 'android'], { shell: false });
  fs.rmSync(out, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(out, { recursive: true });
  await buildNode();
  buildWeb();
  const version = require(path.join(root, 'package.json')).version;
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'alexandria-android', version, private: true, main: 'main.js' }, null, 2));
  console.log(`✓ Android: núcleo ${sizeOf(path.join(out, 'main.js')).toFixed(1)} MB, telas ${sizeOf(path.join(out, 'www')).toFixed(1)} MB e PDF.js ${sizeOf(path.join(out, 'pdfjs')).toFixed(1)} MB em android/app/src/main/assets/nodejs-project`);

  const task = args.includes('--release') ? 'assembleRelease' : args.includes('--apk') ? 'assembleDebug' : null;
  if (task) {
    const gradlew = path.join(androidDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
    run(gradlew, [task, '--console=plain'], { cwd: androidDir });
  }
}

main().catch((err) => { console.error(`✗ ${err.message}`); process.exit(1); });
