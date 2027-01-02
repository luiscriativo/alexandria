// Imagens das páginas de um PDF, achadas sem decodificar nada: para cada página, diz se ela é
// "uma imagem escaneada só" guardada como JPEG dentro do PDF e, se for, onde estão os bytes desse
// JPEG no arquivo. Quem chama copia os bytes como estão (PDF → CBZ sem recomprimir, sem perder
// qualidade). A página que não serve volta como null e é desenhada pelo PDF.js.
//
// A regra da casa: nunca dizer "serve" errado. Qualquer dúvida (fonte na página, máscara, cor que
// não é RGB nem cinza, imagem girada, espelhada, cortada ou menor que a página, comando de desenho
// que este módulo não conhece) vira null. O PDF que este módulo não consegue ler (com senha, tabela
// de objetos estragada) volta com ok: false, e quem chama desenha todas as páginas.
//
// O arquivo é lido aos pedaços (há PDFs de 500 MB ou mais): o fim, as tabelas de objetos e cada
// objeto na hora em que é pedido.
'use strict';

const fs = require('fs');
const zlib = require('zlib');

const WINDOW = 16 * 1024; // pedaço lido do disco de cada vez (os objetos de uma página ficam perto um do outro)
const XREF_CHUNK = 64 * 1024; // primeiro pedaço lido de uma tabela de objetos
const SEARCH_CHUNK = 256 * 1024; // pedaço lido na busca do fim de um stream
const MAX_OBJECT = 16 * 1024 * 1024; // maior objeto sem stream (dicionário, lista) que se tenta ler
const MAX_XREF_BYTES = 256 * 1024 * 1024;
const MAX_XREF_SECTIONS = 2048;
const MAX_XREF_ENTRIES = 8e6;
const MAX_OBJSTM_BYTES = 32 * 1024 * 1024;
const MAX_PAGES = 200000;
const MAX_DEPTH = 64;
const MAX_CONTENT = 400; // bytes do desenho da página, depois de descompactado
const TOLERANCE = 0.03; // folga na proporção e na posição da imagem em relação à página

// ---------- As peças de um PDF ----------

/** Erro de leitura do PDF (nunca de disco): vira ok: false ou null para a página. */
class PdfError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason;
  }
}
const bad = (reason, message) => new PdfError(reason, message);

class Name { constructor(name) { this.name = name; } }
class Ref { constructor(num, gen) { this.num = num; this.gen = gen; } }
class Keyword { constructor(word) { this.word = word; } }
class PdfString { constructor(text) { this.text = text; } }
/** Um stream: o dicionário e onde os dados começam no arquivo (os dados só são lidos se pedidos). */
class PdfStream {
  constructor(dict, start) {
    this.dict = dict;
    this.start = start;
    this.length = -1; // ainda não conferido
    this.exact = false; // true: o /Length do dicionário bate com o endstream
  }
}

const EOF = Symbol('fim');
const DICT_OPEN = Symbol('<<');
const DICT_CLOSE = Symbol('>>');
const ARRAY_OPEN = Symbol('[');
const ARRAY_CLOSE = Symbol(']');

const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;

const nameOf = (v) => (v instanceof Name ? v.name : null);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isWord = (t, word) => t instanceof Keyword && t.word === word;
const isIoError = (e) => !!e && typeof e.syscall === 'string';

// ---------- Leitor de símbolos ----------

/**
 * Lê os símbolos de um pedaço do PDF. hitEnd fica true quando a leitura encostou no fim do pedaço:
 * se o pedaço não for o fim do arquivo, o que foi lido pode estar cortado e quem chamou lê de novo
 * com um pedaço maior.
 */
