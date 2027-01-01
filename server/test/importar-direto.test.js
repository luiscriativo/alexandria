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

// Uma HQ cuja capa é uma imagem com desenho (as de cor lisa não servem para comparar capas)
async function cbzWithCover(file, { flip = false, bright = 0, width = 300, pages = 2 } = {}) {
  const sharp = require('sharp');
  const { zipFolder } = require('../src/main/shared/zip');
  const { tmpDir } = require('../../scripts/test-tmp');
  const height = Math.round(width * 1.5);
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // degradê da esquerda para a direita (ou ao contrário) com uma faixa em diagonal
      const t = flip ? 1 - x / width : x / width;
      const band = ((x + (flip ? -y : y)) % 90) < 30 ? 40 : 0;
      const v = Math.max(0, Math.min(255, Math.round(t * 200 + band + bright)));
      raw.fill(v, (y * width + x) * 3, (y * width + x) * 3 + 3);
    }
  }
  const src = tmpDir('alexandria-capa-');
  fs.writeFileSync(path.join(src, '00 capa.jpg'), await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 80 }).toBuffer());
  for (let i = 1; i < pages; i++) fs.writeFileSync(path.join(src, `pag ${i}.jpg`), await sharp({ create: { width: 60, height: 90, channels: 3, background: { r: 30 * i, g: 90, b: 120 } } }).jpeg().toBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  fs.utimesSync(file, old, old);
}

test('repetidas: as capas são comparadas — parecidas seguem o tamanho, bem diferentes sugerem manter as duas', async (t) => {
  const s = boot({ auto: true });
  t.after(() => s.core.shutdown());
  await cbzWithCover(path.join(s.entrada, 'Tex 001.cbz'));
  await cbzWithCover(path.join(s.entrada, 'Zagor 005.cbz'), { pages: 5 }); // outro arquivo (mais páginas), a mesma capa
  let st = await s.core.inbox.scan();
  assert.equal(st.auto.saved, 2);

  // Tex: outro scan da MESMA capa (mais claro, outro tamanho). Zagor: outra capa, bem diferente
  await cbzWithCover(path.join(s.entrada, 'Tex 001.cbz'), { bright: 25, width: 420, pages: 3 });
  await cbzWithCover(path.join(s.entrada, 'Zagor 005.cbz'), { flip: true, pages: 4 });
  st = await s.core.inbox.scan();
  assert.deepEqual(st.drafts.map((d) => [d.name, d.duplicateOf.type, d.duplicateOf.action]).sort(), [['Tex 001.cbz', 'version', 'ask'], ['Zagor 005.cbz', 'version', 'ask']]);
  await s.core.inbox.compareCovers();
  const by = Object.fromEntries(s.core.inbox.publicState().drafts.map((d) => [d.name, d.coverMatch]));
  assert.equal(by['Tex 001.cbz'].different, false, `a mesma capa em outro scan: ${by['Tex 001.cbz'].distance} bits`);
  assert.equal(by['Zagor 005.cbz'].different, true, `capas diferentes: ${by['Zagor 005.cbz'].distance} bits`);
  // Não compara de novo o que já comparou
  assert.equal(await s.core.inbox.compareCovers(), 0);
});

test('EPUB cortado no meio (download incompleto) fica na lista com erro, em vez de entrar no acervo', async (t) => {
  const { makeEpub } = require('./helpers');
  const s = boot({ auto: true });
  t.after(() => s.core.shutdown());
  await makeEpub(path.join(s.entrada, 'Livro Bom - Autora.epub'), { title: 'Livro Bom', author: 'Autora' });
  const whole = path.join(s.entrada, 'inteiro.epub');
  await makeEpub(whole, { title: 'Zumbeatles', author: 'Alan Goldsher' });
  const bytes = fs.readFileSync(whole);
  fs.rmSync(whole);
  fs.writeFileSync(path.join(s.entrada, 'Zumbeatles - Alan Goldsher.epub'), bytes.subarray(0, Math.floor(bytes.length * 0.6)));
  fs.utimesSync(path.join(s.entrada, 'Zumbeatles - Alan Goldsher.epub'), old, old);
  const st = await s.core.inbox.scan();
  assert.deepEqual(s.core.store.works.map((w) => w.title), ['Livro Bom'], 'só o EPUB inteiro vai para o acervo');
  assert.equal(st.drafts.length, 1);
  assert.equal(st.drafts[0].name, 'Zumbeatles - Alan Goldsher.epub');
  assert.match(st.drafts[0].error, /corrompido ou incompleto/);
});

