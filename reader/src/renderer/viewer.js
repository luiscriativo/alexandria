// Leitor em tela cheia.
//
//  Páginas (HQs CBZ/CBR/CB7/CBT e PDFs): uma página, página dupla (a capa sozinha, páginas
//  largas sozinhas, mangá da direita para a esquerda) ou rolagem contínua; ajuste à altura,
//  à largura ou à página; zoom; miniaturas; progresso salvo a cada página.
//  Livros de texto (EPUB, MOBI, AZW3, FB2): foliate-js, com sumário, fonte, tamanho, fundo,
//  páginas ou rolagem.
import { h, clear, icon, button, toast } from './shared/ui.js';
import { formatBytes, formatEta } from './shared/format.js';
import { displayTitle, numberLabel, subtitleOf, readingState } from './shared/catalog-view.js';

let current = null;
export const isViewerOpen = () => !!current;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Abre uma obra. ctx: { api, S, imageUrl, onProgress, onClose, onNext, nextInSeries, download } */
export async function openViewer(work, ctx) {
  if (current) await current.close();
  const { api, S } = ctx;
  const overlay = h('div.viewer', { tabindex: -1 });
  const stageHost = h('div.viewer-body');
  overlay.append(stageHost);
  document.body.append(overlay);
  overlay.focus();
  document.documentElement.classList.add('viewer-open');

  let engine = null;
  let closed = false;
  let unsubFetch = null;
  let bookKey = null;
  const cleanup = [];

  const close = async () => {
    if (closed) return;
    closed = true;
    current = null;
    unsubFetch?.();
    cleanup.forEach((fn) => { try { fn(); } catch { /* fechando */ } });
    await engine?.destroy?.();
    if (bookKey) api.book.close(bookKey);
    api.book.cancel(work.id);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    overlay.remove();
    document.documentElement.classList.remove('viewer-open');
    ctx.onClose?.();
  };
  current = { close, work };

  // ── Carregando ──
  const loadTitle = h('div.load-title', displayTitle(work));
  const loadText = h('div.label', 'Abrindo…');
  const loadBar = h('div.progress.indeterminate', h('div', { style: { width: '0%' } }));
  const loading = h('div.viewer-loading',
    h('div.load-card', h('div.label', 'Alexandria · leitor'), loadTitle, subtitleOf(work) ? h('div.load-sub', subtitleOf(work)) : null, loadBar, loadText,
      h('div.row', { style: { justifyContent: 'center' } }, button('Cancelar', { kind: 'ghost', size: 'small', iconName: 'x', onClick: close }))));
  stageHost.append(loading);
  unsubFetch = api.on('book:fetch', (p) => {
    if (p.workId !== work.id || closed) return;
    if (p.failed) return;
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
    loadBar.classList.toggle('indeterminate', !p.done);
    loadBar.firstChild.style.width = `${pct}%`;
    loadText.textContent = p.finished ? 'Preparando…' : `Baixando do canal · ${pct}% · ${formatBytes(p.done)} de ${formatBytes(p.total)}${p.speed ? ` · ${formatBytes(p.speed)}/s` : ''}${p.eta ? ` · ${formatEta(p.eta)}` : ''}`;
  });
  const onKeyGlobal = (e) => { if (e.key === 'Escape' && !engine) close(); };
  document.addEventListener('keydown', onKeyGlobal);
  cleanup.push(() => document.removeEventListener('keydown', onKeyGlobal));

  const r = await api.book.open(work.id);
  if (closed) { if (r?.book?.key) api.book.close(r.book.key); return; }
  if (!r?.ok) {
    if (r?.canceled) { close(); return; }
    clear(loading, h('div.load-card', h('div.label', 'Não foi possível abrir'), h('div.load-title', displayTitle(work)), h('p.err-text', r?.error || 'Erro desconhecido.'),
      h('div.row', { style: { justifyContent: 'center' } },
        button('Tentar de novo', { kind: 'primary', size: 'small', iconName: 'refresh', onClick: () => { close().then(() => openViewer(work, ctx)); } }),
        button('Fechar', { size: 'small', onClick: close }))));
    return;
  }
  const book = r.book;
  bookKey = book.key;
  const saved = ctx.S.progress[work.id];
  const resume = saved && !saved.finished ? saved : null;

  let saveTimer = null;
  let lastPos = null;
  const saveProgress = (pos) => {
    lastPos = pos;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const p = await api.progress.update(work.id, pos);
      if (p && !p.error) ctx.onProgress?.(p);
    }, 600);
  };
  cleanup.push(() => { clearTimeout(saveTimer); if (lastPos) api.progress.update(work.id, lastPos).then((p) => p && !p.error && ctx.onProgress?.(p)); });

  const shell = viewerShell({ work, ctx, close });
  try {
    if (book.type === 'ebook') engine = await ebookEngine({ work, book, ctx, shell, resume, saveProgress, close });
    else engine = await pageEngine({ work, book, ctx, shell, resume, saveProgress, close });
  } catch (err) {
    if (closed) return;
    console.error(err);
    clear(loading, h('div.load-card', h('div.label', 'Não foi possível abrir'), h('div.load-title', displayTitle(work)),
      h('p.err-text', /password/i.test(String(err?.message)) ? 'Este PDF está protegido por senha.' : /Invalid PDF|corrupt|bad XRef|FormatError/i.test(String(err?.message)) ? 'O arquivo está corrompido ou não é um PDF válido.' : `O arquivo não pôde ser lido: ${err?.message || err}`),
      h('div.row', { style: { justifyContent: 'center' } }, button('Fechar', { size: 'small', onClick: close }))));
    return;
  }
  if (closed) { engine?.destroy?.(); return; }
  loading.remove();
  stageHost.append(shell.el);
  shell.mount();
}

// ── Moldura comum: barra de cima, barra de baixo, esconder sozinha ───────

