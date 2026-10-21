// Pastas temporárias dos testes: criadas na Temp do sistema e apagadas quando o processo do
// arquivo de teste termina (o node --test roda cada arquivo num processo próprio).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const made = [];

process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* arquivo preso: fica para o sistema */ }
  }
});

/** Cria uma pasta vazia na Temp (prefixo + 6 caracteres) que some no fim dos testes. */
function tmpDir(prefix = 'pergamus-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

module.exports = { tmpDir };
