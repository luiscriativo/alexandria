// Junção de duas versões do catálogo (a deste app e a que está no canal), obra por obra.
//
// Mais de um app publica no mesmo canal (o Admin em dois computadores, o Admin e o servidor).
// O Telegram não tem "gravar só se ninguém mexeu", então quem publica precisa juntar o que
// mudou dos dois lados em vez de escolher um catálogo inteiro e perder o outro.
//
// A junção usa três versões: a BASE (o último estado do canal que este app conhecia), a LOCAL
// (a base + o que mudou aqui) e a REMOTA (o que está no canal agora).
//
//  - Obra que só mudou de um lado: fica a versão desse lado.
//  - Obra que mudou dos dois: campo a campo. Só é conflito o MESMO campo mudado de formas
//    diferentes; aí fica o lado escolhido em `prefer` ou, sem escolha, a edição mais recente —
//    e a obra é listada em `conflicts` para o app perguntar.
//  - O arquivo, o formato, as páginas e os outros formatos andam juntos (nunca o arquivo de um
//    lado com o formato do outro).
//  - Obra apagada de um lado sai, mesmo que o outro tenha editado. Mas se o canal perdeu muitas
//    obras de uma vez (`massRemoval`), nada é apagado sem perguntar: pode ser um catálogo
//    publicado por engano.
//
// Só dados → dados (sem Electron, sem Telegram).
'use strict';

const { Work, SeriesInfo } = require('./schema');

/** Campos do arquivo: mudam juntos (trocar o arquivo, promover outro formato). */
const FILE_GROUP = ['file', 'format', 'pages', 'fingerprint', 'sourceName', 'alternates'];
/** Campos que nunca viram conflito: têm regra própria. */
const SOFT = new Set(['id', 'sources', 'claudeReview', 'addedAt', 'updatedAt']);

/** A partir de quantas obras sumidas do canal (e de que fatia do acervo) o app pergunta antes. */
const MASS_MIN = 10;
const MASS_SHARE = 0.25;

/** Texto igual para dados iguais, qualquer que seja a ordem das chaves. */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** O que conta como conteúdo do catálogo (sem revisão, data e quem publicou). */
const contentKey = (catalog) => canon({ works: catalog?.works || [], series: catalog?.series || [] });

const normWork = (w) => { const r = Work.safeParse(w); return r.success ? r.data : w; };
const normSeries = (s) => { const r = SeriesInfo.safeParse(s); return r.success ? r.data : s; };
const seriesKey = (s) => String(s?.name || '').trim().toLowerCase();
const time = (iso) => Date.parse(iso) || 0;

/**
 * Junta as versões de UMA obra. Devolve { work, fields } — fields = campos em conflito (o
 * mesmo campo mudado de formas diferentes dos dois lados).
 */
function mergeWork(base, local, remote, prefer) {
  if (canon(local) === canon(remote)) return { work: remote, fields: [], side: 'same' };
  if (base && canon(local) === canon(base)) return { work: remote, fields: [], side: 'remote' };
  if (base && canon(remote) === canon(base)) return { work: local, fields: [], side: 'local' };

  const winner = prefer || (time(local.updatedAt) > time(remote.updatedAt) ? 'local' : 'remote');
  const out = { id: local.id };
  const fields = [];
  const sideOf = {};
  const pick = (keys) => {
    const part = (w) => canon(keys.map((k) => w?.[k]));
    const lv = part(local);
    const rv = part(remote);
    const bv = base ? part(base) : null;
    let side;
    if (lv === rv || (bv !== null && lv === bv)) side = 'remote';
    else if (bv !== null && rv === bv) side = 'local';
    else { side = winner; fields.push(keys[0]); }
    const from = side === 'local' ? local : remote;
    for (const k of keys) { if (from[k] !== undefined) out[k] = from[k]; sideOf[k] = side; }
  };
  pick(FILE_GROUP);
  const rest = new Set([...Object.keys(local), ...Object.keys(remote)]);
  for (const k of rest) if (!SOFT.has(k) && !FILE_GROUP.includes(k)) pick([k]);

  // De onde veio cada dado: acompanha o lado de que o campo veio
  const sources = winner === 'local' ? { ...remote.sources, ...local.sources } : { ...local.sources, ...remote.sources };
  for (const [k, side] of Object.entries(sideOf)) {
    const s = (side === 'local' ? local : remote).sources?.[k];
    if (s) sources[k] = s; else delete sources[k];
  }
  out.sources = sources;
  const lr = local.claudeReview || null;
  const rr = remote.claudeReview || null;
  out.claudeReview = lr && rr ? (time(lr.at) >= time(rr.at) ? lr : rr) : lr || rr;
  out.addedAt = time(local.addedAt) && time(local.addedAt) < time(remote.addedAt) ? local.addedAt : remote.addedAt;
  out.updatedAt = time(local.updatedAt) > time(remote.updatedAt) ? local.updatedAt : remote.updatedAt;
  return { work: normWork(out), fields, side: 'both' };
}

