const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CatalogStore } = require('../src/main/catalog-store');
const { UploadQueue, uploadLimit } = require('../src/main/upload-queue');
const { parseCatalog, serializeCatalog } = require('../src/main/shared/catalog');
const { messagesToDelete, asCourse, deleteInBatches } = require('../src/main/channel-cleanup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pergamus-admin-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('tempo esgotado'); await wait(10); } };

/** Canal falso em memória: catálogo + mensagens. */
function fakeChannel() {
  return {
    catalog: null, // { data, messageId }
    writes: 0,
    failWrite: false,
    nextId: 100,
    sent: [],
    files: [],
    deleted: [],
    async readCatalog() { return this.catalog ? { ...this.catalog, editDate: 1 } : null; },
    async writeCatalog(data, caption, prev) {
      if (this.failWrite) throw new Error('getaddrinfo ENOTFOUND');
      this.writes++;
      const id = prev || ++this.nextId;
      this.catalog = { data, messageId: id, caption };
      return id;
    },
    async sendVideo(file, { onProgress, signal }) {
      for (let i = 1; i <= 4; i++) { if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); await wait(5); onProgress?.({ fraction: i / 4 }); }
      const id = ++this.nextId;
      this.sent.push(id);
      return { messageId: id, size: fs.statSync(file).size, mimeType: 'video/mp4', width: 640, height: 480 };
    },
    async sendFile(file, { fileName, mimeType, onProgress, signal }) {
      for (let i = 1; i <= 3; i++) { if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); await wait(5); onProgress?.({ fraction: i / 3 }); }
      const id = ++this.nextId;
      this.files.push({ id, file, fileName, mimeType, bytes: fs.readFileSync(file) });
      return { messageId: id, size: fs.statSync(file).size, mimeType, name: fileName };
    },
    docs: [],
    async sendDocument(buf, name, caption) { const id = ++this.nextId; this.docs.push({ id, name, caption }); return { messageId: id }; },
    async deleteMessages(ids) { this.deleted.push(...ids); },
  };
}

const remote = (ch) => parseCatalog(ch.catalog.data).catalog;
const newCourse = (title = 'Curso', items = [{ id: 'i1', kind: 'video' }]) => ({
  title, modules: [{ id: 'm1', title: 'Módulo', lessons: [{ id: 'l1', title: 'Aula 1', items }] }],
});

test('catálogo: canal vazio, primeiro curso publica a revisão 1 (compactado)', async () => {
  const ch = fakeChannel();
  const s = new CatalogStore({ dir: tmp(), telegram: ch, getChannelId: () => '1', publishDelayMs: 10 });
  assert.equal((await s.load()).state, 'empty');
  s.saveCourse(newCourse('Pão Caseiro'));
  assert.equal(s.publicStatus().dirty, true);
  await wait(40);
  await s.publishing;
  assert.equal(ch.catalog.data[0], 0x1f, 'gzip');
  const r = remote(ch);
  assert.equal(r.revision, 1);
  assert.equal(r.courses[0].title, 'Pão Caseiro');
  assert.match(ch.catalog.caption, /1 curso, 1 aula/);
  assert.equal(s.publicStatus().state, 'synced');
});

