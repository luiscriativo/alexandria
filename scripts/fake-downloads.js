// Prowlarr, Transmission, CapybaraBR e Amigos Share de mentira, num servidor só, para testar a
// tela Buscar livros e a tela Downloads sem tocar no servidor de verdade (testes e demonstração).
//
//   node scripts/fake-downloads.js [porta] [pasta-de-download]
//
// - Prowlarr:      <base>/api/v1/...            chave "demo"
// - Transmission:  <base>/transmission/rpc      "baixa" em alguns segundos e grava um EPUB de verdade na pasta
// - CapybaraBR:    <base>/capy/api/torrents/filter     chave "demo", com páginas
// - Amigos Share:  <base>/amigos/api/v1/torrents       chave "demo", com páginas
// Os títulos são do formato real de cada site (colhidos do Prowlarr em 13/12/2026).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// ── EPUB mínimo e válido (ZIP sem compressão) ────────────────────────────

const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (buf) => { if (zlib.crc32) return zlib.crc32(buf); let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };

function zipStored(files) {
  const parts = []; const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name, 'utf8'); const d = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'); const crc = crc32(d);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt32LE(crc, 14); head.writeUInt32LE(d.length, 18); head.writeUInt32LE(d.length, 22); head.writeUInt16LE(n.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(d.length, 20); cd.writeUInt32LE(d.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(offset, 42);
    parts.push(head, n, d); central.push(cd, n);
    offset += 30 + n.length + d.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function makeEpub(title, author) {
  const id = crypto.createHash('sha1').update(`${title}|${author}`).digest('hex');
  return zipStored([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['OEBPS/content.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:fake:${id}</dc:identifier><dc:title>${esc(title)}</dc:title>${author ? `<dc:creator>${esc(author)}</dc:creator>` : ''}<dc:language>pt</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest><spine><itemref idref="c1"/></spine></package>`],
    ['OEBPS/nav.xhtml', '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Sumário</title></head><body><nav epub:type="toc"><ol><li><a href="c1.xhtml">Capítulo 1</a></li></ol></nav></body></html>'],
    ['OEBPS/c1.xhtml', `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1><p>Livro de demonstração (${id}).</p></body></html>`],
  ]);
}

// ── .torrent de mentira ──────────────────────────────────────────────────

const benc = (v) => (Buffer.isBuffer(v) ? Buffer.concat([Buffer.from(`${v.length}:`), v]) : typeof v === 'number' ? Buffer.from(`i${v}e`) : typeof v === 'string' ? benc(Buffer.from(v, 'utf8'))
  : Array.isArray(v) ? Buffer.concat([Buffer.from('l'), ...v.map(benc), Buffer.from('e')]) : Buffer.concat([Buffer.from('d'), ...Object.keys(v).sort().flatMap((k) => [benc(k), benc(v[k])]), Buffer.from('e')]));

/** { name, length, tracker, title, author } → .torrent (o nome do arquivo é o que o Transmission "baixa"). */
function makeTorrent(meta) {
  return benc({ announce: `https://${meta.tracker}/announce/XXXX`, comment: JSON.stringify({ title: meta.title, author: meta.author }), info: { length: meta.length, name: meta.name, 'piece length': 262144, pieces: crypto.createHash('sha1').update(meta.name).digest() } });
}

function readTorrent(buf) {
  const text = buf.toString('latin1');
  const name = /4:name(\d+):/.exec(text);
  const at = name ? name.index + name[0].length : -1;
  const comment = /7:comment(\d+):/.exec(text);
  let extra = {};
  if (comment) { try { extra = JSON.parse(buf.subarray(comment.index + comment[0].length, comment.index + comment[0].length + Number(comment[1])).toString('utf8')); } catch { /* sem comentário */ } }
  const tracker = /8:announce(\d+):https:\/\/([^/]+)\//.exec(text)?.[2] || 'tracker.exemplo';
  return { name: at >= 0 ? buf.subarray(at, at + Number(name[1])).toString('utf8') : 'download', length: Number(/6:lengthi(\d+)e/.exec(text)?.[1] || 0), tracker, ...extra };
}

// ── Catálogo de mentira ──────────────────────────────────────────────────

const P = 'https://amigos-share.club/storage/torrent-images/';
// [nome do torrent, título, autor, MB, enviando, capa]
const AMIGOS = [
  ['As bactérias que nos curam (Alexandra Vasconcelos).epub', 'As bactérias que nos curam', 'Alexandra Vasconcelos', 10.7, 1, `${P}5f/5f5311b5587edb8bd4c919413a2a16eb85d18f02.webp`],
  ['Paraíso Perdido - Filhos do Éden Vol. 3 - Eduardo Spohr.epub', 'Paraíso Perdido', 'Eduardo Spohr', 3.6, 3, `${P}1e/1e715196d68d091d44096e2e89538d42bd7b7c5e.webp`],
  ['Filhos do eden Herdeiros de Atlantida - Eduardo Spohr.epub', 'Herdeiros de Atlântida', 'Eduardo Spohr', 1.6, 4, `${P}14/1467f23b4427622b56c887d3cab88f148723a734.webp`],
  ['Anjos da Morte - Eduardo Spohr.epub', 'Anjos da Morte', 'Eduardo Spohr', 2.3, 3, `${P}dc/dc12bbf29451611af5ee502969a202ace67dfd50.webp`],
  ['Xiran Jay Zhao - Viuva de ferro.epub', 'Viúva de Ferro', 'Xiran Jay Zhao', 1.1, 2, `${P}eb/eb570af34b2353fbba1c107ef50e2b6bf72fab37.webp`],
  ['Tess Stimson - Ex_Mulher.epub', 'Ex-Mulher', 'Tess Stimson', 1.3, 2, `${P}d6/d6563af5168d0077afedde74895ad7f5478ea516.webp`],
  ['Susan Mallery - Três irmãs e um recomeço.epub', 'Três irmãs e um recomeço', 'Susan Mallery', 1.2, 2, `${P}a0/a04a0cdedb5ab7c8ebce3d123e1caf40c9e62ea4.webp`],
  ['Neal Shusterman - {Scythe #3} O Timbre.epub', 'O Timbre', 'Neal Shusterman', 1.4, 2, `${P}42/42216cb2e6ae6869251b38536b6dce8b36370c43.webp`],
  ['Arthur Conan Doyle - Sherlock Holmes - The Complete Collection', 'Sherlock Holmes: The Complete Collection', 'Arthur Conan Doyle', 6.7, 1, `${P}42/421a9b4a09db0348edf3c39a31bcad13e0f8a887.webp`],
  ['Contabilidade Gerencial - 14ed - Ray Garrison.pdf', 'Contabilidade Gerencial', 'Ray Garrison', 27.2, 1, `${P}c0/c08eb45bc7249065c84b14779bcd53640bafdfbc.webp`],
  ['José de Alencar - O Guarani.epub', 'O Guarani', 'José de Alencar', 0.9, 6, ''],
  ['J.K. Rowling - Harry Potter: A Coleção Completa em Inglês', 'Harry Potter: A Coleção Completa', 'J.K. Rowling', 5.8, 2, `${P}3c/3cde7d6a9c561b502c6a8c2372a8bf835bd15d02.webp`],
];
const BJ = [
  ['Psicologias - Ana Mercês Bahia Bock', 'Psicologias', 'Ana Mercês Bahia Bock', 12.6, 11],
  ['Lacerda - Mário Magalhães', 'Lacerda', 'Mário Magalhães', 11.2, 14],
  ['Orixas_ Os Deuses que Habitam e - Reginaldo Prandi.epub', 'Orixás: Os Deuses que Habitam em Nós', 'Reginaldo Prandi', 1.3, 16],
  ['Voce Nunca Viu o Mal de Verdade - Ruan Lisboa.epub', 'Você Nunca Viu o Mal de Verdade', 'Ruan Lisboa', 4.2, 21],
  ['Em Busca de Tolkien_ Uma Odisse - Erico Borgo.epub', 'Em Busca de Tolkien: Uma Odisseia', 'Érico Borgo', 29.1, 14],
  ['Como e Dificil Ser Gente!_ Um N - Bueno, Sandra.epub', 'Como é Difícil Ser Gente!', 'Sandra Bueno', 0.4, 17],
  ['Tudo Comeca com uma Pergunta_ R - Capel, Leonardo.epub', 'Tudo Começa com uma Pergunta', 'Leonardo Capel', 10.1, 18],
  ['O Livro do Desaparecimento - Ibtisam Azem.epub', 'O Livro do Desaparecimento', 'Ibtisam Azem', 1.2, 16],
  ['Dom Casmurro - Machado de Assis.epub', 'Dom Casmurro', 'Machado de Assis', 0.8, 30],
  ['O Senhor dos Aneis_ A Sociedade - J.R.R. Tolkien.epub', 'O Senhor dos Anéis: A Sociedade do Anel', 'J.R.R. Tolkien', 56, 21],
];
const CAPY = [
  ['O Senhor dos Anéis: O Retorno do Rei - J.R.R. Tolkien [1955]', 'O Senhor dos Anéis: O Retorno do Rei', 'J.R.R. Tolkien', 3.1, 14, 'EPUB'],
  ['O Silmarillion - J.R.R. Tolkien [1977]', 'O Silmarillion', 'J.R.R. Tolkien', 2.4, 15, 'EPUB'],
  ['O Hobbit - J.R.R. Tolkien [1937]', 'O Hobbit', 'J.R.R. Tolkien', 2.0, 15, 'EPUB'],
  ['Os Trabalhadores do Mar - Victor Hugo [2023] [AUDIOBOOK] [BiOMA]', 'Os Trabalhadores do Mar', 'Victor Hugo', 719, 3, 'MP3'],
  ['Iracema - José de Alencar [1865]', 'Iracema', 'José de Alencar', 0.7, 9, 'EPUB'],
  ['A Batalha de Maldon e o Regresso de Beorhtnoth - J.R.R. Tolkien [2023]', 'A Batalha de Maldon', 'J.R.R. Tolkien', 1.8, 7, 'PDF'],
  ['Mãe sem Manual - Rita Lisauskas [2025] [AUDIOBOOK]', 'Mãe sem Manual', 'Rita Lisauskas', 141, 2, 'MP3'],
];

// HQs e revistas: [nome do torrent, MB, enviando, site]
const COMICS = [['Tex 012 (1975) [CRG].cbr', 38, 14, 'bj'], ['Batman #001 (2016).cbr', 62, 9, 'capy'], ['Turma da Mônica Jovem 45.cbz', 71, 6, 'amigos'], ['Patrulha Estelar 004 (1979) (scan Clube do Gibi).cbz', 29, 5, 'amigos'], ['Watchmen (Edição Definitiva).cbr', 410, 30, 'bj'], ['Sandman Vol. 1.cbr', 340, 12, 'capy'], ['One Piece Vol. 98.cbz', 95, 22, 'amigos']];
const MAGS = [['Veja - Edição 2912 (2026).pdf', 48, 20, 'bj'], ['Superinteressante 05-2025.pdf', 61, 11, 'capy'], ['Mundo Estranho 201.pdf', 33, 4, 'amigos'], ['National Geographic Brasil 290.pdf', 74, 9, 'bj']];

/**
 * @param {object} o
 * @param {number} [o.port]       0 = qualquer porta livre
 * @param {string} o.dir          pasta onde o Transmission de mentira "baixa"
 * @param {number} [o.speedMs]    quanto leva um download (padrão 6 s)
 * @param {number} [o.amigosTotal] quantos livros o Amigos Share tem ao todo (para as páginas; padrão 260)
 */
function startFake({ port = 0, dir, speedMs = 6000, amigosTotal = 260, capyTotal = 230 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const state = { torrents: new Map(), nextId: 1, calls: [], down: new Set(), freeSpace: 412 * 1024 ** 3, seedBoost: 0 };
  let base = '';

  // Listas grandes para as páginas: os de verdade primeiro, depois livros numerados
  const many = (seed, total, mk) => Array.from({ length: total }, (_, i) => (i < seed.length ? seed[i] : mk(i)));
  const amigos = many(AMIGOS, amigosTotal, (i) => [`Autor Amigo ${i} - Livro do Amigos ${i}.epub`, `Livro do Amigos ${i}`, `Autor Amigo ${i}`, 1 + (i % 9), 1 + (i % 12), '']).map((x, i) => ({ id: 77000 - i, name: x[0], title: x[1], author: x[2], size: Math.round(x[3] * 1048576), seeders: x[4], poster: x[5], site: 'amigos' }));
  const bj = BJ.map((x, i) => ({ id: 824000 - i, name: x[0], title: x[1], author: x[2], size: Math.round(x[3] * 1048576), seeders: x[4], site: 'bj' }));
  const capy = many(CAPY, capyTotal, (i) => [`Livro do Capybara ${i} - Autor Capy ${i} [20${10 + (i % 15)}]`, `Livro do Capybara ${i}`, `Autor Capy ${i}`, 1 + (i % 7), 2 + (i % 20), i % 4 === 0 ? 'PDF' : 'EPUB']).map((x, i) => ({ id: 107000 - i, name: x[0], title: x[1], author: x[2], size: Math.round(x[3] * 1048576), seeders: x[4], type: x[5], site: 'capy' }));
  // Outras categorias: cada item tem o tipo e o site
  const extra = [...COMICS.map((x, i) => ({ id: 500000 - i, name: x[0], title: x[0], author: '', size: x[1] * 1048576, seeders: x[2], site: x[3], kind: 'comic', type: /\.pdf$/i.test(x[0]) ? 'PDF' : 'CBR' })),
    ...MAGS.map((x, i) => ({ id: 600000 - i, name: x[0], title: x[0], author: '', size: x[1] * 1048576, seeders: x[2], site: x[3], kind: 'magazine', type: 'PDF' }))];
  // A biblioteca do Zima de mentira, ao lado da pasta de download (com a marca, a entrada e a .tmp)
  const zimaLib = path.join(path.dirname(dir), 'zima-biblioteca');
  fs.mkdirSync(path.join(zimaLib, 'entrada'), { recursive: true });
  fs.mkdirSync(path.join(zimaLib, '.tmp'), { recursive: true });
  if (!fs.existsSync(path.join(zimaLib, '.alexandria-volume'))) fs.writeFileSync(path.join(zimaLib, '.alexandria-volume'), JSON.stringify({ id: 'fake' }));
  const KIND_OF_CAT = { 100058: 'book', 100010: 'book', 100011: 'book', 100020: 'comic', 100057: 'comic', 100012: 'comic', 100062: 'magazine', 100009: 'magazine', 100013: 'magazine' };
  const all = [...amigos, ...bj, ...capy, ...extra];
  // Tudo "baixa" como EPUB de verdade (é o que a importação consegue ler aqui); HQs e revistas trocam a extensão
  const fileName = (b) => (/\.(epub|pdf|mobi|cbr|cbz)$/i.test(b.name) ? b.name.replace(/\.(pdf|mobi|cbr|cbz)$/i, '.epub') : `${b.name}.epub`).replace(/[<>:"/\\|?*]/g, '_');
  const torrentOf = (b) => makeTorrent({ name: fileName(b), length: b.size, tracker: { amigos: 'tracker.amigos-share.club', bj: 'tracker.bj-share.info', capy: 'tracker.capybarabr.com' }[b.site], title: b.title, author: b.author });
  const date = (i) => new Date(Date.now() - i * 5400000).toISOString();
  const match = (b, q) => !q || `${b.name} ${b.title} ${b.author}`.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().includes(q.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase());

  const INDEXERS = [
    { id: 4, name: 'Amigos Share Club', definitionName: 'amigosshare', fields: [{ name: 'apikey', type: 'password', value: 'demo' }], enable: true, protocol: 'torrent', privacy: 'private', capabilities: { categories: [{ id: 7000, name: 'Books', subCategories: [{ id: 7020, name: 'Books/EBook' }] }, { id: 100058, name: 'Livros e HQs / Livros', subCategories: [] }, { id: 100020, name: 'Livros e HQs / HQs', subCategories: [] }, { id: 100062, name: 'Livros e HQs / Revistas', subCategories: [] }, { id: 100057, name: 'Livros e HQs / Mangás', subCategories: [] }, { id: 100056, name: 'Livros e HQs / Audiolivros', subCategories: [] }] } },
    { id: 1, name: 'BJ-Share', definitionName: 'bjshare', fields: [{ name: 'cookie', type: 'textbox', value: 'COOKIE-SECRETO' }], enable: true, protocol: 'torrent', privacy: 'private', capabilities: { categories: [{ id: 7000, name: 'Books', subCategories: [{ id: 7020, name: 'Books/EBook' }] }, { id: 100010, name: 'E-Books', subCategories: [] }, { id: 100012, name: 'HQs', subCategories: [] }, { id: 100009, name: 'Revistas', subCategories: [] }, { id: 100023, name: 'HQs Adultas', subCategories: [] }] } },
    { id: 2, name: 'BJ-Share (tags)', enable: true, protocol: 'torrent', privacy: 'private', capabilities: { categories: [{ id: 100010, name: 'E-Books', subCategories: [] }] } },
    { id: 3, name: 'CapybaraBR (API)', definitionName: 'capybarabr', fields: [{ name: 'apikey', type: 'textbox', value: 'demo' }], enable: true, protocol: 'torrent', privacy: 'private', capabilities: { categories: [{ id: 7000, name: 'Books', subCategories: [{ id: 7020, name: 'Books/EBook' }] }, { id: 100011, name: 'Livros', subCategories: [] }, { id: 100010, name: 'HQs', subCategories: [] }, { id: 100013, name: 'Revistas', subCategories: [] }] } },
  ];
  const bySite = { 4: amigos, 1: bj, 2: bj, 3: capy };
  const siteName = { 4: 'Amigos Share Club', 1: 'BJ-Share', 2: 'BJ-Share (tags)', 3: 'CapybaraBR (API)' };

  const json = (res, code, data, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
  const body = (req) => new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))); });

  function step() {
    const now = Date.now();
    for (const t of state.torrents.values()) {
      if (t.status === 0 || t.percentDone >= 1) continue;
      t.percentDone = Math.min(1, (now - t.startedAt) / speedMs);
      if (t.percentDone >= 1) {
        fs.writeFileSync(path.join(dir, t.name), makeEpub(t.title || t.name.replace(/\.epub$/i, ''), t.author || ''));
        t.status = 6; t.doneDate = Math.floor(now / 1000);
      }
    }
  }

  const rpc = {
    'session-get': () => ({ version: '4.0.6 (fake)', 'download-dir': '/downloads/complete', 'rpc-version': 17 }),
    'free-space': () => ({ path: '/downloads/complete', 'size-bytes': state.freeSpace }),
    'torrent-get': (a) => {
      step();
      let list = [...state.torrents.values()];
      if (a.ids) list = list.filter((t) => a.ids.includes(t.hashString));
      const now = Math.floor(Date.now() / 1000);
      return { torrents: list.map((t) => ({
        id: t.id, name: t.name, hashString: t.hashString, totalSize: t.size, sizeWhenDone: t.size, leftUntilDone: Math.round(t.size * (1 - t.percentDone)), percentDone: t.percentDone, isFinished: false, status: t.status === 0 ? 0 : t.percentDone >= 1 ? 6 : 4,
        uploadRatio: t.percentDone >= 1 ? 0.4 : 0, uploadedEver: t.percentDone >= 1 ? Math.round(t.size * 0.4) : 0, doneDate: t.doneDate || 0, addedDate: t.addedDate, secondsSeeding: t.doneDate ? now - t.doneDate + (t.seedOffset || 0) + state.seedBoost : 0,
        downloadDir: '/downloads/complete', labels: t.labels, error: 0, errorString: '', rateDownload: t.percentDone < 1 && t.status !== 0 ? Math.round(t.size / (speedMs / 1000)) : 0, rateUpload: t.percentDone >= 1 ? 34000 : 0,
        eta: t.percentDone < 1 ? Math.ceil((speedMs / 1000) * (1 - t.percentDone)) : 0, peersSendingToUs: t.percentDone < 1 ? 3 : 0, peersConnected: 4, trackerStats: [{ host: `https://${t.tracker}:443`, seederCount: t.seeders ?? 5 }],
      })) };
    },
    'torrent-add': (a) => {
      const buf = a.metainfo ? Buffer.from(a.metainfo, 'base64') : null;
      if (!buf) return { error: 'só .torrent' };
      const meta = readTorrent(buf);
      const hashString = crypto.createHash('sha1').update(meta.name).digest('hex');
      const old = [...state.torrents.values()].find((t) => t.hashString === hashString);
      if (old) return { 'torrent-duplicate': { id: old.id, hashString, name: old.name } };
      const t = { id: state.nextId++, name: meta.name, hashString, size: meta.length || 1048576, percentDone: 0, status: 4, startedAt: Date.now(), addedDate: Math.floor(Date.now() / 1000), labels: a.labels || [], tracker: meta.tracker, title: meta.title, author: meta.author, seeders: all.find((b) => fileName(b) === meta.name)?.seeders };
      state.torrents.set(t.id, t);
      return { 'torrent-added': { id: t.id, hashString, name: t.name } };
    },
    'torrent-start': (a) => { for (const t of state.torrents.values()) if (a.ids.includes(t.hashString) && t.status === 0) { t.status = 4; t.startedAt = Date.now() - t.percentDone * speedMs; } return {}; },
    'torrent-remove': (a) => {
      for (const t of [...state.torrents.values()]) {
        if (!a.ids.includes(t.hashString)) continue;
        state.torrents.delete(t.id);
        if (a['delete-local-data']) fs.rmSync(path.join(dir, t.name), { force: true });
      }
      return {};
    },
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    state.calls.push(`${req.method} ${p}${u.search}`);
    try {
      // ── Transmission ──
      if (p === '/transmission/rpc') {
        if (state.down.has('transmission')) { res.destroy(); return; }
        if (req.headers['x-transmission-session-id'] !== 'sess-1') { res.writeHead(409, { 'X-Transmission-Session-Id': 'sess-1' }); res.end(); return; }
        const d = JSON.parse((await body(req)).toString('utf8'));
        const fn = rpc[d.method];
        if (!fn) { json(res, 200, { result: 'method not recognized' }); return; }
        const out = fn(d.arguments || {});
        json(res, 200, out.error ? { result: out.error } : { result: 'success', arguments: out });
        return;
      }
      // ── Prowlarr ──
      if (p.startsWith('/api/v1/')) {
        if (req.headers['x-api-key'] !== 'demo') { json(res, 401, { message: 'Unauthorized' }); return; }
        if (p === '/api/v1/system/status') { json(res, 200, { version: '1.30.2 (fake)' }); return; }
        if (p === '/api/v1/indexer') { json(res, 200, INDEXERS); return; }
        if (p === '/api/v1/indexerstatus') { json(res, 200, [...state.down].filter((x) => /^\d+$/.test(x)).map((id) => ({ indexerId: Number(id), mostRecentFailure: new Date().toISOString(), disabledTill: new Date(Date.now() + 600000).toISOString() }))); return; }
        if (p === '/api/v1/search') {
          const id = Number(u.searchParams.get('indexerIds'));
          const q = u.searchParams.get('query') || '';
          if (Number(u.searchParams.get('offset')) > 0 || state.down.has(String(id))) { json(res, 200, []); return; } // o Prowlarr de verdade não pagina
          const cats = u.searchParams.getAll('categories').map(Number);
          // No BJ-Share 100010 é E-Books; no CapybaraBR o mesmo código é HQs
          const kind = id === 3 ? ({ 100011: 'book', 100010: 'comic', 100013: 'magazine' }[cats[0]] || 'book') : (KIND_OF_CAT[cats[0]] || 'book');
          state.lastCats = cats;
          const siteOf = { 4: 'amigos', 1: 'bj', 2: 'bj', 3: 'capy' }[id];
          const pool = kind === 'book' ? (bySite[id] || []) : extra.filter((b) => b.kind === kind && b.site === siteOf);
          const list = pool.filter((b) => match(b, q)).slice(0, id === 1 || id === 2 ? 52 : 100);
          json(res, 200, list.map((b, i) => ({
            guid: b.site === 'capy' ? `https://capybarabr.com/torrent/download/${b.id}.SEGREDO` : b.site === 'bj' ? `https://bj-share.info/torrents.php?action=download&id=${b.id}&source=browse` : `https://amigos-share.club/api/v1/torrents/${b.id}/download/354?signature=SEGREDO`,
            indexerId: id, indexer: siteName[id], title: b.name, size: b.size, seeders: b.seeders, leechers: 0, grabs: 3, files: 1, publishDate: date(i), protocol: 'torrent',
            downloadUrl: `${base}/${id}/download?apikey=demo&link=${b.id}`, infoUrl: b.site === 'capy' ? `https://capybarabr.com/torrents/${b.id}` : b.site === 'bj' ? `https://bj-share.info/torrents.php?id=1&torrentid=${b.id}` : `https://amigos-share.club/torrents/${b.id}`,
            ...(b.poster ? { posterUrl: b.poster } : {}), indexerFlags: b.site === 'capy' ? ['freeleech'] : [], categories: [{ id: 7020, name: 'Books/EBook' }],
          })));
          return;
        }
      }
      const dlm = /^\/(\d+)\/download$/.exec(p);
      if (dlm) {
        const b = all.find((x) => String(x.id) === u.searchParams.get('link'));
        if (!b || req.headers['x-api-key'] !== 'demo') { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/x-bittorrent' }); res.end(torrentOf(b));
        return;
      }
      // ── CapybaraBR (UNIT3D) ──
      if (p === '/capy/api/torrents/filter') {
        if (req.headers.authorization !== 'Bearer demo') { res.writeHead(302, { Location: '/login' }); res.end(); return; }
        if (state.down.has('capy')) { json(res, 500, {}); return; }
        const per = Number(u.searchParams.get('perPage')) || 25; const page = Number(u.searchParams.get('page')) || 1; const q = u.searchParams.get('name') || '';
        const types = u.searchParams.getAll('types[]').map(Number);
        const cat = Number(u.searchParams.get('categories[]')) || 11;
        const TYPE = { EPUB: 21, PDF: 22, MP3: 30, CBR: 23 };
        const pool = cat === 11 ? capy : extra.filter((b) => b.site === 'capy' && b.kind === (cat === 10 ? 'comic' : 'magazine'));
        const list = pool.filter((b) => match(b, q) && (!types.length || types.includes(TYPE[b.type])));
        const slice = list.slice((page - 1) * per, page * per);
        json(res, 200, { data: slice.map((b) => ({ type: 'torrent', id: String(b.id), attributes: { name: b.name, size: b.size, seeders: b.seeders, leechers: 0, times_completed: 9, num_file: 1, created_at: date(Math.max(0, pool.indexOf(b))).replace(/\.\d+Z$/, '.000000Z'), freeleech: '100%', type: b.type, type_id: TYPE[b.type], category_id: 11, internal: 0, meta: { poster: 'https://via.placeholder.com/90x135' }, description: '', download_link: `https://capybarabr.com/torrent/download/${b.id}.SEGREDO`, details_link: `https://capybarabr.com/torrents/${b.id}` } })), links: { next: page * per < list.length ? `x?page=${page + 1}` : null }, meta: { current_page: page } });
        return;
      }
      const capyDl = /^\/capy\/torrent\/download\/(\d+)\.SEGREDO$/.exec(p);
      if (capyDl) { const b = all.find((x) => String(x.id) === capyDl[1]); res.writeHead(b ? 200 : 404, { 'Content-Type': 'application/x-bittorrent' }); res.end(b ? torrentOf(b) : ''); return; }
      // ── Amigos Share ──
      if (p === '/amigos/api/v1/torrents') {
        if (req.headers.authorization !== 'Bearer demo') { json(res, 401, { message: 'Unauthorized' }); return; }
        if (state.down.has('amigos')) { json(res, 500, {}); return; }
        const per = Number(u.searchParams.get('per_page')) || 25; const page = state.amigosNoPaging ? 1 : Number(u.searchParams.get('page')) || 1; const q = u.searchParams.get('q') || '';
        const acats = u.searchParams.getAll('categories[]').map(Number);
        const akind = acats.includes(58) || !acats.length ? 'book' : acats.includes(62) ? 'magazine' : 'comic';
        const apool = akind === 'book' ? amigos : extra.filter((b) => b.site === 'amigos' && b.kind === akind);
        const list = apool.filter((b) => match(b, q));
        const slice = list.slice((page - 1) * per, page * per);
        json(res, 200, { data: slice.map((b) => ({ title: b.name, size: b.size, seeders: b.seeders, leechers: 0, grabs: 4, num_files: 1, poster: b.poster || null, published_at: date(Math.max(0, apool.indexOf(b))), info_hash: 'x', indexer_category: 58, download_volume_factor: 1, upload_volume_factor: 1, details_url: `https://amigos-share.club/torrents/${b.id}`, download_url: `https://amigos-share.club/api/v1/torrents/${b.id}/download/354?signature=SEGREDO` })) });
        return;
      }
      const amDl = /^\/amigos\/api\/v1\/torrents\/(\d+)\/download\//.exec(p);
      if (amDl) { const b = all.find((x) => String(x.id) === amDl[1]); res.writeHead(b ? 200 : 404, { 'Content-Type': 'application/x-bittorrent' }); res.end(b ? torrentOf(b) : ''); return; }
      res.writeHead(404); res.end('nada aqui');
    } catch (err) { res.writeHead(500); res.end(String(err?.stack || err)); }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({ base, dir, zimaLib, state, all, fileName, close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }) });
    });
  });
}

module.exports = { startFake, makeEpub, makeTorrent, zipStored };

if (require.main === module) {
  const port = Number(process.argv[2]) || 8497;
  const dir = path.resolve(process.argv[3] || path.join(__dirname, '..', 'demo-data', 'downloads'));
  startFake({ port, dir }).then((f) => console.log(`Servidores de mentira em ${f.base} · baixa em ${f.dir}\n  Prowlarr: ${f.base} (chave "demo")\n  Transmission: ${f.base}/transmission (sem senha)\n  CapybaraBR e Amigos Share: chave "demo"`));
}
