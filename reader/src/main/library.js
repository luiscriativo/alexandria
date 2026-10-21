// Arquivos das obras neste computador.
//
//  Cache     — cópia usada para ler (HQs e EPUBs precisam do arquivo inteiro). Fica numa pasta
//              do app, com limite de tamanho: quando passa, saem as menos lidas recentemente.
//  Downloads — "Baixar": a obra vai para uma pasta escolhida (padrão: Downloads/Alexandria),
//              com um nome legível ("Tex nº 012 - O Vale da Morte (1975).cbr"). Se a obra já
//              está no cache, é só uma cópia.
//
// Os dois baixam do canal em pedaços, mostram progresso, velocidade e tempo restante, podem
// ser cancelados e nunca deixam um arquivo pela metade com o nome final (.part até terminar).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { readRange } = require('./shared/range-reader');
const { friendlyError, isCancel } = require('./shared/errors');
const { numberLabel, displayTitle } = require('./shared/catalog-view');

const abortError = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
const safeName = (n) => String(n || 'arquivo').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 160) || 'arquivo';

/** Nome legível para a obra baixada: "Série nº 012 - Título (1975).cbz". */
function downloadName(work) {
  const num = work.number && /^\d+$/.test(work.number) ? `nº ${work.number.padStart(3, '0')}` : numberLabel(work);
  const title = displayTitle(work);
  let base = title;
  if (work.series && !title.toLowerCase().startsWith(work.series.toLowerCase())) base = `${work.series}${num ? ` ${num}` : ''} - ${title}`;
  else if (num && work.number && !title.includes(work.number)) base = `${title} ${num}`;
  if (work.year) base += ` (${work.year})`;
  return `${safeName(base)}.${work.format}`;
}

/** A obra como se o arquivo fosse o de outro formato dela (para baixar). null se ela não tem esse formato. */
function asFormat(work, format) {
  if (!work || !format || format === work.format) return work;
  const a = (work.alternates || []).find((x) => x.format === format);
  return a ? { ...work, format: a.format, pages: a.pages || work.pages, file: { messageId: a.messageId, size: a.size, mimeType: a.mimeType, name: a.name } } : null;
}

/** Caminho livre na pasta (acrescenta " (2)" se já existir um arquivo diferente com o nome). */
function freePath(dir, name, size) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const p = path.join(dir, i === 1 ? name : `${stem} (${i})${ext}`);
    if (!fs.existsSync(p)) return { path: p, exists: false };
    try { if (size && fs.statSync(p).size === size) return { path: p, exists: true }; } catch { /* segue */ }
  }
  return { path: path.join(dir, `${stem} ${Date.now()}${ext}`), exists: false };
}

/**
 * Baixa o arquivo de uma mensagem para `target` (via target.part). onProgress({ done, total,
 * speed, eta }) a cada ~250 ms.
 */
async function fetchToFile(telegram, messageId, target, { signal, onProgress } = {}) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const part = `${target}.part`;
  const src = await telegram.fileSource(Number(messageId));
  const total = src.size;
  let done = 0;
  let last = 0;
  const started = Date.now();
  const out = fs.createWriteStream(part);
  const outError = new Promise((_, reject) => out.on('error', reject));
  outError.catch(() => {});
  try {
    for await (const chunk of readRange({ start: 0, end: total - 1, fetchChunk: src.fetchChunk, signal, concurrency: 4 })) {
      if (signal?.aborted) throw abortError();
      if (!out.write(chunk)) await Promise.race([new Promise((r) => out.once('drain', r)), outError]);
      done += chunk.length;
      const now = Date.now();
      if (now - last > 250 || done >= total) {
        last = now;
        const speed = done / Math.max(0.001, (now - started) / 1000);
        onProgress?.({ done, total, speed, eta: speed ? (total - done) / speed : 0 });
      }
    }
    // O leitor de trechos para em silêncio quando é cancelado: confere se veio tudo
    if (signal?.aborted) throw abortError();
    if (done !== total) throw Object.assign(new Error(`O download parou no meio (${done} de ${total} bytes). Tente de novo.`), { friendly: true });
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    fs.renameSync(part, target);
    return { path: target, size: total };
  } catch (err) {
    out.destroy();
    fs.rm(part, { force: true }, () => {});
    throw err;
  }
}

