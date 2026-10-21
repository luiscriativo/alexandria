const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { tmpDir } = require('../../scripts/test-tmp');
const { KindleSender, kindleFile, configError, sendError } = require('../src/main/kindle');

const tmp = () => tmpDir('alexandria-kindle-');
const book = (id, extra = {}) => ({ id, kind: 'book', format: 'epub', title: 'Iracema', series: '', number: '', year: 1865, file: { messageId: 7, size: 1000, mimeType: 'application/epub+zip', name: 'Iracema.epub' }, ...extra });
const cfg = { kindleEmail: 'luis_abc@kindle.com', fromEmail: 'luis@gmail.com', smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpSecure: true, password: 'abcdefghijklmnop' };

test('kindle: o que pode ir (EPUB; PDF só de livro; até 50 MB)', () => {
  assert.equal(kindleFile(book('a')).format, 'epub');
  assert.equal(kindleFile(book('b', { format: 'pdf' })).format, 'pdf');
  // HQ em CBZ com um EPUB entre os outros formatos: vai o EPUB
  const hq = { ...book('c'), kind: 'comic', format: 'cbz', alternates: [{ messageId: 9, size: 500, mimeType: 'application/epub+zip', name: 'x.epub', format: 'epub' }] };
  assert.deepEqual([kindleFile(hq).format, kindleFile(hq).work.file.messageId], ['epub', 9]);
  assert.match(kindleFile({ ...book('d'), kind: 'comic', format: 'pdf' }).error, /HQ em PDF/);
  assert.match(kindleFile(book('e', { format: 'mobi' })).error, /não recebe MOBI/);
  assert.match(kindleFile(book('f', { file: null })).error, /chegando/);
  assert.match(kindleFile(book('g', { file: { messageId: 1, size: 60 * 1024 * 1024 } })).error, /até 50 MB/);
});

test('kindle: configuração incompleta explica o que falta', () => {
  assert.equal(configError(cfg), null);
  assert.match(configError({ ...cfg, kindleEmail: 'luis@gmail.com' }), /@kindle\.com/);
  assert.match(configError({ ...cfg, fromEmail: '' }), /email que vai enviar/);
  assert.match(configError({ ...cfg, password: '' }), /senha de app/);
  assert.match(sendError(new Error('Invalid login: 535-5.7.8 Username and Password not accepted')), /senha de app/);
  assert.match(sendError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })), /servidor de email/);
});

test('kindle: envia com o anexo certo, guarda o histórico e pula o que não pode ir', async () => {
  const dir = tmp();
  const file = path.join(dir, 'cache.epub');
  fs.writeFileSync(file, 'conteudo do epub');
  const sent = [];
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const cache = { ensure: async () => file };
  const s = new KindleSender({ dir, cache, getConfig: () => cfg, makeTransport: () => ({ sendMail: async (m) => { const info = await stream.sendMail(m); sent.push({ m, raw: info.message.toString() }); return info; } }) });
  const idle = new Promise((r) => s.once('idle', r));
  const r = s.add([book('a'), book('a'), { ...book('h'), kind: 'comic', format: 'cbz' }]);
  assert.equal(r.queued, 1, 'a repetida e a HQ em CBZ não entram');
  assert.equal(r.skipped.length, 1);
  await idle;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].m.to, 'luis_abc@kindle.com');
  assert.equal(sent[0].m.attachments[0].filename, 'Iracema (1865).epub');
  assert.match(sent[0].raw, /Content-Type: application\/epub\+zip/);
  assert.equal(s.list()[0].stage, 'done');
  // O histórico sobrevive a reiniciar o app
  assert.equal(new KindleSender({ dir, cache, getConfig: () => cfg, makeTransport: () => null }).history().a.format, 'epub');
});

test('kindle: falha no servidor vira erro legível e não marca como enviada', async () => {
  const dir = tmp();
  const s = new KindleSender({ dir, cache: { ensure: async () => __filename }, getConfig: () => cfg, makeTransport: () => ({ sendMail: async () => { throw new Error('Invalid login: 535 authentication failed'); } }) });
  const failed = new Promise((r) => s.once('failed', r));
  s.add([book('a')]);
  const item = await failed;
  assert.match(item.error, /recusou o login/);
  assert.deepEqual(s.history(), {});
  // Sem configuração, nem entra na fila
  const off = new KindleSender({ dir, cache: {}, getConfig: () => ({ ...cfg, kindleEmail: '' }), makeTransport: () => null });
  assert.throws(() => off.add([book('a')]), /endereço do Kindle/);
});

test('kindle: o andamento do envio chega até o tamanho do arquivo, e "senha de app exigida" tem explicação própria', async () => {
  const dir = tmp();
  const file = path.join(dir, 'grande.epub');
  fs.writeFileSync(file, Buffer.alloc(300 * 1024, 7));
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const s = new KindleSender({ dir, cache: { ensure: async () => file }, getConfig: () => cfg, makeTransport: () => stream });
  const seen = [];
  s.on('item', (i) => seen.push(i));
  const idle = new Promise((r) => s.once('idle', r));
  s.add([book('a')]);
  await idle;
  const sending = seen.filter((i) => i.stage === 'sending');
  assert.ok(sending.length >= 1);
  assert.equal(sending.at(-1).done, 300 * 1024);
  assert.equal(sending.at(-1).total, 300 * 1024);
  assert.equal(seen.at(-1).stage, 'done');
  assert.ok(seen.every((i) => !('_lastEmit' in i) && !('work' in i)));
  assert.match(sendError(new Error('534-5.7.9 Application-specific password required')), /pediu uma senha de app/);
});