// Uma HQ com páginas de desenho de verdade (traço, letras, retícula), para medir pelos pixels.
// stretch: as páginas são reduzidas à metade e ampliadas para o dobro do tamanho (arquivo maior, detalhe menor).
async function comicWithDetail(file, { stretch = false, pages = 4 } = {}) {
  const sharp = require('sharp');
  const { zipFolder } = require('../src/main/shared/zip');
  const { tmpDir } = require('../../scripts/test-tmp');
  const W = 800;
  const H = 1200;
  let seed = 7;
  const r = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const src = tmpDir('alexandria-hq-');
  for (let n = 0; n < pages; n++) {
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#f5f0e2"/><defs><pattern id="d" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3.5" cy="3.5" r="1.7" fill="#2a2a2a"/></pattern></defs>`;
    for (let i = 0; i < 6; i++) {
      const x = 30 + (i % 2) * 385;
      const y = 30 + Math.floor(i / 2) * 390;
      svg += `<rect x="${x}" y="${y}" width="355" height="360" fill="${['#e7d8ae', '#cfe3ea', '#f1c7bd', '#dcdcdc', '#ffffff', '#b9d3c2'][(i + n) % 6]}" stroke="#111" stroke-width="4"/>`;
      if (i % 2 === 0) svg += `<rect x="${x + 170}" y="${y + 40}" width="160" height="190" fill="url(#d)"/>`;
      for (let k = 0; k < 26; k++) svg += `<path d="M${x + r() * 355} ${y + r() * 360} Q${x + r() * 355} ${y + r() * 360} ${x + r() * 355} ${y + r() * 360}" stroke="#111" stroke-width="${0.8 + r() * 2.2}" fill="none"/>`;
      for (let k = 0; k < 4; k++) svg += `<text x="${x + 16}" y="${y + 44 + k * 24}" font-family="Arial, sans-serif" font-weight="700" font-size="16" fill="#111">A MARE SUBIU DE NOVO ${n}${k}</text>`;
    }
    const master = await sharp(Buffer.from(`${svg}</svg>`)).png().toBuffer();
    const page = stretch
      ? await sharp(await sharp(master).resize(W / 2).png().toBuffer()).resize(W * 2, H * 2, { kernel: 'cubic' }).jpeg({ quality: 92 }).toBuffer()
      : await sharp(master).jpeg({ quality: 90 }).toBuffer();
    fs.writeFileSync(path.join(src, `pag ${String(n).padStart(2, '0')}.jpg`), page);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  fs.utimesSync(file, old, old);
}

test('repetidas: as duas versões são medidas — a HQ ampliada perde para a nítida, o livro convertido de PDF perde para o bem montado', async (t) => {
  const { makeEpub } = require('./helpers');
  const s = boot({ auto: true });
  t.after(() => s.core.shutdown());
  const SENT = 'Era uma vez um reino distante, onde os rios corriam devagar e as tardes demoravam a acabar.';
  const whole = Array.from({ length: 60 }, () => `<p>${SENT} ${SENT}</p>`).join('');
  // Convertido de PDF: as mesmas frases, cada linha num parágrafo
  const words = `${SENT} ${SENT}`.split(' ');
  const lines = [];
  for (let i = 0; i < words.length; i += 7) lines.push(words.slice(i, i + 7).join(' '));
  const cut = Array.from({ length: 60 }, () => lines.map((l) => `<p>${l}</p>`).join('')).join('');
  const book = async (chapter) => { const f = path.join(s.entrada, 'O Reino Distante - Ana Lima.epub'); await makeEpub(f, { title: 'O Reino Distante', author: 'Ana Lima', chapter }); fs.utimesSync(f, old, old); };

  // No acervo: a HQ nítida e o livro convertido de PDF
  await comicWithDetail(path.join(s.entrada, 'Tex 001.cbz'));
  await book(cut);
  let st = await s.core.inbox.scan();
  assert.equal(st.auto.saved, 2);
  // Chegam: a HQ de página duas vezes maior (ampliada a partir de uma pequena) e o livro bem montado
  await comicWithDetail(path.join(s.entrada, 'Tex 001.cbz'), { stretch: true });
  await book(whole);
  st = await s.core.inbox.scan();
  assert.deepEqual(st.drafts.map((d) => [d.name, d.duplicateOf.type, d.duplicateOf.action]).sort(), [['O Reino Distante - Ana Lima.epub', 'version', 'ask'], ['Tex 001.cbz', 'version', 'ask']]);

  await s.core.inbox.measureVersions();
  const by = Object.fromEntries(s.core.inbox.publicState().drafts.map((d) => [d.name, d]));
  const hq = by['Tex 001.cbz'].quality;
  assert.equal(hq.state, 'done');
  assert.equal(hq.verdict.better, 'old', hq.verdict.why);
  assert.match(hq.verdict.why, /mais detalhe de verdade/);
  assert.deepEqual(hq.fresh.warnings.map((w) => w.text), ['Ampliada ou borrada']);
  assert.equal(hq.fresh.lines.find((l) => l[0] === 'Página')[1], '1600 × 2400 px');
  // As páginas de amostra chegam à tela como endereços, e o servidor sabe qual arquivo é cada uma
  assert.equal(hq.pair.matched, true);
  assert.match(hq.pair.old.url, /^\/media\/rascunho\/[^/]+\/amostra-antiga\?v=/);
  assert.equal(hq.pair.old.file, undefined);
  for (const side of ['antiga', 'nova']) assert.ok(fs.existsSync(s.core.mediaFile('amostra', `${by['Tex 001.cbz'].id}/${side}`)), `amostra ${side}`);
  assert.equal(s.core.mediaFile('amostra', `${by['Tex 001.cbz'].id}/outra`), null);

  const livro = by['O Reino Distante - Ana Lima.epub'].quality;
  assert.equal(livro.verdict.better, 'new', livro.verdict.why);
  assert.match(livro.verdict.why, /acabam no meio da frase/);
  assert.equal(livro.pair, null);
  assert.deepEqual(livro.old.warnings.map((w) => w.text), ['Parágrafos quebrados']);

  // Escolhido o que fica, a comparação sai junto com o rascunho
  await s.core.inbox.resolve(by['Tex 001.cbz'].id, 'keep');
  assert.deepEqual(s.core.inbox.publicState().drafts.map((d) => d.name), ['O Reino Distante - Ana Lima.epub']);
});
