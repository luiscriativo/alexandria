// Importação pela pasta "entrada" da biblioteca.
//
// No desktop você arrasta os arquivos para a janela. Aqui os arquivos chegam pela rede (ou
// pelo navegador) à pasta entrada/; o servidor acha as obras, monta a ficha e a capa de cada
// uma (o mesmo importador do Admin) e GUARDA NO ACERVO, na hora, o que não depende de você:
// cada arquivo é MOVIDO para a pasta da obra — dentro do mesmo HD, instantâneo. Na lista fica
// só o que espera uma decisão (obra repetida para escolher, arquivo que não pôde ser lido ou
// guardado); para esses, "Guardar no acervo" continua sendo um botão.
//
//  - Arquivo que ainda está sendo copiado (mudou há poucos segundos) espera a próxima busca.
//  - A lista vive no servidor e fica gravada: fechar a aba ou reiniciar o app não a perde.
//  - "Tirar da lista" não apaga nada: o arquivo fica na entrada e é ignorado até mudar.
//  - "Apagar da entrada" tira da lista e leva o arquivo para a lixeira da biblioteca (30 dias).
//  - Nada fica esquecido na entrada: o mesmo arquivo que já está no acervo não entra de novo —
//    ao guardar, sai da lista e a cópia vai para a lixeira.
//  - Obra repetida (shared/duplicates.js, o mesmo critério do Admin): outra versão no mesmo
//    formato pede a sua escolha (o arquivo que não fica vai para a lixeira); outro formato
//    entra na mesma obra, como mais um arquivo.
//  - O que você arrasta para a página é gravado aqui mesmo, na entrada (upload).
//  - Obra que já está no canal do Telegram (e não no HD): "é a mesma obra" guarda o arquivo
//    no HD ligado à obra do canal, com a ficha de lá, em vez de criar outra.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const importer = require('./shared/importer');
const archive = require('./shared/archive');
const covers = require('./shared/covers');
const duplicates = require('./shared/duplicates');
const wm = require('./shared/work-meta');
const coverCompare = require('./shared/cover-compare');
const fileCheck = require('./shared/file-check');
const fileQuality = require('./shared/file-quality');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, userError, isCancel } = require('./shared/errors');
const { relTo, isInside, safeSegment, existingName } = require('./library-paths');
const { asSlots } = require('./library-store');

