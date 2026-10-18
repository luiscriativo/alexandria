// Arquivos JSON no perfil do app, com gravação atômica (nunca deixa um arquivo pela metade
// se o computador desligar no meio) e campos secretos criptografados.
'use strict';

const fs = require('fs');
const path = require('path');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Arquivo corrompido: guarda uma cópia para não perder e segue com o padrão
      try { fs.copyFileSync(file, `${file}.corrompido-${Date.now()}`); } catch { /* sem cópia */ }
    }
    return typeof fallback === 'function' ? fallback() : structuredClone(fallback);
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows: o destino pode estar aberto por um antivírus por um instante
    if (err.code === 'EPERM' || err.code === 'EBUSY') { fs.copyFileSync(tmp, file); fs.rmSync(tmp, { force: true }); } else throw err;
  }
}

/**
 * Configurações com segredos. `crypto` = { encrypt(text) → string, decrypt(string) → text }
 * (no Electron: safeStorage). Os segredos ficam em `secrets` no arquivo, já criptografados.
 */
class SettingsStore {
  constructor(file, { defaults = {}, secretKeys = [], crypto } = {}) {
    this.file = file;
    this.defaults = defaults;
    this.secretKeys = new Set(secretKeys);
    this.crypto = crypto;
    this.data = { ...defaults, ...readJson(file, {}) };
    this.data.secrets = this.data.secrets || {};
  }

  get(key) {
    if (this.secretKeys.has(key)) return this.getSecret(key);
    return this.data[key] ?? this.defaults[key];
  }

  set(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (this.secretKeys.has(k)) this.setSecret(k, v);
      else if (v === undefined) delete this.data[k];
      else this.data[k] = v;
    }
    this.save();
  }

  getSecret(key) {
    const enc = this.data.secrets[key];
    if (!enc) return '';
    try { return this.crypto ? this.crypto.decrypt(enc) : enc; } catch { return ''; }
  }

  setSecret(key, value) {
    if (!value) delete this.data.secrets[key];
    else this.data.secrets[key] = this.crypto ? this.crypto.encrypt(String(value)) : String(value);
  }

  hasSecret(key) { return !!this.data.secrets[key] && !!this.getSecret(key); }

  /** Visão segura para a interface: segredos viram só "preenchido / não preenchido". */
  publicView() {
    const out = {};
    for (const [k, v] of Object.entries({ ...this.defaults, ...this.data })) if (k !== 'secrets') out[k] = v;
    for (const k of this.secretKeys) out[`has_${k}`] = this.hasSecret(k);
    return out;
  }

  save() { writeJsonAtomic(this.file, this.data); }
}

module.exports = { readJson, writeJsonAtomic, SettingsStore };