// ── Cache de leitura ─────────────────────────────────────────────────────

class ReadingCache extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                pasta do cache
   * @param {object} o.telegram
   * @param {() => string} o.getChannelId
   * @param {() => number} o.getLimitBytes
   */
  constructor({ dir, telegram, getChannelId, getLimitBytes }) {
    super();
    this.dir = dir;
    this.telegram = telegram;
    this.getChannelId = getChannelId;
    this.getLimitBytes = getLimitBytes || (() => 4 * 1024 ** 3);
    this.running = new Map(); // messageId → { promise, ac, workId }
    this.inUse = new Set(); // caminhos abertos agora (não saem na limpeza)
  }

  key(work) { return `${String(this.getChannelId() || 'x').replace(/^-/, '')}-${work.file.messageId}`; }
  pathFor(work) { return path.join(this.dir, `${this.key(work)}.${work.format}`); }

  isCached(work) {
    if (!work?.file) return false;
    try { const s = fs.statSync(this.pathFor(work)); return s.size === work.file.size || (!work.file.size && s.size > 0); } catch { return false; }
  }

  /** Baixa (se ainda não tem) e devolve o caminho local. */
  ensure(work) {
    if (!work?.file) return Promise.reject(Object.assign(new Error('Esta obra ainda não chegou ao canal.'), { friendly: true }));
    const p = this.pathFor(work);
    if (this.isCached(work)) {
      // Marca como lida agora (a limpeza apaga primeiro as lidas há mais tempo)
      try { const now = new Date(); fs.utimesSync(p, now, now); } catch { /* só a ordem da limpeza muda */ }
      return Promise.resolve(p);
    }
    const id = Number(work.file.messageId);
    if (this.running.has(id)) return this.running.get(id).promise;
    const ac = new AbortController();
    const emit = (patch) => this.emit('fetch', { workId: work.id, messageId: id, ...patch });
    emit({ done: 0, total: work.file.size, starting: true });
    const promise = fetchToFile(this.telegram, id, p, { signal: ac.signal, onProgress: (pr) => emit(pr) })
      .then(() => { emit({ done: work.file.size, total: work.file.size, finished: true }); this.trim(); return p; })
      .catch((err) => { emit({ failed: true, canceled: isCancel(err), error: isCancel(err) ? null : friendlyError(err) }); throw err; })
      .finally(() => this.running.delete(id));
    this.running.set(id, { promise, ac, workId: work.id });
    return promise;
  }

  cancel(workId) {
    for (const r of this.running.values()) if (r.workId === workId) r.ac.abort();
  }

  files() {
    try {
      return fs.readdirSync(this.dir).filter((f) => !f.endsWith('.part')).map((f) => {
        const p = path.join(this.dir, f);
        const s = fs.statSync(p);
        return { name: f, path: p, size: s.size, usedAt: s.mtimeMs };
      });
    } catch { return []; }
  }

  size() { return this.files().reduce((n, f) => n + f.size, 0); }

  /** Mantém o cache abaixo do limite (apaga os lidos há mais tempo, nunca o aberto agora). */
  trim(limit = this.getLimitBytes()) {
    const files = this.files().sort((a, b) => a.usedAt - b.usedAt);
    let total = files.reduce((n, f) => n + f.size, 0);
    const removed = [];
    for (const f of files) {
      if (total <= limit) break;
      if (this.inUse.has(f.path)) continue;
      try { fs.rmSync(f.path, { force: true }); total -= f.size; removed.push(f.name); } catch { /* em uso por outro programa */ }
    }
    if (removed.length) this.emit('trimmed', removed);
    return removed;
  }

  remove(work) {
    if (!work?.file) return;
    try { fs.rmSync(this.pathFor(work), { force: true }); } catch { /* já saiu */ }
  }

  clear() {
    for (const r of this.running.values()) r.ac.abort();
    for (const f of this.files()) if (!this.inUse.has(f.path)) fs.rmSync(f.path, { force: true });
  }
}

// ── Downloads para uma pasta escolhida ───────────────────────────────────

const FINAL = new Set(['done', 'error', 'canceled']);

