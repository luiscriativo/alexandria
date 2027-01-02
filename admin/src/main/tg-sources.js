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
//  - Capas: a miniatura que o Telegram gerou para o arquivo ou a foto postada antes dele. Quando a
//    fonte não tem nenhuma das duas, a capa sai de dentro do próprio arquivo (a primeira página da
//    HQ, a capa do EPUB, a primeira página do PDF), lida na fonte sem baixar o arquivo. São
//    buscadas só para o que aparece na tela, poucas de cada vez, e ficam guardadas no disco (com um
//    limite de espaço).
//  - Cópias iguais: numa busca, os arquivos de mesmo formato e mesmo tamanho exato (a mesma cópia
//    repostada em vários canais) aparecem como um só, dizendo em quantas fontes está.
//  - Qualidade: numa busca, cada arquivo que aparece na tela é espiado na fonte, sem baixar
//    (shared/remote-probe.js): quantas páginas, o tamanho delas em pixels e a compressão. A medida
//    fica guardada pelo formato e tamanho do arquivo (vale para todas as cópias iguais). Sozinho
//    o Admin só faz isso, que é barato e não depende do costume de cada fonte. Baixar uma página
//    para medir pelos pixels se ela foi ampliada ou regravada (shared/image-quality.js) só acontece
//    quando a pessoa pede (comparar versões, ver uma página); a página fica guardada (com limite).
//  - Já no acervo: o arquivo da fonte que parece uma obra do acervo é comparado com o arquivo dela
//    (as duas medidas baratas, a da fonte e a do canal do acervo), para dizer se vale a troca:
//    melhor, igual, pior ou sem medida. Só para o que aparece na tela.
//  - Verificados: o que a pessoa marca como "já verifiquei" some da tela (e o que ainda esperava
//    na fila de capas e de medidas é desistido); a hora de cada marcação fica guardada, para a
//    lista dos verificados vir do último marcado para trás.
//  - Freio: quando o Telegram pede uma pausa, as capas e as medidas em segundo plano param até ela
//    passar, e a tela avisa. Os downloads que a pessoa pediu não entram nisso.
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
const { isSupportedName, extOf, EXT_FORMAT } = require('./shared/formats');
const { normalizeTitle } = require('./shared/requests');
const { probeRemote, samplePage, coverPage, peeker, PEEK } = require('./shared/remote-probe');
const { probeImage } = require('./shared/image-probe');
const { judgePage } = require('./shared/image-quality');
const pageLook = require('./shared/cover-compare');
// A nota de um arquivo pelas páginas medidas: a mesma conta da comparação na importação
const { summarizeJudges } = require('./shared/file-quality');

const DAY = 24 * 3600 * 1000;
const KEEP_GONE_MS = 7 * DAY;
const PAGE = 100;
const SAVE_EVERY = 10;          // páginas entre uma gravação e outra, na primeira leitura
const CHUNK = 512 * 1024;
const MAX_WAIT_S = 15 * 60;     // pausa pedida pelo Telegram maior que isto: para e avisa
const COVERS_MAX = 250 * 1024 * 1024; // espaço das capas guardadas; passando disso, saem as mais antigas
const COVERS_KEEP = 180 * 1024 * 1024;
const COVER_PARALLEL = 2;
// A regra de escolher a capa (shared/main/cover-guess.js). Quando ela muda, as capas guardadas pela
// regra antiga (e os "não tem capa") saem, para serem buscadas de novo quando aparecerem na tela.
const COVERS_RULE = '2';
const COVERS_MARK = 'regra.txt';
const NO_COVER = '.nada';           // marca de "nem a fonte nem o arquivo têm capa" (ao lado de onde a capa ficaria)
const INSIDE_COVER_MAX = 12 * 1024 * 1024; // página de abertura maior que isto não é baixada só para virar capa
const INSIDE_COVER_EXT = ['cbz', 'pdf', 'epub', 'mobi', 'azw3', 'azw']; // EPUB e MOBI só quando o arquivo diz qual é a capa (coverPage)
const INSIDE_COVER_SIDE = 480;      // o maior lado da capa tirada de um PDF
/** Falhas de rede e pausas do Telegram: não dizem nada sobre o arquivo, tenta-se de novo depois. */
const TRANSIENT = /TIMEOUT|Not connected|disconnected|ENET|ECONN|ETIMEDOUT|EAI_AGAIN|socket|sem rede|AbortError|USER_CANCELED/i;
const QUALITY_PARALLEL = 2;
const QUALITY_MAX = 30000;       // medidas guardadas; passando disso, saem as mais antigas
const QUALITY_TIMEOUT_MS = 90 * 1000;
const SAMPLES_MAX = 200 * 1024 * 1024; // espaço das páginas de amostra guardadas
const SAMPLES_KEEP = 140 * 1024 * 1024;
const EARLY_PAGE = ['cbr', 'rar', 'pdf']; // formatos em que só as primeiras páginas saem baratas
const PDF_PROBE_PAGE = 2;          // a página do PDF lida na medida barata (a terceira: pula a capa e o rosto)
// Alguns PDFs obrigam a ler um terço do arquivo para abrir uma página (um de 40 MB levou 50 s e
// 200 pedidos por página). Na medida e na capa, que o Admin faz sozinho, passa disto e para: fica
// para quando a pessoa pedir para ver ou comparar.
const PDF_BUDGET = 48;
// Quantos dos 64 bits da "cara" de duas páginas podem diferir para contarem como a mesma página
// (shared/main/cover-compare.js)
const SAME_PAGE_MAX = 12;
const BRAKE_MIN_MS = 20 * 1000; // o Telegram pediu pausa: as leituras em segundo plano param pelo menos isto
const SAMPLE_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp', pdf: 'jpg' };
/** Erros de quem lê o arquivo (não da rede): o arquivo está cortado ou não é o que o nome diz. */
const BROKEN = /central directory|invalid (zip|central|local|comment|characters)|not a zip|compressed.uncompressed size mismatch|unexpected EOF|relative offset|multi-disk|expected zip64/i;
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

