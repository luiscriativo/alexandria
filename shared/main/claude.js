// Sugestões com o Claude Code CLI: o Claude pesquisa cada obra na internet (bancos de HQs,
// editoras, catálogos de bibliotecas) e devolve os dados que faltam ou estão errados — título,
// série e número, autores e artistas, editora, ano, idioma, gênero, tags e sinopse.
//
// Só os NOMES dos arquivos e os dados já encontrados vão para o Claude — nenhum arquivo.
// Ele roda numa pasta vazia, sem ferramentas além de WebSearch/WebFetch, e com tempo limite.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { KINDS } = require('./schema');

const TIMEOUT_MS = 8 * 60 * 1000;

const str = { type: 'string' };
const strList = { type: 'array', items: str };
const WORK_SCHEMA = {
  type: 'object',
  properties: {
    ref: str, kind: { type: 'string', enum: KINDS }, title: str, originalTitle: str, series: str, number: str, volume: { type: ['integer', 'null'] },
    authors: strList, artists: strList, translators: strList, publisher: str, year: { type: ['integer', 'null'] }, month: { type: ['integer', 'null'] },
    language: str, isbn: str, category: str, tags: strList, description: str, rtl: { type: 'boolean' }, links: strList, confidence: { type: 'string', enum: ['alta', 'media', 'baixa'] }, note: str,
  },
  required: ['ref', 'kind', 'title', 'series', 'number', 'authors', 'artists', 'publisher', 'year', 'language', 'category', 'tags', 'description', 'confidence'],
};
const SCHEMA = {
  type: 'object',
  properties: { works: { type: 'array', items: WORK_SCHEMA }, seriesNotes: { type: 'array', items: { type: 'object', properties: { name: str, description: str, publisher: str }, required: ['name', 'description'] } }, summary: str },
  required: ['works', 'summary'],
};

// ── Localizar o CLI ──────────────────────────────────────────────────────

/**
 * No Windows, o caminho que dá para iniciar. A instalação pelo npm deixa três arquivos na mesma
 * pasta: "claude" (para o Git Bash, que o Windows não sabe abrir), "claude.cmd" e "claude.ps1".
 * O "where" devolve o primeiro, sem extensão, e iniciar por ele dava "spawn … ENOENT". Aqui o
 * caminho sem extensão (ou .ps1) vira o .exe ou o .cmd que está ao lado; '' se não há nenhum.
 */
function runnablePath(p, platform = process.platform) {
  if (!p) return '';
  if (platform !== 'win32') return fs.existsSync(p) ? p : '';
  const ext = path.extname(p).toLowerCase();
  if (['.exe', '.cmd', '.bat'].includes(ext)) return fs.existsSync(p) ? p : '';
  const base = ext === '.ps1' ? p.slice(0, -4) : p;
  for (const e of ['.exe', '.cmd', '.bat']) if (fs.existsSync(base + e)) return base + e;
  return '';
}

function findClaude(configured = '') {
  const chosen = runnablePath(configured);
  if (chosen) return chosen;
  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'claude', 'claude.exe')]
    : [path.join(home, '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude', path.join(home, '.npm-global', 'bin', 'claude')];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  // No PATH (o app aberto pelo Finder/menu não herda o PATH do terminal, por isso por último)
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    for (const line of (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) { const ok = runnablePath(line); if (ok) return ok; }
  } catch { /* sem where/which */ }
  return '';
}

function claudeVersion(exe) {
  try {
    const r = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000, shell: /\.(cmd|bat)$/i.test(exe) });
    return (r.stdout || '').trim().split(/\s/)[0] || null;
  } catch { return null; }
}

// ── Prompt ───────────────────────────────────────────────────────────────

const KIND_PT = { comic: 'HQ', manga: 'mangá', book: 'livro', magazine: 'revista' };

/** Uma linha por obra: ref, arquivo, formato, páginas e o que já se sabe. */
function describeWork(d, ref) {
  const m = d.meta || {};
  const known = [
    m.title && `título "${m.title}"`, m.series && `série "${m.series}"`, m.number && `nº ${m.number}`, m.volume != null && `vol. ${m.volume}`,
    m.authors?.length && `autoria: ${m.authors.join(', ')}`, m.artists?.length && `arte: ${m.artists.join(', ')}`, m.publisher && `editora ${m.publisher}`,
    m.year && `ano ${m.year}`, m.isbn && `ISBN ${m.isbn}`, m.language && `idioma ${m.language}`,
  ].filter(Boolean).join('; ');
  return `${ref} · arquivo "${d.name}" · ${String(d.format || '').toUpperCase()}${d.pages ? ` · ${d.pages} páginas` : ''} · parece ${KIND_PT[m.kind] || 'obra'}${known ? ` · já sei: ${known}` : ''}`;
}

