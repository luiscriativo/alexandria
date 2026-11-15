// Núcleo do servidor: o equivalente, sem Electron, ao app-core.js dos apps de desktop.
//
// A interface web conversa com o servidor do mesmo jeito que as janelas conversam com o
// processo principal: chama funções por nome (handle → /api/rpc/<canal>) e recebe avisos
// (send → eventos). Assim as telas e a lógica dos dois apps podem vir para cá aos poucos sem
// serem reescritas.
//
// Por enquanto ele cuida das configurações (com os segredos criptografados), da guarda da
// biblioteca no HD e do diagnóstico.
'use strict';

const fs = require('fs');
const os = require('os');
const dns = require('dns');
const path = require('path');
const { EventEmitter } = require('events');
const { SettingsStore } = require('./shared/store');
const { friendlyError, isCancel, userError } = require('./shared/errors');
const { formatBytes } = require('./shared/format');
const { SecretBox } = require('./secret-box');
const { LibraryVolume } = require('./library-volume');

const GB = 1024 ** 3;

class ServerCore extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.appName
   * @param {string} o.version
   * @param {string} o.configDir      configurações, sessões e filas (disco do Zima)
   * @param {string} o.libraryDir     a biblioteca (HD externo)
   * @param {object} [o.volume]       opções extras da guarda do HD (testes)
   * @param {boolean} [o.manageTmp]   aponta os temporários do processo para a biblioteca (padrão: sim)
   */
  constructor(o) {
    super();
    this.o = o;
    this.appName = o.appName;
    this.version = o.version;
    this.configDir = path.resolve(o.configDir);
    this.libraryDir = path.resolve(o.libraryDir);
    this.handlers = new Map();
    this.startedAt = Date.now();
  }

  init() {
    fs.mkdirSync(this.configDir, { recursive: true });
    this.secrets = new SecretBox(path.join(this.configDir, 'chave.bin'));
    this.settings = new SettingsStore(path.join(this.configDir, 'settings.json'), {
      defaults: { theme: 'system', libraryId: null },
      secretKeys: ['apiHash', 'session', 'claudeToken'],
      crypto: { encrypt: (t) => this.secrets.encrypt(t), decrypt: (s) => this.secrets.decrypt(s) },
    });
    this.library = new LibraryVolume({
      dir: this.libraryDir, configDir: this.configDir, appVersion: this.version,
      getId: () => this.settings.get('libraryId'),
      setId: (id) => this.settings.set({ libraryId: id || null }),
      ...(this.o.volume || {}),
    });
    this.library.on('status', (st) => { this._useLibraryTmp(st); this.send('library:status', st); });
    this.registerHandlers();
  }

  start() {
    const st = this.library.inspect();
    if (st.state === 'ok') this.library.prepare();
    this._useLibraryTmp(st);
    this.library.watch();
    return st;
  }

  shutdown() { this.library?.stop(); }

  /**
   * Os temporários do app (extrações, capas em preparo) vão para dentro da biblioteca, no
   * mesmo disco das obras — nunca para o disco pequeno do sistema. Sem a biblioteca, ficam
   * na pasta de configurações.
   */
  _useLibraryTmp(st) {
    if (this.o.manageTmp === false) return;
    const dir = st?.state === 'ok' ? path.join(this.libraryDir, '.tmp') : path.join(this.configDir, 'tmp');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
    process.env.TMPDIR = dir;
    process.env.TMP = dir;
    process.env.TEMP = dir;
  }

  // ── Ponte com a interface ────────────────────────────────────────────────

  handle(channel, fn) { this.handlers.set(channel, fn); }

  /** Chama uma função pelo nome. Nunca lança: erro vira { ok: false, error } com texto para a pessoa. */
  async invoke(channel, args = []) {
    const fn = this.handlers.get(channel);
    if (!fn) return { ok: false, error: 'Esta função não existe nesta versão do servidor.', code: 'UNKNOWN_CHANNEL' };
    try { return await fn(...(Array.isArray(args) ? args : [])); } catch (err) {
      if (isCancel(err)) return { ok: false, canceled: true };
      return { ok: false, error: friendlyError(err), code: err?.code };
    }
  }

  /** Aviso para todas as abas abertas. */
  send(channel, data) { this.emit('event', channel, data); }
  toast(kind, message) { this.send('toast', { kind, message }); }

  info() {
    return {
      name: this.appName, version: this.version, platform: process.platform, arch: process.arch, node: process.versions.node,
      server: true, hostname: os.hostname(), startedAt: this.startedAt,
    };
  }

  registerHandlers() {
    const lib = this.library;
    this.handle('app:info', () => this.info());
    this.handle('settings:get', () => this.settings.publicView());
    this.handle('settings:set', (patch) => {
      const clean = {};
      if (patch && 'theme' in patch) {
        if (!['system', 'light', 'dark'].includes(patch.theme)) throw userError('Tema inválido.', 'INVALID');
        clean.theme = patch.theme;
      }
      this.settings.set(clean);
      return { ok: true, settings: this.settings.publicView() };
    });
    this.handle('diag:run', () => this.diagnostics());
    this.handle('library:status', () => lib.inspect());
    this.handle('library:init', (opts) => ({ ok: true, status: this._afterLibraryChange(lib.init(opts || {})) }));
    this.handle('library:adopt', (opts) => ({ ok: true, status: this._afterLibraryChange(lib.adopt(opts || {})) }));
    this.handle('library:forget', () => ({ ok: true, status: lib.forget() }));
    this.handle('library:repair', () => ({ ok: true, status: this._afterLibraryChange(lib.repair()) }));
  }

  _afterLibraryChange(st) {
    if (st.state === 'ok') this.library.prepare();
    return st;
  }

  // ── Diagnóstico ──────────────────────────────────────────────────────────

  async diagnostics() {
    const checks = [];
    const add = (group, id, label, state, detail, fix) => checks.push({ group, id, label, state, detail, fix: fix || null });
    const lib = this.library.inspect();
    const disk = lib.mount ? `${lib.mount.source || 'disco'} (${lib.mount.fsType || '?'})` : '';

    // Biblioteca
    const fixPanel = { id: 'open:home', label: 'Abrir o Painel' };
    const libState = {
      ok: ['ok', `Pronta em ${lib.path}${disk ? `, no disco ${disk}` : ''}. A marca confere e a gravação funciona.`, null],
      unset: [lib.onContainerDisk ? 'error' : 'warn', lib.onContainerDisk
        ? `Nenhuma pasta do Zima está ligada a ${lib.path}: o que fosse gravado aqui sumiria ao atualizar o app. Ligue a pasta do HD nas configurações do app no ZimaOS.`
        : 'A pasta ainda não foi preparada como biblioteca.', fixPanel],
      found: ['warn', 'Há uma biblioteca do Alexandria nesta pasta, ainda não escolhida para uso.', fixPanel],
      missing: ['error', `A marca da biblioteca não está em ${lib.path}: o HD pode estar desligado ou desmontado. Nada é gravado até ele voltar.`, fixPanel],
      different: ['error', 'A pasta tem a marca de outra biblioteca (outro HD?).', fixPanel],
      damaged: ['error', 'O arquivo da marca da biblioteca está ilegível.', fixPanel],
      readonly: ['error', `A biblioteca foi encontrada, mas não aceita gravação${lib.error ? `: ${lib.error}` : '.'}`, fixPanel],
      unreachable: ['error', lib.error || 'A pasta da biblioteca não pode ser lida.', fixPanel],
    }[lib.state] || ['warn', lib.state, null];
    add('Biblioteca (HD)', 'library', 'Pasta da biblioteca', ...libState);
    if (lib.total) {
      const share = lib.free / lib.total;
      const low = lib.free < 10 * GB || share < 0.05;
      add('Biblioteca (HD)', 'space', 'Espaço no disco da biblioteca', low ? 'warn' : 'ok',
        `${formatBytes(lib.free)} livres de ${formatBytes(lib.total)}${disk ? ` em ${disk}` : ''}.${low ? ' Está ficando cheio: novas obras podem não caber.' : ''}`);
    }
    if (lib.state !== 'unreachable' && lib.sameDiskAsConfig && !lib.onContainerDisk) {
      add('Biblioteca (HD)', 'same-disk', 'Disco da biblioteca', 'warn',
        'A biblioteca está no mesmo disco das configurações do app. Se a ideia é guardar o acervo num HD externo, confira no ZimaOS para qual pasta o /biblioteca aponta.');
    }

    // Servidor
    add('Servidor', 'version', 'Alexandria no servidor', 'ok', `Versão ${this.version} · Node ${process.versions.node} · ${process.platform}/${process.arch}${this.library.inContainer ? ' · em container' : ''}.`);
    let cfgWritable = true;
    let cfgError = '';
    try {
      const probe = path.join(this.configDir, `.escrita-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.rmSync(probe, { force: true });
    } catch (err) { cfgWritable = false; cfgError = friendlyError(err); }
    let cfgFree = 0;
    try { const s = fs.statfsSync(this.configDir); cfgFree = Number(s.bavail) * Number(s.bsize); } catch { /* sem a medida */ }
    // Dentro do container, estar no disco da raiz quer dizer que nenhuma pasta do Zima foi ligada a /config
    let cfgLoose = false;
    if (this.library.inContainer && process.platform === 'linux') { try { cfgLoose = fs.statSync('/').dev === fs.statSync(this.configDir).dev; } catch { /* sem como saber */ } }
    add('Servidor', 'config', 'Pasta de configurações', !cfgWritable || cfgLoose ? 'error' : cfgFree && cfgFree < 1 * GB ? 'warn' : 'ok',
      !cfgWritable ? `Não dá para gravar em ${this.configDir}: ${cfgError}`
        : cfgLoose ? `Nenhuma pasta do Zima está ligada a ${this.configDir}: a senha, os logins e as configurações somem quando o app for atualizado. Ligue uma pasta a /config nas configurações do app no ZimaOS.`
        : `${this.configDir} aceita gravação${cfgFree ? `, com ${formatBytes(cfgFree)} livres` : ''}.${cfgFree && cfgFree < 1 * GB ? ' Pouco espaço: o disco do sistema está quase cheio.' : ''}`);
    const keyOk = this.secrets.available();
    add('Servidor', 'secrets', 'Guarda dos logins', keyOk ? 'ok' : 'error',
      keyOk ? 'Os logins (Telegram, Claude) ficam criptografados com uma chave guardada na pasta de configurações. Quem acessa essa pasta inteira consegue lê-los: mantenha o Zima e a senha da interface protegidos.'
        : 'Não foi possível criar ou ler a chave do servidor na pasta de configurações.');
    const mem = os.totalmem();
    add('Servidor', 'memory', 'Memória', mem < 2 * GB ? 'warn' : 'ok', `${formatBytes(os.freemem())} livres de ${formatBytes(mem)}.${mem < 2 * GB ? ' Com menos de 2 GB, abrir HQs grandes pode ficar lento.' : ''}`);
    const uid = typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid()}` : '';
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    add('Servidor', 'clock', 'Data e hora', 'ok', `${new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}${tz ? ` (${tz})` : ''}${uid ? ` · rodando como ${uid}` : ''}. Se a hora estiver errada, ajuste o fuso (TZ) nas configurações do app no ZimaOS.`);

    // Rede: o que as próximas etapas vão precisar
    const reach = (host) => new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 4000);
      dns.lookup(host, (err) => { clearTimeout(t); resolve(!err); });
    });
    const [tg, claude] = await Promise.all([reach('telegram.org'), reach('api.anthropic.com')]);
    add('Rede', 'internet', 'Internet', tg || claude ? 'ok' : 'error',
      tg || claude ? `O servidor alcança a internet${tg && claude ? ' (Telegram e Claude)' : tg ? ' (Telegram; o endereço do Claude não respondeu)' : ' (Claude; o do Telegram não respondeu)'}.`
        : 'O servidor não conseguiu encontrar telegram.org nem api.anthropic.com. Confira a rede do Zima.', tg || claude ? null : { id: 'retry', label: 'Testar de novo' });
    return checks;
  }
}

module.exports = { ServerCore };
