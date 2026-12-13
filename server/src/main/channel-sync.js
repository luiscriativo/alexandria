// O acervo do HD × o canal do Telegram.
//
// Uma obra do HD e uma obra do canal são "a mesma" quando têm o mesmo código. É assim que as
// duas pontas se ligam, sem tabela à parte: o que o servidor envia vai com o código da obra do
// HD; o que ele traz do canal (ou reconhece na importação) entra no HD com o código do canal.
//
// Nada vai para o Telegram sozinho. A situação de cada obra do HD:
//   local          só no HD                      → "Enviar ao Telegram"
//   sending        arquivo na fila ou subindo
//   failed         o envio falhou                → tentar de novo
//   synced         igual nos dois lugares
//   changed-here   mudou aqui depois do envio    → "Atualizar no Telegram"
//   changed-there  mudou no canal (pelo Admin)   → "Usar os dados do canal"
//   changed-both   mudou nos dois                → você escolhe o lado
// E as obras que só existem no canal podem ser trazidas para o HD.
//
// Para saber QUEM mudou, fica guardado como estavam os dados dos dois lados na última vez que
// ficaram iguais (um arquivo pequeno nas configurações). Sem esse registro a obra diferente
// aparece como "mudou nos dois" e você escolhe.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const importer = require('./shared/importer');
const wm = require('./shared/work-meta');
const { readRange } = require('./shared/range-reader');
const { MIME } = require('./shared/formats');
const { displayTitle, referencedMessageIds } = require('./shared/catalog-view');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, userError, isCancel } = require('./shared/errors');
const { formatBytes } = require('./shared/format');
const { safeSegment } = require('./library-paths');

/** Os dados da obra que os dois lados compartilham (o arquivo e a capa são tratados à parte). */
const META = ['kind', 'title', 'originalTitle', 'series', 'number', 'volume', 'authors', 'artists', 'translators', 'publisher', 'year', 'month', 'language', 'isbn', 'category', 'tags', 'description', 'rtl', 'links'];
const blank = (v) => v == null || v === '' || v === false || (Array.isArray(v) && !v.length);
const metaOf = (w) => Object.fromEntries(META.filter((k) => k in w).map((k) => [k, w[k]]));
/** Impressão dos dados: vazio, null e lista vazia contam como a mesma coisa. */
const metaKey = (w) => JSON.stringify(META.map((k) => (blank(w[k]) ? null : w[k])));
const coverKey = (w) => (w.local?.cover ? w.local.coverAt || 'capa' : '');
const FINAL = new Set(['done', 'canceled']);
const abortErr = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });

