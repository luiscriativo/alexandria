// Janela escondida do Admin: converte imagens para JPEG e lê PDFs (páginas, informações,
// capa). Chamada pelo processo principal (src/main/imaging.js) com executeJavaScript.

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