/**
 * Junta os catálogos. base pode ser null (o app não sabe de onde partiu): aí toda obra
 * diferente dos dois lados é conflito e nada é dado como apagado.
 *
 * @param {object|null} base    { works, series } — último estado do canal conhecido
 * @param {object} local        catálogo deste app
 * @param {object} remote       catálogo do canal agora
 * @param {{ prefer?: 'local'|'remote'|null }} [o]  quem ganha nos conflitos (null: só lista)
 * @returns {{ catalog, conflicts: {id, title, fields}[], massRemoval: number, stats }}
 *   stats = { fromRemote (obras novas ou alteradas vindas do canal), removedRemote (apagadas
 *   lá e tiradas daqui), removedTitles, keptLocal (alterações daqui mantidas) }
 */
function mergeCatalogs(base, local, remote, { prefer = null } = {}) {
  const byId = (list) => new Map((list || []).map((w) => [w.id, normWork(w)]));
  const bw = base ? byId(base.works) : null;
  const lw = byId(local.works);
  const rw = byId(remote.works);

  // Obras que estavam na base e sumiram do canal
  const goneRemote = bw ? [...lw.values()].filter((w) => !rw.has(w.id) && bw.has(w.id)) : [];
  const massRemoval = goneRemote.length >= MASS_MIN && goneRemote.length >= (bw.size || 1) * MASS_SHARE ? goneRemote.length : 0;
  const keepGone = massRemoval > 0 && prefer !== 'remote';

  const works = [];
  const conflicts = [];
  const stats = { fromRemote: 0, removedRemote: 0, removedTitles: [], keptLocal: 0 };
  for (const r of rw.values()) {
    const l = lw.get(r.id);
    if (!l) {
      if (bw?.has(r.id)) { stats.keptLocal++; continue; } // apagada aqui: continua apagada
      works.push(r);
      stats.fromRemote++;
      continue;
    }
    const m = mergeWork(bw?.get(r.id) || null, l, r, prefer);
    works.push(m.work);
    if (m.fields.length) conflicts.push({ id: r.id, title: l.title || r.title || '', fields: m.fields });
    if (m.side === 'remote' || (m.side === 'both' && canon(m.work) !== canon(l))) stats.fromRemote++;
    if (m.side === 'local' || (m.side === 'both' && canon(m.work) !== canon(r))) stats.keptLocal++;
  }
  for (const l of lw.values()) {
    if (rw.has(l.id)) continue;
    if (bw?.has(l.id) && !keepGone) { stats.removedRemote++; stats.removedTitles.push(l.title || ''); continue; } // apagada no canal
    works.push(l);
    stats.keptLocal++;
  }

  // Descrições das séries: a mesma regra, com a série inteira como um campo só
  const sMap = (list) => new Map((list || []).map((s) => [seriesKey(s), normSeries(s)]).filter(([k]) => k));
  const bs = base ? sMap(base.series) : null;
  const ls = sMap(local.series);
  const rs = sMap(remote.series);
  const series = [];
  for (const k of new Set([...rs.keys(), ...ls.keys()])) {
    const b = bs?.get(k);
    const l = ls.get(k);
    const r = rs.get(k);
    if (l && r) {
      if (canon(l) === canon(r) || (b && canon(l) === canon(b))) series.push(r);
      else if (b && canon(r) === canon(b)) series.push(l);
      else { series.push(prefer === 'remote' ? r : prefer === 'local' ? l : r); conflicts.push({ id: `serie:${k}`, title: `Série ${l.name}`, fields: ['description'] }); }
    } else if (l) {
      if (!b || canon(l) !== canon(b)) series.push(l); // nova aqui, ou apagada lá mas editada aqui
    } else if (r) {
      if (!b || canon(r) !== canon(b)) series.push(r);
    }
  }

  const catalog = {
    schemaVersion: remote.schemaVersion ?? local.schemaVersion,
    revision: remote.revision ?? 0,
    updatedAt: remote.updatedAt || local.updatedAt,
    publishId: remote.publishId || '',
    writer: remote.writer || '',
    ancestors: remote.ancestors || [],
    works,
    series,
  };
  return { catalog, conflicts, massRemoval: prefer ? 0 : massRemoval, stats };
}

module.exports = { mergeCatalogs, mergeWork, canon, contentKey, FILE_GROUP, MASS_MIN, MASS_SHARE };
