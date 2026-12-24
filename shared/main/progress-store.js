// Progresso de leitura: onde parou em cada obra (página, posição no livro), o que já foi lido
// e os dias em que leu (para o painel). No leitor (computador e Android) fica no aparelho e é
// juntado com o dos outros aparelhos da mesma conta (progress-sync.js); no servidor, vale para
// quem abrir a biblioteca de qualquer navegador.
// progress[workId] = { fraction, page, pages, cfi, label, finished, startedAt, updatedAt, days[] }
'use strict';

const path = require('path');
const { readJson, writeJsonAtomic } = require('./store');
const { applyReadProgress } = require('./catalog-view');

const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

class ProgressStore {
  constructor(dir, name = 'progress.json') {
    this.file = path.join(dir, name);
    this.data = readJson(this.file, {});
    this.saveTimer = null;
    /** Avisado a cada mudança feita neste aparelho: (workId, posição nova ou null se foi apagada). */
    this.onChange = null;
  }

  all() { return this.data; }

  /** Troca tudo pelo progresso já juntado com o dos outros aparelhos (não avisa onChange). */
  replaceAll(data) {
    this.data = data;
    this._saveSoon();
  }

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
    this.onChange?.(workId, next);
    return next;
  }

  /** Marca como lida / não lida. Não lida apaga a posição (recomeça do início). */
  setFinished(workId, finished) {
    if (!workId) return null;
    const now = Date.now();
    if (finished) this.data[workId] = { ...(this.data[workId] || { fraction: 1, page: null, pages: 0, cfi: null, startedAt: now, days: [] }), finished: true, fraction: 1, updatedAt: now };
    else delete this.data[workId];
    this._saveSoon();
    this.onChange?.(workId, this.data[workId] || null);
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
