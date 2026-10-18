// Sugestões com o Claude Code CLI (como no Prepara Telegram): o Claude pesquisa o curso na
// internet, devolve título, autor, descrição, categoria e imagens de capa, e revisa a
// estrutura montada pelas regras (renomear, ocultar avisos, juntar módulos, perguntas).
//
// Só a LISTA de nomes, tamanhos e durações vai para o Claude — nenhum arquivo do curso.
// Ele roda numa pasta vazia, sem ferramentas além de WebSearch/WebFetch, e com tempo limite.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { formatBytes, formatClock } = require('./shared/format');

const TIMEOUT_MS = 6 * 60 * 1000;

const OPS = ['renameModule', 'renameLesson', 'hideLesson', 'moveLesson', 'mergeModules', 'orderModules'];
const OP_SCHEMA = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: OPS },
    id: { type: 'string' },
    title: { type: 'string' },
    to: { type: 'string' },
    ids: { type: 'array', items: { type: 'string' } },
  },
  required: ['op'],
};
const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    author: { type: 'string' },
    description: { type: 'string' },
    category: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    images: { type: 'array', items: { type: 'string' } },
    pages: { type: 'array', items: { type: 'string' } },
    operations: { type: 'array', items: OP_SCHEMA },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, operations: { type: 'array', items: OP_SCHEMA } }, required: ['label', 'operations'] } },
        },
        required: ['text', 'options'],
      },
    },
    summary: { type: 'string' },
  },
  required: ['title', 'author', 'description', 'category', 'tags', 'images', 'pages', 'operations', 'questions', 'summary'],
};

// ── Localizar o CLI ──────────────────────────────────────────────────────

