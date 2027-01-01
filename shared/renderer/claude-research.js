// Pesquisar com o Claude e trocar a capa: as telas que o leitor (Minhas obras), o Admin e o
// servidor (Acervo) mostram do mesmo jeito.
//
//   createResearch(host)   a faixa "Pesquisar com o Claude", a janela única da pesquisa
//                          (Conferir · Pesquisar · Rever · Pronto) e a janela da capa de uma obra;
//   coverDialog(host, w)   só a janela da capa (serve também para uma obra da importação);
//   coverChoice(host, w)   a escolha da capa em quadros ou miniaturas.
//
// Cada app entrega um "host": como ler as obras, rodar o Claude, mostrar e gravar uma capa.
//
//   host = {
//     works()                 as obras em que a pesquisa vale
//     workById(id), title(w), subtitle(w)
//     coverSrc(w)             endereço da capa atual, ou null
//     originalSrc(w)          endereço da capa que veio do arquivo, se a atual é outra (o leitor)
//     claude()                null (ainda carregando) ou { hidden, usable, setup, batch, batchMax, model, last, pendingIds }
//                             setup: o que mostrar na faixa quando não dá para usar (texto e botões)
//     saveModel(m), saveBatch(n)   gravam a escolha; devolvem false se não deu
//     run(ids | null)         pesquisa; devolve { canceled } | { error } | { empty } | { last, covers }
//     stop()
//     undo(id)                { error } | { last, kept }
//     covers(ids | null)      as capas guardadas: [{ id, title, set, items }]
//     dropCover(id, name)     exclui uma imagem guardada; { error } se não deu
//     coversDone(ids)         a escolha foi feita para estas obras
//     findCover(w)            só a capa: { canceled } | { error } | { set, items, summary }
//     insideCovers(w)         (opcional) as imagens de dentro do arquivo: { canceled } | { error } | { set, items }
//     canRemoveCover          (opcional) dá para deixar a obra sem capa
//     canAskCover()           o Claude pode procurar a capa agora?
//     itemSrc(set, item)      endereço para mostrar uma imagem achada ou de dentro do arquivo
//     pickImage()             escolher uma imagem do computador: { url, name, ref, release() } | null
//     dropImage(file)         o mesmo, para uma imagem arrastada
//     applyCover(w, choice)   grava a capa; choice: { kind: 'found' | 'inside', set, item } | { kind: 'file', ref, url, name }
//                             | { kind: 'original' } | { kind: 'remove' }. Devolve { ok, work } | { ok: false, error } | { canceled }
//     unmark(ids)             as obras pesquisadas deixam de estar marcadas
//     repaint()               redesenha a tela onde a faixa está
//     where                   onde a faixa fica ("Minha estante › Minhas obras", "Acervo")
//   }
import { h, icon, button, busyButton, toast, modal } from './ui.js';
import { plural } from './format.js';
import { reportLine, modelSelect, reportCost, fieldLabel, fieldValue, confidenceBadge } from './review-report.js';

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const STEPS = ['Conferir', 'Pesquisar', 'Rever'];
// O modelo aparece pelo nome, com o que muda na prática ao lado
const MODEL_NAMES = { '': 'Padrão do Claude Code', sonnet: 'Sonnet · equilibrado (recomendado)', opus: 'Opus · o mais capaz (gasta mais do plano)', haiku: 'Haiku · o mais rápido (gasta menos)' };

/** "8 fichas atualizadas · 3 obras com capa para escolher" */
const researchLine = (last, covers) => [
  last.applied ? plural(last.applied, 'ficha atualizada', 'fichas atualizadas') : 'nenhuma ficha mudou',
  covers.length ? plural(covers.length, 'obra com capa para escolher', 'obras com capa para escolher') : '',
].filter(Boolean).join(' · ');

/** O aviso que cobre a tela enquanto uma capa é enviada (não fecha com um toque fora). */
function coverProgress() {
  const text = h('div', { style: { fontWeight: 600 } });
  const sub = h('div.small.faint.ellipsis');
  const backdrop = h('div.modal-backdrop', h('div.modal', { role: 'alertdialog', 'aria-busy': 'true', 'aria-live': 'polite' },
    h('div.body', h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)), h('div.progress.signal.indeterminate', h('div')))));
  return {
    show(message, detail = '') { text.textContent = message; sub.textContent = detail; if (!backdrop.isConnected) document.body.append(backdrop); },
    hide() { backdrop.remove(); },
  };
}

/**
 * A escolha da capa de uma obra, igual em todo lugar em que aparece (a janela "Trocar capa" e
 * cada linha da revisão de uma pesquisa): a capa atual, já marcada; a que veio do arquivo; as que
 * o Claude achou; e uma imagem do computador (pelo quadro "Do computador" ou arrastando).
 * Nada muda na obra aqui: value() diz o que a pessoa escolheu.
 *   found: { set, items }   as imagens que o Claude achou
 *   big: quadros grandes (a janela da capa); sem ele, miniaturas (a linha de uma obra)
 *   full: oferecer também a capa do arquivo e (onde der) "Sem capa"
 *   extra: quadros a mais no fim (ex.: "Procurar com o Claude")
 *   onDrop(item): excluir uma imagem achada das guardadas (devolve false se não deu)
 */
