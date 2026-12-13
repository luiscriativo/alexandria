// Séries: o que a tela aponta para arrumar (nomes parecidos, números faltando, gênero no lugar da série).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeSeries, missingNumbers, looseKey } = require('../main/series-tools');

const w = (id, series, number, extra = {}) => ({ id, kind: 'book', title: `Livro ${id}`, series, number: number == null ? '' : String(number), authors: ['Autor'], ...extra });

test('números faltando: só quando há uma contagem de verdade', () => {
  assert.deepEqual(missingNumbers([w(1, 'X', 1), w(2, 'X', 2), w(3, 'X', 9)]), [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(missingNumbers([w(1, 'X', 1), w(2, 'X', 2), w(3, 'X', 3)]), []);
  assert.deepEqual(missingNumbers([w(1, 'X', 1), w(2, 'X', 3)]), [], 'com dois números não dá para dizer');
  assert.deepEqual(missingNumbers([w(1, 'X', 1998), w(2, 'X', 2005), w(3, 'X', 2020)]), [], 'anos não são numeração');
  assert.deepEqual(missingNumbers([w(1, 'X', '04'), w(2, 'X', '5'), w(3, 'X', 7), w(4, 'X', 'Especial')]), [6]);
});

test('nomes: a mesma série com outra grafia, pontuação ou artigo', () => {
  assert.equal(looseKey('Coleção Vaga-Lume'), looseKey('Coleção Vagalume'));
  assert.equal(looseKey('O Cavaleiro de Prata'), looseKey('Cavaleiro de Prata'));
  assert.notEqual(looseKey('Tex'), looseKey('Tex Willer'));
  const works = [w(1, 'Coleção Vaga-Lume', 1), w(2, 'Coleção Vaga-Lume', 2), w(3, 'Coleção Vagalume', 3), w(4, 'Mar Despedaçado', 1), w(5, 'Mar despedaçado', 2), w(6, 'Mar despedaçado', 3), w(7, 'Tex', 1)];
  const { list, counts } = analyzeSeries(works);
  const by = (n) => list.find((s) => s.name === n);
  assert.deepEqual(by('Coleção Vaga-Lume').similar, [{ name: 'Coleção Vagalume', count: 1 }]);
  assert.deepEqual(by('Coleção Vagalume').similar, [{ name: 'Coleção Vaga-Lume', count: 2 }]);
  // Só maiúsculas diferentes: é uma série só, com duas grafias; vale a mais usada
  const mar = by('Mar despedaçado');
  assert.deepEqual([mar.count, mar.variants, mar.names.map((n) => n.name)], [3, true, ['Mar despedaçado', 'Mar Despedaçado']]);
  assert.equal(by('Tex').similar.length, 0);
  assert.equal(counts.similar, 3);
  // "São séries diferentes" tira o aviso do par
  const again = analyzeSeries(works, [], { different: new Set([[by('Coleção Vaga-Lume').key, by('Coleção Vagalume').key].sort().join('|')]) });
  assert.equal(again.counts.similar, 1);
});

test('gênero no lugar da série, descrição e as de uma obra só', () => {
  const works = [w(1, 'Fantasia', 1), w(2, 'Fantasia', 2, { authors: ['Outro'] }), w(3, 'Ficção Científica', 1), w(4, 'Discworld', 1), w(5, 'Discworld', 2), w(6, 'Discworld', 5), w(7, 'Meu Gênero', 1, { category: 'Outra coisa' })];
  const { list, counts } = analyzeSeries(works, [{ name: 'discworld', description: 'A série do Mundo do Disco.' }, { name: 'Fantasia', description: '  ' }], { genres: ['Meu Gênero'] });
  const by = (n) => list.find((s) => s.name === n);
  assert.deepEqual([by('Fantasia').genreLike, by('Fantasia').authors, by('Ficção Científica').genreLike, by('Discworld').genreLike], [true, 2, true, false]);
  assert.equal(by('Meu Gênero').genreLike, true, 'um gênero que o acervo já usa também conta');
  assert.deepEqual(by('Discworld').missing, [3, 4]);
  assert.deepEqual([by('Discworld').described, by('Fantasia').described], [true, false]);
  assert.deepEqual(counts, { similar: 0, missing: 1, genre: 3, noDescription: 3, single: 2 });
  // "É uma série mesmo" tira o aviso
  assert.equal(analyzeSeries(works, [], { keepAsSeries: new Set([by('Fantasia').key]) }).list.find((s) => s.name === 'Fantasia').genreLike, false);
  assert.deepEqual(analyzeSeries([], []).counts, { similar: 0, missing: 0, genre: 0, noDescription: 0, single: 0 });
});
