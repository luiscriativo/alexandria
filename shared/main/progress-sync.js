// Progresso de leitura nos outros aparelhos da mesma conta: a pessoa para num e continua no
// outro. Como isso é guardado e juntado está em account-sync.js; aqui fica o que é do progresso:
// por obra vale a posição mais recente e os dias de leitura dos aparelhos são somados.
'use strict';

const { AccountSync, mergeSides, at, CHANNEL_TITLE } = require('./account-sync');

const DAYS_KEPT = 30;
const DOC = {
  state: 'progress-sync.json',
  name: 'alexandria-leitura.json.gz',
  caption: 'Onde você parou em cada obra. O Alexandria atualiza este arquivo sozinho.',
  field: 'progress',
  event: 'progress',
  newer: 'O progresso de leitura foi gravado por uma versão mais nova do Alexandria. Atualize o app neste aparelho para continuar de onde parou nos outros.',
};

/** A posição mais recente, com os dias de leitura dos dois aparelhos e o começo mais antigo. */
function mergeEntry(a, b) {
  if (!a || !b) return a || b || null;
  const [newer, older] = at(b) > at(a) ? [b, a] : [a, b];
  const days = [...new Set([...(Array.isArray(older.days) ? older.days : []), ...(Array.isArray(newer.days) ? newer.days : [])].filter(Number.isFinite))].sort((x, y) => x - y).slice(-DAYS_KEPT);
  const started = [a.startedAt, b.startedAt].filter((t) => Number.isFinite(t) && t > 0);
  return { ...newer, startedAt: started.length ? Math.min(...started) : newer.startedAt, days };
}

/** A junção do progresso, com os nomes dele: { progress, removed, progressChanged, localChanged, remoteChanged }. */
function mergeProgress(mine, theirs) {
  const side = (s) => ({ entries: s?.progress, removed: s?.removed });
  const { entries, entriesChanged, ...rest } = mergeSides(side(mine), side(theirs), mergeEntry);
  return { progress: entries, progressChanged: entriesChanged, ...rest };
}

class ProgressSync extends AccountSync {
  /** @param {object} o  ver AccountSync (o.store é o ProgressStore deste aparelho) */
  constructor(o) {
    super(DOC, o);
    this.mergeEntry = mergeEntry;
  }

  /** Chamadas das telas (as mesmas no computador e no Android). */
  handlers() {
    return {
      'progress:sync': () => { this.flushSoon(); return { ok: true }; },
      'progress:syncState': () => this.publicState(),
    };
  }
}

module.exports = { ProgressSync, mergeProgress, PROGRESS_TITLE: CHANNEL_TITLE, PROGRESS_DOC: DOC.name };