/** Uma nota para comparar duas medidas baratas: a altura da página, descontada a compressão. 0 = sem medida. */
function pageScore(q) {
  if (!q || q.kind !== 'pages' || !q.h) return 0;
  const k = q.lossless ? 1 : q.q == null ? 0.95 : q.q >= 85 ? 1 : q.q >= 70 ? 0.93 : q.q >= 55 ? 0.82 : 0.65;
  return q.h * k;
}

/**
 * O arquivo da fonte (mine) contra o arquivo da obra que já está no acervo (theirs), pelas medidas
 * baratas dos dois. → { verdict, reason }
 *   'better'  a página é maior ou menos comprimida (mais de 12% na nota), ou é igual e o arquivo é
 *             mais completo (contagens exatas, 5% e 3 páginas a mais);
 *   'worse'   o contrário;
 *   'same'    mesma página e mesma quantidade;
 *   'unknown' falta a medida de um dos dois (reason diz de qual e por quê).
 * Tamanho em MB não entra na conta: arquivo maior não é página melhor.
 */
function compareOwned(mine, theirs) {
  const why = (q, who) => (!q ? `a medida ${who} não veio agora`
    : q.kind === 'text' ? `${who === 'deste arquivo' ? 'este arquivo' : 'o do acervo'} é livro de texto, sem página em imagem`
      : q.note === 'packed' ? `as páginas ${who === 'deste arquivo' ? 'deste CBR' : 'do CBR do acervo'} estão compactadas: só dá para medir baixando`
        : q.note === 'broken' ? `${who === 'deste arquivo' ? 'este arquivo' : 'o do acervo'} não abre (cortado ou corrompido)`
          : q.note === 'costly' ? `o PDF ${who} é pesado de ler sem baixar`
            : `não deu para ler ${who === 'deste arquivo' ? 'este arquivo' : 'o do acervo'} por dentro sem baixar`);
  const a = pageScore(mine);
  const b = pageScore(theirs);
  if (!a) return { verdict: 'unknown', reason: why(mine, 'deste arquivo') };
  if (!b) return { verdict: 'unknown', reason: why(theirs, 'do acervo') };
  if (a >= b * 1.12) return { verdict: 'better', reason: 'page' };
  if (b >= a * 1.12) return { verdict: 'worse', reason: 'page' };
  if (mine.exact && theirs.exact && mine.pages && theirs.pages) {
    if (mine.pages >= theirs.pages * 1.05 && mine.pages - theirs.pages >= 3) return { verdict: 'better', reason: 'pages' };
    if (theirs.pages >= mine.pages * 1.05 && theirs.pages - mine.pages >= 3) return { verdict: 'worse', reason: 'pages' };
  }
  return { verdict: 'same', reason: '' };
}

