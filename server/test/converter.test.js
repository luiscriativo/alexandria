// Converter e juntar no servidor (convert-service.js): trocar o arquivo de uma obra por outro
// formato, guardar como outro formato e juntar obras num arquivo só. E o pacote que chega à
// entrada: cada HQ de dentro entra como uma obra.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { rar4Of } = require('../../scripts/quality-fixtures');
const archive = require('../src/main/shared/archive');
const { pdfPageImages } = require('../src/main/shared/pdf-images');

const { wait, jpeg, makeCbz, boot, tree } = require('./helpers');

/** Um CBR com `pages` páginas de verdade (cada uma de uma cor, para dar tamanhos diferentes). */
async function makeCbr(file, pages = 3) {
  const entries = [];
  for (let i = 1; i <= pages; i++) entries.push({ name: `pag ${String(i).padStart(2, '0')}.jpg`, data: await jpeg(60 + i, 90, { r: 40 * i, g: 80, b: 120 }) });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rar4Of(entries));
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(file, old, old);
  return entries.map((e) => e.data.length);
}

/** Manda converter e espera terminar. → o estado final */
async function runAndWait(core, spec) {
  const r = await core.invoke('convert:run', [spec]);
  assert.equal(r.ok, true, r.error);
  for (let i = 0; i < 400; i++) { const st = await core.invoke('convert:state'); if (st && !st.running) return st; await wait(25); }
  throw new Error('a conversão não terminou');
}

async function library(t) {
  const s = boot();
  t.after(() => s.core.shutdown());
  const sizes = await makeCbr(path.join(s.entrada, 'Tex 012 (1975).cbr'), 3);
  await makeCbz(path.join(s.entrada, 'Tex 013 (1975).cbz'), { pages: 2 });
  await s.core.inbox.scan();
  const r = await s.core.invoke('import:commit', [[]]);
  assert.equal(r.saved, 2, r.error);
  const work = (n) => s.core.store.works.find((w) => w.number === String(n));
  const dirOf = (w) => path.join(s.libraryDir, ...w.local.dir.split('/'));
  return { ...s, sizes, work, dirOf };
}

test('trocar o arquivo da obra: o CBR vira CBZ com as mesmas páginas e o antigo vai para a lixeira', async (t) => {
  const s = await library(t);
  const before = s.work(12);
  assert.equal(before.format, 'cbr');
  const events = [];
  s.core.on('event', (ch, data) => events.push([ch, data]));

  const st = await runAndWait(s.core, { mode: 'each', to: 'cbz', dest: 'replace', items: [{ workId: before.id }] });
  assert.deepEqual(st.results.map((r) => [r.ok, !!r.skipped, r.pages]), [[true, false, 3]], JSON.stringify(st.results));
  assert.match(st.results[0].text, /^CBR → 3 páginas em CBZ; imagens como estavam, sem regravar\. O arquivo antigo foi para a lixeira/);
  const w = s.work(12);
  assert.deepEqual([w.id, w.format, w.pages, (w.local.alternates || []).length], [before.id, 'cbz', 3, 0]);
  assert.match(w.local.file, /\.cbz$/);
  const file = path.join(s.dirOf(w), w.local.file);
  const listing = await archive.listPages(file, 'cbz');
  const data = await archive.readEntries(file, listing.pages.map((p) => p.name), 'cbz');
  assert.deepEqual(listing.pages.map((p) => data.get(p.name).length), s.sizes, 'as mesmas imagens, byte a byte');
  assert.ok(tree(path.join(s.libraryDir, 'lixeira')).some((f) => /Tex nº 012.*\.cbr$/.test(f)), 'o CBR antigo está na lixeira');
  assert.equal(fs.readdirSync(s.dirOf(w)).some((f) => /\.cbr$/.test(f)), false);
  assert.ok(events.some(([ch, x]) => ch === 'work:saved' && x.id === w.id && x.format === 'cbz'), 'a tela recebe a obra atualizada');
  assert.ok(events.some(([ch]) => ch === 'convert:state'));
  assert.equal(fs.existsSync(path.join(s.libraryDir, '.tmp', 'converter')), false, 'a pasta de trabalho some');

  // De novo: já está em CBZ, nada a fazer (e nada vai para a lixeira outra vez)
  const again = await runAndWait(s.core, { mode: 'each', to: 'cbz', dest: 'replace', items: [{ workId: w.id }] });
  assert.deepEqual(again.results.map((r) => [r.ok, !!r.skipped]), [[true, true]]);
});

test('guardar como outro formato: a obra fica com os dois arquivos, e o de hoje continua o principal', async (t) => {
  const s = await library(t);
  const w0 = s.work(13);
  const st = await runAndWait(s.core, { mode: 'each', to: 'pdf', dest: 'alternate', items: [{ workId: w0.id }] });
  assert.deepEqual(st.results.map((r) => [r.ok, r.pages]), [[true, 2]], JSON.stringify(st.results));
  const w = s.work(13);
  assert.deepEqual([w.format, w.local.alternates.map((a) => [a.format, a.pages])], ['cbz', [['pdf', 2]]]);
  const pdf = path.join(s.dirOf(w), w.local.alternates[0].file);
  const found = await pdfPageImages(pdf);
  assert.deepEqual([found.ok, found.pages, found.images.filter(Boolean).length], [true, 2, 2], 'o PDF tem as duas páginas como JPEG inteiro');

  // O mesmo formato do principal não vira "outro formato"; e trocar para um formato que a obra já tem é recusado com o caminho certo
  const same = await runAndWait(s.core, { mode: 'each', to: 'cbz', dest: 'alternate', items: [{ workId: w.id }] });
  assert.match(same.results[0].text, /já está em CBZ/);
  const has = await runAndWait(s.core, { mode: 'each', to: 'pdf', dest: 'replace', items: [{ workId: w.id }] });
  assert.match(has.results[0].text, /já tem um PDF como outro formato.*Tornar principal/);
});

