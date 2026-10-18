const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { friendlyError, floodWaitSeconds, isCancel, userError } = require('../main/errors');
const { plural, formatBytes, formatClock, formatDuration, formatEta } = require('../main/format');
const { SettingsStore, readJson, writeJsonAtomic } = require('../main/store');
const { toEsm } = require('../../scripts/sync-shared');

test('erros técnicos viram mensagens humanas', () => {
  assert.match(friendlyError(new Error('getaddrinfo ENOTFOUND api.telegram.org')), /Sem conexão com a internet/);
  assert.match(friendlyError({ errorMessage: 'PHONE_CODE_INVALID' }), /Código incorreto/);
  assert.match(friendlyError({ errorMessage: 'CHANNEL_PRIVATE' }), /não tem acesso ao canal/);
  assert.match(friendlyError({ errorMessage: 'FLOOD_WAIT_120' }), /2 minutos/);
  assert.match(friendlyError(new Error('API_ID_INVALID')), /api_id/);
  assert.equal(friendlyError(userError('Mensagem pronta')), 'Mensagem pronta');
  assert.match(friendlyError(new Error('qualquer coisa estranha')), /^Algo deu errado: qualquer coisa estranha/);
});

test('pausa pedida pelo Telegram e cancelamento são reconhecidos', () => {
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_WAIT_37' }), 37);
  assert.equal(floodWaitSeconds({ seconds: 5 }), 5);
  assert.equal(floodWaitSeconds(new Error('outra')), 0);
  assert.ok(isCancel(new Error('USER_CANCELED')));
  assert.ok(isCancel(Object.assign(new Error('x'), { name: 'AbortError' })));
});

test('formatação em pt-BR', () => {
  assert.equal(plural(1, 'filme', 'filmes'), '1 filme');
  assert.equal(plural(0, 'filme', 'filmes'), '0 filmes');
  assert.equal(plural(1500, 'capítulo', 'capítulos'), '1.500 capítulos');
  assert.equal(formatBytes(1536), '1,5 KB');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatClock(5025), '1:23:45');
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatDuration(5025), '1h 24min');
  assert.equal(formatDuration(7200), '2h');
  assert.equal(formatDuration(20), '1 min');
  assert.equal(formatEta(30), 'menos de 1 minuto');
  assert.equal(formatEta(3900), 'cerca de 1 hora e 5 minutos');
});

test('configurações: segredos criptografados e arquivo corrompido não derruba o app', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexandria-'));
  const file = path.join(dir, 'settings.json');
  const crypto = { encrypt: (t) => Buffer.from(t).toString('base64').split('').reverse().join(''), decrypt: (s) => Buffer.from(s.split('').reverse().join(''), 'base64').toString() };
  const s = new SettingsStore(file, { defaults: { theme: 'system' }, secretKeys: ['apiHash'], crypto });
  s.set({ apiHash: 'abc123', theme: 'dark' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('abc123'), 'segredo não aparece em texto puro');
  const s2 = new SettingsStore(file, { secretKeys: ['apiHash'], crypto });
  assert.equal(s2.get('apiHash'), 'abc123');
  assert.equal(s2.publicView().has_apiHash, true);
  assert.equal(s2.publicView().apiHash, undefined);
  fs.writeFileSync(file, '{ quebrado');
  assert.deepEqual(readJson(file, { ok: 1 }), { ok: 1 });
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('corrompido')), 'guarda uma cópia do arquivo corrompido');
  writeJsonAtomic(path.join(dir, 'sub', 'a.json'), { a: 1 });
  assert.deepEqual(readJson(path.join(dir, 'sub', 'a.json'), null), { a: 1 });
});

test('conversão para módulo ES (interface)', () => {
  const out = toEsm("'use strict';\nfunction a() { return 1; }\nmodule.exports = { a };\n", 'x.js');
  assert.match(out, /export \{ a \};/);
  assert.ok(!out.includes('use strict'));
  assert.throws(() => toEsm("const x = require('fs');\nmodule.exports = { x };", 'y.js'), /require/);
});
