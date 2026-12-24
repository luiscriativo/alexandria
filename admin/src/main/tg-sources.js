// Fontes do Telegram: os canais e grupos de uma pasta da conta viram uma fonte de arquivos.
//
//  - As fontes são as conversas de uma pasta do Telegram (a pessoa escolhe a pasta uma vez). Para
//    acrescentar ou tirar uma fonte, é só mexer na pasta pelo Telegram.
//  - De cada fonte entram no índice só as mensagens com arquivo que o Alexandria abre (HQs,
//    livros e revistas); a conversa nunca é lida nem guardada. O índice fica no disco, um arquivo
//    por fonte, e a busca é feita nele (sem chamar o Telegram a cada tecla).
//  - A primeira leitura de uma fonte vai das mensagens mais novas para as mais antigas, em
//    pedaços, e pode ser retomada; depois só entra o que chegou de novo. Enquanto lê, a tela sabe
//    em qual fonte está (3 de 23), quantas mensagens com arquivo já passaram, de quantas, e quanto
//    tempo falta.
//  - Fonte fora do ar (apagada, sem acesso, saiu da pasta): os arquivos dela somem da busca na
//    hora; o índice fica guardado por alguns dias, caso volte, e depois é apagado.
//  - Fonte com conteúdo protegido (o Telegram não deixa salvar) não é lida.
//  - Arquivo apagado na fonte sai do índice quando alguém tenta baixá-lo ou conferi-lo.
//  - Capas: a miniatura que o Telegram gerou para o arquivo ou a foto postada logo antes dele.
//    São buscadas só para o que aparece na tela, poucas de cada vez, e ficam guardadas no disco
//    (com um limite de espaço).
//  - Baixar: o arquivo vem para uma pasta de trabalho e é entregue a quem chamou (a importação
//    e/ou a biblioteca do Zima). A pasta é limpa do que ninguém mais usa.
//
// Só leitura no Telegram: nada é postado, nada é marcado como lido.
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { userError, friendlyError, floodWaitSeconds, rawMessage } = require('./shared/errors');
const { isSupportedName, extOf } = require('./shared/formats');
const { normalizeTitle } = require('./shared/requests');

const DAY = 24 * 3600 * 1000;
const KEEP_GONE_MS = 7 * DAY;
const PAGE = 100;
const SAVE_EVERY = 10;          // páginas entre uma gravação e outra, na primeira leitura
const CHUNK = 512 * 1024;
const MAX_WAIT_S = 15 * 60;     // pausa pedida pelo Telegram maior que isto: para e avisa
const COVERS_MAX = 250 * 1024 * 1024; // espaço das capas guardadas; passando disso, saem as mais antigas
const COVERS_KEEP = 180 * 1024 * 1024;
const COVER_PARALLEL = 2;
/**
 * Apaga sem reclamar. É para as limpezas: um arquivo que o Windows não deixa apagar agora (aberto
 * em outro programa, ainda sendo conferido pelo antivírus) fica para a próxima passada.
 */
function rmQuiet(p, opts = {}) {
  try { fs.rmSync(p, { force: true, ...opts }); return true; } catch { return false; }
}

const GONE = /CHANNEL_PRIVATE|CHANNEL_INVALID|CHANNEL_BANNED|CHAT_ID_INVALID|PEER_ID_INVALID|USER_BANNED_IN_CHANNEL|CHAT_FORBIDDEN|CHAT_ADMIN_REQUIRED/;
const sleep = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
/** Texto para a busca: sem acento, em minúsculas, números sem zeros à esquerda e um espaço em cada ponta. */
const hay = (text) => ` ${normalizeTitle(text).split(' ').map((w) => (/^\d+$/.test(w) ? String(Number(w)) : w)).join(' ')} `;
const safeName = (name) => String(name || 'arquivo').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) || 'arquivo';

