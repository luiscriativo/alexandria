// Configurações → Downloads: Prowlarr (as fontes), Transmission (quem baixa), as chaves dos sites que
// dão páginas de verdade, a meta de semeio por site e as capas. As chaves ficam cifradas neste
// computador e a tela só sabe se estão preenchidas.
import { h, icon, button, busyButton, toast } from './shared/ui.js';
import { formatBytes } from './shared/format.js';
import { S, api } from './state.js';

const row = (label, desc, control) => h('div.setting-row', h('div.info', h('div.label', label), desc ? h('div.desc', desc) : null), control);

async function save(patch, msg = 'Salvo.') {
  const r = await api.settings.set(patch);
  if (r?.error) { toast('error', r.error); return false; }
  S.settings = r.settings;
  if (msg) toast('success', msg);
  return true;
}

/** Campo de texto que grava ao sair dele (ou no Enter). */
function field(key, { placeholder = '', mono = false, width = '300px' } = {}) {
  const input = h(`input.input${mono ? '.mono' : ''}`, { type: 'text', value: S.settings[key] || '', placeholder, spellcheck: false, style: { width } });
  input.addEventListener('change', () => save({ [key]: input.value }));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
  return input;
}

/** Campo de chave ou senha: nunca mostra o que está guardado, só que está. */
export function secret(key, { placeholder = 'cole aqui', width = '300px', onSaved } = {}) {
  const has = !!S.settings[`has_${key}`];
  const input = h('input.input.mono', { type: 'password', value: '', placeholder: has ? '•••••••• guardada' : placeholder, autocomplete: 'off', spellcheck: false, style: { width } });
  input.addEventListener('change', async () => { if (!input.value) return; if (await save({ [key]: input.value }, 'Guardada neste computador.')) { input.value = ''; input.placeholder = '•••••••• guardada'; onSaved?.(); } });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
  const clear = has ? button('', { size: 'small', kind: 'ghost', iconName: 'x', title: 'Esquecer esta chave', onClick: async () => { if (await save({ [key]: '' }, 'Chave esquecida.')) onSaved?.(); } }) : null;
  return h('div.row', { style: { gap: '6px' } }, input, clear);
}

/** Botão "Testar" com a resposta escrita ao lado. */
export function tester(label, run, describe) {
  const out = h('span.small.dl-test');
  const b = busyButton(label, { size: 'small', iconName: 'gauge' }, async () => {
    out.className = 'small dl-test';
    out.replaceChildren('testando…');
    const r = await run();
    out.className = `small dl-test ${r?.error ? 'err' : 'ok'}`;
    out.replaceChildren(icon(r?.error ? 'alert' : 'check'), r?.error || describe(r));
  });
  return h('div.row.wrap', { style: { gap: '10px', padding: '10px 16px 14px' } }, b, out);
}

