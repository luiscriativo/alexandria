// O substituto do suporte a idiomas no Node do Android (android/node-src/intl-lite.js) tem de dar,
// para o que o Alexandria usa, o mesmo resultado do suporte completo que existe no computador.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collator, formatNumber, decompose, fold } = require('../node-src/intl-lite');

const sign = (n) => (n < 0 ? -1 : n > 0 ? 1 : 0);

test('páginas e edições ficam em ordem natural, como no computador', () => {
  const names = ['pag 10.jpg', 'pag 2.jpg', 'Pag 1.jpg', 'pag 02b.jpg', 'capa.jpg', '003.jpg', '10.jpg', '9.jpg', 'pág 3.jpg', 'Tex 012', 'Tex 9', 'tex 100', 'Ação 2', 'acao 10', 'Zagor', 'Águia'];
  const real = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
  const lite = new Collator('pt-BR', { numeric: true, sensitivity: 'base' });
  for (const a of names) for (const b of names) assert.equal(sign(lite.compare(a, b)), sign(real.compare(a, b)), `"${a}" × "${b}"`);
  assert.deepEqual([...names].sort(lite.compare), [...names].sort(real.compare));
});

test('ordem alfabética não liga para acento nem maiúscula', () => {
  const names = ['Érico Veríssimo', 'eça de queirós', 'Zélia Gattai', 'Ângela', 'angela', 'Álvares de Azevedo', 'Machado de Assis', 'cecília meireles', 'Çapa', 'Clarice Lispector'];
  const real = new Intl.Collator('pt-BR');
  const lite = new Collator('pt-BR');
  const order = (list) => list.map((n) => fold(n));
  assert.deepEqual(order([...names].sort(lite.compare)), order([...names].sort(real.compare)));
});

test('números saem com ponto de milhar e vírgula', () => {
  for (const [n, opts] of [[0, undefined], [1, undefined], [58, undefined], [1234, undefined], [1234567, undefined], [1.25, { maximumFractionDigits: 1 }], [9.96, { maximumFractionDigits: 1 }], [1536.4, { maximumFractionDigits: 0 }], [0.04, { maximumFractionDigits: 1 }], [-1234.5, undefined], [2.5, { maximumFractionDigits: 0 }]]) {
    assert.equal(formatNumber(n, opts), n.toLocaleString('pt-BR', opts), `${n} ${JSON.stringify(opts)}`);
  }
});

test('separa a letra do acento como o normalize("NFD")', () => {
  const text = 'Ação, coração, ônibus, à toa, Ünique, crème brûlée, AÇÚCAR, São João, piñata';
  assert.equal(decompose(text), text.normalize('NFD'));
  assert.equal(fold('Coração DE Leão'), 'coracao de leao');
});
