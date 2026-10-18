const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { parseCatalog, serializeCatalog, catalogJson, emptyCatalog, validateWork, catalogSizeStatus } = require('../main/catalog');
const { SCHEMA_VERSION, SetupFile } = require('../main/schema');

const now = new Date().toISOString();
const work = (id, extra = {}) => ({
  id, kind: 'comic', format: 'cbz', title: `Obra ${id}`, addedAt: now, updatedAt: now,
  file: { messageId: 10, size: 100, mimeType: 'application/vnd.comicbook+zip', name: 'a.cbz' },
  ...extra,
});
const cat = (works) => ({ schemaVersion: SCHEMA_VERSION, revision: 3, updatedAt: now, works });

test('lê um catálogo válido e preenche os padrões', () => {
  const { catalog, warnings } = parseCatalog(JSON.stringify(cat([work('a')])));
  assert.equal(warnings.length, 0);
  const w = catalog.works[0];
  assert.equal(w.series, '');
  assert.equal(w.cover, null);
  assert.equal(w.rtl, false);
  assert.equal(w.year, null);
  assert.deepEqual(w.authors, []);
  assert.deepEqual(catalog.series, []);
});

test('uma obra com problema é ignorada sem derrubar as outras; ids repetidos também', () => {
  const bad = work('b', { title: '' });
  const { catalog, warnings } = parseCatalog(cat([work('a'), bad, work('a')]));
  assert.equal(catalog.works.length, 1);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /repetido/);
});

test('tipo ou formato desconhecido invalida só aquela obra', () => {
  assert.equal(parseCatalog(cat([work('x', { kind: 'holograma' }), work('y')])).catalog.works.length, 1);
  assert.equal(parseCatalog(cat([work('x', { format: 'doc' }), work('y')])).catalog.works.length, 1);
});

test('obra ainda sem arquivo (chegando ao canal) é válida', () => {
  const { catalog } = parseCatalog(cat([work('a', { file: null })]));
  assert.equal(catalog.works[0].file, null);
});

test('arquivo corrompido, gzip quebrado e versão mais nova dão erros claros', () => {
  assert.throws(() => parseCatalog('{nada'), /corrompido/);
  assert.throws(() => parseCatalog(Buffer.from([0x1f, 0x8b, 1, 2, 3])), /descompactar/);
  assert.throws(() => parseCatalog(JSON.stringify({ ...cat([]), schemaVersion: 99 })), /versão mais nova/);
});

test('serializar compacta com gzip; ida e volta preserva acentos e emoji', () => {
  const w = work('a', { title: 'Coração de Aço 🚀', description: 'Ação e reação' });
  const buf = serializeCatalog(cat([w]));
  assert.equal(buf[0], 0x1f);
  assert.equal(buf[1], 0x8b);
  const back = parseCatalog(buf).catalog.works[0];
  assert.equal(back.title, 'Coração de Aço 🚀');
  assert.equal(back.description, 'Ação e reação');
  // O JSON puro (catálogo antigo/manual) também abre, inclusive com BOM
  assert.equal(parseCatalog(`﻿${catalogJson(cat([w]))}`).catalog.works.length, 1);
});

test('gzip deixa catálogos com textos repetidos bem menores', () => {
  const big = Array.from({ length: 40 }, (_, i) => work(`c${i}`, { description: 'Uma sinopse longa que se repete bastante entre as edições. '.repeat(10) }));
  const json = Buffer.byteLength(catalogJson(cat(big)));
  const gz = serializeCatalog(cat(big)).length;
  assert.ok(gz * 5 < json, `${gz} vs ${json}`);
  assert.equal(zlib.gunzipSync(serializeCatalog(cat(big))).length, json);
});

test('serializar recusa obra inválida', () => {
  assert.throws(() => serializeCatalog(cat([work('a', { title: '' })])), /inválida/);
});

test('validação de obra e catálogo vazio', () => {
  assert.equal(validateWork(work('a')).ok, true);
  assert.equal(validateWork(work('a', { year: 1200 })).ok, false);
  assert.equal(validateWork(work('a', { month: 13 })).ok, false);
  assert.deepEqual(emptyCatalog().works, []);
});

test('tamanho do catálogo para o diagnóstico', () => {
  assert.equal(catalogSizeStatus(1024).level, 'ok');
  assert.equal(catalogSizeStatus(12 * 1024 * 1024).level, 'near');
  assert.equal(catalogSizeStatus(25 * 1024 * 1024).level, 'big');
});

test('arquivo de configuração do leitor valida o api_hash', () => {
  const ok = { kind: 'alexandria-setup', version: 1, apiId: 123, apiHash: '0123456789abcdef0123456789abcdef', channelId: '-1001' };
  assert.equal(SetupFile.safeParse(ok).success, true);
  assert.equal(SetupFile.safeParse({ ...ok, apiHash: 'curto' }).success, false);
  assert.equal(SetupFile.safeParse({ ...ok, kind: 'pergamus-setup' }).success, false);
});
