// Fila de envio das obras: cada obra é um arquivo enviado como documento ao canal (pastas de
// imagens viram um CBZ antes). No fim, o arquivo é ligado à obra no catálogo. Um arquivo por
// vez; sobrevive a reinícios (o que estava no meio volta como "interrompido", pronto para
// retomar).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./store');
const { friendlyError, isCancel, floodWaitSeconds } = require('./errors');
const { formatBytes } = require('./format');
const { MIME } = require('./formats');
const { referencedMessageIds } = require('./catalog-view');
const { zipFolder } = require('./zip');
const { imagesIn } = require('./importer');

const MB = 1024 * 1024;
/** Limite do Telegram por arquivo: 2000 MB (conta comum) ou 4000 MB (Premium). */
const uploadLimit = (premium) => (premium ? 4000 : 2000) * MB;

const ACTIVE = new Set(['packing', 'uploading']);
const FINAL = new Set(['done', 'error', 'canceled', 'interrupted']);
const abortErr = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });

/**
 * Tamanho do arquivo, ou 0 se não der para ler agora (pasta de rede que oscilou): o envio entra
 * na fila mesmo assim e o tamanho certo é lido na hora de enviar. Um erro aqui derrubava o grupo
 * inteiro, e as obras ficavam no catálogo sem envio.
 */
function sizeOf(file) { try { return fs.statSync(file).size; } catch { return 0; } }

