// Medir a qualidade de uma página pelos pixels (sem require: também vira módulo ES, para a janela
// escondida do Admin que decodifica as imagens).
//
// O tamanho em pixels e o peso do arquivo não dizem se a página foi esticada (ampliada a partir de
// uma menor) nem se uma compressão forte ficou "assada" numa regravação em qualidade alta. Isso
// só aparece olhando a imagem:
//
//  - detalhe real: nas bordas do desenho, compara-se a curvatura medida com os vizinhos colados
//    (a 1 pixel) com a medida a 2 pixels. Numa página nítida a borda muda de um pixel para o outro
//    e as duas medidas se parecem; numa página esticada (ou borrada) não existe nada tão fino, a
//    borda é uma rampa, e a medida de perto fica bem menor. A relação entre as duas diz quanto do
//    tamanho declarado é detalhe. Vale para traço grosso e fino: o que conta é não haver variação
//    mais rápida do que a ampliação permite.
//  - pixels dobrados: a ampliação mais tosca só repete cada pixel; aí os vizinhos de um mesmo par
//    são (quase) iguais e os de pares diferentes, não.
//  - blocos: a compressão JPEG forte deixa degrauzinhos a cada 8 pixels, entre dois trechos lisos.
//    Conta-se quantos degraus isolados caem em cada coluna (e linha) módulo 8: sem compressão
//    forte eles se espalham por igual; com ela, amontoam-se numa só.
//
// Os limites saíram de páginas de teste (traço, retícula, texto, grão de papel) salvas de vários
// jeitos: nítida, esticada de 80%, 67%, 50% e 33%, JPEG de qualidade 92 a 15 e regravada de 15,
// 30 e 45 para 95. Ver shared/test/image-quality.test.js.
'use strict';

const EDGE = 40; // curvatura mínima para um ponto contar como borda do desenho

/**
 * A relação entre a curvatura de perto (vizinhos a `near` pixels) e a de longe (a 2 × near), só
 * nos pontos de borda, nos dois sentidos. → { ratio, share } (share: a fração de pontos de borda)
 */
function edgeRatio(g, w, h, near) {
  const far = near * 2;
  let n1 = 0;
  let n2 = 0;
  let cnt = 0;
  let seen = 0;
  for (let y = 0; y < h; y += 2) {
    const r = y * w;
    for (let x = far; x < w - far; x++) {
      const c = 2 * g[r + x];
      const b = g[r + x - far] - c + g[r + x + far];
      seen++;
      if (b > EDGE || b < -EDGE) { const a = g[r + x - near] - c + g[r + x + near]; n1 += a * a; n2 += b * b; cnt++; }
    }
  }
  for (let y = far; y < h - far; y++) {
    const r = y * w;
    for (let x = 0; x < w; x += 2) {
      const c = 2 * g[r + x];
      const b = g[r - far * w + x] - c + g[r + far * w + x];
      seen++;
      if (b > EDGE || b < -EDGE) { const a = g[r - near * w + x] - c + g[r + near * w + x]; n1 += a * a; n2 += b * b; cnt++; }
    }
  }
  return { ratio: n2 ? n1 / n2 : null, share: seen ? cnt / seen : 0 };
}

/**
 * Os degrauzinhos isolados (um salto de 2 a 14 tons entre dois vizinhos lisos), contados por
 * coluna e por linha módulo 8. → quantas vezes a posição mais cheia passa da mediana das outras
 * (1 = espalhados por igual; a compressão forte passa de 5).
 */
function blockSteps(g, w, h) {
  const cols = new Float64Array(8);
  const rows = new Float64Array(8);
  for (let y = 0; y < h; y += 2) {
    const r = y * w;
    for (let x = 2; x < w - 2; x++) {
      let d = g[r + x] - g[r + x - 1];
      if (d < 0) d = -d;
      if (d < 2 || d > 14) continue;
      let a = g[r + x - 1] - g[r + x - 2];
      if (a < 0) a = -a;
      if (a > 1) continue;
      let b = g[r + x + 1] - g[r + x];
      if (b < 0) b = -b;
      if (b <= 1) cols[x & 7]++;
    }
  }
  for (let y = 2; y < h - 2; y++) {
    const r = y * w;
    for (let x = 0; x < w; x += 2) {
      let d = g[r + x] - g[r - w + x];
      if (d < 0) d = -d;
      if (d < 2 || d > 14) continue;
      let a = g[r - w + x] - g[r - 2 * w + x];
      if (a < 0) a = -a;
      if (a > 1) continue;
      let b = g[r + w + x] - g[r + x];
      if (b < 0) b = -b;
      if (b <= 1) rows[y & 7]++;
    }
  }
  const peak = (c) => {
    const l = [...c];
    let top = 0;
    for (let i = 1; i < 8; i++) if (l[i] > l[top]) top = i;
    const rest = l.filter((_, i) => i !== top).sort((p, q) => p - q);
    return (l[top] + 50) / (rest[3] + 50); // + 50: com poucos degraus na página, nada se conclui
  };
  return Math.max(peak(cols), peak(rows));
}

/**
 * Pixels repetidos aos pares: a soma dos saltos entre vizinhos do mesmo par dividida pela dos
 * saltos entre pares, no pior dos dois alinhamentos e nos dois sentidos. Perto de 1: normal; perto
 * de 0: cada pixel foi repetido (ampliação 2× sem suavizar).
 */
