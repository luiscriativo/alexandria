// Verificados da tela Buscar: os resultados dos sites que você já olhou e decidiu não baixar
// agora. Ficam escondidos da grade até o filtro pedir. É só uma marca sua, guardada neste
// computador pelo identificador do resultado no site; nada é apagado em lugar nenhum.
'use strict';

const { readJson, writeJsonAtomic } = require('../shared/store');

const MAX = 200000; // passando disso, saem as marcas mais antigas

class SeenStore {
  /** @param {string} file  onde a lista fica guardada */
  constructor(file, { max = MAX, saveDelayMs = 700 } = {}) {
    this.file = file;
    this.max = max;
    this.saveDelayMs = saveDelayMs;
    const list = readJson(file, []);
    // Set mantém a ordem de entrada: os primeiros são os mais antigos
    this.set = new Set(Array.isArray(list) ? list.map(String).filter(Boolean) : []);
    this.timer = null;
  }

  has(guid) { return this.set.has(String(guid)); }
  count() { return this.set.size; }

  /** Marca (ou desmarca) estes resultados. → quantos mudaram */
  mark(guids, on = true) {
    let changed = 0;
    for (const g of guids || []) {
      const k = String(g || '');
      if (!k) continue;
      if (on ? !this.set.has(k) : this.set.has(k)) { if (on) this.set.add(k); else this.set.delete(k); changed++; }
    }
    if (this.set.size > this.max) { const drop = this.set.size - this.max; let i = 0; for (const k of this.set) { if (i++ >= drop) break; this.set.delete(k); } }
    if (changed) this._saveSoon();
    return changed;
  }

  _saveSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.saveDelayMs);
    this.timer.unref?.();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    writeJsonAtomic(this.file, [...this.set]);
  }
}

module.exports = { SeenStore };
