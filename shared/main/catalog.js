// Leitura, escrita e consultas sobre o catálogo (sem Electron, sem Telegram: só dados).
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { SCHEMA_VERSION, Catalog, Work, SeriesInfo } = require('./schema');
const view = require('./catalog-view');

const newId = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

function emptyCatalog() {
  return { schemaVersion: SCHEMA_VERSION, revision: 0, updatedAt: nowIso(), publishId: '', writer: '', ancestors: [], works: [], series: [] };
}

function issueText(error) {
  const i = error.issues?.[0];
  if (!i) return 'dados inválidos';
  const where = i.path?.length ? `${i.path.join('.')}: ` : '';
  return `${where}${i.message}`;
}

// Migrações de versões antigas do formato. Cada função recebe o JSON cru da versão N
// e devolve o da versão N + 1.
const MIGRATIONS = {
  // 1: (raw) => ({ ...raw, schemaVersion: 2, ... }),
};

const isGzip = (b) => Buffer.isBuffer(b) && b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Texto do catálogo a partir do que veio do canal (gzip ou JSON puro). */
function catalogText(input) {
  if (isGzip(input)) {
    try { return zlib.gunzipSync(input).toString('utf8'); } catch {
      throw Object.assign(new Error('O arquivo do catálogo está corrompido (falha ao descompactar).'), { code: 'CATALOG_INVALID' });
    }
  }
  return String(input);
}

/**
 * Lê um catálogo (Buffer gzip, texto ou objeto). Obras com problema são ignoradas e
 * listadas em `warnings` — uma obra mal cadastrada não pode esconder as outras.
 * Lança erro só quando o arquivo inteiro é inutilizável.
 */
function parseCatalog(input) {
  let raw = input;
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    try { raw = JSON.parse(catalogText(input).replace(/^﻿/, '')); } catch (err) {
      if (err.code === 'CATALOG_INVALID') throw err;
      throw Object.assign(new Error('O arquivo do catálogo está corrompido (não é um JSON válido).'), { code: 'CATALOG_INVALID' });
    }
  }
  if (!raw || typeof raw !== 'object') {
    throw Object.assign(new Error('O arquivo do catálogo está vazio ou inválido.'), { code: 'CATALOG_INVALID' });
  }
  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > SCHEMA_VERSION) {
    throw Object.assign(new Error('O catálogo foi feito por uma versão mais nova do app. Atualize o app para ver o acervo.'), { code: 'CATALOG_NEWER' });
  }
  while (typeof raw.schemaVersion === 'number' && raw.schemaVersion < SCHEMA_VERSION && MIGRATIONS[raw.schemaVersion]) {
    raw = MIGRATIONS[raw.schemaVersion](raw);
  }
  const top = Catalog.safeParse(raw);
  if (!top.success) {
    throw Object.assign(new Error(`O catálogo está em um formato inválido (${issueText(top.error)}).`), { code: 'CATALOG_INVALID' });
  }
  const works = [];
  const warnings = [];
  const seen = new Set();
  top.data.works.forEach((rawWork, index) => {
    const r = Work.safeParse(rawWork);
    const label = rawWork && typeof rawWork === 'object' && rawWork.title ? `"${rawWork.title}"` : `obra ${index + 1}`;
    if (!r.success) { warnings.push(`${label} foi ignorada: ${issueText(r.error)}`); return; }
    if (seen.has(r.data.id)) { warnings.push(`${label} foi ignorada: id repetido`); return; }
    seen.add(r.data.id);
    works.push(r.data);
  });
  const series = top.data.series.map((s) => SeriesInfo.safeParse(s)).filter((r) => r.success).map((r) => r.data);
  return { catalog: { ...top.data, schemaVersion: SCHEMA_VERSION, works, series }, warnings };
}

/** Valida uma obra antes de salvar (Admin). Devolve { ok, work } ou { ok: false, error }. */
function validateWork(work) {
  const r = Work.safeParse(work);
  return r.success ? { ok: true, work: r.data } : { ok: false, error: issueText(r.error) };
}

/** JSON compacto do catálogo (valida tudo antes). */
function catalogJson(catalog) {
  const r = Catalog.safeParse(catalog);
  if (!r.success) throw new Error(`Catálogo inválido: ${issueText(r.error)}`);
  for (const w of catalog.works) {
    const v = Work.safeParse(w);
    if (!v.success) throw new Error(`"${w?.title || w?.id}" está inválida: ${issueText(v.error)}`);
  }
  return JSON.stringify({ ...catalog, schemaVersion: SCHEMA_VERSION });
}

/** O que vai para o Telegram: o JSON compactado com gzip (as descrições se repetem muito). */
function serializeCatalog(catalog) {
  return zlib.gzipSync(Buffer.from(catalogJson(catalog), 'utf8'), { level: 9 });
}

const MB = 1024 * 1024;

/** Situação do tamanho do arquivo publicado, para o Diagnóstico. */
function catalogSizeStatus(bytes) {
  if (bytes >= 20 * MB) return { state: 'warn', level: 'big' };
  if (bytes >= 10 * MB) return { state: 'warn', level: 'near' };
  return { state: 'ok', level: 'ok' };
}

module.exports = {
  newId, nowIso, emptyCatalog, parseCatalog, catalogText, catalogJson, serializeCatalog, validateWork, catalogSizeStatus, isGzip, issueText,
  ...view,
};
