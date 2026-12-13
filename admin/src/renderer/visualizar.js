// Visualizar um arquivo no Admin: a mesma tela de leitura do Alexandria (leitor-viewer.js é uma
// cópia de reader/src/renderer/viewer.js, feita pelo scripts/sync-shared.js), numa janela à
// parte, só para conferir se o arquivo abre. Nada é guardado: nem a página em que você parou,
// nem as preferências mudadas aqui (valem só enquanto a janela está aberta).
import { openViewer } from './leitor-viewer.js';
import { h, toast } from './shared/ui.js';

const api = window.api;
const q = new URLSearchParams(location.search);
const kind = q.get('kind');
const id = q.get('id');
const format = q.get('format') || '';

// As preferências de leitura do leitor, com os valores de fábrica dele
const settings = {
  comicMode: 'single', comicFit: 'height', comicDirection: 'auto', comicGap: true,
  pdfMode: 'scroll', pdfFit: 'width',
  bookFont: 'serif', bookSize: 19, bookTheme: 'paper', bookLayout: 'paginated', bookSpacing: 1.55, bookWidth: 720,
};
const S = { settings, progress: {} };

// O que a tela de leitura pede ao app: abrir e fechar a obra vai para o Admin; o progresso não vai para lugar nenhum
const bridge = {
  on: (channel, fn) => api.on(channel, fn),
  book: {
    open: () => api.preview.open(kind, id, format),
    close: (key) => api.preview.close(key),
    cancel: () => api.preview.cancel(kind, id, format),
    assets: () => api.preview.assets(),
  },
  progress: { update: async () => null },
  settings: { set: async (patch) => { Object.assign(settings, patch); return { ok: true, settings }; } },
};

function fail(text) {
  document.getElementById('app').replaceChildren(h('div.viewer-loading', h('div.load-card', h('div.label', 'Não foi possível abrir'), h('p.err-text', text))));
}

(async () => {
  const r = await api.preview.info(kind, id, format);
  if (!r?.ok) { fail(r?.error || 'Esta obra não está mais disponível.'); return; }
  document.title = `${r.title} · visualizar`;
  await openViewer(r.work, {
    api: bridge, S, imageUrl: () => null,
    onProgress: () => {},
    onClose: () => window.close(),
    onNext: () => {},
    nextInSeries: () => null,
    download: () => toast('info', 'Esta janela é só para conferir o arquivo. O original continua onde está.'),
  });
})().catch((err) => fail(String(err?.message || err)));