function buildPrompt(drafts, { categories = [], tags = [], publishers = [], series = [], descriptionMax = 600, instructions = '', covers = 0 } = {}) {
  const lines = drafts.map((d, i) => describeWork(d, `W${i + 1}`));
  return [
    'Você ajuda a catalogar um acervo pessoal de HQs antigas (gibis, álbuns, mangás, revistas) e livros num app de leitura.',
    'Estas são as obras que estão sendo cadastradas agora (o "ref" identifica cada uma na resposta):',
    '',
    ...lines,
    '',
    'Para CADA obra, pesquise na internet (WebSearch e, se precisar, WebFetch — bons lugares: Guia dos Quadrinhos, Comic Vine, Grand Comics Database, MyAnimeList, sites das editoras, Skoob, Goodreads, catálogos de bibliotecas) e devolva em "works":',
    '- ref: o mesmo ref da lista.',
    '- kind: comic (HQ), manga, book (livro) ou magazine (revista/almanaque).',
    '- title: o título da edição/história (para HQs, o título da história principal, se houver; senão repita a série). Para livros, o título do livro.',
    '- originalTitle: o título original, se for tradução. series, number (só o número, como texto: "12", "12A", "Anual 3") e volume (inteiro ou null).',
    '- authors (roteiro/escrita), artists (desenho, arte-final, cores, capa), translators.',
    '- publisher: a editora DESTA edição (no Brasil, a editora brasileira). year e month da publicação desta edição.',
    '- language: código ISO 639-1 ("pt", "en"). isbn, se houver.',
    `- category: um gênero curto (ex.: Faroeste, Super-heróis, Terror, Ficção científica, Romance, Humor).${categories.length ? ` Prefira um destes, que já existem no acervo: ${categories.slice(0, 40).join(', ')}.` : ''}`,
    `- tags: até 6 palavras-chave curtas, em minúsculas, sem #.${tags.length ? ` Reaproveite estas quando servirem (viram filtros no app): ${tags.slice(0, 60).join(', ')}.` : ''}`,
    `- description: sinopse em português do Brasil, objetiva, NO MÁXIMO ${descriptionMax} caracteres, sem spoilers do final, sem links.`,
    '- rtl: true só para mangá lido da direita para a esquerda. links: até 3 URLs de páginas de referência sobre ESTA edição.',
    '- confidence: alta (achou a edição exata), media (achou a obra mas não a edição) ou baixa (não achou: devolva o que já se sabe, sem inventar). note: uma frase se algo merecer atenção.',
    // Só quando pedido (covers = quantas por obra): a imagem da capa, achada na mesma pesquisa
    covers ? `- covers: até ${covers} opções da IMAGEM DA CAPA desta edição, a melhor primeiro, tiradas das páginas que você já abriu (site da editora, livrarias como a Amazon, Guia dos Quadrinhos, Comic Vine, Skoob, Goodreads, Open Library…). type "image": o endereço DIRETO da imagem (termina em .jpg/.png/.webp ou é de um servidor de imagens; prefira a maior versão: na Amazon, tire o trecho de tamanho do nome, como "._AC_SY300_"). type "page": o endereço de uma página que mostra essa capa, quando você não tiver o endereço direto. site: o nome do site. note: se merecer atenção (ex.: "capa da 1ª edição", "capa em inglês"). Precisa ser a capa DESTA edição; nunca invente endereços. Se não achar, devolva a lista vazia.` : null,
    publishers.length ? `Grafias de editoras já usadas no acervo (use a mesma grafia quando for a mesma editora): ${publishers.slice(0, 40).join(', ')}.` : '',
    series.length ? `Séries que já existem no acervo (use exatamente o mesmo nome quando for a mesma série): ${series.slice(0, 60).join(', ')}.` : '',
    '',
    'Em "seriesNotes", para cada série nova que aparecer (não as que já existem), uma descrição curta da série em português (até 400 caracteres) e a editora.',
    '"summary": uma ou duas frases em português dizendo o que você encontrou.',
    'Nunca invente: campo que você não confirmou fica vazio (ou com o que já se sabia).',
    instructions ? `\nInstruções do usuário: ${instructions}` : '',
    '',
    'Seja rápido: poucas buscas bem escolhidas por obra.',
  ].filter((l) => l !== null).join('\n');
}

// ── Execução ─────────────────────────────────────────────────────────────