class TelegramSources extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                      pasta de dados do Admin
   * @param {object} o.telegram
   * @param {() => number|null} o.getFolderId   a pasta escolhida (null = nenhuma)
   * @param {(name: string) => object|null} [o.ownedOf]  a obra do acervo que este arquivo parece ser
   * @param {(name: string, size: number) => object|null} [o.ownedBySize]  a obra do acervo que tem um arquivo deste formato e deste tamanho exato
   * @param {() => void} [o.ownedReset]         o acervo mudou: quem responde ownedOf refaz o que guardava
   * @param {(x: object) => Promise<void>} [o.onDownloaded]  { file, target, meta, entry }: entrega o arquivo baixado
   * @param {() => Set<string>} [o.inUse]       caminhos (em minúsculas) que a importação e a fila ainda usam
   */
  constructor({ dir, telegram, getFolderId, ownedOf = () => null, ownedBySize = () => null, ownedReset = () => {}, onDownloaded = async () => {}, inUse = () => new Set(), pauseMs = 900, keepGoneMs = KEEP_GONE_MS, graceMs = 15 * 60 * 1000, now = Date.now }) {
    super();
    this.dir = path.join(dir, 'tg-fontes');
    this.indexDir = path.join(this.dir, 'indice');
    this.filesDir = path.join(this.dir, 'baixados');
    this.coversDir = path.join(this.dir, 'capas');
    this.seenDir = path.join(this.dir, 'verificados');
    this.seen = new Map();      // chave da fonte → Set dos números das mensagens verificadas
    this.seenDirty = new Set();
    this.seenTimer = null;
    this.coverWaiters = new Map(); // ref → promessa da capa em andamento
    this.coverQueue = [];
    this.coverBusy = 0;
    this.file = path.join(this.dir, 'fontes.json');
    this.telegram = telegram;
    this.getFolderId = getFolderId;
    // "Já tenho?" é perguntado para o índice inteiro (centenas de milhares de nomes): a resposta de
    // cada nome fica guardada até o acervo mudar
    this.ownedAsk = ownedOf;
    this.ownedSizeAsk = ownedBySize;
    this.ownedReset = ownedReset;
    this.owned = new Map();     // nome do arquivo → a obra do acervo (ou null)
    this.ownedGen = 0;          // muda quando o acervo muda
    this.ownedWarm = -1;        // a geração em que o índice inteiro já foi conferido
    this.warming = null;
    this.rev = 0;               // muda quando o índice perde uma entrada ou os verificados mudam em bloco
    this.last = null;           // a última busca: { key, hideOwned, seen, list } (a lista já filtrada e em ordem)
    this.onDownloaded = onDownloaded;
    this.inUse = inUse;
    this.pauseMs = pauseMs;
    this.keepGoneMs = keepGoneMs;
    // Arquivo recém-baixado não é apagado na limpeza: entre sair da lista da importação e entrar na
    // fila de envio há um instante em que ninguém o "segura"
    this.graceMs = graceMs;
    this.now = now;
    const data = readJson(this.file, null);
    this.sources = data && data.sources && typeof data.sources === 'object' ? data.sources : {};
    this.folderTitle = data?.folderTitle || '';
    this.index = new Map();      // chave da fonte → [{ id, n, s, c, d, h? }]
    this.syncing = null;         // { key, title, found, phase, pauseUntil }
    this.error = null;
    this.lastRefresh = data?.lastRefresh || null;
    this.ac = null;
    this.running = null;
    this.downloads = [];         // [{ ref, key, id, name, size, done, state, error, target }]
    this.downloading = false;
    this.timer = null;
  }

  // ── Disco ────────────────────────────────────────────────────────────────

  _save() {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.file, { version: 1, folderTitle: this.folderTitle, lastRefresh: this.lastRefresh, sources: this.sources });
  }

  _indexFile(key) { return path.join(this.indexDir, `${String(key).replace(/[^a-z0-9]/gi, '')}.json`); }

  _entries(key) {
    if (!this.index.has(key)) { const list = readJson(this._indexFile(key), []); this.index.set(key, Array.isArray(list) ? list : []); }
    return this.index.get(key);
  }

  _saveIndex(key) {
    fs.mkdirSync(this.indexDir, { recursive: true });
    writeJsonAtomic(this._indexFile(key), (this.index.get(key) || []).map(({ h, ...e }) => e));
  }

  _dropSource(key) {
    delete this.sources[key];
    this.index.delete(key);
    fs.rmSync(this._indexFile(key), { force: true });
    fs.rmSync(this._coverDir(key), { recursive: true, force: true });
    this.seen.delete(key);
    this.seenDirty.delete(key);
    fs.rmSync(this._seenFile(key), { force: true });
  }

  // ── Capas ────────────────────────────────────────────────────────────────

  _coverDir(key) { return path.join(this.coversDir, String(key).replace(/[^a-z0-9]/gi, '')); }

  /**
   * A capa de um resultado: o caminho da imagem guardada, ou null se a fonte não tem capa para
   * ele. A resposta (inclusive "não tem") fica no disco: cada capa é pedida ao Telegram uma vez.
   */
  cover(ref) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok' || x.s.protected) return Promise.resolve(null);
    const file = path.join(this._coverDir(x.s.key), `${x.e.id}.jpg`);
    if (fs.existsSync(file)) return Promise.resolve(file);
    if (fs.existsSync(`${file}.no`)) return Promise.resolve(null);
    if (this.coverWaiters.has(ref)) return this.coverWaiters.get(ref);
    const p = new Promise((resolve) => { this.coverQueue.push({ ref, key: x.s.key, id: x.e.id, file, resolve }); this._coverPump(); });
    this.coverWaiters.set(ref, p);
    return p;
  }

  /** A tela mudou de página: o que ainda estava esperando na fila de capas não é mais pedido. */
  dropCoverQueue() {
    for (const job of this.coverQueue.splice(0)) { this.coverWaiters.delete(job.ref); job.resolve(null); }
  }

  async _coverPump() {
    while (this.coverBusy < COVER_PARALLEL && this.coverQueue.length) {
      const job = this.coverQueue.shift();
      this.coverBusy++;
      (async () => {
        let out = null;
        try {
          const buf = await this._call(() => this.telegram.chatCover(job.key, job.id));
          fs.mkdirSync(path.dirname(job.file), { recursive: true });
          if (buf && buf.length > 200) { fs.writeFileSync(job.file, buf); out = job.file; } else fs.writeFileSync(`${job.file}.no`, '');
        } catch { /* sem resposta agora: tenta de novo quando a linha aparecer outra vez */ }
        await sleep(120);
        this.coverBusy--;
        this.coverWaiters.delete(job.ref);
        job.resolve(out);
        this._coverPump();
      })();
    }
  }

  /** As capas guardadas passaram do limite: saem as usadas há mais tempo. */
  _trimCovers() {
    const files = [];
    let total = 0;
    let dirs;
    try { dirs = fs.readdirSync(this.coversDir); } catch { return; }
    for (const d of dirs) {
      // Pasta de capas de uma fonte que não existe mais
      if (!Object.keys(this.sources).some((k) => k.replace(/[^a-z0-9]/gi, '') === d)) { rmQuiet(path.join(this.coversDir, d), { recursive: true }); continue; }
      let inside;
      try { inside = fs.readdirSync(path.join(this.coversDir, d)); } catch { continue; }
      for (const n of inside) {
        const p = path.join(this.coversDir, d, n);
        try { const st = fs.statSync(p); files.push({ p, size: st.size, at: st.mtimeMs }); total += st.size; } catch { /* sumiu */ }
      }
    }
    if (total <= COVERS_MAX) return;
    files.sort((a, b) => a.at - b.at);
    for (const f of files) { if (total <= COVERS_KEEP) break; if (rmQuiet(f.p)) total -= f.size; }
  }

  // ── Estado para a tela ───────────────────────────────────────────────────

  /** As fontes que valem para a busca: no ar, ligadas e sem proteção. */
  _live() { return Object.values(this.sources).filter((s) => s.state === 'ok' && s.enabled && !s.protected); }

  publicSources() {
    return Object.values(this.sources).map((s) => ({
      key: s.key, title: s.title || 'Fonte sem nome', kind: s.kind, username: s.username || '', protected: !!s.protected, enabled: !!s.enabled,
      state: s.state, reason: s.reason || '', goneAt: s.goneAt || null, removeAt: s.goneAt ? s.goneAt + this.keepGoneMs : null,
      count: s.count || 0, complete: !!s.complete, fraction: this._fraction(s), syncedAt: s.syncedAt || null, error: s.error || null,
    })).sort((a, b) => (a.state === 'gone') - (b.state === 'gone') || a.title.localeCompare(b.title, 'pt-BR'));
  }

  state() {
    return {
      ok: true, folderId: this.getFolderId() ?? null, folderTitle: this.folderTitle, sources: this.publicSources(),
      total: this._live().reduce((n, s) => n + (s.count || 0), 0), seen: this.seenCount(), syncing: this.syncing, error: this.error, lastRefresh: this.lastRefresh,
      downloads: this.downloads.map(({ ac, ...d }) => d),
    };
  }

  _changed() { this.emit('state', this.state()); }

  // ── Pastas e fontes ──────────────────────────────────────────────────────

  folders() { return this.telegram.listFolders(); }

  setEnabled(key, on) {
    const s = this.sources[String(key)];
    if (!s) throw userError('Esta fonte não existe mais.', 'NOT_FOUND');
    s.enabled = !!on;
    this._save();
    this._changed();
    if (on) this.refresh().catch(() => {});
    return this.state();
  }

  /** Esquece agora uma fonte que está fora do ar (em vez de esperar o prazo). */
  forget(key) {
    const s = this.sources[String(key)];
    if (s && s.state === 'gone') { this._dropSource(s.key); this._save(); this._changed(); }
    return this.state();
  }

  /** Trocou a pasta (ou desligou): o índice das fontes que não estão na pasta nova não serve mais. */
  folderChanged() {
    this.stop();
    for (const key of Object.keys(this.sources)) this._dropSource(key);
    this.folderTitle = '';
    this.lastRefresh = null;
    this.error = null;
    this._save();
    this._changed();
  }

  /** Confere a pasta e lê o que há de novo em cada fonte. Uma leitura de cada vez. */
  refresh() {
    if (this.running) return this.running;
    this.ac = new AbortController();
    this.running = this._refresh(this.ac.signal).finally(() => { this.running = null; this.syncing = null; this._changed(); });
    return this.running;
  }

  stop() { this.ac?.abort(); }

  async _refresh(signal) {
    const folderId = this.getFolderId();
    if (folderId == null) return this.state();
    this.error = null;
    this.syncing = { key: null, title: '', found: 0, phase: 'folder', pauseUntil: null };
    this._changed();
    let chats;
    try {
      const folders = await this.telegram.listFolders();
      this.folderTitle = folders.find((f) => f.id === Number(folderId))?.title || this.folderTitle;
      chats = await this._call(() => this.telegram.folderChats(folderId), signal);
    } catch (err) {
      if (err?.code === 'NO_FOLDER') { chats = []; this.error = 'A pasta escolhida não existe mais no Telegram. Escolha outra.'; } else { this.error = friendlyError(err); return this.state(); }
    }
    if (signal.aborted) return this.state();
    const t = this.now();
    const inFolder = new Set(chats.map((c) => c.key));
    for (const c of chats) {
      const s = this.sources[c.key] || (this.sources[c.key] = { key: c.key, enabled: true, count: 0, topId: 0, lowId: 0, complete: false });
      if (c.title) s.title = c.title;
      s.kind = c.kind;
      s.username = c.username;
      s.protected = c.protected;
      if (c.gone) this._markGone(s, c.reason || 'sem acesso', t); else { s.state = 'ok'; s.reason = ''; s.goneAt = null; }
    }
    for (const s of Object.values(this.sources)) if (!inFolder.has(s.key)) this._markGone(s, 'saiu da pasta', t);
    // Fora do ar há tempo demais: o índice não volta a servir
    for (const s of Object.values(this.sources)) if (s.state === 'gone' && s.goneAt && t - s.goneAt >= this.keepGoneMs) this._dropSource(s.key);
    this._save();
    this._changed();
    const live = this._live();
    for (let i = 0; i < live.length; i++) {
      if (signal.aborted) break;
      await this._sync(live[i], signal, { index: i + 1, of: live.length });
    }
    this.lastRefresh = this.now();
    this._save();
    this._sweepFiles();
    this._trimCovers();
    return this.state();
  }

  _markGone(s, reason, t) {
    if (s.state !== 'gone') { s.state = 'gone'; s.goneAt = t; }
    s.reason = reason;
  }

  /** Uma chamada ao Telegram que espera as pausas pedidas (FLOOD_WAIT) e tenta de novo. */
  async _call(fn, signal) {
    for (let attempt = 0; ; attempt++) {
      try { return await fn(); } catch (err) {
        const wait = floodWaitSeconds(err);
        if (!wait || wait > MAX_WAIT_S || attempt >= 5 || signal?.aborted) throw err;
        if (this.syncing) { this.syncing.pauseUntil = this.now() + wait * 1000; this._changed(); }
        await sleep((wait + 1) * 1000, signal);
        if (this.syncing) this.syncing.pauseUntil = null;
      }
    }
  }

  /**
   * Quanto da primeira leitura de uma fonte já foi (0 a 1). Pelas mensagens com arquivo já
   * percorridas, quando o Telegram disse o total; senão, pela posição na conversa (a leitura vai
   * da mensagem mais nova, topId, até a primeira).
   */
  _fraction(s) {
    if (s.complete) return 1;
    if (s.docsTotal > 0 && s.scanned != null) return Math.min(0.999, s.scanned / s.docsTotal);
    if (s.topId > 0 && s.lowId > 0) return Math.min(0.999, Math.max(0, 1 - s.lowId / s.topId));
    return 0;
  }

  async _sync(s, signal, pos = { index: 1, of: 1 }) {
    const key = s.key;
    const list = this._entries(key);
    const have = new Set(list.map((e) => e.id));
    const started = this.now();
    const from = this._fraction(s);
    this.syncing = { key, title: s.title, found: list.length, phase: s.complete ? 'new' : 'first', pauseUntil: null, index: pos.index, of: pos.of, fraction: from, scanned: s.scanned ?? null, total: s.docsTotal ?? null, etaMs: null };
    this._changed();
    /** Atualiza o andamento que a tela mostra: fração, contagem e o tempo que falta (pelo ritmo desta leitura). */
    const progress = () => {
      const f = this._fraction(s);
      const elapsed = this.now() - started;
      const eta = f > from + 0.01 && elapsed > 8000 ? Math.round((elapsed * (1 - f)) / (f - from)) : null;
      Object.assign(this.syncing, { found: list.length, fraction: f, scanned: s.scanned ?? null, total: s.docsTotal ?? null, etaMs: eta });
    };
    const add = (items) => {
      let top = s.topId || 0;
      for (const it of items) {
        top = Math.max(top, it.id);
        if (have.has(it.id) || !isSupportedName(it.name)) continue;
        have.add(it.id);
        list.push({ id: it.id, n: it.name, s: it.size, c: it.caption || '', d: it.date });
      }
      return top;
    };
    const page = async (opts) => {
      const r = await this._call(() => this.telegram.chatDocuments(key, { limit: PAGE, ...opts }), signal);
      await sleep(this.pauseMs, signal);
      return r;
    };
    try {
      // 1. O que chegou depois da última leitura
      if (s.topId) {
        let offsetId = 0;
        let top = s.topId;
        for (;;) {
          if (signal.aborted) return;
          const r = await page({ offsetId, minId: s.topId });
          top = Math.max(top, add(r.items));
          if (r.end || !r.lowest) break;
          offsetId = r.lowest;
        }
        s.topId = top;
      }
      // 2. A primeira leitura (ou a continuação dela), das mais novas para as mais antigas
      let pages = 0;
      while (!s.complete) {
        if (signal.aborted) break;
        const first = !s.lowId;
        const r = await page({ offsetId: s.lowId || 0, minId: 0 });
        const top = add(r.items);
        if (!s.topId) s.topId = top;
        if (r.lowest) s.lowId = r.lowest;
        // Quantas mensagens com arquivo a fonte tem e quantas já passaram (só se a conta começou do início)
        if (r.total != null) s.docsTotal = Math.max(r.total, s.docsTotal || 0);
        if (first) s.scanned = 0;
        if (s.scanned != null) s.scanned += r.count || 0;
        if (r.end || !r.lowest) s.complete = true;
        progress();
        if (++pages % SAVE_EVERY === 0) { s.count = list.length; this._saveIndex(key); this._save(); }
        this._changed();
      }
      s.error = null;
      s.syncedAt = this.now();
    } catch (err) {
      const raw = rawMessage(err);
      if (err?.code === 'SOURCE_GONE' || GONE.test(raw)) this._markGone(s, 'sem acesso', this.now());
      else s.error = floodWaitSeconds(err) ? 'O Telegram pediu uma pausa longa. A leitura continua na próxima atualização.' : friendlyError(err);
    }
    list.sort((a, b) => b.id - a.id);
    s.count = list.length;
    this._saveIndex(key);
    this._save();
  }

  startAuto(ms = 30 * 60 * 1000) {
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (this.getFolderId() != null) this.refresh().catch(() => {}); }, ms);
    this.timer.unref?.();
  }

  shutdown() { clearInterval(this.timer); this.flushSeen(); this.stop(); for (const d of this.downloads) d.ac?.abort(); }

  // ── Busca ────────────────────────────────────────────────────────────────

  // ── Verificados: o que você já olhou e decidiu não baixar agora ──────────
  // Ficam escondidos da busca (a não ser que o filtro peça). Um arquivo pequeno por fonte, só com
  // os números das mensagens; some junto com a fonte quando ela é apagada de vez.

  _seenFile(key) { return path.join(this.seenDir, `${String(key).replace(/[^a-z0-9]/gi, '')}.json`); }

  _seen(key) {
    if (!this.seen.has(key)) { const list = readJson(this._seenFile(key), []); this.seen.set(key, new Set(Array.isArray(list) ? list.map(Number) : [])); }
    return this.seen.get(key);
  }

  _saveSeenSoon(key) {
    this.seenDirty.add(key);
    clearTimeout(this.seenTimer);
    this.seenTimer = setTimeout(() => this.flushSeen(), 700);
  }

  flushSeen() {
    clearTimeout(this.seenTimer);
    for (const key of this.seenDirty) {
      const set = this.seen.get(key);
      if (!set || !set.size) { fs.rmSync(this._seenFile(key), { force: true }); continue; }
      fs.mkdirSync(this.seenDir, { recursive: true });
      writeJsonAtomic(this._seenFile(key), [...set]);
    }
    this.seenDirty.clear();
  }

  seenCount() { return this._live().reduce((n, x) => n + this._seen(x.key).size, 0); }

  /** Marca (ou desmarca) estes resultados como verificados. → quantos mudaram */
  markSeen(refs, on = true) {
    let changed = 0;
    const moved = new Set();
    for (const ref of refs || []) {
      const x = this._entry(ref);
      if (!x) continue;
      const set = this._seen(x.s.key);
      if (on ? !set.has(x.e.id) : set.has(x.e.id)) { if (on) set.add(x.e.id); else set.delete(x.e.id); changed++; moved.add(x.e); this._saveSeenSoon(x.s.key); }
    }
    // A busca guardada continua valendo: os que mudaram só saem dela (em vez de percorrer o índice
    // inteiro de novo a cada clique). Se eles passam a caber na lista, aí sim ela é refeita.
    if (changed && this.last && this.last.seen !== 'all') {
      if ((this.last.seen === 'hide') === on) this.last.list = this.last.list.filter((x) => !moved.has(x.e)); else this.last = null;
    }
    if (changed) this._changed();
    return { ok: true, changed, state: this.state() };
  }

  /** Marca (ou desmarca) de uma vez tudo o que a busca e os filtros atuais mostram. → quantos mudaram */
  markSeenQuery(opts = {}, on = true) {
    let changed = 0;
    for (const { s: src, e } of this._match({ ...opts, seen: on ? 'hide' : 'only' })) {
      if (opts.hideOwned && this.ownedOf(e.n, e.s)) continue;
      const set = this._seen(src.key);
      if (on) set.add(e.id); else set.delete(e.id);
      changed++;
      this._saveSeenSoon(src.key);
    }
    if (changed) { this.rev++; this._changed(); }
    return { ok: true, changed, state: this.state() };
  }

  /**
   * Os arquivos do índice que passam pela busca e pelos filtros (sem ordenar).
   * seen: 'hide' esconde os verificados (o normal), 'only' mostra só eles, 'all' mostra tudo.
   */
  _match({ q = '', format = '', source = '', seen = 'hide' } = {}) {
    // Um número na busca vale como número inteiro ("5" não acha "15" nem "2025"), com ou sem zeros à esquerda
    // O "nº" de "Tex nº 12" não conta: muitos arquivos trazem só "Tex 012"
    const words = hay(q).trim().split(' ').filter((w) => w && w !== 'n');
    const fmt = String(format || '').toLowerCase();
    const KNOWN = ['cbz', 'cbr', 'pdf', 'epub', 'mobi'];
    const out = [];
    for (const s of this._live()) {
      if (source && s.key !== source) continue;
      const done = this._seen(s.key);
      for (const e of this._entries(s.key)) {
        if (seen !== 'all' && (seen === 'only') !== done.has(e.id)) continue;
        const ext = extOf(e.n);
        if (fmt && (fmt === 'other' ? KNOWN.includes(ext) : ext !== fmt)) continue;
        if (words.length) {
          if (e.h == null) e.h = hay(`${e.n} ${e.c || ''}`);
          if (!words.every((w) => e.h.includes(/^\d+$/.test(w) ? ` ${w} ` : w))) continue;
        }
        out.push({ s, e, ext });
      }
    }
    return out;
  }

  /**
   * Procura no índice. q: palavras (todas têm de aparecer no nome ou na legenda).
   * → { total, results: [{ ref, key, id, name, ext, size, caption, date, source, owned, seen }] }
   */
  search({ q = '', format = '', source = '', hideOwned = false, seen = 'hide', sort = 'date', offset = 0, limit = 100 } = {}) {
    const list = this._list({ q, format, source, hideOwned: !!hideOwned, seen, sort });
    const shape = ({ s, e, ext }) => ({ ref: `${s.key}:${e.id}`, key: s.key, id: e.id, name: e.n, ext, size: e.s || 0, caption: e.c || '', date: e.d || 0, source: s.title, owned: this.ownedOf(e.n, e.s), seen: this._seen(s.key).has(e.id) });
    return { ok: true, total: list.length, results: list.slice(offset, offset + limit).map(shape) };
  }

  /**
   * A busca para a tela: igual a search, mas se "esconder o que já tenho" ainda precisa conferir o
   * índice inteiro com o acervo, confere antes em fatias, sem parar o resto do Admin.
   */
  async find(opts = {}) {
    if (opts.hideOwned) await this._warmOwned();
    return this.search(opts);
  }

  /** Marcar tudo o que a busca mostra, para a tela: confere antes com o acervo, em fatias, se precisar. */
  async markSeenFound(opts = {}, on = true) {
    if (opts.hideOwned) await this._warmOwned();
    return this.markSeenQuery(opts, on);
  }

  /** O que identifica uma busca: os filtros, as fontes no ar com o tamanho do índice de cada uma e o acervo. */
  _listKey(o) {
    const live = this._live().map((s) => `${s.key}:${this._entries(s.key).length}`).join(',');
    return JSON.stringify([o.q, o.format, o.source, o.hideOwned, o.seen, o.sort, this.rev, o.hideOwned ? this.ownedGen : 0, live]);
  }

  /**
   * Os arquivos da busca, já filtrados e em ordem. A última fica guardada: pedir a página seguinte
   * ou marcar um arquivo como verificado não percorre o índice de novo.
   */
  _list(o) {
    const key = this._listKey(o);
    if (this.last?.key === key) return this.last.list;
    let list = this._match(o);
    const cmp = { date: (a, b) => (b.e.d || 0) - (a.e.d || 0), size: (a, b) => (b.e.s || 0) - (a.e.s || 0), name: (a, b) => a.e.n.localeCompare(b.e.n, 'pt-BR', { numeric: true }) }[o.sort] || null;
    if (cmp) list.sort(cmp);
    // Esconder o que já está no acervo: a conta só pode ser feita olhando cada um
    if (o.hideOwned) list = list.filter((x) => !this.ownedOf(x.e.n, x.e.s));
    this.last = { key, hideOwned: o.hideOwned, seen: o.seen, list };
    return list;
  }

  // ── "Já tenho?" ──────────────────────────────────────────────────────────

  /**
   * A obra do acervo que este arquivo parece ser (ou null): pelo nome e, se o nome não diz nada,
   * pelo tamanho exato. A resposta de cada nome fica guardada; a do tamanho é uma consulta direta.
   */
  ownedOf(name, size = 0) {
    let v = this.owned.get(name);
    if (v === undefined) { v = this.ownedAsk(name) || null; this.owned.set(name, v); }
    return v || (size ? this.ownedSizeAsk(name, size) || null : null);
  }

  /** O acervo mudou: o que era "já tenho" pode não ser mais, e o contrário. */
  catalogChanged() {
    this.owned.clear();
    this.ownedGen++;
    this.ownedReset();
  }

  /**
   * Confere o índice inteiro com o acervo, um pouco de cada vez (a primeira conferência de
   * centenas de milhares de nomes leva alguns segundos; de uma vez só, o Admin ficaria parado).
   */
  _warmOwned() {
    if (this.ownedWarm === this.ownedGen) return Promise.resolve();
    if (this.warming) return this.warming;
    this.warming = (async () => {
      for (let again = true; again;) {
        const gen = this.ownedGen;
        let t = Date.now();
        let n = 0;
        for (const s of this._live()) {
          for (const e of [...this._entries(s.key)]) {
            this.ownedOf(e.n);
            if (++n % 500 === 0 && Date.now() - t > 14) { await new Promise((r) => setImmediate(r)); t = Date.now(); }
          }
        }
        // O acervo mudou no meio: confere de novo (o que já foi lido dos nomes não se perde)
        again = gen !== this.ownedGen;
        if (!again) this.ownedWarm = gen;
      }
    })().finally(() => { this.warming = null; });
    return this.warming;
  }

  _entry(ref) {
    const [key, id] = String(ref).split(':');
    const s = this.sources[key];
    const e = s && this._entries(key).find((x) => x.id === Number(id));
    return s && e ? { s, e } : null;
  }

  _dropEntry(key, id) {
    const list = this._entries(key);
    const i = list.findIndex((x) => x.id === Number(id));
    if (i < 0) return;
    list.splice(i, 1);
    this.rev++;
    if (this._seen(key).delete(Number(id))) this._saveSeenSoon(key);
    fs.rmSync(path.join(this._coverDir(key), `${Number(id)}.jpg`), { force: true });
    fs.rmSync(path.join(this._coverDir(key), `${Number(id)}.jpg.no`), { force: true });
    if (this.sources[key]) this.sources[key].count = list.length;
    this._saveIndex(key);
    this._save();
  }

  /** Confere se estes resultados ainda existem na fonte; os que sumiram saem do índice. → refs que sumiram */
  async verify(refs) {
    const by = new Map();
    for (const ref of refs || []) { const x = this._entry(ref); if (x) by.set(x.s.key, [...(by.get(x.s.key) || []), x.e.id]); }
    const gone = [];
    for (const [key, ids] of by) {
      let alive;
      try { alive = await this.telegram.chatMessagesExist(key, ids); } catch { continue; } // sem resposta: nada sai
      for (const id of ids) if (!alive.has(id)) { this._dropEntry(key, id); gone.push(`${key}:${id}`); }
    }
    if (gone.length) this._changed();
    return gone;
  }

  // ── Baixar ───────────────────────────────────────────────────────────────

  /**
   * Põe na fila de download. items: [{ ref, meta }] (meta: os dados que a pessoa corrigiu à mão,
   * que valem na ficha da importação). target: 'desktop' | 'zima' | 'both'.
   */
  download(items, target = 'desktop') {
    let queued = 0;
    for (const it of items || []) {
      const x = this._entry(it?.ref);
      if (!x) continue;
      if (x.s.protected) throw userError(`"${x.s.title}" tem o conteúdo protegido: o Telegram não deixa salvar os arquivos dela.`, 'PROTECTED');
      if (this.downloads.some((d) => d.ref === it.ref && ['waiting', 'downloading', 'importing'].includes(d.state))) continue;
      this.downloads = this.downloads.filter((d) => d.ref !== it.ref);
      this.downloads.push({ ref: it.ref, key: x.s.key, id: x.e.id, name: x.e.n, source: x.s.title, size: x.e.s || 0, done: 0, state: 'waiting', error: null, target: ['desktop', 'zima', 'both'].includes(target) ? target : 'desktop', meta: it.meta || null });
      queued++;
    }
    this._changed();
    this._pump();
    return { ok: true, queued, state: this.state() };
  }

  cancel(ref) {
    const d = this.downloads.find((x) => x.ref === String(ref));
    if (!d) return this.state();
    if (d.state === 'downloading') d.ac?.abort();
    else if (d.state === 'waiting') d.state = 'canceled';
    this._changed();
    return this.state();
  }

  clearFinished() {
    this.downloads = this.downloads.filter((d) => ['waiting', 'downloading', 'importing'].includes(d.state));
    this._changed();
    return this.state();
  }

  async _pump() {
    if (this.downloading) return;
    this.downloading = true;
    try {
      for (;;) {
        const d = this.downloads.find((x) => x.state === 'waiting');
        if (!d) break;
        await this._downloadOne(d);
      }
    } finally { this.downloading = false; this._sweepFiles(); }
  }

  async _downloadOne(d) {
    d.state = 'downloading';
    d.ac = new AbortController();
    this._changed();
    fs.mkdirSync(this.filesDir, { recursive: true });
    let file = path.join(this.filesDir, safeName(d.name));
    // Dois arquivos com o mesmo nome em fontes diferentes não se atropelam
    if (fs.existsSync(file)) file = path.join(this.filesDir, `${path.basename(file, path.extname(file))} (${d.key}-${d.id})${path.extname(file)}`);
    const part = `${file}.part`;
    let fd = null;
    let last = 0;
    try {
      const src = await this.telegram.chatFileSource(d.key, d.id);
      d.size = src.size || d.size;
      fd = fs.openSync(part, 'w');
      for (let off = 0; off < d.size; ) {
        if (d.ac.signal.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
        const buf = await src.fetchChunk(off, CHUNK);
        if (!buf.length) break;
        fs.writeSync(fd, buf);
        off += buf.length;
        d.done = off;
        if (this.now() - last > 300) { last = this.now(); this._changed(); }
      }
      fs.closeSync(fd);
      fd = null;
      if (d.size && d.done !== d.size) throw userError('O arquivo chegou incompleto. Tente de novo.', 'INCOMPLETE');
      fs.renameSync(part, file);
      d.state = 'importing';
      this._changed();
      await this.onDownloaded({ file, target: d.target, meta: d.meta, entry: { ref: d.ref, name: d.name, source: d.source } });
      d.state = 'done';
    } catch (err) {
      if (fd != null) { try { fs.closeSync(fd); } catch { /* já fechou */ } }
      rmQuiet(part);
      if (err?.name === 'AbortError') d.state = 'canceled';
      else {
        d.state = 'error';
        d.error = friendlyError(err);
        // A mensagem foi apagada na fonte: o resultado sai do índice
        if (err?.code === 'NOT_FOUND') this._dropEntry(d.key, d.id);
        if (err?.code === 'SOURCE_GONE' || GONE.test(rawMessage(err))) { const s = this.sources[d.key]; if (s) { this._markGone(s, 'sem acesso', this.now()); this._save(); } }
      }
    }
    d.ac = null;
    this._changed();
  }

  /**
   * Apaga da pasta de trabalho o que nem a importação nem a fila de envio usam mais (e os pedaços
   * soltos). O que acabou de ser baixado espera um pouco antes de poder sair. O que não der para
   * apagar agora fica para a próxima passada.
   */
  _sweepFiles() {
    let names;
    try { names = fs.readdirSync(this.filesDir); } catch { return; }
    const busy = this.inUse();
    const active = this.downloads.some((d) => d.state === 'downloading' || d.state === 'importing');
    for (const n of names) {
      const p = path.join(this.filesDir, n);
      if (n.endsWith('.part')) { if (!active) rmQuiet(p); continue; }
      if (active || busy.has(path.resolve(p).toLowerCase())) continue;
      let age = Infinity;
      try { age = Date.now() - fs.statSync(p).mtimeMs; } catch { continue; }
      if (this.graceMs > 0 && age < this.graceMs) continue;
      rmQuiet(p, { recursive: true });
    }
  }

  sweep() { this._sweepFiles(); }
}

module.exports = { TelegramSources, KEEP_GONE_MS };
