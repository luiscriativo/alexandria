// Cofre simples para os segredos do servidor (sessão do Telegram, login do Claude).
//
// No desktop quem criptografa é o sistema (safeStorage). Num container não existe esse cofre:
// a chave fica num arquivo da pasta de configurações, ao lado dos dados. Isso impede que os
// segredos apareçam em texto puro no settings.json (num backup, numa olhada na pasta), mas
// NÃO protege de quem tem acesso à pasta inteira do servidor — a proteção de verdade é a
// senha da interface e o acesso à sua rede.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class SecretBox {
  constructor(keyFile) {
    this.keyFile = keyFile;
    this.key = null;
  }

  _key() {
    if (this.key) return this.key;
    try {
      const k = fs.readFileSync(this.keyFile);
      if (k.length === 32) { this.key = k; return k; }
      throw new Error('O arquivo da chave do servidor está com tamanho errado.');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(path.dirname(this.keyFile), { recursive: true });
    const k = crypto.randomBytes(32);
    // wx: se outro processo criou a chave nesse instante, usa a dele em vez de trocar
    try { fs.writeFileSync(this.keyFile, k, { mode: 0o600, flag: 'wx' }); } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      return this._key();
    }
    this.key = k;
    return k;
  }

  /** A chave existe e pode ser lida (ou criada)? Para o Diagnóstico. */
  available() { try { this._key(); return true; } catch { return false; } }

  encrypt(text) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this._key(), iv);
    const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return `v1:${Buffer.concat([iv, c.getAuthTag(), data]).toString('base64')}`;
  }

  decrypt(value) {
    const s = String(value);
    if (!s.startsWith('v1:')) throw new Error('Segredo em formato desconhecido.');
    const buf = Buffer.from(s.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', this._key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  }
}

module.exports = { SecretBox };
