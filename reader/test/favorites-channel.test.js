// O arquivo dos favoritos no canal, com o serviço de verdade do Telegram (sem conectar): fica aqui
// e não em shared/test porque precisa da biblioteca do Telegram instalada.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TelegramService } = require('../src/main/shared/telegram');
const { FAVORITES_DOC } = require('../src/main/shared/favorites-sync');

test('no Telegram de verdade, o arquivo dos favoritos não toma a fixação do progresso', async () => {
  const sent = [];
  let pins = 0;
  const main = new TelegramService({ getConfig: () => ({}), saveSession: () => {} });
  for (const second of [false, true]) {
    const tg = main.secondary();
    tg.docName = second ? FAVORITES_DOC : 'alexandria-leitura.json.gz';
    if (second) tg.secondDoc = true;
    tg._requireClient = () => ({ sendFile: async (_c, o) => { sent.push(o.file.name); return { id: sent.length }; } });
    tg._requireChannel = () => ({});
    tg._pinQuietly = async () => { pins++; };
    await tg.writeCatalog(Buffer.from('x'), 'legenda', null);
  }
  assert.deepEqual(sent, ['alexandria-leitura.json.gz', FAVORITES_DOC]);
  assert.equal(pins, 1);
});
