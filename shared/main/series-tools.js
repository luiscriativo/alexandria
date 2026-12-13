// O que precisa de atenção nas séries do acervo, para a tela Séries do Admin:
//  - a mesma série escrita de mais de um jeito ("Coleção Vaga-Lume" e "Coleção Vagalume");
//  - números faltando no meio (tem o 1, 2 e 9: faltam do 3 ao 8);
//  - um gênero no lugar da série ("Fantasia", "Romance": vieram assim de dentro dos arquivos);
//  - séries sem descrição.
// Só lê as obras: quem muda alguma coisa é a tela, com o seu clique. Sem require (também vira
// módulo ES para a interface, por scripts/sync-shared.js).
'use strict';

/** Sem acento e em minúsculas. */
function fold(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** Chave frouxa de um nome de série: sem acento, sem artigo no começo, sem pontuação nem espaços. */
function looseKey(name) {
  return fold(name).replace(/^(o|a|os|as|the|um|uma)\s+/, '').replace(/[^a-z0-9]+/g, '');
}

// Palavras que são gênero ou assunto, não nome de série (só valem quando são o nome inteiro)
const GENRE_WORDS = ['fantasia', 'romance', 'direito', 'ficcao', 'ficcao cientifica', 'terror', 'horror', 'suspense', 'policial', 'misterio', 'aventura', 'drama', 'humor', 'comedia', 'poesia', 'contos', 'cronicas', 'biografia', 'biografias', 'historia', 'filosofia', 'religiao', 'autoajuda', 'auto ajuda', 'negocios', 'economia', 'administracao', 'medicina', 'psicologia', 'educacao', 'infantil', 'infantojuvenil', 'juvenil', 'young adult', 'erotico', 'literatura', 'literatura brasileira', 'literatura estrangeira', 'classicos', 'tecnico', 'informatica', 'programacao', 'culinaria', 'saude', 'esoterismo', 'espiritismo', 'politica', 'sociologia', 'ciencias', 'ciencia', 'matematica', 'fisica', 'quimica', 'biologia', 'geografia', 'artes', 'arte', 'musica', 'esportes', 'viagem', 'guerra', 'faroeste', 'western', 'nao ficcao', 'fiction', 'fantasy', 'thriller', 'mystery', 'science fiction', 'nonfiction', 'non fiction', 'history', 'poetry'];

/** Números inteiros que faltam entre o menor e o maior de uma série ([] se não der para dizer). */
function missingNumbers(works) {
  const nums = [...new Set((works || []).map((w) => String(w.number ?? '').trim()).filter((n) => /^\d{1,4}$/.test(n)).map(Number))].sort((a, b) => a - b);
  // Só faz sentido falar em "faltando" com pelo menos 3 números e um intervalo de coleção de verdade
  if (nums.length < 3 || nums[nums.length - 1] - nums[0] > 200) return [];
  const have = new Set(nums);
  const out = [];
  for (let n = nums[0]; n <= nums[nums.length - 1]; n++) if (!have.has(n)) out.push(n);
  // Mais buracos do que obras: os números não são uma contagem (anos, códigos)
  return out.length > nums.length * 3 ? [] : out;
}

/**
 * As séries do acervo com o que cada uma tem para arrumar.
 * @param {Array} works        obras do catálogo
 * @param {Array} [infos]      descrições guardadas ([{ name, description }])
 * @param {object} [o]
 * @param {string[]} [o.genres]      gêneros que o acervo já usa (campo Gênero das obras)
 * @param {Set<string>} [o.keepAsSeries]  nomes (chave frouxa) que você disse que são série mesmo
 * @param {Set<string>} [o.different]     pares "a|b" (chaves frouxas, em ordem) que você disse que são séries diferentes
 * @returns {{ list: Array, counts: { similar, missing, genre, noDescription, single } }}
 */
function analyzeSeries(works, infos = [], { genres = [], keepAsSeries = new Set(), different = new Set() } = {}) {
  const byName = new Map(); // nome exato → obras
  for (const w of works || []) {
    const name = String(w.series || '').trim();
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(w);
  }
  const described = new Set((infos || []).filter((s) => String(s?.description || '').trim()).map((s) => fold(s.name)));
  const genreSet = new Set([...GENRE_WORDS, ...genres.map(fold)].map((g) => g.replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean));
  // Agrupa pelo nome sem acento e em minúsculas (como o resto do app), guardando cada grafia
  const groups = new Map();
  for (const [name, list] of byName) {
    const k = fold(name);
    if (!groups.has(k)) groups.set(k, { key: k, names: [], works: [] });
    const g = groups.get(k);
    g.names.push({ name, count: list.length });
    g.works.push(...list);
  }
  const byLoose = new Map();
  for (const g of groups.values()) {
    g.names.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'));
    g.name = g.names[0].name; // a grafia mais usada
    g.loose = looseKey(g.name);
    if (!byLoose.has(g.loose)) byLoose.set(g.loose, []);
    byLoose.get(g.loose).push(g);
  }
  const pairKey = (a, b) => [a, b].sort().join('|');
  const list = [...groups.values()].map((g) => {
    const kinds = new Map();
    for (const w of g.works) kinds.set(w.kind, (kinds.get(w.kind) || 0) + 1);
    const years = g.works.map((w) => w.year).filter(Boolean);
    const authors = new Set(g.works.map((w) => fold((w.authors || [])[0])).filter(Boolean));
    // Outra série com o mesmo nome a menos de pontuação e artigo, que você ainda não disse ser diferente
    const similar = (byLoose.get(g.loose) || []).filter((o) => o !== g && !different.has(pairKey(g.key, o.key))).map((o) => ({ name: o.name, count: o.works.length }));
    const plain = fold(g.name).replace(/[^a-z0-9]+/g, ' ').trim();
    return {
      key: g.key, name: g.name, names: g.names, works: g.works, count: g.works.length,
      kind: [...kinds.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'book',
      years: years.length ? [Math.min(...years), Math.max(...years)] : null,
      authors: authors.size,
      lastAdded: Math.max(0, ...g.works.map((w) => Date.parse(w.addedAt) || 0)),
      described: described.has(g.key),
      variants: g.names.length > 1, // a mesma série com maiúsculas ou acentos diferentes nas obras
      similar,
      missing: missingNumbers(g.works),
      genreLike: genreSet.has(plain) && !keepAsSeries.has(g.key),
    };
  });
  const counts = {
    similar: list.filter((s) => s.variants || s.similar.length).length,
    missing: list.filter((s) => s.missing.length).length,
    genre: list.filter((s) => s.genreLike).length,
    noDescription: list.filter((s) => !s.described).length,
    single: list.filter((s) => s.count === 1).length,
  };
  return { list, counts };
}

module.exports = { analyzeSeries, missingNumbers, looseKey, fold, GENRE_WORDS };
