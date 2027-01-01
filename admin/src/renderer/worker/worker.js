// Janela escondida do Admin: converte imagens para JPEG e lê PDFs (páginas, informações,
// capa). Chamada pelo processo principal (src/main/imaging.js) com executeJavaScript.

import { pageMetrics, grayOfRgba } from '../shared/image-quality.js';

let pdfjs = null;
let pdfjsBase = '';

window.__init = (base) => { pdfjsBase = base; return true; };

async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import('../../../node_modules/pdfjs-dist/build/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../../node_modules/pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href;
  }
  return pdfjs;
}

async function canvasToJpeg(canvas, quality) {
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { data: btoa(bin), width: canvas.width, height: canvas.height };
}

window.__toJpeg = async (url, maxSide, quality) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let bmp;
  try { bmp = await createImageBitmap(await res.blob()); } catch { return null; }
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // PNG transparente não fica preto no JPEG
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return canvasToJpeg(canvas, quality);
};

window.__pdfInfo = async (url, coverSide, samplePages) => {
  const lib = await loadPdfjs();
  const task = lib.getDocument({
    url, isEvalSupported: false, enableXfa: false, disableAutoFetch: true, rangeChunkSize: 256 * 1024,
    cMapUrl: `${pdfjsBase}cmaps/`, cMapPacked: true, standardFontDataUrl: `${pdfjsBase}standard_fonts/`, wasmUrl: `${pdfjsBase}wasm/`, iccUrl: `${pdfjsBase}iccs/`,
  });
  try {
    const doc = await task.promise;
    const meta = await doc.getMetadata().catch(() => null);
    const info = {};
    for (const k of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer']) if (meta?.info?.[k]) info[k] = String(meta.info[k]);
    // Letras por página nas primeiras páginas (pula a capa): pouca letra = HQ/revista escaneada
    let chars = 0;
    let sampled = 0;
    for (let i = Math.min(2, doc.numPages); i <= Math.min(doc.numPages, samplePages + 1); i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      chars += tc.items.reduce((n, it) => n + (it.str ? it.str.trim().length : 0), 0);
      sampled++;
    }
    let cover = null;
    if (coverSide) {
      const page = await doc.getPage(1);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = coverSide / Math.max(vp1.width, vp1.height);
      const vp = page.getViewport({ scale });
      const canvas = new OffscreenCanvas(Math.round(vp.width), Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      // intent "print": o PDF.js desenha sem esperar o próximo quadro da tela. Esta janela é escondida e
      // não é pintada; com o Admin minimizado ou a tela desligada esse quadro não vinha nunca, e a
      // leitura estourava o tempo ("A leitura da imagem demorou demais") em PDFs perfeitamente bons.
      await page.render({ canvas, canvasContext: ctx, viewport: vp, intent: 'print', annotationMode: lib.AnnotationMode.DISABLE }).promise;
      cover = await canvasToJpeg(canvas, 0.86);
    }
    return { pages: doc.numPages, info, textPerPage: sampled ? Math.round(chars / sampled) : 0, cover };
  } finally {
    task.destroy();
  }
};

// ── Qualidade de uma página (Fontes do Telegram) ─────────────────────────
// As contas estão em shared/main/image-quality.js; aqui a página é decodificada e os pixels lidos.

const MAX_PIXELS = 60 * 1000 * 1000; // acima disso a página não é medida (memória)

function measureCanvas(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return pageMetrics(grayOfRgba(data, canvas.width, canvas.height), canvas.width, canvas.height);
}

/** Uma imagem (a página de amostra): o tamanho em pixels e as medidas de detalhe e de blocos. */
window.__imageMetrics = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let bmp;
  try { bmp = await createImageBitmap(await res.blob()); } catch { return null; }
  const { width, height } = bmp;
  if (width * height > MAX_PIXELS) { bmp.close(); return { width, height, metrics: null }; }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return { width, height, metrics: measureCanvas(canvas) };
};

/**
 * Uma página de um PDF que está numa fonte (lido por trechos): quantas páginas o arquivo tem e
 * de quantos pixels são as imagens desta página. index: a página (0 = a primeira; null = a do
 * meio). withImage: desenha a página no tamanho das imagens dela, mede e devolve em JPEG;
 * maxSide limita o maior lado do desenho (para uma capa pequena).
 * → { pages, index, w, h, text, image?: { data, width, height }, metrics? }
 *   w, h: o tamanho em pixels equivalente ao das imagens da página (0 se ela não tem imagem)
 */
window.__pdfPage = async (url, index, withImage, maxSide) => {
  const lib = await loadPdfjs();
  const task = lib.getDocument({
    url, isEvalSupported: false, enableXfa: false, disableAutoFetch: true, disableStream: true, rangeChunkSize: 64 * 1024,
    cMapUrl: `${pdfjsBase}cmaps/`, cMapPacked: true, standardFontDataUrl: `${pdfjsBase}standard_fonts/`, wasmUrl: `${pdfjsBase}wasm/`, iccUrl: `${pdfjsBase}iccs/`,
  });
  try {
    const doc = await task.promise;
    const pages = doc.numPages;
    const i = index == null ? Math.floor(pages / 2) : Math.max(0, Math.min(pages - 1, index));
    const page = await doc.getPage(i + 1);
    const vp1 = page.getViewport({ scale: 1 });
    // As imagens pintadas na página (uma só, ou várias tiras): somam-se os pixels de todas
    const ops = await page.getOperatorList();
    const IMG = new Set([lib.OPS.paintImageXObject, lib.OPS.paintInlineImageXObject, lib.OPS.paintImageMaskXObject, lib.OPS.paintImageXObjectRepeat].filter((x) => x != null));
    let pixels = 0;
    for (let k = 0; k < ops.fnArray.length; k++) {
      if (!IMG.has(ops.fnArray[k])) continue;
      const a = ops.argsArray[k] || [];
      const w = typeof a[1] === 'number' ? a[1] : a[0]?.width;
      const h = typeof a[2] === 'number' ? a[2] : a[0]?.height;
      if (w > 0 && h > 0) pixels += w * h;
    }
    const tc = await page.getTextContent().catch(() => ({ items: [] }));
    const text = tc.items.reduce((n, it) => n + (it.str ? it.str.trim().length : 0), 0);
    const ratio = vp1.height / vp1.width;
    const h = pixels ? Math.round(Math.sqrt(pixels * ratio)) : 0;
    const w = h ? Math.round(h / ratio) : 0;
    const out = { pages, index: i, w, h, text };
    if (withImage) {
      // Sem imagem na página (PDF de texto): desenha num tamanho de leitura
      const side = Math.min(maxSide || 4200, Math.max(w, h) || 1800);
      const scale = side / Math.max(vp1.width, vp1.height);
      const vp = page.getViewport({ scale });
      const canvas = new OffscreenCanvas(Math.round(vp.width), Math.round(vp.height));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport: vp, intent: 'print', annotationMode: lib.AnnotationMode.DISABLE }).promise;
      out.metrics = w && !maxSide ? measureCanvas(canvas) : null; // reduzida para capa: não há o que medir
      out.image = await canvasToJpeg(canvas, 0.93);
    }
    return out;
  } finally {
    task.destroy();
  }
};
