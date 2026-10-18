const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { parseCatalog, serializeCatalog, catalogJson, emptyCatalog, validateCourse, catalogSizeStatus } = require('../main/catalog');
const { SCHEMA_VERSION, SetupFile } = require('../main/schema');

const now = new Date().toISOString();
const course = (id, extra = {}) => ({
  id, title: `Curso ${id}`, addedAt: now, updatedAt: now,
  modules: [{ id: `${id}-m`, title: 'Módulo', lessons: [{ id: `${id}-l`, title: 'Aula 1', items: [{ id: `${id}-i`, kind: 'video', file: { messageId: 10, size: 100, mimeType: 'video/mp4', name: 'a.mp4' } }] }] }],
  ...extra,
});
const cat = (courses) => ({ schemaVersion: SCHEMA_VERSION, revision: 3, updatedAt: now, courses });

test('lê um catálogo válido e preenche os padrões', () => {
  const { catalog, warnings } = parseCatalog(JSON.stringify(cat([course('a')])));
  assert.equal(warnings.length, 0);
  const c = catalog.courses[0];
  assert.equal(c.author, '');
  assert.equal(c.cover, null);
  assert.equal(c.modules[0].lessons[0].hidden, false);
  assert.equal(c.modules[0].lessons[0].items[0].text, '');
  assert.deepEqual(c.modules[0].lessons[0].items[0].subtitles, []);
});

test('um curso com problema é ignorado sem derrubar os outros; ids repetidos também', () => {
  const bad = course('b', { title: '' });
  const { catalog, warnings } = parseCatalog(cat([course('a'), bad, course('a')]));
  assert.equal(catalog.courses.length, 1);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /repetido/);
});

test('tipo de item desconhecido invalida só aquele curso', () => {
  const c = course('x');
  c.modules[0].lessons[0].items[0].kind = 'holograma';
  assert.equal(parseCatalog(cat([c, course('y')])).catalog.courses.length, 1);
});

test('arquivo corrompido, gzip quebrado e versão mais nova dão erros claros', () => {
  assert.throws(() => parseCatalog('{nada'), /corrompido/);
  assert.throws(() => parseCatalog(Buffer.from([0x1f, 0x8b, 1, 2, 3])), /descompactar/);
  assert.throws(() => parseCatalog(JSON.stringify({ ...cat([]), schemaVersion: 99 })), /versão mais nova/);
});

test('serializar compacta com gzip; ida e volta preserva acentos e emoji', () => {
  const c = course('a', { title: 'Programação 🚀 Avançada', description: 'Ação e reação' });
  const buf = serializeCatalog(cat([c]));
  assert.equal(buf[0], 0x1f);
  assert.equal(buf[1], 0x8b);
  const back = parseCatalog(buf).catalog.courses[0];
  assert.equal(back.title, 'Programação 🚀 Avançada');
  assert.equal(back.description, 'Ação e reação');
  // O JSON puro (catálogo antigo/manual) também abre, inclusive com BOM
  assert.equal(parseCatalog(`﻿${catalogJson(cat([c]))}`).catalog.courses.length, 1);
});

test('gzip deixa catálogos com textos repetidos bem menores', () => {
  const big = Array.from({ length: 40 }, (_, i) => course(`c${i}`, { description: 'Uma descrição longa que se repete bastante entre os cursos. '.repeat(10) }));
  const json = Buffer.byteLength(catalogJson(cat(big)));
  const gz = serializeCatalog(cat(big)).length;
  assert.ok(gz * 5 < json, `${gz} vs ${json}`);
  assert.equal(zlib.gunzipSync(serializeCatalog(cat(big))).length, json);
});

test('serializar recusa curso inválido', () => {
  assert.throws(() => serializeCatalog(cat([course('a', { title: '' })])), /inválido/);
});

test('validação de curso e catálogo vazio', () => {
  assert.equal(validateCourse(course('a')).ok, true);
  assert.equal(validateCourse({ ...course('a'), year: 1800 }).ok, false);
  assert.deepEqual(emptyCatalog().courses, []);
});

test('tamanho do catálogo para o diagnóstico', () => {
  assert.equal(catalogSizeStatus(1024).level, 'ok');
  assert.equal(catalogSizeStatus(12 * 1024 * 1024).level, 'near');
  assert.equal(catalogSizeStatus(25 * 1024 * 1024).level, 'big');
});

test('arquivo de configuração do Player valida o api_hash', () => {
  const ok = { kind: 'pergamus-setup', version: 1, apiId: 123, apiHash: '0123456789abcdef0123456789abcdef', channelId: '-1001' };
  assert.equal(SetupFile.safeParse(ok).success, true);
  assert.equal(SetupFile.safeParse({ ...ok, apiHash: 'curto' }).success, false);
  assert.equal(SetupFile.safeParse({ ...ok, kind: 'telinha-setup' }).success, false);
});