function describeTool(name, input) {
  if (name === 'WebSearch') return `Pesquisando: ${input?.query || ''}`;
  if (name === 'WebFetch') {
    try { return `Lendo ${new URL(input?.url || '').hostname.replace(/^www\./, '')}`; } catch { return 'Lendo uma página'; }
  }
  if (name === 'StructuredOutput') return 'Organizando a resposta…';
  return null;
}

function killTree(child) {
  if (!child || child.exitCode != null) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }); } catch { /* já saiu */ }
  }
  try { child.kill('SIGKILL'); } catch { /* já saiu */ }
}

class ClaudeError extends Error {
  constructor(message, code) { super(message); this.friendly = true; this.code = code; }
}

const NO_CLI = 'Para pesquisar os dados é preciso ter o Claude Code neste computador, e não o encontrei. Instale por claude.com/claude-code, abra um terminal, rode "claude" e entre na sua conta. Depois feche e abra o Alexandria.';
const LOGIN_HINT = 'abra um terminal e rode "claude" para entrar na sua conta.';
/** O erro fala de login/credencial? (o texto vem do Claude, em inglês) */
const isAuthError = (msg) => /log ?in|authenticat|unauthori[sz]ed|credential|api key|oauth|auth token|\b401\b/i.test(String(msg || ''));

/**
 * Roda o Claude e devolve o objeto estruturado. onProgress(texto) recebe "Pesquisando: …".
 * Lança ClaudeError com mensagem amigável; AbortError se cancelado.
 *
 * onStats(gasto) recebe, no fim, quanto a pesquisa gastou (ver usageOf) — também quando ela falha
 * depois de o Claude ter respondido.
 *
 * No servidor: `env` leva o login (token) só para este processo, e `loginHint` / `noCliMessage`
 * trocam as orientações de "abra um terminal" pelas da tela de Configurações.
 */
function runClaude({ exe, prompt, schema = SCHEMA, model = '', workDir, onProgress, onStats, signal, timeoutMs = TIMEOUT_MS, env = null, loginHint = LOGIN_HINT, noCliMessage = NO_CLI }) {
  return new Promise((resolve, reject) => {
    exe = runnablePath(exe);
    if (!exe) { reject(new ClaudeError(noCliMessage, 'NO_CLI')); return; }
    const startedAt = Date.now();
    const tools = { searches: 0, fetches: 0 };
    fs.mkdirSync(workDir, { recursive: true });
    const args = ['-p', '--output-format', 'stream-json', '--verbose',
      '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch',
      '--permission-prompts', 'none', '--no-session-persistence', '--strict-mcp-config',
      '--disable-slash-commands', '--json-schema', JSON.stringify(schema)];
    if (model) args.push('--model', model);
    const isScript = /\.(cmd|bat)$/i.test(exe);
    const child = isScript
      ? spawn('cmd.exe', ['/d', '/s', '/c', exe, ...args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))], { cwd: workDir, windowsHide: true, windowsVerbatimArguments: true, ...(env ? { env } : {}) })
      : spawn(exe, args, { cwd: workDir, windowsHide: true, ...(env ? { env } : {}) });
    let result = null;
    let stderr = '';
    let buf = '';
    let timedOut = false;
    let settled = false;
    const finish = (fn) => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); } };
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'assistant') {
          for (const c of ev.message?.content || []) {
            if (c.type !== 'tool_use') continue;
            if (c.name === 'WebSearch') tools.searches++; else if (c.name === 'WebFetch') tools.fetches++;
            const t = describeTool(c.name, c.input);
            if (t) onProgress?.(t, { ...tools });
          }
        } else if (ev.type === 'result') result = ev;
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
    child.on('error', (err) => finish(() => reject(err.code === 'ENOENT' ? new ClaudeError(noCliMessage, 'NO_CLI') : new ClaudeError(`Não foi possível iniciar o Claude Code (${exe}): ${err.message}. Feche e abra o app; se continuar, reinstale o Claude Code.`, 'SPAWN'))));
    child.on('close', (code) => finish(() => {
      if (result) { try { onStats?.(usageOf(result, { startedAt, ...tools })); } catch { /* quem ouve é que trata */ } }
      if (signal?.aborted) { reject(Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' })); return; }
      if (!result) {
        if (timedOut) { reject(new ClaudeError(`O Claude demorou mais de ${Math.round(timeoutMs / 60000)} minutos e foi interrompido.`, 'TIMEOUT')); return; }
        const last = stderr.trim().split(/\r?\n/).pop() || `terminou sem resposta (código ${code})`;
        const auth = isAuthError(last);
        reject(new ClaudeError(`O Claude não respondeu: ${last}${auth ? ` — ${loginHint}` : ''}`, auth ? 'AUTH' : 'NO_RESULT'));
        return;
      }
      if (result.is_error) {
        let msg = String(result.result || result.subtype || 'erro desconhecido');
        const auth = isAuthError(msg);
        if (auth) msg += ` — ${loginHint}`;
        reject(new ClaudeError(`O Claude devolveu um erro: ${msg}`, auth ? 'AUTH' : 'CLAUDE_ERROR'));
        return;
      }
      let data = result.structured_output;
      if (!data || typeof data !== 'object') {
        try { data = JSON.parse(result.result || ''); } catch { reject(new ClaudeError('O Claude respondeu num formato inesperado. Tente de novo.', 'BAD_FORMAT')); return; }
      }
      resolve(data);
    }));
  });
}

