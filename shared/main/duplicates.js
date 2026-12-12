// Obras repetidas na importação: compara cada obra nova com o acervo e com as que vieram antes
// na mesma importação.
//
//  same    — o mesmo arquivo (mesma impressão digital): fica de fora, a não ser que você peça.
//  version — a mesma obra no mesmo formato, mas outro arquivo (outro scan, outro tamanho):
//            o app pergunta qual deixar.
//  format  — a obra já existe em outro formato: o arquivo vai como opção de download dela.
'use strict';

const { normalize, displayTitle, numberLabel } = require('./catalog-view');

/** "Patrulha Estelar nº 4 — Os Desertores" (série e número primeiro: é o que se reconhece). */
function workLabel(w) {
  const t = displayTitle(w);
  const num = numberLabel(w);
  if (!w.series || !num || t.startsWith(w.series)) return t;
  return `${w.series} ${num} — ${t}`;
}

// "Tex.012_(1975).cbr" e "tex 012 (1975).pdf" têm o mesmo nome
const stem = (name) => normalize(String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '')).replace(/[\s._-]+/g, ' ').trim();
const same = (a, b) => !!a && !!b && normalize(a) === normalize(b);

/** Os arquivos de uma obra do acervo: o principal e os outros formatos. */
function slotsOf(w) {
  return [
    { slot: 'main', format: w.format, size: w.file?.size || 0, fingerprint: w.fingerprint || '', name: w.file?.name || w.sourceName || '', pages: w.pages || 0, messageId: w.file?.messageId || null },
    ...(w.alternates || []).map((a) => ({ slot: a.format, format: a.format, size: a.size || 0, fingerprint: a.fingerprint || '', name: a.name || a.sourceName || '', pages: a.pages || 0, messageId: a.messageId })),
  ];
}

/** A obra que o rascunho descreve (meta + nome) e a obra x (do acervo ou outro rascunho) são a mesma? */
function sameWork(d, x) {
  const m = d.meta || {};
  if (stem(d.name) && stem(d.name) === stem(x.sourceName)) return true;
  if (m.isbn && x.isbn && m.isbn.replace(/-/g, '') === x.isbn.replace(/-/g, '')) return true;
  if (m.series && m.number && same(m.series, x.series) && same(m.number, x.number) && (m.volume ?? null) === (x.volume ?? null)) return true;
  // Livro sem série: mesmo título e mesmo autor
  if (!m.series && !x.series && m.kind === 'book' && x.kind === 'book' && same(m.title, x.title) && same((m.authors || [])[0], (x.authors || [])[0])) return true;
  return false;
}

function classify(d, slots) {
  const exact = slots.find((s) => s.fingerprint && s.fingerprint === d.fingerprint);
  if (exact) return { type: 'same', slot: exact.slot, existing: exact };
  const sameFormat = slots.find((s) => s.format === d.format);
  if (sameFormat) return { type: 'version', slot: sameFormat.slot, existing: sameFormat };
  return { type: 'format', slot: null, existing: slots[0] };
}

const DEFAULT = { same: 'skip', version: null, format: 'alternate' };

// Qual formato vira o principal (o que o Alexandria abre para ler) quando chegam vários
// juntos: HQ página a página, livro com texto que se ajusta; o PDF fica para baixar.
const COMIC_ORDER = ['cbz', 'cbr', 'cb7', 'cbt', 'pdf', 'epub', 'azw3', 'mobi', 'fb2'];
const BOOK_ORDER = ['epub', 'azw3', 'mobi', 'fb2', 'pdf', 'cbz', 'cbr', 'cb7', 'cbt'];
function formatRank(format, kind) {
  const i = (kind === 'book' ? BOOK_ORDER : COMIC_ORDER).indexOf(format);
  return i < 0 ? 99 : i;
}

/**
 * Para cada rascunho, a obra repetida e o que fazer com ele.
 * Devolve Map draftId → { type, workId | draftId, title, slot, existing, resolution, action }.
 * action: 'new' (obra nova), 'skip', 'alternate', 'replace' ou 'ask' (falta você escolher).
 */