function findClaude(configured = '') {
  if (configured && fs.existsSync(configured)) return configured;
  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'claude', 'claude.exe')]
    : [path.join(home, '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude', path.join(home, '.npm-global', 'bin', 'claude')];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  // No PATH (o app aberto pelo Finder/menu não herda o PATH do terminal, por isso por último)
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const first = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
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

const KIND_PT = { video: 'vídeo', audio: 'áudio', pdf: 'PDF', image: 'imagem', text: 'texto', file: 'arquivo' };

/** A proposta em texto compacto, com ids curtos (M1, L1…). Corta cursos enormes. */
function describeDraft(draft, short, { maxLessons = 450 } = {}) {
  const lines = [];
  let shown = 0;
  for (const m of draft.modules) {
    lines.push(`${short(m.id)} "${m.title || '(sem módulo)'}" — ${m.lessons.length} aula(s)`);
    const budget = Math.max(3, Math.floor(maxLessons / Math.max(1, draft.modules.length)));
    m.lessons.forEach((l, i) => {
      if (i >= budget) { if (i === budget) lines.push(`   … mais ${m.lessons.length - budget} aula(s) parecidas`); return; }
      shown++;
      const items = l.items.map((it) => {
        const extra = it.durationSec ? ` ${formatClock(it.durationSec)}` : it.size ? ` ${formatBytes(it.size)}` : '';
        return `${KIND_PT[it.kind]}${it.title && it.title !== l.title ? ` "${it.title}"` : ''}${extra}${it.bundle ? ' (pasta de código/notas em .zip)' : ''}`;
      });
      if (l.text) items.push(`descrição: "${l.text.replace(/\s+/g, ' ').slice(0, 90)}${l.text.length > 90 ? '…' : ''}"`);
      lines.push(`   ${short(l.id)} "${l.title}"${l.hidden ? ' (oculta)' : ''} — ${items.join(', ') || 'vazia'}  [pasta: ${l.rel || '-'}]`);
    });
  }
  return { text: lines.join('\n'), shown };
}

function buildPrompt(draft, short, { categories = [], tags = [], descriptionMax = 400, imageCount = 10, instructions = '' } = {}) {
  const { text } = describeDraft(draft, short);
  const ignored = (draft.ignored || []).slice(0, 15).map((i) => `- ${i.rel} (${i.reason})`).join('\n');
  return [
    'Você ajuda a cadastrar um curso pessoal (aulas baixadas para estudo próprio) num app de cursos.',
    `A pasta do curso se chama: "${draft.sourceName}". Ela estava dentro da pasta "${path.basename(path.dirname(draft.sourcePath || '')) || '-'}".`,
    'O app já montou a estrutura abaixo a partir das pastas e arquivos (ids entre os nomes: M = módulo, L = aula):',
    '',
    text,
    ignored ? `\nArquivos deixados de fora:\n${ignored}` : '',
    '',
    'Faça duas coisas:',
    '',
    '1. Pesquise na internet (WebSearch e, se precisar, WebFetch) para identificar o curso e devolva:',
    '- title: o nome oficial e limpo do curso (sem autor, sem ano, sem versão de distribuição).',
    '- author: quem ensina (pessoa ou escola). Vazio se não descobrir.',
    `- description: em português do Brasil, objetiva, sobre o que o curso ensina, NO MÁXIMO ${descriptionMax} caracteres, sem links nem hashtags.`,
    `- category: uma categoria curta.${categories.length ? ` Prefira uma destas, que já existem no app: ${categories.join(', ')}.` : ''}`,
    `- tags: até 5 palavras-chave curtas, em minúsculas e sem #.${tags.length ? ` Reaproveite estas quando servirem (são as que já existem e viram filtros no app): ${tags.slice(0, 60).join(', ')}.` : ''}`,
    `- images: até ${imageCount} URLs DIRETAS de imagens com boa resolução para a capa (thumbnail/banner oficial do curso, foto do instrutor, arte da página de vendas). Só URLs que você realmente viu — não invente endereços.`,
    '- pages: até 4 URLs de páginas sobre o curso (página de vendas, plataforma), para o app buscar mais imagens.',
    '',
    '2. Revise a estrutura e devolva em "operations" só as correções que valem a pena:',
    '- renameModule {id, title} / renameLesson {id, title}: títulos claros, em ordem, sem lixo (marcas de quem distribuiu, "ext", códigos). Mantenha a numeração útil ("Aula 3 · …"). Não renomeie o que já está bom.',
    '- hideLesson {id}: aulas que não são conteúdo (cupons de desconto, links de grupo, "formulário para envio do kit", avisos de plataforma).',
    '- moveLesson {id, to}: aula no módulo errado. mergeModules {ids, title}: módulos que são um só. orderModules {ids}: ordem dos módulos, se estiver errada.',
    '- Se a pasta parecer conter VÁRIOS cursos independentes (um "pack"), não reorganize: diga isso no summary.',
    '',
    'Em "questions" (no máximo 3), pergunte só o que for realmente ambíguo, cada pergunta com 2 ou 3 opções curtas; cada opção traz as operations que o app aplica se ela for escolhida (lista vazia = deixar como está).',
    '"summary": uma ou duas frases em português dizendo o que você encontrou e mudou.',
    instructions ? `\nInstruções do usuário: ${instructions}` : '',
    '',
    'Seja rápido: poucas buscas bem escolhidas bastam.',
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

/**
 * Roda o Claude e devolve o objeto estruturado. onProgress(texto) recebe "Pesquisando: …".
 * Lança ClaudeError com mensagem amigável; AbortError se cancelado.
 */
function runClaude({ exe, prompt, schema = SCHEMA, model = '', workDir, onProgress, signal, timeoutMs = TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    if (!exe) { reject(new ClaudeError('Não encontrei o Claude Code (claude) neste computador. Instale e entre na sua conta, ou indique o caminho em Configurações › Claude.', 'NO_CLI')); return; }
    fs.mkdirSync(workDir, { recursive: true });
    const args = ['-p', '--output-format', 'stream-json', '--verbose',
      '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch',
      '--permission-prompts', 'none', '--no-session-persistence', '--strict-mcp-config',
      '--disable-slash-commands', '--json-schema', JSON.stringify(schema)];
    if (model) args.push('--model', model);
    const isScript = /\.(cmd|bat)$/i.test(exe);
    const child = isScript
      ? spawn('cmd.exe', ['/d', '/s', '/c', exe, ...args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))], { cwd: workDir, windowsHide: true, windowsVerbatimArguments: true })
      : spawn(exe, args, { cwd: workDir, windowsHide: true });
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
            if (c.type === 'tool_use') { const t = describeTool(c.name, c.input); if (t) onProgress?.(t); }
          }
        } else if (ev.type === 'result') result = ev;
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
    child.on('error', (err) => finish(() => reject(new ClaudeError(`Não foi possível iniciar o Claude: ${err.message}`, 'SPAWN'))));
    child.on('close', (code) => finish(() => {
      if (signal?.aborted) { reject(Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' })); return; }
      if (!result) {
        if (timedOut) { reject(new ClaudeError(`O Claude demorou mais de ${Math.round(timeoutMs / 60000)} minutos e foi interrompido.`, 'TIMEOUT')); return; }
        const last = stderr.trim().split(/\r?\n/).pop() || `terminou sem resposta (código ${code})`;
        reject(new ClaudeError(`O Claude não respondeu: ${last}`, 'NO_RESULT'));
        return;
      }
      if (result.is_error) {
        let msg = String(result.result || result.subtype || 'erro desconhecido');
        if (/login|auth|credential|api key/i.test(msg)) msg += ' — abra um terminal e rode "claude" para entrar na sua conta.';
        reject(new ClaudeError(`O Claude devolveu um erro: ${msg}`, 'CLAUDE_ERROR'));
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

/** Limpa a resposta (tipos, tamanhos, URLs) antes de usar. */
function cleanSuggestion(data, { descriptionMax = 400 } = {}) {
  const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const urls = (list, max) => [...new Set((Array.isArray(list) ? list : []).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\/\S+$/i.test(u)))].slice(0, max);
  const ops = (list) => (Array.isArray(list) ? list : []).filter((o) => o && OPS.includes(o.op)).slice(0, 400);
  return {
    title: str(data.title, 300),
    author: str(data.author, 200),
    description: str(data.description, Math.max(descriptionMax + 100, 500)),
    category: str(data.category, 80),
    tags: [...new Set((Array.isArray(data.tags) ? data.tags : []).map((t) => str(t, 40)).filter(Boolean))].slice(0, 6),
    images: urls(data.images, 20),
    pages: urls(data.pages, 6),
    operations: ops(data.operations),
    questions: (Array.isArray(data.questions) ? data.questions : []).slice(0, 4).map((q) => ({
      text: str(q?.text, 400),
      options: (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o) => ({ label: str(o?.label, 80) || 'Ok', operations: ops(o?.operations) })),
    })).filter((q) => q.text && q.options.length),
    summary: str(data.summary, 600),
  };
}

module.exports = { SCHEMA, OPS, findClaude, claudeVersion, describeDraft, buildPrompt, runClaude, cleanSuggestion, ClaudeError, killTree };