/**
 * Quanto uma pesquisa gastou, pelo que o Claude Code informa no fim ("result"):
 *  - inputTokens: tudo o que o Claude leu (o pedido, as páginas, e o contexto do próprio Claude
 *    Code, que vai em toda conversa); cachedTokens: a parte disso que veio do cache (mais barata).
 *  - outputTokens: o que ele escreveu.
 *  - costUsd: o preço de tabela da API para esse uso. Com o login de um plano (Pro, Max…) não é
 *    cobrado à parte: sai da cota do plano.
 */
function usageOf(result, { startedAt = Date.now(), searches = 0, fetches = 0 } = {}) {
  const u = result?.usage || {};
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return {
    inputTokens: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens),
    cachedTokens: n(u.cache_read_input_tokens),
    outputTokens: n(u.output_tokens),
    costUsd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : null,
    turns: n(result?.num_turns),
    durationMs: Date.now() - startedAt,
    searches: Math.max(searches, n(u.server_tool_use?.web_search_requests)),
    fetches: Math.max(fetches, n(u.server_tool_use?.web_fetch_requests)),
    model: Object.keys(result?.modelUsage || {})[0] || '',
  };
}

/**
 * Limpa a resposta (tipos, tamanhos, URLs) antes de usar. Devolve { works: Map(ref → dados),
 * covers: Map(ref → { images, pages }) só das obras para as quais vieram capas, seriesNotes, summary }.
 */
