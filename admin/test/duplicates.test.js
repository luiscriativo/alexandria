const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { findDuplicates, sameWork } = require('../src/main/duplicates');
const { CatalogStore } = require('../src/main/catalog-store');
const { UploadQueue } = require('../src/main/upload-queue');
const { parseCatalog } = require('../src/main/shared/catalog');
const { referencedMessageIds } = require('../src/main/shared/catalog-view');

// Pastas na Temp que somem no fim do arquivo de teste (scripts/test-tmp.js)
const tmp = () => tmpDir('alexandria-dup-');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('tempo esgotado'); await wait(10); } };

const work = (extra = {}) => ({
  id: 'w1', kind: 'comic', format: 'cbr', title: 'Tex', series: 'Tex', number: '12', volume: null, isbn: '', authors: [],
  sourceName: 'Tex 012.cbr', fingerprint: 'aaa', pages: 100, cover: { messageId: 9 }, addedAt: '2026-01-01T00:00:00Z',
  file: { messageId: 10, size: 30_000_000, mimeType: 'application/vnd.comicbook-rar', name: 'Tex nº 012.cbr' }, alternates: [], ...extra,
});
const draft = (extra = {}, meta = {}) => ({
  id: extra.id || 'd1', name: 'Tex 012.cbr', path: 'C:/x/Tex 012.cbr', format: 'cbr', size: 50_000_000, fingerprint: 'bbb', pages: 100, error: null,
  meta: { kind: 'comic', title: 'Tex', series: 'Tex', number: '12', volume: null, authors: [], ...meta }, ...extra,
});

test('repetidas: o mesmo arquivo fica de fora (por impressão digital, mesmo com outro nome)', () => {
  const m = findDuplicates([draft({ fingerprint: 'aaa', name: 'outro nome.cbr' }, { series: '', number: '' })], [work()]).get('d1');
  assert.equal(m.type, 'same');
  assert.equal(m.action, 'skip');
  assert.equal(m.workId, 'w1');
});

test('repetidas: mesmo formato com outro tamanho pergunta qual deixar', () => {
  const m = findDuplicates([draft()], [work()]).get('d1');
  assert.equal(m.type, 'version');
  assert.equal(m.action, 'ask');
  assert.equal(m.slot, 'main');
  assert.equal(m.existing.size, 30_000_000);
  // Depois de escolher
  assert.equal(findDuplicates([draft({ resolution: 'replace' })], [work()]).get('d1').action, 'replace');
  assert.equal(findDuplicates([draft({ resolution: 'new' })], [work()]).get('d1').action, 'new');
});

test('repetidas: outro formato vira opção de download da obra que já existe', () => {
  const m = findDuplicates([draft({ name: 'Tex 012.pdf', format: 'pdf' })], [work()]).get('d1');
  assert.equal(m.type, 'format');
  assert.equal(m.action, 'alternate');
  assert.equal(m.existing.format, 'cbr');
  // Formato que a obra já tem como alternativo: compara com ele
  const w = work({ alternates: [{ messageId: 11, format: 'pdf', size: 1, fingerprint: 'ppp', name: 'Tex.pdf' }] });
  const v = findDuplicates([draft({ name: 'Tex 012.pdf', format: 'pdf' })], [w]).get('d1');
  assert.equal(v.type, 'version');
  assert.equal(v.slot, 'pdf');
  assert.equal(findDuplicates([draft({ name: 'Tex 012.pdf', format: 'pdf', fingerprint: 'ppp' })], [w]).get('d1').type, 'same');
});

test('repetidas: o nome do arquivo casa sem ligar para pontos, traços e acentos', () => {
  const m = findDuplicates([draft({ name: 'O.Cavaleiro_de-Prata 02.pdf', format: 'pdf' }, { series: '', number: '' })], [work({ sourceName: 'o-cavaleiro-de-prata 02.cbz', series: '', number: '' })]).get('d1');
  assert.equal(m?.type, 'format');
  assert.equal(findDuplicates([draft({ name: 'Memórias Póstumas.pdf', format: 'pdf' }, { series: '', number: '' })], [work({ sourceName: 'memorias-postumas.epub', series: '', number: '' })]).get('d1')?.type, 'format');
});