class Lexer {
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
    this.hitEnd = false;
  }

  /** Número, Name, PdfString, Keyword ou um dos símbolos (EOF, << >> [ ]). */
  readToken() {
    const { buf } = this;
    const len = buf.length;
    let p = this.pos;
    for (;;) { // espaços e comentários
      while (p < len && WS[buf[p]]) p++;
      if (p < len && buf[p] === 0x25) { while (p < len && buf[p] !== 10 && buf[p] !== 13) p++; continue; }
      break;
    }
    if (p >= len) { this.pos = p; this.hitEnd = true; return EOF; }
    const c = buf[p];
    if (c === 0x5b) { this.pos = p + 1; return ARRAY_OPEN; }
    if (c === 0x5d) { this.pos = p + 1; return ARRAY_CLOSE; }
    if (c === 0x28) return this.readLiteral(p + 1);
    if (c === 0x3c || c === 0x3e) {
      if (p + 1 >= len) { this.hitEnd = true; throw bad('syntax', 'o pedaço acabou no meio de um símbolo'); }
      if (buf[p + 1] === c) { this.pos = p + 2; return c === 0x3c ? DICT_OPEN : DICT_CLOSE; }
      if (c === 0x3c) return this.readHex(p + 1);
      throw bad('syntax', '">" solto');
    }
    if (c === 0x29) throw bad('syntax', '")" solto');
    if (c === 0x7b || c === 0x7d) { this.pos = p + 1; return new Keyword(String.fromCharCode(c)); }
    // nome, número ou palavra: vai até o próximo espaço ou delimitador
    let q = p + 1;
    while (q < len && !WS[buf[q]] && !DELIM[buf[q]]) q++;
    if (q >= len) this.hitEnd = true;
    this.pos = q;
    if (c === 0x2f) {
      const s = buf.toString('latin1', p + 1, q);
      return new Name(s.includes('#') ? s.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : s);
    }
    const word = buf.toString('latin1', p, q);
    return NUMBER.test(word) ? Number(word) : new Keyword(word);
  }

  /** Texto entre parênteses: parênteses aninhados e escapes com barra invertida. */
  readLiteral(p) {
    const { buf } = this;
    const len = buf.length;
    const out = [];
    let depth = 1;
    while (p < len) {
      let c = buf[p++];
      if (c === 0x5c) {
        if (p >= len) break;
        c = buf[p++];
        if (c === 0x6e) out.push(10);
        else if (c === 0x72) out.push(13);
        else if (c === 0x74) out.push(9);
        else if (c === 0x62) out.push(8);
        else if (c === 0x66) out.push(12);
        else if (c === 13) { if (p < len && buf[p] === 10) p++; } // barra no fim da linha: o texto continua
        else if (c === 10) { /* idem */ }
        else if (c >= 0x30 && c <= 0x37) { // \ddd em octal
          let v = c - 0x30;
          for (let k = 0; k < 2 && p < len && buf[p] >= 0x30 && buf[p] <= 0x37; k++) v = v * 8 + buf[p++] - 0x30;
          out.push(v & 255);
        } else out.push(c);
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) { this.pos = p; return new PdfString(Buffer.from(out).toString('latin1')); }
      out.push(c);
    }
    this.hitEnd = true;
    throw bad('syntax', 'texto sem o parêntese final');
  }

  /** Texto em hexadecimal: <48656C6C6F>. */
  readHex(p) {
    const { buf } = this;
    const len = buf.length;
    let hex = '';
    while (p < len) {
      const c = buf[p++];
      if (c === 0x3e) { this.pos = p; return new PdfString(Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex').toString('latin1')); }
      if (WS[c]) continue;
      if (!((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66))) throw bad('syntax', 'texto hexadecimal inválido');
      hex += String.fromCharCode(c);
    }
    this.hitEnd = true;
    throw bad('syntax', 'texto hexadecimal sem fim');
  }

  /** Monta o valor que começa no símbolo dado: número, referência (N G R), nome, texto, lista ou dicionário (Map). */
  parseValue(tok, depth = 0) {
    if (typeof tok === 'number') {
      if (isCount(tok)) { // pode ser o começo de uma referência: espia os dois símbolos seguintes
        const save = this.pos;
        let ref = null;
        try {
          const gen = this.readToken();
          if (isCount(gen) && isWord(this.readToken(), 'R')) ref = new Ref(tok, gen);
        } catch (e) { if (!(e instanceof PdfError)) throw e; }
        if (ref) return ref;
        this.pos = save;
      }
      return tok;
    }
    if (tok instanceof Name || tok instanceof PdfString) return tok;
    if (depth > MAX_DEPTH) throw bad('syntax', 'listas aninhadas demais');
    if (tok === ARRAY_OPEN) {
      const list = [];
      for (;;) {
        const t = this.readToken();
        if (t === ARRAY_CLOSE) return list;
        list.push(this.parseValue(t, depth + 1));
      }
    }
    if (tok === DICT_OPEN) {
      const dict = new Map();
      for (;;) {
        const key = this.readToken();
        if (key === DICT_CLOSE) return dict;
        if (!(key instanceof Name)) throw bad('syntax', 'dicionário com chave que não é nome');
        dict.set(key.name, this.parseValue(this.readToken(), depth + 1));
      }
    }
    if (tok instanceof Keyword) {
      if (tok.word === 'true') return true;
      if (tok.word === 'false') return false;
      if (tok.word === 'null') return null;
      throw bad('syntax', `palavra inesperada: ${tok.word.slice(0, 20)}`);
    }
    throw bad('syntax', 'valor incompleto');
  }
}

// ---------- Contas do desenho da página ----------

/** Junta duas transformações (a nova vale primeiro, como no comando cm). */
const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const apply = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
const numbers = (args, n) => args.length === n && args.every((v) => typeof v === 'number');

/**
 * A imagem cobre a página e aparece de pé? Confere três cantos da imagem (inferior esquerdo,
 * inferior direito, superior esquerdo) contra os cantos da página como ela aparece na tela, já
 * com o giro da página (/Rotate). Imagem girada, espelhada, cortada ou menor que a página não passa.
 */
function fillsPage(m, box, rotate) {
  const [x0, y0, x1, y1] = box;
  const shown = {
    0: [[x0, y0], [x1, y0], [x0, y1]],
    90: [[x1, y0], [x1, y1], [x0, y0]],
    180: [[x1, y1], [x0, y1], [x1, y0]],
    270: [[x0, y1], [x0, y0], [x1, y1]],
  }[rotate];
  const drawn = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1)];
  const tx = TOLERANCE * (x1 - x0);
  const ty = TOLERANCE * (y1 - y0);
  return drawn.every((p, i) => Math.abs(p[0] - shown[i][0]) <= tx && Math.abs(p[1] - shown[i][1]) <= ty);
}