export function coverChoice(host, w, { found = null, big = false, full = false, extra = [], onChange = () => {}, onDrop = null } = {}) {
  let foundSet = found?.set || null;
  let items = (found?.items || []).slice();
  let inside = null;  // { set, items }: as imagens de dentro do arquivo, depois de pedidas
  let file = null;    // { url, name, ref, release }: a imagem do computador
  let all = big;      // nas miniaturas, só as 4 primeiras achadas até pedir para ver todas
  const cur = host.coverSrc(w);
  let chosen = !cur && items.length ? `found:${items[0].name}` : 'current';
  const grid = h(`div.pick-grid${big ? '' : '.thumbs'}`, { role: 'group', 'aria-label': `Capa de ${host.title(w)}` });
  const image = (src, alt) => h('img', { src, alt, loading: 'lazy', decoding: 'async', draggable: false });
  const tile = (key, { img, cap, src, tip, drop }) => {
    const b = h(`button.pick${chosen === key ? '.chosen' : ''}`, { type: 'button', title: tip, 'aria-pressed': String(chosen === key), dataset: { key }, onclick: () => { chosen = key; paint(); onChange(); } },
      h('span.pick-img', img, h('span.pick-mark', icon('check'))),
      h('span.pick-cap.ellipsis', cap),
      big && src ? h('span.pick-src.small.faint.ellipsis', src) : null);
    if (!drop) return b;
    return h('div.pick-wrap', b, h('button.pick-x', { type: 'button', title: 'Excluir esta imagem das guardadas', 'aria-label': `Excluir das guardadas a imagem de ${cap}`, onclick: drop }, icon('x')));
  };
  const add = (key, mark, cap, src, tip, onclick) => h('button.pick.add', { type: 'button', title: tip, dataset: { key }, onclick },
    h('span.pick-img', typeof mark === 'string' ? icon(mark) : mark), h('span.pick-cap', cap), big && src ? h('span.pick-src.small.faint', src) : null);
  const setFile = (f) => {
    if (!f) return;
    file?.release?.();
    file = f;
    chosen = 'file';
    paint();
    onChange();
  };
  let loadingInside = false;
  const loadInside = async (btn) => {
    if (loadingInside) return;
    loadingInside = true;
    btn.disabled = true;
    try {
      const r = await host.insideCovers(w);
      if (r?.canceled) return;
      if (r?.error || !r?.items) { toast('error', r?.error || 'Não foi possível abrir as imagens do arquivo.'); return; }
      if (!r.items.length) { toast('info', 'Não achei dentro do arquivo nenhuma imagem que sirva de capa. Envie uma imagem do computador ou peça ao Claude para procurar.'); return; }
      inside = { set: r.set, items: r.items };
      paint();
    } finally {
      loadingInside = false;
      btn.disabled = false;
    }
  };
  const paint = () => {
    const focused = grid.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const kids = [tile('current', {
      img: cur ? image(cur, 'Capa atual') : h('span.small.faint', 'Sem capa'),
      cap: big ? (cur ? 'Capa atual' : 'Sem capa') : cur ? 'atual' : 'sem capa', src: 'fica como está',
      tip: cur ? 'Manter a capa que a obra já tem' : 'Deixar a obra sem capa',
    })];
    const original = full ? host.originalSrc?.(w) : null;
    if (original) kids.push(tile('original', { img: image(original, 'Capa que veio do arquivo'), cap: 'Do arquivo', src: 'veio com a obra', tip: 'Voltar à capa que veio do arquivo. A capa de agora sai da sua estante.' }));
    for (const it of inside?.items || []) {
      kids.push(tile(`inside:${it.name}`, { img: image(host.itemSrc(inside.set, it), it.label || 'Imagem do arquivo'), cap: it.label || 'Do arquivo', src: 'de dentro do arquivo', tip: [it.label, `${it.width} × ${it.height}`, 'de dentro do arquivo'].filter(Boolean).join(' · ') }));
    }
    const shown = all ? items : items.slice(0, 4);
    for (const it of shown) {
      const where = it.label || hostOf(it.source) || 'Imagem';
      kids.push(tile(`found:${it.name}`, {
        img: image(it.url || host.itemSrc(foundSet, it), `Capa achada em ${where}`), cap: where, src: 'achada pelo Claude',
        tip: [where, hostOf(it.source), `${it.width} × ${it.height}`, 'achada pelo Claude'].filter((x, i, a) => x && a.indexOf(x) === i).join(' · '),
        drop: onDrop ? async (e) => {
          e.stopPropagation();
          if ((await onDrop(it)) === false) return;
          items = items.filter((x) => x !== it);
          if (chosen === `found:${it.name}`) chosen = 'current';
          paint();
          onChange();
        } : null,
      }));
    }
    if (items.length > shown.length) kids.push(add('more', h('b', `+${items.length - shown.length}`), 'ver todas', '', 'Mostrar todas as imagens que o Claude achou', () => { all = true; paint(); }));
    if (file) kids.push(tile('file', { img: image(file.url, 'Imagem do computador'), cap: big ? 'Do computador' : 'do PC', src: file.name, tip: file.name }));
    kids.push(add('upload', 'upload', big ? (file ? 'Outra do computador' : 'Do computador') : file ? 'outra' : 'do PC', 'ou arraste para cá', 'Escolher uma imagem deste computador para ser a capa (ou arrastar uma para cá)',
      async () => setFile(await host.pickImage())));
    if (full && host.insideCovers && !inside) kids.push(add('inside', 'file', 'Do arquivo', 'imagens de dentro dele', 'Escolher entre as imagens de dentro do arquivo (capa do EPUB, primeiras páginas da HQ ou do PDF)', (e) => loadInside(e.currentTarget)));
    if (full && host.canRemoveCover && cur) kids.push(tile('remove', { img: h('span.small.faint', 'Sem capa'), cap: 'Sem capa', src: 'tirar a capa', tip: 'Deixar a obra sem capa' }));
    grid.replaceChildren(...kids, ...extra.filter(Boolean));
    if (focused) grid.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  };
  // Arrastar uma imagem para cima das capas vale como "Do computador"
  grid.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  grid.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
    if (f) setFile(await host.dropImage(f)); else toast('info', 'Solte uma imagem (JPG, PNG, WebP…) para usar como capa.');
  });
  paint();
  return {
    el: grid,
    /** null: fica como está. Senão { kind: 'original' | 'remove' } | { kind: 'found' | 'inside', set, item } | { kind: 'file', ref, url, name }. */
    value() {
      if (chosen === 'original' || chosen === 'remove') return { kind: chosen };
      if (chosen === 'file') return file ? { kind: 'file', ref: file.ref, url: file.url, name: file.name } : null;
      const got = items.find((x) => `found:${x.name}` === chosen);
      if (got) return { kind: 'found', set: foundSet, item: got };
      const own = inside?.items.find((x) => `inside:${x.name}` === chosen);
      return own ? { kind: 'inside', set: inside.set, item: own } : null;
    },
    /** Chegaram outras imagens achadas (o Claude procurou de novo). */
    setFound(next) {
      foundSet = next?.set || null;
      items = (next?.items || []).slice();
      if (chosen.startsWith('found:') && !items.some((x) => `found:${x.name}` === chosen)) chosen = 'current';
      if (!cur && items.length && chosen === 'current') chosen = `found:${items[0].name}`;
      paint();
      onChange();
    },
    /** A imagem do computador não é mais necessária (já foi enviada, ou a pessoa desistiu). */
    dispose() { file?.release?.(); file = null; },
  };
}

