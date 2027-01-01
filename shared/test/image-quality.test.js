// Qualidade de uma página: o que o cabeçalho diz (image-probe.js) e o que os pixels mostram
// (image-quality.js). As páginas de teste são desenhadas e salvas de verdade (sharp), dos jeitos
// que aparecem nas fontes: nítida, esticada, muito comprimida, regravada.
const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { probeImage, findImage } = require('../main/image-probe');
const { pageMetrics, judgePage, grayOfRgba, scaleOfFine } = require('../main/image-quality');
const { fakeJpeg } = require('../../scripts/quality-fixtures');

const W = 1000;
const H = 1536;

function rnd(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

/** Uma página de HQ de mentira: quadros, traço, letras e retícula. */
function pageSvg(seed) {
  const r = rnd(seed);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#f5f0e2"/><defs><pattern id="d" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3.5" cy="3.5" r="1.7" fill="#2a2a2a"/></pattern></defs>`;
  for (let i = 0; i < 6; i++) {
    const x = 40 + (i % 2) * 480;
    const y = 40 + Math.floor(i / 2) * 498;
    s += `<rect x="${x}" y="${y}" width="440" height="458" fill="${['#e7d8ae', '#cfe3ea', '#f1c7bd', '#dcdcdc', '#ffffff', '#b9d3c2'][i]}" stroke="#111" stroke-width="4"/>`;
    if (i % 2 === 0) s += `<rect x="${x + 220}" y="${y + 40}" width="200" height="230" fill="url(#d)"/>`;
    for (let k = 0; k < 30; k++) s += `<path d="M${x + r() * 440} ${y + r() * 458} Q${x + r() * 440} ${y + r() * 458} ${x + r() * 440} ${y + r() * 458}" stroke="#111" stroke-width="${0.8 + r() * 2.2}" fill="none"/>`;
    for (let k = 0; k < 4; k++) s += `<text x="${x + 20}" y="${y + 50 + k * 26}" font-family="Arial, sans-serif" font-weight="700" font-size="17" fill="#111">A MARE SUBIU DE NOVO ${Math.floor(r() * 999)}</text>`;
  }
  return `${s}</svg>`;
}

let master;
const page = async () => { master = master || await sharp(Buffer.from(pageSvg(42))).png().toBuffer(); return master; };

async function measure(buf) {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const m = pageMetrics(grayOfRgba(data, info.width, info.height), info.width, info.height);
  return { m, j: judgePage(m) };
}

test('cabeçalho do JPEG: tamanho, qualidade com que foi salvo, cores reduzidas e tons de cinza', async () => {
  for (const q of [95, 85, 70, 50, 30, 15]) {
    const real = probeImage(await sharp(await page()).jpeg({ quality: q }).toBuffer());
    assert.equal(real.type, 'jpeg');
    assert.equal(`${real.width}x${real.height}`, `${W}x${H}`);
    assert.ok(Math.abs(real.quality - q) <= 3, `qualidade ${q}: leu ${real.quality}`);
    assert.equal(real.lossless, false);
  }
  assert.equal(probeImage(await sharp(await page()).jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer()).sub, '4:4:4');
  assert.equal(probeImage(await sharp(await page()).jpeg({ quality: 90 }).toBuffer()).sub, '4:2:0');
  const gray = probeImage(await sharp(await page()).toColourspace('b-w').jpeg({ quality: 80 }).toBuffer());
  assert.equal(gray.gray, true);
  assert.equal(gray.sub, 'gray');
});

test('cabeçalho: PNG e WebP dizem se há perda; o que não é imagem devolve null', async () => {
  const png = probeImage(await sharp(await page()).png().toBuffer());
  assert.deepEqual([png.type, png.width, png.height, png.lossless], ['png', W, H, true]);
  const webp = probeImage(await sharp(await page()).webp({ quality: 70 }).toBuffer());
  assert.equal(webp.type, 'webp');
  assert.equal(`${webp.width}x${webp.height}`, `${W}x${H}`);
  assert.equal(probeImage(Buffer.from('isto não é uma imagem, é só um texto comprido o bastante')), null);
  assert.equal(probeImage(Buffer.alloc(10)), null);
});

test('cabeçalho comprido (EXIF, perfil de cor): avisa que falta ler mais; com mais, lê', () => {
  const jpg = fakeJpeg(1988, 3056, { quality: 88, pad: 60000, bytes: 90000 });
  assert.equal(probeImage(jpg.subarray(0, 24 * 1024)), null, 'o tamanho ainda não apareceu');
  const full = probeImage(jpg);
  assert.deepEqual([full.width, full.height, full.quality, !!full.partial], [1988, 3056, 88, false]);
  // O tamanho apareceu, mas o pedaço acabou antes do fim do cabeçalho
  const cut = probeImage(fakeJpeg(800, 1200, { quality: 70 }).subarray(0, 180));
  assert.equal(cut.partial, true);
});

test('achar uma imagem guardada no meio de um arquivo (página de CBR sem compressão)', async () => {
  const jpg = await sharp(await page()).resize(300).jpeg().toBuffer();
  const png = await sharp(await page()).resize(200).png().toBuffer();
  const blob = Buffer.concat([Buffer.alloc(5000, 0x41), jpg, Buffer.alloc(700, 0x42), png]);
  assert.equal(findImage(blob), 5000);
  assert.equal(findImage(blob, 5001 + jpg.length - 10) >= 5000 + jpg.length + 700, true);
  assert.equal(probeImage(blob.subarray(findImage(blob))).width, 300);
  assert.equal(findImage(Buffer.alloc(4000, 0x41)), -1);
});

test('página nítida: o detalhe é o do tamanho declarado, com ou sem compressão leve', async () => {
  for (const make of [(p) => sharp(p).png().toBuffer(), (p) => sharp(p).jpeg({ quality: 92 }).toBuffer(), (p) => sharp(p).jpeg({ quality: 78 }).toBuffer()]) {
    const { m, j } = await measure(await make(await page()));
    assert.equal(j.scale, 1, `detalhe ${m.fine}`);
    assert.equal(j.soft, false);
    assert.equal(j.blocky, false, `blocos ${m.blocking}`);
  }
});

test('página esticada: o arquivo diz um tamanho, o detalhe é de outro', async () => {
  const from = async (f) => sharp(await sharp(await page()).resize(Math.round(W * f)).png().toBuffer()).resize(W, H, { kernel: 'cubic' }).jpeg({ quality: 92 }).toBuffer();
  const half = await measure(await from(0.5));
  assert.equal(half.j.soft, true, `de 50%: detalhe ${half.m.fine}`);
  assert.ok(half.j.scale >= 0.38 && half.j.scale <= 0.55, `de 50%: leu ${half.j.scale}`);
  const third = await measure(await from(0.33));
  assert.ok(third.j.scale < half.j.scale && third.j.scale <= 0.4, `de 33%: leu ${third.j.scale}`);
  const twoThirds = await measure(await from(0.67));
  assert.ok(twoThirds.j.scale > half.j.scale && twoThirds.j.scale < 0.8, `de 67%: leu ${twoThirds.j.scale}`);
  // Ampliação "linear" (deixa quinas que parecem detalhe): ainda assim a nota cai
  const linear = await measure(await sharp(await sharp(await page()).resize(W / 2).png().toBuffer()).resize(W, H, { kernel: 'linear' }).jpeg({ quality: 92 }).toBuffer());
  assert.ok(linear.j.scale <= 0.7, `linear de 50%: leu ${linear.j.scale}`);
  // Ampliação que só repete os pixels: as bordas são degraus nítidos, mas o detalhe é o da metade
  const doubled = await measure(await sharp(await sharp(await page()).resize(W / 2).png().toBuffer()).resize(W, H, { kernel: 'nearest' }).jpeg({ quality: 92 }).toBuffer());
  assert.equal(doubled.j.soft, true, `dobrada: pares ${doubled.m.pairing}`);
  assert.equal(doubled.j.blocky, false, 'os degraus de 2 em 2 pixels não são compressão');
  // Reduzir de verdade (sem esticar de volta) não é defeito: a página menor é nítida no tamanho dela
  const honest = await measure(await sharp(await page()).resize(Math.round(W * 0.6)).jpeg({ quality: 88 }).toBuffer());
  assert.equal(honest.j.scale, 1);
});

test('compressão forte: os degraus aparecem, mesmo depois de regravada em qualidade alta ou em PNG', async () => {
  const strong = await sharp(await page()).jpeg({ quality: 24 }).toBuffer();
  assert.equal((await measure(strong)).j.blocky, true);
  const resaved = await sharp(strong).jpeg({ quality: 95 }).toBuffer();
  assert.ok(probeImage(resaved).quality >= 93, 'o cabeçalho só conta o último salvamento');
  assert.equal((await measure(resaved)).j.blocky, true, 'os pixels contam o que houve antes');
  assert.equal((await measure(await sharp(strong).png().toBuffer())).j.blocky, true);
  assert.equal((await measure(await sharp(await page()).jpeg({ quality: 90 }).toBuffer())).j.blocky, false);
});

test('página em branco ou pequena demais: nada se conclui', () => {
  const blank = pageMetrics(new Uint8Array(800 * 1200).fill(245), 800, 1200);
  assert.equal(judgePage(blank).unknown, true);
  assert.equal(judgePage(blank).soft, false);
  assert.equal(judgePage(pageMetrics(new Uint8Array(40 * 40), 40, 40)).unknown, true);
  assert.equal(judgePage(null).unknown, true);
  // A tabela que converte a medida em fração do tamanho é crescente e fica entre 0,2 e 1
  let last = 0;
  for (let v = 0.05; v <= 0.4; v += 0.005) { const s = scaleOfFine(v); assert.ok(s >= last && s >= 0.2 && s <= 1); last = s; }
});