function viewerShell({ work, ctx, close }) {
  const titleEl = h('div.v-title', h('div.ellipsis', displayTitle(work)), h('div.v-sub.ellipsis', subtitleOf(work) || ''));
  const center = h('div.v-center');
  const tools = h('div.v-tools');
  const top = h('header.v-top', button('', { kind: 'ghost', size: 'small', iconName: 'arrow-left', title: 'Fechar (Esc)', onClick: close }), titleEl, center, h('span.spacer'), tools);
  const bottom = h('footer.v-bottom');
  const stage = h('div.v-stage');
  const side = h('aside.v-side.hidden');
  const el = h('div.v-shell', top, h('div.v-middle', stage, side), bottom);
  let hideTimer = null;
  // Tela de toque: cada toque chega também como um movimento de mouse. Sem separar os dois, as
  // barras apareceriam a cada página virada e o toque no meio as mostraria e esconderia de uma vez
  let lastTouch = 0;
  let hiddenAtTouch = false;
  const fromTouch = () => Date.now() - lastTouch < 800;
  // Enquanto o dedo mexe nas barras (arrastar a página, apertar os botões), elas ficam à vista
  const onTouch = (e) => {
    lastTouch = Date.now();
    if (e.type === 'touchstart') hiddenAtTouch = el.classList.contains('chrome-hidden');
    if (e.target.closest?.('.v-top, .v-bottom, .v-thumbs, .v-side')) showChrome();
  };
  for (const type of ['touchstart', 'touchmove', 'touchend']) el.addEventListener(type, onTouch, { passive: true, capture: true });
  const showChrome = () => {
    el.classList.remove('chrome-hidden');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!el.matches(':hover .v-top:hover, :hover .v-bottom:hover') && !side.matches(':not(.hidden)')) el.classList.add('chrome-hidden'); }, 2600);
  };
  el.addEventListener('mousemove', () => { if (!fromTouch()) showChrome(); });
  return {
    el, top, bottom, stage, side, center, tools,
    mount() { showChrome(); },
    showChrome,
    fromTouch,
    /** Toque (ou clique) no meio da página: mostra as barras se estavam escondidas, esconde se estavam à vista. */
    toggleChrome() {
      if (!fromTouch()) { el.classList.toggle('chrome-hidden'); return; }
      if (hiddenAtTouch) showChrome(); else { clearTimeout(hideTimer); el.classList.add('chrome-hidden'); }
    },
    toggleSide(content) {
      if (!side.classList.contains('hidden') && (!content || side.firstChild === content)) { side.classList.add('hidden'); return false; }
      clear(side, content);
      side.classList.remove('hidden');
      return true;
    },
    closeSide() { side.classList.add('hidden'); },
  };
}

function seg(options, value, onPick) {
  const el = h('div.segmented.dark', options.map(([v, ic, title]) => h(`button${v === value ? '.active' : ''}`, { title, onclick: () => { [...el.children].forEach((b, i) => b.classList.toggle('active', options[i][0] === v)); onPick(v); } }, icon(ic))));
  el.set = (v) => [...el.children].forEach((b, i) => b.classList.toggle('active', options[i][0] === v));
  return el;
}

function toggleFullscreen(el) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else el.requestFullscreen?.().catch(() => {});
}

// ── Motor de páginas (imagens das HQs ou páginas do PDF) ─────────────────

async function imageSource(book) {
  const aspects = new Map();
  return {
    count: book.count,
    kind: 'image',
    aspect: (i) => aspects.get(i) || null,
    setAspect: (i, a) => aspects.set(i, a),
    url: (i) => `${book.base}${i}`,
    destroy() {},
  };
}

let pdfjsPromise = null;
async function loadPdfjs(api) {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const lib = await import('../../node_modules/pdfjs-dist/build/pdf.mjs');
      lib.GlobalWorkerOptions.workerSrc = new URL('../../node_modules/pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href;
      const assets = await api.book.assets();
      return { lib, base: assets.pdfjs };
    })();
  }
  return pdfjsPromise;
}

/** A primeira página de um PDF desenhada (para servir de capa) e quantas páginas ele tem. */
export async function pdfFirstPage(url, api, maxSide = 1400) {
  const { lib, base } = await loadPdfjs(api);
  const task = lib.getDocument({ url, rangeChunkSize: 512 * 1024, disableAutoFetch: true, disableStream: true, cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/`, isEvalSupported: false, enableXfa: false });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(3, maxSide / Math.max(vp1.width, vp1.height)) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp, annotationMode: lib.AnnotationMode.DISABLE }).promise;
    return { canvas, pages: doc.numPages };
  } finally {
    Promise.resolve(task.destroy?.()).catch(() => {});
  }
}

async function pdfSource(book, api) {
  const { lib, base } = await loadPdfjs(api);
  const task = lib.getDocument({
    url: book.url,
    rangeChunkSize: 512 * 1024,
    disableAutoFetch: true,   // só baixa o que vai mostrar
    disableStream: true,
    cMapUrl: `${base}cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
    isEvalSupported: false,
    enableXfa: false,
  });
  const doc = await task.promise;
  const first = await doc.getPage(1);
  const vp1 = first.getViewport({ scale: 1 });
  const aspects = new Map([[0, vp1.width / vp1.height]]);
  const pages = new Map([[0, first]]);
  const getPage = async (i) => {
    if (!pages.has(i)) {
      const p = await doc.getPage(i + 1);
      pages.set(i, p);
      const vp = p.getViewport({ scale: 1 });
      aspects.set(i, vp.width / vp.height);
    }
    return pages.get(i);
  };
  return {
    count: doc.numPages,
    kind: 'pdf',
    defaultAspect: vp1.width / vp1.height,
    aspect: (i) => aspects.get(i) || null,
    setAspect: (i, a) => aspects.set(i, a),
    getPage,
    /** Desenha a página i num canvas do tamanho CSS pedido (com a densidade da tela). */
    async render(i, canvas, cssWidth, signal) {
      const page = await getPage(i);
      if (signal?.aborted) return;
      const vp1x = page.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const scale = (cssWidth / vp1x.width) * dpr;
      const vp = page.getViewport({ scale });
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      canvas.style.width = `${Math.round(cssWidth)}px`;
      canvas.style.height = `${Math.round(cssWidth / (vp1x.width / vp1x.height))}px`;
      const task = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp, annotationMode: lib.AnnotationMode.DISABLE });
      signal?.addEventListener('abort', () => task.cancel(), { once: true });
      try { await task.promise; } catch (err) { if (err?.name !== 'RenderingCancelledException') throw err; }
    },
    // No pdf.js 6 quem encerra o documento (e o worker) é a tarefa de carregamento
    destroy() { Promise.resolve(task.destroy?.()).catch(() => {}); },
  };
}

