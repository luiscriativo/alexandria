// Ler no navegador: o que as telas do Alexandria (o leitor de desktop) precisam, servido a
// partir do acervo do HD em vez do canal do Telegram.
//
//  - O acervo no formato que o leitor conhece (capa e arquivo com um identificador; aqui o
//    identificador é o da própria obra).
//  - Abrir uma obra com o mesmo código do leitor (shared/books.js): HQ extraída página a
//    página, PDF servido por trechos, livro inteiro. A diferença é que o arquivo já está no
//    disco — não há o que baixar antes.
//  - Progresso de leitura guardado no servidor: você continua de onde parou em qualquer
//    navegador.
//  - Baixar a obra pelo navegador, com um nome legível.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { StreamServer } = require('./shared/stream-server');
const { BookOpener } = require('./shared/books');
const { ProgressStore } = require('./shared/progress-store');
const { FavoritesStore } = require('./shared/favorites-store');
const { downloadName } = require('./shared/work-names');
const { MIME } = require('./shared/formats');
const { SCHEMA_VERSION } = require('./shared/schema');
const { userError } = require('./shared/errors');

/** Quantas obras ficam abertas ao mesmo tempo (abas lendo agora + as que foram fechadas sem avisar). */
const MAX_OPEN = 4;

/** O servidor de arquivos do leitor, montado dentro do servidor web (em /stream) em vez de ter porta própria. */
class EmbeddedStream extends StreamServer {
  constructor(prefix = '/stream') {
    super({ resolveFile: async () => { throw userError('Arquivo não encontrado.', 'NOT_FOUND'); }, resolveImage: async () => null });
    this.prefix = prefix;
    // Aqui as telas e os arquivos têm a mesma origem: nenhum outro site precisa (nem deve) ler isto
    this.cors = false;
  }

  base() { return this.prefix; }
}

