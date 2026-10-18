// Progresso de leitura: onde parou em cada obra (página, posição no livro), o que já foi lido
// e os dias em que leu (para o painel). Fica só neste computador.
// progress[workId] = { fraction, page, pages, cfi, label, finished, startedAt, updatedAt, days[] }
'use strict';

const path = require('path');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { applyReadProgress } = require('./shared/catalog-view');

const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

class ProgressStore {
  constructor(dir) {
    this.file = path.join(dir, 'progress.json');
    this.data = readJson(this.file, {});
    this.saveTimer = null;
  }

  all() { return this.data; }

  /** Nova posição de leitura: { fraction, page, pages, cfi, label }. */
  update(workId, pos) {
    if (!workId || typeof workId !== 'string') return null;
    const prev = this.data[workId];
    const now = Date.now();
    const next = applyReadProgress(prev, pos || {}, now);
    // Dias de leitura (os últimos 30), para o gráfico da semana
    const days = new Set(prev?.days || []);
    days.add(dayStart(now));
    next.days = [...days].sort((a, b) => a - b).slice(-30);
    this.data[workId] = next;
    this._saveSoon();
    return next;
  }

  /** Marca como lida / não lida. Não lida apaga a posição (recomeça do início). */
  setFinished(workId, finished) {
    if (!workId) return null;
    const now = Date.now();
    if (finished) this.data[workId] = { ...(this.data[workId] || { fraction: 1, page: null, pages: 0, cfi: null, startedAt: now, days: [] }), finished: true, fraction: 1, updatedAt: now };
    else delete this.data[workId];
    this._saveSoon();
    return this.data[workId] || null;
  }

  _saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 400);
    this.saveTimer.unref?.();
  }

  flush() {
    clearTimeout(this.saveTimer);
    writeJsonAtomic(this.file, this.data);
  }
}

module.exports = { ProgressStore };
