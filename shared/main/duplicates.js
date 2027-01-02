// Obras repetidas na importação: compara cada obra nova com o acervo e com as que vieram antes
// na mesma importação.
//
//  same    — o mesmo arquivo (mesma impressão digital): fica de fora, a não ser que você peça.
//  version — a mesma obra no mesmo formato, mas outro arquivo (outro scan, outro tamanho):
//            o app pergunta qual deixar.
//  format  — a obra já existe em outro formato: o arquivo vai como opção de download dela.
//
// Além dessas regras exatas, quem chama pode dizer que um arquivo PARECE uma obra do acervo
// (looksLike: o mesmo reconhecimento do selo "No acervo" das fontes de download, por título e
// autor). Parecer não é certeza: esse nunca entra sozinho, nem como formato extra. Fica esperando
// a escolha (loose: true) — é a mesma obra, ou é outra.
'use strict';

const { normalize: slowNormalize, displayTitle, numberLabel } = require('./catalog-view');

// Tirar acentos e maiúsculas é o que mais pesa na comparação, e os mesmos textos (séries,
// títulos, nomes de arquivo) voltam a cada chamada: o resultado de cada texto fica guardado.
// (Guardar por texto, e não por obra: o catálogo altera as obras no lugar ao ligar um arquivo.)
function memo(fn, max = 200000) {
  const cache = new Map();
  return (s) => {
    const key = s == null ? '' : String(s);
    let v = cache.get(key);
    if (v === undefined) { if (cache.size >= max) cache.clear(); v = fn(key); cache.set(key, v); }
    return v;
  };
}
const normalize = memo(slowNormalize);

/** "Patrulha Estelar nº 4 — Os Desertores" (série e número primeiro: é o que se reconhece). */
function workLabel(w) {
  const t = displayTitle(w);
  const num = numberLabel(w);
  if (!w.series || !num || t.startsWith(w.series)) return t;
  return `${w.series} ${num} — ${t}`;
}

// "Tex.012_(1975).cbr" e "tex 012 (1975).pdf" têm o mesmo nome
const stem = memo((name) => slowNormalize(String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '')).replace(/[\s._-]+/g, ' ').trim());
const same = (a, b) => !!a && !!b && normalize(a) === normalize(b);

/** Os arquivos de uma obra do acervo: o principal e os outros formatos. */
function slotsOf(w) {
  return [
    { slot: 'main', format: w.format, size: w.file?.size || 0, fingerprint: w.fingerprint || '', name: w.file?.name || w.sourceName || '', pages: w.pages || 0, messageId: w.file?.messageId || null },
    ...(w.alternates || []).map((a) => ({ slot: a.format, format: a.format, size: a.size || 0, fingerprint: a.fingerprint || '', name: a.name || a.sourceName || '', pages: a.pages || 0, messageId: a.messageId })),
  ];
}

/**
 * ISBN que identifica um livro de verdade, só com os dígitos; '' se não serve para comparar.
 * Muito e-book vem com um ISBN de enfeite ("0000000000000", "1234567891234"): dois livros
 * diferentes com o mesmo enfeite não são a mesma obra. Vale o ISBN de 10 ou 13 dígitos com o
 * dígito verificador certo e que não seja um dígito só repetido.
 */
const realIsbn = memo((raw) => {
  const v = String(raw || '').replace(/[\s-]/g, '').toUpperCase();
  if (/^(\d)\1+$/.test(v)) return '';
  if (/^\d{13}$/.test(v)) {
    const sum = [...v].reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0);
    return sum % 10 === 0 ? v : '';
  }
  if (/^\d{9}[\dX]$/.test(v)) {
    const sum = [...v].reduce((n, d, i) => n + (d === 'X' ? 10 : Number(d)) * (10 - i), 0);
    return sum % 11 === 0 ? v : '';
  }
  return '';
});