test('repetidas: obras diferentes não se confundem', () => {
  assert.equal(findDuplicates([draft({}, { number: '13' })].map((d) => ({ ...d, name: 'Tex 013.cbr' })), [work()]).size, 0);
  assert.equal(sameWork(draft({ name: 'Dom Casmurro.epub' }, { kind: 'book', series: '', number: '', title: 'Dom Casmurro', authors: ['Machado de Assis'] }),
    { kind: 'book', series: '', title: 'Dom Casmurro', authors: ['Machado de Assis'], sourceName: 'x.pdf' }), true);
  assert.equal(sameWork(draft({ name: 'Dom Casmurro.epub' }, { kind: 'book', series: '', number: '', title: 'Dom Casmurro', authors: ['Outro'] }),
    { kind: 'book', series: '', title: 'Dom Casmurro', authors: ['Machado de Assis'], sourceName: 'x.pdf' }), false);
});

test('repetidas: dentro da mesma importação (CBR + PDF da mesma HQ; dois CBR diferentes)', () => {
  const a = draft({ id: 'a', fingerprint: '1' });
  const b = draft({ id: 'b', name: 'Tex 012.pdf', format: 'pdf', fingerprint: '2' });
  const c = draft({ id: 'c', name: 'Tex 012 (outro scan).cbr', fingerprint: '3' });
  const r = findDuplicates([a, b, c], []);
  assert.equal(r.has('a'), false, 'a primeira é obra nova');
  assert.deepEqual([r.get('b').type, r.get('b').action, r.get('b').draftId], ['format', 'alternate', 'a']);
  assert.deepEqual([r.get('c').type, r.get('c').action, r.get('c').draftId], ['version', 'ask', 'a']);
  // A mesma cópia do arquivo em duas pastas
  assert.equal(findDuplicates([a, { ...a, id: 'a2', path: 'D:/a.cbr' }], []).get('a2').type, 'same');
  // ...também quando a primeira vai como outro formato de uma obra do acervo
  const pdf1 = draft({ id: 'p1', name: 'Tex 012.pdf', format: 'pdf', fingerprint: 'p' });
  const r2 = findDuplicates([pdf1, { ...pdf1, id: 'p2' }], [work()]);
  assert.equal(r2.get('p1').action, 'alternate');
  assert.deepEqual([r2.get('p2').type, r2.get('p2').draftId], ['same', 'p1']);
  // Dois PDFs diferentes para o mesmo lugar: pergunta qual deixar
  const r3 = findDuplicates([pdf1, draft({ id: 'p3', name: 'Tex 012 hq.pdf', format: 'pdf', fingerprint: 'q' })], [work()]);
  assert.deepEqual([r3.get('p3').type, r3.get('p3').action, r3.get('p3').draftId], ['version', 'ask', 'p1']);
});

