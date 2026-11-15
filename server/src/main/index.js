#!/usr/bin/env node
// Alexandria no servidor (ZimaOS / Docker): a biblioteca num HD, acessada pelo navegador.
//
// Pastas (variáveis de ambiente, ou --config= / --biblioteca= ao rodar à mão):
//   ALEXANDRIA_CONFIG       configurações, logins e filas     (no container: /config)
//   ALEXANDRIA_BIBLIOTECA   obras, capas e fichas — o HD      (no container: /biblioteca)
//   PORT                    porta da interface                (8484)
//   PUID / PGID             usuário dono dos arquivos criados (quando o container liga como root)
//   ALEXANDRIA_REDEFINIR_SENHA=1   apaga a senha da interface: o próximo acesso cria outra
'use strict';

const fs = require('fs');
const path = require('path');
const { ServerCore } = require('./server-core');
const { Auth } = require('./auth');
const { WebServer } = require('./http-server');

const pkg = require('../../package.json');

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

function arg(name) {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
}

/**
 * O container liga como root; com PUID/PGID o servidor passa a rodar como esse usuário, para
 * que as obras gravadas no HD não fiquem "do root" (o que atrapalha mexer nelas pela rede).
 */
function dropPrivileges(configDir) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const uid = Number(process.env.PUID);
  const gid = Number(process.env.PGID);
  if (!Number.isInteger(uid) || uid <= 0) return;
  const group = Number.isInteger(gid) && gid > 0 ? gid : uid;
  // A pasta de configurações pode ter sido criada pelo root numa execução anterior
  const chown = (p) => { try { fs.chownSync(p, uid, group); } catch { /* disco sem donos (exFAT, NTFS): tudo bem */ } };
  try {
    fs.mkdirSync(configDir, { recursive: true });
    chown(configDir);
    for (const e of fs.readdirSync(configDir, { withFileTypes: true })) if (e.isFile()) chown(path.join(configDir, e.name));
  } catch { /* o Diagnóstico mostra se a pasta não aceitar gravação */ }
  process.setgroups?.([]);
  process.setgid(group);
  process.setuid(uid);
  log(`rodando como ${uid}:${group}`);
}

async function main() {
  // O ZimaOS pode passar TZ vazio: sem isso o Node mostra o fuso como "Etc/Unknown"
  if (process.env.TZ === '') delete process.env.TZ;
  const configDir = path.resolve(arg('config') || process.env.ALEXANDRIA_CONFIG || '/config');
  const libraryDir = path.resolve(arg('biblioteca') || process.env.ALEXANDRIA_BIBLIOTECA || '/biblioteca');
  const port = Number(arg('port') || process.env.PORT) || 8484;

  dropPrivileges(configDir);
  fs.mkdirSync(configDir, { recursive: true });

  const core = new ServerCore({ appName: 'Alexandria', version: pkg.version, configDir, libraryDir, log });
  core.init();
  const auth = new Auth({ file: path.join(configDir, 'auth.json') });
  if (process.env.ALEXANDRIA_REDEFINIR_SENHA === '1') {
    auth.reset();
    log('ALEXANDRIA_REDEFINIR_SENHA=1: a senha da interface foi apagada. Tire essa variável e crie a senha nova no primeiro acesso.');
  }
  const web = new WebServer({ core, auth, webDir: path.join(__dirname, '..', 'web'), port, log });

  const st = core.start();
  core.library.on('status', (s) => log(`biblioteca: ${s.state}${s.error ? ` (${s.error})` : ''}`));
  await web.start();
  log(`Alexandria ${pkg.version} no ar na porta ${web.port}`);
  log(`configurações: ${configDir} · biblioteca: ${libraryDir} (${st.state})`);
  if (auth.needsSetup()) log('primeiro acesso: abra a interface no navegador para criar a senha');

  let closing = false;
  const close = (signal) => {
    if (closing) return;
    closing = true;
    log(`${signal}: encerrando…`);
    // Se algo prender o encerramento, sai mesmo assim antes de o Docker matar o processo
    setTimeout(() => process.exit(0), 8000).unref();
    core.shutdown();
    web.stop().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => close('SIGTERM'));
  process.on('SIGINT', () => close('SIGINT'));
}

process.on('unhandledRejection', (err) => log(`erro não tratado: ${err?.stack || err}`));
process.on('uncaughtException', (err) => { log(`erro fatal: ${err?.stack || err}`); process.exit(1); });

main().catch((err) => { log(`não foi possível iniciar: ${err?.stack || err}`); process.exit(1); });
