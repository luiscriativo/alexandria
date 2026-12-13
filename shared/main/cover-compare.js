// Comparar duas capas para dizer se são "a mesma imagem" ou imagens bem diferentes.
//
// Serve à lista de obras repetidas: quando o arquivo novo tem uma capa muito diferente da que já
// está no acervo, provavelmente são obras (ou edições) diferentes, e a sugestão passa a ser
// manter as duas em vez de ficar com o arquivo maior.
//
// Como: cada capa é reduzida a 9×8 pontos em tons de cinza (quem reduz é o `imaging` de cada
// app: tinyGray) e vira 64 bits — cada bit diz se um ponto é mais claro que o vizinho da direita
// ("dHash"). Dois scans da mesma capa, mesmo com outro tamanho, outra compressão ou um pouco mais
// claros, dão quase os mesmos bits; capas diferentes divergem em perto de metade deles.
// É leve (milésimos de segundo) e só roda para as repetidas que esperam escolha.
'use strict';

const W = 9;
const H = 8;
/** A partir de quantos bits diferentes (de 64) as capas contam como "bem diferentes". */
const DIFFERENT_FROM = 22;

/** Os 64 bits de uma capa, a partir dos 72 tons de cinza (9 colunas × 8 linhas, linha a linha). null se não der. */
function hashOf(gray) {
  if (!gray || gray.length < W * H) return null;
  const bits = new Uint8Array(64);
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) bits[n++] = gray[y * W + x] > gray[y * W + x + 1] ? 1 : 0;
  return bits;
}

/** Quantos bits diferem entre duas capas (0 = iguais; perto de 32 = nada a ver). */
function distance(a, b) {
  let d = 0;
  for (let i = 0; i < 64; i++) if (a[i] !== b[i]) d++;
  return d;
}

/** { distance, different } para duas capas já reduzidas, ou null se alguma não pôde ser lida. */
function compare(grayA, grayB) {
  const a = hashOf(grayA);
  const b = hashOf(grayB);
  if (!a || !b) return null;
  const d = distance(a, b);
  return { distance: d, different: d >= DIFFERENT_FROM };
}

module.exports = { hashOf, distance, compare, DIFFERENT_FROM, W, H };