/** A obra que o rascunho descreve (meta + nome) e a obra x (do acervo ou outro rascunho) são a mesma? */
function sameWork(d, x) {
  const m = d.meta || {};
  if (stem(d.name) && stem(d.name) === stem(x.sourceName)) return true;
  if (realIsbn(m.isbn) && realIsbn(m.isbn) === realIsbn(x.isbn)) return true;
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

// ── Índice para comparar rápido ──────────────────────────────────────────
//
// Com um acervo de milhares de obras e centenas de arquivos na importação, comparar cada
// rascunho com cada obra (sameWork) custava segundos por chamada. O índice guarda, para cada
// regra de sameWork, a primeira obra de cada chave; o resultado é o mesmo de percorrer a lista.

/** As chaves de comparação de uma obra (ou de um rascunho visto como obra): uma por regra de sameWork. */
function keysOf(x) {
  const k = { stem: stem(x.sourceName), isbn: realIsbn(x.isbn), sn: null, book: null };
  if (x.series && x.number) k.sn = `${normalize(x.series)}\u0000${normalize(x.number)}\u0000${x.volume ?? null}`;
  const author = (x.authors || [])[0];
  if (!x.series && x.kind === 'book' && x.title && author) k.book = `${normalize(x.title)}\u0000${normalize(author)}`;
  return k;
}


/** Guarda a primeira posição de cada chave (a ordem da lista decide quem ganha, como no find). */
class FirstIndex {
  constructor() { this.maps = { stem: new Map(), isbn: new Map(), sn: new Map(), book: new Map() }; }
  add(keys, pos) { for (const r of ['stem', 'isbn', 'sn', 'book']) if (keys[r] && !this.maps[r].has(keys[r])) this.maps[r].set(keys[r], pos); }
  /** Posição do primeiro item que é "a mesma obra" que o rascunho d, ou -1. */
  find(d) {
    const m = d.meta || {};
    let best = -1;
    const take = (rule, key) => { const p = key ? this.maps[rule].get(key) : undefined; if (p !== undefined && (best < 0 || p < best)) best = p; };
    take('stem', stem(d.name));
    if (realIsbn(m.isbn)) take('isbn', realIsbn(m.isbn));
    if (m.series && m.number) take('sn', `${normalize(m.series)}\u0000${normalize(m.number)}\u0000${m.volume ?? null}`);
    const author = (m.authors || [])[0];
    if (!m.series && m.kind === 'book' && m.title && author) take('book', `${normalize(m.title)}\u0000${normalize(author)}`);
    return best;
  }
}

/**
 * O índice do acervo: a primeira obra com cada impressão digital e com cada chave de "mesma
 * obra". Vale enquanto o acervo não mudar — quem guarda é responsável por refazer quando mudar.
 */
function indexWorks(works) {
  const printOf = new Map();
  const inCatalog = new FirstIndex();
  works.forEach((w, i) => {
    if (w.fingerprint && !printOf.has(w.fingerprint)) printOf.set(w.fingerprint, i);
    for (const a of w.alternates || []) if (a.fingerprint && !printOf.has(a.fingerprint)) printOf.set(a.fingerprint, i);
    inCatalog.add(keysOf(w), i);
  });
  return { printOf, inCatalog, works, size: works.length };
}

/**
 * Para cada rascunho, a obra repetida e o que fazer com ele.
 * Devolve Map draftId → { type, workId | draftId, title, slot, existing, resolution, action }.
 * action: 'new' (obra nova), 'skip', 'alternate', 'replace' ou 'ask' (falta você escolher).
 * index: o índice do acervo (indexWorks), para quem chama muitas vezes sem o acervo ter mudado.
 * looksLike(d): o código da obra do acervo que este rascunho parece ser, ou null (só é perguntado
 * quando as regras exatas não acham nada). O que vem daí leva loose: true e espera a escolha.
 */
function findDuplicates(drafts, works, index = null, { looksLike = null } = {}) {
  const out = new Map();
  let byId = null;
  // Índice de outra lista, ou de antes de entrar/sair uma obra: não serve (ele guarda posições)
  const { printOf, inCatalog } = index && index.works === works && index.size === works.length ? index : indexWorks(works);
  // Rascunhos anteriores: os que vão virar obras novas (base para os seguintes), a mesma cópia
  // do arquivo, e os que já vão como um formato de uma obra (para dois não disputarem o lugar)
  const fresh = [];
  const inFresh = new FirstIndex();
  const addFresh = (d) => { inFresh.add(keysOf({ ...d.meta, sourceName: d.name }), fresh.length); fresh.push(d); };
  const seenPrint = new Map();
  const alternateOf = new Map(); // "obra|formato" → o primeiro rascunho que vai como esse formato dela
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
    const byPrint = d.fingerprint && printOf.has(d.fingerprint) ? works[printOf.get(d.fingerprint)] : null;
    const twin = !byPrint && d.fingerprint ? seenPrint.get(d.fingerprint) : null;
    let w = byPrint;
    if (!w && !twin) { const i = inCatalog.find(d); if (i >= 0) w = works[i]; }
    if (w) match = { ...classify(d, slotsOf(w)), workId: w.id, title: workLabel(w), coverRef: w.cover || null, addedAt: w.addedAt };
    else if (twin) match = fromDraft(twin, 'same');
    if (!match) {
      const i = inFresh.find(d);
      if (i >= 0) match = fromDraft(fresh[i], fresh[i].format === d.format ? 'version' : 'format');
    }
    // Nada pelas regras exatas: parece alguma obra do acervo? ("é outra obra" já escolhido não pergunta de novo)
    if (!match && looksLike) {
      const id = looksLike(d);
      if (id) {
        byId = byId || new Map(works.map((x) => [x.id, x]));
        const like = byId.get(id);
        if (like) match = { ...classify(d, slotsOf(like)), workId: like.id, title: workLabel(like), coverRef: like.cover || null, addedAt: like.addedAt, loose: true };
      }
    }
    if (match?.type === 'format') {
      // Outro rascunho já vai como este mesmo formato da obra: os dois disputam o lugar
      const rival = alternateOf.get(`${match.workId || match.draftId}\u0000${d.format}`);
      if (rival) match = fromDraft(rival, 'version');
    }
    if (d.fingerprint && !seenPrint.has(d.fingerprint)) seenPrint.set(d.fingerprint, d);
    if (!match) { addFresh(d); continue; }
    // 'primary' (outro formato de obra do acervo que passa a ser o principal) só vale para obra do acervo
    const resolution = (d.resolution === 'primary' && !(match.type === 'format' && match.workId) ? null : d.resolution) || (match.loose ? null : DEFAULT[match.type]);
    const action = resolution === 'new' ? 'new' : resolution === 'replace' ? 'replace' : resolution === 'alternate' || resolution === 'primary' ? 'alternate' : resolution === 'skip' ? 'skip' : 'ask';
    out.set(d.id, { ...match, resolution, action, promote: resolution === 'primary' });
    if (action === 'alternate') { const key = `${match.workId || match.draftId}\u0000${d.format}`; if (!alternateOf.has(key)) alternateOf.set(key, d); }
    if (action === 'new') addFresh(d);
  }
  return out;
}