test('principal: o melhor formato para ler vem antes da ordem da lista; a escolha manual vem antes dos dois', () => {
  const pdf = draft({ id: 'pdf', name: 'Tex 012.pdf', format: 'pdf', fingerprint: '1' });
  const cbz = draft({ id: 'cbz', name: 'Tex.012.cbr', format: 'cbz', fingerprint: '2' });
  // HQ: o CBZ é o principal mesmo vindo depois na lista
  let r = findDuplicates([pdf, cbz], []);
  assert.equal(r.has('cbz'), false);
  assert.deepEqual([r.get('pdf').action, r.get('pdf').draftId], ['alternate', 'cbz']);
  // Livro: EPUB antes de PDF
  const bookMeta = { kind: 'book', series: '', number: '', title: 'Iracema', authors: ['José de Alencar'] };
  const bpdf = draft({ id: 'bpdf', name: 'iracema.pdf', format: 'pdf', fingerprint: '3' }, bookMeta);
  const bepub = draft({ id: 'bepub', name: 'Iracema.epub', format: 'epub', fingerprint: '4' }, bookMeta);
  assert.equal(findDuplicates([bpdf, bepub], []).get('bpdf').draftId, 'bepub');
  // Marcado à mão: o PDF vira o principal
  r = findDuplicates([{ ...pdf, primary: true }, cbz], []);
  assert.equal(r.has('pdf'), false);
  assert.deepEqual([r.get('cbz').action, r.get('cbz').draftId], ['alternate', 'pdf']);
  // Obra do acervo: "usar este como principal" vai como formato extra que sobe de posto no envio
  const m = findDuplicates([draft({ name: 'Tex 012.pdf', format: 'pdf', resolution: 'primary' })], [work()]).get('d1');
  assert.deepEqual([m.action, m.promote], ['alternate', true]);
});

test('principal: trocar no acervo e na chegada do arquivo (promote)', async () => {
  const dir = tmp();
  const ch = fakeChannel();
  const store = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await store.load();
  const [w] = store.saveWorks([{ kind: 'comic', format: 'cbr', title: 'Tex', series: 'Tex', number: '12', pages: 100, sourceName: 'Tex.cbr', fingerprint: 'fp-cbr' }]);
  store.attachFile(w.id, { messageId: 50, size: 10, mimeType: 'application/vnd.comicbook-rar', name: 'Tex.cbr' });
  // Chega um PDF marcado para ser o principal
  store.attachFile(w.id, { messageId: 60, size: 20, mimeType: 'application/pdf', name: 'Tex.pdf' }, { slot: 'pdf', promote: true, pages: 98, sourceName: 'Tex.pdf', fingerprint: 'fp-pdf' });
  let x = store.getWork(w.id);
  assert.deepEqual([x.format, x.file.messageId, x.pages, x.fingerprint, x.sourceName], ['pdf', 60, 98, 'fp-pdf', 'Tex.pdf']);
  assert.deepEqual(x.alternates.map((a) => [a.format, a.messageId, a.pages, a.fingerprint, a.sourceName]), [['cbr', 50, 100, 'fp-cbr', 'Tex.cbr']]);
  // No acervo, volta o CBR
  x = store.makePrimary(w.id, 'cbr');
  assert.deepEqual([x.format, x.file.messageId, x.file.mimeType, x.pages], ['cbr', 50, 'application/vnd.comicbook-rar', 100]);
  assert.deepEqual(x.alternates.map((a) => [a.format, a.messageId]), [['pdf', 60]]);
  assert.equal(require('../src/main/shared/catalog').validateWork(x).ok, true);
  assert.throws(() => store.makePrimary(w.id, 'epub'), /não tem esse formato/);
});

/** Canal falso em memória (o mínimo para a fila). */
function fakeChannel() {
  return {
    catalog: null, nextId: 100, deleted: [],
    async readCatalog() { return this.catalog ? { ...this.catalog, editDate: 1 } : null; },
    async writeCatalog(data, caption, prev) { const id = prev || ++this.nextId; this.catalog = { data, messageId: id }; return id; },
    async sendFile(file, { mimeType, fileName }) { const id = ++this.nextId; return { messageId: id, size: fs.statSync(file).size, mimeType, name: fileName }; },
    async deleteMessages(ids) { this.deleted.push(...ids); },
  };
}