function cleanSuggestion(data, { descriptionMax = 600 } = {}) {
  const t = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const list = (v, max, len = 160) => [...new Set((Array.isArray(v) ? v : []).map((x) => t(x, len)).filter(Boolean))].slice(0, max);
  const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
  const works = new Map();
  const covers = new Map();
  for (const w of Array.isArray(data?.works) ? data.works : []) {
    const ref = t(w?.ref, 10).toUpperCase();
    if (!/^W\d+$/.test(ref)) continue;
    if (Array.isArray(w.covers) && w.covers.length) {
      const found = cleanCoverAnswer({ covers: w.covers });
      if (found.images.length || found.pages.length) covers.set(ref, { images: found.images, pages: found.pages });
    }
    works.set(ref, {
      kind: KINDS.includes(w.kind) ? w.kind : null,
      title: t(w.title, 300), originalTitle: t(w.originalTitle, 300), series: t(w.series, 200), number: t(w.number, 24), volume: int(w.volume, 0, 9999),
      authors: list(w.authors, 12), artists: list(w.artists, 12), translators: list(w.translators, 6), publisher: t(w.publisher, 160),
      year: int(w.year, 1450, 2100), month: int(w.month, 1, 12), language: t(w.language, 8).toLowerCase().slice(0, 2), isbn: t(w.isbn, 20).replace(/[^0-9Xx]/g, ''),
      category: t(w.category, 80), tags: list(w.tags, 8, 40).map((x) => x.replace(/^#+/, '').toLowerCase()),
      description: String(w.description ?? '').replace(/[ \t]+/g, ' ').trim().slice(0, Math.max(descriptionMax + 150, 600)),
      rtl: w.rtl === true, links: list(w.links, 3, 500).filter((u) => /^https?:\/\/\S+$/i.test(u)),
      confidence: ['alta', 'media', 'baixa'].includes(w.confidence) ? w.confidence : 'baixa', note: t(w.note, 300),
    });
  }
  const seriesNotes = (Array.isArray(data?.seriesNotes) ? data.seriesNotes : []).map((x) => ({ name: t(x?.name, 200), description: t(x?.description, 1000), publisher: t(x?.publisher, 160) })).filter((x) => x.name && x.description);
  return { works, covers, seriesNotes, summary: t(data?.summary, 600) };
}

// ── Capa ─────────────────────────────────────────────────────────────────

const COVER_ITEM = { type: 'object', properties: { url: str, type: { type: 'string', enum: ['image', 'page'] }, site: str, note: str }, required: ['url', 'type'] };
const COVER_SCHEMA = {
  type: 'object',
  properties: { covers: { type: 'array', items: COVER_ITEM }, summary: str },
  required: ['covers', 'summary'],
};

/** O formato da resposta da pesquisa dos dados; com `covers`, cada obra traz também as capas achadas. */
function schemaFor({ covers = false } = {}) {
  if (!covers) return SCHEMA;
  const work = { ...WORK_SCHEMA, properties: { ...WORK_SCHEMA.properties, covers: { type: 'array', items: COVER_ITEM } }, required: [...WORK_SCHEMA.required, 'covers'] };
  return { ...SCHEMA, properties: { ...SCHEMA.properties, works: { type: 'array', items: work } } };
}

/** Pedido para achar a capa de UMA obra: endereços de imagens (melhor) ou de páginas que a mostram. */
function buildCoverPrompt(d, { instructions = '' } = {}) {
  return [
    'Você ajuda a catalogar um acervo pessoal de HQs antigas, mangás, revistas e livros. Preciso da IMAGEM DA CAPA desta edição:',
    '',
    describeWork(d, 'W1'),
    '',
    'Pesquise na internet (WebSearch; use WebFetch para abrir as páginas e achar o endereço da imagem). Bons lugares: o site da editora, livrarias (Amazon, Estante Virtual, Saraiva, Livraria Cultura, Leitura, Martins Fontes, Travessa), Skoob, Goodreads, Guia dos Quadrinhos, Comic Vine, Grand Comics Database, MyAnimeList, Mercado Livre, Open Library e Google Books.',
    'Devolva em "covers" até 8 opções, a melhor primeiro:',
    '- type "image": o endereço DIRETO da imagem da capa (termina em .jpg/.png/.webp ou é de um servidor de imagens, como m.media-amazon.com/images/I/…). Prefira a maior versão: na Amazon, tire o trecho de tamanho do nome (ex.: "._AC_SY300_" ou "._SX331_BO1,204,203,200_") para chegar à original.',
    '- type "page": o endereço de uma página que mostra essa capa (a imagem principal da página é usada), quando você não achar o endereço direto da imagem.',
    '- site: o nome do site. note: algo que mereça atenção (ex.: "capa da 1ª edição", "capa em inglês").',
    'Precisa ser a capa DESTA edição (mesmo título, número/volume e editora; no Brasil, a edição brasileira). Na dúvida, inclua e explique na note. Nunca invente endereços: só os que você viu de verdade.',
    '"summary": uma frase em português dizendo o que encontrou.',
    instructions ? `\nInstruções do usuário: ${instructions}` : '',
    '',
    'Seja rápido: poucas buscas bem escolhidas.',
  ].filter((l) => l !== null).join('\n');
}

/** A Amazon põe o tamanho no nome da imagem ("…._AC_SY300_.jpg"): sem ele vem a original. */
function largerImage(url) {
  const m = /^(https?:\/\/[^/]*(?:media-amazon|images-amazon|ssl-images-amazon)\.com\/images\/[^?#]*?)\._[^/]*?_\.(jpe?g|png|webp)(\?.*)?$/i.exec(url);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** Limpa a resposta da capa: { images: [url], pages: [url], notes: Map(url → note), summary }. */
function cleanCoverAnswer(data) {
  const t = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const images = [];
  const pages = [];
  for (const c of (Array.isArray(data?.covers) ? data.covers : []).slice(0, 12)) {
    const url = t(c?.url, 1000);
    if (!/^https?:\/\/\S+$/i.test(url)) continue;
    if (c.type === 'page') { if (!pages.includes(url)) pages.push(url); continue; }
    const u = largerImage(url) || url; // a original, sem repetir a mesma capa em dois tamanhos
    if (!images.includes(u)) images.push(u);
  }
  return { images, pages, summary: t(data?.summary, 600) };
}

/** Modelos oferecidos nas telas ('' = o padrão do Claude Code). São os nomes curtos que o Claude Code aceita em --model. */
const MODELS = ['', 'opus', 'sonnet', 'haiku'];

module.exports = { MODELS, SCHEMA, COVER_SCHEMA, schemaFor, findClaude, runnablePath, claudeVersion, describeWork, buildPrompt, buildCoverPrompt, cleanCoverAnswer, runClaude, usageOf, cleanSuggestion, ClaudeError, killTree, isAuthError };