export function settingsDownloads({ rerender }) {
  const goals = h('div.ledger');
  // As metas por site vêm do processo principal (os sites do Prowlarr que têm livros + os três conhecidos)
  api.dl.sites().then((r) => {
    const list = r?.sites || [];
    goals.replaceChildren(...list.map((s) => {
      const input = h('input.input.mono', { type: 'number', min: 0, max: 365, value: s.days, style: { width: '84px' }, 'aria-label': `Dias de semeio no ${s.name}` });
      input.addEventListener('change', () => save({ seedGoals: { ...(S.settings.seedGoals || {}), [s.key]: Number(input.value) } }));
      return row(s.name, s.facts.map(([k, v]) => `${k}: ${v}`).join(' · ') || 'sem regra conhecida', h('div.row', { style: { gap: '8px' } }, input, h('span.small.muted', 'dias')));
    }));
  });

  const localOut = h('span.small.dl-test');
  const localField = field('dlLocalDir', { placeholder: '\\\\servidor\\pasta\\download\\complete', mono: true, width: '380px' });
  const guess = busyButton('Procurar sozinho', { size: 'small', iconName: 'search', title: 'Procura na rede a pasta de download do Transmission' }, async () => {
    localOut.className = 'small dl-test';
    localOut.replaceChildren('procurando na rede…');
    const r = await api.dl.guessLocal();
    if (r?.error) { localOut.className = 'small dl-test err'; localOut.replaceChildren(icon('alert'), r.error); return; }
    if (!r.found) { localOut.className = 'small dl-test err'; localOut.replaceChildren(icon('alert'), `Não achei sozinho onde "${r.dir}" aparece neste computador. Escolha a pasta.`); return; }
    if (await save({ dlLocalDir: r.found }, null)) { localField.value = r.found; localOut.className = 'small dl-test ok'; localOut.replaceChildren(icon('check'), `Achei: ${r.found}${r.confirmed ? ` (conferido com ${r.confirmed} download${r.confirmed > 1 ? 's' : ''} que já estão lá)` : ''}`); }
  });
  const pick = button('Escolher pasta…', { size: 'small', iconName: 'folder', onClick: async () => { const r = await api.dl.pickFolder(); if (r?.path && await save({ dlLocalDir: r.path })) localField.value = r.path; } });

  return h('section',
    h('p.small.muted', { style: { margin: 0 } }, 'Os livros aparecem em Buscar livros, baixam no servidor pelo Transmission, entram sozinhos na tela Importar e continuam semeando. Do servidor, nada sai sem você mandar.'),

    h('h2', 'Prowlarr (as fontes)'),
    h('div.card',
      row('Endereço', 'Onde o Prowlarr abre no navegador.', field('prowlarrUrl', { placeholder: 'http://192.168.0.250:9696', mono: true })),
      row('Chave da API', 'No Prowlarr: Settings → General → API Key.', secret('prowlarrKey', { onSaved: rerender })),
      tester('Testar', () => api.dl.testProwlarr(), (r) => `Prowlarr ${r.version} respondeu. Fontes com livros: ${r.sites.length ? r.sites.join(', ') : 'nenhuma (ligue Amigos Share, BJ-Share ou CapybaraBR por lá)'}.`)),

    h('h2', 'Transmission (quem baixa)'),
    h('div.card',
      row('Endereço', 'Onde o Transmission abre no navegador.', field('transmissionUrl', { placeholder: 'http://192.168.0.250:9091', mono: true })),
      row('Usuário', null, field('transmissionUser', { width: '200px' })),
      row('Senha', null, secret('transmissionPassword', { placeholder: 'senha', width: '200px', onSaved: rerender })),
      tester('Testar', () => api.dl.testTransmission(), (r) => `Transmission ${r.version} respondeu. Baixa em "${r.dir}"${r.free != null ? `, com ${formatBytes(r.free)} livres` : ''}.${r.local ? (r.localOk ? '' : ' A pasta deste computador (abaixo) não está acessível agora.') : ' Falta dizer onde essa pasta aparece neste computador (abaixo).'}`),
      row('A pasta de download neste computador', 'Para o Admin ler o que foi baixado: o mesmo lugar em que o Transmission salva, visto daqui (uma pasta de rede).', h('div.col', { style: { gap: '6px', alignItems: 'flex-end' } }, localField, h('div.row', { style: { gap: '6px' } }, guess, pick))),
      h('div', { style: { padding: '0 16px 12px' } }, localOut)),

    h('h2', 'Páginas de verdade (direto no site)'),
    h('p.small.muted', { style: { margin: 0 } }, 'O Prowlarr só entrega o que entrou por último em cada site. Para navegar página por página (e, no CapybaraBR, separar os e-books dos audiolivros), o Admin fala direto com o site usando a chave que você já pôs no Prowlarr. Não precisa preencher nada aqui: os campos servem só se você quiser usar outra chave. O BJ-Share não oferece isso: fica com a busca e as novidades.'),
    h('div.card',
      row('CapybaraBR', 'Em branco, vale a chave que está no Prowlarr.', secret('capybaraKey', { placeholder: 'outra chave (opcional)', onSaved: rerender })),
      tester('Testar', () => api.dl.testCapybara(), (r) => `${r.from === 'prowlarr' ? 'A chave do Prowlarr vale' : 'A chave digitada aqui vale'}.${r.sample ? ` Mais recente: ${r.sample}` : ''}`),
      row('Amigos Share', 'Em branco, vale a chave que está no Prowlarr.', secret('amigosKey', { placeholder: 'outra chave (opcional)', onSaved: rerender })),
      tester('Testar', () => api.dl.testAmigos(), (r) => `${r.from === 'prowlarr' ? 'A chave do Prowlarr vale' : 'A chave digitada aqui vale'}.${r.sample ? ` Mais recente: ${r.sample}` : ''}`)),

    h('h2', 'Semeio'),
    h('p.small.muted', { style: { margin: 0 } }, 'Por quantos dias você quer semear cada livro antes de excluir do servidor. É a sua meta: serve para a contagem na tela Downloads e para o aviso antes de excluir. 0 = sem meta. Nada é excluído sozinho.'),
    h('div.card', goals),

    h('h2', 'Na grade'),
    h('div.card',
      row('Procurar a capa na internet', 'Quando a fonte não manda imagem (BJ-Share), procura pelo título e autor no Google Books e na Open Library. Só o endereço da capa fica guardado.', h('label.switch', h('input', { type: 'checkbox', checked: !!S.settings.dlCoverLookup, onchange: (e) => save({ dlCoverLookup: e.target.checked }) }), h('span'))),
      row('Ocultar os que já tenho', 'Esconde da grade os livros que já estão no acervo.', h('label.switch', h('input', { type: 'checkbox', checked: !!S.settings.dlHideOwned, onchange: (e) => save({ dlHideOwned: e.target.checked }) }), h('span')))));
}