class UploadQueue extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                 pasta do perfil
   * @param {object} o.telegram
   * @param {object} o.store               CatalogStore
   * @param {() => boolean} o.isPremium   conta Premium (limite de 4 GB)
   * @param {(job) => string} o.captionFor
   */
  constructor({ dir, telegram, store, isPremium, captionFor }) {
    super();
    this.file = path.join(dir, 'queue.json');
    this.workDir = path.join(dir, 'work');
    this.telegram = telegram;
    this.store = store;
    this.isPremium = isPremium || (() => false);
    this.captionFor = captionFor || ((job) => job.label);
    this.jobs = readJson(this.file, []);
    // O que estava no meio quando o app fechou volta como "interrompido"
    for (const j of this.jobs) if (ACTIVE.has(j.stage)) Object.assign(j, { stage: 'interrupted', detail: 'Interrompido quando o app fechou' });
    this.current = null; // { job, ac }
    this.paused = true; // começa quando o canal estiver aberto (setPaused(false))
    this.saveTimer = null;
  }

  list() { return this.jobs; }
  activeCount() { return this.jobs.filter((j) => j.stage === 'waiting' || ACTIVE.has(j.stage)).length; }
  isBusy() { return !!this.current; }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => writeJsonAtomic(this.file, this.jobs), 300);
    this.saveTimer.unref?.();
  }

  _update(job, patch) {
    Object.assign(job, patch, { updatedAt: Date.now() });
    this._save();
    this.emit('job', job);
    this.emit('changed', this.summary());
  }

  summary() {
    const pending = this.jobs.filter((j) => j.stage === 'waiting' || ACTIVE.has(j.stage));
    const cur = this.current?.job;
    const bytes = pending.reduce((n, j) => n + Math.max(1, j.size || 0), 0);
    return {
      active: pending.length,
      errors: this.jobs.filter((j) => j.stage === 'error').length,
      interrupted: this.jobs.filter((j) => j.stage === 'interrupted').length,
      paused: this.paused,
      current: cur ? { id: cur.id, label: cur.label, stage: cur.stage, percent: cur.percent } : null,
      // Progresso geral (0..1), pesado pelo tamanho, para a barra da tarefa
      overall: pending.length ? pending.reduce((n, j) => n + Math.max(1, j.size || 0) * (j.overall || 0), 0) / bytes : null,
    };
  }

  /**
   * Adiciona obras. items: [{ file (arquivo ou pasta), pack (pasta de imagens → CBZ), name
   * (nome no canal), mimeType, size, workId, label }]. Para um arquivo de obra que já existe:
   * slot (o formato, quando vai como outro formato da obra), replace (troca o arquivo que
   * está nesse lugar; o antigo sai do canal) e pages, fingerprint, sourceName do arquivo novo;
   * format, quando o arquivo principal trocado é de outro formato (obra convertida).
   */
  add(items) {
    const created = items.map(({ file, pack, name, mimeType, size, workId, label, slot, replace, promote, pages, fingerprint, sourceName, format }) => ({
      id: crypto.randomUUID(), kind: pack ? 'pack' : 'file', file, name: name || path.basename(file), mimeType: mimeType || 'application/octet-stream',
      size: size ?? (pack ? 0 : sizeOf(file)), label: label || path.basename(file),
      // format: só quando o arquivo novo do lugar principal é de outro formato (a obra foi convertida)
      target: slot || replace ? { workId, slot: slot || 'main', replace: !!replace, promote: !!promote, pages: pages || 0, fingerprint: fingerprint || '', sourceName: sourceName || '', ...(format ? { format } : {}) } : { workId },
      stage: 'waiting', percent: 0, overall: 0, detail: 'Na fila', speed: 0, eta: 0, error: null, createdAt: Date.now(), updatedAt: Date.now(),
    }));
    this.jobs.push(...created);
    this._save();
    this.emit('changed', this.summary());
    created.forEach((j) => this.emit('job', j));
    this._next();
    return created;
  }

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (this.current?.job === job) { this.current.ac.abort(); return; }
    if (!FINAL.has(job.stage)) this._update(job, { stage: 'canceled', detail: 'Cancelado', overall: 0 });
  }

  retry(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !['error', 'canceled', 'interrupted'].includes(job.stage)) return;
    if (!fs.existsSync(job.file)) { this._update(job, { stage: 'error', error: 'O arquivo original não existe mais (foi movido ou apagado).' }); return; }
    if (!this.store.getWork(job.target.workId)) { this._update(job, { stage: 'error', error: 'A obra foi apagada do catálogo.' }); return; }
    this._update(job, { stage: 'waiting', percent: 0, overall: 0, detail: 'Na fila', error: null });
    this._next();
  }

  retryAll() { this.jobs.filter((j) => ['error', 'interrupted'].includes(j.stage)).forEach((j) => this.retry(j.id)); }

  remove(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (this.current?.job === job) this.current.ac.abort();
    this.jobs = this.jobs.filter((j) => j !== job);
    this._save();
    this.emit('removed', id);
    this.emit('changed', this.summary());
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => !['done', 'canceled'].includes(j.stage));
    this._save();
    this.emit('changed', this.summary());
    this.emit('reset', this.jobs);
  }

  /** Obra apagada do catálogo: cancela o envio dela. */
  cancelForWork(workId) {
    for (const j of this.jobs) if (!FINAL.has(j.stage) && j.target?.workId === workId) this.cancel(j.id);
  }

  /** Envio de uma obra que ainda está na fila ou rodando. */
  pendingFor(workId) { return this.jobs.find((j) => j.target?.workId === workId && !FINAL.has(j.stage)) || null; }

  setPaused(p) {
    this.paused = !!p;
    this.emit('changed', this.summary());
    if (!p) this._next();
  }

  _next() {
    if (this.current || this.paused) return;
    const job = this.jobs.find((j) => j.stage === 'waiting');
    if (!job) { this.emit('idle'); return; }
    const ac = new AbortController();
    this.current = { job, ac };
    this._run(job, ac.signal)
      .catch(() => {})
      .finally(() => {
        this.current = null;
        fs.rm(path.join(this.workDir, job.id), { recursive: true, force: true, maxRetries: 3 }, () => {});
        setImmediate(() => this._next()); // todo caminho de saída chama o próximo
      });
  }

  async _run(job, signal) {
    const work = path.join(this.workDir, job.id);
    try {
      if (!fs.existsSync(job.file)) throw Object.assign(new Error('O arquivo não existe mais (foi movido ou apagado).'), { friendly: true });
      if (!this.store.getWork(job.target.workId)) throw Object.assign(new Error('A obra foi apagada do catálogo.'), { friendly: true });
      let file = job.file;
      let base = 0.02;
      if (job.kind === 'pack') {
        const images = imagesIn(job.file);
        if (!images.length) throw Object.assign(new Error('A pasta não tem mais imagens.'), { friendly: true });
        this._update(job, { stage: 'packing', percent: 0, overall: 0.02, detail: `Juntando ${images.length} páginas num CBZ…`, error: null });
        file = path.join(work, job.name);
        await zipFolder(job.file, file, { withRoot: false, files: images, signal, onProgress: ({ fraction }) => this._update(job, { percent: Math.round(fraction * 100), overall: 0.02 + fraction * 0.13 }) });
        base = 0.15;
      }
      if (signal.aborted) throw abortErr();
      const size = fs.statSync(file).size;
      const limit = uploadLimit(this.isPremium());
      if (size > limit) throw Object.assign(new Error(`O arquivo tem ${formatBytes(size)}, acima do limite de ${this.isPremium() ? '4 GB' : '2 GB'} por arquivo do Telegram${this.isPremium() ? '' : ' (com o Telegram Premium o limite é 4 GB)'}.`), { friendly: true });
      const startedUp = Date.now();
      this._update(job, { stage: 'uploading', percent: 0, overall: base, size, detail: 'Enviando para o canal…', eta: 0, speed: 0, error: null });
      let lastEmit = 0;
      const sent = await this._sendWithRetry(file, {
        caption: this.captionFor(job), fileName: job.name, mimeType: job.mimeType, signal,
        onProgress: ({ fraction }) => {
          const now = Date.now();
          if (now - lastEmit < 400 && fraction < 1) return;
          lastEmit = now;
          const elapsed = (now - startedUp) / 1000;
          const speed = elapsed > 0 ? (fraction * size) / elapsed : 0;
          const eta = speed > 0 ? ((1 - fraction) * size) / speed : 0;
          this._update(job, { percent: Math.round(fraction * 100), overall: base + fraction * (0.98 - base), speed, eta });
        },
      }, job);
      const fileRef = { messageId: sent.messageId, size: sent.size || size, mimeType: job.mimeType, name: job.name };
      const t = job.target;
      const old = t.slot ? this.store.fileMessageId(t.workId, t.slot) : null;
      const attached = this.store.attachFile(t.workId, fileRef, t);
      if (!attached) this.telegram.deleteMessages([sent.messageId]).catch(() => {}); // obra apagada no meio: não deixa arquivo solto
      // Arquivo trocado: o antigo sai do canal (se nenhuma outra obra usa a mesma mensagem)
      else if (old && old !== sent.messageId && !referencedMessageIds(this.store.catalog).has(old)) this.telegram.deleteMessages([old]).catch(() => {});
      this._update(job, {
        stage: 'done', percent: 100, overall: 1, messageId: sent.messageId, eta: 0, finalSize: size,
        detail: attached ? `Enviado e publicado no catálogo (${formatBytes(size)})` : 'Enviado, mas a obra foi apagada do catálogo nesse meio-tempo',
        finishedAt: Date.now(),
      });
      this.emit('done', job, attached);
    } catch (err) {
      if (isCancel(err) || signal.aborted) {
        this._update(job, { stage: 'canceled', detail: 'Cancelado', overall: 0, eta: 0 });
        return;
      }
      this._update(job, { stage: 'error', error: friendlyError(err), detail: 'Falhou', eta: 0 });
      this.emit('failed', job);
    }
  }

  async _sendWithRetry(file, opts, job) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.telegram.sendFile(file, opts);
      } catch (err) {
        const wait = floodWaitSeconds(err);
        if (isCancel(err) || opts.signal.aborted) throw err;
        if (attempt >= 2 && !wait) throw err;
        const sec = wait || 5 * (attempt + 1);
        this._update(job, { detail: `O Telegram pediu uma pausa: tentando de novo em ${sec} s…`, percent: 0, pauseUntil: Date.now() + sec * 1000 });
        await new Promise((r) => { const t = setTimeout(r, sec * 1000); opts.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
        if (opts.signal.aborted) throw abortErr();
        this._update(job, { detail: 'Enviando para o canal…', pauseUntil: 0 });
      }
    }
  }

  flush() { clearTimeout(this.saveTimer); writeJsonAtomic(this.file, this.jobs); }
}

module.exports = { UploadQueue, uploadLimit, MIME };
