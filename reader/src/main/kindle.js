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
const { Transform } = require('stream');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, isCancel } = require('./shared/errors');
const { displayTitle } = require('./shared/catalog-view');
const { formatBytes } = require('./shared/format');
const { downloadName, asFormat } = require('./library');

const KINDLE_FORMATS = ['epub', 'pdf'];
const MAX_BYTES = 50 * 1024 * 1024;

/**
 * Contas de email conhecidas (o resto é "Outro", com servidor e porta à mão). steps: o caminho
 * para criar a senha de app, na ordem, com o link de cada passo.
 */
const PROVIDERS = {
  gmail: {
    label: 'Gmail', host: 'smtp.gmail.com', port: 465, secure: true,
    steps: [
      { label: 'Ligue a verificação em duas etapas', url: 'https://myaccount.google.com/signinoptions/twosv' },
      { label: 'Crie a senha de app (dê o nome "Alexandria") e cole aqui', url: 'https://myaccount.google.com/apppasswords' },
    ],
    note: 'Se o Google disser que a configuração "não está disponível para sua conta", falta ligar o passo 1. Conta de empresa ou escola pode ter a senha de app bloqueada pelo administrador.',
  },
  icloud: {
    label: 'iCloud', host: 'smtp.mail.me.com', port: 587, secure: false,
    steps: [
      { label: 'Confira que a autenticação de dois fatores está ligada', url: 'https://account.apple.com' },
      { label: 'Em "Entrar e segurança › Senhas específicas de app", crie uma e cole aqui', url: 'https://account.apple.com' },
    ],
    note: 'Use o seu email @icloud.com como "Email que envia".',
  },
};

/** Conta os bytes que passam (para o andamento do envio). */
function counter(onBytes) {
  return new Transform({ transform(chunk, _enc, done) { onBytes(chunk.length); done(null, chunk); } });
}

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
  if (/534|5\.7\.9|Application-specific password required/i.test(m)) return 'O Gmail pediu uma senha de app: a senha normal da conta não serve. Crie uma em Configurações › Kindle (passos 1 e 2 da conta Gmail).';
  if (/Invalid login|EAUTH|535|Username and Password not accepted|authentication failed/i.test(m)) return 'O servidor de email recusou o login. Confira o email e a senha de app (no Gmail e no iCloud, a senha normal não funciona: crie uma senha de app).';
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
  list() { return this.items.map(({ work, _lastEmit, ...rest }) => rest); }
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

  _emit(item) { const { work, _lastEmit, ...rest } = item; this.emit('item', rest); }
  _update(item, patch) { Object.assign(item, patch); this._emit(item); }

  /** Andamento da etapa atual: bytes, velocidade e tempo que falta (no máximo 4 avisos por segundo). */
  _progress(item, done, total, startedAt) {
    const now = Date.now();
    if (done < total && now - (item._lastEmit || 0) < 250) { Object.assign(item, { done, total }); return; }
    item._lastEmit = now;
    const secs = (now - startedAt) / 1000;
    const speed = secs > 0.5 ? done / secs : 0;
    this._update(item, { done, total, speed, eta: speed ? (total - done) / speed : 0 });
  }

  _next() {
    if (this.current) return;
    const item = this.items.find((i) => i.stage === 'waiting');
    if (!item) { this.emit('idle'); return; }
    this.current = item;
    this._run(item).finally(() => { this.current = null; setImmediate(() => this._next()); });
  }

  async _run(item) {
    // Baixando do canal (se ainda não está neste computador): o andamento vem do cache de leitura
    const fetchStart = Date.now();
    const onFetch = (e) => { if (e.workId === item.workId && e.total && !e.finished && !e.failed) this._progress(item, e.done || 0, e.total, fetchStart); };
    try {
      this._update(item, { stage: 'preparing', done: 0, total: item.size, speed: 0, eta: 0 });
      this.cache.on?.('fetch', onFetch);
      const file = await this.cache.ensure(item.work).finally(() => this.cache.off?.('fetch', onFetch));
      const size = fs.statSync(file).size;
      this._update(item, { stage: 'sending', done: 0, total: size, speed: 0, eta: 0 });
      const cfg = this.getConfig();
      const name = downloadName(item.work);
      // O arquivo é lido conforme o servidor de email recebe, então os bytes lidos acompanham o envio
      const sendStart = Date.now();
      let sent = 0;
      const content = fs.createReadStream(file).pipe(counter((n) => { sent += n; this._progress(item, sent, size, sendStart); }));
      await this.makeTransport(cfg).sendMail({
        from: cfg.fromEmail.trim(),
        to: cfg.kindleEmail.trim(),
        subject: item.title,
        text: `${item.title} — enviado pelo Alexandria.`,
        attachments: [{ filename: name, content, contentType: item.format === 'pdf' ? 'application/pdf' : 'application/epub+zip' }],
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
