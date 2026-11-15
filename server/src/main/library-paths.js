// Onde cada obra fica dentro da biblioteca: acervo/<Tipo>/<Série ou Autor>/<Obra>/.
//
// As pastas têm nomes legíveis (dá para navegar pelo HD sem o app), válidos em qualquer disco
// (NTFS, exFAT, ext4) e em qualquer computador que abra a pasta pela rede. O nome é decidido
// quando a obra entra no acervo e não muda sozinho depois.
//
// Só texto e disco — nada de catálogo aqui.
'use strict';

const fs = require('fs');
const path = require('path');
const { uploadName } = require('./shared/importer');

/** Pasta de cada tipo de obra. */
const KIND_DIR = { comic: 'HQs', manga: 'Mangás', book: 'Livros', magazine: 'Revistas' };
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Um nome de pasta/arquivo seguro: sem os caracteres que o Windows e o exFAT recusam, sem
 * ponto ou espaço no fim, sem começar com ponto (ficaria escondido) e com tamanho limitado
 * (caminhos longos demais não abrem pela rede no Windows).
 */
function safeSegment(name, max = 110) {
  let s = String(name ?? '').normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  if (s.length > max) s = s.slice(0, max);
  s = s.replace(/[. ]+$/, '');
  if (!s) return 'sem nome';
  if (RESERVED.test(s) || RESERVED.test(s.split('.')[0])) s = `${s}_`;
  return s;
}

/** Segunda pasta: a série (HQs, mangás, revistas) ou o autor (livros). */
function groupOf(work) {
  if (work.kind === 'book') return safeSegment((work.authors || [])[0] || work.series || 'Sem autor', 80);
  return safeSegment(work.series || 'Edições avulsas', 80);
}

/** Nome legível da obra, sem extensão: "Tex nº 012 - O Vale da Morte (1975)". */
function baseNameOf(work) {
  const withExt = uploadName(work);
  return safeSegment(withExt.slice(0, withExt.length - String(work.format).length - 1));
}

const fold = (s) => String(s).normalize('NFC').toLocaleLowerCase('pt-BR');

/**
 * Uma entrada de `parent` com o mesmo nome, sem ligar para maiúsculas nem para o jeito de
 * gravar os acentos (exFAT e NTFS tratam "Tex" e "TEX" como a mesma pasta). Devolve o nome
 * como está no disco, ou null.
 */
function existingName(parent, name) {
  let names;
  try { names = fs.readdirSync(parent); } catch { return null; }
  const want = fold(name);
  return names.find((n) => fold(n) === want) || null;
}

/** Pasta do tipo e do grupo da obra (criadas se faltarem), reaproveitando a grafia que já existe no disco. */
function groupDir(acervoDir, work) {
  let dir = acervoDir;
  for (const seg of [KIND_DIR[work.kind] || 'Outros', groupOf(work)]) {
    const name = existingName(dir, seg) || seg;
    dir = path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Cria a pasta da obra, com um nome que ainda não existe ("… (2)" se já houver uma igual).
 * Devolve o caminho completo.
 */
function createWorkDir(acervoDir, work) {
  const parent = groupDir(acervoDir, work);
  const base = baseNameOf(work);
  for (let i = 1; i < 500; i++) {
    const name = i === 1 ? base : `${base} (${i})`;
    if (existingName(parent, name)) continue;
    const dir = path.join(parent, name);
    try { fs.mkdirSync(dir); return dir; } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  throw Object.assign(new Error('Há pastas demais com o mesmo nome no acervo.'), { friendly: true });
}

/** O caminho `p` está dentro de `root`? (nunca mexer em nada fora da pasta combinada) */
function isInside(p, root) {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Caminho relativo à biblioteca, sempre com "/" (é o que fica gravado no catálogo). */
const relTo = (root, p) => path.relative(root, p).split(path.sep).join('/');

/** Apaga as pastas vazias de `dir` para cima, parando antes de `stopAt` (que nunca é apagada). */
function pruneEmptyDirs(dir, stopAt) {
  let cur = path.resolve(dir);
  const stop = path.resolve(stopAt);
  while (isInside(cur, stop)) {
    try { if (fs.readdirSync(cur).length) return; fs.rmdirSync(cur); } catch { return; }
    cur = path.dirname(cur);
  }
}

module.exports = { KIND_DIR, safeSegment, groupOf, baseNameOf, existingName, groupDir, createWorkDir, isInside, relTo, pruneEmptyDirs };
