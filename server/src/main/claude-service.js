// O Claude Code dentro do servidor: onde está o programa, o login guardado e como rodá-lo.
//
// No desktop o Claude usa o login que você fez no terminal. Num container não há terminal nem
// navegador, então o login é um código de longa duração gerado no SEU computador com
// "claude setup-token" e colado na tela de Configurações. Ele fica criptografado na pasta de
// configurações e só é entregue ao processo do Claude, pela variável CLAUDE_CODE_OAUTH_TOKEN,
// na hora de cada pesquisa — nunca volta para o navegador nem aparece nos registros.
//
// O Claude roda numa pasta vazia, só com as ferramentas de pesquisa na internet, e recebe
// apenas os nomes dos arquivos e os dados já conhecidos das obras (ver shared/claude.js).
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { EventEmitter } = require('events');
const claude = require('./shared/claude');
const review = require('./shared/review');
const { userError } = require('./shared/errors');

const SETTINGS = ['claudeOn', 'claudeModel', 'claudeInstructions', 'descriptionMax', 'reviewBatch'];
const TEST_TIMEOUT_MS = 3 * 60 * 1000;
/** Outros logins que, se estivessem no ambiente do container, passariam na frente do código da sua conta. */
const OTHER_LOGINS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL'];

const LOGIN_HINT = 'confira o código de login em Configurações › Claude (gere outro com "claude setup-token" se este venceu).';
const NO_CLI = 'O Claude Code não está instalado neste servidor. Atualize o app Alexandria no ZimaOS para a versão mais recente.';

/**
 * Limpa o código colado: o terminal quebra códigos longos em várias linhas e às vezes vem junto
 * um "export CLAUDE_CODE_OAUTH_TOKEN=". Lança erro com texto para a pessoa se não servir.
 */
