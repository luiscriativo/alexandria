// Estante pessoal de quem lê: as obras que a própria pessoa adiciona, num canal privado só dela.
//
// O acervo fica num canal do qual a pessoa é só participante (quem publica é o Admin). Para ela
// ter as próprias HQs e livros no celular e no computador, o app cria um segundo canal privado
// na conta dela ("Alexandria · Minha estante") e guarda lá os arquivos, as capas e um catálogo
// no mesmo formato do acervo. Em outro aparelho, com a mesma conta, o app acha esse canal
// sozinho — nada é configurado à mão.
//
// Usa as mesmas peças do Admin: o importador (ficha a partir do arquivo), o catálogo com
// publicação conferida e a fila de envio. O que muda é só o canal.
//
// As capas e os arquivos da estante saem pelo mesmo servidor local do acervo; para não
// confundir os dois canais, o número da mensagem vai com um "e" na frente (ownsId).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const importer = require('./importer');
const wm = require('./work-meta');
const { CatalogStore } = require('./catalog-store');
const { UploadQueue, MIME } = require('./upload-queue');
const { BookOpener } = require('./books');
const { referencedMessageIds, displayTitle, numberLabel } = require('./catalog-view');
const { friendlyError, userError } = require('./errors');

const TITLE = 'Alexandria · Minha estante';
const ABOUT = 'Obras que você adicionou no Alexandria. O app cuida destas mensagens: não apague nem edite por aqui.';
/** O nome do link de convite na lista de convites do canal (é por ele que o app reconhece o seu). */
const INVITE_LABEL = 'Alexandria';
/**
 * Estante compartilhada: o nome de quem compartilha vai na primeira linha da descrição do canal.
 * É por ela que o app de quem recebe o convite sabe de quem é a estante.
 */
const aboutFor = (name) => (name ? `Estante de ${String(name).replace(/\s+/g, ' ').trim().slice(0, 60)}\n${ABOUT}` : ABOUT);
const ownerFromAbout = (about) => (/^Estante de (.+)$/m.exec(String(about || '')) || [])[1]?.trim() || '';
const MARK = 'e';
const COVER_MAX_BYTES = 6 * 1024 * 1024;
const FINAL = new Set(['done', 'error', 'canceled', 'interrupted']);

/** Legenda da mensagem no canal (para quem abrir o canal no Telegram). */
function captionOf(w) {
  const num = numberLabel(w);
  const sub = [w.series && !displayTitle(w).startsWith(w.series) ? `${w.series}${num ? ` ${num}` : ''}` : '', (w.authors || []).join(', '), w.year].filter(Boolean).join(' · ');
  return sub ? `${displayTitle(w)}\n${sub}` : displayTitle(w);
}