/** O retângulo de recorte (já nas medidas da página) deixa a página inteira aparecer? */
function covers(rect, box) {
  const tx = TOLERANCE * (box[2] - box[0]);
  const ty = TOLERANCE * (box[3] - box[1]);
  return rect[0] <= box[0] + tx && rect[1] <= box[1] + ty && rect[2] >= box[2] - tx && rect[3] >= box[3] - ty;
}

// Dentro de um bloco de texto (BT … ET): comandos que só posicionam ou ajustam o texto, sem
// escrever nada. Um bloco assim, vazio, é costume de alguns programas que montam PDF a partir de
// imagens (o iText deixa "BT 0 1300 Td ET" em cada página) e não muda o que a página mostra.
const TEXT_IDLE_OPS = new Set(['Td', 'TD', 'Tm', 'T*', 'TL', 'Tc', 'Tw', 'Tz', 'Ts', 'Tr']);
// Comandos que só mudam o estado (espessura, cor, marcação) e não pintam nada
const STATE_OPS = new Set(['w', 'J', 'j', 'M', 'd', 'ri', 'i', 'g', 'G', 'rg', 'RG', 'k', 'K', 'cs', 'CS', 'sc', 'SC', 'scn', 'SCN', 'BMC', 'EMC', 'MP', 'DP']);