test('fila: outro formato entra como opção de download; arquivo trocado apaga o antigo do canal', async () => {
  const dir = tmp();
  const ch = fakeChannel();
  const store = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 10 });
  await store.load();
  const [w] = store.saveWorks([{ kind: 'comic', format: 'cbr', title: 'Tex', series: 'Tex', number: '12' }]);
  store.attachFile(w.id, { messageId: 50, size: 10, mimeType: 'application/vnd.comicbook-rar', name: 'Tex.cbr' });
  const pdf = path.join(dir, 'Tex.pdf');
  const cbr = path.join(dir, 'Tex novo.cbr');
  fs.writeFileSync(pdf, Buffer.alloc(40, 1));
  fs.writeFileSync(cbr, Buffer.alloc(80, 2));
  const queue = new UploadQueue({ dir, telegram: ch, store });
  queue.setPaused(false);
  queue.add([{ file: pdf, name: 'Tex nº 012.pdf', mimeType: 'application/pdf', workId: w.id, slot: 'pdf', pages: 30, fingerprint: 'fp-pdf', sourceName: 'Tex.pdf' }]);
  await until(() => queue.list().every((j) => j.stage === 'done'));
  let saved = store.getWork(w.id);
  assert.equal(saved.file.messageId, 50, 'o arquivo principal não muda');
  assert.equal(saved.alternates.length, 1);
  assert.deepEqual([saved.alternates[0].format, saved.alternates[0].size, saved.alternates[0].pages, saved.alternates[0].fingerprint], ['pdf', 40, 30, 'fp-pdf']);
  assert.ok(referencedMessageIds(store.catalog).has(saved.alternates[0].messageId));

  queue.add([{ file: cbr, name: 'Tex nº 012.cbr', mimeType: 'application/vnd.comicbook-rar', workId: w.id, slot: 'main', replace: true, fingerprint: 'fp-novo', sourceName: 'Tex novo.cbr' }]);
  await until(() => queue.list().every((j) => j.stage === 'done'));
  saved = store.getWork(w.id);
  assert.equal(saved.file.size, 80);
  assert.equal(saved.fingerprint, 'fp-novo');
  assert.equal(saved.sourceName, 'Tex novo.cbr');
  assert.deepEqual(ch.deleted, [50], 'o arquivo antigo sai do canal');
  assert.equal(saved.alternates.length, 1, 'o PDF continua');

  // Tirar o formato e publicar: o catálogo do canal fica sem ele e continua válido
  const pdfMsg = saved.alternates[0].messageId;
  assert.equal(store.removeAlternate(w.id, 'pdf'), pdfMsg);
  await store.publish();
  const remote = parseCatalog(ch.catalog.data);
  assert.equal(remote.warnings.length, 0);
  assert.deepEqual(remote.catalog.works[0].alternates, []);
  queue.flush();
});