class Reading extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library-store').LibraryStore} o.store
   * @param {string} o.configDir
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ store, configDir, log = () => {} }) {
    super();
    this.store = store;
    this.configDir = configDir;
    this.log = log;
    this.stream = new EmbeddedStream();
    // Fontes, mapas de caracteres e decodificadores do PDF.js que o leitor busca com fetch()
    this.pdfjsBase = this.stream.addStatic('pdfjs', path.dirname(require.resolve('pdfjs-dist/package.json')));
    // Páginas extraídas das últimas HQs abertas: no disco do servidor (o HD pode dormir), poucas de cada vez
    this.pagesDir = path.join(configDir, 'cache', 'paginas');
    try { fs.rmSync(this.pagesDir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* sobra de antes: o leitor apaga ao abrir outras */ }
    const self = this;
    // O leitor espera um "cache" de cópias para ler; aqui a cópia é o próprio arquivo do acervo
    this.cache = {
      inUse: new Set(),
      // previewKey/previewFile: um arquivo aberto só para conferir (visualização de Gerenciar)
      key: (w) => w.previewKey || `${w.id}-${w.local?.size || 0}`,
      isCached: () => true,
      pathFor: (w) => w.previewFile || self.filePath(w),
      ensure: async (w) => w.previewFile || self.filePath(w),
      remove() {},
    };
    this.opener = new BookOpener({ cache: this.cache, stream: this.stream, pagesDir: this.pagesDir });
    // Obras abertas agora: chave → { promise, book, users, last, pages }. No navegador a mesma
    // obra pode estar aberta em duas abas, e uma aba fechada no X nunca avisa que saiu.
    this.opened = new Map();
    this.opener.on('pages', (p) => {
      const e = this.opened.get(p.key);
      if (e) e.pages = p;
      this.emit('pages', p);
    });
    this.personal = new Map(); // de quem ('' = administrador, ou o id do usuário) → { progress, favorites }
    this.personalFor = null;
    this.remoteWorks = () => []; // obras que só existem no canal do Telegram (o servidor liga isto)
  }

  // ── Acervo no formato do leitor ──────────────────────────────────────────

  /** A obra do HD como o leitor a entende. Arquivo sumido vira "sem arquivo" (ele avisa em vez de tentar abrir). */
  readerWork(w) {
    const { local, missing, ...rest } = w;
    const ref = (file, size, format) => ({ messageId: w.id, size: size || 0, mimeType: MIME[format] || 'application/octet-stream', name: file });
    return {
      ...rest,
      cover: local?.cover ? { messageId: w.id, width: local.coverWidth || 0, height: local.coverHeight || 0 } : null,
      file: missing || !local ? null : ref(local.file, local.size, w.format),
      alternates: (local?.alternates || []).map((a) => ({ ...ref(a.file, a.size, a.format), format: a.format, pages: a.pages || 0, sourceName: a.sourceName || '', fingerprint: a.fingerprint || '' })),
    };
  }

  /**
   * Uma obra que só está no canal do Telegram: aparece na biblioteca (com a capa de lá), mas
   * não abre para ler — antes é preciso trazê-la para o HD.
   */
  remoteWork(r) {
    const { file, cover, alternates, ...rest } = r;
    return { ...rest, cover: cover ? { messageId: `canal-${cover.messageId}`, width: cover.width || 0, height: cover.height || 0 } : null, file: null, alternates: [], remote: true, remoteSize: file?.size || 0, remoteReady: !!file };
  }

  /** O estado do acervo como o leitor recebe do catálogo do canal. */
  catalogState({ remote: withRemote = true } = {}) {
    if (!this.store.loaded) return { status: 'error', catalog: null, warnings: [], error: 'A biblioteca não está ligada. Abra o Painel para conferir o HD.', checkedAt: Date.now(), fromCache: false };
    const c = this.store.publicCatalog();
    const remote = withRemote ? this.remoteWorks() || [] : [];
    if (!c.works.length && !remote.length) return { status: 'no-catalog', catalog: null, warnings: [], error: null, checkedAt: Date.now(), fromCache: false };
    // A descrição de uma série que só existe no canal também vem de lá
    const series = [...c.series, ...(this.remoteSeries?.() || []).filter((s) => !c.series.some((x) => x.name.trim().toLowerCase() === s.name.trim().toLowerCase()))];
    return {
      status: 'ready', warnings: [], error: null, checkedAt: Date.now(), fromCache: false,
      catalog: { schemaVersion: SCHEMA_VERSION, revision: 0, updatedAt: c.updatedAt, works: [...c.works.map((w) => this.readerWork(w)), ...remote.map((r) => this.remoteWork(r))], series },
    };
  }

  _work(id) {
    const w = this.store.getWork(id);
    if (!w) throw userError('Esta obra não está mais no acervo.', 'NOT_FOUND');
    return w;
  }

  /** Caminho do arquivo da obra no HD (o principal, ou o de outro formato). Confere se ele está lá. */
  filePath(w, format = null) {
    const alt = format && format !== w.format ? (w.local?.alternates || []).find((a) => a.format === format) : null;
    if (format && format !== w.format && !alt) throw userError('Esta obra não tem esse formato.', 'NOT_FOUND');
    const file = path.join(this.store.dirOf(w), alt ? alt.file : w.local.file);
    if (!fs.existsSync(file)) throw userError('O arquivo desta obra não foi encontrado no HD. Confira se o HD está ligado; no Acervo, "Conferir com o HD" mostra o que saiu do lugar.', 'MISSING');
    return file;
  }

  // ── Abrir para ler ───────────────────────────────────────────────────────

  /**
   * Abre a obra para ler. Abrir de novo o que já está aberto (outra aba, outro navegador) reusa
   * o que está pronto em vez de recomeçar a extração das páginas debaixo de quem está lendo.
   */
  async open(id) {
    const w = this._work(id);
    this.filePath(w); // erro claro antes de o leitor tentar
    return this._open(this.cache.key(w), { ...w, file: { messageId: w.id, size: w.local.size } });
  }

  /**
   * Abre um arquivo só para conferir (a visualização de Gerenciar): uma obra do acervo — o
   * arquivo principal ou outro formato — ou um arquivo que ainda está na entrada. É a mesma
   * abertura da leitura, com uma chave própria; quem abre assim não guarda progresso.
   */
  async openFile({ key, file, format, work }) {
    if (!fs.existsSync(file)) throw userError('O arquivo não foi encontrado no HD.', 'MISSING');
    return this._open(key, { ...work, format, previewKey: key, previewFile: file, file: { messageId: key, size: fs.statSync(file).size } });
  }

  async _open(key, w) {
    let e = this.opened.get(key);
    if (e?.pages?.error) { this._drop(key); e = null; } // a extração tinha falhado: tenta de novo
    const reused = !!e;
    if (!e) {
      e = { promise: null, book: null, users: 0, last: 0, pages: null };
      // O leitor só confere se "file" existe; o resto ele pega do cache local acima
      e.promise = this.opener.open(w).then((book) => { e.book = book; return book; });
      this.opened.set(key, e);
      e.promise.catch(() => { if (this.opened.get(key) === e) this.opened.delete(key); });
    }
    e.users++;
    e.last = Date.now();
    const book = await e.promise;
    // Quem chegou depois não viu os avisos de páginas prontas: repete o último
    if (reused && e.pages) setImmediate(() => { if (this.opened.get(key) === e) this.emit('pages', e.pages); });
    this._trimOpen(key);
    return book;
  }

  /** Quem lia saiu. A obra só fecha de verdade quando ninguém mais está com ela aberta. */
  close(key) {
    const e = this.opened.get(key);
    if (!e) { this.opener.close(key); return; }
    e.users--;
    if (e.users <= 0) this._drop(key);
  }

  /** Uma página desta obra acabou de ser pedida: ela está em uso. */
  touch(key) {
    const e = this.opened.get(key);
    if (e) e.last = Date.now();
  }

  _drop(key) {
    this.opened.delete(key);
    this.opener.close(key);
  }

  /**
   * Aba fechada no X não avisa que saiu: sem um limite, as páginas extraídas de cada HQ lida
   * ficariam para sempre no disco do servidor. Ficam abertas só as usadas mais recentemente.
   */
  _trimOpen(keepKey) {
    if (this.opened.size <= MAX_OPEN) return;
    const old = [...this.opened.entries()].filter(([k]) => k !== keepKey).sort((a, b) => a[1].last - b[1].last);
    for (const [k] of old.slice(0, this.opened.size - MAX_OPEN)) this._drop(k);
  }

  assets() { return { ok: true, pdfjs: this.pdfjsBase }; }

  // ── Progresso de leitura e favoritos ─────────────────────────────────────

  /**
   * São de cada biblioteca (HD) — trocar de HD não mistura as leituras — e de cada pessoa: o
   * administrador e cada usuário do visualizador têm os seus.
   */
  _personal(userId = null) {
    const id = this.store.libraryId;
    if (!id) return null;
    if (this.personalFor !== id) {
      this.flush();
      this.personal.clear();
      this.personalFor = id;
    }
    const who = /^[0-9a-f]{1,32}$/.test(String(userId || '')) ? String(userId) : '';
    if (!this.personal.has(who)) {
      const tail = `${id.slice(0, 8)}${who ? `-${who}` : ''}.json`;
      this.personal.set(who, { progress: new ProgressStore(this.configDir, `leitura-${tail}`), favorites: new FavoritesStore(this.configDir, `favoritos-${tail}`) });
    }
    return this.personal.get(who);
  }

  progressAll(userId) { return this._personal(userId)?.progress.all() || {}; }
  progressUpdate(id, pos, userId) { return this._personal(userId)?.progress.update(id, pos) || null; }
  progressFinished(id, finished, userId) { return this._personal(userId)?.progress.setFinished(id, finished) || null; }
  favoritesAll(userId) { return this._personal(userId)?.favorites.all() || {}; }
  favoriteSet(id, on, userId) { return this._personal(userId)?.favorites.set(id, on) || {}; }

  /** O usuário foi removido: o progresso de leitura e os favoritos dele saem junto. */
  forgetUser(userId) {
    const who = String(userId || '');
    if (!/^[0-9a-f]{1,32}$/.test(who)) return;
    for (const store of Object.values(this.personal.get(who) || {})) clearTimeout(store.saveTimer);
    this.personal.delete(who);
    let names = [];
    try { names = fs.readdirSync(this.configDir); } catch { names = []; }
    for (const n of names) if (/^(leitura|favoritos)-/.test(n) && n.endsWith(`-${who}.json`)) fs.rmSync(path.join(this.configDir, n), { force: true });
  }

  // ── Baixar pelo navegador ────────────────────────────────────────────────

  /** O arquivo de uma obra para baixar: { file, name, size, mimeType }. */
  download(id, format = null) {
    const w = this._work(id);
    const file = this.filePath(w, format);
    const fmt = format || w.format;
    return { file, name: downloadName({ ...w, format: fmt }), size: fs.statSync(file).size, mimeType: MIME[fmt] || 'application/octet-stream' };
  }

  flush() { for (const p of this.personal.values()) for (const s of Object.values(p)) if (s.saveTimer) s.flush(); }

  shutdown() {
    this.opened.clear();
    this.opener.closeAll();
    this.flush();
    try { fs.rmSync(this.pagesDir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* fica para a próxima vez que ligar */ }
  }
}

module.exports = { Reading, EmbeddedStream, MAX_OPEN };
