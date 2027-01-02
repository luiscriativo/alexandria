// Downloads: o que o Admin baixou (etiqueta "alexandria" no Transmission) e ainda está no servidor,
// e o que veio das Fontes do Telegram (tudo o que é baixado passa por aqui, venha de onde vier).
// Do download até entrar no acervo, e depois o semeio, com a contagem para a sua meta e o
// "Excluir do servidor". Mesmos quatro grupos e mesmas palavras do Pergamus.
import { h, clear, icon, button, busyButton, toast, emptyState, modal } from './shared/ui.js';
import { formatBytes, formatEta, plural } from './shared/format.js';
import { coverEl } from './shared/widgets.js';
import { S, api, go, imageUrl, fileUrl } from './state.js';
import { tgDownloads, tgStep, tgNeedsYou, tgActive, tgDetail, TG_BADGE } from './tg-downloads.js';
import { tgCover } from './tg-sources-view.js';

const LIVE = ['downloading', 'downloaded', 'importing', 'uploading'];
const ON_SERVER = [...LIVE, 'sent'];
const FOLD_AT = 20; // acima disto, "Semeando" e "Já pode excluir" abrem recolhidos
const removing = new Map(); // id → 'check' | 'remove': travados mesmo quando a lista é redesenhada
const open = new Set(); // grupos grandes que você abriu

