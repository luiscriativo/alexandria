// Os downloads das Fontes do Telegram, do jeito que a página Downloads mostra: o mesmo caminho dos
// outros (baixando → importação → fila de envio → acervo), numa palavra por etapa.
import { S } from './state.js';
import { formatBytes } from './shared/format.js';

export const tgDownloads = () => S.tgs?.st?.downloads || [];

/**
 * Em que etapa o download está: wait (espera a vez) | down (baixando) | reading (lido pela
 * importação, ou a caminho da fila) | you (espera uma escolha sua em Importar) | failed | upload
 * (subindo para o canal) | stuck (envio com erro ou parado) | done (no acervo) | none (nada novo
 * entrou) | zima | canceled | got (baixado, sem saber mais).
 */
export function tgStep(d) {
  if (d.state === 'waiting') return 'wait';
  if (d.state === 'downloading') return 'down';
  if (d.state === 'importing') return 'reading';
  if (d.state === 'error') return 'failed';
  if (d.state === 'canceled') return 'canceled';
  const a = d.after;
  if (!a || a.state === 'unknown') return 'got';
  if (a.state === 'importing') return a.reading ? 'reading' : 'you';
  return { pending: 'upload', attention: 'stuck', done: 'done', none: 'none', zima: 'zima' }[a.state] || 'got';
}

export const tgNeedsYou = (d) => ['you', 'failed', 'stuck'].includes(tgStep(d));
export const tgActive = (d) => ['wait', 'down', 'reading', 'upload'].includes(tgStep(d));

/** Rótulo e cor do selo de cada etapa. */
export const TG_BADGE = {
  wait: ['Na fila', ''], down: ['Baixando', 'accent'], reading: ['Entrando na importação', 'accent'], you: ['Precisa de você', 'warn'],
  failed: ['Falhou', 'err'], upload: ['Enviando ao canal', 'accent'], stuck: ['Envio com pendência', 'warn'], done: ['No acervo', 'ok'],
  none: ['Nada novo', ''], zima: ['No Zima', 'ok'], canceled: ['Cancelado', ''], got: ['Baixado', ''],
};

const WHY = {
  ask: 'é repetida ou parece uma obra do acervo: escolha em Importar o que fazer',
  error: 'a importação não conseguiu ler o arquivo',
  big: 'passa do limite de tamanho do Telegram',
  failed: 'o acervo recusou os dados desta obra: corrija em Importar',
  waiting: 'espera outra obra da lista de Importar',
  review: 'está na lista de Importar, esperando você enviar',
};

/** O que está acontecendo, em uma frase curta. */
export function tgDetail(d) {
  const a = d.after || {};
  switch (tgStep(d)) {
    case 'wait': return 'espera a vez de baixar';
    case 'down': return `${d.size ? Math.floor((d.done / d.size) * 100) : 0}% de ${formatBytes(d.size)}`;
    case 'reading': return d.state === 'importing' ? 'baixado; entra na importação em instantes' : 'sendo lido pela importação';
    case 'you': return WHY[a.why] || WHY.review;
    case 'failed': return d.error || 'não foi possível baixar';
    case 'upload': return 'subindo para o canal';
    case 'stuck': return 'há arquivos com erro ou parados na fila de envio';
    case 'done': return a.works > 1 ? `${a.works} obras no acervo` : a.title ? `no acervo como "${a.title}"` : 'está no acervo';
    case 'none': return 'nada novo entrou no acervo: já estava lá, ou você descartou na importação';
    case 'zima': return 'copiado para a biblioteca do Zima';
    case 'canceled': return 'você cancelou';
    default: return 'baixado';
  }
}