async function pageEngine({ work, book, ctx, shell, resume, saveProgress, close }) {
  const { api, S } = ctx;
  const isPdf = book.type === 'pdf';
  const src = isPdf ? await pdfSource(book, api) : await imageSource(book);
  const count = src.count;
  const cfg = {
    mode: isPdf ? S.settings.pdfMode : S.settings.comicMode,
    fit: isPdf ? S.settings.pdfFit : S.settings.comicFit,
    rtl: S.settings.comicDirection === 'rtl' || (S.settings.comicDirection === 'auto' && (work.rtl || work.kind === 'manga')),
    zoom: 1,
  };
  if (count <= 1 && cfg.mode === 'double') cfg.mode = 'single';
  let pos = Math.min(Math.max(0, resume?.page ?? 0), count - 1);
  const stage = shell.stage;
  stage.classList.add('pages');
  const ac = new AbortController();
  let renderToken = 0;
  let extracted = isPdf ? count : 0;

  // ── Pares de página dupla ──
  const wide = (i) => (src.aspect(i) || 0) > 1.05;
  function spreads() {
    const out = [];
    for (let i = 0; i < count;) {
      if (i === 0 || wide(i) || i === count - 1 || wide(i + 1)) { out.push([i]); i++; } else { out.push([i, i + 1]); i += 2; }
    }
    return out;
  }
  const spreadOf = (p) => { const list = spreads(); return list.findIndex((s) => s.includes(p)); };

  // ── Peças da interface ──
  const pageLabel = h('span.v-page.mono');
  const slider = h('input.v-slider', { type: 'range', min: 1, max: count, value: pos + 1, 'aria-label': 'Página' });
  const prepChip = h('span.badge.outline.hidden');
  const modeSeg = seg([['single', 'page-single', 'Uma página (1)'], ['double', 'page-double', 'Página dupla (2)'], ['scroll', 'page-scroll', 'Rolagem contínua (3)']], cfg.mode, (v) => setMode(v));
  const fitSeg = seg([['height', 'fit-height', 'Ajustar à altura (H)'], ['width', 'fit-width', 'Ajustar à largura (W)'], ['page', 'fit-page', 'Página inteira (P)']], cfg.fit, (v) => setFit(v));
  const dirBtn = button('', { kind: 'ghost', size: 'small', iconName: cfg.rtl ? 'rtl' : 'ltr', title: 'Sentido de leitura', onClick: () => { cfg.rtl = !cfg.rtl; clear(dirBtn, icon(cfg.rtl ? 'rtl' : 'ltr')); toast('info', cfg.rtl ? 'Da direita para a esquerda (mangá).' : 'Da esquerda para a direita.', { timeout: 2200 }); draw(); } });
  const zoomLabel = h('span.mono.small', '100%');
  const thumbsBtn = button('', { kind: 'ghost', size: 'small', iconName: 'thumbs', title: 'Miniaturas (T)', onClick: () => toggleThumbs() });
  clear(shell.center, prepChip);
  clear(shell.tools,
    modeSeg, fitSeg, dirBtn,
    h('div.row.zoom', { style: { gap: '2px' } }, button('', { kind: 'ghost', size: 'small', iconName: 'zoom-out', title: 'Diminuir (−)', onClick: () => zoomBy(-0.25) }), zoomLabel, button('', { kind: 'ghost', size: 'small', iconName: 'zoom-in', title: 'Aumentar (+)', onClick: () => zoomBy(0.25) })),
    thumbsBtn,
    ctx.download ? button('', { kind: 'ghost', size: 'small', iconName: 'download', title: 'Baixar para o computador', onClick: () => ctx.download(work) }) : null,
    button('', { kind: 'ghost', size: 'small', iconName: 'maximize', title: 'Tela cheia (F)', onClick: () => toggleFullscreen(shell.el.closest('.viewer')) }));
  clear(shell.bottom,
    button('', { kind: 'ghost', size: 'small', iconName: 'chevron-left', title: 'Anterior', onClick: () => turn(cfg.rtl ? 1 : -1) }),
    slider, pageLabel,
    button('', { kind: 'ghost', size: 'small', iconName: 'chevron-right', title: 'Próxima', onClick: () => turn(cfg.rtl ? -1 : 1) }));
  slider.addEventListener('input', () => { goTo(Number(slider.value) - 1, { fromSlider: true }); });

  // Páginas sendo extraídas do arquivo (HQs): mostra quantas já estão prontas
  if (!isPdf) {
    const off = api.on('book:pages', (p) => {
      if (p.key !== book.key) return;
      extracted = p.ready;
      if (p.error) { toast('error', p.error); prepChip.classList.add('hidden'); return; }
      prepChip.classList.toggle('hidden', p.ready >= p.total);
      prepChip.textContent = `Preparando páginas ${p.ready}/${p.total}`;
    });
    ac.signal.addEventListener('abort', off);
  }

  function updateLabels() {
    const s = cfg.mode === 'double' ? spreads()[Math.max(0, spreadOf(pos))] : [pos];
    const last = s[s.length - 1];
    pageLabel.textContent = s.length > 1 ? `${s[0] + 1}–${last + 1} / ${count}` : `${pos + 1} / ${count}`;
    slider.value = pos + 1;
    slider.style.direction = cfg.rtl ? 'rtl' : 'ltr';
    saveProgress({ page: last, pages: count, fraction: (last + 1) / count, label: `Pág. ${last + 1}` });
    if (last >= count - 1) showEnd();
  }

  // ── Desenho ──
  let scrollIO = null;
  let renderIO = null;

  function stageSize() { return { w: stage.clientWidth, h: stage.clientHeight }; }

  /** Tamanho CSS de uma página para o ajuste atual. */
  function cssSize(i, perRow = 1) {
    const { w, h: hh } = stageSize();
    const a = src.aspect(i) || src.defaultAspect || 0.68;
    const gap = cfg.mode === 'double' && perRow === 2 ? 0 : 0;
    const availW = (w - gap) / perRow;
    let width;
    if (cfg.fit === 'width' || cfg.mode === 'scroll') width = Math.min(availW, cfg.mode === 'scroll' ? Math.max(availW * 0.62, Math.min(availW, 1100)) : availW);
    else if (cfg.fit === 'height') width = hh * a;
    else width = Math.min(availW, hh * a);
    width *= cfg.zoom;
    return { width, height: width / a };
  }

  function pageEl(i, perRow = 1) {
    const wrap = h('div.v-page-wrap', { dataset: { page: i } });
    const size = cssSize(i, perRow);
    if (src.kind === 'image') {
      const img = h('img.v-img', { src: src.url(i), alt: `Página ${i + 1}`, draggable: false, decoding: 'async' });
      // Na rolagem, só as páginas vizinhas da atual são pedidas já; as outras, quando chegam perto
      // da tela. (Pedir todas as anteriores fazia a página em que a pessoa parou esperar por elas:
      // no celular, com a obra vindo aos poucos do canal, a tela ficava preta por muito tempo.)
      if (cfg.mode !== 'scroll' || Math.abs(i - pos) < 4) img.loading = 'eager'; else img.loading = 'lazy';
      // Enquanto a página não chega, o lugar dela diz o que está acontecendo
      wrap.classList.add('loading');
      wrap.dataset.msg = `Carregando a página ${i + 1}…`;
      const apply = () => { const s = cssSize(i, perRow); img.style.width = `${s.width}px`; img.style.height = `${s.height}px`; };
      img.addEventListener('load', () => {
        wrap.classList.remove('loading');
        const a = img.naturalWidth / img.naturalHeight;
        const was = src.aspect(i);
        src.setAspect(i, a);
        apply();
        // Página larga descoberta agora: refaz os pares da página dupla
        if (cfg.mode === 'double' && (!was || (was > 1.05) !== (a > 1.05)) && Math.abs(i - pos) < 3) draw();
      });
      img.addEventListener('error', () => { wrap.classList.remove('loading'); wrap.classList.add('failed'); wrap.dataset.msg = extracted < count ? 'Página ainda não preparada' : 'Esta página não pôde ser lida'; });
      wrap.style.minWidth = `${Math.min(size.width, stage.clientWidth)}px`;
      wrap.style.minHeight = cfg.mode === 'scroll' ? `${size.height}px` : '';
      img.style.width = `${size.width}px`;
      img.style.height = `${size.height}px`;
      wrap.append(img);
      if (cfg.mode === 'scroll') img.addEventListener('load', () => { wrap.style.minHeight = ''; });
    } else {
      const canvas = h('canvas.v-canvas');
      canvas.style.width = `${size.width}px`;
      canvas.style.height = `${size.height}px`;
      wrap.append(canvas);
      wrap._render = () => {
        if (wrap._rendered === Math.round(cssSize(i, perRow).width)) return;
        const s = cssSize(i, perRow);
        wrap._rendered = Math.round(s.width);
        const rac = new AbortController();
        wrap._abort?.abort();
        wrap._abort = rac;
        src.render(i, canvas, s.width, rac.signal).catch((err) => { wrap.classList.add('failed'); wrap.dataset.msg = `Página ${i + 1} não pôde ser desenhada`; console.error(err); });
      };
    }
    return wrap;
  }

  /** A página (ou o par) na ordem em que aparece na tela. */
  function spreadRow(list) {
    const shown = cfg.rtl ? [...list].reverse() : list;
    return h('div.v-spread', shown.map((i) => pageEl(i, list.length)));
  }

  /** `ready`: a página já montada que entrou acompanhando o dedo (não precisa ser desenhada de novo). */
  function draw(ready = null) {
    renderToken++;
    scrollIO?.disconnect();
    renderIO?.disconnect();
    stage.dataset.mode = cfg.mode;
    stage.dataset.fit = cfg.fit;
    stage.classList.toggle('rtl', cfg.rtl);
    zoomLabel.textContent = `${Math.round(cfg.zoom * 100)}%`;
    if (cfg.mode === 'scroll') return drawScroll();
    const list = cfg.mode === 'double' ? spreads()[Math.max(0, spreadOf(pos))] : [pos];
    const row = ready || spreadRow(list);
    clear(stage, row);
    stage.scrollTo(0, 0);
    if (cfg.fit === 'height' || cfg.zoom > 1) stage.scrollLeft = cfg.rtl ? stage.scrollWidth : 0;
    row.querySelectorAll('.v-page-wrap').forEach((w) => w._render?.());
    preload(list[list.length - 1]);
    updateLabels();
    paintThumbs();
  }

  function drawScroll() {
    const col = h('div.v-column');
    const wraps = [];
    for (let i = 0; i < count; i++) {
      const w = pageEl(i, 1);
      wraps.push(w);
      col.append(w);
    }
    clear(stage, col);
    if (src.kind === 'pdf') {
      // Desenha só as páginas perto da tela (e apaga as que ficaram longe, para economizar memória)
      renderIO = new IntersectionObserver((entries) => {
        for (const e of entries) {
          const w = e.target;
          if (e.isIntersecting) w._render?.();
          else if (w._rendered) { w._abort?.abort(); const c = w.querySelector('canvas'); c.width = 1; c.height = 1; w._rendered = 0; }
        }
      }, { root: stage, rootMargin: '1500px 0px' });
      wraps.forEach((w) => renderIO.observe(w));
    }
    // Página atual = a que ocupa o meio da tela
    const visible = new Map();
    scrollIO = new IntersectionObserver((entries) => {
      for (const e of entries) visible.set(Number(e.target.dataset.page), e.intersectionRatio);
      let best = pos;
      let bestR = -1;
      for (const [i, r] of visible) if (r > bestR || (r === bestR && i < best)) { best = i; bestR = r; }
      if (bestR > 0 && best !== pos) { pos = best; updateLabels(); paintThumbs(); }
    }, { root: stage, threshold: [0, 0.25, 0.5, 0.75, 1] });
    wraps.forEach((w) => scrollIO.observe(w));
    // Na primeira página a rolagem fica no começo: o espaço de cima deixa a página abaixo da barra
    requestAnimationFrame(() => { if (pos > 0) wraps[pos]?.scrollIntoView({ block: 'start' }); updateLabels(); });
  }

  /** Já pede as próximas páginas (aparecem na hora ao virar). */
  const preloaded = new Set();
  function preload(from) {
    for (let i = from + 1; i <= Math.min(count - 1, from + 4); i++) {
      if (preloaded.has(i)) continue;
      preloaded.add(i);
      if (src.kind === 'image') { const img = new Image(); img.decoding = 'async'; img.src = src.url(i); img.onload = () => src.setAspect(i, img.naturalWidth / img.naturalHeight); } else src.getPage(i).catch(() => {});
    }
  }

  // ── Navegação ──
  function goTo(i, { fromSlider = false } = {}) {
    const n = Math.max(0, Math.min(count - 1, i));
    if (cfg.mode === 'scroll') {
      pos = n;
      stage.querySelector(`[data-page="${n}"]`)?.scrollIntoView({ block: 'start' });
      updateLabels();
      return;
    }
    if (n === pos && !fromSlider) return;
    pos = n;
    if (cfg.mode === 'double') { const s = spreads()[spreadOf(n)]; pos = s[0]; }
    draw();
  }

  /** dir = +1 avança na leitura, −1 volta. */
  function turn(dir) {
    if (cfg.mode === 'scroll') { stage.scrollBy({ top: dir * stage.clientHeight * 0.88, behavior: 'smooth' }); return; }
    // Com zoom ou ajuste à largura, primeiro rola dentro da página
    const maxY = stage.scrollHeight - stage.clientHeight;
    if (maxY > 4) {
      if (dir > 0 && stage.scrollTop < maxY - 4) { stage.scrollBy({ top: stage.clientHeight * 0.85, behavior: 'smooth' }); return; }
      if (dir < 0 && stage.scrollTop > 4) { stage.scrollBy({ top: -stage.clientHeight * 0.85, behavior: 'smooth' }); return; }
    }
    if (cfg.mode === 'double') {
      const list = spreads();
      const k = spreadOf(pos) + dir;
      if (k >= list.length) { showEnd(true); return; }
      if (k < 0) return;
      pos = list[k][0];
      draw();
      if (dir < 0) stage.scrollTop = stage.scrollHeight;
      return;
    }
    if (pos + dir >= count) { showEnd(true); return; }
    if (pos + dir < 0) return;
    pos += dir;
    draw();
    if (dir < 0) stage.scrollTop = stage.scrollHeight;
  }

  async function setMode(m) {
    cfg.mode = m;
    modeSeg.set(m);
    draw();
    await api.settings.set({ [isPdf ? 'pdfMode' : 'comicMode']: m });
    S.settings[isPdf ? 'pdfMode' : 'comicMode'] = m;
  }

  async function setFit(f) {
    cfg.fit = f;
    cfg.zoom = 1;
    fitSeg.set(f);
    draw();
    await api.settings.set({ [isPdf ? 'pdfFit' : 'comicFit']: f });
    S.settings[isPdf ? 'pdfFit' : 'comicFit'] = f;
  }

  function zoomBy(d) {
    const anchor = stage.scrollTop / Math.max(1, stage.scrollHeight);
    cfg.zoom = Math.max(0.5, Math.min(4, Math.round((cfg.zoom + d) * 100) / 100));
    if (cfg.mode === 'scroll') {
      const keep = pos;
      draw();
      stage.querySelector(`[data-page="${keep}"]`)?.scrollIntoView({ block: 'start' });
    } else {
      draw();
      stage.scrollTop = anchor * stage.scrollHeight;
    }
  }

  /** Muda o zoom mantendo no lugar o ponto da página que está em (x, y) da tela. */
  function zoomAt(z, x, y) {
    const next = Math.max(0.5, Math.min(4, Math.round(z * 100) / 100));
    if (cfg.mode === 'scroll') { zoomBy(next - cfg.zoom); return; }
    const r = stage.getBoundingClientRect();
    const fx = (stage.scrollLeft + x - r.left) / Math.max(1, stage.scrollWidth);
    const fy = (stage.scrollTop + y - r.top) / Math.max(1, stage.scrollHeight);
    cfg.zoom = next;
    draw();
    stage.scrollLeft = fx * stage.scrollWidth - (x - r.left);
    stage.scrollTop = fy * stage.scrollHeight - (y - r.top);
  }

  // ── Miniaturas ──
  let thumbs = null;
  function toggleThumbs() {
    if (thumbs) { thumbs.remove(); thumbs = null; thumbsBtn.classList.remove('on'); return; }
    thumbsBtn.classList.add('on');
    thumbs = h('div.v-thumbs');
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const t = e.target;
        io.unobserve(t);
        const i = Number(t.dataset.page);
        if (src.kind === 'image') t.prepend(h('img', { src: src.url(i), alt: '', loading: 'lazy', decoding: 'async' }));
        else { const c = h('canvas'); t.prepend(c); src.render(i, c, 84).catch(() => {}); }
      }
    }, { root: thumbs, rootMargin: '0px 400px' });
    for (let i = 0; i < count; i++) {
      const t = h('button.v-thumb', { dataset: { page: i }, title: `Página ${i + 1}`, onclick: () => goTo(i) }, h('span', String(i + 1)));
      thumbs.append(t);
      io.observe(t);
    }
    ac.signal.addEventListener('abort', () => io.disconnect());
    shell.bottom.before(thumbs);
    paintThumbs();
  }
  function paintThumbs() {
    if (!thumbs) return;
    thumbs.querySelectorAll('.v-thumb.cur').forEach((t) => t.classList.remove('cur'));
    const t = thumbs.querySelector(`[data-page="${pos}"]`);
    t?.classList.add('cur');
    t?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  // ── Fim da obra ──
  let endShown = false;
  function showEnd(force = false) {
    if ((endShown && !force) || stage.querySelector('.v-end')) return;
    endShown = true;
    if (!force) return; // chegou à última página: só oferece o fim se tentar avançar
    const next = ctx.nextInSeries(work);
    const card = h('div.v-end', h('div.end-card',
      h('div.label', 'Fim'),
      h('div.load-title', displayTitle(work)),
      h('p.muted', 'Leitura concluída e marcada como lida.'),
      next ? h('div.col', { style: { gap: '8px', alignItems: 'center' } }, h('div.label', 'Próxima da série'), h('div.end-next', displayTitle(next), numberLabel(next) ? h('span.faint', ` · ${numberLabel(next)}`) : null),
        next.file ? button('Ler a próxima', { kind: 'primary', iconName: 'book-open', onClick: () => ctx.onNext(next) }) : h('span.badge.warn', 'Ainda chegando ao canal')) : null,
      h('div.row', { style: { justifyContent: 'center' } }, button('Voltar à última página', { kind: 'ghost', size: 'small', onClick: () => card.remove() }), button('Fechar', { size: 'small', onClick: close }))));
    stage.append(card);
  }

  // ── Teclado, mouse ──
  const onKey = (e) => {
    if (e.target.closest?.('input, select, textarea')) return;
    const k = e.key;
    const fwd = cfg.rtl ? 'ArrowLeft' : 'ArrowRight';
    const bwd = cfg.rtl ? 'ArrowRight' : 'ArrowLeft';
    if (k === 'Escape') { if (stage.querySelector('.v-end')) { stage.querySelector('.v-end').remove(); return; } if (document.fullscreenElement) return; close(); return; }
    if (k === fwd || k === 'PageDown' || (k === ' ' && !e.shiftKey)) { e.preventDefault(); turn(1); return; }
    if (k === bwd || k === 'PageUp' || (k === ' ' && e.shiftKey)) { e.preventDefault(); turn(-1); return; }
    if (cfg.mode !== 'scroll' && (k === 'ArrowDown' || k === 'ArrowUp') && stage.scrollHeight <= stage.clientHeight + 4) { e.preventDefault(); turn(k === 'ArrowDown' ? 1 : -1); return; }
    if (k === 'Home') { e.preventDefault(); goTo(0); return; }
    if (k === 'End') { e.preventDefault(); goTo(count - 1); return; }
    if (k === '1') setMode('single');
    else if (k === '2') setMode('double');
    else if (k === '3') setMode('scroll');
    else if (k.toLowerCase() === 'w') setFit('width');
    else if (k.toLowerCase() === 'h') setFit('height');
    else if (k.toLowerCase() === 'p') setFit('page');
    else if (k === '+' || k === '=') zoomBy(0.25);
    else if (k === '-' || k === '_') zoomBy(-0.25);
    else if (k === '0') { cfg.zoom = 1; draw(); }
    else if (k.toLowerCase() === 't') toggleThumbs();
    else if (k.toLowerCase() === 'f') toggleFullscreen(shell.el.closest('.viewer'));
    else return;
    shell.showChrome();
  };
  document.addEventListener('keydown', onKey);
  ac.signal.addEventListener('abort', () => document.removeEventListener('keydown', onKey));

  // Dedo: o toque no meio espera um instante antes de mostrar ou esconder as barras. Se vier o
  // segundo toque (aproximar a página), elas nem se mexem; sem a espera, apareciam e sumiam de
  // relance a cada dois toques. Com o mouse não há dois toques: é na hora
  const DOUBLE_TAP_MS = 300;
  let tapToggle = 0;
  let quietUntil = 0;
  function toggleChromeByTap() {
    if (!shell.fromTouch()) { shell.toggleChrome(); return; }
    if (Date.now() < quietUntil) return;
    clearTimeout(tapToggle);
    tapToggle = setTimeout(() => shell.toggleChrome(), DOUBLE_TAP_MS);
  }
  ac.signal.addEventListener('abort', () => clearTimeout(tapToggle));

  // Clique nas bordas vira a página; arrastar move a página com zoom
  let drag = null;
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button, .v-end')) return;
    drag = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop, moved: false };
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 5) drag.moved = true;
    if (drag.moved && (stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight)) {
      stage.scrollLeft = drag.sl - dx;
      if (cfg.mode !== 'scroll') stage.scrollTop = drag.st - dy;
      stage.classList.add('dragging');
    }
  }, { signal: ac.signal });
  window.addEventListener('mouseup', (e) => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    stage.classList.remove('dragging');
    if (moved || e.target.closest?.('button, .v-end, .v-thumbs')) return;
    // Rolagem contínua: não há bordas para virar a página. Com o dedo, o toque mostra ou esconde
    // as barras (sem isso elas sumiam e não havia como trazê-las de volta); com o mouse elas já
    // aparecem ao mexer nele
    if (cfg.mode === 'scroll') { if (shell.fromTouch()) toggleChromeByTap(); return; }
    const x = e.clientX / window.innerWidth;
    if (x < 0.3) turn(cfg.rtl ? 1 : -1);
    else if (x > 0.7) turn(cfg.rtl ? -1 : 1);
    else toggleChromeByTap();
  }, { signal: ac.signal });
  stage.addEventListener('wheel', (e) => {
    if (e.ctrlKey) { e.preventDefault(); zoomBy(e.deltaY < 0 ? 0.1 : -0.1); return; }
    if (cfg.mode === 'scroll') return;
    // Sem nada para rolar, a roda vira a página
    const maxY = stage.scrollHeight - stage.clientHeight;
    if ((e.deltaY > 0 && stage.scrollTop >= maxY - 2) || (e.deltaY < 0 && stage.scrollTop <= 2)) {
      if (Math.abs(e.deltaY) < 30 || stage._wheelLock) return;
      stage._wheelLock = true;
      setTimeout(() => { stage._wheelLock = false; }, 350);
      turn(e.deltaY > 0 ? 1 : -1);
    }
  }, { passive: false });

  // Tela de toque:
  //  - a página acompanha o dedo e a vizinha entra junto; soltando depois de um pedaço da tela
  //    (ou num gesto rápido) ela vira, senão volta para o lugar
  //  - dois dedos aproximam e afastam no ponto em que estão
  //  - dois toques seguidos no meio aproximam naquele ponto; de novo, voltam ao tamanho normal
  let touch = null;
  let settling = false; // a página está terminando de virar (ou de voltar)
  let lastTap = null;
  const spanOf = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  /** A página (ou o par) vizinha na leitura; null antes da primeira e depois da última. */
  function neighbor(dir) {
    if (cfg.mode === 'double') { const list = spreads(); const k = spreadOf(pos) + dir; return k >= 0 && k < list.length ? list[k] : null; }
    const n = pos + dir;
    return n >= 0 && n < count ? [n] : null;
  }

  /** A vizinha, montada ao lado da página atual (side: 1 entra pela direita, −1 pela esquerda). */
  function ghostRow(list, side) {
    const g = spreadRow(list);
    g.classList.add('v-ghost');
    Object.assign(g.style, { position: 'absolute', top: `${stage.scrollTop}px`, left: `${stage.scrollLeft + side * stage.clientWidth}px`, width: `${stage.clientWidth}px`, height: `${stage.clientHeight}px`, minHeight: '0', margin: '0', overflow: 'hidden' });
    stage.append(g);
    g.querySelectorAll('.v-page-wrap').forEach((w) => w._render?.());
    return g;
  }

  function moveSlide(sl, off) {
    const side = off < 0 ? 1 : -1;
    if (off && side !== sl.side) {
      sl.ghost?.remove();
      sl.side = side;
      sl.dir = (side === 1) === !cfg.rtl ? 1 : -1;
      sl.list = neighbor(sl.dir);
      sl.ghost = sl.list ? ghostRow(sl.list, side) : null;
    }
    // Sem página daquele lado (começo ou fim da obra) o dedo puxa, mas com resistência
    sl.x = sl.ghost ? off : off * 0.3;
    sl.row.style.transform = `translateX(${sl.x}px)`;
    if (sl.ghost) sl.ghost.style.transform = `translateX(${sl.x}px)`;
  }

  /** Soltou: termina de virar (commit) ou devolve a página ao lugar. */
  function settle(sl, commit) {
    settling = true;
    const go = commit && sl.ghost;
    const ms = calm ? 0 : 190;
    for (const el of [sl.row, sl.ghost]) {
      if (!el) continue;
      el.style.transition = `transform ${ms}ms cubic-bezier(.2, .7, .3, 1)`;
      el.style.transform = `translateX(${go ? -sl.side * stage.clientWidth : 0}px)`;
    }
    setTimeout(() => {
      settling = false;
      stage.style.overflow = '';
      if (!stage.contains(sl.row)) return; // a tela foi redesenhada no meio (girou o aparelho)
      if (go) {
        sl.ghost.classList.remove('v-ghost');
        sl.ghost.removeAttribute('style');
        pos = sl.list[0];
        draw(sl.ghost);
        return;
      }
      sl.ghost?.remove();
      sl.row.style.transition = '';
      sl.row.style.transform = '';
      if (commit && sl.dir > 0) showEnd(true); // puxou além da última página
    }, ms + 30);
  }

  stage.addEventListener('touchstart', (e) => {
    if (settling || e.target.closest('button, .v-end')) { touch = null; return; }
    if (e.touches.length === 2) {
      if (touch?.slide) { touch.slide.ghost?.remove(); touch.slide.row.style.transform = ''; stage.style.overflow = ''; }
      const row = stage.firstElementChild;
      const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      if (row) { const r = row.getBoundingClientRect(); row.style.transformOrigin = `${mx - r.left}px ${my - r.top}px`; }
      touch = { pinch: spanOf(e.touches), ratio: 1, mx, my };
    } else if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(), sl: stage.scrollLeft, lastX: e.touches[0].clientX, lastT: e.timeStamp, vx: 0 };
    else touch = null;
  }, { passive: true, signal: ac.signal });
  stage.addEventListener('touchmove', (e) => {
    if (!touch) return;
    if (touch.pinch) {
      if (e.touches.length !== 2) return;
      e.preventDefault();
      touch.ratio = Math.max(0.5 / cfg.zoom, Math.min(4 / cfg.zoom, spanOf(e.touches) / touch.pinch));
      if (stage.firstElementChild) stage.firstElementChild.style.transform = `scale(${touch.ratio})`;
      return;
    }
    if (cfg.mode === 'scroll' || e.touches.length !== 1 || touch.free) return;
    const p = e.touches[0];
    const dx = p.clientX - touch.x;
    const dy = p.clientY - touch.y;
    if (!touch.slide) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      // Gesto para cima ou para baixo: rola a página, como sempre
      if (Math.abs(dx) < Math.abs(dy) * 1.3) { touch.free = true; return; }
      // Página maior que a tela (zoom): o dedo move a página; só vira se ela já estava encostada na borda
      const maxX = stage.scrollWidth - stage.clientWidth;
      if (maxX > 4 && ((dx < 0 && touch.sl < maxX - 4) || (dx > 0 && touch.sl > 4))) { touch.free = true; return; }
      const row = stage.firstElementChild;
      if (!row || stage.querySelector('.v-end')) { touch.free = true; return; }
      stage.style.overflow = 'hidden';
      touch.slide = { row, x0: dx, x: 0, side: 0, dir: 0, list: null, ghost: null };
    }
    if (e.cancelable) e.preventDefault();
    touch.vx = (p.clientX - touch.lastX) / Math.max(1, e.timeStamp - touch.lastT);
    touch.lastX = p.clientX;
    touch.lastT = e.timeStamp;
    moveSlide(touch.slide, dx - touch.slide.x0);
  }, { passive: false, signal: ac.signal });
  const touchEnd = (e) => {
    const t = touch;
    if (!t) return;
    if (t.pinch) {
      if (e.touches.length) return; // ainda há um dedo na tela
      touch = null;
      const row = stage.firstElementChild;
      if (row) { row.style.transform = ''; row.style.transformOrigin = ''; }
      // Perto do tamanho normal, volta para ele (difícil acertar 100% com os dedos)
      const z = Math.abs(cfg.zoom * t.ratio - 1) < 0.08 ? 1 : cfg.zoom * t.ratio;
      if (Math.abs(z - cfg.zoom) > 0.02) zoomAt(z, t.mx, t.my);
      return;
    }
    touch = null;
    if (t.slide) {
      const sl = t.slide;
      const far = Math.abs(sl.x) > stage.clientWidth * (sl.ghost ? 0.22 : 0.07);
      const fast = Math.abs(t.vx) > 0.4 && Math.sign(t.vx) === Math.sign(sl.x) && Math.abs(sl.x) > 20;
      settle(sl, e.type !== 'touchcancel' && (far || fast));
      return;
    }
    if (e.type === 'touchcancel' || t.free) return;
    // Dois toques seguidos no mesmo lugar (as bordas ficam para virar a página depressa)
    const end = e.changedTouches[0];
    if (Date.now() - t.t > 300 || Math.hypot(end.clientX - t.x, end.clientY - t.y) > 12) { lastTap = null; return; }
    const rx = end.clientX / window.innerWidth;
    if (cfg.mode !== 'scroll' && (rx < 0.3 || rx > 0.7)) { lastTap = null; return; }
    if (lastTap && Date.now() - lastTap.t < DOUBLE_TAP_MS && Math.hypot(end.clientX - lastTap.x, end.clientY - lastTap.y) < 40) {
      lastTap = null;
      // Dois toques: as barras ficam como estavam (nem o primeiro nem o segundo toque as mexe)
      clearTimeout(tapToggle);
      quietUntil = Date.now() + 600;
      zoomAt(cfg.zoom > 1.01 ? 1 : 2, end.clientX, end.clientY);
      zoomLabel.textContent = `${Math.round(cfg.zoom * 100)}%`;
    } else lastTap = { t: Date.now(), x: end.clientX, y: end.clientY };
  };
  stage.addEventListener('touchend', touchEnd, { signal: ac.signal });
  stage.addEventListener('touchcancel', touchEnd, { signal: ac.signal });

  let resizeT = null;
  const ro = new ResizeObserver(() => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (cfg.mode === 'scroll') { const keep = pos; draw(); if (keep > 0) stage.querySelector(`[data-page="${keep}"]`)?.scrollIntoView({ block: 'start' }); } else draw(); }, 140); });

  // Primeiro desenho quando a moldura já estiver na tela (precisa do tamanho)
  const origMount = shell.mount;
  shell.mount = () => { origMount(); ro.observe(stage); draw(); if (resume?.page) toast('info', `Continuando da página ${pos + 1}.`, { timeout: 2500 }); };

  return {
    destroy() { ac.abort(); ro.disconnect(); scrollIO?.disconnect(); renderIO?.disconnect(); src.destroy(); },
  };
}

