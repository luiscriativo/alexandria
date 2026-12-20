// Senha da interface e sessões dos navegadores.
//
// O servidor guarda a sessão do Telegram e o login do Claude, e fica acessível para quem
// estiver na rede: por isso a interface inteira pede uma senha, criada no primeiro acesso.
//
//  - A senha nunca é guardada: só o resultado do scrypt com um sal aleatório.
//  - Cada navegador que entra recebe um código de sessão (cookie); no arquivo fica só o
//    SHA-256 dele, então ler o arquivo não dá acesso.
//  - Tentativas erradas seguidas fazem o servidor esperar cada vez mais antes de aceitar outra.
//  - Usuários: o administrador (quem tem a senha da interface) cadastra pessoas com nome e senha.
//    Elas entram só no visualizador (/ler/); o servidor web recusa o resto (http-server.js).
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
const MAX_SESSIONS = 20; // por pessoa (o administrador e cada usuário)
const MAX_USERS = 50;
const MAX_NAME = 40;
const FREE_TRIES = 5;
const DAY = 24 * 60 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function checkPassword(password) {
  const p = String(password ?? '');
  if (p.length < MIN_PASSWORD) throw userError(`A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`, 'WEAK_PASSWORD');
  if (p.length > MAX_PASSWORD) throw userError('Senha longa demais.', 'WEAK_PASSWORD');
  return p;
}

