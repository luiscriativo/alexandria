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
const archive = require('./archive');
const { openRemoteZip } = require('./remote-zip');
const { isImageName } = require('./formats');
const { COMIC_FORMATS, MIME } = require('./formats');
const { friendlyError, isCancel } = require('./errors');

const KEEP_PAGE_DIRS = 8;
const READ_AHEAD = 4; // páginas buscadas à frente da que está na tela (streaming)

class BookOpener extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library').ReadingCache} o.cache
   * @param {import('./shared/stream-server').StreamServer} o.stream
   * @param {string} o.pagesDir
   * @param {boolean} [o.streamComics]  HQ em CBZ que não está no aparelho abre por streaming: só as
   *                                    páginas pedidas são buscadas no canal (app de Android)
   */
  constructor({ cache, stream, pagesDir, streamComics = false }) {
    super();
    this.streamComics = !!streamComics;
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

    if (this.streamComics && work.format === 'cbz' && !this.cache.isCached(work)) {
      try { return await this._openStreaming(work, key); } catch (err) {
        if (isCancel(err) || err.friendly) throw err;
        // ZIP fora do comum (índice que o leitor remoto não entende): abre do jeito de sempre, baixando inteiro
      }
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
      throw Object.assign(new Error(archive.noPagesText(listing)), { friendly: true });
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

  /**
   * CBZ direto do canal: lê o índice (um pedido para o fim do arquivo) e busca cada página
   * quando ela é pedida, mais algumas à frente. Nada do arquivo inteiro é baixado nem guardado;
   * as páginas já vistas ficam na pasta de páginas, como as das outras HQs.
   */
  async _openStreaming(work, key) {
    const ac = new AbortController();
    const source = await this.cache.telegram.fileSource(Number(work.file.messageId));
    const zip = await openRemoteZip(source, { signal: ac.signal });
    const all = zip.entries;
    const pages = archive.sortPages(all.filter((e) => isImageName(e.name) && !archive.isJunk(e.name) && e.size !== 0).map((e) => e.name));
    if (!pages.length) {
      zip.close();
      // Páginas em compactados de dentro (capítulos): não dá para buscar página a página; abre baixando inteiro
      if (all.some((e) => archive.isInnerArchive(e.name))) throw new Error('NESTED_ARCHIVE');
      throw Object.assign(new Error('Nenhuma página (imagem) foi encontrada dentro deste arquivo.'), { friendly: true });
    }
    const dir = path.join(this.pagesDir, key);
    fs.mkdirSync(dir, { recursive: true });
    const target = (i) => path.join(dir, archive.pageFileName(i, pages[i]));
    const loading = new Map(); // página → busca em andamento
    const failed = new Set();
    const load = (i) => {
      if (i < 0 || i >= pages.length || ac.signal.aborted || loading.has(i)) return loading.get(i) || null;
      const out = target(i);
      const p = (async () => {
        if (!fs.existsSync(out)) {
          const buf = await zip.read(pages[i]);
          if (ac.signal.aborted) return;
          fs.writeFileSync(`${out}.part`, buf);
          fs.renameSync(`${out}.part`, out);
        }
        this.stream.pageReady(key, i, out);
      })().catch((err) => {
        loading.delete(i);
        if (ac.signal.aborted || isCancel(err)) return;
        // Uma segunda tentativa; se falhar de novo, só esta página fica sem abrir
        if (!failed.has(i)) { failed.add(i); return load(i); }
        this.stream.pageMissed(key, i);
      });
      loading.set(i, p);
      return p;
    };
    const want = (i) => { load(i); for (let n = 1; n <= READ_AHEAD; n++) load(i + n); };
    const { base } = this.stream.openBook(key, pages.length, { onWant: want });
    this.open_.set(key, { ac, file: null, zip });
    fs.utimes(dir, new Date(), new Date(), () => {});
    this.trimPageDirs(key);
    want(0);
    return { type: 'pages', key, base, count: pages.length, streaming: true, names: pages.map((n) => path.posix.basename(n.replace(/\\/g, '/'))) };
  }

  close(key) {
    const o = this.open_.get(key);
    if (!o) return;
    o.ac.abort();
    o.zip?.close();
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