test('catálogo: obra com outros formatos passa na validação; sem o campo continua valendo', () => {
  const { validateWork } = require('../src/main/shared/catalog');
  const base = { id: 'x', kind: 'comic', format: 'cbr', title: 'Tex', addedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
  assert.deepEqual(validateWork(base).work.alternates, []);
  const v = validateWork({ ...base, alternates: [{ messageId: 3, size: 9, mimeType: 'application/pdf', name: 'Tex.pdf', format: 'pdf' }] });
  assert.equal(v.ok, true);
  assert.equal(v.work.alternates[0].format, 'pdf');
  assert.equal(validateWork({ ...base, alternates: [{ messageId: 3, format: 'docx' }] }).ok, false);
});

// ── Importação direta: o que entra sozinho e o que espera uma decisão ─────

test('importação direta: só erro, repetida para escolher e quem depende delas ficam esperando', () => {
  const { autoPlan } = require('../src/main/duplicates');
  const drafts = [
    draft({ id: 'nova', name: 'Zagor 005.cbz', fingerprint: 'z1' }, { title: 'Zagor', series: 'Zagor', number: '5' }),
    draft({ id: 'igual', name: 'copia.cbr', fingerprint: 'aaa' }),                        // o mesmo arquivo do acervo
    draft({ id: 'versao', name: 'Tex 012 scan novo.cbr', fingerprint: 'ccc' }),           // outro arquivo, mesmo formato
    draft({ id: 'formato', name: 'Tex 012.pdf', format: 'pdf', fingerprint: 'ddd' }),     // outro formato de obra do acervo
    draft({ id: 'ruim', name: 'quebrado.cbz', fingerprint: '', error: 'Não foi possível ler' }),
    draft({ id: 'grande', name: 'Ken Parker 001.cbz', format: 'cbz', fingerprint: 'k1', size: 3e9 }, { title: 'Ken Parker', series: 'Ken Parker', number: '1' }),
    draft({ id: 'extra', name: 'Ken Parker 001.pdf', format: 'pdf', fingerprint: 'k2' }, { title: 'Ken Parker', series: 'Ken Parker', number: '1' }),
  ];
  const dups = findDuplicates(drafts, [work()]);
  const plan = autoPlan(drafts, dups, { blocked: (d) => (d.size > 2e9 ? 'big' : null) });
  assert.deepEqual(plan.ids, ['nova', 'igual', 'formato']);
  assert.deepEqual([...plan.pending], [['versao', 'ask'], ['ruim', 'error'], ['grande', 'big'], ['extra', 'waiting']]);
  // Depois de escolher, a repetida também vai sozinha
  drafts[2].resolution = 'replace';
  assert.ok(autoPlan(drafts, findDuplicates(drafts, [work()])).ids.includes('versao'));
});

test('importação direta: o formato melhor vira o principal só em obra criada na mesma importação', () => {
  const { preferBetterFormat } = require('../src/main/duplicates');
  const pdfWork = work({ format: 'pdf', sourceName: 'Tex 012.pdf', file: { messageId: 10, size: 1, name: 'Tex nº 012.pdf' } });
  const d = draft({ format: 'cbz', name: 'Tex 012.cbz' });
  let dups = findDuplicates([d], [pdfWork]);
  assert.equal(dups.get('d1').action, 'alternate');
  assert.equal(preferBetterFormat([d], dups, [pdfWork], new Set()), false, 'obra antiga do acervo não muda sozinha');
  assert.equal(preferBetterFormat([d], dups, [pdfWork], new Set(['w1'])), true);
  dups = findDuplicates([d], [pdfWork]);
  assert.deepEqual([dups.get('d1').action, dups.get('d1').promote], ['alternate', true]);
  // O contrário (PDF chegando depois do CBZ) fica como formato extra
  const d2 = draft({ id: 'd2', format: 'pdf', name: 'Tex 012.pdf' });
  const cbz = work({ format: 'cbz', sourceName: 'Tex 012.cbz' });
  assert.equal(preferBetterFormat([d2], findDuplicates([d2], [cbz]), [cbz], new Set(['w1'])), false);
});

test('repetidas: ISBN de enfeite (zeros, sequência) não junta livros diferentes; ISBN de verdade continua juntando', () => {
  const { realIsbn } = require('../src/main/duplicates');
  assert.equal(realIsbn('0000000000000'), '');
  assert.equal(realIsbn('1234567891234'), '');
  assert.equal(realIsbn('978-85-359-2002-4'), '9788535920024');
  assert.equal(realIsbn('85-359-0277-5'), '8535902775');
  const book = (extra) => work({ kind: 'book', format: 'epub', series: '', number: '', title: '10 Maneiras de ser bom em conversar', authors: ['James Fries'], sourceName: '10 Maneiras de ser bom em conversar - James Fries.epub', ...extra });
  const novo = (isbn) => draft({ name: 'Branding - Marcos Hiller.epub', format: 'epub' }, { kind: 'book', series: '', number: '', title: 'Branding', authors: ['Marcos Hiller'], isbn });
  // O caso real: o livro do acervo e os novos, todos com "0000000000000" nos dados do arquivo
  assert.equal(findDuplicates([novo('0000000000000')], [book({ isbn: '0000000000000' })]).get('d1'), undefined);
  assert.equal(sameWork(novo('1234567891234'), book({ isbn: '1234567891234' })), false);
  // Dois arquivos novos com o mesmo enfeite também não são a mesma obra
  const a = novo('0000000000000');
  const b = { ...draft({ id: 'd2', name: 'O poder da mente - Romulo.epub', format: 'epub', fingerprint: 'ccc' }, { kind: 'book', series: '', number: '', title: 'O poder da mente', authors: ['Rômulo B Rodrigues'], isbn: '0000000000000' }) };
  assert.equal(findDuplicates([a, b], []).size, 0);
  // ISBN de verdade igual: é a mesma obra, mesmo com outro título no arquivo
  assert.equal(findDuplicates([novo('978-85-359-2002-4')], [book({ isbn: '9788535920024' })]).get('d1').type, 'version');
});

// ── Repetidas dentro do acervo ───────────────────────────────────────────

test('acervo: obras repetidas são agrupadas pelas regras da importação, e "são obras diferentes" desfaz o grupo', () => {
  const { repeatedGroups, distinctPatch } = require('../src/main/duplicates');
  const book = (id, title, author, extra = {}) => ({ id, kind: 'book', format: 'epub', title, series: '', number: '', volume: null, isbn: '', authors: [author], sourceName: `${id}.epub`, fingerprint: `fp-${id}`, alternates: [], ...extra });
  const works = [
    book('c1', 'Coraline', 'Neil Gaiman'),
    work({ id: 't12', fingerprint: 'fp-t12' }),
    book('f1', 'Frankenstein', 'Mary Shelley'),
    book('c2', 'CORALINE', 'Neil Gaiman'),
    work({ id: 't12b', sourceName: 'Tex - 12 (scan novo).cbr', fingerprint: 'fp-t12b' }),
    work({ id: 't13', number: '13', sourceName: 'Tex 013.cbr', fingerprint: 'fp-t13' }),
    book('a1', 'A Sociedade do Anel', 'J. R. R. Tolkien', { series: 'O Senhor dos Anéis', number: '1' }),
    book('a2', 'As Duas Torres', 'J. R. R. Tolkien', { series: 'O Senhor dos Anéis', number: '1' }),
    book('a3', 'O Retorno do Rei', 'J. R. R. Tolkien', { series: 'O Senhor dos Anéis', number: '1' }),
    book('x1', 'Um livro', 'Alguém', { fingerprint: 'igual' }),
    book('x2', 'Outro título', 'Outra pessoa', { fingerprint: 'fp-x2', alternates: [{ format: 'pdf', fingerprint: 'igual' }] }),
    book('i1', 'A Arte da Não Conformidade', 'Chris Guillebeau', { isbn: '978-85-359-2002-4' }),
    book('i2', 'O poder dos inquietos', 'Chris Guillebeau', { isbn: '9788535920024' }),
  ];
  const groups = repeatedGroups(works);
  assert.deepEqual(groups, [
    { ids: ['c1', 'c2'], rules: ['book'] },
    { ids: ['t12', 't12b'], rules: ['sn'] },
    { ids: ['a1', 'a2', 'a3'], rules: ['sn'] },
    { ids: ['x1', 'x2'], rules: ['print'] },
    { ids: ['i1', 'i2'], rules: ['isbn'] },
  ], 'na ordem do catálogo; Frankenstein e o Tex 13 não entram');
  assert.deepEqual(repeatedGroups([]), []);
  assert.deepEqual(repeatedGroups(null), []);

  // "São obras diferentes" nos três do Senhor dos Anéis: cada um guarda os outros dois
  const patch = distinctPatch(works, ['a1', 'a2', 'a3', 'nao-existe']);
  assert.deepEqual([...patch], [['a1', ['a2', 'a3']], ['a2', ['a1', 'a3']], ['a3', ['a1', 'a2']]]);
  const after = works.map((w) => (patch.has(w.id) ? { ...w, distinctFrom: patch.get(w.id) } : w));
  assert.deepEqual(repeatedGroups(after).map((g) => g.ids), [['c1', 'c2'], ['t12', 't12b'], ['x1', 'x2'], ['i1', 'i2']]);
  assert.equal(distinctPatch(after, ['a1', 'a2', 'a3']).size, 0, 'de novo, nada muda');
  assert.equal(distinctPatch(after, ['a1']).size, 0, 'uma obra só não é um grupo');

  // Chega uma quarta obra com a mesma série e número: é apontada com as três, que continuam separadas entre si
  const more = [...after, book('a4', 'A Sociedade do Anel', 'J. R. R. Tolkien', { series: 'O Senhor dos Anéis', number: '1' })];
  assert.deepEqual(repeatedGroups(more).find((g) => g.ids.includes('a4')), { ids: ['a1', 'a2', 'a3', 'a4'], rules: ['sn'] });
  // Dizer que só duas são diferentes: o grupo de três fica com as que ainda parecem a mesma
  const two = distinctPatch(works, ['a1', 'a2']);
  assert.deepEqual(repeatedGroups(works.map((w) => (two.has(w.id) ? { ...w, distinctFrom: two.get(w.id) } : w))).find((g) => g.ids.includes('a3')).ids, ['a1', 'a2', 'a3'], 'a terceira ainda liga as duas');
  // Códigos de obras que saíram do acervo não ficam guardados
  const gone = distinctPatch([{ ...works[0], distinctFrom: ['apagada'] }, works[3]], ['c1', 'c2']);
  assert.deepEqual(gone.get('c1'), ['c2']);
});

test('acervo: "são obras diferentes" fica guardado no catálogo e vale depois de reabrir', async () => {
  const { repeatedGroups } = require('../src/main/duplicates');
  const dir = tmp();
  const ch = fakeChannel();
  const store = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await store.load();
  const [a, b, c] = store.saveWorks([
    { kind: 'book', format: 'epub', title: 'A Sociedade do Anel', series: 'O Senhor dos Anéis', number: '1', authors: ['J. R. R. Tolkien'] },
    { kind: 'book', format: 'epub', title: 'As Duas Torres', series: 'O Senhor dos Anéis', number: '1', authors: ['J. R. R. Tolkien'] },
    { kind: 'book', format: 'epub', title: 'Coraline', authors: ['Neil Gaiman'] },
  ]);
  assert.deepEqual(store.getWork(a.id).distinctFrom, [], 'obra nova: nada guardado');
  assert.deepEqual(repeatedGroups(store.catalog.works).map((g) => g.ids), [[a.id, b.id]]);
  const changed = store.markDistinct([a.id, b.id]);
  assert.deepEqual(changed.map((w) => [w.id, w.distinctFrom]), [[a.id, [b.id]], [b.id, [a.id]]]);
  assert.deepEqual(repeatedGroups(store.catalog.works), []);
  assert.deepEqual(store.markDistinct([a.id, b.id]), [], 'de novo, nada muda');
  assert.deepEqual(store.markDistinct([c.id]), []);
  // Editar a ficha não apaga a escolha
  store.updateWork(a.id, { year: 1954 }, { source: 'manual' });
  assert.deepEqual(store.getWork(a.id).distinctFrom, [b.id]);
  // Reabrindo o Admin
  await store.flush?.();
  const again = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await again.load();
  assert.deepEqual(again.getWork(b.id).distinctFrom, [a.id]);
  assert.deepEqual(repeatedGroups(again.catalog.works), []);
});

test('parece uma obra do acervo (o reconhecimento do selo "No acervo"): nunca entra sozinho, nem como formato extra; espera a escolha', () => {
  const { autoPlan } = require('../src/main/duplicates');
  const { indexWorks, fileProbe, findOwnedFile } = require('../src/main/downloads/owned');
  // O acervo: um livro em EPUB e uma HQ de edição única em CBZ (sem série nem número)
  const works = [
    { id: 'hobbit', kind: 'book', format: 'epub', title: 'O Hobbit', authors: ['J. R. R. Tolkien'], sourceName: 'O Hobbit - Tolkien (Z-Library).epub', fingerprint: 'h1', file: { messageId: 1, size: 900000, name: 'O Hobbit.epub' }, alternates: [] },
    { id: 'ogiva', kind: 'comic', format: 'cbz', title: 'Ogiva - Bruno Zago e Guilherme Petreca', sourceName: 'Ogiva - Bruno Zago e Guilherme Petreca.cbz', fingerprint: 'o1', file: { messageId: 2, size: 186000000, name: 'Ogiva.cbz' }, alternates: [] },
  ];
  const idx = indexWorks(works);
  const looksLike = (d) => findOwnedFile(fileProbe(d.name), idx, { comic: ['cbz', 'cbr', 'cb7', 'cbt'].includes(d.format) })?.id || null;
  const drafts = [
    // O mesmo livro em outro arquivo, com outro nome: as regras exatas não acham (o autor lido do nome é outro texto)
    draft({ id: 'pdf', name: 'J. R. R. Tolkien - O Hobbit.pdf', format: 'pdf', fingerprint: 'x1' }, { kind: 'book', title: 'J. R. R. Tolkien - O Hobbit', series: '', number: '', authors: [] }),
    draft({ id: 'epub', name: 'O Hobbit - Tolkien (outra edição).epub', format: 'epub', fingerprint: 'x2' }, { kind: 'book', title: 'O Hobbit - Tolkien', series: '', number: '', authors: [] }),
    // Um livro que não está no acervo, e uma HQ com nome que só lembra um livro
    draft({ id: 'novo', name: 'Isaac Asimov - Fundação.epub', format: 'epub', fingerprint: 'x3' }, { kind: 'book', title: 'Fundação', series: '', number: '', authors: ['Isaac Asimov'] }),
    draft({ id: 'hq', name: 'O Hobbit.cbr', format: 'cbr', fingerprint: 'x4' }, { kind: 'comic', title: 'O Hobbit', series: '', number: '' }),
  ];
  // Sem o reconhecimento, todos entrariam como obras novas (o livro viraria duas obras)
  assert.equal(findDuplicates(drafts, works).size, 0);

  const dups = findDuplicates(drafts, works, null, { looksLike });
  assert.deepEqual([...dups.keys()].sort(), ['epub', 'pdf']);
  const pdf = dups.get('pdf');
  assert.deepEqual([pdf.type, pdf.workId, pdf.loose, pdf.action, pdf.existing.format], ['format', 'hobbit', true, 'ask', 'epub'], 'outro formato: em vez de entrar sozinho como formato extra, pergunta');
  const epub = dups.get('epub');
  assert.deepEqual([epub.type, epub.workId, epub.loose, epub.action], ['version', 'hobbit', true, 'ask'], 'mesmo formato: a escolha de qual fica, como qualquer versão');
  const plan = autoPlan(drafts, dups);
  assert.deepEqual(plan.ids, ['novo', 'hq'], 'só entra sozinho o que não parece nada do acervo; a HQ não é comparada com o livro');
  assert.deepEqual([...plan.pending], [['pdf', 'ask'], ['epub', 'ask']]);

  // As escolhas: é a mesma (formato extra, ou fica o novo) ou é outra obra
  drafts[0].resolution = 'alternate';
  drafts[1].resolution = 'new';
  const after = findDuplicates(drafts, works, null, { looksLike });
  assert.deepEqual([after.get('pdf').action, after.get('epub').action], ['alternate', 'new']);
  assert.deepEqual(autoPlan(drafts, after).ids, ['pdf', 'epub', 'novo', 'hq']);

  // Quando as regras exatas reconhecem, elas valem (e o formato extra continua entrando sozinho)
  const exact = findDuplicates([draft({ id: 'e', name: 'Ogiva - Bruno Zago e Guilherme Petreca.pdf', format: 'pdf', fingerprint: 'x5' }, { kind: 'comic', title: 'Ogiva', series: '', number: '' })], works, null, { looksLike: () => { throw new Error('não era para perguntar'); } }).get('e');
  assert.deepEqual([exact.type, exact.workId, exact.loose, exact.action], ['format', 'ogiva', undefined, 'alternate']);
});