/**
 * A janela da capa de uma obra: todas as origens lado a lado (a atual, a do arquivo, as que o
 * Claude achou e ainda esperam, uma do computador) e, onde o Claude pode ser usado, "Procurar com
 * o Claude" para ele achar só a capa. onChanged(obra): a capa mudou. o.busyOpen(): há um aviso
 * de espera do Claude na tela (o Esc não fecha esta janela por baixo dele).
 */
export async function coverDialog(host, w, { onChanged, onPending = () => {}, busyOpen = () => false } = {}) {
  const canAsk = !!host.findCover && !!host.canAskCover?.();
  const group = host.covers ? (await host.covers([w.id]))?.[0] || null : null;
  const hadFound = !!group?.items.length;
  let asked = false;
  const cur = host.coverSrc(w);
  const use = button('Usar esta capa', { kind: 'primary', iconName: 'check' });
  const hint = h('span.small.muted.grow');
  const note = h('p.small.muted');
  const paint = () => {
    const v = choice.value();
    use.disabled = !v;
    hint.textContent = !v ? 'A capa atual está marcada. Clique em outra para trocar.' : v.kind === 'original' ? 'A capa de agora sai da sua estante.' : v.kind === 'remove' ? 'A obra fica sem capa.' : cur && host.originalSrc ? 'A capa que veio do arquivo continua guardada.' : '';
  };
  let asking = false;
  const askTile = canAsk ? h('button.pick.add', { type: 'button', dataset: { key: 'ask' }, title: 'O Claude procura a capa desta edição na internet e você escolhe. Leva até um minuto e gasta do seu plano do Claude.', onclick: async () => {
    if (asking) return;
    asking = true;
    askTile.disabled = true;
    try {
      const r = await host.findCover(w);
      if (!r || r.canceled) return;
      if (r.error) { toast('error', r.error); return; }
      asked = true;
      onPending();
      choice.setFound({ set: r.set, items: r.items || [] });
      note.textContent = r.summary || '';
    } finally {
      asking = false;
      askTile.disabled = false;
    }
  } }, h('span.pick-img', icon('sparkles')), h('span.pick-cap', 'Procurar com o Claude'), h('span.pick-src.small.faint', 'leva até 1 minuto')) : null;
  const choice = coverChoice(host, w, {
    found: group, big: true, full: true, extra: [askTile], onChange: paint,
    onDrop: host.dropCover ? async (item) => { const r = await host.dropCover(w.id, item.name); if (r?.error) { toast('error', r.error); return false; } onPending(); return true; } : null,
  });
  let closeIt = () => {};
  // Esta janela pode abrir por cima de outra (a ficha): o Esc fecha só ela
  const onEsc = (e) => { if (e.key === 'Escape' && !busyOpen()) { e.stopPropagation(); closeIt(null); } };
  window.addEventListener('keydown', onEsc, true);
  const v = await modal({
    title: `Capa · ${host.title(w)}`, iconName: 'image', wide: true, dismissValue: null,
    body: (close) => {
      closeIt = close;
      use.addEventListener('click', () => { const picked = choice.value(); if (picked) close(picked); });
      paint();
      return h('div.col', { style: { gap: '14px' } },
        h('p.small.muted', 'Clique na imagem que você quer usar como capa.', hadFound ? ' As que o Claude achou ficam guardadas até você escolher; o × exclui a que não servir.' : ''),
        choice.el, note,
        h('div.row.wrap', { style: { gap: '8px' } }, hint, button('Cancelar', { onClick: () => close(null) }), use));
    },
  });
  window.removeEventListener('keydown', onEsc, true);
  if (!v) { choice.dispose(); return false; }
  const progress = coverProgress();
  try {
    progress.show(v.kind === 'original' ? 'Voltando à capa que veio do arquivo…' : v.kind === 'remove' ? 'Tirando a capa…' : 'Enviando a capa…', v.kind === 'file' ? v.name : host.title(w));
    let r;
    try { r = await host.applyCover(w, v); } catch (err) { r = { ok: false, error: err?.message }; }
    if (r?.canceled) return false;
    if (!r?.ok) { toast('error', r?.error || 'Não foi possível trocar a capa.'); return false; }
    // A escolha foi feita: as imagens achadas para esta obra não precisam mais ficar guardadas
    if ((hadFound || asked) && host.coversDone) { await host.coversDone([w.id]); onPending(); }
    toast('success', v.kind === 'original' ? 'A obra voltou à capa que veio do arquivo.' : v.kind === 'remove' ? 'A obra ficou sem capa.' : !cur ? 'Capa colocada.' : host.originalSrc ? 'Capa trocada. A que veio do arquivo continua guardada: para voltar a ela, use "Trocar capa".' : 'Capa trocada.');
    onChanged?.(r.work || null);
    return true;
  } finally {
    progress.hide();
    choice.dispose();
  }
}

/**
 * A pesquisa com o Claude de uma tela: a faixa, a janela única e a janela da capa.
 * Devolve { panel, picked, start, resume, openLast, busy, coverDialog, selectionNote, hidden }.
 */