// ── Motor de livros de texto (foliate-js) ────────────────────────────────

const BOOK_THEMES = {
  paper: { bg: '#EFE8D8', fg: '#22201A', link: '#7A3F1F' },
  white: { bg: '#FFFFFF', fg: '#1A1A1A', link: '#1F4E8C' },
  sepia: { bg: '#E9D9B8', fg: '#3B2E1E', link: '#7A3F1F' },
  night: { bg: '#141310', fg: '#D8D0BC', link: '#E3A06E' },
};
const BOOK_FONTS = { serif: '"Newsreader", Georgia, serif', sans: '"Geist", "Segoe UI", sans-serif', mono: '"Geist Mono", monospace', publisher: null };

function bookCss({ bookFont, bookSize, bookTheme, bookSpacing }) {
  const t = BOOK_THEMES[bookTheme] || BOOK_THEMES.paper;
  const font = BOOK_FONTS[bookFont];
  return `
    @namespace epub "http://www.idpf.org/2007/ops";
    html { color-scheme: ${bookTheme === 'night' ? 'dark' : 'light'}; }
    html, body { background: ${t.bg} !important; color: ${t.fg} !important; }
    body { font-size: ${bookSize / (window.alexandriaTextZoom || 1)}px !important; ${font ? `font-family: ${font} !important;` : ''} }
    ${font ? `p, li, blockquote, dd, div, span { font-family: inherit !important; }` : ''}
    p, li, blockquote, dd { line-height: ${bookSpacing} !important; text-align: justify; hyphens: auto; -webkit-hyphens: auto; widows: 2; orphans: 2; }
    a:link, a:visited { color: ${t.link} !important; }
    img, svg { max-width: 100%; height: auto; }
    pre { white-space: pre-wrap !important; }
    ${bookTheme === 'night' ? 'img { filter: brightness(.85); }' : ''}
    aside[epub|type~="footnote"], aside[epub|type~="endnote"], aside[epub|type~="note"], aside[epub|type~="rearnote"] { display: none; }
  `;
}