class Shelf extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                      pasta da estante no perfil do app
   * @param {object} o.telegram                 o serviço do acervo (a estante usa a mesma conexão)
   * @param {object} o.stream                   StreamServer
   * @param {Function} o.ReadingCache           a classe do cache de leitura do leitor
   * @param {object} o.cache                    o cache de leitura do acervo (a estante divide a pasta e o limite)
   * @param {string} o.pagesDir                 páginas de HQ já preparadas
   * @param {() => string} o.getChannelId       canal da estante guardado nas configurações
   * @param {(id: string) => void} o.setChannelId
   * @param {() => boolean} [o.isPremium]
   * @param {string} [o.writer]                 quem publica o catálogo (aparece em caso de conflito)
   * @param {string} [o.imageDir]                cache de capas em disco (o mesmo do acervo)
   * @param {string} [o.stagingDir]             onde ficam os arquivos recebidos da tela (Android); são apagados depois do envio
   * @param {object} [o.store]                  opções extras do catálogo (testes)
   */
  constructor(o) {
    super();
    this.o = o;
    this.dir = o.dir;
    this.draftDir = path.join(o.dir, 'rascunhos');
    this.stagingDir = o.stagingDir ? path.resolve(o.stagingDir) : null;
    this.main = o.telegram;
    this.tg = o.telegram.secondary();
    this.stream = o.stream;
    this.status = 'off'; // off (sem conta) | none (sem estante) | opening | ready | error
    this.error = null;
    this.offers = new Map(); // código → { path, name, size }: arquivos que a tela pode mandar analisar
    this.drafts = new Map();
    this.opening = null;
    this.stateTimer = null;
    fs.mkdirSync(this.dir, { recursive: true });

    this.store = new CatalogStore({ dir: this.dir, telegram: this.tg, getChannelId: o.getChannelId, writer: o.writer || 'Alexandria', ...(o.store || {}) });
    this.queue = new UploadQueue({ dir: this.dir, telegram: this.tg, store: this.store, isPremium: o.isPremium, captionFor: (job) => { const w = this.store.getWork(job.target?.workId); return w ? captionOf(w) : job.label; } });
    this.queue.on('idle', () => this.store.schedulePublish());
    this.queue.on('job', (job) => { if (FINAL.has(job.stage)) { this._dropStaged(job); this._changed(0); } else this._changed(400); });
    this.queue.on('removed', () => this._changed(0));
    this.queue.on('failed', (job) => this.emit('toast', 'error', `"${job.label}" não foi enviada para a sua estante: ${job.error}`));
    this.store.on('catalog', () => this._changed(0));
    this.store.on('publish-error', (e) => this.emit('toast', 'warn', `A lista da sua estante ainda não foi gravada no Telegram: ${e?.error || e}`));

    // Ler: o mesmo cache e o mesmo leitor do acervo, só que buscando neste canal
    this.cache = new o.ReadingCache({ dir: o.cache.dir, telegram: this.tg, getChannelId: o.getChannelId, getLimitBytes: o.cache.getLimitBytes });
    this.cache.inUse = o.cache.inUse;
    this.cache.on('fetch', (p) => this.emit('fetch', p));
    const shelfStream = Object.create(o.stream);
    shelfStream.fileUrl = (id, mime) => o.stream.fileUrl(`${MARK}${id}`, mime);
    this.opener = new BookOpener({ cache: this.cache, stream: shelfStream, pagesDir: o.pagesDir, streamComics: !!o.streamComics });
    this.opener.on('pages', (p) => this.emit('pages', p));

    this._sweep();
  }

  // ── Situação ─────────────────────────────────────────────────────────────

  _set(status, error = null) {
    this.status = status;
    this.error = error;
    this._changed(0);
  }

  /** Avisa as telas (junta os avisos seguidos do andamento de um envio). */
  _changed(delay) {
    if (!delay) { clearTimeout(this.stateTimer); this.stateTimer = null; this.emit('state', this.publicState()); return; }
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => { this.stateTimer = null; this.emit('state', this.publicState()); }, delay);
    this.stateTimer.unref?.();
  }

  works() { return this.status === 'ready' || this.status === 'opening' ? this.store.catalog?.works || [] : []; }
  getWork(id) { return this.works().find((w) => w.id === id) || null; }

  /** O que as telas recebem: as obras já com a marca "minha" e a capa apontando para este canal. */
  publicState() {
    return {
      status: this.status,
      error: this.error,
      title: this.tg.channelInfo?.title || TITLE,
      works: this.works().map((w) => this._publicWork(w)),
      jobs: this.queue.list().filter((j) => !['done', 'canceled'].includes(j.stage)).map((j) => ({ id: j.id, workId: j.target?.workId, label: j.label, stage: j.stage, percent: j.percent || 0, detail: j.detail || '', error: j.error || null, size: j.size || 0 })),
    };
  }

  /** A obra como as telas a recebem: marcada como "minha" e com as capas apontando para este canal. */
  _publicWork(w) {
    const mark = (c) => (c ? { ...c, messageId: `${MARK}${c.messageId}` } : null);
    return { ...w, mine: true, cover: mark(w.cover), coverOriginal: mark(w.coverOriginal) };
  }

  // ── Abrir, achar e criar o canal ─────────────────────────────────────────

  /** Abre a estante: o canal guardado; senão, procura na conta um canal criado pelo app. */
  open() {
    if (!this.opening) this.opening = this._open().finally(() => { this.opening = null; });
    return this.opening;
  }

  async _open() {
    if (this.main.status.state !== 'ready') { this.queue.setPaused(true); this._set('off'); return this.publicState(); }
    if (this.status !== 'ready') this._set('opening');
    try {
      let id = this.o.getChannelId();
      if (id) {
        try { await this.tg.useChannel(id); } catch (err) {
          if (err.code !== 'CHANNEL_NOT_FOUND') throw err;
          id = null; // apagado no Telegram, ou outra conta entrou
        }
      }
      if (!id) {
        const found = (await this.main.listChannels()).find((c) => c.isCreator && c.isBroadcast && c.isPrivate && c.title === TITLE);
        if (!found) {
          if (this.o.getChannelId()) this.o.setChannelId('');
          this.queue.setPaused(true);
          this._set('none');
          return this.publicState();
        }
        await this.tg.useChannel(found.id);
        this.o.setChannelId(String(found.id));
      }
      await this.store.load();
      this._set('ready');
      this.queue.setPaused(false);
    } catch (err) {
      this.queue.setPaused(true);
      this._set('error', friendlyError(err));
    }
    return this.publicState();
  }

  /** Cria o canal privado da estante na conta de quem está usando o app. */
  async create() {
    if (this.main.status.state !== 'ready') throw userError('Entre na sua conta do Telegram antes de criar a estante.', 'NOT_CONNECTED');
    await this.open();
    if (this.status === 'ready') return this.publicState(); // já existia (criada em outro aparelho)
    this._set('opening');
    try {
      const info = await this.tg.createChannel(TITLE, ABOUT);
      this.o.setChannelId(String(info.id));
      await this.store.load();
      this._set('ready');
      this.queue.setPaused(false);
    } catch (err) {
      this._set('none');
      throw err;
    }
    return this.publicState();
  }

  /** A conta saiu ou mudou: nada desta estante vale para a próxima. */
  reset() {
    this.queue.setPaused(true);
    this.opener.closeAll();
    this.tg.channel = null;
    this.tg.channelInfo = null;
    this._set('off');
  }

  // ── Adicionar ────────────────────────────────────────────────────────────

  /** Registra arquivos escolhidos pela pessoa; a tela só conhece o código de cada um. */
  offer(files) {
    return files.map((f) => {
      const token = crypto.randomUUID();
      this.offers.set(token, { path: f.path, name: f.name || path.basename(f.path), size: f.size ?? fs.statSync(f.path).size, folder: !!f.folder });
      return { token, name: this.offers.get(token).name, size: this.offers.get(token).size };
    });
  }

  /**
   * Arquivos e pastas soltos na tela: acha as obras em qualquer profundidade (uma pasta só com
   * imagens vira uma HQ) e as registra. Devolve { files, skipped: [{ name, reason }] }.
   */
  async offerPaths(paths) {
    const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p).slice(0, 2000);
    const { entries, skipped } = await importer.scanPathsAsync(list);
    return { files: this.offer(entries), skipped: skipped.map((s) => ({ name: path.basename(s.path), reason: s.reason })) };
  }

  /** Lê o arquivo e monta a ficha (rascunho). A capa vai crua: quem a deixa no tamanho certo é a tela. */
  async analyze(token) {
    this._requireReady();
    const file = this.offers.get(token);
    if (!file) throw userError('Este arquivo não está mais na lista. Escolha de novo.', 'NO_FILE');
    fs.mkdirSync(this.draftDir, { recursive: true });
    const coverFile = path.join(this.draftDir, `${crypto.randomUUID()}.capa`);
    const saveCover = async (input) => {
      if (!input) return null;
      if (Buffer.isBuffer(input)) { if (!input.length || input.length > 40 * 1024 * 1024) return null; fs.writeFileSync(coverFile, input); return { file: coverFile }; }
      return { file: String(input), original: true }; // imagem de uma pasta: usa a própria
    };
    const draft = await importer.analyzeEntry({ path: file.path, name: file.name, size: file.size, folder: !!file.folder }, { saveCover });
    draft.token = token;
    if (!draft.error) {
      wm.fitToCatalog(draft, this.works());
      const same = draft.fingerprint && this.works().find((w) => w.fingerprint === draft.fingerprint);
      if (same) draft.error = `Este arquivo já está na sua estante: "${displayTitle(same)}".`;
    }
    this.drafts.set(draft.id, draft);
    return {
      id: draft.id, name: draft.name, size: draft.size, format: draft.format, pages: draft.pages, meta: draft.meta, sources: draft.sources,
      error: draft.error ? friendlyError(draft.error) : null, notes: draft.notes,
      coverUrl: draft.cover?.file ? this.stream.registerLocal(draft.cover.file, 'image/*') : null,
      // PDF: a tela abre o próprio arquivo para tirar a capa e contar as páginas
      fileUrl: draft.format === 'pdf' && !draft.error ? this.stream.registerLocal(draft.path, MIME.pdf) : null,
    };
  }

  /** Desiste de um rascunho (e do arquivo recebido da tela, se for o caso). */
  discard(draftId) {
    const d = this.drafts.get(draftId);
    if (!d) return { ok: true };
    this.drafts.delete(draftId);
    if (d.cover?.file && !d.cover.original) fs.rm(d.cover.file, { force: true }, () => {});
    this.offers.delete(d.token);
    this._dropStaged({ file: d.path });
    return { ok: true };
  }

  /**
   * Envia: a capa agora, a obra no catálogo e o arquivo na fila.
   * @param {string} draftId
   * @param {object} p  { meta, cover: Buffer JPEG | null, width, height, pages }
   */
  async add(draftId, p = {}) {
    this._requireReady();
    const d = this.drafts.get(draftId);
    if (!d) throw userError('Esta ficha não está mais aberta. Escolha o arquivo de novo.', 'NO_DRAFT');
    if (d.error) throw userError(friendlyError(d.error), 'DRAFT_ERROR');
    if (!fs.existsSync(d.path)) throw userError('O arquivo não está mais no lugar (foi movido ou apagado).', 'NO_FILE');
    // O que a pessoa mudou na ficha fica marcado como "à mão": a pesquisa com o Claude não troca
    const edited = wm.cleanMeta(p.meta || {}, this.works());
    for (const [k, v] of Object.entries(edited)) if (JSON.stringify(v ?? null) !== JSON.stringify(d.meta[k] ?? null)) d.sources[k] = 'manual';
    Object.assign(d.meta, edited);
    if (p.pages > 0 && !d.pages) d.pages = Math.round(p.pages);
    const w = wm.workFromDraft(d);
    const reason = this.store.checkWork(w);
    if (reason) throw userError(`Confira a ficha: ${reason}`, 'INVALID');

    const cover = Buffer.isBuffer(p.cover) && p.cover.length && p.cover.length <= COVER_MAX_BYTES ? p.cover : null;
    let coverId = null;
    try {
      if (cover) {
        coverId = (await this.tg.sendPhoto(cover, `Capa — ${displayTitle(w)}`)).messageId;
        w.cover = { messageId: coverId, width: Math.round(p.width) || 0, height: Math.round(p.height) || 0 };
      }
      const [saved] = this.store.saveWorks([w]);
      this.queue.add([{ file: d.path, pack: !!d.pack, name: importer.uploadName(saved), mimeType: MIME[saved.format], size: d.size, workId: saved.id, label: displayTitle(saved) }]);
      this.drafts.delete(draftId);
      this.offers.delete(d.token);
      if (d.cover?.file && !d.cover.original) fs.rm(d.cover.file, { force: true }, () => {});
      this._changed(0);
      return { ok: true, workId: saved.id };
    } catch (err) {
      // A capa subiu e o resto não: sem obra no catálogo, ela ficaria sobrando no canal
      if (coverId) this.tg.deleteMessages([coverId]).catch(() => {});
      throw err;
    }
  }

  /** Tira uma obra da estante: do catálogo e do canal (arquivo e capa). */
  async remove(workId) {
    this._requireReady();
    this.queue.cancelForWork(workId);
    const key = this.getWork(workId) ? this.cache.key(this.getWork(workId)) : null;
    const removed = this.store.removeWork(workId);
    if (removed.file) { if (key) this.opener.close(key); this.cache.remove(removed); }
    const used = referencedMessageIds(this.store.catalog);
    const ids = [...referencedMessageIds([removed])].filter((id) => !used.has(id));
    let failed = 0;
    for (let i = 0; i < ids.length; i += 100) {
      try { await this.tg.deleteMessages(ids.slice(i, i + 100)); } catch { failed += Math.min(100, ids.length - i); }
    }
    this._changed(0);
    return { ok: true, title: displayTitle(removed), leftInChannel: failed };
  }

  /** Altera a ficha de uma obra da estante. source: 'manual' (a pessoa) ou 'claude' (a pesquisa). */
  update(workId, patch, { source = 'manual' } = {}) {
    this._requireReady();
    const clean = wm.cleanMeta(patch || {}, this.works());
    if (!Object.keys(clean).length) return { ok: true, work: this.getWork(workId) };
    const work = this.store.updateWork(workId, clean, { source: source === 'claude' ? 'claude' : 'manual' });
    this._changed(0);
    return { ok: true, work };
  }

  // ── Capa ─────────────────────────────────────────────────────────────────

  /**
   * Troca a capa de uma obra (uma imagem do computador ou uma que o Claude achou). A imagem já
   * chega pronta da tela: JPEG de até 1400 px. A capa que veio do arquivo continua guardada no
   * canal (coverOriginal), para dar para voltar a ela com resetCover().
   * @param {string} workId
   * @param {{ cover: Buffer, width: number, height: number }} p
   */
  async setCover(workId, p = {}) {
    this._requireReady();
    const w = this.getWork(workId);
    if (!w) throw userError('Esta obra não está mais na sua estante.', 'NOT_FOUND');
    const jpeg = Buffer.isBuffer(p.cover) && p.cover.length > 100 && p.cover[0] === 0xff && p.cover[1] === 0xd8;
    if (!jpeg) throw userError('Esta imagem não pôde ser usada como capa. Tente um JPG ou PNG.', 'INVALID');
    if (p.cover.length > COVER_MAX_BYTES) throw userError('Esta imagem é grande demais para ser a capa.', 'INVALID');
    const sent = (await this.tg.sendPhoto(p.cover, `Capa — ${displayTitle(w)}`)).messageId;
    let work;
    try {
      const now = this.getWork(workId); // a obra pode ter mudado enquanto a imagem subia
      if (!now) throw userError('Esta obra não está mais na sua estante.', 'NOT_FOUND');
      work = this.store.updateWork(workId, { cover: { messageId: sent, width: Math.round(p.width) || 0, height: Math.round(p.height) || 0 }, coverOriginal: now.coverOriginal || now.cover || null });
      this._forgetCover(now.cover);
    } catch (err) {
      this.tg.deleteMessages([sent]).catch(() => {}); // sem a obra, a imagem ficaria sobrando no canal
      throw err;
    }
    this._changed(0);
    return { ok: true, work: this._publicWork(work) };
  }

  /** Volta à capa que veio do arquivo; a que estava no lugar sai do canal. */
  resetCover(workId) {
    this._requireReady();
    const w = this.getWork(workId);
    if (!w) throw userError('Esta obra não está mais na sua estante.', 'NOT_FOUND');
    if (!w.coverOriginal) throw userError('Esta obra já está com a capa inicial.', 'INVALID');
    const work = this.store.updateWork(workId, { cover: w.coverOriginal, coverOriginal: null });
    this._forgetCover(w.cover);
    this._changed(0);
    return { ok: true, work: this._publicWork(work) };
  }

  /** Uma capa que nenhuma obra usa mais (nem como capa inicial): sai do canal e do cache em disco. */
  _forgetCover(ref) {
    const id = ref?.messageId;
    if (!id || referencedMessageIds(this.store.catalog).has(id)) return;
    this.tg.deleteMessages([id]).catch(() => {});
    if (this.o.imageDir) fs.rm(path.join(this.o.imageDir, `${this.o.getChannelId() || 'estante'}-${id}.jpg`), { force: true }, () => {});
  }

  // ── Compartilhar ─────────────────────────────────────────────────────────
  // A estante inteira, por um link de convite do canal. Quem entra pelo link só lê (é
  // participante de um canal de transmissão); o app dela mostra as obras como "Estante de …"
  // (friend-shelves.js).

  /**
   * O link para mandar a um amigo e quem já entrou. Na primeira vez cria o link e escreve o
   * nome de quem compartilha na descrição do canal.
   * → { ok, link, name, members: [{ id, name, username }] }
   */
  async share() {
    this._requireReady();
    const name = this.main.status.user?.name || '';
    const link = await this.tg.shareLink(INVITE_LABEL);
    // O nome na descrição é só para a tela do amigo: se não der para gravar, o convite vale do mesmo jeito
    await this.tg.setChannelAbout(aboutFor(name)).catch(() => {});
    const members = await this.tg.channelMembers();
    return { ok: true, link, name, members };
  }

  /** Quem já entrou na estante pelo convite. */
  async shareMembers() {
    this._requireReady();
    return { ok: true, members: await this.tg.channelMembers() };
  }

  /** Tira o acesso de uma pessoa: ela sai do canal e não volta a entrar pelo link. */
  async unshareWith(userId) {
    this._requireReady();
    await this.tg.removeChannelMember(String(userId));
    return { ok: true, members: await this.tg.channelMembers() };
  }

  /** Desativa o link: ninguém mais entra por ele. Quem já entrou continua, até você tirar o acesso. */
  async stopSharing(link) {
    this._requireReady();
    await this.tg.revokeShareLink(String(link || ''));
    return { ok: true };
  }

  cancelJob(id) { this.queue.cancel(id); return { ok: true }; }
  retryJob(id) { this.queue.retry(id); return { ok: true }; }
  /** Tira da lista um envio que falhou ou foi cancelado; a obra que ficou sem arquivo sai junto. */
  async dismissJob(id) {
    const job = this.queue.list().find((j) => j.id === id);
    if (!job) return { ok: true };
    const w = this.store.getWork(job.target?.workId);
    this.queue.remove(id);
    this._dropStaged(job);
    if (w && !w.file) await this.remove(w.id);
    this._changed(0);
    return { ok: true };
  }

  _requireReady() {
    if (this.status !== 'ready' || !this.store.catalog) throw userError('A sua estante ainda não está aberta. Confira a conexão com o Telegram.', 'SHELF_NOT_READY');
  }

  // ── Ler ──────────────────────────────────────────────────────────────────

  /** Este número de mensagem (numa URL do servidor local) é da estante? */
  ownsId(id) { return typeof id === 'string' && id.startsWith(MARK) && /^\d+$/.test(id.slice(MARK.length)); }
  messageId(id) { return Number(String(id).slice(MARK.length)); }

  async _waitOpen(ms = 20000) {
    if (this.tg.channel) return;
    if (this.opening) await Promise.race([this.opening, new Promise((r) => setTimeout(r, ms))]);
  }

  async fileSource(id) { await this._waitOpen(); return this.tg.fileSource(this.messageId(id)); }
  /** Capa de uma obra da estante, com a mesma cópia em disco que as do acervo têm. */
  async image(id) {
    const n = this.messageId(id);
    const file = this.o.imageDir ? path.join(this.o.imageDir, `${this.o.getChannelId() || 'estante'}-${n}.jpg`) : null;
    if (file) { try { return await fs.promises.readFile(file); } catch { /* ainda não está no cache */ } }
    await this._waitOpen();
    const buffer = await this.tg.downloadImage(n);
    if (file && buffer?.length) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFile(file, buffer, () => {}); }
    return buffer;
  }
  openWork(work) { return this.opener.open(work); }
  isCached(work) { return this.cache.isCached(work); }

  // ── Limpeza ──────────────────────────────────────────────────────────────

  /** Arquivo recebido da tela (Android) que nenhum envio usa mais: apaga. */
  _dropStaged(job) {
    if (!this.stagingDir || !job?.file) return;
    const file = path.resolve(job.file);
    if (!file.startsWith(this.stagingDir + path.sep)) return;
    if (this.queue.list().some((j) => j !== job && j.file && path.resolve(j.file) === file && !['done', 'canceled'].includes(j.stage))) return;
    if ([...this.drafts.values()].some((d) => path.resolve(d.path) === file)) return;
    fs.rm(file, { force: true }, () => {});
  }

  /** Ao abrir o app: rascunhos de uma sessão anterior e arquivos recebidos que nenhum envio espera. */
  _sweep() {
    fs.rm(this.draftDir, { recursive: true, force: true }, () => {});
    if (!this.stagingDir) return;
    const wanted = new Set(this.queue.list().filter((j) => !['done', 'canceled'].includes(j.stage)).map((j) => path.resolve(j.file)));
    let names = [];
    try { names = fs.readdirSync(this.stagingDir); } catch { return; }
    for (const n of names) { const f = path.join(this.stagingDir, n); if (!wanted.has(f)) fs.rm(f, { recursive: true, force: true }, () => {}); }
  }

  flush() { this.store.flush?.(); this.queue.flush?.(); }

  // ── Chamadas das telas (as mesmas no desktop e no Android) ───────────────

  handlers() {
    return {
      'shelf:state': () => this.publicState(),
      'shelf:open': () => this.open(),
      'shelf:create': () => this.create(),
      'shelf:analyze': (token) => this.analyze(String(token)),
      'shelf:discard': (draftId) => this.discard(String(draftId)),
      'shelf:add': (draftId, p = {}) => this.add(String(draftId), { ...p, cover: p.cover ? Buffer.from(String(p.cover), 'base64') : null }),
      'shelf:remove': (workId) => this.remove(String(workId)),
      'shelf:update': (workId, patch, opts) => this.update(String(workId), patch, { source: opts?.source }),
      'shelf:cover:set': (workId, p = {}) => this.setCover(String(workId), { ...p, cover: p.cover ? Buffer.from(String(p.cover), 'base64') : null }),
      'shelf:cover:reset': (workId) => this.resetCover(String(workId)),
      'shelf:job:cancel': (id) => this.cancelJob(String(id)),
      'shelf:job:retry': (id) => this.retryJob(String(id)),
      'shelf:job:dismiss': (id) => this.dismissJob(String(id)),
      'shelf:share': () => this.share(),
      'shelf:share:members': () => this.shareMembers(),
      'shelf:share:remove': (userId) => this.unshareWith(String(userId)),
      'shelf:share:stop': (link) => this.stopSharing(String(link || '')),
    };
  }
}

module.exports = { Shelf, SHELF_TITLE: TITLE, SHELF_MARK: MARK, captionOf, aboutFor, ownerFromAbout };
