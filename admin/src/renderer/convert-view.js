// Converter ou juntar no Admin: as obras do acervo, depois de importadas. A janela é a de
// shared/renderer/convert-dialog.js (a mesma do Gerenciar do Zima); aqui fica só o que é do Admin:
// para onde o resultado pode ir.
import { convertDialog as openDialog, watchConvert as watch } from './shared/convert-dialog.js';
import { displayTitle } from './shared/catalog-view.js';
import { workById, FORMAT_NAME } from './state.js';

const cfg = {
  // A conversão é acompanhada pela própria janela: as chamadas não passam pela trava de ações
  api: { ...window.api.convert, on: (channel, fn) => window.api.on(channel, fn) },
  formatName: FORMAT_NAME,
  dest: {
    replace: ['Trocar o arquivo da obra', 'O arquivo novo vai para a fila de envio. O antigo só sai do canal depois que o novo chegou.', 'Os arquivos novos estão na fila de envio. Cada arquivo antigo sai do canal quando o novo chegar.'],
    alternate: ['Guardar como outro formato', 'A obra fica com os dois: o leitor continua abrindo o de hoje e oferece o novo para baixar.', 'Os arquivos novos estão na fila de envio e aparecem na ficha de cada obra como outro formato.'],
    import: ['Virar uma obra nova', 'O arquivo junto entra na importação deste Admin e vira uma obra nova. As obras escolhidas continuam no acervo como estão.', 'O arquivo junto entrou na importação e vira uma obra nova. As obras escolhidas continuam no acervo.'],
    folder: ['Salvar numa pasta', 'O arquivo novo fica no computador. Nada muda no acervo nem no canal.', 'Os arquivos novos estão na pasta. Nada mudou no acervo.'],
  },
  destsFor: (merge) => (merge ? ['import', 'folder'] : ['replace', 'alternate', 'folder']),
};

/** works: os ids das obras do acervo. Sem nada: o andamento ou o último resultado. */
export function convertDialog({ works = [] } = {}) {
  const items = works.map((id) => workById(id)).filter(Boolean).map((w) => ({ key: w.id, workId: w.id, name: displayTitle(w), ext: w.format, size: w.file?.size || 0, pending: !w.file }));
  return openDialog(cfg, { items });
}

export const watchConvert = () => watch(cfg);
