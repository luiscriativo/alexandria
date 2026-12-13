// Conserto de ZIP com o final estragado: só conserta o que está inteiro.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { tmpDir } = require('../../scripts/test-tmp');
const { scanZip, buildZip, repairZipFile } = require('../main/zip-repair');
const archive = require('../main/archive');

const FILES = {
  mimetype: 'application/epub+zip',
  'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
  'OEBPS/content.opf': '<package><metadata><dc:title>Teste</dc:title></metadata></package>',
  'OEBPS/Text/cap1.html': '<html><body>' + 'Era uma vez um livro. '.repeat(400) + '</body></html>',
};
/** Um ZIP bom, montado pelo próprio módulo a partir de entradas descritas à mão. */
function goodZip(files = FILES) {
  return buildZip(Object.entries(files).map(([name, text], i) => {
    const raw = Buffer.from(text);
    const stored = i === 0;
    return { name: Buffer.from(name), flags: 0, method: stored ? 0 : 8, time: 0, date: 0x21, crc: zlib.crc32 ? zlib.crc32(raw) >>> 0 : 0, size: raw.length, data: stored ? raw : zlib.deflateRawSync(raw) };
  }));
}
const write = (dir, name, buf) => { const f = path.join(dir, name); fs.writeFileSync(f, buf); return f; };
const opens = async (f) => (await archive.listEntries(f, 'cbz')).map((e) => e.name);

test('ZIP bom: lê as entradas e o arquivo montado abre', async () => {
  const dir = tmpDir('zip-repair-');
  const f = write(dir, 'bom.epub', goodZip());
  assert.deepEqual(await opens(f), Object.keys(FILES));
  const scan = scanZip(fs.readFileSync(f));
  assert.equal(scan.ok, true);
  assert.equal(scan.entries.length, 4);
});

test('lixo depois do fim: não abre, conserta e passa a abrir com o mesmo conteúdo', async () => {
  const dir = tmpDir('zip-repair-');
  const f = write(dir, 'lixo.epub', Buffer.concat([goodZip(), Buffer.alloc(40000, 7)]));
  await assert.rejects(opens(f));
  const r = repairZipFile(f, { require: ['META-INF/container.xml'] });
  assert.deepEqual(r, { ok: true, entries: 4 });
  assert.deepEqual(await opens(f), Object.keys(FILES));
  const cap = await archive.readEntry(f, 'OEBPS/Text/cap1.html', 'cbz');
  assert.equal(cap.toString(), FILES['OEBPS/Text/cap1.html']);
  assert.equal(fs.existsSync(`${f}.consertando`), false);
});

test('índice estragado: conserta', async () => {
  const dir = tmpDir('zip-repair-');
  const buf = Buffer.from(goodZip());
  const dirAt = buf.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  const second = buf.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), dirAt + 4);
  buf.writeUInt32LE(0x6e696174, second); // a assinatura da 2ª entrada do índice vira "tain"
  const f = write(dir, 'indice.epub', buf);
  await assert.rejects(opens(f));
  assert.equal(repairZipFile(f).ok, true);
  assert.deepEqual(await opens(f), Object.keys(FILES));
});

test('cortado no meio: não conserta e não toca no arquivo', () => {
  const dir = tmpDir('zip-repair-');
  const whole = goodZip();
  const cut = whole.subarray(0, Math.floor(whole.length * 0.6));
  const f = write(dir, 'cortado.epub', cut);
  assert.deepEqual(repairZipFile(f), { ok: false, reason: 'truncated' });
  assert.equal(Buffer.compare(fs.readFileSync(f), cut), 0);
});

test('cortado exatamente depois do último arquivo (sem índice nenhum): não conserta', () => {
  const dir = tmpDir('zip-repair-');
  const whole = goodZip();
  const dirAt = whole.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  const f = write(dir, 'sem-indice.epub', whole.subarray(0, dirAt));
  assert.equal(repairZipFile(f).ok, false);
});

test('um arquivo de dentro estragado: não conserta', () => {
  const dir = tmpDir('zip-repair-');
  const buf = Buffer.concat([goodZip(), Buffer.alloc(100, 1)]);
  const at = buf.indexOf(Buffer.from('OEBPS/Text/cap1.html')) + 40;
  buf[at] ^= 0xff; buf[at + 1] ^= 0xff;
  const f = write(dir, 'estragado.epub', buf);
  assert.equal(repairZipFile(f).ok, false);
});