class DownloadQueue extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.telegram
   * @param {ReadingCache} o.cache
   * @param {() => string} o.getDir   pasta de destino
   */
  constructor({ telegram, cache, getDir }) {
    super();
    this.telegram = telegram;
    this.cache = cache;
    this.getDir = getDir;
    this.items = [];
    this.current = null;
  }

  list() { return this.items; }

  summary() {
    const active = this.items.filter((i) => !FINAL.has(i.stage));
    const bytes = active.reduce((n, i) => n + (i.total || 0), 0);
    const done = active.reduce((n, i) => n + (i.done || 0), 0);
    return { active: active.length, errors: this.items.filter((i) => i.stage === 'error').length, overall: active.length ? (bytes ? done / bytes : 0) : null, current: this.current?.item || null };
  }

  _update(item, patch) {
    Object.assign(item, patch, { updatedAt: Date.now() });
    this.emit('item', item);
    this.emit('changed', this.summary());
  }

  /** Coloca obras na fila. Obras sem arquivo ou já na fila são puladas. Devolve quantas entraram. */
  add(works, dir = this.getDir()) {
    let n = 0;
    for (const w of works) {
      if (!w?.file) continue;
      if (this.items.some((i) => i.workId === w.id && i.work.file.messageId === w.file.messageId && !FINAL.has(i.stage))) continue;
      const item = { id: crypto.randomUUID(), workId: w.id, title: displayTitle(w), work: w, dir, fileName: downloadName(w), total: w.file.size, done: 0, speed: 0, eta: 0, stage: 'waiting', error: null, path: null, createdAt: Date.now() };
      this.items.push(item);
      this.emit('item', item);
      n++;
    }
    this.emit('changed', this.summary());
    this._next();
    return n;
  }

  cancel(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item || FINAL.has(item.stage)) return;
    if (this.current?.item === item) { this.current.ac.abort(); return; }
    this._update(item, { stage: 'canceled' });
  }

  cancelAll() { for (const i of this.items) this.cancel(i.id); }

  retry(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item || !['error', 'canceled'].includes(item.stage)) return;
    this._update(item, { stage: 'waiting', error: null, done: 0 });
    this._next();
  }

  clearFinished() {
    this.items = this.items.filter((i) => !['done', 'canceled'].includes(i.stage));
    this.emit('reset', this.items);
    this.emit('changed', this.summary());
  }

  _next() {
    if (this.current) return;
    const item = this.items.find((i) => i.stage === 'waiting');
    if (!item) { this.emit('idle'); return; }
    const ac = new AbortController();
    this.current = { item, ac };
    this._run(item, ac.signal).finally(() => { this.current = null; setImmediate(() => this._next()); });
  }

  async _run(item, signal) {
    try {
      fs.mkdirSync(item.dir, { recursive: true });
      const free = freePath(item.dir, item.fileName, item.total);
      if (free.exists) {
        this._update(item, { stage: 'done', done: item.total, path: free.path, already: true });
        this.emit('done', item);
        return;
      }
      if (this.cache.isCached(item.work)) {
        this._update(item, { stage: 'copying', done: 0 });
        await fs.promises.copyFile(this.cache.pathFor(item.work), `${free.path}.part`);
        if (signal.aborted) throw abortError();
        fs.renameSync(`${free.path}.part`, free.path);
      } else {
        this._update(item, { stage: 'downloading', done: 0 });
        await fetchToFile(this.telegram, item.work.file.messageId, free.path, { signal, onProgress: (p) => this._update(item, p) });
      }
      this._update(item, { stage: 'done', done: item.total, eta: 0, path: free.path });
      this.emit('done', item);
    } catch (err) {
      if (isCancel(err) || signal.aborted) { this._update(item, { stage: 'canceled', eta: 0 }); return; }
      this._update(item, { stage: 'error', error: friendlyError(err), eta: 0 });
      this.emit('failed', item);
    }
  }

  isBusy() { return !!this.current; }
}

/** Itens da fila sem o objeto da obra (para mandar à interface). */
const publicItem = (i) => { const { work, ...rest } = i; return rest; };

module.exports = { ReadingCache, DownloadQueue, fetchToFile, downloadName, freePath, safeName, publicItem, asFormat };
