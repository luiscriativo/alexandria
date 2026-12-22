// Capas para escolher: as imagens de dentro do arquivo da obra (EPUB, HQ, PDF…) ou as que o
// Claude achou na internet. Cada busca vira um "lote" numa pasta temporária (no servidor,
// .tmp/capas-escolha/<lote>/ da biblioteca; no Admin, na pasta de dados do app): 1.jpg, 2.jpg…
// A tela mostra as miniaturas e, ao escolher, a imagem vira a capa. Os lotes velhos somem
// sozinhos (no máximo 6 ao mesmo tempo, por 2 horas) e a pasta é esvaziada a cada abertura.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const importer = require('./importer');
const covers = require('./covers');
const { userError } = require('./errors');

const KEEP = 6;                    // lotes guardados ao mesmo tempo
const MAX_AGE = 2 * 60 * 60 * 1000; // um lote vale por 2 horas
const SET_RE = /^[0-9a-f]{16}$/;
const NAME_RE = /^\d{1,3}\.jpg$/;
const MIN_SIDE = 200;

class CoverPicks {
  /**
   * @param {object} o
   * @param {() => string | null} o.dir pasta onde ficam os lotes (null: biblioteca desligada)
   * @param {object} o.imaging
   * @param {boolean} [o.exposeFiles] devolver também o caminho de cada imagem (o Admin mostra direto do disco)
   * @param {number} [o.keep] quantos lotes guardar ao mesmo tempo (o leitor pesquisa várias obras de uma vez)
   * @param {(m: string) => void} [o.log]
   */
  constructor({ dir, imaging, exposeFiles = false, keep = KEEP, log = () => {} }) {
    this.exposeFiles = exposeFiles;
    this.keep = keep;
    this.dirFn = dir;
    this.imaging = imaging;
    this.log = log;
    this.sets = new Map(); // lote → { dir, at, items }
    this.swept = null;
  }

  _root() {
    const d = this.dirFn();
    if (!d) throw userError('A biblioteca não está ligada.', 'LIBRARY_UNAVAILABLE');
    // Na primeira vez (ou outra biblioteca): o que sobrou de antes vai embora
    if (this.swept !== d) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* fica para a próxima */ }
      this.swept = d;
      this.sets.clear();
    }
    return d;
  }

  _newSet() {
    const root = this._root();
    this._prune();
    const id = crypto.randomBytes(8).toString('hex');
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    const set = { id, dir, at: Date.now(), items: [] };
    this.sets.set(id, set);
    return set;
  }

  _drop(id) {
    const s = this.sets.get(id);
    if (!s) return;
    this.sets.delete(id);
    try { fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* some na próxima limpeza */ }
  }

  _prune() {
    const now = Date.now();
    for (const [id, s] of this.sets) if (now - s.at > MAX_AGE) this._drop(id);
    const old = [...this.sets.values()].sort((a, b) => a.at - b.at);
    while (old.length >= this.keep) this._drop(old.shift().id);
  }

  _public(set) { return { set: set.id, items: set.items.map(({ name, file, width, height, label, source }) => (this.exposeFiles ? { name, file, width, height, label, source } : { name, width, height, label, source })) }; }

  /**
   * As imagens de dentro dos arquivos da obra (o principal e os outros formatos), sem repetir.
   * files: [{ file, format, folder }]. Devolve { set, items: [{ name, width, height, label, source }] }.
   */
  async fromFiles(files, { limit = 16 } = {}) {
    const set = this._newSet();
    const seen = new Set();
    try {
      for (const f of files) {
        if (set.items.length >= limit) break;
        let found = [];
        try { found = await importer.fileImages(f, { imaging: this.imaging, limit: limit - set.items.length }); } catch (err) { this.log(`capas do arquivo ${path.basename(f.file)}: ${err.message}`); }
        for (const img of found) {
          const name = `${set.items.length + 1}.jpg`;
          const out = path.join(set.dir, name);
          let dims = null;
          try { dims = await this.imaging.toJpegFile(img.input, out, { maxSide: 1400 }); } catch { dims = null; }
          if (!dims || Math.min(dims.width, dims.height) < MIN_SIDE) { fs.rmSync(out, { force: true }); continue; }
          const hash = crypto.createHash('sha1').update(fs.readFileSync(out)).digest('hex');
          if (seen.has(hash)) { fs.rmSync(out, { force: true }); continue; }
          seen.add(hash);
          set.items.push({ name, file: out, width: dims.width, height: dims.height, label: img.label, source: String(f.format || '').toUpperCase() });
        }
      }
    } catch (err) { this._drop(set.id); throw err; }
    if (!set.items.length) this._drop(set.id);
    return this._public(set);
  }

  /** Baixa as imagens/páginas achadas na internet. Devolve { set, items } (items vazio: nada baixou). */
  async fromUrls({ images = [], pages = [] }, { signal, log, limit = 16 } = {}) {
    const set = this._newSet();
    const raw = path.join(set.dir, 'baixadas');
    try {
      await covers.fetchCandidates({
        images, pages, dir: raw, imaging: this.imaging, signal, log: log || this.log,
        onFound: (c) => {
          if (set.items.length >= 16) { fs.rm(c.file, { force: true }, () => {}); return; }
          const name = `${set.items.length + 1}.jpg`;
          fs.renameSync(c.file, path.join(set.dir, name));
          set.items.push({ name, file: path.join(set.dir, name), width: c.width, height: c.height, label: c.source || 'internet', source: c.url });
        },
      });
    } catch (err) { this._drop(set.id); throw err; }
    fs.rm(raw, { recursive: true, force: true }, () => {});
    // Capas em pé primeiro (as deitadas costumam ser banners), depois as maiores
    set.items.sort((a, b) => (b.height >= b.width) - (a.height >= a.width) || b.width * b.height - a.width * a.height);
    for (const extra of set.items.splice(Math.max(1, limit))) fs.rm(extra.file, { force: true }, () => {});
    if (!set.items.length) this._drop(set.id);
    return this._public(set);
  }

  /** O arquivo de uma imagem de um lote (para mostrar ou usar), ou null. */
  file(setId, name) {
    if (!SET_RE.test(String(setId)) || !NAME_RE.test(String(name))) return null;
    const s = this.sets.get(setId);
    const it = s?.items.find((x) => x.name === name);
    return it && fs.existsSync(it.file) ? it.file : null;
  }

  /** Como file(), mas com o erro que a tela mostra. */
  need(setId, name) {
    const f = this.file(setId, name);
    if (!f) throw userError('Essa imagem não está mais disponível. Procure de novo.', 'GONE');
    return f;
  }

  /** Um lote que não vai mais ser usado (a escolha foi feita ou desistiram dela). */
  drop(setId) { this._drop(setId); }

  clear() {
    for (const id of [...this.sets.keys()]) this._drop(id);
  }
}

module.exports = { CoverPicks };