test('falta o que foi exigido (não é EPUB) ou não é ZIP: não conserta', () => {
  const dir = tmpDir('zip-repair-');
  const semIndice = { mimetype: 'x', 'a.txt': 'conteúdo qualquer '.repeat(50) };
  const f = write(dir, 'outro.epub', Buffer.concat([goodZip(semIndice), Buffer.alloc(50, 1)]));
  assert.deepEqual(repairZipFile(f, { require: ['META-INF/container.xml'] }), { ok: false, reason: 'missing' });
  const g = write(dir, 'texto.epub', Buffer.from('isto não é um zip, de jeito nenhum, nem de longe'));
  assert.deepEqual(repairZipFile(g), { ok: false, reason: 'not-zip' });
});

test('tamanhos gravados depois dos dados (data descriptor): conserta', async () => {
  const dir = tmpDir('zip-repair-');
  const parts = [];
  for (const [name, text] of Object.entries(FILES)) {
    const raw = Buffer.from(text); const data = zlib.deflateRawSync(raw); const n = Buffer.from(name);
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 6); head.writeUInt16LE(8, 8); head.writeUInt16LE(n.length, 26);
    const desc = Buffer.alloc(16); desc.writeUInt32LE(0x08074b50, 0); desc.writeUInt32LE(zlib.crc32 ? zlib.crc32(raw) >>> 0 : 0, 4); desc.writeUInt32LE(data.length, 8); desc.writeUInt32LE(raw.length, 12);
    parts.push(head, n, data, desc);
  }
  const fakeDir = Buffer.alloc(60); fakeDir.writeUInt32LE(0x02014b50, 0); // índice que não serve
  const f = write(dir, 'descritor.epub', Buffer.concat([...parts, fakeDir]));
  await assert.rejects(opens(f));
  assert.deepEqual(repairZipFile(f, { require: ['META-INF/container.xml'] }), { ok: true, entries: 4 });
  assert.deepEqual(await opens(f), Object.keys(FILES));
});

// ── A conferência do acervo reconhece o final estragado ──
const fileCheck = require('../main/file-check');
const tailOf = (buf) => buf.subarray(Math.max(0, buf.length - fileCheck.TAIL_BYTES));

test('conferência pelo fim do arquivo (canal): bom passa; lixo depois do fim passa anotado (o leitor abre); índice com erro é apontado', () => {
  const good = goodZip();
  assert.deepEqual(fileCheck.checkTail({ format: 'epub', size: good.length, tail: tailOf(good) }), { ok: true });

  const junk = Buffer.concat([good, Buffer.alloc(40000, 7)]);
  const a = fileCheck.checkTail({ format: 'epub', size: junk.length, tail: tailOf(junk) });
  assert.deepEqual(a, { ok: true, trailingJunk: true });

  const bad = Buffer.from(good);
  const dirAt = bad.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  bad.writeUInt32LE(0x6e696174, bad.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), dirAt + 4));
  const b = fileCheck.checkTail({ format: 'epub', size: bad.length, tail: tailOf(bad) });
  assert.equal(b.ok, false); assert.equal(b.damagedEnd, true);

  const cut = good.subarray(0, Math.floor(good.length * 0.6));
  const c = fileCheck.checkTail({ format: 'epub', size: cut.length, tail: tailOf(cut) });
  assert.equal(c.ok, false); assert.equal(c.damagedEnd, undefined); assert.match(c.reason, /corrompido ou incompleto/);
});

test('conferência no disco (HD): separa o final estragado do arquivo cortado', async () => {
  const dir = tmpDir('zip-repair-');
  const good = goodZip();
  assert.deepEqual(await fileCheck.checkLocal(write(dir, 'bom.epub', good), 'epub'), { ok: true });
  const a = await fileCheck.checkLocal(write(dir, 'lixo.epub', Buffer.concat([good, Buffer.alloc(40000, 7)])), 'epub');
  assert.deepEqual(a, { ok: true, trailingJunk: true });
  const bad = Buffer.from(good);
  bad.writeUInt32LE(0x6e696174, bad.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), bad.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 4));
  const b = await fileCheck.checkLocal(write(dir, 'indice.epub', bad), 'epub');
  assert.equal(b.ok, false); assert.equal(b.damagedEnd, true);
  const c = await fileCheck.checkLocal(write(dir, 'cortado.epub', good.subarray(0, Math.floor(good.length * 0.6))), 'epub');
  assert.equal(c.ok, false); assert.equal(c.damagedEnd, undefined);
});
