// Ler um CBZ (ZIP) que está no canal sem baixar o arquivo inteiro.
//
// Um ZIP tem o índice no fim: com um pedido para o fim do arquivo dá para saber o nome, o
// tamanho e a posição de cada página; depois, cada página é buscada só quando alguém a pede.
// É o mesmo jeito do PDF (que abre por trechos), aplicado às HQs em CBZ. RAR, 7z e tar não
// têm esse índice no fim (ou são compactados num bloco só) e continuam precisando do arquivo todo.
'use strict';

const { Readable } = require('stream');
const yauzl = require('yauzl');
const { CHUNK, readRange } = require('./range-reader');

/** Leitor de trechos em cima do Telegram, com os últimos blocos guardados (o índice e o começo de cada página caem no mesmo bloco). */
class ChunkReader extends yauzl.RandomAccessReader {
  /**
   * @param {{ size: number, fetchChunk: (offset: number, limit: number) => Promise<Buffer> }} source
   * @param {AbortSignal} [signal]
   */
  constructor(source, signal, chunkSize = CHUNK) {
    super();
    this.source = source;
    this.signal = signal;
    this.chunkSize = chunkSize; // pedaços menores para quem só quer o índice e o começo de algumas páginas
    this.chunks = new Map(); // deslocamento → Promise<Buffer>
    this.fetched = 0;        // blocos pedidos ao canal (para medir quanto do arquivo veio)
  }

  _chunk(offset, limit) {
    let p = this.chunks.get(offset);
    if (p) { this.chunks.delete(offset); this.chunks.set(offset, p); return p; } // usado agora: vai para o fim da fila
    this.fetched++;
    p = Promise.resolve().then(() => this.source.fetchChunk(offset, limit));
    p.catch(() => this.chunks.delete(offset)); // falhou: o próximo pedido tenta de novo
    this.chunks.set(offset, p);
    if (this.chunks.size > 12) this.chunks.delete(this.chunks.keys().next().value);
    return p;
  }

  _readStreamForRange(start, end) {
    // yauzl pede [start, end): o leitor de trechos usa o fim inclusivo
    return Readable.from(readRange({ start, end: end - 1, fetchChunk: (off, limit) => this._chunk(off, limit), chunkSize: this.chunkSize, signal: this.signal, concurrency: 2 }));
  }
}

/**
 * Abre o ZIP remoto. Devolve { entries: [{ name, size, packed, method, offset }], read(name) → Buffer,
 * close(), stats() }. packed, method e offset dizem onde e como a entrada está guardada (tamanho
 * compactado, 0 = sem compressão e 8 = deflate, posição do cabeçalho dela no arquivo).
 * chunkSize: o tamanho dos pedaços pedidos à fonte (o normal serve para ler; menor, para espiar).
 */
function openRemoteZip(source, { signal, chunkSize = CHUNK } = {}) {
  const reader = new ChunkReader(source, signal, chunkSize);
  return new Promise((resolve, reject) => {
    yauzl.fromRandomAccessReader(reader, source.size, { lazyEntries: true, autoClose: false, decodeStrings: true, strictFileNames: false, validateEntrySizes: true }, (err, zip) => {
      if (err) { reject(err); return; }
      const byName = new Map();
      zip.on('entry', (e) => { if (!/\/$/.test(e.fileName)) byName.set(e.fileName, e); zip.readEntry(); });
      zip.on('error', reject);
      zip.on('end', () => resolve({
        entries: [...byName.values()].map((e) => ({ name: e.fileName, size: e.uncompressedSize, packed: e.compressedSize, method: e.compressionMethod, offset: e.relativeOffsetOfLocalHeader })),
        read: (name) => new Promise((res, rej) => {
          const entry = byName.get(name);
          if (!entry) { rej(new Error(`"${name}" não está no arquivo.`)); return; }
          zip.openReadStream(entry, (e2, stream) => {
            if (e2) { rej(e2); return; }
            const parts = [];
            stream.on('data', (d) => parts.push(d));
            stream.on('end', () => res(Buffer.concat(parts)));
            stream.on('error', rej);
          });
        }),
        close: () => { try { zip.close(); } catch { /* já fechado */ } },
        stats: () => ({ chunks: reader.fetched, bytes: Math.min(source.size, reader.fetched * chunkSize), size: source.size }),
      }));
      zip.readEntry();
    });
  });
}

module.exports = { openRemoteZip };