async function ebookEngine({ work, book, ctx, shell, resume, saveProgress, close }) {
  const { api, S } = ctx;
  await import('./shared/vendor/foliate/view.js');
  const res = await fetch(book.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const file = new File([await res.blob()], `livro.${book.format}`);
  const view = document.createElement('foliate-view');
  view.className = 'v-foliate';
  const stage = shell.stage;
  stage.classList.add('ebook');
  const prefs = { bookFont: S.settings.bookFont, bookSize: S.settings.bookSize, bookTheme: S.settings.bookTheme, bookSpacing: S.settings.bookSpacing, bookLayout: S.settings.bookLayout, bookWidth: S.settings.bookWidth };
  await view.open(file);
  const ac = new AbortController();

  const applyPrefs = () => {
    const t = BOOK_THEMES[prefs.bookTheme] || BOOK_THEMES.paper;
    stage.style.background = t.bg;
    shell.el.dataset.bookTheme = prefs.bookTheme;
    view.renderer.setAttribute('flow', prefs.bookLayout);
    view.renderer.setAttribute('max-inline-size', `${prefs.bookWidth}px`);
    view.renderer.setAttribute('gap', '6%');
    view.renderer.setAttribute('margin', '48px');
    view.renderer.setStyles?.(bookCss(prefs));
  };
  const savePref = async (patch) => {
    Object.assign(prefs, patch);
    applyPrefs();
    const r = await api.settings.set(patch);
    if (r?.settings) Object.assign(S.settings, r.settings);
  };

  // ── Barra de cima ──
  const locLabel = h('span.v-page.mono', '…');
  const tocBtn = button('', { kind: 'ghost', size: 'small', iconName: 'toc', title: 'Sumário', onClick: () => toggleToc() });
  const typeBtn = button('', { kind: 'ghost', size: 'small', iconName: 'type', title: 'Texto e fundo', onClick: () => toggleType() });
  clear(shell.tools,
    tocBtn, typeBtn,
    ctx.download ? button('', { kind: 'ghost', size: 'small', iconName: 'download', title: 'Baixar para o computador', onClick: () => ctx.download(work) }) : null,
    button('', { kind: 'ghost', size: 'small', iconName: 'maximize', title: 'Tela cheia (F)', onClick: () => toggleFullscreen(shell.el.closest('.viewer')) }));
  const slider = h('input.v-slider', { type: 'range', min: 0, max: 1, step: 0.0005, value: 0, 'aria-label': 'Posição no livro' });
  slider.addEventListener('change', () => view.goToFraction(Number(slider.value)));
  const chapter = h('span.v-chapter.ellipsis');
  clear(shell.bottom,
    button('', { kind: 'ghost', size: 'small', iconName: 'chevron-left', title: 'Anterior', onClick: () => view.goLeft() }),
    slider, locLabel,
    button('', { kind: 'ghost', size: 'small', iconName: 'chevron-right', title: 'Próxima', onClick: () => view.goRight() }));
  clear(shell.center, chapter);

  // ── Sumário ──
  const tocEl = () => {
    const items = [];
    const walk = (list, depth) => { for (const it of list || []) { items.push({ ...it, depth }); walk(it.subitems, depth + 1); } };
    walk(view.book.toc, 0);
    return h('div.v-panel', h('div.label', 'Sumário'), items.length ? h('div.toc-list', items.map((it) => h('button.toc-item', { style: { paddingLeft: `${10 + it.depth * 14}px` }, onclick: () => { view.goTo(it.href).catch(() => {}); shell.closeSide(); } }, it.label || 'Sem título')))
      : h('p.small.muted', 'Este livro não tem sumário.'));
  };
  let tocNode = null;
  const toggleToc = () => { tocNode = tocEl(); shell.toggleSide(tocNode); };

  // ── Texto e fundo ──
  const typeEl = () => {
    const sizeLabel = h('span.mono', `${prefs.bookSize}px`);
    const choice = (key, options) => h('div.segmented.dark', options.map(([v, label]) => h(`button${prefs[key] === v ? '.active' : ''}`, { onclick: (e) => { [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('active', b === e.currentTarget)); savePref({ [key]: v }); } }, label)));
    return h('div.v-panel', h('div.label', 'Texto'),
      h('div.row', button('A−', { size: 'small', onClick: () => { savePref({ bookSize: Math.max(12, prefs.bookSize - 1) }); sizeLabel.textContent = `${prefs.bookSize}px`; } }), sizeLabel, button('A+', { size: 'small', onClick: () => { savePref({ bookSize: Math.min(34, prefs.bookSize + 1) }); sizeLabel.textContent = `${prefs.bookSize}px`; } })),
      h('div.label', 'Fonte'), choice('bookFont', [['serif', 'Serifada'], ['sans', 'Sem serifa'], ['publisher', 'Do livro']]),
      h('div.label', 'Fundo'), choice('bookTheme', [['paper', 'Papel'], ['white', 'Branco'], ['sepia', 'Sépia'], ['night', 'Noite']]),
      h('div.label', 'Espaçamento'), choice('bookSpacing', [[1.35, 'Justo'], [1.55, 'Normal'], [1.8, 'Amplo']]),
      // Numa tela mais estreita que a menor largura (celular em pé) as três dariam no mesmo
      ...(stage.clientWidth > 700 ? [h('div.label', 'Largura'), choice('bookWidth', [[600, 'Estreita'], [720, 'Média'], [900, 'Larga']])] : []),
      h('div.label', 'Leitura'), choice('bookLayout', [['paginated', 'Páginas'], ['scrolled', 'Rolagem']]));
  };
  const toggleType = () => shell.toggleSide(typeEl());

  // ── Eventos do livro ──
  const keys = (e) => {
    if (e.target.closest?.('input, select, textarea')) return;
    const k = e.key;
    if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); view.goLeft(); } else if (k === 'ArrowRight' || k === 'PageDown' || k === ' ') { e.preventDefault(); view.goRight(); } else if (k.toLowerCase() === 'f') toggleFullscreen(shell.el.closest('.viewer'));
    else if (k === 'Escape') { if (!shell.side.classList.contains('hidden')) { shell.closeSide(); return; } if (!document.fullscreenElement) close(); } else return;
    shell.showChrome();
  };
  document.addEventListener('keydown', keys);
  ac.signal.addEventListener('abort', () => document.removeEventListener('keydown', keys));
  view.addEventListener('load', (e) => {
    const doc = e.detail.doc;
    doc.addEventListener('keydown', keys);
    doc.addEventListener('mousemove', () => shell.showChrome());
  });
  view.addEventListener('relocate', (e) => {
    const d = e.detail;
    const f = d.fraction || 0;
    slider.value = f;
    locLabel.textContent = `${Math.round(f * 100)}%`;
    chapter.textContent = d.tocItem?.label || '';
    saveProgress({ fraction: f, cfi: d.cfi, label: d.tocItem?.label || '' });
  });
  view.addEventListener('external-link', (e) => { e.preventDefault(); api.openExternal(e.detail.a.href); });

  stage.append(view);
  applyPrefs();
  const origMount = shell.mount;
  shell.mount = async () => {
    origMount();
    try {
      // Sem CFI (progresso salvo só como fração, ex.: vindo de outro aparelho) vai pela fração
      const byFraction = !resume?.cfi && resume?.fraction > 0;
      await view.init({ lastLocation: resume?.cfi || null, showTextStart: !resume?.cfi && !byFraction });
      if (byFraction) await view.goToFraction(resume.fraction);
      if (resume?.cfi || byFraction) toast('info', 'Continuando de onde você parou.', { timeout: 2500 });
    } catch {
      await view.renderer.next?.();
    }
  };

  return { destroy() { ac.abort(); try { view.close?.(); } catch { /* fechando */ } view.remove(); } };
}
