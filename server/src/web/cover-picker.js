// Escolher a capa entre várias imagens: as de dentro do arquivo da obra (EPUB, HQ, PDF…) ou
// as que o Claude achou na internet. O servidor guarda as candidatas num lote temporário
// (/media/escolha/<lote>/<n>.jpg); ao clicar numa, ela vira a capa.
import { h, toast, modal } from './shared/ui.js';

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

/** Mostra as candidatas e devolve o nome da escolhida (ou null). */
export function pickCover({ title, intro, set, items }) {
  return modal({
    title, iconName: 'image', wide: true,
    body: (close) => h('div.col', { style: { gap: '12px' } },
      intro ? h('p.small.muted', intro) : null,
      h('div.pick-grid', items.map((it) => {
        const where = /^https?:/.test(it.source || '') ? hostOf(it.source) : it.source;
        return h('button.pick', { type: 'button', title: [it.label, where, `${it.width} × ${it.height}`].filter(Boolean).join(' · '), onclick: () => close(it.name) },
          h('span.pick-img', h('img', { src: `/media/escolha/${encodeURIComponent(set)}/${encodeURIComponent(it.name)}`, alt: it.label || 'Capa', loading: 'lazy', decoding: 'async' })),
          h('span.pick-cap.ellipsis', it.label || where || 'Imagem'),
          h('span.pick-src.small.faint.ellipsis', [`${it.width}×${it.height}`, where && where !== it.label ? where : ''].filter(Boolean).join(' · ')));
      }))),
    actions: [{ label: 'Cancelar', value: null }],
    dismissValue: null,
  });
}

/**
 * Busca as candidatas (load), mostra a escolha e aplica a escolhida (apply({ kind: 'pick', set, name })).
 * empty: o aviso quando não vem nenhuma imagem.
 */
export async function chooseCover({ load, apply, title, intro, empty }) {
  const r = await load();
  if (r?.canceled) return false;
  if (!r?.ok) { toast('error', r?.error || 'Não foi possível buscar as imagens.'); return false; }
  if (!r.items?.length) { toast('info', empty); return false; }
  const name = await pickCover({ title, intro: typeof intro === 'function' ? intro(r) : intro, set: r.set, items: r.items });
  if (!name) return false;
  const res = await apply({ kind: 'pick', set: r.set, name });
  if (!res?.ok) { toast('error', res?.error || 'Não foi possível usar essa imagem.'); return false; }
  toast('success', 'Capa trocada.');
  return true;
}

/** "Do arquivo": as imagens de dentro do arquivo da obra (vale para obra do acervo e da importação). */
export function fromFileOptions({ load, apply }) {
  return {
    load, apply,
    title: 'Capa de dentro do arquivo',
    intro: 'Imagens encontradas dentro do arquivo: no EPUB, a capa marcada e as primeiras ilustrações; na HQ e no PDF, as primeiras páginas. Clique na que é a capa.',
    empty: 'Não achei dentro do arquivo nenhuma imagem que sirva de capa. Envie uma imagem ou peça ao Claude para procurar.',
  };
}