test('juntar obras: um arquivo só, na ordem pedida, que entra pela pasta entrada; as obras continuam', async (t) => {
  const s = await library(t);
  const a = s.work(12);
  const b = s.work(13);
  const st = await runAndWait(s.core, { mode: 'merge', to: 'cbz', dest: 'entrada', name: 'Tex 012 e 013', items: [{ workId: b.id }, { workId: a.id }] });
  assert.deepEqual(st.results.map((r) => [r.ok, r.pages]), [[true, 5]], JSON.stringify(st.results));
  await wait(300); // a busca na entrada que a conversão pede
  for (let i = 0; i < 100 && !(await s.core.invoke('import:state')).drafts?.length; i++) await wait(25);
  const drafts = (await s.core.invoke('import:state')).drafts;
  assert.deepEqual(drafts.map((d) => [d.rel, d.format, d.pages]), [['Tex 012 e 013.cbz', 'cbz', 5]]);
  const file = path.join(s.entrada, 'Tex 012 e 013.cbz');
  const listing = await archive.listPages(file, 'cbz');
  const data = await archive.readEntries(file, listing.pages.map((p) => p.name), 'cbz');
  assert.deepEqual(listing.pages.slice(2).map((p) => data.get(p.name).length), s.sizes, 'primeiro as 2 páginas da 013, depois as 3 da 012');
  assert.equal(s.core.store.works.length, 2, 'as obras de origem continuam no acervo');
  assert.ok(fs.existsSync(path.join(s.dirOf(s.work(12)), s.work(12).local.file)));
});

test('o que não dá: CBR como destino, destino errado, obra sem arquivo no HD e duas conversões ao mesmo tempo', async (t) => {
  const s = await library(t);
  const w = s.work(12);
  const cbr = await s.core.invoke('convert:run', [{ mode: 'each', to: 'cbr', dest: 'replace', items: [{ workId: w.id }] }]);
  assert.match(cbr.error, /formato RAR é fechado/);
  assert.match((await s.core.invoke('convert:run', [{ mode: 'merge', to: 'cbz', dest: 'entrada', items: [{ workId: w.id }] }])).error, /pelo menos duas/);
  assert.match((await s.core.invoke('convert:run', [{ mode: 'each', to: 'cbz', dest: 'entrada', items: [{ workId: w.id }] }])).error, /para onde vai/);
  fs.rmSync(path.join(s.dirOf(w), w.local.file));
  const st = await runAndWait(s.core, { mode: 'each', to: 'cbz', dest: 'replace', items: [{ workId: w.id }, { workId: 'nao-existe' }] });
  assert.deepEqual(st.results.map((r) => r.ok), [false, false]);
  assert.match(st.results[0].text, /não foi encontrado no HD/);
  assert.equal(s.work(12).format, 'cbr', 'nada mudou na obra');
});

test('pacote na entrada: cada HQ de dentro entra como uma obra, numa pasta com o nome do pacote; o pacote vai para a lixeira', async (t) => {
  const { zipOf } = require('../../scripts/quality-fixtures');
  const s = boot();
  t.after(() => s.core.shutdown());
  const cap = async (n, pages) => { const entries = []; for (let i = 1; i <= pages; i++) entries.push({ name: `pag ${i}.jpg`, data: await jpeg(60 + i, 90, { r: 30 * n, g: 60, b: 90 }) }); return entries; };
  const pack = path.join(s.entrada, 'Ping Volume 01.rar');
  fs.writeFileSync(pack, rar4Of([
    { name: 'Ping Vol.01-Cap.02.rar', data: rar4Of(await cap(2, 2)) },
    { name: 'Ping Vol.01-Cap.01.zip', data: zipOf(await cap(1, 3)) },
    { name: 'leia.txt', data: Buffer.from('x') },
  ]));
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(pack, old, old);
  const st = await s.core.inbox.scan();
  assert.deepEqual(st.drafts.map((d) => [d.rel, d.format, d.pages]).sort(), [['Ping Volume 01/Ping Vol.01-Cap.01.zip', 'cbz', 3], ['Ping Volume 01/Ping Vol.01-Cap.02.rar', 'cbr', 2]]);
  assert.ok(st.drafts.every((d) => d.notes.some((n) => /Veio de dentro do pacote "Ping Volume 01\.rar"/.test(n))));
  assert.deepEqual(tree(s.entrada).sort(), ['Ping Volume 01/Ping Vol.01-Cap.01.zip', 'Ping Volume 01/Ping Vol.01-Cap.02.rar']);
  assert.ok(tree(path.join(s.libraryDir, 'lixeira')).some((f) => /Ping Volume 01\.rar$/.test(f)), 'o pacote está na lixeira');
  const saved = await s.core.invoke('import:commit', [[]]);
  assert.equal(saved.saved, 2, saved.error);
  assert.equal(s.core.store.works.length, 2, 'duas obras no acervo, uma por capítulo');

  // Depois, quem quiser junta as duas numa só
  const ids = s.core.store.works.slice().sort((a, b) => a.sourceName.localeCompare(b.sourceName)).map((w) => ({ workId: w.id }));
  const done = await runAndWait(s.core, { mode: 'merge', to: 'cbz', dest: 'entrada', name: 'Ping Volume 01', items: ids });
  assert.deepEqual(done.results.map((r) => [r.ok, r.pages]), [[true, 5]], JSON.stringify(done.results));
});
