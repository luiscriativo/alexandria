// Visualizar um arquivo a partir de Gerenciar: a mesma tela de leitura (viewer.js, o do app de
// desktop), só para conferir se o arquivo abre — uma obra do acervo (o arquivo principal ou
// outro formato) ou um arquivo que ainda está na entrada. Nada é guardado: nem a página em que
// você parou, nem as preferências mudadas aqui (valem só enquanto esta aba está aberta).
import { openViewer } from './viewer.js';
import { h, toast } from './shared/ui.js';

const q = new URLSearchParams(location.search);
const kind = q.get('kind');
const id = q.get('id');
const format = q.get('format') || '';

async function rpc(channel, ...args) {
  try {
    const res = await fetch(`/api/rpc/${encodeURIComponent(channel)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Alexandria': '1' }, body: JSON.stringify({ args }) });
    if (res.status === 401) { window.location.replace(`/?voltar=${encodeURIComponent(location.pathname + location.search)}`); return new Promise(() => {}); }
    return await res.json();
  } catch {
    return { ok: false, error: 'O servidor não respondeu. Confira se o Alexandria está ligado no Zima e se você está na mesma rede.' };
  }
}

// As preferências de leitura com os valores de fábrica do leitor
const settings = {
  comicMode: 'single', comicFit: 'height', comicDirection: 'auto', comicGap: true,
  pdfMode: 'scroll', pdfFit: 'width',
  bookFont: 'serif', bookSize: 19, bookTheme: 'paper', bookLayout: 'paginated', bookSpacing: 1.55, bookWidth: 720,
};
const S = { settings, progress: {} };

// O que a tela de leitura pede: abrir e fechar vai para o servidor; o progresso não vai para lugar nenhum
const bridge = {
  on: (channel, fn) => window.api.on(channel, fn),
  book: {
    open: () => rpc('preview:open', kind, id, format),
    close: (key) => rpc('preview:close', key),
    cancel: async () => ({ ok: true }),
    assets: () => rpc('reader:book:assets'),
  },
  progress: { update: async () => null },
  settings: { set: async (patch) => { Object.assign(settings, patch); return { ok: true, settings }; } },
};

function fail(text) {
  document.getElementById('app').replaceChildren(h('div.viewer-loading', h('div.load-card', h('div.label', 'Não foi possível abrir'), h('p.err-text', text))));
}

(async () => {
  const r = await rpc('preview:info', kind, id, format);
  if (!r?.ok) { fail(r?.error || 'Esta obra não está mais disponível.'); return; }
  document.title = `${r.title} · visualizar`;
  await openViewer(r.work, {
    api: bridge, S, imageUrl: () => null,
    onProgress: () => {},
    // Aberta por Gerenciar numa aba nova: fechar a leitura fecha a aba (se o navegador não deixar, fica o aviso)
    onClose: () => { window.close(); setTimeout(() => fail('Visualização encerrada. Pode fechar esta aba.'), 300); },
    onNext: () => {},
    nextInSeries: () => null,
    download: () => toast('info', 'Esta aba é só para conferir o arquivo.'),
  });
})().catch((err) => fail(String(err?.message || err)));