function findDuplicates(drafts, works) {
  const out = new Map();
  const fresh = []; // rascunhos que vão virar obras novas (servem de base para os seguintes)
  const seen = []; // todos os anteriores, para achar a mesma cópia do arquivo
  // Repetida de um rascunho anterior da lista
  const fromDraft = (prev, type) => ({
    type, slot: 'main', draftId: prev.id, title: workLabel({ ...prev.meta, format: prev.format }), coverFile: prev.cover?.file || null,
    existing: { slot: 'main', format: prev.format, size: prev.size || 0, fingerprint: prev.fingerprint, name: prev.name, pages: prev.pages || 0 },
  });
  // Ordem de análise = quem vira o principal entre os da lista: o que você marcou como
  // principal; senão o melhor formato para ler; empatando, a ordem da lista
  const order = drafts.map((d, i) => ({ d, i }))
    .sort((a, b) => (b.d.primary ? 1 : 0) - (a.d.primary ? 1 : 0) || formatRank(a.d.format, a.d.meta?.kind) - formatRank(b.d.format, b.d.meta?.kind) || a.i - b.i)
    .map((x) => x.d);
  for (const d of order) {
    if (d.error || !d.format) continue;
    let match = null;
    // O mesmo arquivo pesa mais do que o mesmo nome
    const byPrint = d.fingerprint && works.find((w) => slotsOf(w).some((s) => s.fingerprint === d.fingerprint));
    const twin = !byPrint && d.fingerprint && seen.find((p) => p.fingerprint === d.fingerprint);
    const w = byPrint || (!twin && works.find((x) => sameWork(d, x)));
    if (w) match = { ...classify(d, slotsOf(w)), workId: w.id, title: workLabel(w), coverRef: w.cover || null, addedAt: w.addedAt };
    else if (twin) match = fromDraft(twin, 'same');
    if (!match) {
      const prev = fresh.find((p) => sameWork(d, { ...p.meta, sourceName: p.name }));
      if (prev) match = fromDraft(prev, prev.format === d.format ? 'version' : 'format');
    }
    if (match?.type === 'format') {
      // Outro rascunho já vai como este mesmo formato da obra: os dois disputam o lugar
      const target = match.workId || match.draftId;
      const rival = seen.find((p) => { const o = out.get(p.id); return o && (o.workId || o.draftId) === target && o.action === 'alternate' && p.format === d.format; });
      if (rival) match = fromDraft(rival, 'version');
    }
    seen.push(d);
    if (!match) { fresh.push(d); continue; }
    // 'primary' (outro formato de obra do acervo que passa a ser o principal) só vale para obra do acervo
    const resolution = (d.resolution === 'primary' && !(match.type === 'format' && match.workId) ? null : d.resolution) || DEFAULT[match.type];
    const action = resolution === 'new' ? 'new' : resolution === 'replace' ? 'replace' : resolution === 'alternate' || resolution === 'primary' ? 'alternate' : resolution === 'skip' ? 'skip' : 'ask';
    out.set(d.id, { ...match, resolution, action, promote: resolution === 'primary' });
    if (action === 'new') fresh.push(d);
  }
  return out;
}

/** Resoluções aceitas para cada tipo (o que a interface pode mandar). */
const RESOLUTIONS = { same: ['skip', 'new'], version: ['keep', 'replace', 'new'], format: ['alternate', 'primary', 'new'] };

// ── Importação direta ────────────────────────────────────────────────────
//
// O que não depende de você entra sozinho (obra nova, outro formato de uma obra, a cópia de um
// arquivo que já está lá). Fica na lista só o que espera uma decisão.

/**
 * Separa os rascunhos. dups: o resultado de findDuplicates. blocked(d): outro motivo para
 * esperar (ex.: 'big', acima do limite do Telegram), ou null.
 * Devolve { ids: os que entram sozinhos, pending: Map id → motivo }. Motivos: 'error' (o arquivo
 * não pôde ser lido), 'ask' (falta escolher o que fazer com a repetida), 'waiting' (é outro
 * formato de uma obra da lista que também está esperando) ou o que blocked devolver.
 */
function autoPlan(drafts, dups, { blocked = () => null } = {}) {
  const pending = new Map();
  for (const d of drafts) {
    const why = d.error || !d.format ? 'error' : blocked(d) || (dups.get(d.id)?.action === 'ask' ? 'ask' : null);
    if (why) pending.set(d.id, why);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const d of drafts) {
      const m = dups.get(d.id);
      if (pending.has(d.id) || !m?.draftId || !['alternate', 'replace'].includes(m.action) || !pending.has(m.draftId)) continue;
      pending.set(d.id, 'waiting');
      changed = true;
    }
  }
  return { ids: drafts.filter((d) => !pending.has(d.id)).map((d) => d.id), pending };
}

/**
 * Na importação direta as obras entram uma a uma, na ordem em que são lidas; o PDF de uma HQ
 * pode entrar antes do CBZ dela. Para o resultado ser o mesmo de quando chegam juntos, o
 * formato melhor para ler vira o principal da obra que acabou de entrar (recent: os códigos
 * das obras criadas nesta importação). Obra que já estava no acervo não muda sem você pedir.
 * Devolve true se marcou algum rascunho (as repetidas precisam ser calculadas de novo).
 */
function preferBetterFormat(drafts, dups, works, recent) {
  let changed = false;
  for (const d of drafts) {
    const m = dups.get(d.id);
    if (d.resolution || m?.type !== 'format' || m.action !== 'alternate' || !m.workId || !recent?.has(m.workId)) continue;
    const w = works.find((x) => x.id === m.workId);
    if (!w || formatRank(d.format, w.kind) >= formatRank(w.format, w.kind)) continue;
    d.resolution = 'primary';
    changed = true;
  }
  return changed;
}

module.exports = { findDuplicates, slotsOf, sameWork, classify, formatRank, RESOLUTIONS, autoPlan, preferBetterFormat };
