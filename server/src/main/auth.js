// Senha da interface e sessões dos navegadores.
//
// O servidor guarda a sessão do Telegram e o login do Claude, e fica acessível para quem
// estiver na rede: por isso a interface inteira pede uma senha, criada no primeiro acesso.
//
//  - A senha nunca é guardada: só o resultado do scrypt com um sal aleatório.
//  - Cada navegador que entra recebe um código de sessão (cookie); no arquivo fica só o
//    SHA-256 dele, então ler o arquivo não dá acesso.
//  - Tentativas erradas seguidas fazem o servidor esperar cada vez mais antes de aceitar outra.
//  - Esqueceu a senha: ligar o container uma vez com ALEXANDRIA_REDEFINIR_SENHA=1 (index.js).
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { promisify } = require('util');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { userError } = require('./shared/errors');

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const MAX_SESSIONS = 20;
const FREE_TRIES = 5;
const DAY = 24 * 60 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function checkPassword(password) {
  const p = String(password ?? '');
  if (p.length < MIN_PASSWORD) throw userError(`A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`, 'WEAK_PASSWORD');
  if (p.length > MAX_PASSWORD) throw userError('Senha longa demais.', 'WEAK_PASSWORD');
  return p;
}

class Auth extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.file            auth.json na pasta de configurações
   * @param {number} [o.sessionDays]   dias sem uso até a sessão expirar
   * @param {() => number} [o.now]
   */
  constructor({ file, sessionDays = 30, now = Date.now }) {
    super();
    this.file = file;
    this.sessionMs = sessionDays * DAY;
    this.now = now;
    this.data = readJson(file, {});
    this.data.sessions = this.data.sessions || {};
    this.fails = new Map(); // endereço → { count, until }
    this.seenSaveAt = 0;
  }

  _save() {
    writeJsonAtomic(this.file, this.data);
    // Só o servidor precisa ler este arquivo (em discos sem permissões, como exFAT, não faz efeito)
    try { fs.chmodSync(this.file, 0o600); } catch { /* sem permissões neste disco */ }
  }

  needsSetup() { return !this.data.password; }

  async _hash(password, salt) {
    return (await scrypt(password, salt, 64, SCRYPT)).toString('base64');
  }

  async _matches(password) {
    const p = this.data.password;
    if (!p) return false;
    const got = Buffer.from(await this._hash(String(password ?? ''), Buffer.from(p.salt, 'base64')), 'base64');
    const want = Buffer.from(p.hash, 'base64');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  async _setPassword(password) {
    const salt = crypto.randomBytes(16);
    this.data.password = { salt: salt.toString('base64'), hash: await this._hash(checkPassword(password), salt), setAt: new Date(this.now()).toISOString() };
  }

  /** Primeiro acesso: cria a senha e já devolve uma sessão. Só funciona enquanto não há senha. */
  async setup(password, meta = {}) {
    if (!this.needsSetup()) throw userError('A senha já foi criada. Entre com ela.', 'ALREADY_SETUP');
    checkPassword(password);
    if (this.settingUp) throw userError('A senha está sendo criada em outra aba.', 'ALREADY_SETUP');
    this.settingUp = true;
    try {
      await this._setPassword(password);
      this.data.sessions = {};
      this._save();
    } finally { this.settingUp = false; }
    return this._newSession(meta);
  }

  // ── Tentativas erradas ───────────────────────────────────────────────────

  /** Segundos que este endereço ainda precisa esperar (0 = pode tentar). */
  waitSeconds(ip) {
    const f = this.fails.get(ip || '?');
    return f && f.until > this.now() ? Math.ceil((f.until - this.now()) / 1000) : 0;
  }

  _failed(ip) {
    const key = ip || '?';
    const f = this.fails.get(key) || { count: 0, until: 0 };
    f.count++;
    // Depois de 5 erradas: 30 s, 1 min, 2 min… até 15 min
    if (f.count >= FREE_TRIES) f.until = this.now() + Math.min(15 * 60, 30 * 2 ** (f.count - FREE_TRIES)) * 1000;
    this.fails.set(key, f);
    if (this.fails.size > 500) this.fails.delete(this.fails.keys().next().value);
  }

  /** Confere a senha e devolve o código de sessão (vai no cookie). */
  async login(password, meta = {}) {
    if (this.needsSetup()) throw userError('A senha ainda não foi criada.', 'NEEDS_SETUP');
    const wait = this.waitSeconds(meta.ip);
    if (wait) throw userError(`Muitas tentativas erradas. Espere ${wait < 60 ? `${wait} s` : `${Math.ceil(wait / 60)} min`} e tente de novo.`, 'TOO_MANY');
    if (!(await this._matches(password))) {
      this._failed(meta.ip);
      throw userError('Senha incorreta.', 'WRONG_PASSWORD');
    }
    this.fails.delete(meta.ip || '?');
    return this._newSession(meta);
  }

  // ── Sessões ──────────────────────────────────────────────────────────────

  _newSession({ ua = '' } = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = this.now();
    this.data.sessions[sha256(token)] = { createdAt: t, seenAt: t, ua: String(ua).slice(0, 200) };
    this._prune();
    this._save();
    return token;
  }

  _prune() {
    const t = this.now();
    const all = Object.entries(this.data.sessions).filter(([, s]) => t - s.seenAt < this.sessionMs).sort((a, b) => b[1].seenAt - a[1].seenAt);
    this.data.sessions = Object.fromEntries(all.slice(0, MAX_SESSIONS));
  }

  /** O código de sessão vale? (renova o prazo; grava em disco no máximo de 10 em 10 minutos) */
  check(token) {
    if (!token || this.needsSetup()) return false;
    const s = this.data.sessions[sha256(token)];
    const t = this.now();
    if (!s) return false;
    if (t - s.seenAt >= this.sessionMs) { this.logout(token); return false; }
    s.seenAt = t;
    if (t - this.seenSaveAt > 10 * 60 * 1000) { this.seenSaveAt = t; try { this._save(); } catch { /* o prazo fica só na memória */ } }
    return true;
  }

  logout(token) {
    if (!token || !this.data.sessions[sha256(token)]) return;
    delete this.data.sessions[sha256(token)];
    this._save();
    this.emit('changed');
  }

  /** Encerra todas as sessões, menos a de `keepToken` (se vier). */
  logoutAll(keepToken = null) {
    const keep = keepToken ? sha256(keepToken) : null;
    this.data.sessions = keep && this.data.sessions[keep] ? { [keep]: this.data.sessions[keep] } : {};
    this._save();
    this.emit('changed');
  }

  /** Troca a senha (pede a atual) e encerra as sessões dos outros navegadores. */
  async change(current, next, { keepToken = null, ip } = {}) {
    const wait = this.waitSeconds(ip);
    if (wait) throw userError(`Muitas tentativas erradas. Espere ${wait} s e tente de novo.`, 'TOO_MANY');
    if (!(await this._matches(current))) { this._failed(ip); throw userError('A senha atual não confere.', 'WRONG_PASSWORD'); }
    await this._setPassword(next);
    this.logoutAll(keepToken);
  }

  sessionCount() { this._prune(); return Object.keys(this.data.sessions).length; }

  /** Apaga a senha e as sessões: o próximo acesso cria uma senha nova. */
  reset() {
    this.data = { sessions: {} };
    this._save();
    this.emit('changed');
  }
}

module.exports = { Auth, MIN_PASSWORD };
