// Enviar para o Kindle: a obra vai por email para o endereço @kindle.com da pessoa (o "Send to
// Kindle" da Amazon). O email sai da conta dela, por SMTP (no Gmail, com uma senha de app), e
// esse remetente precisa estar na lista de "e-mails aprovados" da conta Amazon.
//
// A Amazon aceita EPUB e PDF por email (MOBI e AZW3 não mais), até 50 MB por arquivo.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, isCancel } = require('./shared/errors');
const { displayTitle } = require('./shared/catalog-view');
const { formatBytes } = require('./shared/format');
const { downloadName, asFormat } = require('./library');

const KINDLE_FORMATS = ['epub', 'pdf'];
const MAX_BYTES = 50 * 1024 * 1024;

/** Contas de email conhecidas (o resto é "Outro", com servidor e porta à mão). */
const PROVIDERS = {
  gmail: { label: 'Gmail', host: 'smtp.gmail.com', port: 465, secure: true, help: 'https://myaccount.google.com/apppasswords' },
  icloud: { label: 'iCloud', host: 'smtp.mail.me.com', port: 587, secure: false, help: 'https://account.apple.com' },
  yahoo: { label: 'Yahoo', host: 'smtp.mail.yahoo.com', port: 465, secure: true, help: 'https://login.yahoo.com/account/security' },
};

const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim());

/**
 * O arquivo que vai para o Kindle: EPUB (o principal ou um dos outros formatos da obra); PDF
 * só de livro (HQ em PDF fica pequena demais na tela do Kindle). Devolve { work, format } ou { error }.
 */
function kindleFile(w) {
  if (!w) return { error: 'Esta obra não está mais no acervo.' };
  const formats = [w.file ? w.format : null, ...(w.alternates || []).map((a) => a.format)].filter(Boolean);
  const format = KINDLE_FORMATS.find((f) => formats.includes(f) && (f !== 'pdf' || w.kind === 'book'));
  if (!format) {
    if (!w.file) return { error: 'Esta obra ainda está chegando ao canal.' };
    if (formats.includes('pdf')) return { error: 'HQ em PDF fica pequena demais na tela do Kindle: o envio é só para EPUB e livros em PDF.' };
    return { error: `O Kindle não recebe ${w.format.toUpperCase()} por email (só EPUB e PDF).` };
  }
  const work = asFormat(w, format);
  if (work.file.size > MAX_BYTES) return { error: `O arquivo tem ${formatBytes(work.file.size)}; a Amazon aceita até 50 MB por email.` };
  return { work, format };
}

/** Problema na configuração (null se está tudo certo). */
function configError(cfg) {
  if (!isEmail(cfg.kindleEmail)) return 'Informe o seu endereço do Kindle (termina em @kindle.com).';
  if (!/@(free\.)?kindle\.com$/i.test(cfg.kindleEmail.trim())) return 'O endereço do Kindle termina em @kindle.com (veja em amazon.com.br › Conteúdo e dispositivos › Preferências).';
  if (!isEmail(cfg.fromEmail)) return 'Informe o email que vai enviar (o mesmo que está aprovado na Amazon).';
  if (!cfg.smtpHost || !cfg.smtpPort) return 'Informe o servidor de envio (SMTP) da sua conta de email.';
  if (!cfg.password) return 'Informe a senha de app da conta de email.';
  return null;
}

/** Erros comuns do envio em português. */
function sendError(err) {
  const m = String(err?.message || err);
  if (/Invalid login|EAUTH|535|Username and Password not accepted|authentication failed/i.test(m)) return 'O servidor de email recusou o login. Confira o email e a senha de app (no Gmail, a senha normal não funciona: crie uma senha de app).';
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ESOCKET|ECONNECTION/i.test(m)) return 'Não consegui falar com o servidor de email. Confira a internet, o servidor e a porta.';
  if (/552|message size|too large/i.test(m)) return 'O servidor de email recusou o arquivo por ser grande demais.';
  return friendlyError(err);
}

