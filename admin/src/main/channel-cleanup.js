// Apagar do canal o que um curso (ou uma aula, ou um item) usava: arquivos, legendas e capa.
// Nunca apaga uma mensagem que outro curso do catálogo ainda usa.
'use strict';

const { referencedMessageIds } = require('./shared/catalog-view');

/** Mensagens a apagar: as do que saiu, menos as que o catálogo restante ainda usa. */
function messagesToDelete(removedCourses, remainingCatalog) {
  const stillUsed = referencedMessageIds(remainingCatalog || { courses: [] });
  const all = [...referencedMessageIds(removedCourses)];
  return { ids: all.filter((id) => !stillUsed.has(id)), kept: all.filter((id) => stillUsed.has(id)).length };
}

/** "Curso" de mentira só com as aulas/itens que saíram (para apagar só eles). */
function asCourse({ lessons = [], items = [], cover = null }) {
  return { id: 'x', cover, modules: [{ id: 'x', lessons: [...lessons, { id: 'y', items }] }] };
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

module.exports = { messagesToDelete, asCourse, deleteInBatches };
