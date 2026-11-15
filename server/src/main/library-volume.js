// Guarda da biblioteca: a pasta (num HD externo) onde ficam as obras, as capas e as fichas.
//
// O perigo num servidor caseiro: se o HD não estiver montado, a pasta que o Docker liga ao
// container continua existindo — vazia, no disco do sistema. Um app desatento gravaria nela,
// encheria o disco do Zima e espalharia o acervo em dois lugares.
//
// Por isso a biblioteca tem uma MARCA: um arquivo na raiz dela com um código único, que também
// fica guardado nas configurações. O app só grava quando a marca está lá e o código confere.
// Sem a marca, nada é escrito (a não ser quando você manda preparar a pasta).
//
// Estados:
//   unset        nenhuma biblioteca configurada e a pasta não tem marca → "Preparar esta pasta"
//   found        nenhuma configurada, mas a pasta já é uma biblioteca    → "Usar esta biblioteca"
//   ok           a marca confere e dá para gravar
//   readonly     a marca confere, mas a pasta não aceita gravação
//   missing      há uma biblioteca configurada e a marca não está na pasta (HD desligado?)
//   different    a pasta tem a marca de OUTRA biblioteca
//   damaged      o arquivo da marca existe mas não dá para ler
//   unreachable  a pasta não existe ou não pode ser lida
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { writeJsonAtomic } = require('./shared/store');
const { friendlyError, userError } = require('./shared/errors');

const MARKER = '.alexandria-volume';
/** Pastas da biblioteca: obras cadastradas, arquivos chegando, apagadas há pouco, capas das obras ainda em revisão e temporários. */
const SUBDIRS = ['acervo', 'entrada', 'lixeira', '.rascunhos', '.tmp'];
/** O que é do Alexandria na raiz da biblioteca (não conta como "itens de fora"). */
const OWN = new Set([MARKER, ...SUBDIRS, 'catalogo.json', 'catalogo.bak']);
const WRITABLE_STATES = new Set(['ok']);
/** Quanto o espaço livre precisa andar para, sozinho, virar um aviso para a interface. */
const SPACE_STEP = 100 * 1024 * 1024;

/** "\040" → espaço etc. (como o Linux escreve caminhos em /proc/self/mountinfo). */
const unescapeMount = (s) => String(s).replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

/**
 * Em que disco está uma pasta, pelo texto de /proc/self/mountinfo: a montagem com o caminho
 * mais longo que contém a pasta. Devolve { point, fsType, source } ou null.
 */
function mountOf(dir, mountinfo) {
  const target = path.posix.resolve(String(dir).replace(/\\/g, '/'));
  let best = null;
  for (const line of String(mountinfo || '').split('\n')) {
    const sep = line.indexOf(' - ');
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(' ');
    const right = line.slice(sep + 3).split(' ');
    const point = unescapeMount(left[4] || '');
    if (!point) continue;
    const inside = target === point || target.startsWith(point === '/' ? '/' : `${point}/`);
    if (inside && (!best || point.length > best.point.length)) best = { point, fsType: right[0] || '', source: unescapeMount(right[1] || '') };
  }
  return best;
}

