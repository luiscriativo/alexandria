// Qual foto de uma conversa é a capa de um arquivo postado nela (Fontes do Telegram).
//
// Dois costumes dos canais e grupos:
//   - a capa e, em seguida, o arquivo (foto, arquivo, foto, arquivo…);
//   - um álbum com as capas e, em seguida, os arquivos na mesma ordem (6 fotos, 6 arquivos).
// No segundo, a foto mais próxima de cada arquivo é sempre a última do álbum: todos apareciam com
// a capa do último, e o primeiro arquivo do lote ganhava a capa de outra obra. A foto certa é a
// que está na mesma posição do arquivo dentro do lote.
'use strict';

/**
 * before: as mensagens anteriores ao arquivo, da mais próxima para a mais distante, cada uma
 * 'doc' (outro arquivo), 'photo' (foto de quem postou o arquivo, perto no tempo) ou null (outra
 * coisa, ou mensagem apagada).
 * → a posição em `before` da foto que é a capa, ou -1 se não há.
 *
 * Conta os arquivos colados antes deste (a posição dele no lote) e as fotos coladas antes deles
 * (o álbum). Com mais arquivos do que fotos na frente, a capa era do primeiro: este não tem.
 * Entre os arquivos e as fotos toleram-se até `gap` mensagens de outra coisa (uma legenda, um aviso).
 */
function coverPhotoAt(before, { gap = 2 } = {}) {
  let i = 0;
  let docs = 0;
  while (i < before.length && before[i] === 'doc') { docs++; i++; }
  for (let skipped = 0; i < before.length && before[i] == null && skipped < gap; skipped++) i++;
  const start = i;
  let photos = 0;
  while (i < before.length && before[i] === 'photo') { photos++; i++; }
  if (!photos || docs >= photos) return -1;
  return start + photos - 1 - docs;
}

/** Quantas mensagens para trás é preciso olhar: um lote de até 10 arquivos, a folga e um álbum de até 10 fotos. */
const LOOK_BACK = 22;

module.exports = { coverPhotoAt, LOOK_BACK };
