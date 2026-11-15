// Senha da interface, sessões e o cofre dos segredos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { Auth } = require('../src/main/auth');
const { SecretBox } = require('../src/main/secret-box');

const tmp = () => tmpDir('alexandria-auth-');
const SENHA = 'biblioteca-de-teste';
/** Um relógio que o teste adianta. */
function clock(start = Date.UTC(2026, 0, 1)) { let t = start; const now = () => t; now.add = (ms) => { t += ms; }; return now; }
const DAY = 24 * 60 * 60 * 1000;

test('primeiro acesso: cria a senha uma vez só e nunca a guarda em texto', async () => {
  const file = path.join(tmp(), 'auth.json');
  const auth = new Auth({ file });
  assert.equal(auth.needsSetup(), true);
  assert.equal(auth.check('qualquer'), false);
  await assert.rejects(auth.setup('curta'), /pelo menos 8/);
  await assert.rejects(auth.login(SENHA), /ainda não foi criada/);
  const token = await auth.setup(SENHA, { ua: 'navegador de teste' });
  assert.equal(auth.needsSetup(), false);
  assert.equal(auth.check(token), true);
  await assert.rejects(auth.setup('outra-senha-qualquer'), /já foi criada/);
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes(SENHA), false, 'a senha não aparece no arquivo');
  assert.equal(raw.includes(token), false, 'o código de sessão também não');
  // Outro processo (servidor reiniciado) reconhece a senha e a sessão
  const again = new Auth({ file });
  assert.equal(again.check(token), true);
  assert.equal(again.check(await again.login(SENHA)), true);
  assert.equal(again.sessionCount(), 2);
});

test('senha errada: mensagem clara e, depois de 5 seguidas, espera cada vez maior', async () => {
  const now = clock();
  const auth = new Auth({ file: path.join(tmp(), 'auth.json'), now });
  await auth.setup(SENHA);
  for (let i = 0; i < 5; i++) await assert.rejects(auth.login('errada-errada', { ip: '10.0.0.9' }), /Senha incorreta/);
  await assert.rejects(auth.login(SENHA, { ip: '10.0.0.9' }), /Muitas tentativas erradas\. Espere 30 s/, 'nem a senha certa entra durante a espera');
  assert.equal(auth.waitSeconds('10.0.0.9'), 30);
  assert.ok(await auth.login(SENHA, { ip: '10.0.0.7' }), 'outro aparelho da rede não é punido junto');
  now.add(31 * 1000);
  await assert.rejects(auth.login('errada-errada', { ip: '10.0.0.9' }), /Senha incorreta/);
  assert.equal(auth.waitSeconds('10.0.0.9'), 60, 'a espera dobra');
  now.add(61 * 1000);
  assert.ok(await auth.login(SENHA, { ip: '10.0.0.9' }));
  assert.equal(auth.waitSeconds('10.0.0.9'), 0, 'entrar zera a contagem');
  for (let i = 0; i < 30; i++) { now.add(20 * 60 * 1000); await assert.rejects(auth.login('errada-errada', { ip: '10.0.0.5' })); }
  assert.ok(auth.waitSeconds('10.0.0.5') <= 15 * 60, 'a espera para em 15 minutos');
});

test('sessões: expiram sem uso, sair encerra, e trocar a senha derruba os outros navegadores', async () => {
  const now = clock();
  const file = path.join(tmp(), 'auth.json');
  const auth = new Auth({ file, now, sessionDays: 30 });
  const a = await auth.setup(SENHA);
  const b = await auth.login(SENHA);
  const c = await auth.login(SENHA);
  let changes = 0;
  auth.on('changed', () => { changes++; });

  auth.logout(c);
  assert.equal(auth.check(c), false);
  assert.equal(changes, 1);

  now.add(29 * DAY);
  assert.equal(auth.check(a), true, 'usar renova o prazo');
  now.add(2 * DAY);
  assert.equal(auth.check(a), true);
  assert.equal(auth.check(b), false, 'a que ficou 31 dias parada expirou');

  const b2 = await auth.login(SENHA);
  await assert.rejects(auth.change('senha-errada-x', 'nova-senha-123', { keepToken: a }), /atual não confere/);
  await assert.rejects(auth.change(SENHA, 'curta', { keepToken: a }), /pelo menos 8/);
  assert.equal(auth.check(b2), true, 'troca recusada não derruba ninguém');
  await auth.change(SENHA, 'nova-senha-123', { keepToken: a });
  assert.equal(auth.check(a), true, 'quem trocou continua');
  assert.equal(auth.check(b2), false);
  await assert.rejects(auth.login(SENHA), /Senha incorreta/);
  assert.ok(await auth.login('nova-senha-123'));

  auth.logoutAll();
  assert.equal(auth.sessionCount(), 0);
  assert.equal(new Auth({ file, now }).check(a), false);
});

test('redefinir: apaga a senha e as sessões; o próximo acesso cria outra', async () => {
  const file = path.join(tmp(), 'auth.json');
  const auth = new Auth({ file });
  const token = await auth.setup(SENHA);
  auth.reset();
  assert.equal(auth.needsSetup(), true);
  assert.equal(auth.check(token), false);
  assert.ok(await new Auth({ file }).setup('uma-senha-nova'));
});

test('no máximo 20 sessões guardadas: as mais antigas saem', async () => {
  const now = clock();
  const auth = new Auth({ file: path.join(tmp(), 'auth.json'), now });
  const first = await auth.setup(SENHA);
  for (let i = 0; i < 25; i++) { now.add(1000); await auth.login(SENHA); }
  assert.equal(auth.sessionCount(), 20);
  assert.equal(auth.check(first), false);
});

test('cofre dos segredos: cria a chave uma vez, cifra diferente a cada vez e recusa texto adulterado', () => {
  const dir = tmp();
  const keyFile = path.join(dir, 'chave.bin');
  const box = new SecretBox(keyFile);
  assert.equal(box.available(), true);
  assert.equal(fs.statSync(keyFile).size, 32);
  const a = box.encrypt('sessão do telegram ✓');
  const b = box.encrypt('sessão do telegram ✓');
  assert.notEqual(a, b);
  assert.equal(a.includes('telegram'), false);
  assert.equal(box.decrypt(a), 'sessão do telegram ✓');
  assert.equal(new SecretBox(keyFile).decrypt(b), 'sessão do telegram ✓', 'outro processo usa a mesma chave');
  const tampered = `${a.slice(0, -6)}${a.slice(-6) === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA'}`;
  assert.throws(() => box.decrypt(tampered));
  assert.throws(() => box.decrypt('texto puro'), /formato desconhecido/);
  // Chave de outro servidor: os segredos antigos não abrem (e não viram lixo silencioso)
  fs.writeFileSync(keyFile, Buffer.alloc(32, 7));
  assert.throws(() => new SecretBox(keyFile).decrypt(a));
  fs.writeFileSync(keyFile, 'curta');
  assert.equal(new SecretBox(keyFile).available(), false);
});
