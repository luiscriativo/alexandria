// Varredura do acervo: confere, um a um, se os arquivos das obras abrem (shared/file-check.js)
// e junta os que estão com problema para você decidir o que fazer.
//
// Cada app diz de onde vêm os arquivos (listItems): o Admin lê o original do computador ou só o
// fim do arquivo que está no canal; o servidor lê do HD. Aqui fica o andamento: uma varredura
// por vez, que pode ser parada, com o resultado guardado só na memória.
'use strict';

const { EventEmitter } = require('events');

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

class LibraryCheck extends EventEmitter {
  /**
   * @param {object} o
   * @param {(scope: string) => Array<{ id, title, format, size, extra?: boolean, where?: string, paceMs?: number, check: (signal) => Promise<object> }>} o.listItems
   *        as obras a conferir: 'nocover' (só as sem capa — onde os arquivos quebrados costumam estar) ou 'all'
   * @param {(m: string) => void} [o.log]
   */
  constructor({ listItems, log = () => {} }) {
    super();
    this.listItems = listItems;
    this.log = log;
    this.job = null;
    this.ac = null;
    this.timer = null;
  }

  /** O que a tela mostra. */
  state() {
    const j = this.job;
    if (!j) return { running: false, scope: null, total: 0, done: 0, bad: [], unchecked: 0, failed: [], startedAt: null, finishedAt: null, stopped: false, stopReason: '' };
    return { running: j.running, scope: j.scope, total: j.total, done: j.done, bad: j.bad, unchecked: j.unchecked, failed: j.failed.slice(0, 50), failedCount: j.failed.length, startedAt: j.startedAt, finishedAt: j.finishedAt, stopped: j.stopped, stopReason: j.stopReason };
  }

  _emit(now = false) {
    if (now) { clearTimeout(this.timer); this.timer = null; this.emit('state', this.state()); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emit('state', this.state()); }, 300);
    this.timer.unref?.();
  }

  stop() {
    if (this.job?.running) { this.job.stopped = true; this.ac?.abort(); }
    return this.state();
  }

  /** Começa uma varredura (se já há uma rodando, devolve o andamento dela). */
  start(scope = 'nocover') {
    if (this.job?.running) return this.state();
    const items = this.listItems(scope);
    const job = { running: true, scope, total: items.length, done: 0, bad: [], unchecked: 0, failed: [], startedAt: Date.now(), finishedAt: null, stopped: false, stopReason: '' };
    this.job = job;
    this.ac = new AbortController();
    this._run(job, items, this.ac.signal).catch((err) => { job.stopReason = String(err?.message || err); }).finally(() => {
      job.running = false;
      job.finishedAt = Date.now();
      this._emit(true);
    });
    this._emit(true);
    return this.state();
  }

  async _run(job, items, signal) {
    let failsInARow = 0;
    for (const it of items) {
      if (signal.aborted) return;
      let r;
      try {
        r = await it.check(signal);
        failsInARow = 0;
      } catch (err) {
        if (signal.aborted) return;
        // Não deu para ler o arquivo agora (sem conexão, pausa do Telegram, HD desligado): não é um arquivo quebrado
        job.failed.push({ id: it.id, title: it.title, format: it.format, reason: String(err?.message || err).slice(0, 200) });
        failsInARow++;
        if (failsInARow >= 5) { job.stopped = true; job.stopReason = `Parei: cinco arquivos seguidos não puderam ser lidos (${String(err?.message || err).slice(0, 120)}). Confira a conexão e tente de novo.`; return; }
        r = null;
      }
      if (r && !r.ok) job.bad.push({ id: it.id, title: it.title, format: it.format, size: it.size || 0, extra: !!it.extra, where: it.where || '', reason: r.reason });
      else if (r?.unchecked) job.unchecked++;
      job.done++;
      this._emit();
      if (it.paceMs) await sleep(it.paceMs, signal);
    }
  }
}

module.exports = { LibraryCheck };
