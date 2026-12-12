// Guardar direto: o que chega à entrada e não espera uma decisão vai para o acervo assim que é
// lido. Na lista da importação fica só o que precisa de você.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeCbz, makePdf, boot, tree } = require('./helpers');

const old = new Date(Date.now() - 3600 * 1000);
const trash = (s) => { try { return fs.readdirSync(path.join(s.libraryDir, 'lixeira')); } catch { return []; } };

test('guardar direto: obras novas entram no acervo na hora; erro e repetida para escolher ficam na lista', async (t) => {
  const s = boot({ auto: true });
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  await makeCbz(path.join(s.entrada, 'Zagor 005.cbz'), { color: { r: 10, g: 140, b: 60 } });
  fs.writeFileSync(path.join(s.entrada, 'estragado.cbz'), 'isto não é um zip');
  fs.utimesSync(path.join(s.entrada, 'estragado.cbz'), old, old);
  const seen = [];
  s.core.inbox.on('draft', (d) => seen.push(d.name));

  let st = await s.core.inbox.scan();
  assert.deepEqual(s.core.store.works.map((w) => w.series).sort(), ['Tex', 'Zagor']);
  assert.deepEqual([st.auto.saved, st.auto.same, st.auto.failed, st.auto.error], [2, 0, [], null]);
  assert.deepEqual(st.drafts.map((d) => d.name), ['estragado.cbz'], 'só o que precisa de você fica na lista');
  assert.deepEqual(seen, ['estragado.cbz'], 'as que foram direto nem passam pela lista da tela');
  assert.deepEqual(tree(s.entrada), ['estragado.cbz']);

  // Outra versão de uma obra que já entrou (mesmo formato, outro arquivo): espera a escolha
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'), { pages: 5 });
  // A cópia exata de outra: não entra de novo, vai para a lixeira sem perguntar
  const zagor = s.core.store.works.find((w) => w.series === 'Zagor');
  fs.copyFileSync(path.join(s.core.store.dirOf(zagor), zagor.local.file), path.join(s.entrada, 'zagor de novo.cbz'));
  fs.utimesSync(path.join(s.entrada, 'zagor de novo.cbz'), old, old);
  st = await s.core.inbox.scan();
  assert.equal(s.core.store.works.length, 2, 'nenhuma obra a mais');
  assert.deepEqual([st.auto.saved, st.auto.same], [0, 1]);
  assert.equal(trash(s).length, 1);
  const ask = st.drafts.find((d) => d.name === 'Tex 001.cbz');
  assert.deepEqual([ask.duplicateOf.type, ask.duplicateOf.action], ['version', 'ask']);
  assert.deepEqual(st.drafts.map((d) => d.name).sort(), ['Tex 001.cbz', 'estragado.cbz']);

  // Escolhido "fica o novo": é guardado na hora, sem outro clique
  const r = await s.core.invoke('import:resolve', [ask.id, 'replace']);
  assert.equal(r.ok, true);
  assert.equal(r.auto.replaced, 1);
  assert.deepEqual(r.state.drafts.map((d) => d.name), ['estragado.cbz']);
  assert.equal(s.core.store.works.find((w) => w.series === 'Tex').pages, 5);
  assert.deepEqual(tree(s.entrada), ['estragado.cbz']);
});

test('guardar direto: o PDF lido antes do CBZ da mesma HQ não fica como principal', async (t) => {
  const s = boot({ auto: true });
  t.after(() => s.core.shutdown());
  // A pasta "a" é lida antes da "b": o PDF vira a obra e o CBZ chega depois
  makePdf(path.join(s.entrada, 'a', 'Tex 012.pdf'));
  await makeCbz(path.join(s.entrada, 'b', 'Tex 012.cbz'));
  const st = await s.core.inbox.scan();
  assert.deepEqual(st.drafts, []);
  assert.deepEqual([st.auto.saved, st.auto.extras], [1, 1]);
  assert.equal(s.core.store.works.length, 1, 'uma obra só, com os dois formatos');
  const w = s.core.store.works[0];
  assert.equal(w.format, 'cbz', 'o formato melhor para ler é o principal, como quando chegam juntos');
  assert.deepEqual(w.local.alternates.map((a) => a.format), ['pdf']);
  assert.deepEqual(tree(s.entrada), []);

  // Obra que já estava no acervo antes desta busca não muda de principal sozinha
  const s2 = boot({ auto: true });
  t.after(() => s2.core.shutdown());
  makePdf(path.join(s2.entrada, 'Zagor 005.pdf'));
  await s2.core.inbox.scan();
  await makeCbz(path.join(s2.entrada, 'Zagor 005.cbz'));
  const st2 = await s2.core.inbox.scan();
  assert.equal(st2.auto.extras, 1);
  assert.equal(s2.core.store.works[0].format, 'pdf');
  assert.deepEqual(s2.core.store.works[0].local.alternates.map((a) => a.format), ['cbz']);
});

test('guardar direto: o que falhou ao guardar fica na lista e não é tentado de novo sozinho', async (t) => {
  const s = boot({ auto: true });
  t.after(() => s.core.shutdown());
  await makeCbz(path.join(s.entrada, 'Tex 001.cbz'));
  const real = s.core.store.addFromDraft.bind(s.core.store);
  let calls = 0;
  s.core.store.addFromDraft = async () => { calls++; throw new Error('disco cheio de mentira'); };
  let st = await s.core.inbox.scan();
  assert.equal(st.auto.failed.length, 1);
  assert.equal(st.drafts.length, 1);
  assert.match(st.drafts[0].saveError, /disco cheio/);
  st = await s.core.inbox.scan();
  assert.equal(calls, 1, 'não insiste sozinho');
  // O botão "Guardar no acervo" continua valendo para o que ficou
  s.core.store.addFromDraft = real;
  const r = await s.core.inbox.commit([]);
  assert.equal(r.saved, 1);
  assert.deepEqual(s.core.inbox.publicState().drafts, []);
});