test('catálogo: validação recusa curso sem título sem gravar nada', async () => {
  const s = new CatalogStore({ dir: tmp(), telegram: fakeChannel(), getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  assert.throws(() => s.saveCourse(newCourse('')), /título/);
  assert.equal(s.catalog.courses.length, 0);
});

test('catálogo: dados do curso, edição de estrutura e arquivo ligado ao item', async () => {
  const s = new CatalogStore({ dir: tmp(), telegram: fakeChannel(), getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  const c = s.saveCourse(newCourse());
  s.updateCourse(c.id, { author: 'Ana', modules: [], hacker: 1 });
  assert.equal(s.getCourse(c.id).author, 'Ana');
  assert.equal(s.getCourse(c.id).modules.length, 1, 'updateCourse não mexe nas aulas');
  s.editCourse(c.id, (copy) => { copy.modules[0].lessons[0].title = 'Primeira'; });
  assert.equal(s.getCourse(c.id).modules[0].lessons[0].title, 'Primeira');
  assert.throws(() => s.editCourse(c.id, (copy) => { copy.title = ''; }), /título/, 'edição inválida não grava');
  const target = { courseId: c.id, lessonId: 'l1', itemId: 'i1' };
  assert.equal(s.attachFile(target, { messageId: 7, size: 10, mimeType: 'video/mp4', name: 'a.mp4' }, { durationSec: 61.6 }), true);
  const it = s.getCourse(c.id).modules[0].lessons[0].items[0];
  assert.equal(it.file.messageId, 7);
  assert.equal(it.durationSec, 62);
  assert.equal(s.attachFile({ ...target, itemId: 'nao' }, { messageId: 8 }), false);
  s.removeCourse(c.id);
  assert.equal(s.getCourse(c.id), null);
});

test('catálogo: outro computador publicou → conflito, e as duas saídas funcionam', async () => {
  const ch = fakeChannel();
  const s = new CatalogStore({ dir: tmp(), telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  const mine = s.saveCourse(newCourse('Meu'));
  ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision: 5, updatedAt: new Date().toISOString(), courses: [] }), messageId: 7 };
  const st = await s.publish();
  assert.equal(st.state, 'conflict');
  assert.throws(() => s.saveCourse(newCourse('x')), /conflito/);
  s.resolveConflict('local');
  await s.publish();
  assert.equal(remote(ch).revision, 6);
  assert.equal(remote(ch).courses[0].id, mine.id);
  ch.catalog = { data: serializeCatalog({ schemaVersion: 1, revision: 9, updatedAt: new Date().toISOString(), courses: [] }), messageId: 7 };
  s.saveCourse(newCourse('Outro'));
  await s.publish();
  s.resolveConflict('remote');
  assert.equal(s.catalog.courses.length, 0);
});

test('catálogo: sem internet guarda local e publica ao reabrir', async () => {
  const ch = fakeChannel();
  const dir = tmp();
  const s = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await s.load();
  s.saveCourse(newCourse('Offline'));
  ch.failWrite = true;
  const st = await s.publish();
  assert.equal(st.state, 'error');
  assert.match(st.error, /internet/);
  clearTimeout(s.timer);
  ch.failWrite = false;
  const s2 = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 5 });
  await s2.load();
  await wait(30);
  await s2.publishing;
  assert.equal(remote(ch).courses[0].title, 'Offline');
});

test('limpeza do canal: apaga o que só o curso removido usava', async () => {
  const keep = { id: 'k', cover: null, modules: [{ id: 'm', lessons: [{ id: 'l', items: [{ id: 'i', kind: 'video', file: { messageId: 20 }, subtitles: [] }] }] }] };
  const gone = { id: 'g', cover: { messageId: 1 }, modules: [{ id: 'm', lessons: [{ id: 'l2', items: [{ id: 'a', kind: 'video', file: { messageId: 10 }, subtitles: [{ messageId: 11 }] }, { id: 'b', kind: 'pdf', file: { messageId: 20 } }, { id: 'c', kind: 'text', file: null }] }] }] };
  const r = messagesToDelete([gone], { courses: [keep] });
  assert.deepEqual(r.ids.sort((a, b) => a - b), [1, 10, 11]);
  assert.equal(r.kept, 1);
  assert.deepEqual([...messagesToDelete([asCourse({ items: [{ id: 'z', file: { messageId: 5 }, subtitles: [] }] })], { courses: [] }).ids], [5]);
  const ch = fakeChannel();
  const out = await deleteInBatches(ch, Array.from({ length: 250 }, (_, i) => i + 1));
  assert.equal(out.deleted, 250);
});

// ── Fila ─────────────────────────────────────────────────────────────────

function fakeMedia({ plan = 'ok', slow = 0, convertedSize = null, subtitle = false, oversize = null } = {}) {
  const info = { formats: ['mov', 'mp4'], durationSec: 120, streams: [], videos: [{ index: 0, codec: 'h264', width: 640, height: 480 }], audios: [{ index: 1, codec: 'aac', channels: 2, lang: 'por' }], subtitles: [], valid: true };
  return {
    normalizeChoice: (c) => c,
    pdfPageCount: () => 3,
    async analyzeFile(file) { return { path: file, name: path.basename(file), info, audios: info.audios, subtitles: [], externals: [], isMp4: true, faststart: true, durationSec: 120 }; },
    defaultChoice() { return { audios: [1], subtitles: subtitle ? [{ source: 'external', path: 'x.srt' }] : [], burn: null, notes: [] }; },
    buildPlan(_i, _a, choice, settings) {
      const fit = settings.forceFit ? { videoKbps: 500, height: 360 } : null;
      return {
        mode: fit ? 'transcode' : plan, modeText: 'teste', fit, oversize: settings.forceFit ? { action: 'fit', text: 'ajustado' } : oversize,
        video: { action: 'copy', from: 'a', to: 'b' }, audio: { action: 'copy', from: 'a', to: 'b' }, subtitle: { action: 'none', from: '', to: '' },
        audios: [{ index: 1, lang: 'por', label: 'Português', title: '', primary: true }],
        subtitles: (choice.subtitles || []).map(() => ({ action: 'soft', lang: 'por', label: 'Português' })), burn: null,
        out: { width: 640, height: 480 }, estimateBytes: 1000,
      };
    },
    async prepareSubtitles(_in, p, workDir) {
      fs.mkdirSync(workDir, { recursive: true });
      return { vtts: p.subtitles.map((s, i) => { const file = path.join(workDir, `l${i}.vtt`); fs.writeFileSync(file, 'WEBVTT\n'); return { file, lang: s.lang, label: s.label }; }) };
    },
    convertCalls: 0,
    async convert(input, output, p, { onProgress, signal, maxBytes }) {
      this.convertCalls++;
      for (let i = 1; i <= 5; i++) { if (signal.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }); await wait(slow || 5); onProgress({ fraction: i / 5, speed: 2 }); }
      if (convertedSize && maxBytes && !p.fit && convertedSize > maxBytes) throw Object.assign(new Error('TOO_BIG'), { tooBig: convertedSize });
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(input, output);
      return output;
    },
    async thumbnail() { return null; },
  };
}