// ── Repetidas dentro do acervo ───────────────────────────────────────────
//
// A importação só compara o que está entrando. Duas obras que já estão no acervo podem virar "a
// mesma" depois (a ficha mudou, as duas foram mantidas na importação): aqui elas são agrupadas
// pelas mesmas regras, para você escolher qual fica ou dizer que são obras diferentes.
// "São diferentes" fica guardado na própria obra (distinctFrom: os códigos das outras), e esse
// par não é mais apontado.

/** Por que duas obras foram agrupadas, na ordem em que aparecem na tela. */
const GROUP_RULES = ['print', 'stem', 'isbn', 'sn', 'book'];

/** As impressões digitais dos arquivos de uma obra (do canal e, no servidor, do HD). */
const printsOf = (w) => [w.fingerprint, ...(w.alternates || []).map((a) => a.fingerprint), ...(w.local?.alternates || []).map((a) => a.fingerprint)].filter(Boolean);

/**
 * Os grupos de obras repetidas do acervo: [{ ids, rules }], na ordem do catálogo (e as obras de
 * cada grupo também). rules: 'print' (o mesmo arquivo), 'stem' (mesmo nome de arquivo), 'isbn',
 * 'sn' (mesma série e número) e 'book' (mesmo título e autor).
 */
function repeatedGroups(works) {
  const list = works || [];
  const parent = list.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const apartOf = list.map((w) => (w.distinctFrom?.length ? new Set(w.distinctFrom) : null));
  const apart = (a, b) => !!(apartOf[a]?.has(list[b].id) || apartOf[b]?.has(list[a].id));
  const rulesAt = list.map(() => null);
  const join = (a, b, rule) => {
    const ra = find(a); const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
    for (const i of [a, b]) (rulesAt[i] || (rulesAt[i] = new Set())).add(rule);
  };
  const buckets = new Map(); // "regra chave" → posições das obras
  const put = (rule, key, i) => {
    if (!key) return;
    const k = `${rule}\u0001${key}`;
    const b = buckets.get(k);
    if (!b) buckets.set(k, { rule, at: [i] }); else if (b.at[b.at.length - 1] !== i) b.at.push(i);
  };
  list.forEach((w, i) => {
    for (const p of printsOf(w)) put('print', p, i);
    const k = keysOf(w);
    put('stem', k.stem, i); put('isbn', k.isbn, i); put('sn', k.sn, i); put('book', k.book, i);
  });
  for (const { rule, at } of buckets.values()) {
    if (at.length < 2) continue;
    // Ninguém do grupo foi separado de ninguém: basta ligar cada um ao primeiro
    if (!at.some((i) => apartOf[i])) { for (let j = 1; j < at.length; j++) join(at[0], at[j], rule); continue; }
    for (let a = 0; a < at.length; a++) for (let b = a + 1; b < at.length; b++) if (!apart(at[a], at[b])) join(at[a], at[b], rule);
  }
  const groups = new Map();
  list.forEach((w, i) => {
    if (!rulesAt[i]) return;
    const r = find(i);
    if (!groups.has(r)) groups.set(r, { ids: [], rules: new Set() });
    const g = groups.get(r);
    g.ids.push(w.id);
    for (const x of rulesAt[i]) g.rules.add(x);
  });
  return [...groups.values()].filter((g) => g.ids.length > 1).map((g) => ({ ids: g.ids, rules: GROUP_RULES.filter((r) => g.rules.has(r)) }));
}

/** Quantos códigos uma obra guarda em distinctFrom (os mais antigos saem). */
const DISTINCT_MAX = 64;

/**
 * "São obras diferentes": o que gravar em cada obra de `ids` para que nenhum par entre elas volte
 * a ser apontado. Devolve Map id → distinctFrom novo, só das obras que mudam. Os códigos de obras
 * que não existem mais saem da lista.
 */
function distinctPatch(works, ids) {
  const alive = new Set((works || []).map((w) => w.id));
  const group = [...new Set(ids || [])].filter((id) => alive.has(id));
  const out = new Map();
  if (group.length < 2) return out;
  for (const w of works) {
    if (!group.includes(w.id)) continue;
    const before = (w.distinctFrom || []).filter((id) => alive.has(id));
    const next = [...new Set([...before, ...group.filter((id) => id !== w.id)])].slice(-DISTINCT_MAX);
    if (next.length !== (w.distinctFrom || []).length || next.some((id, i) => id !== w.distinctFrom[i])) out.set(w.id, next);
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

module.exports = { realIsbn, findDuplicates, indexWorks, slotsOf, sameWork, classify, formatRank, RESOLUTIONS, autoPlan, preferBetterFormat, repeatedGroups, distinctPatch, GROUP_RULES };
