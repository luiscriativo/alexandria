// Apagar do canal o que uma obra usava (arquivo e capa). Nunca apaga uma mensagem que outra
// obra do catálogo ainda usa (a mesma capa pode servir a duas edições, por exemplo).
'use strict';

const { referencedMessageIds } = require('./shared/catalog-view');

/** Mensagens a apagar: as das obras que saíram, menos as que o catálogo restante ainda usa. */
function messagesToDelete(removedWorks, remainingCatalog) {
  const stillUsed = referencedMessageIds(remainingCatalog || { works: [] });
  const all = [...referencedMessageIds(removedWorks)];
  return { ids: all.filter((id) => !stillUsed.has(id)), kept: all.filter((id) => stillUsed.has(id)).length };
}

/**
 * Apaga em lotes de 100 (limite do Telegram por pedido). Um lote que falha não impede os
 * outros. Devolve { deleted, failed, error }.
 */
async function deleteInBatches(telegram, ids, { onProgress = () => {}, batch = 100 } = {}) {
  let deleted = 0;
  let failed = 0;
  let error = null;
  for (let i = 0; i < ids.length; i += batch) {
    const part = ids.slice(i, i + batch);
    onProgress({ done: i, total: ids.length });
    try {
      await telegram.deleteMessages(part);
      deleted += part.length;
    } catch (err) {
      failed += part.length;
      error = error || err;
    }
  }
  onProgress({ done: ids.length, total: ids.length });
  return { deleted, failed, error };
}

module.exports = { messagesToDelete, deleteInBatches };
