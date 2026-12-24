// Alexandria para Android — o "processo principal", rodando no Node embutido (nodejs-mobile).
//
// É a mesma parte principal do leitor de desktop (Telegram, catálogo, progresso, cópias de
// leitura, abertura das obras): conecta ao Telegram com a conta de quem lê e busca as obras
// direto do canal. O Electron dá lugar a um servidor local em 127.0.0.1 (android-core.js), que
// entrega à tela do app (WebView) as mesmas telas do desktop.
//
// Argumentos (passados pelo app em Kotlin, NodeRuntime.kt):
//   --data=<pasta>    dados do app            --port=<n>       porta do servidor local
//   --token=<código>  código das chamadas     --version=<v>    versão do app
//   --device=<nome>   "tablet · Samsung…"     --demo=<pasta>   canal de mentira (só no APK de teste)
//   --update-feed=<endereço>  servidor local no lugar do GitHub, para testar a atualização (idem)
// A chave dos segredos chega na variável ALEXANDRIA_KEY (hex), guardada no Keystore do Android.
//
// No computador (para desenvolver e testar as telas no navegador), o mesmo arquivo roda com o
// Node comum: --modules=<pasta> diz onde estão as dependências (reader/node_modules).
'use strict';

const fs = require('fs');
const path = require('path');

const arg = (name, fallback = null) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : fallback;
};

// O Node do Android vem sem o suporte a idiomas (Intl): instala o que o Alexandria usa
require('./intl-lite').install();

if (arg('modules')) {
  process.env.NODE_PATH = path.resolve(arg('modules'));
  require('module').Module._initPaths();
}

// Sem isto, uma rejeição solta da biblioteca do Telegram (ex.: ao reconectar) derrubaria o Node
process.on('unhandledRejection', (err) => console.error('[alexandria] rejeição não tratada:', err?.stack || err));
process.on('uncaughtException', (err) => console.error('[alexandria] erro não tratado:', err?.stack || err));

const dataDir = path.resolve(arg('data') || path.join(__dirname, '..', 'data'));
fs.mkdirSync(path.join(dataDir, 'tmp'), { recursive: true });
// No Android a pasta temporária do sistema não aceita gravação: usa uma do próprio app
process.env.TMPDIR = path.join(dataDir, 'tmp');
process.env.TEMP = process.env.TMPDIR;
process.env.TMP = process.env.TMPDIR;

const keyHex = process.env.ALEXANDRIA_KEY || '';
// 0 = o Keystore do aparelho falhou e a chave está só na área privada do app
const keySecure = process.env.ALEXANDRIA_KEY_SECURE !== '0';
delete process.env.ALEXANDRIA_KEY;
delete process.env.ALEXANDRIA_KEY_SECURE;

const { AndroidCore } = require('./android-core');

/** Versão: a que o app informa; em desenvolvimento, a do repositório. */
function appVersion() {
  if (arg('version')) return arg('version');
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version); } catch { return '0.0.0'; }
}

/** No APK as telas vão em www/ e o PDF.js em pdfjs/, ao lado deste arquivo; no computador, nas pastas do projeto. */
const packed = (name, fallback) => (fs.existsSync(path.join(__dirname, name)) ? path.join(__dirname, name) : fallback());
const webDir = packed('www', () => path.join(__dirname, '..', 'web'));
const pdfjsDir = packed('pdfjs', () => path.dirname(require.resolve(['pdfjs-dist', 'package.json'].join('/'))));

const core = new AndroidCore({
  appName: 'Alexandria',
  version: appVersion(),
  dataDir,
  webDir,
  pdfjsDir,
  port: Number(arg('port', '0')) || 0,
  token: arg('token') || '',
  device: arg('device', 'Android'),
  key: /^[0-9a-f]{64}$/i.test(keyHex) ? Buffer.from(keyHex, 'hex') : null,
  keySecure,
  demoDir: arg('demo') ? path.resolve(arg('demo')) : null,
  updateFeed: arg('update-feed'),
});

core.init();
core.start().then((port) => {
  console.log(`[alexandria] pronto em http://127.0.0.1:${port}/${core.token}/src/web/index.html`);
}).catch((err) => {
  console.error('[alexandria] não iniciou:', err?.stack || err);
  process.exitCode = 1;
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { core.shutdown().finally(() => process.exit(0)); });
