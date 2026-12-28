// Favoritos: as obras que a pessoa guardou para achar fácil. No leitor (computador e Android)
// ficam no aparelho e são juntados com os dos outros aparelhos da mesma conta (favorites-sync.js);
// no servidor, cada pessoa tem os seus.
// favorites[workId] = { updatedAt } (quando entrou: os mais recentes aparecem primeiro)
'use strict';

const path = require('path');
const { readJson, writeJsonAtomic } = require('./store');

class FavoritesStore {
  constructor(dir, name = 'favorites.json') {
    this.file = path.join(dir, name);
    const saved = readJson(this.file, {});
    this.data = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    this.saveTimer = null;
    /** Avisado a cada mudança feita neste aparelho: (workId, anotação ou null se saiu, a anterior). */
    this.onChange = null;
  }

  all() { return this.data; }

  /** Troca tudo pelos favoritos já juntados com os dos outros aparelhos (não avisa onChange). */
  replaceAll(data) {
    this.data = data;
    this._saveSoon();
  }

  /** Põe ou tira uma obra dos favoritos. Repetir o mesmo pedido não muda nada. Devolve todos. */
  set(workId, on) {
    if (!workId || typeof workId !== 'string') return this.data;
    const before = Object.hasOwn(this.data, workId) ? this.data[workId] : null;
    if (!!before === !!on) return this.data;
    if (on) this.data[workId] = { updatedAt: Date.now() }; else delete this.data[workId];
    this.onChange?.(workId, on ? this.data[workId] : null, before);
    this._saveSoon();
    return this.data;
  }

  _saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 400);
    this.saveTimer.unref?.();
  }

  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    writeJsonAtomic(this.file, this.data);
  }
}

module.exports = { FavoritesStore };
