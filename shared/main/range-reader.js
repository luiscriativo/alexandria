// Leitura de um trecho (start..end) de um arquivo remoto em pedaços alinhados.
//
// O Telegram só entrega arquivos em blocos (upload.getFile): o deslocamento precisa ser
// múltiplo de 4 KB, o tamanho divisor de 1 MB, e um bloco não pode atravessar uma
// fronteira de 1 MB. Com blocos de 512 KB alinhados em 512 KB, tudo isso vale sempre.
// Para não depender da latência de cada pedido, alguns blocos seguintes são pedidos em
// paralelo (janela de pré-busca).
'use strict';

const CHUNK = 512 * 1024;

/** Converte o cabeçalho Range em { start, end } (end inclusivo) ou null se inválido. */
function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    // "bytes=-500": os últimos 500 bytes
    const n = Number(m[2]);
    if (n === 0) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return null;
  return { start, end, partial: true };
}

/**
 * Gera os bytes de start até end (inclusivo).
 * fetchChunk(offset, limit) → Promise<Buffer> pode devolver menos que `limit` no fim do arquivo.
 */
async function* readRange({ start, end, fetchChunk, chunkSize = CHUNK, concurrency = 3, signal }) {
  if (end < start) return;
  const first = Math.floor(start / chunkSize) * chunkSize;
  const last = Math.floor(end / chunkSize) * chunkSize;
  const pending = new Map(); // offset → Promise<Buffer>
  let nextToSchedule = first;

  const schedule = () => {
    while (pending.size < concurrency && nextToSchedule <= last && !signal?.aborted) {
      const off = nextToSchedule;
      const p = Promise.resolve().then(() => fetchChunk(off, chunkSize));
      p.catch(() => {}); // erro tratado quando chegar a vez deste bloco
      pending.set(off, p);
      nextToSchedule += chunkSize;
    }
  };

  for (let off = first; off <= last; off += chunkSize) {
    if (signal?.aborted) return;
    schedule();
    const buf = await pending.get(off);
    pending.delete(off);
    if (signal?.aborted) return;
    const from = off === first ? start - off : 0;
    const to = Math.min(buf.length, end - off + 1);
    if (from >= buf.length) return; // arquivo menor do que o informado
    yield buf.subarray(from, to);
    if (buf.length < chunkSize) return; // chegou ao fim do arquivo
  }
}

module.exports = { CHUNK, parseRange, readRange };