function pairing(g, w, h) {
  const sx = [0, 0];
  const sy = [0, 0];
  for (let y = 0; y < h; y += 3) {
    const r = y * w;
    for (let x = 1; x < w; x++) { const d = g[r + x] - g[r + x - 1]; sx[x & 1] += d < 0 ? -d : d; }
  }
  for (let y = 1; y < h; y++) {
    const r = y * w;
    let s = 0;
    for (let x = 0; x < w; x += 3) { const d = g[r + x] - g[r - w + x]; s += d < 0 ? -d : d; }
    sy[y & 1] += s;
  }
  const ratio = (s) => (Math.max(s[0], s[1]) > 0 ? Math.min(s[0], s[1]) / Math.max(s[0], s[1]) : 1);
  return Math.max(ratio(sx), ratio(sy));
}

/**
 * As medidas de uma página. gray: os pixels em tons de cinza (0 a 255), linha a linha.
 * → { fine, mid, edges, blocking, pairing }
 *   fine      detalhe de perto (nítida: 0,24 ou mais; esticada de 80%: ~0,19; de 50%: ~0,13; de 33%: ~0,10)
 *   mid       o mesmo um degrau acima (só para conferência)
 *   edges     a fração da página que é borda de desenho (quase zero: página em branco, nada a medir)
 *   blocking  degraus de compressão a cada 8 pixels (limpa: até ~2; forte: 5 ou mais)
 *   pairing   pixels repetidos aos pares (normal: perto de 1; dobrados: abaixo de 0,45)
 */
function pageMetrics(gray, w, h) {
  // Um recorte central: o bastante para medir, sem demorar numa página enorme
  const W = Math.min(w, 2400);
  const H = Math.min(h, 3600);
  if (W < 96 || H < 96) return { fine: null, mid: null, edges: 0, blocking: 1, pairing: 1 };
  let src = gray;
  if (W !== w || H !== h) {
    const x0 = (w - W) >> 1;
    const y0 = (h - H) >> 1;
    src = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) src.set(gray.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + W), y * W);
  }
  const a = edgeRatio(src, W, H, 1);
  const b = edgeRatio(src, W, H, 2);
  return { fine: a.ratio, mid: b.ratio, edges: b.share, blocking: blockSteps(src, W, H), pairing: pairing(src, W, H) };
}

// fine → a fração do tamanho declarado que é detalhe de verdade (pontos medidos em páginas
// esticadas de 80%, 67%, 50%, 40%, 33% e 25%; entre eles, em linha reta)
const SCALE_OF_FINE = [[0.24, 1], [0.19, 0.8], [0.155, 0.67], [0.128, 0.5], [0.113, 0.4], [0.1, 0.33], [0.088, 0.25]];
const BLOCKING_STRONG = 5;
const SOFT_SCALE = 0.55;   // daqui para baixo, a página foi ampliada ou está borrada
const PAIRING_DOUBLED = 0.45;

function scaleOfFine(fine) {
  if (fine >= SCALE_OF_FINE[0][0]) return 1;
  for (let i = 1; i < SCALE_OF_FINE.length; i++) {
    const [m1, s1] = SCALE_OF_FINE[i - 1];
    const [m0, s0] = SCALE_OF_FINE[i];
    if (fine >= m0) return s0 + ((fine - m0) / (m1 - m0)) * (s1 - s0);
  }
  return SCALE_OF_FINE[SCALE_OF_FINE.length - 1][1];
}

/**
 * A segunda testemunha: a ampliação "linear" deixa quinas de 2 em 2 pixels que enganam a medida de
 * perto, mas não a do degrau acima. Ela só puxa a nota para baixo, e com cuidado (nunca abaixo de
 * 0,5): nas páginas de traço fino ela varia mais.
 */
const scaleOfMid = (mid) => (mid >= 0.4 ? 1 : mid <= 0.3 ? 0.5 : 0.5 + ((mid - 0.3) / 0.1) * 0.5);

/**
 * O que as medidas querem dizer. → { scale, soft, blocky, unknown }
 *   scale    quanto do tamanho declarado é detalhe de verdade (1 = todo; 0,5 = metade). De 0,8
 *            para cima conta como 1: a medida não separa uma página nítida de outra
 *   soft     ampliada ou borrada (o número não diz qual dos dois)
 *   blocky   há degraus de compressão forte
 *   unknown  página quase sem desenho: nada se conclui
 */
function judgePage(m) {
  if (!m || m.fine == null || m.edges < 0.003) return { scale: 1, soft: false, blocky: false, unknown: true };
  // Pixels dobrados: as bordas são "nítidas" (degraus de 2 pixels), mas o detalhe é o da metade
  const doubled = m.pairing != null && m.pairing < PAIRING_DOUBLED;
  const raw = doubled ? Math.min(0.5, scaleOfFine(m.fine)) : Math.min(scaleOfFine(m.fine), m.mid == null ? 1 : scaleOfMid(m.mid));
  const scale = raw >= 0.8 ? 1 : Math.round(raw * 100) / 100;
  // Os degraus de 2 em 2 pixels também caem de 8 em 8: página dobrada não conta como "comprimida"
  return { scale, soft: scale <= SOFT_SCALE, blocky: !doubled && m.blocking >= BLOCKING_STRONG, unknown: false };
}

/** Os pixels RGBA (de um canvas) em tons de cinza. */
function grayOfRgba(rgba, w, h) {
  const out = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = (rgba[p] * 299 + rgba[p + 1] * 587 + rgba[p + 2] * 114 + 500) / 1000;
  return out;
}

module.exports = { pageMetrics, judgePage, grayOfRgba, scaleOfFine, BLOCKING_STRONG, SOFT_SCALE };