async function setup(opts, { settings = {} } = {}) {
  const dir = tmp();
  const ch = fakeChannel();
  const store = new CatalogStore({ dir, telegram: ch, getChannelId: () => '1', publishDelayMs: 1e6 });
  await store.load();
  const video = path.join(dir, 'aula.ts');
  fs.writeFileSync(video, Buffer.alloc(2048));
  const mediaImpl = fakeMedia(opts);
  const q = new UploadQueue({ dir, telegram: ch, store, captionFor: () => '📚 Curso — Aula', isPremium: () => false, getSettings: () => settings, mediaImpl });
  const course = store.saveCourse(newCourse('Curso', [{ id: 'v', kind: 'video' }, { id: 'p', kind: 'pdf' }, { id: 'z', kind: 'file' }]));
  const target = (itemId) => ({ courseId: course.id, lessonId: 'l1', itemId });
  const itemOf = (id) => store.getCourse(course.id).modules[0].lessons[0].items.find((i) => i.id === id);
  return { dir, ch, store, q, video, mediaImpl, course, target, itemOf };
}

test('fila: vídeo é convertido, enviado e ligado ao item da aula', async () => {
  const { ch, q, video, target, itemOf } = await setup({ plan: 'transcode' });
  const stages = new Set();
  q.on('job', (j) => stages.add(j.stage));
  q.setPaused(false);
  const [job] = q.add([{ kind: 'video', file: video, target: target('v') }]);
  await until(() => job.stage === 'done');
  assert.deepEqual([...stages], ['waiting', 'analyzing', 'converting', 'uploading', 'done']);
  const it = itemOf('v');
  assert.equal(it.file.messageId, ch.sent[0]);
  assert.equal(it.file.name, 'aula.mp4');
  assert.equal(it.durationSec, 120);
});

test('fila: PDF vai como documento, com o tipo certo e as páginas', async () => {
  const { ch, q, dir, target, itemOf } = await setup();
  const pdf = path.join(dir, 'Apostila.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 teste');
  q.setPaused(false);
  const [job] = q.add([{ kind: 'file', file: pdf, target: target('p') }]);
  await until(() => job.stage === 'done');
  assert.equal(ch.files[0].mimeType, 'application/pdf');
  assert.deepEqual(itemOf('p').file, { messageId: ch.files[0].id, size: 14, mimeType: 'application/pdf', name: 'Apostila.pdf' });
  assert.equal(itemOf('p').pages, 3);
});

