// Peças comuns aos testes do cadastro: arquivos de exemplo e um servidor com a biblioteca pronta.
'use strict';

const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { ServerCore } = require('../src/main/server-core');
const { zipFolder } = require('../src/main/shared/zip');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** JPEG de verdade (as capas passam pelo sharp). */
async function jpeg(width = 60, height = 90, color = { r: 200, g: 60, b: 40 }) {
  return require('sharp')({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

/** Uma HQ em CBZ com `pages` páginas (e ComicInfo.xml, se vier). */
async function makeCbz(file, { pages = 3, comicInfo = '', color } = {}) {
  const src = tmpDir('alexandria-cbz-');
  const img = await jpeg(60, 90, color);
  for (let i = 1; i <= pages; i++) fs.writeFileSync(path.join(src, `pag ${String(i).padStart(2, '0')}.jpg`), img);
  if (comicInfo) fs.writeFileSync(path.join(src, 'ComicInfo.xml'), comicInfo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  // Como se tivesse chegado há tempo (a importação espera arquivos que ainda estão sendo copiados)
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(file, old, old);
}

const aged = (file) => { const old = new Date(Date.now() - 3600 * 1000); fs.utimesSync(file, old, old); };

/** Um PDF de verdade, pequeno, com `pages` páginas (um retângulo colorido em cada). */
function makePdf(file, { pages = 3 } = {}) {
  const objs = [[1, '<< /Type /Catalog /Pages 2 0 R >>'], [2, '']];
  const kids = [];
  for (let i = 0; i < pages; i++) {
    const page = objs.length + 1;
    const draw = `0.${(i % 8) + 1} 0.3 0.5 rg 20 20 160 260 re f`;
    kids.push(`${page} 0 R`);
    objs.push([page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << >> /Contents ${page + 1} 0 R >>`]);
    objs.push([page + 1, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`]);
  }
  objs[1][1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (const [id, body] of objs) { offsets[id] = out.length; out += `${id} 0 obj\n${body}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objs.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(out, 'latin1'));
  aged(file);
}

/** Um livro em EPUB com um capítulo. */
async function makeEpub(file, { title = 'Livro de Teste', author = 'Autora de Teste', chapter = '<p>Era uma vez um teste.</p>' } = {}) {
  const src = tmpDir('alexandria-epub-');
  fs.writeFileSync(path.join(src, 'mimetype'), 'application/epub+zip');
  fs.mkdirSync(path.join(src, 'META-INF'));
  fs.writeFileSync(path.join(src, 'META-INF', 'container.xml'), '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  fs.writeFileSync(path.join(src, 'content.opf'), `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:teste</dc:identifier><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>pt</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`);
  fs.writeFileSync(path.join(src, 'c1.xhtml'), `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><h1>Capítulo 1</h1>${chapter}</body></html>`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await zipFolder(src, file, { withRoot: false });
  aged(file);
}

/**
 * Servidor com uma biblioteca já preparada, em pastas temporárias. auto: guardar direto no
 * acervo o que não espera decisão (ligado no servidor de verdade; aqui só nos testes dele).
 */
function boot({ settleMs = 0, auto = false, core: extra = {} } = {}) {
  const configDir = tmpDir('alexandria-cat-cfg-');
  const libraryDir = tmpDir('alexandria-cat-hd-');
  const make = () => {
    const core = new ServerCore({ appName: 'Alexandria', version: '9.9.9', configDir, libraryDir, manageTmp: false, volume: { inContainer: false }, inbox: { settleMs, auto }, store: { saveDelayMs: 5, snapshotDelayMs: 20 }, ...extra });
    core.init();
    core.start();
    return core;
  };
  const core = make();
  core.library.init();
  core._afterLibraryChange(core.library.current());
  return { core, configDir, libraryDir, entrada: path.join(libraryDir, 'entrada'), acervo: path.join(libraryDir, 'acervo'), reopen: make };
}

const tree = (dir, base = dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) tree(p, base, out); else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out.sort();
};

module.exports = { wait, jpeg, makeCbz, makePdf, makeEpub, boot, tree };