/**
 * Fila de envios (um por vez). Cada item: baixa o arquivo (ou usa a cópia guardada para leitura)
 * e manda o email. Guarda quando cada obra foi enviada, para mostrar "Enviada ao Kindle".
 */
class KindleSender extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                         pasta do perfil (guarda o histórico)
   * @param {import('./library').ReadingCache} o.cache
   * @param {() => object} o.getConfig            { kindleEmail, fromEmail, smtpHost, smtpPort, smtpSecure, password }
   * @param {(cfg) => { sendMail, verify }} o.makeTransport
   */
  constructor({ dir, cache, getConfig, makeTransport }) {
    super();
    this.file = path.join(dir, 'kindle-sent.json');
    this.sent = readJson(this.file, {}); // workId → { at, format }
    this.cache = cache;
    this.getConfig = getConfig;
    this.makeTransport = makeTransport;
    this.items = [];
    this.current = null;
  }

  history() { return this.sent; }
  list() { return this.items.map(({ work, ...rest }) => rest); }
  isBusy() { return !!this.current; }

  /** Testa o login no servidor de email (sem mandar nada). */
  async verify() {
    const cfg = this.getConfig();
    const bad = configError(cfg);
    if (bad) throw Object.assign(new Error(bad), { friendly: true });
    try { await this.makeTransport(cfg).verify(); } catch (err) { throw Object.assign(new Error(sendError(err)), { friendly: true }); }
  }

  /** Põe obras na fila. Devolve { queued, skipped: [{ title, reason }] }. */
  add(works) {
    const bad = configError(this.getConfig());
    if (bad) throw Object.assign(new Error(bad), { friendly: true, code: 'NOT_CONFIGURED' });
    const skipped = [];
    let queued = 0;
    for (const w of works) {
      const f = kindleFile(w);
      if (f.error) { skipped.push({ title: w ? displayTitle(w) : '?', reason: f.error }); continue; }
      if (this.items.some((i) => i.workId === w.id && ['waiting', 'preparing', 'sending'].includes(i.stage))) continue;
      const item = { id: crypto.randomUUID(), workId: w.id, title: displayTitle(w), format: f.format, size: f.work.file.size, work: f.work, stage: 'waiting', error: null, createdAt: Date.now() };
      this.items.push(item);
      this._emit(item);
      queued++;
    }
    this._next();
    return { queued, skipped };
  }

  _emit(item) { const { work, ...rest } = item; this.emit('item', rest); }
  _update(item, patch) { Object.assign(item, patch); this._emit(item); }

  _next() {
    if (this.current) return;
    const item = this.items.find((i) => i.stage === 'waiting');
    if (!item) { this.emit('idle'); return; }
    this.current = item;
    this._run(item).finally(() => { this.current = null; setImmediate(() => this._next()); });
  }

  async _run(item) {
    try {
      this._update(item, { stage: 'preparing' });
      const file = await this.cache.ensure(item.work);
      this._update(item, { stage: 'sending' });
      const cfg = this.getConfig();
      const name = downloadName(item.work);
      await this.makeTransport(cfg).sendMail({
        from: cfg.fromEmail.trim(),
        to: cfg.kindleEmail.trim(),
        subject: item.title,
        text: `${item.title} — enviado pelo Alexandria.`,
        attachments: [{ filename: name, content: fs.createReadStream(file), contentType: item.format === 'pdf' ? 'application/pdf' : 'application/epub+zip' }],
      });
      this.sent[item.workId] = { at: new Date().toISOString(), format: item.format };
      writeJsonAtomic(this.file, this.sent);
      this._update(item, { stage: 'done', finishedAt: Date.now() });
      this.emit('done', item);
    } catch (err) {
      this._update(item, { stage: 'error', error: isCancel(err) ? 'Cancelado.' : sendError(err) });
      this.emit('failed', item);
    }
  }
}

module.exports = { KindleSender, kindleFile, configError, sendError, PROVIDERS, KINDLE_FORMATS, MAX_BYTES };