class Inbox extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library-volume').LibraryVolume} o.library
   * @param {import('./library-store').LibraryStore} o.store
   * @param {object} o.imaging
   * @param {string} o.configDir
   * @param {number} [o.settleMs]   tempo sem mudar para um arquivo ser considerado completo
   * @param {boolean} [o.auto]      guardar direto no acervo o que não espera uma decisão
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ library, store, imaging, configDir, settleMs = 15000, auto = true, log = () => {} }) {
    super();
    this.library = library;
    this.store = store;
    this.imaging = imaging;
    this.configDir = configDir;
    this.settleMs = settleMs;
    this.auto = auto;
    this.recent = new Set(); // obras criadas na busca em andamento (para o melhor formato virar o principal)
    this.log = log;
    this.drafts = [];
    this.skipped = [];
    this.ignored = new Set();
    this.edited = new Map(); // id do rascunho → Set dos campos mexidos à mão
    this.waiting = 0;        // arquivos que ainda estão chegando
    this.progress = null;    // { stage: 'scanning' | 'analyzing' | 'saving', done, total, current }
    this.busy = null;        // uma operação por vez (procurar e guardar mexem nos mesmos arquivos)
    this.ac = null;
    this.libraryId = null;
    this.saveTimer = null;
    this.scannedAt = null;
    this.complete = new Set(); // arquivos recebidos pelo navegador: já chegaram inteiros, não precisam esperar
    this.channelWorks = () => []; // obras que só existem no canal do Telegram (o servidor liga isto)
    this.qualityStore = null;     // as medidas das versões repetidas e as páginas de amostra (shared/file-quality.js)
    this.measuring = false;
    this.measureTimer = null;
  }

  /** As obras do acervo no formato que a comparação de repetidas espera. */
  _works() { return this.store.works.map(asSlots); }

  /** Obras repetidas: contra o acervo, contra a própria lista e contra o que só existe no canal do Telegram. */
  _dups() {
    const remote = this.channelWorks() || [];
    const dups = duplicates.findDuplicates(this.drafts, remote.length ? [...this._works(), ...remote] : this._works());
    if (!remote.length) return dups;
    const byId = new Map(remote.map((r) => [r.id, r]));
    for (const d of this.drafts) {
      const m = dups.get(d.id);
      const r = m?.workId && byId.get(m.workId);
      if (!r) continue;
      // Já está no canal: ou é a mesma obra (entra no HD ligada à do canal), ou é outra. O mesmo
      // arquivo é a mesma obra sem perguntar; parecida (outro arquivo, outro formato) espera a escolha.
      const resolution = ['link', 'new'].includes(d.resolution) ? d.resolution : m.type === 'same' ? 'link' : null;
      dups.set(d.id, { ...m, channel: true, channelWork: r, resolution, action: resolution || 'ask', promote: false });
    }
    return dups;
  }

  get dir() { return path.join(this.library.dir, 'entrada'); }
  get coverDir() { return path.join(this.library.dir, '.rascunhos', 'capas'); }
  _file() { return path.join(this.configDir, `importacao-${this.libraryId.slice(0, 8)}.json`); }

  // ── Estado ───────────────────────────────────────────────────────────────

  _public(d, dups) {
    const m = dups?.get(d.id);
    return {
      ...d, edited: [...(this.edited.get(d.id) || [])],
      quality: this._publicQuality(d),
      rel: relTo(this.dir, d.path),
      duplicateOf: m ? {
        type: m.type, action: m.action, title: m.title, channel: !!m.channel, workId: m.workId || null, draftId: m.draftId || null, promote: !!m.promote, slot: m.slot || null,
        existing: m.existing ? { format: m.existing.format, size: m.existing.size || 0, pages: m.existing.pages || 0, name: m.existing.name || '' } : null,
      } : null,
    };
  }

  publicState() {
    const dups = this._dups();
    return {
      available: this.library.current().state === 'ok',
      folder: this.dir,
      drafts: this.drafts.map((d) => this._public(d, dups)),
      skipped: this.skipped.slice(0, 200),
      waiting: this.waiting,
      ignored: this.ignored.size,
      progress: this.progress,
      scannedAt: this.scannedAt,
    };
  }

  _emitState() { this.emit('state', this.publicState()); this._compareSoon(); this._measureSoon(); }

  // ── Repetidas: qual das duas versões é a melhor? ─────────────────────────
  //
  // Para as repetidas que esperam escolha (mesmo formato, outro arquivo), o servidor mede as duas
  // versões (shared/file-quality.js) e diz qual é a melhor: numa HQ, a página com mais detalhe de
  // verdade e menos compressão; num livro de texto, o texto mais completo e mais bem montado. Os
  // dois arquivos estão no HD, então a medida é sempre do arquivo inteiro. O resultado fica no
  // rascunho (quality) e a tela usa para a sugestão; as medidas ficam guardadas pela impressão
  // digital do arquivo e as páginas de amostra numa pasta com limite.

  _qualities() { return (this.qualityStore = this.qualityStore || new fileQuality.QualityStore(path.join(this.configDir, 'comparar'))); }

  _qualityHooks() {
    return {
      imageMetrics: (image) => this.imaging.imageMetrics(image),
      pageGray: (image) => this.imaging.tinyGray(image),
      pdfPage: this.imaging.pdfPage ? (source, index, withImage) => this.imaging.pdfPage(source.file, index, withImage) : null,
    };
  }

  /** O arquivo que já estava: outro rascunho da lista ou o arquivo da obra no HD. */
  _existingTarget(m) {
    if (m.draftId) {
      const o = this.drafts.find((x) => x.id === m.draftId);
      return o && !o.folder && !o.error && o.path ? { key: o.fingerprint || o.key, ext: o.format, file: o.path } : null;
    }
    const w = m.workId ? this.store.getWork(m.workId) : null;
    if (!w?.local) return null;
    const format = m.existing?.format || w.format;
    const alt = m.slot && m.slot !== 'main' ? (w.local.alternates || []).find((a) => a.format === format) : null;
    const rel = alt ? alt.file : w.local.file;
    if (!rel) return null;
    const file = path.join(this.store.dirOf(w), rel);
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    return { key: (alt ? alt.fingerprint : w.fingerprint) || `f:${file}|${st.size}|${Math.round(st.mtimeMs)}`, ext: format, file };
  }

  /** O que muda a comparação de um rascunho: os dois arquivos. */
  _versionKey(d, m) {
    if (!m || m.type !== 'version' || m.action !== 'ask' || m.channel || d.folder || d.error || !d.path) return null;
    const t = this._existingTarget(m);
    return t ? `${d.fingerprint || d.key}|${t.key}` : null;
  }

  _measureSoon() {
    if (this.measureTimer || this.measuring) return;
    this.measureTimer = setTimeout(() => { this.measureTimer = null; this.measureVersions().catch((err) => this.log(`medir versões: ${friendlyError(err)}`)); }, 600);
    this.measureTimer.unref?.();
  }

  /** Mede as versões das repetidas que ainda não foram medidas, uma por vez. */
  async measureVersions() {
    if (this.measuring || !this.imaging?.imageMetrics || this.library.current().state !== 'ok') return;
    this.measuring = true;
    try {
      // Uma medida que ficou pela metade (o servidor parou no meio) recomeça
      for (const x of this.drafts) if (x.quality?.state === 'measuring') delete x.quality;
      for (;;) {
        const dups = this._dups();
        let dropped = false;
        // Quem deixou de ser uma repetida à espera de escolha não guarda a comparação
        for (const x of this.drafts) if (x.quality && x.quality.key !== this._versionKey(x, dups.get(x.id))) { delete x.quality; dropped = true; }
        const d = this.drafts.find((x) => !x.quality && this._versionKey(x, dups.get(x.id)));
        if (!d) { if (dropped) { this._scheduleSave(); this.emit('state', this.publicState()); } return; }
        const m = dups.get(d.id);
        const key = this._versionKey(d, m);
        d.quality = { key, state: 'measuring' };
        this.emit('state', this.publicState());
        let r;
        try {
          r = await fileQuality.compareVersions({ store: this._qualities(), hooks: this._qualityHooks(), fresh: { key: d.fingerprint || d.key, ext: d.format, file: d.path }, old: this._existingTarget(m) });
        } catch (err) { r = { state: 'failed', error: friendlyError(err) }; }
        if (this.drafts.includes(d) && d.quality?.key === key) d.quality = { key, ...r };
        this._scheduleSave();
        this.emit('state', this.publicState());
      }
    } finally { this.measuring = false; }
  }

  /** A comparação como a tela recebe: as páginas de amostra viram endereços (/media/rascunho/<id>/amostra-…). */
  _publicQuality(d) {
    const q = d.quality;
    if (!q) return null;
    if (!q.pair) return q;
    const side = (name, s) => ({ index: s.index, width: s.width, height: s.height, url: `/media/rascunho/${encodeURIComponent(d.id)}/amostra-${name}?v=${encodeURIComponent(path.basename(s.file || ''))}` });
    return { ...q, pair: { old: side('antiga', q.pair.old), fresh: side('nova', q.pair.fresh), matched: q.pair.matched } };
  }

  /** O arquivo de uma página de amostra da comparação de um rascunho (side: 'antiga' | 'nova'), ou null. */
  sampleFile(id, side) {
    const pair = this.drafts.find((d) => d.id === id)?.quality?.pair;
    const file = pair ? (side === 'antiga' ? pair.old : side === 'nova' ? pair.fresh : null)?.file : null;
    // Só o que está na pasta das páginas de amostra
    return file && isInside(file, this._qualities().samplesDir) ? file : null;
  }

  // ── Repetidas: as duas capas são a mesma imagem? ─────────────────────────
  //
  // Só para as repetidas que esperam escolha (mesmo formato, outro arquivo), depois que a lista
  // muda e sem segurar nada: o resultado fica no rascunho (coverMatch) e a tela usa para sugerir
  // "manter as duas" quando as capas são bem diferentes. As duas capas estão no HD.

  _compareSoon() {
    if (this.compareTimer || this.comparing) return;
    this.compareTimer = setTimeout(() => { this.compareTimer = null; this.compareCovers().catch((err) => this.log(`comparar capas: ${friendlyError(err)}`)); }, 300);
    this.compareTimer.unref?.();
  }

  /** O arquivo do acervo de uma repetida abre? Para a sugestão não mandar ficar com um que não abre. */
  async _checkExisting(d, m) {
    const w = m?.type === 'version' && m.action === 'ask' && !m.channel && m.workId ? this.store.getWork(m.workId) : null;
    const file = w?.local?.file ? path.join(this.store.dirOf(w), w.local.file) : null;
    if (!file) { if (d.existingCheck) { delete d.existingCheck; return true; } return false; }
    let st;
    try { st = fs.statSync(file); } catch { return false; }
    const key = `${file}|${st.size}|${Math.round(st.mtimeMs)}`;
    if (d.existingCheck?.key === key) return false;
    let r;
    try { r = await fileCheck.checkLocal(file, w.format); } catch { return false; }
    d.existingCheck = { key, ok: !!r.ok, reason: r.ok ? null : r.reason, junk: !!r.trailingJunk };
    return true;
  }

  /** Compara as capas das repetidas que ainda não foram comparadas. Devolve quantas mudaram. */
  async compareCovers() {
    if (this.comparing || this.library.current().state !== 'ok') return 0;
    this.comparing = true;
    let changed = 0;
    try {
      const dups = this._dups();
      for (const d of [...this.drafts]) {
        const m = dups.get(d.id);
        if (await this._checkExisting(d, m)) changed++;
        let other = null;
        if (this.imaging?.tinyGray && m?.type === 'version' && m.action === 'ask' && !m.channel) {
          if (m.workId) { const w = this.store.getWork(m.workId); if (w?.local?.cover) other = path.join(this.store.dirOf(w), w.local.cover); } else other = this.drafts.find((x) => x.id === m.draftId)?.cover?.file || null;
        }
        if (!other || !d.cover?.file) { if (d.coverMatch) { delete d.coverMatch; changed++; } continue; }
        const key = `${d.cover.file}|${other}`;
        if (d.coverMatch?.key === key) continue;
        const r = coverCompare.compare(await this.imaging.tinyGray(d.cover.file), await this.imaging.tinyGray(other));
        if (!r) continue; // uma das capas não pôde ser lida: fica a sugestão pelo tamanho
        d.coverMatch = { key, ...r };
        changed++;
      }
    } finally {
      this.comparing = false;
    }
    if (changed) { this._scheduleSave(); this.emit('state', this.publicState()); }
    return changed;
  }
  _setProgress(p) { this.progress = p; this.emit('progress', p); }

  _scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._save(), 500);
    this.saveTimer.unref?.();
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.libraryId) return;
    const edited = Object.fromEntries([...this.edited].map(([id, set]) => [id, [...set]]));
    try { writeJsonAtomic(this._file(), JSON.stringify({ libraryId: this.libraryId, drafts: this.drafts, ignored: [...this.ignored], edited, scannedAt: this.scannedAt })); } catch (err) { this.log(`não foi possível gravar a lista de importação: ${friendlyError(err)}`); }
  }

  flush() { if (this.saveTimer) this._save(); }

  /** Chave de um arquivo da entrada: muda se ele for trocado por outro com o mesmo nome. */
  _key(p, size, mtimeMs) { return `${relTo(this.dir, p)}|${size}|${Math.round(mtimeMs)}`; }

  /** Abre a lista gravada da biblioteca ligada (só o que continua igual na entrada). */
  load() {
    const st = this.library.current();
    if (st.state !== 'ok' && st.state !== 'readonly') return false;
    if (this.libraryId === st.id) return true;
    this.flush();
    this.libraryId = st.id;
    this.drafts = [];
    this.skipped = [];
    this.edited = new Map();
    this.ignored = new Set();
    const raw = readJson(this._file(), null);
    if (raw && raw.libraryId === st.id) {
      this.ignored = new Set(Array.isArray(raw.ignored) ? raw.ignored : []);
      this.scannedAt = raw.scannedAt || null;
      for (const d of Array.isArray(raw.drafts) ? raw.drafts : []) {
        if (!d || !d.key || !d.path) continue;
        const cur = this._stat(d.path, !!d.folder);
        if (!cur || this._key(d.path, cur.size, cur.mtimeMs) !== d.key) continue;
        if (d.cover?.file && !fs.existsSync(d.cover.file)) d.cover = null;
        this.drafts.push(d);
        if (raw.edited?.[d.id]) this.edited.set(d.id, new Set(raw.edited[d.id]));
      }
    }
    this._emitState();
    return true;
  }

  unload() {
    this.ac?.abort();
    this.flush();
    this.libraryId = null;
    this.drafts = [];
    this.skipped = [];
    this.waiting = 0;
    this._emitState();
  }

  /** Tamanho e data de um arquivo (ou de uma pasta de imagens: a soma e a imagem mais recente). */
  _stat(p, folder) {
    try {
      if (!folder) { const s = fs.statSync(p); return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null; }
      let size = 0;
      let mtimeMs = fs.statSync(p).mtimeMs;
      for (const f of importer.imagesIn(p)) { const s = fs.statSync(f); size += s.size; mtimeMs = Math.max(mtimeMs, s.mtimeMs); }
      return { size, mtimeMs };
    } catch { return null; }
  }

  _exclusive(fn) {
    const run = (this.busy || Promise.resolve()).then(fn);
    // A fila segue mesmo se esta operação falhar (quem chamou é que recebe o erro)
    const tail = run.then(() => {}, () => {}).finally(() => { if (this.busy === tail) this.busy = null; });
    this.busy = tail;
    return run;
  }

  // ── Procurar na entrada ──────────────────────────────────────────────────

  /**
   * Procura obras na pasta entrada e analisa as novas (formato, páginas, capa, dados). As
   * que saíram da pasta saem da lista. includeIgnored: volta a considerar as tiradas da lista.
   */
  scan({ includeIgnored = false } = {}) {
    return this._exclusive(async () => {
      this.library.assertWritable();
      if (!this.load()) throw userError('A biblioteca não está ligada.', 'LIBRARY_UNAVAILABLE');
      if (!this.store.loaded) this.store.load();
      fs.mkdirSync(this.dir, { recursive: true });
      if (includeIgnored) this.ignored.clear();
      const ac = new AbortController();
      this.ac = ac;
      const tally = newTally();
      try {
        this._setProgress({ stage: 'scanning', done: 0, total: 0, current: '' });
        const { entries, skipped } = await importer.scanPathsAsync([this.dir], { signal: ac.signal });
        // ".part" é um envio pelo navegador ainda em andamento: não é um arquivo recusado
        this.skipped = skipped.filter((x) => !/\.part$/i.test(x.path)).map((x) => ({ name: path.basename(x.path), rel: relTo(this.dir, x.path), reason: x.reason }));
        const now = Date.now();
        const current = new Map();
        this.waiting = 0;
        for (const e of entries) {
          const st = this._stat(e.path, !!e.folder);
          if (!st) continue;
          // Ainda sendo copiado para a pasta: fica para a próxima busca (o que veio pelo navegador já chegou inteiro)
          if (now - st.mtimeMs < this.settleMs && !this.complete.has(path.resolve(e.path))) { this.waiting++; continue; }
          current.set(this._key(e.path, st.size, st.mtimeMs), e);
        }
        // O que saiu da pasta (ou foi trocado) sai da lista
        const before = this.drafts.length;
        this.drafts = this.drafts.filter((d) => current.has(d.key));
        for (const id of [...this.edited.keys()]) if (!this.drafts.some((d) => d.id === id)) this.edited.delete(id);
        for (const k of [...this.ignored]) if (!current.has(k)) this.ignored.delete(k);
        const have = new Set(this.drafts.map((d) => d.key));
        const fresh = [...current].filter(([k]) => !have.has(k) && !this.ignored.has(k));
        if (before !== this.drafts.length || fresh.length) this._emitState();
        this.recent = new Set();
        // O que já estava na lista e não espera nada (de antes desta versão, ou de uma busca parada no meio)
        await this._auto(ac.signal, tally);
        let done = 0;
        for (const [key, e] of fresh) {
          if (ac.signal.aborted) break;
          this._setProgress({ stage: 'analyzing', done, total: fresh.length, current: e.name });
          const d = await importer.analyzeEntry(e, { imaging: this.imaging, saveCover: (input) => covers.prepareImage(input, this.coverDir, this.imaging, { source: 'arquivo' }), signal: ac.signal });
          if (ac.signal.aborted) break;
          d.key = key;
          // Pacote (um compactado com várias HQs ou livros dentro): cada arquivo de dentro sai para uma
          // pasta da entrada com o nome do pacote e entra como uma obra; o pacote vai para a lixeira.
          // Quem quiser uma obra só junta depois, no Acervo (Converter ou juntar).
          if (d.bundle?.length) {
            try {
              this._setProgress({ stage: 'analyzing', done, total: fresh.length, current: `${e.name} · separando ${d.bundle.length === 1 ? 'o arquivo' : `os ${d.bundle.length} arquivos`} de dentro` });
              const base = safeSegment(e.name.replace(/\.[a-z0-9]{2,5}$/i, ''), 100);
              let dir = path.join(path.dirname(e.path), base);
              for (let n = 2; fs.existsSync(dir); n++) dir = path.join(path.dirname(e.path), `${base} (${n})`);
              const files = await archive.extractFiles(e.path, d.format, d.bundle, dir, { signal: ac.signal });
              if (!files.length) throw userError('nenhum arquivo saiu de dentro dele', 'EMPTY');
              // Os arquivos de dentro entram no fim desta mesma busca (acabaram de ser gravados, mas estão inteiros)
              for (const f of files) {
                this.complete.add(path.resolve(f.file));
                const st = this._stat(f.file, false);
                if (st) fresh.push([this._key(f.file, st.size, st.mtimeMs), { path: f.file, name: path.basename(f.file), size: st.size, folder: false, from: e.name }]);
              }
              this.store.trashFromInbox(e.path);
              done++;
              continue;
            } catch (err) {
              if (isCancel(err) || ac.signal.aborted) break;
              d.error = `Este arquivo é um pacote, mas não foi possível separar o que há dentro dele: ${friendlyError(err)}`;
            }
          }
          if (e.from) d.notes.unshift(`Veio de dentro do pacote "${e.from}".`);
          // Arquivo consertado na leitura (ZIP com o final estragado): o tamanho mudou, a chave também
          if (d.repaired) { const now = this._stat(e.path, false); if (now) d.key = this._key(e.path, now.size, now.mtimeMs); }
          wm.fitToCatalog(d, this.store.works);
          this.drafts.push(d);
          done++;
          await this._auto(ac.signal, tally);
          // Só aparece na lista o que ficou esperando você
          if (this.drafts.includes(d)) this.emit('draft', this._public(d, this._dups()));
          this._scheduleSave();
        }
        this.scannedAt = Date.now();
      } catch (err) {
        if (!isCancel(err)) throw err;
      } finally {
        this.ac = null;
        this._setProgress(null);
        this._cleanCovers();
        this._save();
        this._emitState();
      }
      return { ...this.publicState(), auto: tally };
    });
  }

  stop() { this.ac?.abort(); }

  // ── Guardar direto ───────────────────────────────────────────────────────

  /**
   * Guarda no acervo tudo o que não espera uma decisão: obra nova, outro formato de uma obra,
   * a mesma obra que já está no canal, e a cópia de um arquivo que já está lá (vai para a
   * lixeira). O que falhou ao guardar não é tentado de novo sozinho. Soma o resultado em tally.
   */
  async _auto(signal, tally) {
    if (!this.auto || tally.error || signal?.aborted) return;
    let dups = this._dups();
    if (duplicates.preferBetterFormat(this.drafts, dups, this._works(), this.recent)) dups = this._dups();
    const { ids } = duplicates.autoPlan(this.drafts, dups, { blocked: (d) => (d.saveError ? 'failed' : null) });
    if (!ids.length) return;
    try {
      const r = await this._commit(ids, { signal, nested: true });
      tally.saved += r.saved; tally.linked += r.linked; tally.extras += r.extras; tally.replaced += r.replaced;
      tally.same += r.same.length;
      tally.failed.push(...r.failed);
    } catch (err) {
      if (isCancel(err)) throw err;
      // HD desligado no meio, sem espaço…: para de guardar sozinho nesta busca; a lista fica como está
      tally.error = friendlyError(err);
    }
  }

  /** Guarda direto agora (depois de você escolher o que fazer com uma repetida). Devolve o resultado. */
  autoNow() {
    return this._exclusive(async () => {
      const tally = newTally();
      if (!this.auto || this.library.current().state !== 'ok') return tally;
      const ac = new AbortController();
      this.ac = ac;
      try {
        await this._auto(ac.signal, tally);
      } catch (err) {
        if (!isCancel(err)) throw err;
      } finally {
        this.ac = null;
        this._cleanCovers();
        this._save();
        this._emitState();
      }
      return tally;
    });
  }

  /** Apaga as capas preparadas que nenhuma obra da lista usa mais. */
  _cleanCovers() {
    if (this.library.current().state !== 'ok') return;
    covers.cleanSuggestions(this.coverDir, this.drafts.map((d) => d.cover?.file).filter(Boolean));
  }

  // ── Mexer na lista ───────────────────────────────────────────────────────

  _draft(id) {
    const d = this.drafts.find((x) => x.id === id);
    if (!d) throw userError('Esta obra não está mais na lista.', 'NOT_FOUND');
    return d;
  }

  /** Muda campos de uma obra da lista; o que é mexido à mão fica marcado como editado por você. */
  update(id, patch) {
    const d = this._draft(id);
    const clean = wm.cleanMeta(patch, this.store.works);
    Object.assign(d.meta, clean);
    const edited = this.edited.get(id) || new Set();
    for (const k of Object.keys(clean)) { edited.add(k); d.sources[k] = 'manual'; }
    this.edited.set(id, edited);
    delete d.saveError;
    this._scheduleSave();
    return this._public(d, this._dups());
  }

  /**
   * O que fazer com uma obra repetida. same → 'skip' | 'new'; version → 'keep' (fica a que já
   * está; esta sai da lista) | 'replace' (fica esta; a antiga vai para a lixeira) | 'new' (as
   * duas, separadas); format → 'alternate' | 'primary' (este vira o arquivo principal) | 'new'.
   */
  resolve(id, resolution) {
    const d = this._draft(id);
    const m = this._dups().get(id);
    if (!m) return this.publicState();
    if (m.channel) {
      if (!['link', 'new'].includes(resolution)) throw userError('Opção inválida para esta obra.', 'INVALID');
      d.resolution = resolution;
      this._scheduleSave();
      this._emitState();
      return this.publicState();
    }
    if (!duplicates.RESOLUTIONS[m.type].includes(resolution)) throw userError('Opção inválida para esta obra.', 'INVALID');
    // Você escolheu qual arquivo fica: o outro sai da lista e vai para a lixeira. 'keep': fica
    // o que já estava (no acervo ou antes na lista); 'replace' com as duas na lista: fica esta.
    const loserId = m.type !== 'version' ? null : resolution === 'keep' ? d.id : resolution === 'replace' && m.draftId ? m.draftId : null;
    if (loserId) {
      return this._exclusive(() => {
        const loser = this.drafts.find((x) => x.id === loserId);
        const out = loser ? this._discard([loser]) : { failed: [] };
        if (out.failed.length) { this._emitState(); throw userError(out.failed[0].error, 'DISCARD'); }
        if (loserId !== d.id) delete d.resolution;
        this._cleanCovers();
        this._save();
        this._emitState();
        return this.publicState();
      });
    }
    if (resolution === 'primary' && m.draftId) {
      // Dois formatos novos da mesma obra: este passa a ser o principal e o outro vai como formato extra
      const all = this._dups();
      for (const x of this.drafts) if (x.id === m.draftId || [m.draftId, d.id].includes(all.get(x.id)?.draftId)) delete x.primary;
      d.primary = true;
      delete d.resolution;
      const other = this.drafts.find((x) => x.id === m.draftId);
      if (other?.resolution === 'new') delete other.resolution;
    } else d.resolution = resolution;
    this._scheduleSave();
    this._emitState();
    return this.publicState();
  }

  bulk(ids, patch) {
    for (const id of ids || []) this.update(id, patch);
    return this.publicState();
  }

  /** Tira obras da lista. Os arquivos continuam na entrada e são ignorados nas próximas buscas. */
  remove(ids) {
    const set = new Set(ids || []);
    for (const d of this.drafts) if (set.has(d.id)) this.ignored.add(d.key);
    this.drafts = this.drafts.filter((d) => !set.has(d.id));
    for (const id of set) this.edited.delete(id);
    this._cleanCovers();
    this._save();
    this._emitState();
    return this.publicState();
  }

  /** Leva para a lixeira os arquivos destas obras da lista e tira-as dela. Devolve { discarded, failed }. */
  _discard(list) {
    const out = { discarded: 0, failed: [] };
    for (const d of list) {
      try {
        this.store.trashFromInbox(d.path);
        this.drafts = this.drafts.filter((x) => x !== d);
        this.edited.delete(d.id);
        this.ignored.delete(d.key);
        out.discarded++;
      } catch (err) {
        out.failed.push({ name: d.name, error: friendlyError(err) });
        // HD saiu no meio: não adianta tentar as outras
        if (err?.code === 'LIBRARY_UNAVAILABLE') break;
      }
    }
    return out;
  }

  /**
   * "Apagar da entrada": as obras saem da lista e os arquivos vão para a lixeira da biblioteca,
   * onde ficam 30 dias. Serve também para o arquivo que não pôde ser lido.
   */
  discard(ids) {
    return this._exclusive(() => {
      const set = new Set(ids || []);
      const out = this._discard(this.drafts.filter((d) => set.has(d.id)));
      this._cleanCovers();
      this._save();
      this._emitState();
      return { ok: true, ...out, state: this.publicState() };
    });
  }

  /** Capa de uma obra da lista: { kind: 'url', url } (da busca online), { kind: 'data', buffer } (imagem enviada) ou { kind: 'remove' }. */
  async setCover(id, source) {
    const d = this._draft(id);
    if (source?.kind === 'remove') d.cover = null;
    else if (source?.kind === 'data') {
      this.library.assertWritable();
      d.cover = await covers.prepareImage(source.buffer, this.coverDir, this.imaging, { source: 'seu computador' });
    } else if (source?.kind === 'url') {
      this.library.assertWritable();
      let found = null;
      await covers.fetchCandidates({ images: [String(source.url || '')], dir: this.coverDir, imaging: this.imaging, onFound: (c) => { found = found || c; } });
      if (!found) throw userError('Não foi possível baixar essa capa.', 'COVER');
      d.cover = found;
    } else throw userError('Origem de capa desconhecida.', 'INVALID');
    this._cleanCovers();
    this._scheduleSave();
    return this._public(d, null);
  }

  // ── Receber arquivos pelo navegador ──────────────────────────────────────

  /**
   * Onde gravar um arquivo enviado pelo navegador: dentro de entrada/, com o caminho relativo
   * que veio (pastas arrastadas mantêm a estrutura) e nomes seguros. Se já existe um com o
   * mesmo nome, ganha "(2)". Devolve { file, rel }.
   */
  uploadTarget(relName) {
    this.library.assertWritable();
    const parts = String(relName || '').split(/[\\/]+/).map((p) => p.trim()).filter((p) => p && p !== '.' && p !== '..').map((p) => safeSegment(p, 150));
    if (!parts.length) throw userError('Arquivo sem nome.', 'INVALID');
    const name = parts.pop();
    let dir = this.dir;
    fs.mkdirSync(dir, { recursive: true });
    for (const seg of parts.slice(0, 8)) {
      dir = path.join(dir, existingName(dir, seg) || seg);
      fs.mkdirSync(dir, { recursive: true });
    }
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let file = path.join(dir, name);
    for (let i = 2; existingName(dir, path.basename(file)) || existingName(dir, `${path.basename(file)}.part`); i++) file = path.join(dir, `${stem} (${i})${ext}`);
    if (!isInside(file, this.dir)) throw userError('Destino fora da pasta entrada.', 'OUTSIDE');
    return { file, rel: relTo(this.dir, file) };
  }

  /** Um envio pelo navegador terminou: o arquivo está inteiro e pode entrar na próxima busca. */
  uploaded(file) {
    this.complete.add(path.resolve(file));
    if (this.complete.size > 5000) this.complete.delete(this.complete.values().next().value);
  }

  // ── Guardar no acervo ────────────────────────────────────────────────────

  /**
   * Guarda as obras escolhidas (todas as prontas, se nenhuma) no acervo, uma a uma. Obras
   * novas primeiro; depois os arquivos que entram em obras que já existem (outro formato ou
   * troca); por fim, as cópias de arquivos que já estão no acervo saem da lista e vão para a
   * lixeira. Devolve { saved, linked, extras, replaced, same, ask, waiting, failed }.
   */
  commit(ids) {
    return this._exclusive(() => this._commit(ids));
  }

  /** nested: chamado de dentro de uma busca (guardar direto) — o andamento e o "parar" são os dela. */
  async _commit(ids, { signal = null, nested = false } = {}) {
    {
      this.library.assertWritable();
      const pick = new Set(ids || []);
      const chosen = this.drafts.filter((d) => (!pick.size || pick.has(d.id)) && !d.error && d.format);
      if (!chosen.length) throw userError('Nenhuma obra pronta para guardar.', 'EMPTY');
      const dups = this._dups();
      const actionOf = (d) => dups.get(d.id)?.action || 'new';
      const out = { saved: 0, linked: 0, extras: 0, replaced: 0, same: [], ask: [], waiting: [], failed: [] };
      // O mesmo arquivo já está no acervo (ou veio duas vezes): não entra de novo. Falta escolher: espera
      const same = chosen.filter((d) => actionOf(d) === 'skip');
      out.ask = chosen.filter((d) => actionOf(d) === 'ask').map((d) => d.name);
      // 'link': a obra já está no canal do Telegram — entra no HD com o código e a ficha de lá
      const go = chosen.filter((d) => ['new', 'link'].includes(actionOf(d)));
      const goIds = new Set(go.map((d) => d.id));
      const extraAll = chosen.filter((d) => ['alternate', 'replace'].includes(actionOf(d)));
      // Outro formato de uma obra que também está na lista só vai junto com ela
      const extras = extraAll.filter((d) => !dups.get(d.id).draftId || goIds.has(dups.get(d.id).draftId));
      out.waiting = extraAll.filter((d) => !extras.includes(d)).map((d) => d.name);
      const todo = [...go, ...extras];
      const newWorkOf = new Map(); // id do rascunho → id da obra criada
      const ac = nested ? { signal } : new AbortController();
      if (!nested) this.ac = ac;
      const gone = new Set(); // rascunhos que saíram da lista porque foram guardados
      const drop = (d) => { this.drafts = this.drafts.filter((x) => x !== d); this.edited.delete(d.id); gone.add(d.id); };
      // A cópia só sai da entrada se o arquivo igual existe de verdade: no acervo, ou (veio duas vezes) ainda na lista
      const twinExists = (m) => (m.workId ? this.store.hasFile(m.workId, m.slot || 'main')
        : gone.has(m.draftId) || this.drafts.some((x) => x.id === m.draftId && fs.existsSync(x.path)));
      try {
        let done = 0;
        for (const d of todo) {
          if (ac.signal.aborted) break;
          if (!nested) this._setProgress({ stage: 'saving', done, total: todo.length, current: d.name });
          try {
            let work;
            const m = dups.get(d.id);
            if (m?.action === 'link') {
              work = await this.store.addFromDraft(d, { signal: ac.signal, id: m.workId, work: m.channelWork });
              newWorkOf.set(d.id, work.id);
              out.linked++;
              this.emit('linked', work);
            } else if (!m || m.action === 'new') {
              work = await this.store.addFromDraft(d, { signal: ac.signal });
              newWorkOf.set(d.id, work.id);
              this.recent.add(work.id);
              out.saved++;
            } else {
              const workId = m.workId || newWorkOf.get(m.draftId);
              if (!workId) throw userError('A obra principal não foi guardada; este arquivo fica para depois.', 'WAITING');
              if (m.action === 'replace') { work = await this.store.replaceFile(workId, m.slot || 'main', d, { signal: ac.signal }); out.replaced++; }
              else { work = await this.store.addAlternate(workId, d, { promote: !!m.promote, signal: ac.signal }); out.extras++; }
            }
            drop(d);
            this.emit('saved', { draftId: d.id, work });
          } catch (err) {
            if (isCancel(err)) break;
            d.saveError = friendlyError(err);
            out.failed.push({ name: d.name, error: d.saveError });
            // HD saiu no meio: não adianta tentar as outras
            if (err?.code === 'LIBRARY_UNAVAILABLE') break;
          }
          done++;
          this._scheduleSave();
        }
        // Por último (a obra de que são cópia já entrou): as repetidas saem da lista e da entrada
        for (const d of same) {
          if (ac.signal.aborted) break;
          if (!twinExists(dups.get(d.id))) {
            d.saveError = 'O arquivo igual a este não foi encontrado no HD: esta cópia continua na entrada.';
            out.failed.push({ name: d.name, error: d.saveError });
            continue;
          }
          const r = this._discard([d]);
          if (r.discarded) out.same.push(d.name);
          else {
            d.saveError = r.failed[0].error;
            out.failed.push(r.failed[0]);
            if (this.library.current().state !== 'ok') break;
          }
        }
      } finally {
        if (!nested) {
          this.ac = null;
          this._setProgress(null);
          this._cleanCovers();
          this._save();
          this._emitState();
        }
      }
      return { ok: true, ...out };
    }
  }
}

const newTally = () => ({ saved: 0, linked: 0, extras: 0, replaced: 0, same: 0, failed: [], error: null });

module.exports = { Inbox };
