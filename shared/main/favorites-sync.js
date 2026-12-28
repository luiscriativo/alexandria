// Favoritos nos outros aparelhos da mesma conta: favoritar no celular vale no computador, e o
// contrário. Ficam no canal privado do progresso de leitura (ver account-sync.js), num arquivo só
// deles. Se a conta ainda não tem esse canal, o primeiro favorito o cria; se já tem, é usado.
//
// Não ficam no canal da estante pessoal ("Minhas obras") de propósito: ele pode ser compartilhado
// por convite, e quem entrasse veria os favoritos da pessoa.
'use strict';

const { AccountSync, at } = require('./account-sync');

const SOON_MS = 3000; // favoritar várias obras em seguida vira uma gravação só
const DOC = {
  state: 'favorites-sync.json',
  name: 'alexandria-favoritos.json.gz',
  caption: 'As suas obras favoritas. O Alexandria atualiza este arquivo sozinho.',
  field: 'favorites',
  event: 'favorites',
  newer: 'Os favoritos foram gravados por uma versão mais nova do Alexandria. Atualize o app neste aparelho para vê-los aqui.',
};

class FavoritesSync extends AccountSync {
  /** @param {object} o  ver AccountSync (o.store é o FavoritesStore; o.channel, o canal do progresso) */
  constructor(o) {
    super(DOC, { ...o, soonMs: o.soonMs ?? SOON_MS });
    this.tg.secondDoc = true; // o arquivo fixado no canal continua sendo o do progresso
    this.mergeEntry = (a, b) => (a && b ? (at(b) > at(a) ? b : a) : a || b || null);
  }

  /**
   * O relógio de um aparelho pode estar adiantado: o que a pessoa acabou de fazer aqui vale mais
   * do que a anotação que veio do outro, mesmo que a data de lá pareça mais nova.
   */
  _localChange(workId, entry, before) {
    const gone = this.s.removed[workId] || 0;
    if (entry && gone >= at(entry)) entry.updatedAt = gone + 1;
    super._localChange(workId, entry);
    if (!entry) this.s.removed[workId] = Math.max(this.s.removed[workId], at(before));
    this.flushSoon();
  }

  /** Chamadas das telas (as mesmas no computador e no Android). */
  handlers() {
    return {
      'favorites:all': () => this.store.all(),
      'favorites:set': (workId, on) => this.store.set(workId, on),
      'favorites:syncState': () => this.publicState(),
    };
  }
}

module.exports = { FavoritesSync, FAVORITES_DOC: DOC.name };