class TelegramSources extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                      pasta de dados do Admin
   * @param {object} o.telegram
   * @param {() => number|null} o.getFolderId   a pasta escolhida (null = nenhuma)
   * @param {(name: string) => object|null} [o.ownedOf]  a obra do acervo que este arquivo parece ser
   * @param {(name: string, size: number) => object|null} [o.ownedBySize]  a obra do acervo que tem um arquivo deste formato e deste tamanho exato
   * @param {(workId: string) => object|null} [o.ownedFile]  o arquivo principal de uma obra do acervo: { messageId, format, size, pages }
   * @param {() => void} [o.ownedReset]         o acervo mudou: quem responde ownedOf refaz o que guardava
   * @param {(x: object) => Promise<void>} [o.onDownloaded]  { file, target, meta, entry }: entrega o arquivo baixado
   * @param {() => Set<string>} [o.inUse]       caminhos (em minúsculas) que a importação e a fila ainda usam
   * @param {(file: object, index: number|null, withImage: boolean) => Promise<object>} [o.pdfPage]  lê uma página de um PDF publicado por trechos (a janela escondida do Admin); sem ele, PDF não é medido
   * @param {(image: Buffer) => Promise<object|null>} [o.imageMetrics]  { width, height, metrics } de uma página (a mesma janela); sem ele, a página de amostra não é medida pelos pixels
   * @param {(image: Buffer) => Promise<Buffer|null>} [o.shrinkImage]  reduz a página que vai virar capa (a mesma janela); sem ele, a página fica guardada como veio
   * @param {(image: Buffer) => Promise<Uint8Array|null>} [o.pageGray]  a página em 9 × 8 tons de cinza (imaging.tinyGray), para reconhecer a mesma página em outra versão
   */
  constructor({ dir, telegram, getFolderId, ownedOf = () => null, ownedBySize = () => null, ownedFile = () => null, ownedReset = () => {}, onDownloaded = async () => {}, fate = () => null, inUse = () => new Set(), pdfPage = null, imageMetrics = null, shrinkImage = null, pageGray = null, brakeMinMs = BRAKE_MIN_MS, pauseMs = 900, keepGoneMs = KEEP_GONE_MS, graceMs = 15 * 60 * 1000, now = Date.now }) {
    super();
    this.dir = path.join(dir, 'tg-fontes');
    this.indexDir = path.join(this.dir, 'indice');
    this.filesDir = path.join(this.dir, 'baixados');
    this.coversDir = path.join(this.dir, 'capas');
    this.seenDir = path.join(this.dir, 'verificados');
    this.seen = new Map();      // chave da fonte → Set dos números das mensagens verificadas
    this.seenAt = new Map();    // chave da fonte → Map(número da mensagem → quando foi marcada)
    this.ownedFile = ownedFile;
    this.seenDirty = new Set();
    this.seenTimer = null;
    this.coverWaiters = new Map(); // ref → promessa da capa em andamento
    this.coverQueue = [];
    this.coverBusy = 0;
    this._dropOldCovers();
    this.coverInside = [];    // capas que a fonte não tem: saem de dentro do arquivo, uma de cada vez
    this.coverInsideBusy = false;
    this.shrinkImage = shrinkImage;
    this.pageGray = pageGray;
    this.brakeMinMs = brakeMinMs;
    this.brakeUntil = 0;      // até quando as leituras em segundo plano estão paradas (0 = não estão)
    this.brakeTimer = null;
    telegram.on?.('flood-wait', (seconds) => this._brake(seconds));
    this.pdfPage = pdfPage;
    this.imageMetrics = imageMetrics;
    this.qualityFile = path.join(this.dir, 'qualidade.json');
    this.samplesDir = path.join(this.dir, 'amostras');
    this.qualityMap = null;          // formato:tamanho → a medida (lido do disco quando alguém pede)
    this.qualityTimer = null;
    this.qualityWaiters = new Map(); // formato:tamanho → promessa da medida em andamento
    this.qualityQueue = [];
    this.qualityBusy = 0;
    this.sampleWaiters = new Map();  // página de amostra em andamento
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
    this.fate = fate; // (download) → onde está agora o que ele trouxe: importação, fila de envio ou acervo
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

  /** Capas guardadas por uma regra antiga de escolha: saem todas (voltam quando os arquivos aparecerem na tela). */
  _dropOldCovers() {
    let rule = null;
    try { rule = fs.readFileSync(path.join(this.coversDir, COVERS_MARK), 'utf8').trim(); } catch { /* pasta nova, ou de antes da marca */ }
    if (rule === COVERS_RULE || !fs.existsSync(this.coversDir)) return;
    rmQuiet(this.coversDir, { recursive: true });
  }

  /**
   * A capa de um resultado: o caminho da imagem guardada, ou null se não há capa para ele. Vem da
   * fonte (miniatura do arquivo ou foto postada antes); se a fonte não tem, de dentro do arquivo.
   * A resposta (inclusive "não tem") fica no disco: cada capa é buscada uma vez.
   */
  cover(ref) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok' || x.s.protected) return Promise.resolve(null);
    const file = path.join(this._coverDir(x.s.key), `${x.e.id}.jpg`);
    if (fs.existsSync(file)) return Promise.resolve(file);
    if (fs.existsSync(`${file}${NO_COVER}`)) return Promise.resolve(null);
    if (this.coverWaiters.has(ref)) return this.coverWaiters.get(ref);
    const p = new Promise((resolve) => { this.coverQueue.push({ ref, key: x.s.key, id: x.e.id, name: x.e.n, file, resolve }); this._coverPump(); });
    this.coverWaiters.set(ref, p);
    return p;
  }

  /**
   * Por que a capa não veio: 'none' = nem a fonte nem o arquivo têm capa (está anotado, não se
   * pergunta de novo); 'later' = não foi buscada agora (pausa do Telegram, rede, saiu da fila) e
   * é pedida de novo quando o arquivo aparecer na tela outra vez.
   */
  coverMissing(ref) {
    const x = this._entry(ref);
    if (!x) return 'none';
    return fs.existsSync(`${path.join(this._coverDir(x.s.key), `${x.e.id}.jpg`)}${NO_COVER}`) ? 'none' : 'later';
  }

  /** Estes arquivos saíram da tela (foram marcados como verificados): o que ainda esperava na fila de capas e de medidas é desistido. */
  dropQueued(refs) {
    const gone = new Set((refs || []).map(String));
    if (!gone.size) return;
    for (const queue of [this.coverQueue, this.coverInside]) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (!gone.has(queue[i].ref)) continue;
        const [job] = queue.splice(i, 1);
        this.coverWaiters.delete(job.ref);
        job.resolve(null);
      }
    }
    for (let i = this.qualityQueue.length - 1; i >= 0; i--) {
      if (!gone.has(this.qualityQueue[i].ref)) continue;
      const [job] = this.qualityQueue.splice(i, 1);
      this.qualityWaiters.delete(job.key);
      job.resolve(null);
    }
  }

  /** A tela mudou de página: o que ainda estava esperando na fila de capas não é mais pedido. */
  dropCoverQueue() {
    for (const job of [...this.coverQueue.splice(0), ...this.coverInside.splice(0)]) { this.coverWaiters.delete(job.ref); job.resolve(null); }
  }

  async _coverPump() {
    while (!this._braked() && this.coverBusy < COVER_PARALLEL && this.coverQueue.length) {
      const job = this.coverQueue.shift();
      this.coverBusy++;
      (async () => {
        let out = null;
        let inside = false;
        try {
          const buf = await this._call(() => this.telegram.chatCover(job.key, job.id));
          // A fonte não tem capa para ele: vai para a fila das que saem de dentro do arquivo (mais
          // caras, uma de cada vez, sem segurar as capas prontas dos outros)
          if (buf && buf.length > 200) out = this._saveCover(job, buf); else inside = true;
        } catch { /* sem resposta agora: tenta de novo quando a linha aparecer outra vez */ }
        await sleep(120);
        this.coverBusy--;
        if (inside) { this.coverInside.push(job); this._coverInsidePump(); } else { this.coverWaiters.delete(job.ref); job.resolve(out); }
        this._coverPump();
      })();
    }
  }

  /** Grava a capa (ou, sem imagem, a marca de "não tem") e devolve o caminho dela (ou null). */
  _saveCover(job, buf) {
    fs.mkdirSync(path.dirname(job.file), { recursive: true });
    const mark = path.join(this.coversDir, COVERS_MARK);
    if (!fs.existsSync(mark)) fs.writeFileSync(mark, COVERS_RULE);
    if (buf && buf.length > 200) { fs.writeFileSync(job.file, buf); return job.file; }
    fs.writeFileSync(`${job.file}${NO_COVER}`, '');
    return null;
  }

  async _coverInsidePump() {
    if (this.coverInsideBusy) return;
    this.coverInsideBusy = true;
    try {
      for (let job = this._braked() ? null : this.coverInside.shift(); job; job = this._braked() ? null : this.coverInside.shift()) {
        let out = null;
        try {
          out = this._saveCover(job, await this._insideCover(job));
        } catch (err) {
          // Rede ou pausa do Telegram: nada é anotado. Qualquer outra falha é do arquivo: não tem capa
          if (!floodWaitSeconds(err) && !TRANSIENT.test(`${err?.name || ''} ${rawMessage(err)}`)) { try { this._saveCover(job, null); } catch { /* disco: fica para depois */ } }
        }
        this.coverWaiters.delete(job.ref);
        job.resolve(out);
        await sleep(150);
      }
    } finally { this.coverInsideBusy = false; }
  }

  /**
   * A capa tirada de dentro do arquivo, lendo na fonte só o índice e a página de abertura: a
   * primeira página da HQ, a capa do EPUB ou a primeira página do PDF. → Buffer (já pequena) ou null.
   */
  async _insideCover(job) {
    const ext = extOf(job.name);
    if (!INSIDE_COVER_EXT.includes(ext)) return null; // CBR e os outros: nem se abre o arquivo na fonte
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), QUALITY_TIMEOUT_MS);
    try {
      const src = await this._call(() => this.telegram.chatFileSource(job.key, job.id), ac.signal);
      if (ext === 'pdf') {
        if (!this.pdfPage) return null;
        try { return (await this._pdfMeasure(src, 0, true, { budget: PDF_BUDGET, maxSide: INSIDE_COVER_SIDE })).image?.buffer || null; } catch (err) {
          if (err?.code === 'PDF_COSTLY') return null; // caro demais só para uma capa
          throw err;
        }
      }
      const page = await this._call(() => coverPage(src, ext, { signal: ac.signal, maxBytes: INSIDE_COVER_MAX }), ac.signal);
      if (!page) return null;
      return this.shrinkImage ? await this.shrinkImage(page) : page;
    } finally { clearTimeout(timer); }
  }

  /** As capas guardadas passaram do limite: saem as usadas há mais tempo. */
  _trimCovers() {
    const files = [];
    let total = 0;
    let dirs;
    try { dirs = fs.readdirSync(this.coversDir); } catch { return; }
    for (const d of dirs) {
      if (d === COVERS_MARK) continue;
      // Pasta de capas de uma fonte que não existe mais
      if (!Object.keys(this.sources).some((k) => k.replace(/[^a-z0-9]/gi, '') === d)) { rmQuiet(path.join(this.coversDir, d), { recursive: true }); continue; }
      let inside;
      try { inside = fs.readdirSync(path.join(this.coversDir, d)); } catch { continue; }
      for (const n of inside) {
        const p = path.join(this.coversDir, d, n);
        // Marcas de "a fonte não tem capa" de antes de a capa poder sair de dentro do arquivo: o arquivo ganha outra chance
        if (n.endsWith('.jpg.no')) { rmQuiet(p); continue; }
        try { const st = fs.statSync(p); files.push({ p, size: st.size, at: st.mtimeMs }); total += st.size; } catch { /* sumiu */ }
      }
    }
    if (total <= COVERS_MAX) return;
    files.sort((a, b) => a.at - b.at);
    for (const f of files) { if (total <= COVERS_KEEP) break; if (rmQuiet(f.p)) total -= f.size; }
  }

  // ── Freio ────────────────────────────────────────────────────────────────

  /**
   * O Telegram pediu uma pausa de `seconds`: as capas e as medidas em segundo plano param até ela
   * passar (no mínimo brakeMinMs) e voltam sozinhas. Insistir só alonga a pausa e atrasa os
   * downloads que a pessoa pediu.
   */
  _brake(seconds) {
    const wait = Math.max(this.brakeMinMs, (Number(seconds) || 0) * 1000 + 1000);
    const until = this.now() + wait;
    if (until <= this.brakeUntil) return;
    this.brakeUntil = until;
    clearTimeout(this.brakeTimer);
    this.brakeTimer = setTimeout(() => {
      this.brakeUntil = 0;
      this._changed();
      this._coverPump();
      this._coverInsidePump();
      this._qualityPump();
    }, wait);
    this._changed();
  }

  _braked() { return this.brakeUntil > 0; }

  // ── Qualidade ────────────────────────────────────────────────────────────

  /** O que identifica o conteúdo de um arquivo: o formato e o tamanho exato (cópias iguais dão a mesma chave). */
  _qualityKey(ref, e) { return e.s > 0 ? `${extOf(e.n)}:${e.s}` : `ref:${ref}`; }

  _qualityData() {
    if (!this.qualityMap) {
      const d = readJson(this.qualityFile, null);
      this.qualityMap = new Map(Object.entries(d && d.items && typeof d.items === 'object' ? d.items : {}));
      this._reconcilePages(this.qualityMap);
    }
    return this.qualityMap;
  }

  _saveQualitySoon() {
    clearTimeout(this.qualityTimer);
    this.qualityTimer = setTimeout(() => this.flushQuality(), 900);
    this.qualityTimer.unref?.();
  }

  flushQuality() {
    clearTimeout(this.qualityTimer);
    this.qualityTimer = null;
    if (!this.qualityMap) return;
    if (this.qualityMap.size > QUALITY_MAX) {
      const old = [...this.qualityMap.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0)).slice(0, this.qualityMap.size - Math.round(QUALITY_MAX * 0.9));
      for (const [k] of old) this.qualityMap.delete(k);
    }
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.qualityFile, { version: 1, items: Object.fromEntries(this.qualityMap) });
  }

  /**
   * A medida de qualidade de um resultado (ver probeRemote): vem do que já foi guardado ou, na
   * primeira vez, espiando o arquivo na fonte, poucos de cada vez. null se não deu para medir agora.
   */
  quality(ref) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok' || x.s.protected) return Promise.resolve(null);
    return this._measure({ ref, key: this._qualityKey(ref, x.e), ext: extOf(x.e.n), skey: x.s.key, id: x.e.id, open: () => this.telegram.chatFileSource(x.s.key, x.e.id) });
  }

  /** A medida guardada com esta chave ou, na primeira vez, o pedido na fila (poucos de cada vez). job.open() abre o arquivo. */
  _measure(job) {
    const have = this._qualityData().get(job.key);
    if (have) return Promise.resolve(have);
    if (this.qualityWaiters.has(job.key)) return this.qualityWaiters.get(job.key);
    const p = new Promise((resolve) => { this.qualityQueue.push({ ...job, resolve }); this._qualityPump(); });
    this.qualityWaiters.set(job.key, p);
    return p;
  }

  /**
   * O arquivo da fonte que parece uma obra do acervo, comparado com o arquivo dela. →
   *   { owned: { id, title, bySize, format, size, pages }, mine, theirs, verdict, reason } ou null
   * (não parece nenhuma obra). mine e theirs são as medidas baratas (a deste arquivo, na fonte, e
   * a do arquivo do acervo, no canal); verdict: ver compareOwned.
   */
  async ownedQuality(ref) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok' || x.s.protected) return null;
    const o = this.ownedOf(x.e.n, x.e.s);
    if (!o) return null;
    const f = this.ownedFile(o.id) || null;
    const owned = { id: o.id, title: o.title, bySize: !!o.bySize, format: f?.format || '', size: f?.size || 0, pages: f?.pages || 0 };
    // O mesmo formato e o mesmo tamanho, byte a byte: é o mesmo arquivo, não há o que medir (é o
    // caso de quase tudo o que foi baixado destas mesmas fontes: nenhum pedido é feito ao Telegram)
    const ext = extOf(x.e.n);
    const sameBytes = !!f && f.size > 0 && f.size === x.e.s && (EXT_FORMAT[ext] || ext) === f.format;
    if (o.bySize || sameBytes) return { owned, mine: null, theirs: null, verdict: 'same-file', reason: '' };
    const [mine, theirs] = await Promise.all([
      this.quality(ref),
      f?.messageId && f.format && f.size ? this._measure({ ref: `acervo:${o.id}`, key: `${f.format}:${f.size}`, ext: f.format, open: () => this.telegram.fileSource(f.messageId) }) : Promise.resolve(null),
    ]);
    return { owned, mine, theirs, ...compareOwned(mine, theirs) };
  }

  /** A tela mudou de busca: o que ainda esperava na fila de medição não é mais pedido. */
  dropQualityQueue() {
    for (const job of this.qualityQueue.splice(0)) { this.qualityWaiters.delete(job.key); job.resolve(null); }
  }

  _qualityPump() {
    while (!this._braked() && this.qualityBusy < QUALITY_PARALLEL && this.qualityQueue.length) {
      const job = this.qualityQueue.shift();
      this.qualityBusy++;
      (async () => {
        let out = null;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), QUALITY_TIMEOUT_MS);
        try {
          const src = await this._call(() => job.open(), ac.signal);
          const m = await this._call(() => probeRemote(src, job.ext, { signal: ac.signal, pdf: this.pdfPage ? (source) => this._pdfMeasure(source, PDF_PROBE_PAGE, false, { budget: PDF_BUDGET }) : null }), ac.signal);
          out = { ...m, at: this.now() };
        } catch (err) {
          // Apagado na fonte: sai do índice. Arquivo cortado ou PDF caro de ler: fica anotado. Rede ou pausa: tenta de novo quando aparecer outra vez
          if (err?.code === 'NOT_FOUND') { if (job.skey) { this._dropEntry(job.skey, job.id); this._changed(); } }
          else if (err?.code === 'PDF_COSTLY') out = { kind: 'unknown', note: 'costly', at: this.now() };
          else if (BROKEN.test(rawMessage(err))) out = { kind: 'unknown', note: 'broken', at: this.now() };
        } finally { clearTimeout(timer); }
        if (out) { this._qualityData().set(job.key, out); this._saveQualitySoon(); }
        await sleep(100);
        this.qualityBusy--;
        this.qualityWaiters.delete(job.key);
        job.resolve(out);
        this._qualityPump();
      })();
    }
  }

  /**
   * PDF: o PDF.js lê o arquivo por trechos pequenos, direto da fonte. Sempre uma das primeiras
   * páginas: para chegar à página 98 ele lê as 97 anteriores, uma a uma (num PDF de 40 MB foram 202
   * pedidos à fonte, um terço do arquivo).
   */
  async _pdfMeasure(source, index, withImage, { budget = 0, maxSide = 0 } = {}) {
    const peek = peeker(source, { chunk: PEEK });
    const fetchChunk = (off, limit) => {
      // Recusa como um cancelamento: o servidor local não avisa a tela de um "erro de leitura"
      if (budget && peek.requests() >= budget) return Promise.reject(Object.assign(new Error('USER_CANCELED'), { name: 'AbortError', code: 'PDF_COSTLY' }));
      return peek.source.fetchChunk(off, limit);
    };
    let r;
    try { r = await this.pdfPage({ size: source.size, mimeType: 'application/pdf', fetchChunk, chunkSize: PEEK }, index, withImage, maxSide); } catch (err) {
      // Quem falha é o PDF.js, com a mensagem dele: o motivo de verdade é o limite de pedidos
      if (budget && peek.requests() >= budget) throw userError('Este PDF obriga a ler muito do arquivo para abrir uma página.', 'PDF_COSTLY');
      throw err;
    }
    const measure = r.w
      ? { kind: 'pages', pages: r.pages, exact: true, pageBytes: Math.round(source.size / Math.max(1, r.pages)), w: r.w, h: r.h, type: 'pdf', q: null, requests: peek.requests() }
      : { kind: 'text', pages: r.pages, exact: true, requests: peek.requests() };
    return withImage ? { ...r, measure } : measure;
  }

  /**
   * Uma página do arquivo para olhar e medir pelos pixels (ampliada? regravada?). index: qual
   * página (0 = a primeira); null = uma do miolo. A página fica guardada: pedir de novo não volta à fonte.
   * → { ok, file, index, pages, width, height, type, q, sub, lossless, bytes, metrics, judge, measure }
   * É sempre um pedido da pessoa (ver uma página, comparar versões): não passa pelo freio nem
   * pelo limite de pedidos do PDF.
   */
  async sample(ref, index = null) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok') throw userError('Este arquivo não está mais na fonte.', 'NOT_FOUND');
    if (x.s.protected) throw userError(`"${x.s.title}" tem o conteúdo protegido: o Telegram não deixa abrir os arquivos dela.`, 'PROTECTED');
    const ext = extOf(x.e.n);
    const key = this._qualityKey(ref, x.e);
    const base = await this.quality(ref);
    // CBR não tem índice e o PDF é lido página a página desde o começo: nos dois, uma das primeiras páginas
    const i = index == null ? (EARLY_PAGE.includes(ext) ? Math.min(4, Math.max(0, (base?.pages || 5) - 1)) : Math.floor((base?.pages || 1) / 2)) : Math.max(0, Math.floor(index) || 0);
    const name = `${key.replace(/[^a-z0-9]/gi, '-')}-p${i}`;
    const metaFile = path.join(this.samplesDir, `${name}.json`);
    const withMeasure = (s) => ({ ok: true, ...s, file: path.join(this.samplesDir, s.file), measure: this._qualityData().get(key) || base || null });
    const saved = readJson(metaFile, null);
    if (saved?.file && fs.existsSync(path.join(this.samplesDir, saved.file))) {
      const t = new Date();
      fs.utimes(path.join(this.samplesDir, saved.file), t, t, () => {});
      // Amostra guardada antes de as páginas ganharem "cara": calcula agora
      if (saved.look === undefined && this.pageGray) { saved.look = await this._pageLook(fs.readFileSync(path.join(this.samplesDir, saved.file))); writeJsonAtomic(metaFile, saved); }
      this._notePage(key, base, saved.index, saved.judge);
      return withMeasure(saved);
    }
    if (this.sampleWaiters.has(name)) return this.sampleWaiters.get(name);
    const job = (async () => {
      const src = await this._call(() => this.telegram.chatFileSource(x.s.key, x.e.id));
      let out;
      let data;
      if (ext === 'pdf') {
        if (!this.pdfPage) throw userError('Não dá para abrir uma página de PDF aqui.', 'UNSUPPORTED');
        const r = await this._pdfMeasure(src, i, true);
        if (!r.image) throw userError('Não foi possível desenhar a página deste PDF.', 'NO_PAGES');
        data = r.image.buffer;
        out = { index: r.index, pages: r.pages, width: r.image.width, height: r.image.height, type: 'pdf', q: null, sub: null, lossless: false, bytes: null, metrics: r.metrics || null };
      } else {
        const s = await this._call(() => samplePage(src, ext, i));
        const head = probeImage(s.data);
        if (!head) throw userError('A página de amostra não é uma imagem que dê para abrir.', 'NO_PAGES');
        const m = this.imageMetrics ? await this.imageMetrics(s.data).catch(() => null) : null;
        data = s.data;
        out = { index: s.index, pages: s.pages ?? base?.pages ?? null, width: m?.width || head.width, height: m?.height || head.height, type: head.type, q: head.quality ?? null, sub: head.sub || null, lossless: !!head.lossless, bytes: s.data.length, metrics: m?.metrics || null };
      }
      out.judge = judgePage(out.metrics);
      out.look = await this._pageLook(data);
      out.file = `${name}.${SAMPLE_EXT[out.type] || 'jpg'}`;
      fs.mkdirSync(this.samplesDir, { recursive: true });
      fs.writeFileSync(path.join(this.samplesDir, out.file), data);
      writeJsonAtomic(metaFile, out);
      this._notePage(key, base, out.index, out.judge);
      this._trimSamples();
      return withMeasure(out);
    })().finally(() => this.sampleWaiters.delete(name));
    this.sampleWaiters.set(name, job);
    return job;
  }

  /** A medida do arquivo passa a contar o que esta página mostrou (uma página já anotada não muda nada). */
  _notePage(key, base, index, judge) {
    const cur = this._qualityData().get(key) || base;
    if (!cur || cur.kind !== 'pages' || !judge) return;
    const before = cur.pxPages || (cur.px ? { [cur.px.index]: cur.px } : {});
    if (cur.pxPages && before[index]) return;
    const pxPages = { ...before, [index]: judge };
    this._qualityData().set(key, { ...cur, pxPages, px: summarizeJudges(pxPages) });
    this._saveQualitySoon();
  }

  /**
   * As páginas de amostra guardadas no disco contam na nota de cada arquivo, mesmo que a medida
   * dele não as tenha anotado (uma versão anterior guardava só a última página medida; ou a
   * medida foi refeita depois). Feito uma vez, ao ler as medidas.
   */
  _reconcilePages(map) {
    let names;
    try { names = fs.readdirSync(this.samplesDir); } catch { return; }
    const found = new Map(); // chave do arquivo → { posição: nota }
    for (const n of names) {
      const m = /^([a-z0-9]+)-(\d+)-p\d+\.json$/i.exec(n);
      if (!m) continue;
      const meta = readJson(path.join(this.samplesDir, n), null);
      if (!meta?.judge || !Number.isInteger(meta.index)) continue;
      const key = `${m[1]}:${m[2]}`;
      found.set(key, { ...(found.get(key) || {}), [meta.index]: meta.judge });
    }
    for (const [key, pages] of found) {
      const cur = map.get(key);
      if (!cur || cur.kind !== 'pages') continue;
      const pxPages = { ...(cur.pxPages || {}), ...pages };
      if (cur.pxPages && Object.keys(pxPages).length === Object.keys(cur.pxPages).length) continue;
      map.set(key, { ...cur, pxPages, px: summarizeJudges(pxPages) });
    }
  }

  /** A "cara" de uma página: 64 bits, em texto ("0110…"), ou null se a imagem não pôde ser reduzida. */
  async _pageLook(data) {
    if (!this.pageGray) return null;
    const bits = pageLook.hashOf(await this.pageGray(data).catch(() => null));
    return bits ? Array.from(bits).join('') : null;
  }

  /**
   * A página desta versão que vai ao lado da de referência numa comparação (look: a "cara" da de
   * referência). Vem a da mesma posição, e matched diz se é a mesma página (null: não deu para
   * saber). As versões nem sempre têm as páginas na mesma posição (capa dupla, créditos de quem
   * escaneou); procurar nas vizinhas custava até 9 páginas por versão e acertava pouco nos
   * arquivos reais, então a tela só avisa quando a página é outra.
   */
  async sampleLike(ref, index, look) {
    const s = await this.sample(ref, index);
    if (typeof look !== 'string' || look.length !== 64 || !s.look) return { ...s, matched: null };
    let diff = 0;
    for (let k = 0; k < 64; k++) if (s.look[k] !== look[k]) diff++;
    return { ...s, matched: diff <= SAME_PAGE_MAX };
  }

  /** As páginas de amostra passaram do limite: saem as usadas há mais tempo (a imagem e a ficha dela). */
  _trimSamples() {
    let names;
    try { names = fs.readdirSync(this.samplesDir); } catch { return; }
    const files = [];
    let total = 0;
    for (const n of names) {
      if (n.endsWith('.json')) continue;
      const p = path.join(this.samplesDir, n);
      try { const st = fs.statSync(p); files.push({ p, size: st.size, at: st.mtimeMs }); total += st.size; } catch { /* sumiu */ }
    }
    if (total <= SAMPLES_MAX) return;
    files.sort((a, b) => a.at - b.at);
    for (const f of files) {
      if (total <= SAMPLES_KEEP) break;
      if (rmQuiet(f.p)) { total -= f.size; rmQuiet(f.p.replace(/\.[a-z0-9]+$/i, '.json')); }
    }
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
      // after: depois de baixado, por onde o arquivo anda (a página Downloads mostra o caminho inteiro)
      downloads: this.downloads.map((x) => { const { ac, settled, ...d } = x; return d.state === 'done' ? { ...d, after: this._after(x) } : d; }),
      probePause: this._braked() ? this.brakeUntil : null, // o Telegram pediu pausa: até quando as capas e medidas estão paradas
    };
  }

  _changed() { this.emit('state', this.state()); }

  /** Por onde anda o que este download trouxe. Chegou ao fim (acervo, nada novo, Zima): não pergunta de novo. */
  _after(d) {
    if (d.settled) return d.settled;
    const f = this.fate(d) || null;
    if (f && ['done', 'none', 'zima'].includes(f.state)) d.settled = f;
    return f;
  }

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
        if (wait) this._brake(wait);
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

  shutdown() { clearInterval(this.timer); clearTimeout(this.brakeTimer); this.flushSeen(); if (this.qualityTimer) this.flushQuality(); this.dropQualityQueue(); this.stop(); for (const d of this.downloads) d.ac?.abort(); }

  // ── Busca ────────────────────────────────────────────────────────────────

  // ── Verificados: o que você já olhou e decidiu não baixar agora ──────────
  // Ficam escondidos da busca (a não ser que o filtro peça). Um arquivo pequeno por fonte, só com
  // os números das mensagens; some junto com a fonte quando ela é apagada de vez.

  _seenFile(key) { return path.join(this.seenDir, `${String(key).replace(/[^a-z0-9]/gi, '')}.json`); }

  /**
   * Os verificados de uma fonte. No disco, uma lista: cada item é [número da mensagem, quando foi
   * marcada], ou só o número (marcado antes de a hora ser guardada: fica no fim da ordem).
   */
  _seen(key) {
    if (!this.seen.has(key)) {
      const list = readJson(this._seenFile(key), []);
      const set = new Set();
      const at = new Map();
      for (const item of Array.isArray(list) ? list : []) {
        const id = Number(Array.isArray(item) ? item[0] : item);
        if (!Number.isFinite(id)) continue;
        set.add(id);
        if (Array.isArray(item) && Number(item[1]) > 0) at.set(id, Number(item[1]));
      }
      this.seen.set(key, set);
      this.seenAt.set(key, at);
    }
    return this.seen.get(key);
  }

  /** Quando cada verificado de uma fonte foi marcado: Map(número da mensagem → hora). */
  _seenTimes(key) { this._seen(key); return this.seenAt.get(key); }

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
      const at = this.seenAt.get(key) || new Map();
      fs.mkdirSync(this.seenDir, { recursive: true });
      writeJsonAtomic(this._seenFile(key), [...set].map((id) => (at.has(id) ? [id, at.get(id)] : id)));
    }
    this.seenDirty.clear();
  }

  seenCount() { return this._live().reduce((n, x) => n + this._seen(x.key).size, 0); }

  /** Marca (ou desmarca) estes resultados como verificados. → quantos mudaram */
  markSeen(refs, on = true) {
    let changed = 0;
    const moved = new Set();
    const t = this.now();
    for (const ref of refs || []) {
      const x = this._entry(ref);
      if (!x) continue;
      const set = this._seen(x.s.key);
      const at = this._seenTimes(x.s.key);
      if (on ? !set.has(x.e.id) : set.has(x.e.id)) {
        if (on) { set.add(x.e.id); at.set(x.e.id, t); } else { set.delete(x.e.id); at.delete(x.e.id); }
        changed++;
        moved.add(x.e);
        this._saveSeenSoon(x.s.key);
      }
    }
    // Saíram da tela: a capa e a medida que ainda esperavam na fila não são mais buscadas
    if (on) this.dropQueued(refs);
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
    const t = this.now();
    for (const { s: src, e } of this._match({ ...opts, seen: on ? 'hide' : 'only' })) {
      if (opts.hideOwned && this.ownedOf(e.n, e.s)) continue;
      const set = this._seen(src.key);
      const at = this._seenTimes(src.key);
      if (on) { set.add(e.id); at.set(e.id, t); } else { set.delete(e.id); at.delete(e.id); }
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
   * → { total, results: [{ ref, key, id, name, ext, size, caption, date, source, owned, seen, copies, quality }] }
   *   copies: as outras cópias iguais deste arquivo (só numa busca): [{ ref, source }]
   *   quality: a medida de qualidade já guardada (ou null: a tela pede quando o arquivo aparece)
   */
  search({ q = '', format = '', source = '', hideOwned = false, seen = 'hide', sort = 'date', offset = 0, limit = 100 } = {}) {
    const list = this._list({ q, format, source, hideOwned: !!hideOwned, seen, sort });
    const measured = String(q || '').trim() ? this._qualityData() : null;
    const shape = ({ s, e, ext, same }) => {
      const ref = `${s.key}:${e.id}`;
      return {
        ref, key: s.key, id: e.id, name: e.n, ext, size: e.s || 0, caption: e.c || '', date: e.d || 0, source: s.title, owned: this.ownedOf(e.n, e.s), seen: this._seen(s.key).has(e.id), seenAt: this._seenTimes(s.key).get(e.id) || 0,
        copies: (same || []).map((c) => ({ ref: `${c.s.key}:${c.e.id}`, source: c.s.title })),
        quality: measured ? measured.get(this._qualityKey(ref, e)) || null : null,
      };
    };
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
    // seen: do último marcado como verificado para trás (os de antes de a hora ser guardada, no fim, do mais novo para o mais antigo)
    const seenAt = (x) => this._seenTimes(x.s.key).get(x.e.id) || 0;
    const cmp = { seen: (a, b) => seenAt(b) - seenAt(a) || (b.e.d || 0) - (a.e.d || 0), date: (a, b) => (b.e.d || 0) - (a.e.d || 0), size: (a, b) => (b.e.s || 0) - (a.e.s || 0), name: (a, b) => a.e.n.localeCompare(b.e.n, 'pt-BR', { numeric: true }) }[o.sort] || null;
    if (cmp) list.sort(cmp);
    // Esconder o que já está no acervo: a conta só pode ser feita olhando cada um
    if (o.hideOwned) list = list.filter((x) => !this.ownedOf(x.e.n, x.e.s));
    // Numa busca, as cópias iguais (mesmo formato e mesmo tamanho exato) viram um resultado só: fica
    // a primeira na ordem pedida, e as outras vão penduradas nela. Sem busca a lista é o índice
    // inteiro, onde dois arquivos diferentes podem ter o mesmo tamanho por acaso.
    if (String(o.q || '').trim()) {
      const first = new Map();
      list = list.filter((x) => {
        if (!(x.e.s > 0)) return true;
        const k = `${x.ext}:${x.e.s}`;
        const head = first.get(k);
        if (!head) { first.set(k, x); return true; }
        (head.same = head.same || []).push(x);
        return false;
      });
    }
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
    fs.rmSync(path.join(this._coverDir(key), `${Number(id)}.jpg${NO_COVER}`), { force: true });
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

  /** Tira da lista os downloads que já acabaram (prontos, com erro ou cancelados). Os arquivos não são tocados. */
  dropDownloads(refs) {
    const out = new Set((refs || []).map(String));
    this.downloads = this.downloads.filter((d) => !out.has(d.ref) || ['waiting', 'downloading', 'importing'].includes(d.state));
    this._changed();
    return this.state();
  }

  /** A importação, a fila de envio ou o acervo mudaram: quem já baixou pode ter andado. */
  downloadsMoved() { if (this.downloads.some((d) => d.state === 'done' && !d.settled)) this._changed(); }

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
      d.file = file;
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
    d.endedAt = this.now();
    this._changed();
  }

  /**
   * Um arquivo da fonte, para abrir sem importar: { name, ext, format, size, source }.
   * format: o formato que a extensão sugere, como na importação (.rar é uma HQ em RAR, .zip em
   * ZIP, .7z em 7z); o de verdade só se sabe pelo conteúdo, depois de baixar.
   */
  entryInfo(ref) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok') throw userError('Este arquivo não está mais na fonte.', 'NOT_FOUND');
    if (x.s.protected) throw userError(`"${x.s.title}" tem o conteúdo protegido: o Telegram não deixa abrir os arquivos dela.`, 'PROTECTED');
    const ext = extOf(x.e.n);
    return { name: x.e.n, ext, format: EXT_FORMAT[ext] || ext, size: x.e.s || 0, source: x.s.title };
  }

  /**
   * Baixa o arquivo da fonte para `file`, só para visualizar: não entra na lista de downloads nem
   * na importação, e quem chama apaga o arquivo quando a janela fecha. onProgress(feito, total).
   */
  async fetchTo(ref, file, { signal, onProgress } = {}) {
    const x = this._entry(ref);
    if (!x || x.s.state !== 'ok') throw userError('Este arquivo não está mais na fonte.', 'NOT_FOUND');
    const src = await this.telegram.chatFileSource(x.s.key, x.e.id);
    const total = src.size || x.e.s || 0;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'w');
    let done = 0;
    try {
      while (done < total) {
        if (signal?.aborted) throw Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
        const buf = await src.fetchChunk(done, CHUNK);
        if (!buf.length) break;
        fs.writeSync(fd, buf);
        done += buf.length;
        onProgress?.(done, total);
      }
    } finally { fs.closeSync(fd); }
    if (total && done !== total) throw userError('O arquivo chegou incompleto. Tente de novo.', 'INCOMPLETE');
    return { size: done };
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

module.exports = { TelegramSources, KEEP_GONE_MS, compareOwned };