/** Nome de usuário: sem espaços nas pontas nem repetidos no meio. */
const cleanName = (name) => String(name ?? '').replace(/\s+/g, ' ').trim();
const sameName = (a, b) => cleanName(a).toLowerCase() === cleanName(b).toLowerCase();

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
    this.data.users = this.data.users || {};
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

  async _matches(password, p = this.data.password) {
    if (!p) return false;
    const got = Buffer.from(await this._hash(String(password ?? ''), Buffer.from(p.salt, 'base64')), 'base64');
    const want = Buffer.from(p.hash, 'base64');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  async _secret(password) {
    const salt = crypto.randomBytes(16);
    return { salt: salt.toString('base64'), hash: await this._hash(checkPassword(password), salt), setAt: new Date(this.now()).toISOString() };
  }

  async _setPassword(password) { this.data.password = await this._secret(password); }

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

  /**
   * Confere a senha e devolve o código de sessão (vai no cookie). Com `name`, quem entra é um
   * usuário cadastrado; sem ele, o administrador.
   */
  async login(password, meta = {}, name = '') {
    if (this.needsSetup()) throw userError('A senha ainda não foi criada.', 'NEEDS_SETUP');
    const wait = this.waitSeconds(meta.ip);
    if (wait) throw userError(`Muitas tentativas erradas. Espere ${wait < 60 ? `${wait} s` : `${Math.ceil(wait / 60)} min`} e tente de novo.`, 'TOO_MANY');
    if (cleanName(name)) {
      const found = Object.entries(this.data.users).find(([, u]) => sameName(u.name, name));
      // Nome que não existe gasta o mesmo tempo de uma senha errada (não dá para descobrir nomes pela demora)
      const ok = found ? await this._matches(password, found[1]) : (await this._hash(String(password ?? ''), Buffer.alloc(16)), false);
      if (!ok) { this._failed(meta.ip); throw userError('Usuário ou senha incorretos.', 'WRONG_PASSWORD'); }
      this.fails.delete(meta.ip || '?');
      return this._newSession({ ...meta, user: found[0] });
    }
    if (!(await this._matches(password))) {
      this._failed(meta.ip);
      throw userError('Senha incorreta.', 'WRONG_PASSWORD');
    }
    this.fails.delete(meta.ip || '?');
    return this._newSession(meta);
  }

  // ── Sessões ──────────────────────────────────────────────────────────────

  _newSession({ ua = '', user = null } = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = this.now();
    this.data.sessions[sha256(token)] = { createdAt: t, seenAt: t, ua: String(ua).slice(0, 200), ...(user ? { user } : {}) };
    this._prune();
    this._save();
    return token;
  }

  _prune() {
    const t = this.now();
    const all = Object.entries(this.data.sessions).filter(([, s]) => t - s.seenAt < this.sessionMs && (!s.user || this.data.users[s.user])).sort((a, b) => b[1].seenAt - a[1].seenAt);
    const count = new Map(); // de quem é a sessão → quantas já ficaram
    this.data.sessions = Object.fromEntries(all.filter(([, s]) => { const n = (count.get(s.user || '') || 0) + 1; count.set(s.user || '', n); return n <= MAX_SESSIONS; }));
  }

  /** O código de sessão vale? (renova o prazo; grava em disco no máximo de 10 em 10 minutos) */
  check(token) { return !!this.who(token); }

  /**
   * De quem é a sessão: null (não vale), { admin: true } ou { admin: false, userId, name } para um
   * usuário cadastrado. Renova o prazo; grava em disco no máximo de 10 em 10 minutos.
   */
  who(token) {
    if (!token || this.needsSetup()) return null;
    const s = this.data.sessions[sha256(token)];
    const t = this.now();
    if (!s) return null;
    if (t - s.seenAt >= this.sessionMs || (s.user && !this.data.users[s.user])) { this.logout(token); return null; }
    s.seenAt = t;
    if (t - this.seenSaveAt > 10 * 60 * 1000) { this.seenSaveAt = t; try { this._save(); } catch { /* o prazo fica só na memória */ } }
    return s.user ? { admin: false, userId: s.user, name: this.data.users[s.user].name } : { admin: true };
  }

  logout(token) {
    if (!token || !this.data.sessions[sha256(token)]) return;
    delete this.data.sessions[sha256(token)];
    this._save();
    this.emit('changed');
  }

  /** Encerra as sessões do administrador, menos a de `keepToken` (se vier). As dos usuários continuam. */
  logoutAll(keepToken = null) {
    const keep = keepToken ? sha256(keepToken) : null;
    this.data.sessions = Object.fromEntries(Object.entries(this.data.sessions).filter(([k, s]) => s.user || k === keep));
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

  /** Quantos navegadores estão com a sessão do administrador aberta. */
  sessionCount() { this._prune(); return Object.values(this.data.sessions).filter((s) => !s.user).length; }

  // ── Usuários do visualizador ─────────────────────────────────────────────

  hasUsers() { return Object.keys(this.data.users).length > 0; }

  /** Os usuários cadastrados, por nome: { id, name, createdAt, sessions }. Nunca a senha. */
  users() {
    this._prune();
    const open = Object.values(this.data.sessions);
    return Object.entries(this.data.users)
      .map(([id, u]) => ({ id, name: u.name, createdAt: u.createdAt, sessions: open.filter((s) => s.user === id).length }))
      .sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);
  }

  _user(id) {
    const u = this.data.users[String(id ?? '')];
    if (!u) throw userError('Este usuário não existe mais.', 'NOT_FOUND');
    return u;
  }

  /** Cadastra um usuário do visualizador. */
  async addUser(name, password) {
    const n = cleanName(name);
    if (n.length < 2) throw userError('O nome do usuário precisa ter pelo menos 2 letras.', 'INVALID');
    if (n.length > MAX_NAME) throw userError(`O nome do usuário pode ter até ${MAX_NAME} letras.`, 'INVALID');
    if (Object.values(this.data.users).some((u) => sameName(u.name, n))) throw userError(`Já existe um usuário chamado "${n}".`, 'DUPLICATE');
    if (Object.keys(this.data.users).length >= MAX_USERS) throw userError(`O limite é de ${MAX_USERS} usuários.`, 'INVALID');
    const secret = await this._secret(password);
    const id = crypto.randomBytes(8).toString('hex');
    this.data.users[id] = { name: n, ...secret, createdAt: new Date(this.now()).toISOString() };
    this._save();
    return { id, name: n };
  }

  /** O administrador dá uma senha nova ao usuário; os navegadores dele precisam entrar de novo. */
  async setUserPassword(id, password) {
    const u = this._user(id);
    Object.assign(u, await this._secret(password));
    this._dropUserSessions(id);
    this._save();
    this.emit('changed');
  }

  removeUser(id) {
    this._user(id);
    delete this.data.users[id];
    this._dropUserSessions(id);
    this._save();
    this.emit('changed');
  }

  _dropUserSessions(id) {
    this.data.sessions = Object.fromEntries(Object.entries(this.data.sessions).filter(([, s]) => s.user !== id));
  }

  /** Apaga a senha e as sessões: o próximo acesso cria uma senha nova. Os usuários continuam cadastrados. */
  reset() {
    this.data = { sessions: {}, users: this.data.users || {} };
    this._save();
    this.emit('changed');
  }
}

module.exports = { Auth, MIN_PASSWORD };