/** Desfaz o "predictor" de PNG usado nas tabelas de objetos compactadas (/Predictor 10 a 15). */
function unpredict(data, predictor, colors, bits, columns) {
  if (predictor == null || predictor === 1) return data;
  if (!Number.isInteger(predictor) || predictor < 10 || predictor > 15) throw bad('filter', 'predictor não atendido');
  if (![colors, bits, columns].every((v) => Number.isInteger(v) && v > 0) || columns > 1e6 || colors > 32 || bits > 16) throw bad('filter', 'predictor com medidas inválidas');
  const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
  const row = Math.ceil((columns * colors * bits) / 8);
  const rows = Math.floor(data.length / (row + 1));
  const out = Buffer.alloc(rows * row);
  for (let r = 0; r < rows; r++) {
    const kind = data[r * (row + 1)];
    const src = r * (row + 1) + 1;
    const dst = r * row;
    for (let i = 0; i < row; i++) {
      const x = data[src + i];
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = r > 0 ? out[dst - row + i] : 0;
      const c = r > 0 && i >= bpp ? out[dst - row + i - bpp] : 0;
      let v;
      if (kind === 0) v = x;
      else if (kind === 1) v = x + a;
      else if (kind === 2) v = x + b;
      else if (kind === 3) v = x + ((a + b) >> 1);
      else if (kind === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw bad('filter', 'linha de predictor inválida');
      out[dst + i] = v & 255;
    }
  }
  return out;
}

// ---------- O arquivo ----------

class PdfFile {
  constructor(fd, size) {
    this.fd = fd;
    this.size = size;
    this.win = null; // o último pedaço lido do disco
    this.winStart = 0;
    this.xref = new Map(); // número do objeto → [tipo, a, b]: 0 livre; 1 no arquivo (posição, geração); 2 dentro de um stream de objetos (qual, índice)
    this.trailer = null;
    this.cache = new Map(); // objetos já lidos (dicionários e afins; nunca os dados de um stream)
    this.objStms = new Map(); // streams de objetos já descompactados (os últimos usados)
    this.depth = 0;
  }

  readExact(offset, length) {
    const buf = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const n = fs.readSync(this.fd, buf, got, length - got, offset + got);
      if (!n) break;
      got += n;
    }
    return got === length ? buf : buf.subarray(0, got);
  }

  /** Até length bytes a partir de offset (menos, se o arquivo acabar antes). */
  read(offset, length) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.size || length <= 0) return Buffer.alloc(0);
    const len = Math.min(length, this.size - offset);
    if (this.win && offset >= this.winStart && offset + len <= this.winStart + this.win.length) return this.win.subarray(offset - this.winStart, offset - this.winStart + len);
    if (len >= WINDOW) return this.readExact(offset, len);
    this.win = this.readExact(offset, Math.min(WINDOW, this.size - offset));
    this.winStart = offset;
    return this.win.subarray(0, len);
  }

  // ----- Tabelas de objetos -----

  /** Lê a cadeia de tabelas, da mais nova para a mais antiga: a definição mais nova de um objeto vale. */
  loadXref() {
    if (this.read(0, 1024).indexOf('%PDF-') < 0) throw bad('not-pdf', 'não é um PDF');
    let at = -1;
    let tail = null;
    for (const span of [2048, XREF_CHUNK]) {
      const n = Math.min(this.size, span);
      tail = this.readExact(this.size - n, n);
      at = tail.lastIndexOf('startxref');
      if (at >= 0 || n === this.size) break;
    }
    const m = at < 0 ? null : /^startxref\s+(\d{1,16})/.exec(tail.toString('latin1', at, at + 40));
    if (!m) throw bad('xref', 'sem startxref no fim do arquivo');
    const seen = new Set();
    for (let offset = Number(m[1]); offset != null;) {
      if (seen.has(offset)) break; // a cadeia deu a volta
      if (seen.size >= MAX_XREF_SECTIONS) throw bad('xref', 'tabelas demais');
      seen.add(offset);
      const freed = new Set(); // o que esta tabela marcou como livre
      const sec = this.readXrefSection(offset, (num, type, a, b) => {
        if (this.xref.has(num)) return;
        this.addEntry(num, type, a, b);
        if (type === 0) freed.add(num);
      });
      if (!this.trailer) this.trailer = sec.dict;
      if (sec.dict.get('Encrypt') != null) throw bad('encrypted', 'PDF com senha');
      // Arquivo híbrido: os objetos compactados aparecem como livres na tabela clássica e a tabela
      // compactada (XRefStm) diz onde estão de verdade
      const extra = sec.table ? sec.dict.get('XRefStm') : null;
      if (isCount(extra) && !seen.has(extra)) {
        seen.add(extra);
        this.readXrefStream(extra, (num, type, a, b) => {
          if (!this.xref.has(num) || freed.has(num)) this.addEntry(num, type, a, b);
        });
      }
      const prev = sec.dict.get('Prev');
      offset = isCount(prev) ? prev : null;
    }
  }

  addEntry(num, type, a, b) {
    if (this.xref.size >= MAX_XREF_ENTRIES) throw bad('xref', 'objetos demais');
    this.xref.set(num, [type, a, b]);
  }

  readXrefSection(offset, add) {
    const probe = this.read(offset, 32);
    let i = 0;
    while (i < probe.length && WS[probe[i]]) i++;
    if (probe.toString('latin1', i, i + 4) === 'xref') return this.readXrefTable(offset, add);
    return this.readXrefStream(offset, add);
  }

  /** Tabela clássica: "xref", blocos "primeiro quantos" com uma linha por objeto, e o trailer. */
  readXrefTable(offset, add) {
    for (let size = XREF_CHUNK; ;) {
      const buf = this.read(offset, size);
      const atEof = offset + buf.length >= this.size;
      const lx = new Lexer(buf);
      const found = []; // de quatro em quatro: número, tipo, posição, geração
      let need = 0;
      try {
        if (!isWord(lx.readToken(), 'xref')) throw bad('xref', 'tabela de objetos não encontrada');
        for (;;) {
          const first = lx.readToken();
          if (isWord(first, 'trailer')) break;
          const count = lx.readToken();
          if (!isCount(first) || !isCount(count) || count > MAX_XREF_ENTRIES) throw bad('xref', 'tabela de objetos inválida');
          if (!atEof && lx.pos + count * 20 > buf.length) { // a tabela não coube: já pede o tamanho certo
            need = lx.pos + count * 20 + XREF_CHUNK;
            lx.hitEnd = true;
            throw bad('xref', 'tabela maior que o pedaço lido');
          }
          for (let k = 0; k < count; k++) {
            const pos = lx.readToken();
            const gen = lx.readToken();
            const kind = lx.readToken();
            if (!isCount(pos) || !isCount(gen)) throw bad('xref', 'linha inválida na tabela de objetos');
            if (isWord(kind, 'n')) found.push(first + k, 1, pos, gen);
            else if (isWord(kind, 'f')) found.push(first + k, 0, 0, 0);
            else throw bad('xref', 'linha inválida na tabela de objetos');
          }
        }
        const dict = lx.parseValue(lx.readToken());
        if (!(dict instanceof Map)) throw bad('xref', 'trailer inválido');
        if (atEof || !lx.hitEnd) {
          for (let k = 0; k < found.length; k += 4) add(found[k], found[k + 1], found[k + 2], found[k + 3]);
          return { dict, table: true };
        }
      } catch (e) {
        if (!(e instanceof PdfError) || atEof || !lx.hitEnd) throw e;
      }
      if (size >= MAX_XREF_BYTES) throw bad('xref', 'tabela de objetos grande demais');
      size = Math.min(MAX_XREF_BYTES, Math.max(size * 2, need));
    }
  }

  /** Tabela compactada (PDF 1.5): um stream /Type /XRef com linhas de largura fixa (/W). */
  readXrefStream(offset, add) {
    const s = this.readIndirectAt(offset, null);
    if (!(s instanceof PdfStream) || nameOf(s.dict.get('Type')) !== 'XRef') throw bad('xref', 'tabela de objetos não encontrada');
    const d = s.dict;
    const w = d.get('W');
    if (!Array.isArray(w) || w.length < 3 || !w.slice(0, 3).every((n) => isCount(n) && n <= 8)) throw bad('xref', 'tabela compactada sem /W');
    const [w0, w1, w2] = w;
    const rowLen = w0 + w1 + w2;
    if (!rowLen) throw bad('xref', 'tabela compactada sem /W');
    const data = this.streamData(s, MAX_XREF_BYTES, MAX_XREF_BYTES);
    let index = d.get('Index');
    if (!Array.isArray(index)) index = [0, d.get('Size')];
    const field = (p, n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + data[p + k]; return v; };
    let p = 0;
    for (let k = 0; k + 1 < index.length; k += 2) {
      const first = index[k];
      const count = index[k + 1];
      if (!isCount(first) || !isCount(count)) throw bad('xref', 'tabela compactada com /Index inválido');
      for (let j = 0; j < count && p + rowLen <= data.length; j++, p += rowLen) {
        const type = w0 ? field(p, w0) : 1;
        const a = field(p + w0, w1);
        const b = field(p + w0 + w1, w2);
        if (type === 1 || type === 2) add(first + j, type, a, b);
        else add(first + j, 0, 0, 0); // livre (ou tipo desconhecido, que a norma manda tratar como vazio)
      }
    }
    return { dict: d, table: false };
  }

  // ----- Objetos -----

  /** Lê "N G obj ..." na posição dada. Devolve o valor; se for um stream, um PdfStream (sem ler os dados). */
  readIndirectAt(offset, expectNum) {
    for (let size = 4096; ; size *= 4) {
      const buf = this.read(offset, size);
      const atEof = offset + buf.length >= this.size;
      const lx = new Lexer(buf);
      try {
        const num = lx.readToken();
        const gen = lx.readToken();
        if (!isCount(num) || !isCount(gen) || !isWord(lx.readToken(), 'obj')) throw bad('object', 'objeto não encontrado onde a tabela diz');
        if (expectNum != null && num !== expectNum) throw bad('object', 'a tabela aponta para outro objeto');
        let value = lx.parseValue(lx.readToken());
        if (value instanceof Map && isWord(lx.readToken(), 'stream')) {
          // os dados começam depois do fim da linha de "stream" (CR LF ou LF; aceita um CR sozinho)
          let p = lx.pos;
          while (buf[p] === 0x20) p++;
          if (p + 2 > buf.length) lx.hitEnd = true;
          if (buf[p] === 13) p++;
          if (buf[p] === 10) p++;
          value = new PdfStream(value, offset + p);
        }
        if (atEof || !lx.hitEnd) return value;
      } catch (e) {
        if (!(e instanceof PdfError) || atEof || !lx.hitEnd) throw e;
      }
      if (size >= MAX_OBJECT) throw bad('object', 'objeto grande demais');
    }
  }

  getObject(num, gen = 0) {
    const e = this.xref.get(num);
    if (!e || e[0] === 0) return null; // objeto que não existe vale null
    if (e[0] === 1 && e[2] !== gen) return null;
    if (this.cache.has(num)) return this.cache.get(num);
    if (this.depth > 40) throw bad('loop', 'objetos que apontam um para o outro sem fim');
    this.depth++;
    let value;
    try {
      value = e[0] === 1 ? this.readIndirectAt(e[1], num) : this.objectFromStream(e[1], e[2], num);
    } finally { this.depth--; }
    if (this.cache.size >= 20000) this.cache.clear();
    this.cache.set(num, value);
    return value;
  }

  /** Um objeto guardado dentro de um stream de objetos (/Type /ObjStm). */
  objectFromStream(stmNum, index, num) {
    let os = this.objStms.get(stmNum);
    if (os) this.objStms.delete(stmNum); // volta para o fim da fila
    else {
      const e = this.xref.get(stmNum);
      if (!e || e[0] !== 1) throw bad('objstm', 'stream de objetos não encontrado');
      const s = this.getObject(stmNum, e[2]);
      if (!(s instanceof PdfStream) || nameOf(this.get(s.dict, 'Type')) !== 'ObjStm') throw bad('objstm', 'stream de objetos inválido');
      const n = this.get(s.dict, 'N');
      const first = this.get(s.dict, 'First');
      if (!isCount(n) || !isCount(first) || n > 1e6) throw bad('objstm', 'stream de objetos inválido');
      const data = this.streamData(s, MAX_OBJSTM_BYTES, MAX_OBJSTM_BYTES);
      const lx = new Lexer(data);
      const nums = [];
      const offs = [];
      for (let k = 0; k < n; k++) {
        const a = lx.readToken();
        const b = lx.readToken();
        if (!isCount(a) || !isCount(b)) throw bad('objstm', 'stream de objetos inválido');
        nums.push(a);
        offs.push(first + b);
      }
      os = { data, nums, offs };
      if (this.objStms.size >= 8) this.objStms.delete(this.objStms.keys().next().value);
    }
    this.objStms.set(stmNum, os);
    const i = os.nums[index] === num ? index : os.nums.indexOf(num);
    if (i < 0) throw bad('objstm', 'objeto fora do stream de objetos');
    const lx = new Lexer(os.data, os.offs[i]);
    return lx.parseValue(lx.readToken());
  }

  /** Segue as referências até o valor. */
  resolve(v) {
    for (let i = 0; v instanceof Ref; i++) {
      if (i > 32) throw bad('loop', 'referências em círculo');
      v = this.getObject(v.num, v.gen);
    }
    return v;
  }

  get(dict, key) { return this.resolve(dict.get(key)); }

  // ----- Streams -----

  /** Vem "endstream" nesta posição (depois de no máximo um fim de linha e uns espaços)? */
  endsAt(pos) {
    const b = this.read(pos, 16);
    let i = 0;
    while (i < 4 && i < b.length && WS[b[i]]) i++;
    return b.toString('latin1', i, i + 9) === 'endstream';
  }

  /** Tamanho dos dados do stream: o /Length, se ele bate com o endstream; senão, procura o endstream. */
  streamLength(s) {
    if (s.length >= 0) return s.length;
    const declared = this.get(s.dict, 'Length');
    if (isCount(declared) && Number.isSafeInteger(declared) && s.start + declared <= this.size && this.endsAt(s.start + declared)) {
      s.exact = true;
      s.length = declared;
      return declared;
    }
    let end = -1;
    for (let pos = s.start; pos < this.size;) {
      const b = this.read(pos, SEARCH_CHUNK);
      const i = b.indexOf('endstream');
      if (i >= 0) { end = pos + i; break; }
      if (b.length <= 8) break;
      pos += b.length - 8;
    }
    if (end < 0) throw bad('stream', 'stream sem endstream');
    // o fim de linha antes de endstream não faz parte dos dados
    const t = this.read(Math.max(s.start, end - 2), Math.min(2, end - s.start));
    if (t.length === 2 && t[0] === 13 && t[1] === 10) end -= 2;
    else if (t.length && (t[t.length - 1] === 10 || t[t.length - 1] === 13)) end -= 1;
    s.length = end - s.start;
    return s.length;
  }

  /** Dados de um stream já descompactados. Só atende sem filtro ou /FlateDecode; outro filtro é erro. */
  streamData(s, maxRaw, maxOut) {
    const d = s.dict;
    if (d.get('F') != null) throw bad('stream', 'stream guardado em outro arquivo');
    let filters = this.get(d, 'Filter');
    filters = filters == null ? [] : Array.isArray(filters) ? filters.map((f) => this.resolve(f)) : [filters];
    if (filters.length > 1 || (filters.length && nameOf(filters[0]) !== 'FlateDecode')) throw bad('filter', 'filtro não atendido');
    const len = this.streamLength(s);
    if (len > maxRaw) throw bad('stream', 'stream grande demais');
    const raw = this.read(s.start, len);
    if (raw.length !== len) throw bad('stream', 'stream cortado');
    if (!filters.length) {
      if (raw.length > maxOut) throw bad('stream', 'stream grande demais');
      return raw;
    }
    let out;
    try { out = zlib.inflateSync(raw, { maxOutputLength: maxOut }); } catch (e) { throw bad('filter', `não descompactou: ${e.message}`); }
    let parms = this.get(d, 'DecodeParms');
    if (Array.isArray(parms)) parms = this.resolve(parms[0]);
    if (parms == null) return out;
    if (!(parms instanceof Map)) throw bad('filter', 'parâmetros de filtro inválidos');
    return unpredict(out, this.get(parms, 'Predictor'), this.get(parms, 'Colors') ?? 1, this.get(parms, 'BitsPerComponent') ?? 8, this.get(parms, 'Columns') ?? 1);
  }

  // ----- Páginas -----

  /** As páginas na ordem de leitura, cada uma com o que herda dos nós de cima da árvore. */
  pages() {
    const root = this.get(this.trailer, 'Root');
    if (!(root instanceof Map)) throw bad('pages', 'PDF sem catálogo');
    const top = this.get(root, 'Pages');
    if (!(top instanceof Map)) throw bad('pages', 'PDF sem árvore de páginas');
    const out = [];
    const seen = new Set();
    const walk = (ref, inherited, depth) => {
      if (depth > MAX_DEPTH) throw bad('pages', 'árvore de páginas funda demais');
      if (ref instanceof Ref) {
        if (seen.has(ref.num)) throw bad('pages', 'árvore de páginas em círculo');
        seen.add(ref.num);
      }
      const node = this.resolve(ref);
      if (!(node instanceof Map)) throw bad('pages', 'página inválida');
      const inh = { ...inherited };
      for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (node.has(key)) inh[key] = node.get(key);
      const kids = this.get(node, 'Kids');
      const type = nameOf(this.get(node, 'Type'));
      if (Array.isArray(kids) && type !== 'Page') {
        for (const kid of kids) walk(kid, inh, depth + 1);
      } else if (type === 'Pages') throw bad('pages', 'nó da árvore de páginas sem filhos');
      else {
        if (out.length >= MAX_PAGES) throw bad('pages', 'páginas demais');
        out.push({ dict: node, inh });
      }
    };
    walk(root.get('Pages'), {}, 0);
    // A contagem declarada tem de bater: se não bate, a numeração daqui pode não ser a de quem desenha
    if (this.get(top, 'Count') !== out.length) throw bad('pages', 'a contagem de páginas não bate com a árvore');
    return out;
  }

  box(v) {
    v = this.resolve(v);
    if (!Array.isArray(v) || v.length !== 4) return null;
    const n = v.map((x) => this.resolve(x));
    if (!n.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    const b = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
    return b[2] > b[0] && b[3] > b[1] ? b : null;
  }

  /** A área visível da página: o CropBox dentro do MediaBox, ou o MediaBox. */
  pageBox(inh) {
    const media = this.box(inh.MediaBox);
    if (!media) return null;
    const crop = this.box(inh.CropBox);
    if (!crop) return media;
    const both = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
    return both[2] > both[0] && both[3] > both[1] ? both : media;
  }

  /** O desenho da página: todos os streams de /Contents juntos. null se passar do tamanho ou usar outro filtro. */
  pageContent(page) {
    const c = this.get(page, 'Contents');
    const list = Array.isArray(c) ? c.map((x) => this.resolve(x)) : [c];
    const parts = [];
    let total = 0;
    for (const s of list) {
      if (s == null) continue;
      if (!(s instanceof PdfStream)) return null;
      const data = this.streamData(s, 4096, MAX_CONTENT + 1);
      total += data.length;
      if (total > MAX_CONTENT) return null;
      parts.push(data, Buffer.from('\n'));
    }
    return Buffer.concat(parts);
  }

  /** O estado gráfico chamado por "gs" deixa a imagem como ela é (sem transparência, mistura ou máscara)? */
  plainGState(res, name) {
    const all = this.get(res, 'ExtGState');
    if (name == null || !(all instanceof Map)) return false;
    const g = this.resolve(all.get(name));
    if (!(g instanceof Map)) return false;
    const one = (key) => { const v = this.get(g, key); return v == null || v === 1; };
    const named = (key, ok) => { const v = this.get(g, key); return v == null || ok.includes(nameOf(v)); };
    return one('CA') && one('ca') && named('SMask', ['None']) && named('BM', ['Normal', 'Compatible']) && named('TR', ['Identity']) && named('TR2', ['Identity', 'Default']);
  }

  /**
   * Percorre o desenho da página e devolve a transformação com que a imagem é desenhada, ou null
   * se o desenho tiver qualquer coisa além de "põe esta imagem aqui": só passam os comandos de
   * estado, um recorte retangular que deixe a página inteira à mostra, um único Do e blocos de
   * texto vazios (sem nada escrito).
   */
  placement(content, imageName, res, box) {
    const lx = new Lexer(content);
    const stack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    let args = [];
    let placed = null;
    let rect = null;
    let clip = false;
    let inText = false;
    for (;;) {
      const t = lx.readToken();
      if (t === EOF) break;
      if (!(t instanceof Keyword) || t.word === 'true' || t.word === 'false' || t.word === 'null') {
        if (args.length >= 64) return null;
        args.push(lx.parseValue(t));
        continue;
      }
      const op = t.word;
      if (inText) {
        // Dentro do bloco de texto só passa o que não escreve nada (sem Tj, TJ, ' nem ", e sem escolher fonte)
        if (op === 'ET') inText = false;
        else if (!TEXT_IDLE_OPS.has(op) && !STATE_OPS.has(op)) return null;
      } else if (op === 'BT') {
        inText = true;
      } else if (op === 'q') {
        if (stack.length >= 32) return null;
        stack.push(ctm);
      } else if (op === 'Q') {
        if (!stack.length) return null;
        ctm = stack.pop();
      } else if (op === 'cm') {
        if (!numbers(args, 6)) return null;
        ctm = mul(args, ctm);
      } else if (op === 'Do') {
        if (placed || args.length !== 1 || nameOf(args[0]) !== imageName) return null;
        placed = ctm;
      } else if (op === 're') {
        // um retângulo só, e sem giro torto (senão a conta do recorte abaixo não vale)
        if (rect || !numbers(args, 4) || !((ctm[1] === 0 && ctm[2] === 0) || (ctm[0] === 0 && ctm[3] === 0))) return null;
        const [x, y, w, h] = args;
        const pts = [apply(ctm, x, y), apply(ctm, x + w, y), apply(ctm, x, y + h), apply(ctm, x + w, y + h)];
        rect = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
      } else if (op === 'W' || op === 'W*') {
        if (!rect) return null;
        clip = true;
      } else if (op === 'n') {
        if (clip && !covers(rect, box)) return null;
        rect = null;
        clip = false;
      } else if (op === 'gs') {
        if (args.length !== 1 || !this.plainGState(res, nameOf(args[0]))) return null;
      } else if (op === 'BDC') {
        if (nameOf(args[0]) === 'OC') return null; // conteúdo que pode estar desligado
      } else if (!STATE_OPS.has(op)) return null; // texto, imagem embutida, traço, preenchimento ou comando desconhecido
      args = [];
    }
    return rect || inText ? null : placed;
  }

  /** 1 (cinza), 3 (RGB) ou 0 (cor que não serve: CMYK, paleta, Lab...). */
  colorComponents(cs) {
    cs = this.resolve(cs);
    if (cs instanceof Name) return cs.name === 'DeviceGray' ? 1 : cs.name === 'DeviceRGB' ? 3 : 0;
    if (Array.isArray(cs) && cs.length === 2 && nameOf(this.resolve(cs[0])) === 'ICCBased') {
      const icc = this.resolve(cs[1]);
      const n = icc instanceof PdfStream ? this.get(icc.dict, 'N') : null;
      if (n === 1 || n === 3) return n;
    }
    return 0;
  }

  /**
   * Se o começo do JPEG traz o bloco com o tamanho (SOF), ele tem de concordar com o PDF: mesma
   * largura e altura, 8 bits e o mesmo número de cores. Sem o bloco à vista, não há o que conferir.
   */
  jpegAgrees(start, length, width, height, comps) {
    const end = start + length;
    let pos = start + 2;
    for (let k = 0; k < 200 && pos + 10 <= end; k++) { // de bloco em bloco, lendo só o cabeçalho de cada um
      const b = this.read(pos, 10);
      if (b.length < 10 || b[0] !== 0xff) return true; // não é um bloco: nada a conferir
      const m = b[1];
      if (m === 0xff) { pos++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return b[4] === 8 && b.readUInt16BE(5) === height && b.readUInt16BE(7) === width && b[9] === comps;
      if (m === 0xda || m === 0xd9) return true; // os dados começaram sem o bloco de tamanho
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { pos += 2; continue; }
      pos += 2 + b.readUInt16BE(2);
    }
    return true;
  }

  /** A imagem da página, se a página for só ela; senão null. */
  pageImage(page) {
    const { dict, inh } = page;
    const res = this.resolve(inh.Resources);
    if (!(res instanceof Map)) return null;
    // 1. fonte nos recursos: a página pode ter texto
    const fonts = this.get(res, 'Font');
    if (fonts != null && !(fonts instanceof Map && fonts.size === 0)) return null;
    // 2. um único XObject, e ele é uma imagem
    const xobjects = this.get(res, 'XObject');
    if (!(xobjects instanceof Map) || xobjects.size !== 1) return null;
    const [[imageName, imageRef]] = xobjects;
    const img = this.resolve(imageRef);
    if (!(img instanceof PdfStream)) return null;
    const d = img.dict;
    if (nameOf(this.get(d, 'Subtype')) !== 'Image') return null;
    // 3. JPEG puro, sem máscara, sem troca de cores e sem nada que mude como ele aparece
    let filter = this.get(d, 'Filter');
    if (Array.isArray(filter)) filter = filter.length === 1 ? this.resolve(filter[0]) : null;
    if (nameOf(filter) !== 'DCTDecode') return null;
    for (const key of ['SMask', 'Mask', 'Decode', 'OC', 'F']) if (d.get(key) != null) return null;
    if (this.get(d, 'ImageMask') === true) return null;
    const bits = this.get(d, 'BitsPerComponent');
    if (bits != null && bits !== 8) return null;
    let parms = this.get(d, 'DecodeParms');
    if (Array.isArray(parms)) parms = parms.length === 1 ? this.resolve(parms[0]) : false;
    if (parms != null && !(parms instanceof Map && parms.size === 0)) return null;
    const width = this.get(d, 'Width');
    const height = this.get(d, 'Height');
    if (!isCount(width) || !isCount(height) || !width || !height) return null;
    // 4. cor: RGB ou cinza
    const comps = this.colorComponents(d.get('ColorSpace'));
    if (!comps) return null;
    // 5. o desenho da página é curto e só põe a imagem
    const box = this.pageBox(inh);
    if (!box) return null;
    let rotate = this.resolve(inh.Rotate) ?? 0;
    if (!Number.isInteger(rotate) || rotate % 90) return null;
    rotate = ((rotate % 360) + 360) % 360;
    const content = this.pageContent(dict);
    if (!content) return null;
    const m = this.placement(content, imageName, res, box);
    // 6. a imagem é a página inteira, de pé, na mesma proporção
    if (!m || !fillsPage(m, box, rotate)) return null;
    const bw = box[2] - box[0];
    const bh = box[3] - box[1];
    const shown = rotate % 180 ? bh / bw : bw / bh;
    if (Math.abs(width / height / shown - 1) > TOLERANCE) return null;
    // 7. os bytes são mesmo um JPEG
    const length = this.streamLength(img);
    if (length < 4) return null;
    const head = this.read(img.start, 2);
    if (head.length < 2 || head[0] !== 0xff || head[1] !== 0xd8) return null;
    if (!img.exact) { // tamanho achado pela busca do endstream: só vale se o JPEG termina onde deve
      const tail = this.read(img.start + length - 2, 2);
      if (tail.length < 2 || tail[0] !== 0xff || tail[1] !== 0xd9) return null;
    }
    if (!this.jpegAgrees(img.start, length, width, height, comps)) return null;
    return { offset: img.start, length, width, height, gray: comps === 1 };
  }
}

// ---------- O que o módulo oferece ----------

/**
 * Acha, para cada página do PDF, a imagem JPEG que é a página inteira.
 * @param {string} file  caminho do PDF
 * @returns {Promise<{ ok: boolean, pages: number, images: Array<null | { offset: number, length: number, width: number, height: number, gray: boolean }>, reason?: string }>}
 *   ok false (com pages 0 e images []) quando este módulo não consegue ler o PDF (com senha, tabela
 *   de objetos estragada, qualquer coisa inesperada). Não lança erro por causa de um PDF ruim; só
 *   os erros de disco (arquivo que não existe, sem permissão) passam adiante.
 *   images[i] é a página i na ordem de leitura; null quando a página tem de ser desenhada.
 */
async function pdfPageImages(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const pdf = new PdfFile(fd, fs.fstatSync(fd).size);
    let pages;
    try {
      pdf.loadXref();
      pages = pdf.pages();
    } catch (e) {
      if (isIoError(e)) throw e;
      return { ok: false, pages: 0, images: [], reason: e instanceof PdfError ? e.reason : 'unexpected' };
    }
    const images = [];
    for (let i = 0; i < pages.length; i++) {
      try {
        images.push(pdf.pageImage(pages[i]));
      } catch (e) {
        if (isIoError(e)) throw e;
        images.push(null); // página que não deu para entender: fica para ser desenhada
      }
      if (i % 64 === 63) await new Promise((resolve) => setImmediate(resolve)); // não prende o app num PDF comprido
    }
    return { ok: true, pages: pages.length, images };
  } finally {
    fs.closeSync(fd);
  }
}

/** Lê os bytes de uma imagem achada por pdfPageImages. → Buffer (um JPEG completo) */
function readPdfImage(file, img) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(img.length);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, img.offset + got);
      if (!n) throw new Error('O PDF mudou ou está cortado: a imagem não pôde ser lida inteira.');
      got += n;
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { pdfPageImages, readPdfImage };
