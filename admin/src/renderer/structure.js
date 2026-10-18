// Editor da estrutura de um curso (módulos → aulas → itens): renomear clicando no nome,
// arrastar aulas entre módulos, ocultar, abrir uma aula para ver/editar o que ela tem.
// Usado na revisão da importação e na edição de um curso já enviado — as duas telas mandam
// as mudanças como "operações" (as mesmas que o Claude sugere).
import { h, clear, icon, button, modal, confirmDialog } from './shared/ui.js';
import { KIND_SHORT } from './shared/icons.js';
import { formatBytes, formatClock, plural } from './shared/format.js';
import { richText, plainPreview } from './shared/rich-text.js';

const KIND_ORDER = ['video', 'audio', 'pdf', 'image', 'text', 'file'];
// Os mesmos de admin/src/main/tools.js (convertidos na fila de envio)
const AUDIO_CONVERT = new Set(['wma', 'aiff', 'aif', 'amr', 'ac3', 'ape', 'mka', 'ra', 'au']);
const IMAGE_CONVERT = new Set(['tif', 'tiff', 'heic', 'heif', 'jfif', 'tga', 'ico', 'psd']);
const mainKind = (lesson) => {
  for (const k of KIND_ORDER.slice(0, 5)) if (lesson.items.some((i) => i.kind === k)) return k;
  return lesson.items.length ? 'file' : 'text';
};
const pad2 = (n) => String(n).padStart(2, '0');

export function kindChip(kind) { return h(`span.kind.${kind}`, KIND_SHORT[kind] || 'ARQ'); }

/** Campo que vira input ao clicar; Enter salva, Esc cancela. */
function editable(text, placeholder, onSave, cls = '') {
  const el = h(`button.editable${cls ? `.${cls}` : ''}`, { type: 'button', title: 'Clique para renomear' }, text || h('span.faint', placeholder));
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    const input = h('input.input.inline-input', { value: text || '', placeholder });
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      input.replaceWith(el);
      if (save && v !== (text || '')) await onSave(v);
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      ev.stopPropagation();
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (ev) => ev.stopPropagation());
    el.replaceWith(input);
    input.focus();
    input.select();
  });
  return el;
}

/**
 * @param {object} o
 * @param {(ops: object[]) => Promise<any>} o.onOps
 * @param {'draft'|'course'} o.mode
 * @param {(item, lesson) => Node|null} [o.itemStatus]   status do envio (modo curso)
 * @param {(rel: string) => void} [o.onReveal]          mostrar o arquivo na pasta (modo rascunho)
 * @param {(lesson) => Promise<boolean>} [o.confirmRemove]
 */