export function createResearch(host) {
  let cw = null;              // a janela aberta (ou recolhida) enquanto a pesquisa não foi revista
  let closeLaterToast = null; // o aviso de "ficam guardadas": some quando a janela abre de novo, para não cobrir o rodapé dela
  let lastBusy = null;        // o que o Claude está fazendo agora
  let cover = null;           // o aviso de espera ao procurar só a capa
  let paintAction = () => {};
  const where = host.where || 'Acervo';
  const repaint = () => host.repaint();

  // ── A janela ───────────────────────────────────────────────────────────

  /** Cria a janela (vazia). show() troca o miolo sem fechar; hide()/restore() recolhem e trazem de volta. */
  function openWindow() {
    closeLaterToast?.();
    closeLaterToast = null;
    const title = h('h2.grow');
    const x = button('', { kind: 'ghost', size: 'small', iconName: 'x', title: 'Fechar', onClick: () => win.onDismiss?.() });
    const steps = h('div.wiz-steps');
    const body = h('div.body');
    const foot = h('footer');
    const box = h('div.modal.wide.wiz', { role: 'dialog', 'aria-modal': 'true' }, h('header', icon('sparkles'), title, x), steps, body, foot);
    const backdrop = h('div.modal-backdrop', { onmousedown: (e) => { if (e.target === backdrop) win.onDismiss?.(); } }, box);
    const onKey = (e) => { if (e.key === 'Escape' && !win.hidden) { e.stopPropagation(); win.onDismiss?.(); } };
    const win = {
      hidden: false, running: false, ready: false, result: null, busyText: null, busySub: null, onDismiss: null, closeToast: null,
      /** heading: o título; step: 0 a 2, ou 3 quando tudo foi feito; onDismiss: o que o X, o Esc e o clique fora fazem (null: nada). */
      show({ heading, step, content, actions = [], onDismiss = null }) {
        title.textContent = heading;
        steps.setAttribute('aria-label', step < STEPS.length ? `Passo ${step + 1} de ${STEPS.length}: ${STEPS[step]}` : 'Todos os passos feitos');
        steps.replaceChildren(...STEPS.flatMap((name, i) => [
          i ? h('span.wiz-line') : null,
          h(`span.wiz-step${i < step ? '.done' : i === step ? '.on' : ''}`, i === step ? { 'aria-current': 'step' } : {}, h('i', i < step ? icon('check') : String(i + 1)), name),
        ]).filter(Boolean));
        body.replaceChildren(...[content].flat().filter(Boolean));
        body.scrollTop = 0;
        foot.replaceChildren(...actions.filter(Boolean));
        foot.style.display = actions.filter(Boolean).length ? '' : 'none';
        win.onDismiss = onDismiss;
        x.style.display = onDismiss ? '' : 'none';
      },
      hide() { win.hidden = true; backdrop.remove(); },
      restore() { win.hidden = false; if (!backdrop.isConnected) document.body.append(backdrop); },
      close() {
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        if (cw === win) cw = null;
        repaint();
      },
    };
    document.addEventListener('keydown', onKey, true);
    document.body.append(backdrop);
    return win;
  }

  /** Traz de volta a janela recolhida; se a pesquisa terminou nesse meio tempo, já no passo Rever. */
  function resume() {
    if (!cw) return;
    cw.closeToast?.(); // o aviso "O Claude terminou" já fez o seu papel
    cw.closeToast = null;
    cw.restore();
    if (cw.ready) { cw.ready = false; review(cw.result); }
    repaint();
  }

  /**
   * Abre a janela da pesquisa. Com obras marcadas (ids), pesquisa essas; sem, as próximas ainda
   * não pesquisadas (a pessoa diz quantas). Com uma pesquisa em andamento ou esperando a revisão,
   * só traz a janela de volta.
   */
  function start(ids = null) {
    if (cw) { resume(); return; }
    const c = host.claude();
    if (!c?.usable) return;
    const works = host.works();
    cw = openWindow();
    const win = cw;
    const picked = ids ? ids.map((id) => host.workById(id)).filter(Boolean) : null;
    const left = works.filter((w) => !w.claudeReview).length;
    const max = Math.min(c.batchMax || 50, left || 1);
    const first = Math.min(c.batch || 10, max);
    const many = h('input.input', { type: 'number', min: 1, max, step: 1, value: first, 'aria-label': 'Quantas fichas pesquisar agora', style: { width: '72px' } });
    const model = modelSelect({ value: c.model || '', labels: MODEL_NAMES, onChange: (m) => host.saveModel(m) });
    model.style.minWidth = 'min(340px, 100%)'; // o nome inteiro do modelo, sem cortar
    const amount = () => Math.round(Number(many.value));
    const valid = () => !!picked || (Number.isFinite(amount()) && amount() >= 1 && amount() <= max);
    const count = () => (picked ? picked.length : amount());
    const heading = () => (valid() ? `Pesquisar ${count() === 1 ? '1 obra' : `${count()} obras`} com o Claude` : 'Pesquisar com o Claude');
    const hint = h('span.small.faint');
    const go = button('Pesquisar', { kind: 'primary', iconName: 'sparkles', onClick: async () => {
      if (!valid()) return;
      if (!picked && amount() !== (c.batch || 10) && (await host.saveBatch(amount())) === false) return;
      search(picked ? picked.map((w) => w.id) : null, heading());
    } });
    const paint = () => {
      go.disabled = !valid();
      go.lastChild.textContent = valid() ? `Pesquisar ${count() === 1 ? '1 obra' : `${count()} obras`}` : 'Pesquisar';
      hint.textContent = valid() ? `de ${left} ainda não pesquisadas, começando pelas que têm menos dados` : `Escolha de 1 a ${max}.`;
    };
    many.addEventListener('input', paint);
    paint();
    win.show({
      heading: picked ? heading() : 'Pesquisar com o Claude', step: 0, onDismiss: () => win.close(),
      content: [
        h('p.small.muted', 'O Claude é uma inteligência artificial. Ele pesquisa cada obra na internet, preenche a ficha (autores, editora, ano, gênero e sinopse) e procura a capa. O que você escreveu à mão fica como está, e nenhuma capa muda sem você escolher.'),
        picked
          ? h('div.col', { style: { gap: '4px' } }, h('span.label', picked.length === 1 ? 'Vai pesquisar' : `Vai pesquisar estas ${picked.length}`),
            h('div.small', picked.slice(0, 8).map((w) => h('div.ellipsis', host.title(w))), picked.length > 8 ? h('div.faint', `e mais ${picked.length - 8}`) : null))
          : h('div.row.wrap', { style: { gap: '10px' } }, h('span.label', 'Quantas fichas agora'), many, hint),
        h('div.row.wrap', { style: { gap: '10px' } }, h('span.label', 'Modelo'), model),
        h('p.small.faint', 'Pode levar alguns minutos e gasta do seu plano do Claude. No fim, você revê o que mudou em cada ficha e escolhe as capas.'),
      ],
      actions: [button('Cancelar', { onClick: () => win.close() }), go],
    });
    go.focus();
  }

  /** Passo 2: o Claude pesquisa. A janela fica aberta com o andamento, ou recolhida na faixa. */
  async function search(ids, heading) {
    const win = cw;
    const text = h('div', { style: { fontWeight: 600 } }, 'O Claude está pesquisando…');
    const sub = h('div.small.faint');
    Object.assign(win, { running: true, busyText: text, busySub: sub });
    lastBusy = null;
    win.show({
      heading, step: 1,
      content: h('div.wiz-busy', { 'aria-live': 'polite' },
        h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)),
        h('div.progress.signal.indeterminate', h('div')),
        h('p.small.faint', 'O Claude está procurando na internet: vai preencher as fichas e procurar as capas. Pode levar alguns minutos. Só os nomes dos arquivos e os dados já conhecidos vão para ele.')),
      actions: [
        button('Continuar usando o app', { iconName: 'minimize', title: `Recolhe esta janela: a pesquisa segue, e você acompanha (e para, se quiser) em ${where}`, onClick: () => {
          win.hide();
          repaint();
          toast('info', `O Claude continua pesquisando. O andamento fica em ${where}, e aviso aqui quando terminar.`);
        } }),
        button('Parar', { iconName: 'x', onClick: () => host.stop() }),
      ],
    });
    let r;
    try { r = await host.run(ids); } catch (err) { r = { error: err?.message || 'A pesquisa não pôde ser feita.' }; }
    Object.assign(win, { running: false, busyText: null, busySub: null });
    if (!r || r.canceled || r.error || r.empty) {
      toast(r?.error ? 'error' : 'info', r?.error || (r?.empty ? 'Não há obras para pesquisar.' : 'Pesquisa parada. Nada foi gravado.'));
      win.close();
      return;
    }
    host.unmark?.(ids || r.last.items.map((it) => it.id));
    win.result = { last: r.last, covers: r.covers || [], heading };
    if (win.hidden) {
      win.ready = true;
      repaint();
      win.closeToast = toast('success', `O Claude terminou: ${researchLine(r.last, r.covers || [])}.`, { action: { label: 'Rever', run: resume }, timeout: 15000 });
    } else {
      review(win.result);
      repaint();
    }
  }

  /** A última pesquisa de novo, no passo Rever: o que mudou em cada ficha e todas as capas que ficaram guardadas. */
  async function openLast() {
    if (cw) { resume(); return; }
    const last = host.claude()?.last;
    if (!last) return;
    const covers = (await host.covers(null)) || [];
    if (cw) { resume(); return; }
    cw = openWindow();
    review({ last, covers, heading: 'Última pesquisa com o Claude', older: true });
  }

  /**
   * Passo 3: rever. Uma obra por linha, com a capa (a atual, as achadas e uma do computador) ao lado
   * do que mudou na ficha. As fichas já estão gravadas (cada uma pode ser desfeita); as capas só
   * mudam ao concluir. "Decidir depois" fecha sem perder as capas achadas.
   */
  function review({ last: report, covers, heading, older = false }) {
    const win = cw;
    let last = report;
    const found = new Map(covers.map((c) => [c.id, c]));
    const row = (it) => ({ it, w: host.workById(it.id), set: found.get(it.id)?.set || null, found: found.get(it.id)?.items || [], open: false, more: false, kept: [], choice: null, el: h('div') });
    const rows = last.items.map(row);
    // Capas guardadas de pesquisas anteriores (a ficha delas não é desta pesquisa): entram no fim, só para escolher a capa
    if (older) for (const c of covers) if (!rows.some((r) => r.it.id === c.id)) rows.push(row({ id: c.id, title: c.title, confidence: '', note: '', fields: [], changes: [], older: true }));
    const changed = (r) => r.it.fields.length > 0 && !r.it.undone;
    const group = (r) => (r.found.length ? 'cover' : r.it.fields.length ? 'ficha' : 'same');
    let filter = 'all';

    const info = h('span.small.muted', { style: { marginRight: 'auto' } });
    const later = button('Decidir depois', { title: `Fecha sem mexer nas capas. As que o Claude achou ficam guardadas: para escolher depois, use "Última pesquisa" em ${where}.`, onClick: () => leave() });
    const go = button('Concluir', { kind: 'primary', iconName: 'check', onClick: () => conclude() });
    const paintFoot = () => {
      const picks = rows.filter((r) => r.choice?.value()).length;
      const fichas = rows.filter(changed).length;
      const waiting = rows.some((r) => r.found.length);
      info.textContent = [fichas ? `${plural(fichas, 'ficha atualizada', 'fichas atualizadas')} (já ${fichas === 1 ? 'gravada' : 'gravadas'})` : 'Nenhuma ficha mudou', picks ? plural(picks, 'capa vai mudar', 'capas vão mudar') : waiting ? 'nenhuma capa escolhida' : ''].filter(Boolean).join(' · ');
      go.lastChild.textContent = picks ? `Trocar ${plural(picks, 'capa', 'capas')} e concluir` : 'Concluir';
      go.title = waiting ? 'As capas achadas que você não escolher deixam de ficar guardadas' : '';
      later.style.display = waiting ? '' : 'none';
    };

    const makeChoice = (r) => coverChoice(host, r.w, {
      found: { set: r.set, items: r.found }, onChange: paintFoot,
      onDrop: async (item) => {
        const d = await host.dropCover(r.w.id, item.name);
        if (d?.error) { toast('error', d.error); return false; }
        r.found = r.found.filter((x) => x.name !== item.name);
        // Uma obra que só estava aqui pelas capas guardadas sai da lista quando a última é excluída
        if (r.it.older && !r.found.length) rows.splice(rows.indexOf(r), 1);
        setTimeout(() => { paintRow(r); paintSeg(); paintList(); paintFoot(); }, 0);
        return true;
      },
    });
    const undo = async (r) => {
      const res = await host.undo(r.it.id);
      if (!res || res.error) { toast('error', res?.error || 'Não foi possível desfazer.'); return; }
      last = res.last || last;
      r.it = last.items.find((x) => x.id === r.it.id) || { ...r.it, undone: true, canUndo: false };
      r.kept = res.kept || [];
      r.w = host.workById(r.it.id) || r.w;
      paintRow(r);
      paintFoot();
      setTimeout(() => { r.w = host.workById(r.it.id) || r.w; paintRow(r); }, 250); // a ficha de volta chega logo depois
    };
    const fichaBody = (r) => {
      const it = r.it;
      const p = (cls, ...kids) => h(cls, { style: { marginTop: '6px' } }, ...kids);
      if (it.undone) return p('p.small.muted', 'Desfeito: a ficha voltou ao que era antes da pesquisa.', r.kept.length ? ` Ficou como você deixou depois: ${r.kept.map(fieldLabel).join(', ')}.` : '');
      if (it.older) return p('p.small.faint', 'As capas desta obra ficaram guardadas de uma pesquisa anterior.');
      if (!it.fields.length) return p('p.small.faint', 'O Claude não achou nada melhor do que já estava.');
      const all = it.changes?.length ? it.changes : it.fields.map((f) => ({ field: f, now: '', next: '' }));
      const shown = r.more ? all : all.slice(0, 3);
      return [
        h('div.rev-changes', shown.flatMap((c) => [h('span.label', fieldLabel(c.field)), h('span', c.now ? h('s', fieldValue(c.field, c.now)) : null, fieldValue(c.field, c.next) || (it.changes?.length ? '—' : 'mudou'))])),
        all.length > shown.length ? h('button.link-btn', { type: 'button', style: { marginTop: '4px' }, onclick: () => { r.more = true; paintRow(r); } }, `+${plural(all.length - shown.length, 'campo', 'campos')}: ${all.slice(3).map((c) => fieldLabel(c.field)).join(', ')}`) : null,
      ];
    };
    function paintRow(r) {
      const it = r.it;
      const title = it.title || '—';
      const undoBtn = it.canUndo && !it.undone && r.w ? busyButton('Desfazer', { size: 'small', kind: 'ghost', iconName: 'undo', busyLabel: 'Desfazendo…', title: 'Devolve a ficha ao que era antes desta pesquisa. O que você mudou depois fica como está.' }, () => undo(r)) : null;
      const badge = changed(r) ? confidenceBadge(it.confidence) : null;
      if (!r.open) {
        const what = it.undone ? 'Ficha desfeita' : it.fields.length ? `Ficha: ${it.fields.map(fieldLabel).join(', ')}` : 'Ficha sem mudança';
        r.el.className = 'rev-row flat';
        r.el.replaceChildren(...[
          h('b.ellipsis', { style: { maxWidth: '300px' } }, title),
          h('span.small.muted.grow.ellipsis', `${what} · nenhuma capa achada`),
          badge,
          r.w ? button('Ver', { size: 'small', kind: 'ghost', iconName: 'chevron-down', title: 'Ver o que mudou na ficha e trocar a capa por uma imagem do computador', onClick: () => { r.open = true; r.choice = r.choice || makeChoice(r); paintRow(r); } }) : null,
          undoBtn,
        ].filter(Boolean));
        return;
      }
      r.el.className = 'rev-row';
      r.el.replaceChildren(...[
        h('div.row', { style: { gap: '8px' } }, h('b.ellipsis', title), r.w ? h('span.small.faint.ellipsis', host.subtitle(host.workById(it.id) || r.w)) : null, h('span.spacer'), badge, undoBtn),
        it.note ? h('div.small.muted', it.note) : null,
        h('div.rev-cols',
          h('div', h('span.label', r.found.length ? `Capa · ${plural(r.found.length, 'achada', 'achadas')}` : 'Capa'), r.choice ? r.choice.el : h('p.small.faint', 'Esta obra não existe mais.')),
          h('div', h('span.label', it.older ? 'Ficha' : it.undone ? 'Ficha · desfeita' : it.fields.length ? `Ficha · ${plural(it.fields.length, 'campo mudou', 'campos mudaram')}` : 'Ficha · sem mudança'), fichaBody(r))),
      ].filter(Boolean));
    }

    const seg = h('div.segmented', { role: 'tablist', 'aria-label': 'Quais obras mostrar' });
    const list = h('div.rev-list');
    const by = (g) => rows.filter((r) => group(r) === g);
    function paintSeg() {
      const opts = [['all', `Todas (${rows.length})`], ['cover', `Capa para escolher (${by('cover').length})`], ['ficha', `Só ficha (${by('ficha').length})`], ['same', `Sem mudança (${by('same').length})`]]
        .filter(([k]) => k === 'all' || by(k).length);
      if (!opts.some(([k]) => k === filter)) filter = 'all';
      seg.style.display = opts.length < 3 ? 'none' : ''; // um grupo só: não há o que filtrar
      seg.replaceChildren(...opts.map(([k, label]) => h(`button${filter === k ? '.active' : ''}`, { type: 'button', role: 'tab', 'aria-selected': String(filter === k), onclick: () => { filter = k; paintSeg(); paintList(); } }, label)));
    }
    function paintList() {
      const kids = [];
      const part = (g, name) => { const rs = by(g); if (rs.length && (filter === 'all' || filter === g)) kids.push(h('div.label', `${name} · ${rs.length}`), ...rs.map((r) => r.el)); };
      part('cover', 'Capa para escolher');
      part('ficha', 'Só a ficha mudou');
      const same = by('same');
      if (same.length && filter === 'same') kids.push(h('div.label', `Sem mudança · ${same.length}`), ...same.map((r) => r.el));
      else if (same.length && filter === 'all') {
        kids.push(h('p.small.faint', `Sem mudança e sem capa achada: ${same.slice(0, 4).map((r) => r.it.title || '—').join(' · ')}${same.length > 4 ? ` · +${same.length - 4}` : ''}. `,
          h('button.link-btn', { type: 'button', onclick: () => { filter = 'same'; paintSeg(); paintList(); } }, 'ver')));
      }
      list.replaceChildren(...kids);
    }

    const dispose = () => { for (const r of rows) r.choice?.dispose(); };
    /** Fechar sem concluir: as fichas já estão gravadas; as capas achadas ficam guardadas para depois. */
    function leave() {
      const waiting = rows.some((r) => r.found.length);
      dispose();
      win.close();
      if (waiting) closeLaterToast = toast('info', `As capas que o Claude achou ficam guardadas. Para escolher depois, abra "Última pesquisa" em ${where}.`);
    }
    async function conclude() {
      const picks = rows.filter((r) => r.choice?.value()).map((r) => ({ r, v: r.choice.value() }));
      const fichas = rows.filter(changed).length;
      const failed = [];
      let done = 0;
      if (picks.length) {
        const text = h('div', { style: { fontWeight: 600 } });
        const sub = h('div.small.faint.ellipsis');
        const bar = h('div.progress.signal', h('div'));
        win.show({ heading, step: 2, content: h('div.wiz-busy', { 'aria-live': 'polite' }, h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)), bar) });
        for (let i = 0; i < picks.length; i++) {
          const { r, v } = picks[i];
          text.textContent = picks.length === 1 ? 'Enviando a capa…' : `Enviando a capa ${i + 1} de ${picks.length}…`;
          sub.textContent = r.it.title || '';
          bar.firstChild.style.width = `${Math.round((i / picks.length) * 100)}%`;
          let res;
          try { res = await host.applyCover(r.w, v); } catch (err) { res = { ok: false, error: err?.message }; }
          if (res?.ok) done++; else failed.push({ id: r.it.id, text: `${r.it.title}: ${res?.error || 'não foi possível trocar a capa.'}` });
        }
      }
      // Decidido: as imagens achadas destas obras não ficam mais guardadas (menos as que falharam, para tentar de novo)
      const decided = rows.filter((r) => r.found.length && !failed.some((f) => f.id === r.it.id)).map((r) => r.it.id);
      if (decided.length) await host.coversDone(decided);
      dispose();
      win.show({
        heading, step: STEPS.length, onDismiss: () => win.close(),
        content: h('div.wiz-done',
          h('div.ok-mark', icon('check')), h('h3', 'Pronto'),
          h('p.muted', [fichas ? plural(fichas, 'ficha atualizada', 'fichas atualizadas') : 'Nenhuma ficha mudou', done ? plural(done, 'capa trocada', 'capas trocadas') : ''].filter(Boolean).join(' · ')),
          failed.length ? h('div.banner.error', icon('x-circle'), h('div.text', failed.length === 1 ? `Esta capa não pôde ser trocada: ${failed[0].text}` : `${failed.length} capas não puderam ser trocadas. A primeira: ${failed[0].text}`, ' As imagens continuam guardadas: tente de novo em "Última pesquisa".')) : null,
          done && host.originalSrc ? h('p.small.faint', 'A capa que veio do arquivo continua guardada: para voltar a ela, abra a obra e use "Trocar capa".') : null),
        actions: [button('Fechar', { kind: 'primary', onClick: () => win.close() })],
      });
      repaint();
    }

    for (const r of rows) {
      if (r.w && r.found.length) { r.choice = makeChoice(r); r.open = true; }
      paintRow(r);
    }
    const when = new Date(last.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    if (!rows.some((r) => r.it.fields.length || r.found.length)) {
      win.show({
        heading, step: STEPS.length, onDismiss: () => win.close(),
        content: [h('div.wiz-done', h('div.ok-mark', icon('check')), h('h3', 'Nada para mudar'),
          h('p.muted', { style: { maxWidth: '520px' } }, `O Claude pesquisou ${last.count === 1 ? 'a obra' : `as ${last.count} obras`} em ${when} e não achou nada melhor do que já estava ${last.count === 1 ? 'na ficha' : 'nas fichas'}, nem capas. ${last.count === 1 ? 'Ela fica marcada como pesquisada.' : 'Elas ficam marcadas como pesquisadas.'}`)),
        reportCost(last)],
        actions: [button('Fechar', { kind: 'primary', onClick: () => win.close() })],
      });
      return;
    }
    paintSeg();
    paintList();
    paintFoot();
    win.show({
      heading, step: 2, onDismiss: leave,
      content: [
        h('div.row.wrap', { style: { gap: '10px' } }, seg, h('span.small.faint.grow', `Pesquisa de ${when}. As fichas já estão gravadas; as capas só mudam ao concluir.${last.summary ? ` ${last.summary}` : ''}`)),
        list,
        reportCost(last),
      ],
      actions: [info, later, go],
    });
  }

  // ── A faixa ────────────────────────────────────────────────────────────

  /**
   * A faixa "Pesquisar com o Claude": o que ele faz, quantas fichas já pesquisou e o botão.
   * Um botão só: com obras marcadas (checked: Set de ids) ele pesquisa as marcadas; sem nenhuma,
   * as próximas. Devolve null quando não há o que mostrar.
   *
   * pickOnly: a tela em que o Claude só pesquisa o que a pessoa marca (o leitor). Lá a faixa só
   * aparece para o que não pode ficar escondido (instalar o Claude, uma pesquisa em andamento ou
   * pronta para rever); os botões ficam na linha das obras marcadas (ver picked()).
   */
  function panel({ works, checked = new Set(), pickOnly = false }) {
    paintAction = () => {};
    const c = host.claude();
    if (!c || c.hidden || !works.length) return null;
    const line = (...kids) => h('div.claude-panel', h('div.row.wrap', { style: { gap: '12px' } }, ...kids.flat().filter(Boolean)));
    const name = h('b', 'Pesquisar com o Claude');
    if (!c.usable) return line(icon('sparkles'), name, c.setup || []);
    // A janela da pesquisa foi recolhida ("Continuar usando o app"): a faixa mostra o andamento e, no fim, chama para rever
    if (cw?.hidden) {
      if (cw.ready) {
        return line(icon('sparkles'), h('b', 'Pesquisa pronta'), h('span.small.muted.grow', researchLine(cw.result.last, cw.result.covers)),
          button('Rever', { size: 'small', kind: 'primary', iconName: 'arrow-right', onClick: resume }));
      }
      return line(icon('loader', 'spin'), h('b.claude-run-text', lastBusy?.message || 'O Claude está pesquisando…'), h('span.small.muted.grow.ellipsis.claude-run-detail', lastBusy?.detail || ''),
        button('Abrir', { size: 'small', title: 'Voltar à janela da pesquisa', onClick: resume }),
        button('Parar', { size: 'small', iconName: 'x', onClick: () => host.stop() }));
    }
    if (pickOnly) return null;
    const done = works.filter((w) => w.claudeReview).length;
    const left = works.length - done;
    const batch = c.batch || 10;
    const pct = (done / Math.max(1, works.length)) * 100;
    const max = c.batchMax || 50;
    const action = h('span.claude-action');
    paintAction = () => {
      const n = checked.size;
      action.replaceChildren(...(n
        ? [button(`Pesquisar ${n === 1 ? 'a obra marcada' : `as ${n} marcadas`}`, { size: 'small', kind: 'primary', iconName: 'sparkles', disabled: n > max, title: n > max ? `O máximo por vez é ${max}: desmarque algumas` : 'Vale também para obras já pesquisadas: o Claude pesquisa de novo', onClick: () => start([...checked]) })]
        : left ? [button(`Pesquisar as próximas ${Math.min(batch, left)}`, { size: 'small', kind: 'primary', iconName: 'sparkles', title: 'Para escolher quais, marque as obras', onClick: () => start(null) })] : []));
    };
    paintAction();
    return line(icon('sparkles'), name,
      h('span.small.muted', { title: 'O Claude pesquisa cada obra na internet, preenche a ficha e procura a capa' }, 'ficha e capa'),
      h('div.review-meter', { title: `${Math.round(pct)}%` }, h('div', { style: { width: `${pct}%` } })),
      h('span.small.muted', left ? `${done} de ${works.length} já pesquisadas` : `as ${works.length} já pesquisadas`),
      h('span.spacer'),
      lastButton(c, works),
      action);
  }

  /** "Última pesquisa": rever o que mudou e escolher as capas que ficaram guardadas. null se nunca houve uma. */
  function lastButton(c, works) {
    const last = c.last;
    if (!last) return null;
    const waiting = (c.pendingIds || []).filter((id) => works.some((w) => w.id === id)).length;
    return button(waiting ? `Última pesquisa · ${plural(waiting, 'capa para escolher', 'capas para escolher')}` : 'Última pesquisa', { size: 'small', kind: 'ghost', iconName: 'clock', title: `Ver o que o Claude mudou na última pesquisa${waiting ? ' e escolher as capas que ficaram guardadas' : ''} (${reportLine(last)})`, onClick: openLast });
  }

  /**
   * Os botões da linha das obras marcadas, na tela em que o Claude só pesquisa o que a pessoa
   * marca: { search, last }. search é null sem nada marcado ou com uma pesquisa em andamento
   * (uma por vez); last, se nunca houve pesquisa.
   */
  function picked({ works, checked }) {
    const c = host.claude();
    if (!c?.usable || c.hidden) return { search: null, last: null };
    const n = checked.size;
    const max = c.batchMax || 50;
    return {
      search: n && !cw?.hidden ? button(`Pesquisar ${n === 1 ? 'a obra marcada' : `as ${n} marcadas`} com o Claude`, { size: 'small', kind: 'primary', iconName: 'sparkles', disabled: n > max, title: n > max ? `O máximo por vez é ${max}: desmarque algumas` : 'O Claude pesquisa na internet a ficha e a capa das obras marcadas. Vale também para obras já pesquisadas: ele pesquisa de novo.', onClick: () => start([...checked]) }) : null,
      last: lastButton(c, works),
    };
  }

  /**
   * Uma pesquisa por vez: com uma em andamento ou esperando a revisão, o botão de pesquisar dá
   * lugar a "Abrir" ou "Rever", e este texto (ao lado da contagem das marcadas) diz o que falta.
   */
  function selectionNote() {
    if (!cw?.hidden) return null;
    return h('span.muted', cw.ready ? '. Para pesquisar estas, reveja antes a pesquisa que está pronta.' : '. Para pesquisar estas, espere a pesquisa em andamento terminar.');
  }

  /**
   * O que o Claude está fazendo agora ({ message, detail }, ou null: terminou). Numa pesquisa de
   * fichas, vai para a janela (ou para a faixa, se ela foi recolhida). Ao procurar só a capa de
   * uma obra, cobre a tela com o aviso e deixa parar.
   */
  function busy(b) {
    lastBusy = b;
    if (cw?.running) {
      if (!b) return;
      if (cw.busyText) { cw.busyText.textContent = b.message || 'O Claude está pesquisando…'; cw.busySub.textContent = b.detail || ''; }
      const t = document.querySelector('.claude-run-text');
      const d = document.querySelector('.claude-run-detail');
      if (t) t.textContent = b.message || 'O Claude está pesquisando…';
      if (d) d.textContent = b.detail || '';
      return;
    }
    if (!b) { cover?.el.remove(); cover = null; return; }
    if (!cover) {
      const text = h('div', { style: { fontWeight: 600 } });
      const sub = h('div.small.faint');
      const el = h('div.modal-backdrop', h('div.modal', { role: 'alertdialog', 'aria-busy': 'true', 'aria-live': 'polite' },
        h('div.body', h('div.row', icon('loader', 'spin'), h('div.grow.col', { style: { gap: '2px', minWidth: 0 } }, text, sub)),
          h('div.progress.signal.indeterminate', h('div')),
          h('div.row', h('span.small.faint.grow', 'O Claude está procurando a capa na internet. Leva até um minuto. Só o nome do arquivo e os dados já conhecidos vão para ele.'), button('Parar', { size: 'small', iconName: 'x', onClick: () => host.stop() })))));
      cover = { el, text, sub };
      document.body.append(el);
    }
    cover.text.textContent = b.message || 'O Claude está procurando…';
    cover.sub.textContent = b.detail || '';
  }

  return {
    panel, picked, start, resume, openLast, busy, selectionNote,
    /** Redesenha só o botão da faixa (a marcação das obras mudou). */
    paintAction: () => paintAction(),
    /** A janela está recolhida (uma pesquisa roda ou espera a revisão)? */
    hidden: () => !!cw?.hidden,
    /** A pesquisa está rodando agora (a janela aberta ou recolhida)? */
    running: () => !!cw?.running,
    /** A janela da capa de uma obra, com as capas guardadas e "Procurar com o Claude". */
    coverDialog: (w, o = {}) => coverDialog(host, w, { ...o, onPending: repaint, busyOpen: () => !!cover }),
  };
}