function cleanToken(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/^export\s+/i, '').replace(/^CLAUDE_CODE_OAUTH_TOKEN\s*=\s*/i, '').replace(/^["']|["']$/g, '');
  t = t.replace(/\s+/g, '');
  if (!t) throw userError('Cole o código gerado pelo "claude setup-token".', 'EMPTY');
  if (/^sk-ant-api/i.test(t)) throw userError('Isto é uma chave de API (paga por uso), não o código da sua conta. Gere o código com "claude setup-token".', 'API_KEY');
  if (t.length < 40 || t.length > 600 || /[^\x21-\x7e]/.test(t)) throw userError('Isto não parece o código do "claude setup-token". Copie o código inteiro, do começo ao fim, sem o resto do texto do terminal.', 'INVALID');
  return t;
}

class ClaudeService extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./shared/store').SettingsStore} o.settings
   * @param {string} o.configDir
   * @param {string} [o.exe]        caminho do programa (testes); senão ALEXANDRIA_CLAUDE ou a busca padrão
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ settings, configDir, exe = '', log = () => {} }) {
    super();
    this.settings = settings;
    this.dir = path.join(configDir, 'claude');
    this.exeOverride = exe || process.env.ALEXANDRIA_CLAUDE || '';
    this.log = log;
    this.found = null; // { path, version } — o programa não muda enquanto o servidor está ligado
    this.testing = null;
  }

  // ── O programa ───────────────────────────────────────────────────────────

  exe() {
    if (this.exeOverride) return fs.existsSync(this.exeOverride) ? this.exeOverride : '';
    if (!this.found) this.found = { path: claude.findClaude(), version: undefined };
    return this.found.path;
  }

  /** Versão do Claude Code (sem travar o servidor enquanto ele responde). */
  version() {
    const exe = this.exe();
    if (!exe) return Promise.resolve(null);
    if (this.found?.path === exe && this.found.version !== undefined) return Promise.resolve(this.found.version);
    return new Promise((resolve) => {
      const done = (v) => { this.found = { path: exe, version: v }; resolve(v); };
      const opts = { encoding: 'utf8', windowsHide: true, timeout: 20000, env: this.env({ withToken: false }) };
      const cb = (err, stdout) => done(err ? null : String(stdout || '').trim().split(/\s/)[0] || null);
      try {
        if (/\.(cmd|bat)$/i.test(exe)) execFile('cmd.exe', ['/d', '/s', '/c', exe, '--version'], opts, cb);
        else execFile(exe, ['--version'], opts, cb);
      } catch { done(null); }
    });
  }

  // ── O login ──────────────────────────────────────────────────────────────

  hasToken() { return this.settings.hasSecret('claudeToken'); }

  setToken(raw) {
    const token = cleanToken(raw);
    this.settings.set({ claudeToken: token, claudeTokenAt: new Date().toISOString(), claudeTokenHint: token.slice(-4), claudeTest: null });
    this.log('claude: código de login guardado');
    return this.publicState();
  }

  clearToken() {
    this.settings.set({ claudeToken: '', claudeTokenAt: null, claudeTokenHint: '', claudeTest: null });
    this.log('claude: código de login apagado');
    return this.publicState();
  }

  /**
   * O ambiente do processo do Claude: pastas dele dentro das configurações (o usuário do
   * container pode não ter uma pasta pessoal gravável), sem atualização automática nem
   * telemetria, e só com o login da sua conta.
   */
  env({ withToken = true } = {}) {
    const env = { ...process.env };
    for (const k of OTHER_LOGINS) delete env[k];
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const home = path.join(this.dir, 'home');
    try { fs.mkdirSync(home, { recursive: true }); } catch { /* o Claude avisa se não conseguir gravar */ }
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: path.join(this.dir, 'config'),
      DISABLE_UPDATES: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    });
    // No Windows (desenvolvimento) a pasta pessoal fica como está: o programa depende dela para se achar
    if (process.platform !== 'win32') env.HOME = home;
    if (withToken) {
      const token = this.settings.get('claudeToken');
      if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
    return env;
  }

  /** Pronto para pesquisar? Lança o motivo, com o caminho para resolver. */
  assertReady() {
    if (!this.settings.get('claudeOn')) throw userError('A pesquisa com o Claude está desligada em Configurações › Claude.', 'OFF');
    if (!this.exe()) throw userError(NO_CLI, 'NO_CLI');
    if (!this.hasToken()) throw userError('O Claude ainda não tem o login da sua conta. Abra Configurações › Claude e siga o passo a passo.', 'NO_TOKEN');
  }

  // ── Configurações ────────────────────────────────────────────────────────

  setSettings(patch = {}) {
    const clean = {};
    if ('claudeOn' in patch) clean.claudeOn = !!patch.claudeOn;
    if ('claudeModel' in patch) {
      const m = String(patch.claudeModel || '').trim();
      if (m && !/^[\w.[\]:-]{1,60}$/.test(m)) throw userError('Nome de modelo inválido.', 'INVALID');
      clean.claudeModel = m;
    }
    if ('claudeInstructions' in patch) clean.claudeInstructions = String(patch.claudeInstructions || '').slice(0, 1000);
    if ('descriptionMax' in patch) {
      const n = Math.round(Number(patch.descriptionMax));
      if (!Number.isFinite(n) || n < 100 || n > 2000) throw userError('O tamanho da sinopse deve ficar entre 100 e 2000 caracteres.', 'INVALID');
      clean.descriptionMax = n;
    }
    if ('reviewBatch' in patch) clean.reviewBatch = review.cleanBatch(patch.reviewBatch);
    this.settings.set(clean);
    return this.publicState();
  }

  /** Quantas obras a revisão em lote manda ao Claude por vez. */
  reviewBatch() { try { return review.cleanBatch(this.settings.get('reviewBatch')); } catch { return review.BATCH_DEFAULT; } }

  options() {
    return { descriptionMax: this.settings.get('descriptionMax') || 600, instructions: this.settings.get('claudeInstructions') || '' };
  }

  /** O que a tela de Configurações mostra (nunca o código). */
  publicState() {
    const s = this.settings;
    return {
      installed: !!this.exe(),
      path: this.exe() || null,
      version: this.found?.version ?? null,
      hasToken: this.hasToken(),
      tokenHint: s.get('claudeTokenHint') || '',
      tokenAt: s.get('claudeTokenAt') || null,
      test: s.get('claudeTest') || null,
      testing: !!this.testing,
      ...Object.fromEntries(SETTINGS.map((k) => [k, s.get(k)])),
    };
  }

  async status() {
    await this.version();
    return this.publicState();
  }

  // ── Rodar ────────────────────────────────────────────────────────────────

  /** Uma pesquisa: devolve o objeto estruturado (ver shared/claude.js). */
  run({ prompt, schema, onProgress, onStats, signal, timeoutMs }) {
    this.assertReady();
    return claude.runClaude({
      exe: this.exe(), prompt, model: this.settings.get('claudeModel') || '', workDir: path.join(this.dir, 'trabalho'),
      onProgress, onStats, signal, env: this.env(), loginHint: LOGIN_HINT, noCliMessage: NO_CLI, ...(schema ? { schema } : {}), ...(timeoutMs ? { timeoutMs } : {}),
    }).catch((err) => {
      // Login recusado: fica registrado para as Configurações e o Diagnóstico mostrarem
      if (err?.code === 'AUTH') this.settings.set({ claudeTest: { at: new Date().toISOString(), ok: false, search: false, error: err.message } });
      throw err;
    });
  }

  /**
   * Confere o login com um pedido de verdade (o "claude auth status" só diz se há um código
   * configurado, não se ele vale) e se a pesquisa na internet funciona com esta conta.
   * Guarda e devolve { at, ok, search, error }.
   */
  test({ signal } = {}) {
    if (this.testing) return this.testing;
    if (!this.exe()) throw userError(NO_CLI, 'NO_CLI');
    if (!this.hasToken()) throw userError('Cole primeiro o código de login.', 'NO_TOKEN');
    this.testing = this._test(signal).finally(() => { this.testing = null; });
    return this.testing;
  }

  _test(signal) {
    const exe = this.exe();
    const workDir = path.join(this.dir, 'trabalho');
    fs.mkdirSync(workDir, { recursive: true });
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--tools', 'WebSearch', '--allowedTools', 'WebSearch',
      '--permission-prompts', 'none', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands'];
    const model = this.settings.get('claudeModel');
    if (model) args.push('--model', model);
    const prompt = 'Teste de funcionamento. Faça UMA busca na web por "Biblioteca de Alexandria" e depois responda apenas com a palavra: ok';
    return new Promise((resolve) => {
      const isScript = /\.(cmd|bat)$/i.test(exe);
      let child;
      try {
        child = isScript
          ? spawn('cmd.exe', ['/d', '/s', '/c', exe, ...args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))], { cwd: workDir, windowsHide: true, windowsVerbatimArguments: true, env: this.env() })
          : spawn(exe, args, { cwd: workDir, windowsHide: true, env: this.env() });
      } catch (err) { resolve(this._saveTest({ ok: false, search: false, error: `Não foi possível iniciar o Claude: ${err.message}` })); return; }
      let buf = '';
      let stderr = '';
      let result = null;
      let asked = false;
      let searchFailed = false;
      let timedOut = false;
      let settled = false;
      const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(this._saveTest(r)); };
      const onAbort = () => claude.killTree(child);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; claude.killTree(child); }, TEST_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        buf += d;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          for (const c of ev.message?.content || []) {
            if (ev.type === 'assistant' && c.type === 'tool_use' && c.name === 'WebSearch') asked = true;
            if (ev.type === 'user' && c.type === 'tool_result' && c.is_error) searchFailed = true;
          }
          if (ev.type === 'result') result = ev;
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt, 'utf8');
      child.on('error', (err) => finish({ ok: false, search: false, error: `Não foi possível iniciar o Claude: ${err.message}` }));
      child.on('close', (code) => {
        if (signal?.aborted) { finish({ ok: false, search: false, error: 'Teste interrompido.', canceled: true }); return; }
        if (timedOut) { finish({ ok: false, search: false, error: 'O Claude não respondeu em 3 minutos. Confira a internet do servidor no Diagnóstico e tente de novo.' }); return; }
        if (!result || result.is_error) {
          const msg = result ? String(result.result || result.subtype || 'erro desconhecido') : (stderr.trim().split(/\r?\n/).pop() || `terminou sem resposta (código ${code})`);
          const auth = claude.isAuthError(msg);
          finish({ ok: false, search: false, auth, error: auth ? `O login não foi aceito: ${msg} — ${LOGIN_HINT}` : `O Claude devolveu um erro: ${msg}` });
          return;
        }
        finish({ ok: true, search: asked && !searchFailed, error: asked && !searchFailed ? null : 'O login funciona, mas a busca na internet não respondeu neste teste. As pesquisas podem vir incompletas.' });
      });
    });
  }

  _saveTest(r) {
    const test = { at: new Date().toISOString(), ok: !!r.ok, search: !!r.search, error: r.error || null };
    // Teste interrompido não diz nada sobre o login
    if (!r.canceled) this.settings.set({ claudeTest: test });
    this.log(`claude: teste do login — ${test.ok ? (test.search ? 'ok, com pesquisa na internet' : 'ok, sem pesquisa') : 'falhou'}`);
    return test;
  }
}

module.exports = { ClaudeService, cleanToken, OTHER_LOGINS };