export function structureEditor(o) {
  const root = h('div.structure');
  const expanded = new Set();
  let modules = [];
  let dragId = null;

  const run = async (ops) => { await o.onOps(ops); };

  function lessonMeta(l) {
    const parts = [];
    const dur = l.items.reduce((n, i) => n + (i.durationSec || 0), 0);
    const size = l.items.reduce((n, i) => n + (i.size || i.file?.size || 0), 0);
    const extra = Math.max(0, l.items.length - 1);
    if (extra) parts.push(`+${extra} ${extra === 1 ? 'anexo' : 'anexos'}`);
    return { text: parts.join(' · '), dur: dur ? formatClock(dur) : size ? formatBytes(size) : '' };
  }

  function itemRow(item, lesson, mod) {
    const status = o.itemStatus?.(item, lesson) || null;
    return h('div.item-row',
      kindChip(item.kind),
      editable(item.title, 'Sem título', (t) => run([{ op: 'renameItem', lessonId: lesson.id, itemId: item.id, title: t }]), 'grow'),
      item.needsConvert ? h('span.badge.warn', { title: 'Convertido para MP4 antes de enviar' }, `.${item.ext} → mp4`) : null,
      item.bundle ? h('span.badge.info', { title: 'A pasta inteira vai compactada em .zip' }, 'pasta → .zip') : null,
      AUDIO_CONVERT.has(item.ext) ? h('span.badge.warn', { title: 'Esse áudio não toca no Player: vira .m4a no envio' }, `.${item.ext} → m4a`) : null,
      IMAGE_CONVERT.has(item.ext) ? h('span.badge.warn', { title: 'Essa imagem não abre no Player: vira .jpg no envio' }, `.${item.ext} → jpg`) : null,
      item.kind === 'video' && item.size > 2000 * 1024 * 1024 ? h('span.badge.warn', { title: 'Passa de 2 GB: será reduzido na conversão para caber' }, '> 2 GB') : null,
      item.subtitles?.length ? h('span.badge', { title: item.subtitles.map((s) => s.name).join('\n') }, plural(item.subtitles.length, 'legenda', 'legendas')) : null,
      status,
      h('span.mono.faint.small', item.durationSec ? formatClock(item.durationSec) : (item.size || item.file?.size) ? formatBytes(item.size || item.file?.size) : item.kind === 'text' ? `${(item.text || '').length.toLocaleString('pt-BR')} car.` : ''),
      item.kind === 'text' ? button('', { size: 'small', kind: 'ghost', iconName: 'eye', title: 'Ver o texto', onClick: () => showText(item.title || lesson.title, item.text) }) : null,
      item.generated ? h('span.badge.accent', { title: 'Arquivo preparado aqui no app (a pasta original não mudou)' }, 'preparado') : null,
      o.onReveal && item.rel ? button('', { size: 'small', kind: 'ghost', iconName: 'folder-open', title: 'Mostrar na pasta', onClick: () => o.onReveal(item.rel) }) : null,
      lesson.items.length > 1 ? button('', { size: 'small', kind: 'ghost', iconName: 'external', title: 'Virar uma aula própria (logo abaixo desta)', onClick: () => run([{ op: 'splitItem', lessonId: lesson.id, itemId: item.id }]) }) : null,
      button('', { size: 'small', kind: 'ghost', iconName: 'x', title: 'Tirar da aula', onClick: async () => {
        if (o.mode === 'course' && !(await confirmDialog({ title: 'Tirar este item da aula?', message: `"${item.title || KIND_SHORT[item.kind]}" sai do curso e o arquivo é apagado do canal.`, confirmLabel: 'Tirar', danger: true }))) return;
        run([{ op: 'removeItem', lessonId: lesson.id, itemId: item.id }]);
      } }));
  }

  /** Ferramentas da aula: adicionar, compactar, PDF, juntar com a de cima. */
  function lessonTools(l, mod) {
    const li = mod.lessons.indexOf(l);
    const files = l.items.filter((i) => i.path && i.kind !== 'text');
    const pages = l.items.filter((i) => i.kind === 'text' || /^(html?|mhtml|mht)$/.test(i.ext || ''));
    const images = l.items.filter((i) => i.kind === 'image' && i.path);
    const draft = o.mode === 'draft';
    const t = o.tools || {};
    return h('div.lesson-tools',
      t.addFiles ? button('Adicionar arquivos', { size: 'small', iconName: 'plus', onClick: () => t.addFiles(l) }) : null,
      draft && t.zip && files.length ? button('Compactar em .zip', { size: 'small', iconName: 'file-zip', onClick: () => zipDialog(l) }) : null,
      draft && t.pdf && pages.length ? button(pages.length > 1 ? 'Páginas → PDF' : 'Página → PDF', { size: 'small', iconName: 'file-text', title: 'Transforma páginas HTML/textos em PDF (com as imagens da página salva)', onClick: () => t.pdf(l, pages.map((p) => p.id), 'html') }) : null,
      draft && t.pdf && images.length > 1 ? button(`Juntar ${images.length} imagens num PDF`, { size: 'small', iconName: 'image', onClick: () => t.pdf(l, images.map((p) => p.id), 'images') }) : null,
      draft && t.pdf && l.text ? button('Descrição → PDF', { size: 'small', kind: 'ghost', iconName: 'note', title: 'Cria um PDF com a descrição da aula (fica também como texto)', onClick: () => t.pdf(l, [], 'description') }) : null,
      li > 0 ? button('Juntar com a aula de cima', { size: 'small', kind: 'ghost', iconName: 'arrow-up', onClick: () => run([{ op: 'mergeLessons', ids: [mod.lessons[li - 1].id, l.id] }]) }) : null);
  }

  async function zipDialog(l) {
    const files = l.items.filter((i) => i.path && i.kind !== 'text');
    const checks = files.map((it) => ({ it, box: h('input', { type: 'checkbox', checked: it.kind !== 'video' && it.kind !== 'audio' }) }));
    const name = h('input.input', { value: l.title });
    const ok = await modal({
      title: 'Compactar em .zip', iconName: 'file-zip',
      body: h('div.col', { style: { gap: '12px' } },
        h('p.small.muted', 'Os arquivos marcados viram um .zip só, como anexo desta aula. A pasta original não muda.'),
        h('div.col', { style: { gap: '6px' } }, checks.map(({ it, box }) => h('label.row.small', box, kindChip(it.kind), h('span.grow.ellipsis', it.title || it.ext), h('span.mono.faint', formatBytes(it.size || 0))))),
        h('label.field', h('span', 'Nome do .zip'), name)),
      actions: [{ label: 'Cancelar', value: false }, { label: 'Compactar', kind: 'primary', value: true }],
    });
    if (!ok) return;
    const ids = checks.filter((c) => c.box.checked).map((c) => c.it.id);
    if (ids.length) o.tools.zip(l, ids, name.value.trim() || l.title);
  }

  function lessonPanel(l, mod) {
    return h('div.lesson-panel',
      l.items.length ? h('div.items', l.items.map((it) => itemRow(it, l, mod))) : h('div.small.faint', 'Aula só com texto.'),
      lessonTools(l, mod),
      h('div.desc-box',
        h('div.row', h('span.small.faint', 'Descrição da aula'), h('span.spacer'),
          button(l.text ? 'Editar' : 'Escrever', { size: 'small', kind: 'ghost', iconName: 'edit', onClick: () => editText(l) })),
        l.text ? h('div.small.muted.desc-preview', plainPreview(l.text, 260)) : h('div.small.faint', 'Sem descrição.')));
  }

  async function editText(l) {
    const ta = h('textarea.input', { style: { minHeight: '260px' } }, l.text || '');
    const ok = await modal({
      title: 'Descrição da aula', iconName: 'note', wide: true,
      body: h('div.col', h('p.small.muted', 'Texto simples. Use linha em branco entre parágrafos, "- " para listas, "## " para títulos e **negrito**. Links começando com https:// viram clicáveis.'), ta),
      actions: [{ label: 'Cancelar', value: false }, { label: 'Salvar', kind: 'primary', value: true }],
      onOpen: () => ta.focus(),
    });
    if (ok) run([{ op: 'setLessonText', id: l.id, text: ta.value }]);
  }

  function showText(title, text) {
    modal({ title: title || 'Texto', iconName: 'note', wide: true, body: richText(text || ''), actions: [{ label: 'Fechar', value: true }] });
  }

  function lessonRow(l, mod, li) {
    const meta = lessonMeta(l);
    const kind = mainKind(l);
    const isOpen = expanded.has(l.id);
    const convert = l.items.some((i) => i.needsConvert);
    const row = h(`div.lesson${l.hidden ? '.is-hidden' : ''}${isOpen ? '.open' : ''}`, { draggable: true, dataset: { id: l.id } },
      h('span.grip', { title: 'Arraste para mudar de lugar' }, icon('grip')),
      kindChip(kind),
      editable(l.title, 'Sem título', (t) => run([{ op: 'renameLesson', id: l.id, title: t }]), 'grow'),
      l.hidden ? h('span.badge', 'oculta') : null,
      convert ? h('span.badge.warn', 'converter') : null,
      l.text && kind !== 'text' ? h('span.chip.small', { title: plainPreview(l.text, 200) }, icon('note'), 'texto') : null,
      o.lessonStatus?.(l) || null,
      meta.text ? h('span.small.faint', meta.text) : null,
      h('span.mono.faint.small.dur', meta.dur),
      button('', { size: 'small', kind: 'ghost', iconName: l.hidden ? 'eye-off' : 'eye', title: l.hidden ? 'Mostrar no curso' : 'Ocultar do curso (avisos, cupons…)', onClick: (e) => { e.stopPropagation(); run([{ op: 'hideLesson', id: l.id, hidden: !l.hidden }]); } }),
      button('', { size: 'small', kind: 'ghost', iconName: isOpen ? 'chevron-down' : 'chevron-right', title: isOpen ? 'Fechar' : 'Ver o que a aula tem', onClick: (e) => { e.stopPropagation(); toggle(l.id); } }));
    row.addEventListener('click', () => toggle(l.id));
    row.addEventListener('dragstart', (e) => { dragId = l.id; row.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', l.id); });
    row.addEventListener('dragend', () => { dragId = null; row.classList.remove('dragging'); root.querySelectorAll('.drop-before,.drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after')); });
    row.addEventListener('dragover', (e) => {
      if (!dragId || dragId === l.id) return;
      e.preventDefault();
      const r = row.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      row.classList.toggle('drop-after', after);
      row.classList.toggle('drop-before', !after);
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragId || dragId === l.id) return;
      const after = row.classList.contains('drop-after');
      row.classList.remove('drop-before', 'drop-after');
      // Índice final no módulo de destino (descontando a própria aula, se ela já estava nele antes)
      const from = mod.lessons.findIndex((x) => x.id === dragId);
      let index = li + (after ? 1 : 0);
      if (from >= 0 && from < index) index--;
      run([{ op: 'moveLesson', id: dragId, to: mod.id, index }]);
    });
    const wrap = h('div.lesson-wrap', row);
    if (isOpen) wrap.append(lessonPanel(l, mod));
    return wrap;
  }

  function toggle(id) {
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    render();
  }

  function moduleCard(m, mi) {
    const visible = m.lessons.filter((l) => !l.hidden).length;
    const head = h('div.module-head',
      h('span.mono.faint.num', pad2(mi + 1)),
      editable(m.title, 'Aulas sem módulo — clique para dar um nome', (t) => run([{ op: 'renameModule', id: m.id, title: t }]), 'module-title'),
      h('span.spacer'),
      h('span.small.faint', `${plural(visible, 'aula', 'aulas')}${m.lessons.length > visible ? ` · ${m.lessons.length - visible} oculta${m.lessons.length - visible > 1 ? 's' : ''}` : ''}`),
      button('', { size: 'small', kind: 'ghost', iconName: 'arrow-up', title: 'Subir módulo', disabled: mi === 0, onClick: () => run([{ op: 'moveModule', id: m.id, index: mi - 1 }]) }),
      button('', { size: 'small', kind: 'ghost', iconName: 'arrow-down', title: 'Descer módulo', disabled: mi === modules.length - 1, onClick: () => run([{ op: 'moveModule', id: m.id, index: mi + 1 }]) }),
      mi > 0 ? button('', { size: 'small', kind: 'ghost', iconName: 'layers', title: 'Juntar com o módulo de cima', onClick: () => run([{ op: 'mergeModules', ids: [modules[mi - 1].id, m.id] }]) }) : null,
      !m.lessons.length ? button('', { size: 'small', kind: 'ghost', iconName: 'trash', title: 'Apagar módulo vazio', onClick: () => run([{ op: 'deleteModule', id: m.id }]) }) : null);
    // Soltar no cabeçalho: vai para o fim do módulo
    head.addEventListener('dragover', (e) => { if (dragId) { e.preventDefault(); head.classList.add('drop-into'); } });
    head.addEventListener('dragleave', () => head.classList.remove('drop-into'));
    head.addEventListener('drop', (e) => { e.preventDefault(); head.classList.remove('drop-into'); if (dragId) run([{ op: 'moveLesson', id: dragId, to: m.id }]); });
    return h('div.module', head,
      m.lessons.length ? h('div.lessons', m.lessons.map((l, li) => lessonRow(l, m, li))) : h('div.module-empty.small.faint', 'Módulo vazio: arraste aulas para cá.'));
  }

  async function replaceDialog() {
    const find = h('input.input', { placeholder: 'Ex.: - OInimigo.wtf' });
    const rep = h('input.input', { placeholder: 'Deixe vazio para apagar' });
    const scope = h('select.input', h('option', { value: 'titles' }, 'Módulos e aulas'), h('option', { value: 'lessons' }, 'Só as aulas'), h('option', { value: 'all' }, 'Módulos, aulas e itens'));
    const preview = h('div.small.faint');
    const all = () => modules.flatMap((m) => [m.title, ...m.lessons.map((l) => l.title)]);
    find.addEventListener('input', () => {
      const f = find.value.toLowerCase();
      const hits = f ? all().filter((t) => String(t).toLowerCase().includes(f)) : [];
      preview.textContent = f ? `${plural(hits.length, 'nome tem', 'nomes têm')} esse texto${hits[0] ? ` (ex.: "${hits[0]}")` : ''}.` : '';
    });
    const ok = await modal({
      title: 'Localizar e substituir nos nomes', iconName: 'search',
      body: h('div.col', { style: { gap: '12px' } }, h('label.field', h('span', 'Localizar'), find), h('label.field', h('span', 'Substituir por'), rep), h('label.field', h('span', 'Onde'), scope), preview),
      actions: [{ label: 'Cancelar', value: false }, { label: 'Substituir', kind: 'primary', value: true }],
      onOpen: () => find.focus(),
    });
    if (ok && find.value) run([{ op: 'replaceTitles', find: find.value, replace: rep.value, scope: scope.value }]);
  }

  function toolbar() {
    const pages = modules.flatMap((m) => m.lessons.flatMap((l) => l.items.filter((i) => i.path && /^(html?|mhtml|mht)$/.test(i.ext || ''))));
    return h('div.structure-tools',
      button('Localizar e substituir', { size: 'small', kind: 'ghost', iconName: 'search', onClick: replaceDialog }),
      o.mode === 'draft' && o.tools?.allHtmlToPdf && pages.length ? button(`Todas as páginas HTML → PDF (${pages.length})`, { size: 'small', kind: 'ghost', iconName: 'file-text', onClick: () => o.tools.allHtmlToPdf() }) : null);
  }

  function render() {
    clear(root, toolbar(), modules.map(moduleCard),
      h('div.row', button('Novo módulo', { size: 'small', kind: 'ghost', iconName: 'plus', onClick: () => run([{ op: 'newModule', title: 'Novo módulo' }]) }),
        h('span.spacer'),
        modules.some((m) => m.lessons.length) ? button(expanded.size ? 'Fechar todas' : 'Abrir todas', { size: 'small', kind: 'ghost', onClick: () => {
          if (expanded.size) expanded.clear(); else modules.forEach((m) => m.lessons.forEach((l) => expanded.add(l.id)));
          render();
        } }) : null));
  }

  return {
    el: root,
    update(next) { modules = next || []; render(); },
  };
}
