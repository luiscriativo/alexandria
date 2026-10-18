// Abrir uma obra para ler.
//
//  HQ (CBZ/CBR/CB7/CBT) → baixa para o cache, lista as páginas e extrai uma a uma para uma
//                         pasta; o leitor recebe os endereços das páginas na hora e cada uma
//                         aparece assim que fica pronta.
//  PDF                  → abre direto do canal por trechos (o PDF.js pede só as páginas que
//                         mostra); se já está no cache, abre do disco.
//  EPUB/MOBI/AZW3/FB2   → baixa para o cache (são pequenos) e o leitor abre o arquivo inteiro.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const archive = require('./shared/archive');
const { COMIC_FORMATS, MIME } = require('./shared/formats');
const { friendlyError, isCancel } = require('./shared/errors');

const KEEP_PAGE_DIRS = 8;

class BookOpener extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library').ReadingCache} o.cache
   * @param {import('./shared/stream-server').StreamServer} o.stream
   * @param {string} o.pagesDir
   */
  constructor({ cache, stream, pagesDir }) {
    super();
    this.cache = cache;
    this.stream = stream;
    this.pagesDir = pagesDir;
    this.open_ = new Map(); // key → { ac, file }
  }

  async open(work) {
    if (!work?.file) throw Object.assign(new Error('Esta obra ainda está sendo enviada pelo Admin. Tente daqui a pouco.'), { friendly: true });
    const key = this.cache.key(work);
    this.close(key);

    if (work.format === 'pdf') {
      if (this.cache.isCached(work)) {
        const file = this.cache.pathFor(work);
        this.cache.inUse.add(file);
        this.open_.set(key, { ac: new AbortController(), file });
        return { type: 'pdf', key, url: this.stream.registerLocal(file, MIME.pdf), local: true };
      }
      this.open_.set(key, { ac: new AbortController(), file: null });
      return { type: 'pdf', key, url: this.stream.fileUrl(work.file.messageId, MIME.pdf), local: false, size: work.file.size };
    }

    const file = await this.cache.ensure(work);
    this.cache.inUse.add(file);

    if (!COMIC_FORMATS.has(work.format)) {
      this.open_.set(key, { ac: new AbortController(), file });
      return { type: 'ebook', key, url: this.stream.registerLocal(file, MIME[work.format]), format: work.format, name: path.basename(file) };
    }

    let listing;
    try {
      listing = await archive.listPages(file, work.format);
    } catch (err) {
      this.cache.inUse.delete(file);
      const human = archive.archiveError(err);
      // Arquivo do cache estragado (download interrompido de outro jeito): apaga para baixar de novo
      if (human && /corrompido/.test(human)) this.cache.remove(work);
      throw Object.assign(new Error(human || friendlyError(err)), { friendly: true });
    }
    if (!listing.pages.length) {
      this.cache.inUse.delete(file);
      throw Object.assign(new Error('Nenhuma página (imagem) foi encontrada dentro deste arquivo.'), { friendly: true });
    }
    const ac = new AbortController();
    this.open_.set(key, { ac, file });
    const { base } = this.stream.openBook(key, listing.pages.length);
    const dir = path.join(this.pagesDir, key);
    let ready = 0;
    const total = listing.pages.length;
    const t0 = Date.now();
    archive.extractPages(file, dir, {
      format: work.format, pages: listing.pages, signal: ac.signal,
      onPage: (i, p) => {
        ready++;
        this.stream.pageReady(key, i, p);
        if (ready === total || ready % 4 === 0) this.emit('pages', { key, ready, total, ms: Date.now() - t0 });
      },
    }).then(() => {
      fs.utimes(dir, new Date(), new Date(), () => {});
      this.trimPageDirs(key);
    }).catch((err) => {
      if (isCancel(err) || ac.signal.aborted) return;
      const msg = archive.archiveError(err) || friendlyError(err);
      this.stream.bookFailed(key, msg);
      this.emit('pages', { key, ready, total, error: msg });
    });
    return { type: 'pages', key, base, count: total, names: listing.pages.map((p) => path.posix.basename(p.name.replace(/\\/g, '/'))) };
  }

  close(key) {
    const o = this.open_.get(key);
    if (!o) return;
    o.ac.abort();
    if (o.file) this.cache.inUse.delete(o.file);
    this.open_.delete(key);
    this.stream.closeBook(key);
  }

  closeAll() { for (const k of [...this.open_.keys()]) this.close(k); }

  /** Guarda as páginas extraídas das últimas HQs abertas (reabrir é instantâneo); apaga as outras. */
  trimPageDirs(keepKey) {
    let dirs;
    try { dirs = fs.readdirSync(this.pagesDir).map((d) => ({ d, t: fs.statSync(path.join(this.pagesDir, d)).mtimeMs })); } catch { return; }
    dirs.sort((a, b) => b.t - a.t);
    for (const { d } of dirs.slice(KEEP_PAGE_DIRS)) {
      if (d === keepKey || this.open_.has(d)) continue;
      fs.rm(path.join(this.pagesDir, d), { recursive: true, force: true, maxRetries: 3 }, () => {});
    }
  }

  pagesSize() {
    let n = 0;
    try {
      for (const d of fs.readdirSync(this.pagesDir)) for (const f of fs.readdirSync(path.join(this.pagesDir, d))) n += fs.statSync(path.join(this.pagesDir, d, f)).size;
    } catch { /* vazio */ }
    return n;
  }

  clearPages() {
    for (const k of [...this.open_.keys()]) this.close(k);
    fs.rmSync(this.pagesDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { BookOpener };