class ChannelSync extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./channel').Channel} o.channel
   * @param {import('./library-store').LibraryStore} o.store
   * @param {import('./library-volume').LibraryVolume} o.library
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ channel, store, library, log = () => {} }) {
    super();
    this.channel = channel;
    this.catalog = channel.catalog;
    this.queue = channel.queue;
    this.telegram = channel.telegram;
    this.store = store;
    this.library = library;
    this.log = log;
    this.records = null;       // { [obra]: { meta, remoteMeta, cover, remoteCover, at } }
    this.recordsFor = null;
    this.preparing = new Set(); // obras cuja capa e ficha estão indo para o canal (antes da fila)
    this.errors = new Map();    // obra → por que o último pedido falhou
    this.chain = Promise.resolve();
    this.bringing = null;       // { ids, done, total, current: { id, title, percent }, failed, ac }
    this.timer = null;
    this.saveTimer = null;
    const touch = () => this.touch();
    this.catalog.on('catalog', touch);
    this.catalog.on('status', touch);
    this.queue.on('changed', touch);
    this.queue.on('done', (job) => { if (job.target?.workId) this.errors.delete(job.target.workId); });
    this.queue.on('failed', (job) => this.emit('toast', 'error', `O envio de "${job.label}" ao Telegram falhou: ${job.error}`));
    this.store.on('catalog', touch);
    channel.on('status', touch);
    channel.on('ready', touch);
    channel.on('changed', touch);
  }

  /** Algo mudou: avisa a interface (junta vários avisos seguidos num só). */
  touch() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emit('changed'); }, 250);
    this.timer.unref?.();
  }

  // ── Registro de como os dois lados estavam quando ficaram iguais ─────────

  _recordsFile() {
    const lib = String(this.store.libraryId || '').slice(0, 8);
    const ch = String(this.channel.settings.get('channelId') || '').replace(/[^\d-]/g, '');
    return lib && ch ? path.join(this.channel.dir, `sinc-${lib}-${ch}.json`) : null;
  }

  _records() {
    const file = this._recordsFile();
    if (this.recordsFor !== file) {
      this._flushRecords();
      this.recordsFor = file;
      this.records = file ? readJson(file, {}) : {};
    }
    return this.records;
  }

  _flushRecords() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.recordsFor && this.records) { try { writeJsonAtomic(this.recordsFor, this.records); } catch (err) { this.log(`telegram: registro de envio não gravado: ${friendlyError(err)}`); } }
  }

  /** Os dois lados estão iguais agora (acabou de enviar, atualizar, trazer ou ligar). */
  _record(local, remote) {
    if (!local || !remote) return;
    this._records()[local.id] = { meta: metaKey(local), remoteMeta: metaKey(remote), cover: coverKey(local), remoteCover: remote.cover?.messageId || 0, at: new Date().toISOString() };
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._flushRecords(), 300);
    this.saveTimer.unref?.();
  }

  // ── Situação ─────────────────────────────────────────────────────────────

  _jobsByWork() {
    const map = new Map();
    for (const j of this.queue.list()) {
      const id = j.target?.workId;
      if (!id || FINAL.has(j.stage)) continue;
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(j);
    }
    return map;
  }

  _state(w, r, jobs) {
    if (this.preparing.has(w.id)) return { state: 'sending', detail: 'Enviando a capa e a ficha…', percent: 0 };
    if (!r) return this.errors.has(w.id) ? { state: 'local', error: this.errors.get(w.id) } : { state: 'local' };
    const list = jobs.get(w.id) || [];
    const bad = list.find((j) => ['error', 'interrupted'].includes(j.stage));
    const live = list.find((j) => !['error', 'interrupted'].includes(j.stage));
    if (live) return { state: 'sending', detail: live.stage === 'waiting' ? 'Na fila de envio' : live.detail || 'Enviando…', percent: live.percent || 0, jobId: live.id, pauseUntil: live.pauseUntil > Date.now() ? live.pauseUntil : 0 };
    if (bad) return { state: 'failed', error: bad.error || bad.detail || 'O envio foi interrompido.', jobId: bad.id };
    if (!r.file) return { state: 'failed', error: 'O arquivo desta obra não chegou ao canal.' };
    const rec = this._records()[w.id];
    const lk = metaKey(w);
    const rk = metaKey(r);
    const what = [];
    // O arquivo principal foi trocado aqui, ou ganhou um formato que o canal não tem
    const have = new Set([r.format, ...(r.alternates || []).map((a) => a.format)]);
    const fileHere = (!!w.fingerprint && !!r.fingerprint && w.fingerprint !== r.fingerprint && w.format === r.format) || (w.local?.alternates || []).some((a) => !have.has(a.format));
    const coverHere = rec ? coverKey(w) !== rec.cover : !r.cover && !!w.local?.cover;
    const coverThere = rec ? (r.cover?.messageId || 0) !== rec.remoteCover : false;
    const metaSame = lk === rk || (rec && lk === rec.meta && rk === rec.remoteMeta);
    const metaHere = !metaSame && (!rec || lk !== rec.meta);
    const metaThere = !metaSame && (!rec || rk !== rec.remoteMeta);
    if (metaHere || metaThere) what.push('dados');
    if (coverHere || coverThere) what.push('capa');
    if (fileHere) what.push('arquivo');
    const here = metaHere || coverHere || fileHere;
    const there = metaThere || coverThere;
    if (!here && !there) return { state: 'synced' };
    return { state: here && there ? 'changed-both' : here ? 'changed-here' : 'changed-there', what };
  }

  /** A situação de cada obra do HD em relação ao canal. null: ainda não dá para saber (sem canal aberto). */
  states() {
    const cat = this.catalog.catalog;
    if (!cat || !this.store.loaded) return null;
    const remote = new Map(cat.works.map((w) => [w.id, w]));
    const jobs = this._jobsByWork();
    const out = {};
    for (const w of this.store.works) out[w.id] = this._state(w, remote.get(w.id), jobs);
    return out;
  }

  stateOf(id) {
    const w = this.store.getWork(id);
    if (!w || !this.catalog.catalog) return null;
    return this._state(w, this.catalog.getWork(id), this._jobsByWork());
  }

  /** As obras que estão no canal e não no HD (inteiras, como estão no catálogo do canal). */
  remoteOnly() {
    const cat = this.catalog.catalog;
    if (!cat || !this.store.loaded) return [];
    const mine = new Set(this.store.works.map((w) => w.id));
    return cat.works.filter((w) => !mine.has(w.id));
  }

  /**
   * lean: para os avisos às abas abertas. A lista do que só está no canal pode ter milhares de
   * obras e não muda enquanto um arquivo sobe — só vai de novo quando mudou de verdade.
   */
  publicState({ lean = false } = {}) {
    const q = this.queue;
    const b = this.bringing;
    const remote = this.remoteOnly();
    const remoteKey = remote.map((r) => `${r.id}:${r.updatedAt}:${r.file ? 1 : 0}`).join('|');
    const skipRemote = lean && remoteKey === this.sentRemoteKey;
    if (lean) this.sentRemoteKey = remoteKey;
    return {
      ok: true,
      tg: this.channel.status(),
      ready: this.channel.ready(),
      catalog: this.catalog.publicStatus(),
      limitBytes: this.channel.uploadLimit(),
      queue: { ...q.summary(), jobs: q.list().filter((j) => !FINAL.has(j.stage)).map((j) => ({ id: j.id, label: j.label, stage: j.stage, percent: j.percent, detail: j.detail, error: j.error, size: j.size, workId: j.target?.workId || null, eta: j.eta || 0, pauseUntil: j.pauseUntil > Date.now() ? j.pauseUntil : 0 })) },
      states: this.states(),
      remoteCount: remote.length,
      ...(skipRemote ? {} : { remote: remote.map((r) => ({
        ...metaOf(r), id: r.id, format: r.format, pages: r.pages || 0, size: r.file?.size || 0, hasFile: !!r.file,
        cover: r.cover?.messageId || null, formats: [r.format, ...(r.alternates || []).map((a) => a.format)], addedAt: r.addedAt, updatedAt: r.updatedAt,
      })) }),
      bringing: b ? { done: b.done, total: b.total, current: b.current, failed: b.failed } : null,
    };
  }

  _assertReady() {
    const st = this.channel.status();
    if (!st.hasCredentials) throw userError('O Telegram ainda não foi configurado. Abra Configurações › Telegram.', 'NO_TELEGRAM');
    if (st.state !== 'ready') throw userError(st.state === 'connecting' ? 'O Telegram ainda está conectando. Tente de novo em instantes.' : 'Entre na sua conta do Telegram em Configurações › Telegram.', 'NO_TELEGRAM');
    if (!st.channelId) throw userError('Escolha o canal do acervo em Configurações › Telegram.', 'NO_CHANNEL');
    if (!this.channel.ready()) throw userError(st.channelError || 'O canal do Telegram ainda está abrindo. Tente de novo em instantes.', 'NO_CHANNEL');
    if (this.catalog.conflict) throw userError('Resolva primeiro o conflito do catálogo do canal (aviso no topo do Acervo).', 'CONFLICT');
  }

  // ── Enviar ───────────────────────────────────────────────────────────────

  _filesOf(w) {
    const dir = this.store.dirOf(w);
    return { main: path.join(dir, w.local.file), cover: w.local.cover ? path.join(dir, w.local.cover) : null, alt: (a) => path.join(dir, a.file) };
  }

  _mainJob(w, extra = {}) {
    return { file: this._filesOf(w).main, name: importer.uploadName(w), mimeType: MIME[w.format], workId: w.id, label: displayTitle(w), ...extra };
  }

  _altJob(w, a) {
    return { file: this._filesOf(w).alt(a), name: importer.uploadName({ ...w, format: a.format }), mimeType: MIME[a.format], workId: w.id, label: `${displayTitle(w)} (${String(a.format).toUpperCase()})`, slot: a.format, pages: a.pages || 0, fingerprint: a.fingerprint || '', sourceName: a.sourceName || '' };
  }

  /**
   * "Enviar ao Telegram": a capa e a ficha vão primeiro (a obra aparece no canal como "chegando"),
   * depois o arquivo entra na fila. Devolve na hora { queued, skipped }; o andamento vem pelos avisos.
   */
  send(ids) {
    this._assertReady();
    const limit = this.channel.uploadLimit();
    const skipped = [];
    const todo = [];
    for (const id of [...new Set(Array.isArray(ids) ? ids : [ids])]) {
      const w = this.store.getWork(id);
      if (!w || this.preparing.has(id)) continue;
      const skip = (reason) => skipped.push({ id, title: displayTitle(w), reason });
      if (this.catalog.getWork(id)) { skip('já está no canal'); continue; }
      if (w.missing || !fs.existsSync(this._filesOf(w).main)) { skip('o arquivo não foi encontrado no HD'); continue; }
      if ((w.local.size || 0) > limit) { skip(`tem ${formatBytes(w.local.size)}, acima do limite de ${formatBytes(limit)} por arquivo do Telegram`); continue; }
      this.preparing.add(id);
      this.errors.delete(id);
      todo.push(id);
    }
    if (todo.length) {
      this.touch();
      this.chain = this.chain.then(async () => { for (const id of todo) await this._prepare(id); });
    }
    return { ok: true, queued: todo.length, skipped };
  }

  async _prepare(id) {
    let coverId = null;
    try {
      const w = this.store.getWork(id);
      if (!w) return;
      this._assertReady();
      const f = this._filesOf(w);
      let cover = null;
      if (f.cover && fs.existsSync(f.cover)) {
        const ref = await this.telegram.sendPhoto(f.cover, `🖼 Capa — ${displayTitle(w)}`);
        coverId = ref.messageId;
        cover = { messageId: ref.messageId, width: w.local.coverWidth || 0, height: w.local.coverHeight || 0 };
      }
      // A obra pode ter sido tirada do acervo enquanto a capa subia
      if (!this.store.getWork(id)) throw userError('A obra saiu do acervo antes de ser enviada.', 'NOT_FOUND');
      const [saved] = this.catalog.saveWorks([{ ...metaOf(w), id: w.id, format: w.format, pages: w.pages || 0, cover, file: null, alternates: [], sources: w.sources || {}, sourceName: w.sourceName || '', fingerprint: w.fingerprint || '', claudeReview: w.claudeReview || null }]);
      coverId = null;
      this.queue.add([this._mainJob(w), ...(w.local.alternates || []).filter((a) => fs.existsSync(f.alt(a))).map((a) => this._altJob(w, a))]);
      this._record(w, saved);
    } catch (err) {
      if (coverId) this.telegram.deleteMessages([coverId]).catch(() => {}); // não deixa capa solta no canal
      const msg = friendlyError(err);
      this.errors.set(id, msg);
      this.emit('toast', 'error', `Não foi possível enviar ao Telegram: ${msg}`);
    } finally {
      this.preparing.delete(id);
      this.touch();
    }
  }

  /** Tenta de novo o que falhou para esta obra (o arquivo; ou tudo, se nem a ficha chegou ao canal). */
  retry(id) {
    this._assertReady();
    const w = this.store.getWork(id);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    const r = this.catalog.getWork(id);
    if (!r) return this.send([id]);
    const jobs = (this._jobsByWork().get(id) || []).filter((j) => ['error', 'interrupted'].includes(j.stage));
    for (const j of jobs) this.queue.retry(j.id);
    // A ficha está no canal, mas o arquivo nunca chegou e não há envio para repetir
    if (!jobs.length && !r.file && !this.queue.pendingFor(id)) this.queue.add([this._mainJob(w)]);
    this.touch();
    return { ok: true, queued: 1, skipped: [] };
  }

  cancel(id) {
    for (const j of this._jobsByWork().get(id) || []) { if (['error', 'interrupted'].includes(j.stage)) this.queue.remove(j.id); else this.queue.cancel(j.id); }
    this.touch();
    return { ok: true };
  }

  // ── Mudou aqui: atualizar no Telegram ────────────────────────────────────

  async push(id) {
    this._assertReady();
    const w = this.store.getWork(id);
    const r = this.catalog.getWork(id);
    if (!w || !r) throw userError('Esta obra não está no canal. Use "Enviar ao Telegram".', 'NOT_FOUND');
    const rec = this._records()[id];
    const f = this._filesOf(w);
    const patch = metaOf(w);
    let oldCover = null;
    const coverChanged = rec ? coverKey(w) !== rec.cover : !r.cover && !!w.local.cover;
    if (coverChanged) {
      oldCover = r.cover?.messageId || null;
      if (f.cover && fs.existsSync(f.cover)) {
        const ref = await this.telegram.sendPhoto(f.cover, `🖼 Capa — ${displayTitle(w)}`);
        patch.cover = { messageId: ref.messageId, width: w.local.coverWidth || 0, height: w.local.coverHeight || 0 };
      } else patch.cover = null;
    }
    let saved;
    try { saved = this.catalog.updateWork(id, patch); } catch (err) {
      if (patch.cover) this.telegram.deleteMessages([patch.cover.messageId]).catch(() => {});
      throw err;
    }
    if (oldCover && !referencedMessageIds(this.catalog.catalog).has(oldCover)) this.telegram.deleteMessages([oldCover]).catch(() => {});
    // O arquivo principal foi trocado aqui: o novo substitui o do canal
    if (w.fingerprint && r.fingerprint && w.fingerprint !== r.fingerprint && w.format === r.format && !this.queue.pendingFor(id) && fs.existsSync(f.main)) {
      this.queue.add([this._mainJob(w, { slot: 'main', replace: true, pages: w.pages || 0, fingerprint: w.fingerprint, sourceName: w.sourceName || '' })]);
    }
    // Formatos que só existem aqui vão como mais uma opção de download
    const have = new Set([r.format, ...(r.alternates || []).map((a) => a.format)]);
    const extra = (w.local.alternates || []).filter((a) => !have.has(a.format) && fs.existsSync(f.alt(a)));
    if (extra.length) this.queue.add(extra.map((a) => this._altJob(w, a)));
    this._record(w, saved);
    this.touch();
    return { ok: true, state: this.stateOf(id) };
  }

  // ── Mudou no canal: usar os dados de lá ──────────────────────────────────

  async pull(id) {
    this._assertReady();
    this.library.assertWritable();
    const w = this.store.getWork(id);
    const r = this.catalog.getWork(id);
    if (!w || !r) throw userError('Esta obra não está no canal.', 'NOT_FOUND');
    const rec = this._records()[id];
    let next = this.store.updateWork(id, wm.cleanMeta(metaOf(r), this.store.works.filter((x) => x.id !== id)));
    if (r.cover && (!w.local.cover || !rec || rec.remoteCover !== r.cover.messageId)) {
      const file = await this.channel.imageFile(r.cover.messageId);
      if (file) next = await this.store.setCover(id, fs.readFileSync(file));
    }
    this._record(next, r);
    this.touch();
    return { ok: true, work: next, state: this.stateOf(id) };
  }

  // ── Trazer para o HD as obras que só estão no canal ──────────────────────

  bring(ids) {
    this._assertReady();
    this.library.assertWritable();
    const remote = new Map(this.remoteOnly().map((r) => [r.id, r]));
    const picked = [...new Set(Array.isArray(ids) ? ids : [ids])].filter((id) => remote.has(id));
    if (!picked.length) throw userError('Escolha obras que estejam só no Telegram.', 'EMPTY');
    if (this.bringing) {
      const more = picked.filter((id) => !this.bringing.ids.includes(id));
      this.bringing.ids.push(...more);
      this.bringing.total += more.length;
      this.touch();
      return { ok: true, queued: more.length };
    }
    const b = { ids: [...picked], done: 0, total: picked.length, current: null, failed: [], ac: new AbortController() };
    this.bringing = b;
    this.touch();
    (async () => {
      let brought = 0;
      while (b.ids.length && !b.ac.signal.aborted) {
        const id = b.ids.shift();
        const r = this.catalog.getWork(id);
        try {
          if (r && !this.store.getWork(id)) { await this._bringOne(r, b); brought++; }
        } catch (err) {
          if (isCancel(err) || b.ac.signal.aborted) break;
          b.failed.push({ id, title: r ? displayTitle(r) : id, error: friendlyError(err) });
          // HD saiu ou encheu: as próximas falhariam do mesmo jeito
          if (['LIBRARY_UNAVAILABLE', 'NO_SPACE'].includes(err?.code)) break;
        }
        b.done++;
        b.current = null;
        this.touch();
      }
      this.bringing = null;
      this.emit('brought', { brought, failed: b.failed, canceled: b.ac.signal.aborted });
      this.touch();
    })();
    return { ok: true, queued: picked.length };
  }

  cancelBring() {
    this.bringing?.ac.abort();
    return { ok: true };
  }

  async _download(messageId, dest, signal, onBytes) {
    const src = await this.telegram.fileSource(messageId);
    const part = `${dest}.part`;
    const out = fs.createWriteStream(part);
    try {
      if (src.size > 0) {
        for await (const chunk of readRange({ start: 0, end: src.size - 1, fetchChunk: src.fetchChunk, signal })) {
          if (signal.aborted) throw abortErr();
          if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
          onBytes?.(chunk.length);
        }
      }
      await new Promise((resolve, reject) => { out.on('error', reject); out.end(resolve); });
      if (signal.aborted) throw abortErr();
      fs.renameSync(part, dest);
    } catch (err) {
      out.destroy();
      fs.rmSync(part, { force: true });
      throw err;
    }
    return fs.statSync(dest).size;
  }

  async _bringOne(r, b) {
    if (!r.file) throw userError('O arquivo desta obra ainda não chegou ao canal.', 'PENDING');
    this.library.assertWritable();
    const alts = r.alternates || [];
    const total = (r.file.size || 0) + alts.reduce((n, a) => n + (a.size || 0), 0);
    let free = Infinity;
    try { const s = fs.statfsSync(this.store.root); free = Number(s.bavail) * Number(s.bsize); } catch { /* sem a medida: tenta */ }
    if (total + 200 * 1024 * 1024 > free) throw userError(`Não há espaço no HD para "${displayTitle(r)}" (${formatBytes(total)}; livres: ${formatBytes(free)}).`, 'NO_SPACE');
    const signal = b.ac.signal;
    let got = 0;
    b.current = { id: r.id, title: displayTitle(r), percent: 0 };
    const onBytes = (n) => {
      got += n;
      const pct = total ? Math.min(100, Math.round((got / total) * 100)) : 0;
      if (pct !== b.current.percent) { b.current.percent = pct; this.emit('bring-progress', { id: r.id, title: b.current.title, percent: pct, done: b.done, total: b.total }); }
    };
    const tmp = path.join(this.store.root, '.tmp', 'canal', r.id);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const nameOf = (ref, format) => safeSegment(ref.name || `obra.${format}`) || `obra.${format}`;
      const main = path.join(tmp, nameOf(r.file, r.format));
      const size = await this._download(r.file.messageId, main, signal, onBytes);
      let cover = null;
      if (r.cover) {
        const img = await this.channel.imageFile(r.cover.messageId);
        if (img) { const c = path.join(tmp, 'capa.jpg'); fs.copyFileSync(img, c); cover = { file: c, width: r.cover.width || 0, height: r.cover.height || 0 }; }
      }
      const draft = { fromChannel: true, path: main, name: r.sourceName || r.file.name || path.basename(main), format: r.format, pages: r.pages || 0, size, fingerprint: r.fingerprint || '', cover, meta: {}, sources: r.sources || {} };
      let work = await this.store.addFromDraft(draft, { id: r.id, work: { ...metaOf(r), sources: r.sources || {}, claudeReview: r.claudeReview || null }, signal });
      for (const a of alts) {
        if (signal.aborted) throw abortErr();
        const file = path.join(tmp, `${a.format}-${nameOf(a, a.format)}`);
        const asize = await this._download(a.messageId, file, signal, onBytes);
        work = await this.store.addAlternate(r.id, { fromChannel: true, path: file, name: a.sourceName || a.name || path.basename(file), format: a.format, pages: a.pages || 0, size: asize, fingerprint: a.fingerprint || '' }, { signal });
      }
      this._record(work, r);
      this.emit('work', work);
    } finally {
      // Nada fica nos temporários: nem download cortado, nem a pasta vazia
      await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      try { fs.rmdirSync(path.dirname(tmp)); } catch { /* outra obra ainda está sendo trazida */ }
    }
  }

  // ── Importação: "é a mesma obra" que já está no canal ────────────────────

  /** A importação guardou no HD uma obra com o código de uma do canal: os dois lados passam a ser a mesma obra. */
  linked(work) {
    const r = this.catalog.getWork(work.id);
    if (r) this._record(work, r);
    this.touch();
  }

  resolveConflict(choice) {
    const st = this.catalog.resolveConflict(choice === 'remote' ? 'remote' : 'local');
    this.touch();
    return { ok: true, catalog: st };
  }

  /** Lê o canal de novo agora (o que mudou no Admin aparece aqui). */
  async refresh() {
    this._assertReady();
    await this.catalog.publish({ check: true });
    this.touch();
    return this.publicState();
  }

  shutdown() {
    clearTimeout(this.timer);
    this.bringing?.ac.abort();
    this._flushRecords();
  }
}

module.exports = { ChannelSync, META, metaOf, metaKey };
