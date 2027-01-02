// Converter ou juntar no Gerenciar: as obras do acervo que estão no HD. A janela é a de
// shared/convert-dialog.js (a mesma do Admin); aqui fica só o que é do servidor.
import { api } from './api.js';
import { convertDialog, watchConvert as watch } from './shared/convert-dialog.js';
import { displayTitle } from './shared/catalog-view.js';

const FORMAT_NAME = { pdf: 'PDF', epub: 'EPUB', mobi: 'MOBI', azw3: 'AZW3', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cb7: 'CB7', cbt: 'CBT' };

const cfg = {
  api: { run: (spec) => api.convert.run(spec), state: () => api.convert.state(), cancel: () => api.convert.cancel(), dismiss: () => api.convert.dismiss(), on: (channel, fn) => api.on(channel, fn) },
  formatName: FORMAT_NAME,
  dest: {
    replace: ['Trocar o arquivo da obra', 'O arquivo novo passa a ser o da obra. O antigo vai para a lixeira da biblioteca, onde fica 30 dias.', 'Cada obra ficou com o arquivo novo; o antigo está na lixeira da biblioteca (30 dias).'],
    alternate: ['Guardar como outro formato', 'A obra fica com os dois arquivos na pasta dela: o de hoje continua sendo o aberto para ler.', 'Os arquivos novos estão na pasta de cada obra, como outro formato.'],
    entrada: ['Virar uma obra nova', 'O arquivo junto vai para a pasta entrada e vira uma obra nova. As obras escolhidas continuam no acervo.', 'O arquivo junto está na entrada e entra no acervo como uma obra nova: confira a ficha dela em Importar ou no Acervo.'],
  },
  destsFor: (merge) => (merge ? ['entrada'] : ['replace', 'alternate']),
};

/** works: as obras do acervo (com arquivo no HD) a converter ou juntar. */
export function convertWorks(works) {
  const items = works.filter((w) => w?.local).map((w) => ({ key: w.id, workId: w.id, name: displayTitle(w), ext: w.format, size: w.local?.size || 0, pending: !!w.missing }));
  return convertDialog(cfg, { items });
}

export const watchConvert = () => watch(cfg);
