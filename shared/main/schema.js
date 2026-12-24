// Formato dos dados do Alexandria — o "contrato" entre o Admin (que escreve) e o leitor (que lê).
//
// O catálogo inteiro é um único arquivo alexandria-catalogo.json.gz guardado numa mensagem
// fixada do canal do Telegram. Cada obra (uma HQ, um livro) é um arquivo enviado como
// documento no mesmo canal, mais uma foto com a capa; o catálogo guarda o número dessas
// mensagens (messageId).
//
// Regras de evolução:
//  - Campo novo opcional → não precisa mudar SCHEMA_VERSION (apps antigos ignoram).
//  - Mudança que apps antigos não entenderiam → SCHEMA_VERSION + 1 e migração em catalog.js.
'use strict';

const { z } = require('zod');
const { FORMATS } = require('./formats');

const SCHEMA_VERSION = 1;

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'data inválida');
const text = (max) => z.string().trim().max(max);

/** Tipos de obra. */
const KINDS = ['comic', 'manga', 'book', 'magazine'];
const KIND_LABEL = { comic: 'HQ', manga: 'Mangá', book: 'Livro', magazine: 'Revista' };

/** De onde veio cada dado (mostrado no Admin; o leitor ignora). */
const META_SOURCES = ['file', 'filename', 'comicinfo', 'googlebooks', 'openlibrary', 'claude', 'manual', 'catalog'];

// Mensagem do canal com um arquivo
const FileRef = z.object({
  messageId: z.number().int().positive(),
  size: z.number().int().nonnegative().default(0),
  mimeType: z.string().max(120).default('application/octet-stream'),
  name: text(300).default(''),
});

// Mensagem do canal com uma imagem (capa)
const ImageRef = z.object({
  messageId: z.number().int().positive(),
  width: z.number().int().nonnegative().default(0),
  height: z.number().int().nonnegative().default(0),
});

// A mesma obra em outro formato (a HQ em CBR e também em PDF): o leitor oferece para baixar
const AltFile = FileRef.extend({
  format: z.enum(FORMATS),
  pages: z.number().int().nonnegative().default(0),
  sourceName: text(500).default(''),
  fingerprint: text(80).default(''),
});

const names = z.array(text(160)).max(40).default([]);

const Work = z.object({
  id: z.string().min(1),
  kind: z.enum(KINDS),
  format: z.enum(FORMATS),
  title: text(300).min(1, 'o título é obrigatório'),
  originalTitle: text(300).default(''),
  // Série / coleção e a posição nela ("12", "12A", "Anual 3", "Especial")
  series: text(200).default(''),
  number: text(24).default(''),
  volume: z.number().int().min(0).max(9999).nullable().default(null),
  authors: names,      // roteiro / autoria
  artists: names,      // desenho, arte-final, cores
  translators: names,
  publisher: text(160).default(''),
  year: z.number().int().min(1450).max(2100).nullable().default(null),
  month: z.number().int().min(1).max(12).nullable().default(null),
  language: text(16).default(''), // ISO 639-1 ("pt", "en")
  isbn: text(20).default(''),
  category: text(80).default(''), // gênero principal ("Faroeste", "Ficção científica")
  tags: z.array(text(60)).max(20).default([]),
  description: text(5000).default(''),
  // Leitura da direita para a esquerda (mangá)
  rtl: z.boolean().default(false),
  pages: z.number().int().nonnegative().default(0),
  cover: ImageRef.nullable().default(null),
  // A capa que veio do arquivo, guardada quando a pessoa troca a capa de uma obra da estante
  // pessoal (para dar para voltar a ela). null: a capa nunca foi trocada
  coverOriginal: ImageRef.nullable().default(null),
  // null enquanto o arquivo ainda não chegou ao canal
  file: FileRef.nullable().default(null),
  // Outros formatos da mesma obra (só para baixar; a leitura usa `file`)
  alternates: z.array(AltFile).max(8).default([]),
  // Links de referência (página da obra em um banco de dados, editora…)
  links: z.array(z.string().url().max(500)).max(8).default([]),
  // Quando o Claude revisou a obra pelo Acervo (o Admin não pede de novo; o leitor ignora)
  claudeReview: z.object({ at: isoDate, confidence: z.enum(['alta', 'media', 'baixa']) }).nullable().default(null),
  // "São obras diferentes": os códigos das obras que parecem repetidas desta (mesmo título e autor,
  // mesma série e número…) e que você disse que não são. O Acervo não aponta esses pares de novo
  distinctFrom: z.array(z.string().min(1).max(64)).max(64).default([]),
  // Origem de cada campo (só informativo)
  sources: z.record(z.string(), z.enum(META_SOURCES)).default({}),
  // Nome do arquivo original e impressão digital (o Admin usa para não enviar duas vezes)
  sourceName: text(500).default(''),
  fingerprint: text(80).default(''),
  addedAt: isoDate,
  updatedAt: isoDate,
});

// Descrição de uma série (opcional; as séries em si vêm do campo "series" das obras)
const SeriesInfo = z.object({
  name: text(200).min(1),
  description: text(3000).default(''),
  publisher: text(160).default(''),
});

const Catalog = z.object({
  schemaVersion: z.number().int().positive(),
  // Aumenta a cada publicação: o Admin usa para perceber que o catálogo mudou em outro lugar
  revision: z.number().int().nonnegative().default(0),
  updatedAt: isoDate,
  // Código único de cada publicação e quem publicou. Dois apps podem gravar a mesma revisão
  // ao mesmo tempo; pelo código, cada um confere depois se a sua publicação ficou ou foi
  // atropelada (catalog-merge.js junta as duas). `ancestors` são os códigos das publicações
  // de que esta descende (as últimas): quem publicou e ainda não conferiu sabe, por ele, se
  // o outro app já tinha visto a sua publicação. Apps antigos ignoram os três campos.
  publishId: z.string().max(64).default(''),
  writer: text(120).default(''),
  ancestors: z.array(z.string()).default([]),
  works: z.array(z.unknown()).default([]), // validadas uma a uma em catalog.js
  series: z.array(z.unknown()).default([]),
});

// Arquivo que o Admin exporta para configurar o leitor sem digitar nada
const SetupFile = z.object({
  kind: z.literal('alexandria-setup'),
  version: z.literal(1),
  apiId: z.number().int().positive(),
  apiHash: z.string().regex(/^[0-9a-f]{32}$/i, 'api_hash inválido'),
  channelId: z.string().regex(/^-?\d+$/),
  channelTitle: z.string().default(''),
});

module.exports = { SCHEMA_VERSION, KINDS, KIND_LABEL, META_SOURCES, FileRef, ImageRef, AltFile, Work, SeriesInfo, Catalog, SetupFile };