const date = (t) => (t ? new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) : '');
const dateTime = (t) => `${date(t)}, às ${new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;

/** 380000 → "4 dias e 9 h"; 7200 → "2 h"; 300 → "5 min" */
export function span(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  const d = Math.floor(min / 1440);
  const hr = Math.floor((min % 1440) / 60);
  if (d) return `${plural(d, 'dia', 'dias')}${hr ? ` e ${hr} h` : ''}`;
  return hr ? `${hr} h${min % 60 && hr < 6 ? ` e ${min % 60} min` : ''}` : `${min} min`;
}

const othersText = (n) => (n == null ? '' : n === 0 ? 'só você está enviando' : `mais ${n.toLocaleString('pt-BR')} enviando`);
const siteOf = (r) => r.seed?.siteName || r.indexer || '';
export const nameOf = (r) => r.workTitle || r.display?.title || r.title;
const inCatalog = (r) => (r.works || 0) > 0;
const wantsZima = (r) => r.target === 'zima' || r.target === 'both';
const wantsDesktop = (r) => r.target !== 'zima';
const zimaFailed = (r) => wantsZima(r) && r.zima?.state === 'error';

/** Um selo por destino: onde este download já chegou e onde ainda falta. */
function destChips(r) {
  if (r.state === 'removed') return null;
  const chip = (cls, ic, text, title) => h(`span.dl-dest${cls}`, { title }, ic ? icon(ic) : null, text);
  const out = [];
  if (wantsDesktop(r)) {
    if (r.state === 'sent') out.push(inCatalog(r) ? chip('.ok', 'check', 'Desktop', 'Está no acervo deste Admin (no canal)') : chip('', null, 'Desktop: fora do acervo', 'Nada novo entrou no acervo: repetido ou descartado na importação'));
    else if (r.state === 'importing') out.push(chip('.wait', null, r.reading ? 'Desktop: lendo' : 'Desktop: na importação', 'Está na tela Importar'));
    else if (r.state === 'uploading') out.push(chip(r.attention ? '.err' : '.wait', null, r.attention ? 'Desktop: envio parado' : 'Desktop: enviando', 'Subindo para o canal'));
    else out.push(chip('', null, 'Desktop', 'Vai entrar na importação deste Admin quando terminar de baixar'));
  }
  if (wantsZima(r)) {
    const z = r.zima || {};
    const map = { done: ['.ok', 'check', 'Zima', `Copiado para a entrada da biblioteca do Zima${z.name ? `: ${z.name}` : ''}`], copying: ['.wait', 'loader', 'Zima: copiando', 'Copiando para a biblioteca do Zima agora'], waiting: ['.wait', null, 'Zima: esperando', z.error || 'Esperando o Zima voltar'], error: ['.err', 'alert', 'Zima: não foi', z.error || 'A cópia para o Zima falhou'] }[z.state]
      || ['', null, 'Zima', r.state === 'downloading' ? 'Vai ser copiado para o Zima quando terminar de baixar' : 'Na fila para copiar para o Zima'];
    out.push(chip(map[0], map[1], map[2], map[3]));
  }
  return h('div.dl-dests', out);
}

/** Sem Prowlarr (ou a chave de um site) ou sem Transmission: o convite para configurar. null se está tudo certo. */
export function needsSetup() {
  const cfg = S.dlStatus?.configured || {};
  const anySource = cfg.prowlarr || S.dlSources?.capybara || S.dlSources?.amigos;
  if (anySource && cfg.transmission) return null;
  return emptyState('download', 'Ligue o Prowlarr e o Transmission',
    'Com eles o Admin mostra os livros do Amigos Share, do BJ-Share e do CapybaraBR, marca o que você já tem, baixa no servidor e põe na importação. Do servidor, nada sai sozinho.',
    button('Configurar', { kind: 'primary', iconName: 'settings', onClick: () => go('settings', { section: 'downloads' }) }));
}

/** Espera alguma coisa de você? */
function needsYou(r) {
  if (r.state === 'removed') return true;
  if (r.state === 'downloading') return !!(r.error || r.stopped);
  if (r.state === 'downloaded') return !!(r.pathError || r.importError);
  if (zimaFailed(r)) return true;
  if (r.state === 'importing') return !r.reading;
  return r.state === 'uploading' && !!r.attention;
}
const canRemove = (r) => r.state === 'sent' && (r.seed?.reached || r.seed?.gone);

export function dlCounts() {
  const items = S.downloads || [];
  const tg = tgDownloads();
  return {
    active: items.filter((r) => LIVE.includes(r.state)).length + tg.filter(tgActive).length,
    attention: tg.filter(tgNeedsYou).length + items.filter((r) => zimaFailed(r) || (r.state === 'downloaded' && (r.pathError || r.importError)) || r.state === 'removed' || (LIVE.includes(r.state) && r.error) || (r.state === 'uploading' && r.attention)).length,
  };
}

/** Rótulo e cor do estado. */
function stateBadge(r) {
  const map = {
    downloading: [r.stopped ? 'Parado' : 'Baixando', r.stopped ? 'warn' : 'accent'],
    downloaded: [r.pathError || r.importError ? 'Precisa de você' : 'Entrando na importação', r.pathError || r.importError ? 'warn' : 'accent'],
    importing: ['Na importação', 'info'],
    uploading: [r.attention ? 'Envio com pendência' : 'Enviando ao canal', r.attention ? 'warn' : 'accent'],
    sent: ['Semeando', ''],
    removed: ['Removido', 'err'],
  }[r.state] || [r.state, ''];
  return h(`span.badge${map[1] ? `.${map[1]}` : '.outline'}`, map[0]);
}

function detailText(r) {
  switch (r.state) {
    case 'downloading':
      if (r.error) return `Erro no Transmission: ${r.error}`;
      if (r.stopped) return `${Math.floor((r.percent || 0) * 100)}% · parado no Transmission`;
      return [`${Math.floor((r.percent || 0) * 100)}%`, r.rate ? `${formatBytes(r.rate)}/s` : 'aguardando fontes', r.eta ? `faltam ${formatEta(r.eta)}` : '', r.peers ? plural(r.peers, 'fonte', 'fontes') : ''].filter(Boolean).join(' · ');
    case 'downloaded':
      return r.pathError || r.importError || 'baixado; entra na importação em instantes';
    case 'importing':
      return r.reading ? 'sendo lido pela importação' : 'espera uma escolha sua na tela Importar';
    case 'uploading':
      return r.attention || `${plural(r.works || 0, 'obra criada', 'obras criadas')} · subindo para o canal`;
    case 'sent': {
      const d = r.seed || {};
      if (d.gone) return 'o site apagou este torrent: não há mais o que semear';
      if (r.error) return `Erro no Transmission: ${r.error}`;
      return [zimaFailed(r) ? r.zima.error : '', wantsDesktop(r) ? (inCatalog(r) ? (r.works > 1 ? `${r.works} obras no acervo` : '') : 'nada novo entrou no acervo (repetido ou descartado)') : '', d.sec ? `semeou ${span(d.sec)}${d.goalDays && !d.reached ? ` de ${plural(d.goalDays, 'dia', 'dias')}` : ''}` : 'começando a semear', othersText(d.others)].filter(Boolean).join(' · ');
    }
    case 'removed':
      return r.error || 'O torrent foi removido do Transmission.';
    default: return '';
  }
}

/** A contagem, à direita: quanto falta para a sua meta. */
function seedEl(r) {
  const d = r.seed;
  if (!d || !['downloaded', 'importing', 'uploading', 'sent'].includes(r.state)) return null;
  const box = (main, sub, cls = '') => h('div.seed', h(`div.seed-main${cls}`, main), sub ? h('div.small.faint', sub) : null);
  if (d.gone) return box('Torrent apagado no site', r.state === 'sent' ? `libera ${formatBytes(r.size)}` : '', '');
  if (!d.goalDays) return r.state === 'sent' ? box('Sem meta', `libera ${formatBytes(r.size)}`) : null;
  if (d.reached) return box('Meta cumprida', `libera ${formatBytes(r.size)}`, '.ok');
  return box(d.leftSec < 3600 ? 'Falta menos de 1 h' : `Faltam ${span(d.leftSec)}`, !d.running ? 'parado: a contagem não anda' : r.notifyGoal ? `aviso em ${date(Date.now() + d.leftSec * 1000)}` : `meta em ${dateTime(Date.now() + d.leftSec * 1000)}`);
}

function itemEl(r) {
  const active = r.state === 'downloading' && !r.stopped;
  const busy = removing.has(r.id);
  const acts = [];
  if (r.state === 'importing') acts.push(button('Abrir Importar', { size: 'small', kind: 'primary', iconName: 'arrow-right', onClick: () => go('import') }));
  if (r.state === 'uploading') acts.push(button('Fila de envio', { size: 'small', iconName: 'cloud-upload', onClick: () => go('queue') }));
  const setTarget = (target, okText) => async () => { const x = await api.dl.setTarget(r.id, target); if (x?.error) toast('error', x.error); else toast('success', okText); };
  if (zimaFailed(r)) {
    acts.push(busyButton('Tentar de novo', { size: 'small', kind: 'primary', iconName: 'refresh', disabled: busy, title: 'Tenta copiar para o Zima outra vez' }, async () => { const x = await api.dl.zimaRetry(r.id); if (x?.error) toast('error', x.error); }));
    acts.push(busyButton(wantsDesktop(r) ? 'Só no desktop' : 'Desistir do Zima', { size: 'small', disabled: busy, title: 'Tira o Zima do destino deste download' }, setTarget('desktop', wantsDesktop(r) ? 'Fica só no desktop.' : 'O Zima saiu do destino; o arquivo voltou para a importação daqui.')));
  } else if (!wantsZima(r) && r.state !== 'downloading') acts.push(busyButton('Enviar ao Zima', { size: 'small', iconName: 'upload', disabled: busy, title: 'Copia este download também para a biblioteca do Zima' }, setTarget(wantsDesktop(r) ? 'both' : 'zima', 'Vai ser copiado para o Zima.')));
  if (!wantsDesktop(r) && ['downloaded', 'sent'].includes(r.state) && r.localPath) acts.push(busyButton('Importar no desktop', { size: 'small', iconName: 'file-in', disabled: busy, title: 'Põe este download também na importação deste Admin' }, setTarget('both', 'Entrou na importação daqui.')));
  if (wantsDesktop(r) && ((r.state === 'downloaded' && r.importError) || (r.state === 'sent' && !inCatalog(r) && r.localPath))) acts.push(busyButton('Importar de novo', { size: 'small', iconName: 'refresh', disabled: busy, title: 'Põe o arquivo deste download na importação outra vez' }, async () => { const x = await api.dl.reimport(r.id); if (x?.error) toast('error', x.error); }));
  if (r.state === 'downloaded' && r.pathError && !/não está acessível agora/.test(r.pathError)) acts.push(button('Pastas', { size: 'small', iconName: 'folder', onClick: () => go('settings', { section: 'downloads' }) }));
  if (r.stopped && ON_SERVER.includes(r.state)) acts.push(busyButton('Retomar', { size: 'small', iconName: 'play', disabled: busy }, async () => { const x = await api.dl.resume(r.id); if (x?.error) toast('error', x.error); }));
  if (r.localPath && ['downloaded', 'importing', 'uploading', 'sent'].includes(r.state)) acts.push(button('', { size: 'small', kind: 'ghost', iconName: 'folder', title: 'Mostrar o arquivo na pasta', onClick: async () => { const x = await api.dl.open(r.id); if (x?.error) toast('error', x.error); } }));
  if (r.infoUrl) acts.push(button('', { size: 'small', kind: 'ghost', iconName: 'external', title: `Abrir no ${siteOf(r) || 'site'}`, onClick: () => api.openExternal(r.infoUrl) }));
  if (r.state === 'removed') acts.push(button('Tirar da lista', { size: 'small', iconName: 'x', onClick: () => api.dl.forget(r.id) }));
  else {
    const b = button(removing.get(r.id) === 'remove' ? 'Excluindo…' : r.state === 'downloading' ? 'Cancelar' : 'Excluir', { size: 'small', kind: 'ghost danger', disabled: busy, title: 'Excluir do servidor (o torrent e os arquivos baixados)', onClick: () => removeFlow(r.id) });
    b.prepend(busy && !document.querySelector('.remove-modal') ? icon('loader', 'spin') : icon('trash'));
    acts.push(b);
  }

  const seeding = r.state === 'sent' && r.seed?.goalDays && !r.seed.reached && !r.seed.gone;
  const bar = r.state === 'downloading' ? (r.percent || 0) * 100 : seeding ? r.seed.percent : null;
  const d = r.display || {};
  return h(`div.job.dl${active || r.state === 'uploading' ? '.active' : ''}${r.state === 'sent' ? '.done' : ''}${r.state === 'removed' ? '.error' : ''}`, { dataset: { id: r.id, state: r.state } },
    h('div.dl-cover', coverEl({ kind: 'book', title: nameOf(r) }, r.poster || null, { label: false })),
    h('div', { style: { minWidth: 0 } },
      h('div.row', { style: { gap: '8px' } }, h('div.name.ellipsis', { title: r.name }, nameOf(r)), stateBadge(r), r.freeleech && r.state === 'downloading' ? h('span.badge.ok', 'freeleech') : null),
      h('div.detail.ellipsis', { title: `${r.name}\n${detailText(r)}\n${r.localPath || r.remotePath || ''}` }, [d.author && !r.workTitle ? d.author : '', siteOf(r), formatBytes(r.size), detailText(r)].filter(Boolean).join(' · ')),
      bar != null ? h(`div.progress${r.state === 'downloading' ? '.signal' : ''}`, h('div', { style: { width: `${bar}%` } })) : null),
    h('div.dl-right', destChips(r), seedEl(r), h('div.row.dl-acts', acts)));
}

// ── Das Fontes do Telegram ──────────────────────────────────────────────

const setTgs = (st) => { if (st?.ok && S.tgs) { S.tgs.st = st; redrawList?.(); } };

/** Um arquivo baixado de uma fonte do Telegram, na mesma linha dos outros downloads. */
function tgItemEl(d) {
  const step = tgStep(d);
  const [label, color] = TG_BADGE[step];
  const acts = [];
  if (step === 'you') acts.push(button('Abrir Importar', { size: 'small', kind: 'primary', iconName: 'arrow-right', onClick: () => go('import') }));
  if (step === 'upload' || step === 'stuck') acts.push(button('Fila de envio', { size: 'small', iconName: 'cloud-upload', onClick: () => go('queue') }));
  if (step === 'failed') acts.push(busyButton('Tentar de novo', { size: 'small', kind: 'primary', iconName: 'refresh' }, async () => { const x = await api.tgs.download([{ ref: d.ref, meta: d.meta || undefined }], d.target); if (x?.error) toast('error', x.error); else setTgs(x.state); }));
  if (step === 'wait' || step === 'down') acts.push(busyButton('Cancelar', { size: 'small', kind: 'ghost danger' }, async () => setTgs(await api.tgs.cancel(d.ref))));
  else if (d.state !== 'importing') acts.push(button('', { size: 'small', kind: 'ghost', iconName: 'x', title: step === 'you' ? 'Tirar desta lista (a obra continua esperando em Importar)' : 'Tirar desta lista', onClick: async () => setTgs(await api.tgs.dropDownloads([d.ref])) }));
  return h(`div.job.dl${step === 'down' || step === 'upload' ? '.active' : ''}${['done', 'none', 'zima', 'canceled', 'got'].includes(step) ? '.done' : ''}${step === 'failed' ? '.error' : ''}`, { dataset: { ref: d.ref, state: step } },
    h('div.dl-cover', coverEl({ kind: 'book', title: d.name }, imageUrl(d.after?.coverRef) || fileUrl(d.after?.coverFile) || tgCover(d.ref), { label: false })),
    h('div', { style: { minWidth: 0 } },
      h('div.row', { style: { gap: '8px' } }, h('div.name.ellipsis', { title: d.name }, d.name), h(`span.badge${color ? `.${color}` : '.outline'}`, label)),
      h('div.detail.ellipsis', { title: `${d.name}\n${tgDetail(d)}` }, [d.source, step === 'down' ? '' : formatBytes(d.size), tgDetail(d)].filter(Boolean).join(' · ')),
      step === 'down' ? h('div.progress.signal', h('div', { style: { width: `${d.size ? (d.done / d.size) * 100 : 0}%` } })) : null),
    h('div.dl-right', h('div.dl-dests', h('span.dl-dest', { title: `Veio de "${d.source}", nas Fontes do Telegram` }, icon('send'), 'Telegram')), h('div.row.dl-acts', acts)));
}

// ── Excluir do servidor ──────────────────────────────────────────────────

const note = (kind, ic, title, text) => h(`div.banner.${kind}`, icon(ic), h('div.grow', h('div.title', title), text ? h('div.text', text) : null));
const anywayLabel = (label) => ({ label, kind: 'danger solid', value: 'remove' });

/** O aviso certo para a situação, conferida agora no Transmission. Devolve 'remove', 'notify', 'import' ou null. */
function askRemove(check) {
  const r = check.item;
  const d = check.seed || r.seed || {};
  const site = d.siteName || 'site';
  const size = formatBytes(check.torrent?.size || r.size);
  // Os mesmos arquivos em outro torrent (o mesmo livro baixado de dois sites): sai só este torrent
  const sharedNote = check.shared ? note('info', 'info', 'Os arquivos ficam no servidor por enquanto', `${check.shared.count > 1 ? `Outros ${check.shared.count} torrents usam` : 'Outro torrent usa'} os mesmos arquivos. Sai só este torrent; os arquivos saem quando você excluir o último que usa.`) : null;
  const gone = check.shared ? sharedNote : h('div.small.muted', 'Some do servidor: ', h('b', { style: { color: 'var(--text)' } }, check.torrent?.name || r.name), `, ${size}. Não dá para desfazer.`);
  const kept = check.saved === 'yes' ? h('div.row.small', icon('check'), wantsDesktop(r) && wantsZima(r) ? 'Continua no acervo daqui e já foi copiado para o Zima.' : wantsZima(r) ? 'Já foi copiado para o Zima.' : 'O livro continua no acervo.') : null;
  const ratio = d.free === false && check.level !== 'downloading' ? h('div.small.muted', `Este não é Free: o download contou no seu ratio e você devolveu ${formatBytes(d.uploaded)} de ${size}.`) : null;
  const unknown = d.others == null && check.level !== 'downloading' && !d.gone ? h('div.small.muted', 'Não deu para saber quantas pessoas estão enviando este torrent agora.') : null;
  const goal = d.goalDays && !d.reached && !d.gone
    ? note(check.level === 'goal' ? 'warn' : 'info', 'clock', `Faltam ${span(d.leftSec)} para a sua meta`, [`Semeou ${span(d.sec)} de ${plural(d.goalDays, 'dia', 'dias')}.`, d.others ? `${d.others === 1 ? 'Mais 1 pessoa continua' : `Mais ${d.others.toLocaleString('pt-BR')} pessoas continuam`} enviando.` : ''].filter(Boolean).join(' '))
    : null;
  const anyway = { label: 'Excluir mesmo assim', kind: 'danger solid', value: 'remove' };
  const cancel = { label: 'Cancelar', value: null, autofocus: true };
  const later = d.goalDays && !d.reached && !d.gone ? { label: r.notifyGoal ? 'Vai avisar na meta' : 'Me avise quando puder', value: 'notify' } : null;

  let title; let iconName = 'trash'; let body; let actions;
  switch (check.level) {
    case 'blocked':
      title = 'Não dá para excluir agora'; iconName = 'info';
      body = [note('info', 'info', nameOf(r), check.reason)];
      actions = [{ label: 'Entendi', kind: 'primary', value: null, autofocus: true }];
      break;
    case 'downloading':
      title = 'Cancelar este download?';
      body = [h('p.muted', `Ele está em ${Math.floor((check.torrent?.percent || 0) * 100)}%. O torrent e o que já baixou somem do servidor.`), gone];
      actions = [anywayLabel('Cancelar e excluir'), { label: 'Continuar baixando', value: null, autofocus: true }];
      break;
    case 'notSaved': {
      title = check.saved === 'zima' ? 'Ainda não foi copiado para o Zima' : check.saved === 'partial' ? 'Nem tudo subiu para o canal' : check.saved === 'unknown' ? 'Não deu para conferir no acervo' : wantsDesktop(r) ? 'Nada deste download está no acervo' : 'Este download só existe no servidor'; iconName = 'alert';
      const text = check.saved === 'zima' ? `Você pediu para mandar este download para o Zima e a cópia ainda não aconteceu${r.zima?.error ? ` (${r.zima.error})` : ''}. Se excluir agora, ele não chega lá.`
        : check.saved === 'partial' ? 'Há arquivos com erro ou que ainda não subiram. Sem os do servidor, eles não vão subir.'
        : check.saved === 'unknown' ? 'O catálogo do canal não está carregado agora, então não sei se o livro está guardado. Conecte e tente de novo.'
          : 'Na importação ele foi reconhecido como repetido, descartado ou deu erro. Se o livro já está no acervo por outro arquivo, pode excluir sem medo; se não, este é o único.';
      body = [note(check.saved === 'no' ? 'warn' : 'error', 'alert', check.saved === 'no' ? 'Confira antes de excluir' : 'Se excluir, você pode ficar sem ele', text), d.others === 0 ? h('div.small.muted', `Só você está enviando este torrent no ${site}.`) : null, goal, ratio, gone];
      actions = [anyway, cancel, check.saved === 'no' && r.localPath && wantsDesktop(r) ? { label: 'Importar de novo', kind: 'primary', value: 'import' } : null];
      break;
    }
    case 'alone':
      title = 'Só você está enviando este livro'; iconName = 'alert';
      body = [note('warn', 'alert', `Se sair agora, o torrent pode morrer no ${site}`, d.asksSeeders ? 'O site pede para conferir se há mais alguém enviando antes de remover.' : 'Ninguém mais vai conseguir baixar por lá.'), goal, ratio, gone, kept];
      actions = [anyway, cancel, later];
      break;
    case 'goal':
      title = 'Ainda não chegou na sua meta'; iconName = 'clock';
      body = [goal, unknown, ratio, gone, kept];
      actions = [anyway, cancel, later];
      break;
    default:
      title = 'Excluir do servidor?';
      body = [d.gone ? note('ok', 'check-circle', 'O site apagou este torrent', 'Ele não semeia mais: só ocupa espaço no servidor.')
        : note('ok', 'check-circle', d.goalDays ? 'Meta cumprida' : 'Sem meta para este site', [`Semeou ${span(d.sec)}.`, d.others ? `${d.others === 1 ? 'Mais 1 pessoa continua' : `Mais ${d.others.toLocaleString('pt-BR')} pessoas continuam`} enviando.` : ''].filter(Boolean).join(' ')), unknown, ratio, gone, kept];
      actions = [anywayLabel(check.shared ? 'Excluir este torrent' : `Excluir e liberar ${size}`), cancel];
  }
  return modal({ title, iconName, body: h('div.col.remove-body', { style: { gap: '14px' } }, body), actions: actions.filter(Boolean), onOpen: (box) => box.classList.add('remove-modal') });
}

async function removeFlow(id) {
  if (removing.has(id)) return;
  const set = (step) => { if (step) removing.set(id, step); else removing.delete(id); redrawList?.(); };
  set('check');
  try {
    const first = await api.dl.removeCheck(id);
    if (first?.error) { toast('error', first.error); return; }
    let check = first.check;
    // Se a situação piorar entre o aviso e o clique, o aviso certo aparece de novo
    for (;;) {
      if (check.level !== 'gone') {
        const answer = await askRemove(check);
        if (answer === 'import') { const x = await api.dl.reimport(id); toast(x?.error ? 'error' : 'success', x?.error || 'O arquivo voltou para a importação.'); return; }
        if (answer === 'notify') { const x = await api.dl.notifyGoal(id, true); toast(x?.error ? 'error' : 'success', x?.error || 'Combinado: aviso quando chegar na meta.'); return; }
        if (answer !== 'remove') return;
      }
      set('remove');
      const r = await api.dl.remove(id, check.level);
      if (r?.error) { toast('error', r.error); return; }
      if (r.changed) { check = r.check; set('check'); continue; }
      if (r.gone) toast('info', 'Esse torrent já não estava no Transmission. Saiu da lista.');
      else if (r.kept) toast('success', `Torrent excluído: ${nameOf(check.item)}. Os arquivos continuam no servidor para o outro torrent que usa os mesmos; saem quando você excluir esse também.`, { timeout: 12000 });
      else if (r.leftover) toast('warn', `O torrent foi excluído, mas o arquivo ainda está no servidor (a exclusão pode não ter terminado): ${r.localPath}`, { timeout: 15000 });
      else toast('success', `Excluído do servidor: ${nameOf(check.item)} (${formatBytes(check.torrent?.size || r.size)} liberados).`);
      return;
    }
  } finally { set(null); }
}

/** Quanto sai do servidor: dois torrents dos mesmos arquivos (o mesmo livro de dois sites) contam uma vez. */
function freedBytes(list) {
  const paths = new Set();
  return list.reduce((n, r) => { const k = r.remotePath || r.localPath || r.id; if (paths.has(k)) return n; paths.add(k); return n + (r.size || 0); }, 0);
}

/**
 * "Excluir os N do servidor…": uma confirmação para todos os que já cumpriram a meta. Cada um é
 * conferido de novo no Transmission; o que não estiver mais "pode excluir" (só você enviando,
 * fora do acervo) fica, e o aviso diz quantos ficaram.
 */
async function removeReady(list) {
  const bytes = freedBytes(list);
  const names = list.slice(0, 5).map((r) => nameOf(r));
  const ok = await modal({
    title: `Excluir ${plural(list.length, 'download', 'downloads')} do servidor?`, iconName: 'trash',
    body: h('div.col', { style: { gap: '12px' } },
      note('ok', 'check-circle', 'Todos já cumpriram a meta de semeio', `Libera ${formatBytes(bytes)} no servidor. Os livros continuam no acervo.`),
      h('div.small.muted', names.join(' · '), list.length > names.length ? ` · e mais ${list.length - names.length}` : ''),
      h('div.small.muted', 'Cada um é conferido de novo antes: se algum for o único enviando no site, ou não estiver no acervo, ele fica na lista para você decidir. Não dá para desfazer.')),
    actions: [anywayLabel(`Excluir ${list.length} e liberar ${formatBytes(bytes)}`), { label: 'Cancelar', value: null, autofocus: true }],
  });
  if (ok !== 'remove') return;
  let done = 0; let kept = 0; let freed = 0;
  for (const r of list) {
    removing.set(r.id, 'remove');
    redrawList?.();
    try {
      const x = await api.dl.remove(r.id, 'ok'); // só exclui se a situação for mesmo "pode excluir"
      if (x?.removed || x?.gone) { done++; freed += x.size || 0; } else kept++;
    } finally { removing.delete(r.id); }
  }
  redrawList?.();
  toast(kept ? 'warn' : 'success', `${plural(done, 'download excluído', 'downloads excluídos')} do servidor${freed ? ` (${formatBytes(freed)} liberados)` : ''}.${kept ? ` ${plural(kept, 'ficou', 'ficaram')} na lista: confira um a um.` : ''}`);
}

// ── O Zima ──

/** O estado do Zima no cabeçalho (só quando algum download vai para lá, ou ele já está achado). */
function zimaBadge() {
  const z = S.dlZima;
  if (!z || (!z.configured && !z.pending)) return null;
  if (!z.configured) return h('span.badge.warn', icon('alert'), 'Zima: falta achar a biblioteca');
  if (z.online === false) return h('span.badge.warn', { title: z.reason }, icon('wifi-off'), `Zima desligado${z.pending ? ` · ${z.pending} esperando` : ''}`);
  if (z.online) return h('span.badge.ok', { title: z.dir }, icon('wifi'), `Zima ligado${z.free != null ? ` · ${formatBytes(z.free)} livres` : ''}`);
  return null;
}

/** Zima fora do ar com entregas esperando: um aviso só, no topo, em vez de um erro por linha. */
function zimaBanner(items) {
  const z = S.dlZima;
  const waiting = items.filter((r) => wantsZima(r) && r.zima && ['waiting', 'pending'].includes(r.zima.state) && r.state !== 'downloading').length;
  if (!z || !waiting || (z.configured && z.online !== false)) return null;
  const again = busyButton('Tentar agora', { size: 'small', iconName: 'refresh' }, async () => { await api.dl.zimaRetry(); });
  if (!z.configured) return h('div.banner.warn', icon('alert'), h('div.grow', h('div.title', 'Não sei onde fica a biblioteca do Zima'), h('div.text', `${plural(waiting, 'download espera', 'downloads esperam')} para ser copiado para lá. Procure a pasta em Configurações → Downloads.`)), button('Configurar', { size: 'small', onClick: () => go('settings', { section: 'downloads' }) }));
  return h('div.banner.warn', icon('wifi-off'), h('div.grow', h('div.title', z.reason || 'O Zima não respondeu'), h('div.text', `${plural(waiting, 'download espera', 'downloads esperam')} para ser copiado para lá. Nada para por causa disso; tento de novo sozinho a cada minuto.`)), again);
}

// ── Tela ─────────────────────────────────────────────────────────────────

let redrawList = null; // lista aberta agora

export function downloadsView() {
  const actions = [button('Buscar livros', { size: 'small', iconName: 'search', onClick: () => go('search') }), button('', { size: 'small', kind: 'ghost', iconName: 'settings', title: 'Configurar os downloads', onClick: () => go('settings', { section: 'downloads' }) })];
  const setup = needsSetup();
  redrawList = null;
  // As Fontes do Telegram não dependem do Prowlarr nem do Transmission: com download de lá, a página aparece
  if (setup && !tgDownloads().length) return { actions, body: h('div.page', setup) };

  const leadEl = h('p.muted', { style: { margin: '0' } });
  const statusEl = h('div.row', { style: { flexWrap: 'wrap', gap: '10px' } });
  const listEl = h('div.col', { style: { gap: '22px' } });

  /** A resposta primeiro, em uma frase. */
  const lead = (items, groups) => {
    const bytes = freedBytes(groups.ready);
    const parts = [];
    if (groups.you.length) parts.push(`${plural(groups.you.length, 'download espera', 'downloads esperam')} você.`);
    if (groups.ready.length) parts.push(`${plural(groups.ready.length, 'já pode ser excluído e libera', 'já podem ser excluídos e liberam')} ${formatBytes(bytes)} no servidor.`);
    if (!parts.length && groups.active.length) parts.push(`${plural(groups.active.length, 'download em andamento', 'downloads em andamento')}. Nada para você fazer agora.`);
    if (!parts.length && groups.seeding.length) parts.push(`${plural(groups.seeding.length, 'item semeando', 'itens semeando')}. Nada para você fazer agora.`);
    return items.length ? parts.join(' ') : '';
  };

  const draw = () => {
    const tg = tgDownloads().map((d) => ({ ...d, fromTg: true }));
    const tgRest = tg.filter((d) => !tgNeedsYou(d) && !tgActive(d)).sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
    const own = (S.downloads || []).filter((r) => r.state !== 'cleared');
    const items = [...own, ...tg];
    const you = [...own.filter(needsYou), ...tg.filter(tgNeedsYou)];
    const rest = own.filter((r) => !you.includes(r));
    const ready = rest.filter(canRemove);
    const seeding = rest.filter((r) => r.state === 'sent' && !ready.includes(r)).sort((a, b) => (a.seed?.leftSec || 0) - (b.seed?.leftSec || 0));
    const groups = { you, active: [...tg.filter(tgActive), ...rest.filter((r) => LIVE.includes(r.state))], seeding, ready };
    const st = S.dlStatus || {};
    clear(leadEl, lead(items, groups));
    clear(statusEl,
      st.online === false ? h('span.badge.err', { title: st.error || '' }, icon('wifi-off'), 'Transmission fora do ar') : st.online ? h('span.badge.ok', icon('wifi'), 'Transmission conectado') : null,
      zimaBadge(),
      st.freeSpace != null ? h('span.small.muted', h('span.mono', formatBytes(st.freeSpace)), ' livres no servidor') : null,
      busyButton('', { size: 'small', kind: 'ghost', iconName: 'refresh', title: 'Atualizar agora' }, () => api.dl.refresh()));
    const group = (key, title, list, { fold = false, extra = null, cls = '' } = {}) => {
      if (!list.length) return null;
      const folded = fold && list.length > FOLD_AT && !open.has(key);
      const shown = folded ? list.slice(0, 3) : list;
      return h('div.col.dl-group', { dataset: { group: key }, style: { gap: '6px' } },
        h('div.row', { style: { gap: '8px' } }, h(`h2.dl-h${cls}`, title), h('span.badge.outline', String(list.length)), h('span.spacer'), extra),
        h('div.panel', h('div.jobs', { style: { padding: '0 12px' } }, shown.map((r) => (r.fromTg ? tgItemEl(r) : itemEl(r))))),
        folded ? button(`Ver os ${list.length}`, { size: 'small', kind: 'ghost', iconName: 'chevron-down', onClick: () => { open.add(key); draw(); } })
          : fold && list.length > FOLD_AT ? button('Mostrar só os primeiros', { size: 'small', kind: 'ghost', onClick: () => { open.delete(key); draw(); } }) : null);
    };
    clear(listEl,
      st.saveError ? h('div.banner.error', icon('alert'), h('div.grow', h('div.title', 'Não consegui gravar'), h('div.text', `${st.saveError} O acompanhamento continua; libere espaço para não perder o andamento se o app fechar.`))) : null,
      st.online === false && items.length ? h('div.banner.warn', icon('wifi-off'), h('div.grow', h('div.title', 'O Transmission não responde'), h('div.text', `${st.error || ''} Nada é marcado como perdido enquanto ele estiver fora; tento de novo a cada 30 segundos.`))) : null,
      zimaBanner(own),
      items.length
        ? [
          group('you', 'Precisam de você', groups.you, { cls: '.warn' }),
          group('active', 'Em andamento', groups.active),
          group('seeding', 'Semeando', groups.seeding, { fold: true, extra: h('span.small.faint', 'os mais perto da meta primeiro') }),
          group('ready', 'Já pode excluir', groups.ready, { fold: true, cls: '.ok', extra: groups.ready.length > 1 ? button(`Excluir os ${groups.ready.length} do servidor…`, { size: 'small', kind: 'ghost danger', iconName: 'trash', onClick: () => removeReady(groups.ready) }) : null }),
          group('tgdone', 'Concluídos das Fontes do Telegram', tgRest, { fold: true, extra: button('Limpar esta lista', { size: 'small', kind: 'ghost', iconName: 'check', title: 'Só a lista: o que entrou no acervo continua lá', onClick: async () => setTgs(await api.tgs.dropDownloads(tgRest.map((d) => d.ref))) }) }),
        ]
        : emptyState('download', 'Nenhum download ainda', 'O que você mandar baixar, pela busca de livros ou pelas Fontes do Telegram, aparece aqui: primeiro baixando, depois na importação e na fila de envio. O que vem de torrent fica semeando até cumprir a meta do site.', button('Buscar livros', { kind: 'primary', iconName: 'search', onClick: () => go('search') })));
  };

  // Vários downloads mudam na mesma rodada: redesenha uma vez só
  let queued = false;
  const refresh = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; if (listEl.isConnected) draw(); });
  };
  redrawList = refresh;
  draw();
  // Aberta antes das Fontes nesta sessão: pede uma vez o que há de download de lá
  if (S.tgs && !S.tgs.st) api.tgs.state().then((st) => { if (st?.ok && !S.tgs.st) { S.tgs.st = st; refresh(); } }).catch(() => {});

  const page = h('div.page', h('div.row', { style: { gap: '14px', marginBottom: '18px', flexWrap: 'wrap' } }, h('div.grow', leadEl), statusEl), listEl);
  // Com a tela aberta, o andamento vem a cada poucos segundos; fechou, volta ao ritmo normal
  api.dl.watch(true);
  const watch = setInterval(() => { if (!page.isConnected) { clearInterval(watch); api.dl.watch(false); } }, 2000);
  return { actions, body: page, refreshDownloads: refresh };
}