test('fila: pasta de código é compactada em .zip antes de enviar', async () => {
  const { ch, q, dir, target, itemOf } = await setup();
  const proj = path.join(dir, 'Projeto final');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'main.py'), 'print(1)');
  fs.writeFileSync(path.join(proj, 'src', 'util.py'), 'x = 1');
  const stages = new Set();
  q.on('job', (j) => stages.add(j.stage));
  q.setPaused(false);
  const [job] = q.add([{ kind: 'bundle', file: proj, size: 0, target: target('z') }]);
  await until(() => ['done', 'error'].includes(job.stage));
  assert.equal(job.stage, 'done', job.error);
  assert.ok(stages.has('packing'));
  assert.equal(ch.files[0].fileName, 'Projeto final.zip');
  assert.equal(ch.files[0].bytes.readUInt32LE(0), 0x04034b50, 'é um zip');
  assert.equal(itemOf('z').file.mimeType, 'application/zip');
});

test('fila: cancelar no meio da conversão não envia nada', async () => {
  const { ch, q, video, target, itemOf } = await setup({ plan: 'transcode', slow: 40 });
  q.setPaused(false);
  const [job] = q.add([{ kind: 'video', file: video, target: target('v') }]);
  await until(() => job.stage === 'converting');
  q.cancel(job.id);
  await until(() => job.stage === 'canceled');
  await wait(50);
  assert.equal(ch.sent.length, 0);
  assert.equal(itemOf('v').file, null);
});

test('fila: arquivo sumiu → erro claro; a fila segue com o próximo; retomar funciona', async () => {
  const { q, video, target } = await setup();
  q.setPaused(false);
  const [a, b] = q.add([{ kind: 'video', file: video, target: target('v') }, { kind: 'video', file: video, target: target('v') }]);
  fs.renameSync(video, `${video}.movido`);
  await until(() => a.stage === 'error' && b.stage === 'error');
  assert.match(a.error, /não existe mais|não encontrado/);
  fs.renameSync(`${video}.movido`, video);
  q.retry(a.id);
  await until(() => a.stage === 'done');
});

test('fila: aula removida no meio → envia, mas avisa que não ligou', async () => {
  const { q, video, target, store, course } = await setup({ plan: 'transcode', slow: 20 });
  q.setPaused(false);
  const [job] = q.add([{ kind: 'video', file: video, target: target('v') }]);
  await until(() => job.stage === 'converting');
  store.removeCourse(course.id);
  await until(() => job.stage === 'done');
  assert.match(job.detail, /removida/);
});

test('fila: o que estava no meio ao fechar volta como interrompido', async () => {
  const { dir, store, video, ch } = await setup();
  fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify([{ id: 'x', kind: 'video', file: video, name: 'aula.ts', size: 1, target: { courseId: 'c' }, stage: 'packing', percent: 40 }]));
  const q = new UploadQueue({ dir, telegram: ch, store, captionFor: () => '', mediaImpl: fakeMedia() });
  assert.equal(q.list()[0].stage, 'interrupted');
});

test('fila: legenda separada é enviada e ligada ao vídeo', async () => {
  const { ch, q, video, target, itemOf } = await setup({ subtitle: true });
  q.setPaused(false);
  const [job] = q.add([{ kind: 'video', file: video, target: target('v') }]);
  await until(() => job.stage === 'done');
  assert.equal(ch.docs.length, 1);
  assert.deepEqual(itemOf('v').subtitles, [{ messageId: ch.docs[0].id, lang: 'por', label: 'Português' }]);
});

test('fila: arquivo (não vídeo) acima do limite do Telegram → erro explicado', async () => {
  const { q, dir, target } = await setup();
  const big = path.join(dir, 'grande.zip');
  const fd = fs.openSync(big, 'w');
  fs.ftruncateSync(fd, uploadLimit(false) + 10);
  fs.closeSync(fd);
  q.setPaused(false);
  const [job] = q.add([{ kind: 'file', file: big, target: target('z') }]);
  await until(() => job.stage === 'error');
  assert.match(job.error, /acima do limite/);
  fs.rmSync(big, { force: true });
});

test('fila: vídeo grande demais refaz sozinho numa taxa que cabe', async () => {
  const { q, video, target, mediaImpl } = await setup({ plan: 'transcode', convertedSize: 3 * 1024 ** 3 }, { settings: { oversize: 'fit' } });
  q.setPaused(false);
  const [job] = q.add([{ kind: 'video', file: video, target: target('v') }]);
  await until(() => ['done', 'error'].includes(job.stage));
  assert.equal(job.stage, 'done', job.error);
  assert.equal(mediaImpl.convertCalls, 2);
});