class LibraryVolume extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                      pasta da biblioteca (no container: /biblioteca)
   * @param {string} [o.configDir]              pasta das configurações (para avisar se é o mesmo disco)
   * @param {() => string|null} o.getId         código da biblioteca guardado nas configurações
   * @param {(id: string|null) => void} o.setId
   * @param {string} [o.appVersion]
   * @param {boolean} [o.inContainer]           rodando dentro do Docker
   * @param {() => string} [o.readMountinfo]
   */
  constructor({ dir, configDir = '', getId, setId, appVersion = '', inContainer = fs.existsSync('/.dockerenv'), readMountinfo }) {
    super();
    this.dir = path.resolve(dir);
    this.configDir = configDir ? path.resolve(configDir) : '';
    this.getId = getId;
    this.setId = setId;
    this.appVersion = appVersion;
    this.inContainer = inContainer;
    this.readMountinfo = readMountinfo || (() => { try { return fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return ''; } });
    this.markerFile = path.join(this.dir, MARKER);
    this.status = null;     // a última conferência (números sempre atuais)
    this.announced = null;  // a última situação avisada a quem acompanha
    this.timer = null;
  }

  /** null = sem marca; { damaged: true } = existe mas não dá para ler; senão o conteúdo. */
  _readMarker() {
    let text;
    try { text = fs.readFileSync(this.markerFile, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const m = JSON.parse(text);
      if (m && m.app === 'alexandria' && typeof m.id === 'string' && m.id.length >= 8) return m;
    } catch { /* cai no "danificada" */ }
    return { damaged: true };
  }

  _space() {
    try {
      const s = fs.statfsSync(this.dir);
      return { total: Number(s.blocks) * Number(s.bsize), free: Number(s.bavail) * Number(s.bsize) };
    } catch { return { total: 0, free: 0 }; }
  }

  /** Grava e apaga um arquivo de teste em .tmp (só é chamado numa biblioteca com a marca certa). */
  _canWrite() {
    const tmp = path.join(this.dir, '.tmp');
    const file = path.join(tmp, `.escrita-${crypto.randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(tmp, { recursive: true });
      fs.writeFileSync(file, 'ok');
      fs.rmSync(file, { force: true });
      return { ok: true };
    } catch (err) {
      try { fs.rmSync(file, { force: true }); } catch { /* não chegou a existir */ }
      return { ok: false, error: friendlyError(err) };
    }
  }

  /**
   * Confere a pasta agora. Não grava nada, a não ser o arquivo de teste numa biblioteca válida.
   * writeTest: false reaproveita o último teste de escrita (a conferência periódica não deve
   * acordar o HD a cada poucos segundos só para gravar um arquivo de teste).
   */
  inspect({ writeTest = true } = {}) {
    const configId = this.getId() || null;
    const st = {
      state: 'unreachable', path: this.dir, id: configId, markerId: null, createdAt: null,
      total: 0, free: 0, writable: false, items: null, mount: null, onContainerDisk: false, sameDiskAsConfig: false,
      error: null, checkedAt: Date.now(),
    };
    let dev = null;
    try {
      const s = fs.statSync(this.dir);
      if (!s.isDirectory()) throw userError('O caminho da biblioteca não é uma pasta.', 'NOT_DIR');
      dev = s.dev;
    } catch (err) {
      st.error = err.code === 'ENOENT' ? 'A pasta da biblioteca não existe.' : friendlyError(err);
      return this._publish(st);
    }
    Object.assign(st, this._space());
    if (process.platform === 'linux') {
      st.mount = mountOf(this.dir, this.readMountinfo());
      // Dentro do container, estar no mesmo disco da raiz quer dizer que nenhuma pasta do Zima foi ligada aqui
      if (this.inContainer) { try { st.onContainerDisk = fs.statSync('/').dev === dev; } catch { /* sem como saber */ } }
      if (this.configDir) { try { st.sameDiskAsConfig = fs.statSync(this.configDir).dev === dev; } catch { /* idem */ } }
    }
    let marker;
    try {
      marker = this._readMarker();
      st.items = fs.readdirSync(this.dir).filter((n) => !OWN.has(n)).length;
    } catch (err) {
      st.error = friendlyError(err);
      return this._publish(st);
    }
    if (marker?.damaged) { st.state = 'damaged'; return this._publish(st); }
    if (marker) { st.markerId = marker.id; st.createdAt = marker.createdAt || null; }
    if (!marker) st.state = configId ? 'missing' : 'unset';
    else if (!configId) st.state = 'found';
    else if (marker.id !== configId) st.state = 'different';
    else if (!writeTest && this.status && (this.status.state === 'ok' || this.status.state === 'readonly') && this.status.markerId === marker.id) {
      Object.assign(st, { state: this.status.state, writable: this.status.writable, error: this.status.error });
    } else {
      const w = this._canWrite();
      st.writable = w.ok;
      st.state = w.ok ? 'ok' : 'readonly';
      if (!w.ok) st.error = w.error;
    }
    return this._publish(st);
  }

  /**
   * Guarda a situação e avisa quem acompanha — só quando ela muda de verdade. O espaço livre de
   * um disco em uso oscila o tempo todo: sozinho, ele só vira aviso quando anda mais de 100 MB
   * (senão cada conferência redesenharia a tela, e "HD desligado" seria avisado várias vezes).
   */
  _publish(st) {
    const key = (s) => (s ? JSON.stringify({ ...s, checkedAt: 0, free: 0 }) : '');
    const told = this.announced;
    const changed = !told || key(st) !== key(told) || Math.abs(st.free - told.free) > SPACE_STEP;
    this.status = st;
    if (changed) { this.announced = st; this.emit('status', st); }
    return st;
  }

  current() { return this.status || this.inspect(); }

  /** A biblioteca aceita gravação agora? (confere de novo: o HD pode ter saído há um segundo) */
  isWritable() { return WRITABLE_STATES.has(this.inspect().state); }

  /** Lança um erro com explicação se não der para gravar. Quem grava na biblioteca chama antes. */
  assertWritable() {
    const st = this.inspect();
    if (st.state === 'ok') return st;
    const why = {
      unset: 'A biblioteca ainda não foi preparada. Abra o Painel e prepare a pasta do HD.',
      found: 'Há uma biblioteca neste HD que ainda não está em uso. Abra o Painel e escolha usá-la.',
      missing: 'O HD da biblioteca não foi encontrado. Nada é gravado até ele voltar.',
      different: 'O HD ligado tem outra biblioteca. Confira no Painel antes de continuar.',
      damaged: 'A marca da biblioteca está ilegível. Abra o Painel para refazê-la.',
      readonly: `A biblioteca não aceita gravação${st.error ? ` (${st.error})` : ''}.`,
      unreachable: st.error || 'A pasta da biblioteca não pode ser lida.',
    }[st.state];
    throw userError(why, 'LIBRARY_UNAVAILABLE');
  }

  _writeMarker(id, createdAt = new Date().toISOString()) {
    writeJsonAtomic(this.markerFile, { app: 'alexandria', kind: 'biblioteca', version: 1, id, createdAt, createdBy: this.appVersion });
  }

  /** Prepara a pasta: cria a marca e as pastas da biblioteca. Só quando não há nenhuma configurada. */
  init({ confirmNotEmpty = false } = {}) {
    const st = this.inspect();
    if (st.state !== 'unset') throw userError('Esta pasta não está pronta para ser preparada. Atualize a tela e confira a situação.', 'BAD_STATE');
    if (st.onContainerDisk) throw userError('Nenhuma pasta do Zima está ligada a /biblioteca: o que fosse gravado aqui sumiria ao atualizar o app. Ligue a pasta do HD nas configurações do app no ZimaOS.', 'NO_VOLUME');
    if (st.items && !confirmNotEmpty) throw userError(`A pasta já tem ${st.items} ${st.items === 1 ? 'item' : 'itens'}. Confirme para criar a biblioteca ao lado deles.`, 'NOT_EMPTY');
    const id = crypto.randomUUID();
    try {
      for (const d of SUBDIRS) fs.mkdirSync(path.join(this.dir, d), { recursive: true });
      this._writeMarker(id);
    } catch (err) {
      const perm = err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS';
      throw userError(`Não foi possível gravar na pasta da biblioteca: ${friendlyError(err)}${perm ? ' Confira se o disco aceita gravação e se o usuário do app (PUID/PGID) tem permissão nessa pasta.' : ''}`, 'WRITE_FAILED');
    }
    this.setId(id);
    return this.inspect();
  }

  /** Passa a usar a biblioteca que já está na pasta (app reinstalado, ou HD trocado de propósito). */
  adopt({ confirm = false } = {}) {
    const st = this.inspect();
    if (st.state !== 'found' && st.state !== 'different') throw userError('Não há outra biblioteca nesta pasta para usar.', 'BAD_STATE');
    if (st.state === 'different' && !confirm) throw userError('Confirme a troca para a biblioteca deste HD.', 'CONFIRM');
    this.setId(st.markerId);
    return this.inspect();
  }

  /** Esquece a biblioteca configurada (não apaga nada do HD): permite começar outra nesta pasta. */
  forget() {
    const st = this.inspect();
    if (st.state === 'ok' || st.state === 'readonly') throw userError('A biblioteca está ligada e em uso: não dá para esquecê-la agora.', 'BAD_STATE');
    this.setId(null);
    return this.inspect();
  }

  /** Refaz o arquivo da marca com o código guardado nas configurações (marca ilegível). */
  repair() {
    const st = this.inspect();
    if (st.state !== 'damaged' || !st.id) throw userError('A marca desta biblioteca não precisa ser refeita.', 'BAD_STATE');
    try { this._writeMarker(st.id); } catch (err) { throw userError(`Não foi possível gravar a marca: ${friendlyError(err)}`, 'WRITE_FAILED'); }
    return this.inspect();
  }

  /** Pasta de temporários dentro da biblioteca (no mesmo disco das obras), ou null se ela não está disponível. */
  tmpDir() { return this.current().state === 'ok' ? path.join(this.dir, '.tmp') : null; }

  /**
   * Garante as pastas da biblioteca e apaga os temporários que sobraram de antes (o servidor
   * acabou de ligar: nada ali está em uso). Só mexe numa biblioteca com a marca certa.
   */
  prepare() {
    if (this.inspect().state !== 'ok') return false;
    for (const d of SUBDIRS) { try { fs.mkdirSync(path.join(this.dir, d), { recursive: true }); } catch { /* o teste de escrita já avisa */ } }
    const tmp = path.join(this.dir, '.tmp');
    let names = [];
    try { names = fs.readdirSync(tmp); } catch { return true; }
    for (const n of names) { try { fs.rmSync(path.join(tmp, n), { recursive: true, force: true, maxRetries: 2 }); } catch { /* arquivo preso: fica para a próxima */ } }
    return true;
  }

  /** Confere de tempos em tempos: o HD pode ser desligado com o servidor rodando. */
  watch(intervalMs = 20000) {
    clearInterval(this.timer);
    this.timer = setInterval(() => { try { this.inspect({ writeTest: false }); } catch { /* a próxima conferência tenta de novo */ } }, intervalMs);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { LibraryVolume, mountOf, MARKER, SUBDIRS };
