// Nome legível de uma obra baixada e a obra vista por outro dos seus formatos. Usado pelo
// leitor (pasta de downloads) e pelo servidor (download pelo navegador).
'use strict';

const { numberLabel, displayTitle } = require('./catalog-view');

const safeName = (n) => String(n || 'arquivo').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 160) || 'arquivo';

/** Nome legível para a obra baixada: "Série nº 012 - Título (1975).cbz". */
function downloadName(work) {
  const num = work.number && /^\d+$/.test(work.number) ? `nº ${work.number.padStart(3, '0')}` : numberLabel(work);
  const title = displayTitle(work);
  let base = title;
  if (work.series && !title.toLowerCase().startsWith(work.series.toLowerCase())) base = `${work.series}${num ? ` ${num}` : ''} - ${title}`;
  else if (num && work.number && !title.includes(work.number)) base = `${title} ${num}`;
  if (work.year) base += ` (${work.year})`;
  return `${safeName(base)}.${work.format}`;
}

/** A obra como se o arquivo fosse o de outro formato dela (para baixar). null se ela não tem esse formato. */
function asFormat(work, format) {
  if (!work || !format || format === work.format) return work;
  const a = (work.alternates || []).find((x) => x.format === format);
  return a ? { ...work, format: a.format, pages: a.pages || work.pages, file: { messageId: a.messageId, size: a.size, mimeType: a.mimeType, name: a.name } } : null;
}

module.exports = { safeName, downloadName, asFormat };
