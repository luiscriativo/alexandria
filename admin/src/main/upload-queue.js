// Fila de envio dos arquivos das aulas. Vídeos: analisar → converter (se precisar) → enviar o
// vídeo e as legendas. PDFs, áudios, imagens e outros arquivos: enviar como estão. Pastas de
// código/anotações: compactar em .zip e enviar. No fim, cada arquivo é ligado ao item da aula
// no catálogo. Um arquivo por vez; sobrevive a reinícios (o que estava no meio volta como
// "interrompido", pronto para retomar).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { friendlyError, isCancel, floodWaitSeconds } = require('./shared/errors');
const { formatBytes } = require('./shared/format');
const media = require('./media');
const { zipFolder } = require('./zip');
const tools = require('./tools');

const MIME = {
  pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', wma: 'audio/x-ms-wma', aiff: 'audio/aiff',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', csv: 'text/csv', srt: 'application/x-subrip', vtt: 'text/vtt',
};
const mimeOf = (name) => MIME[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';

const MB = 1024 * 1024;
/** Limite do Telegram por arquivo: 2000 MB (conta comum) ou 4000 MB (Premium). */
const uploadLimit = (premium) => (premium ? 4000 : 2000) * MB;

const ACTIVE = new Set(['analyzing', 'converting', 'packing', 'uploading']);
const FINAL = new Set(['done', 'error', 'canceled', 'interrupted']);

class UploadQueue extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                 pasta do perfil
   * @param {object} o.telegram
   * @param {object} o.store               CatalogStore
   * @param {() => object} o.getSettings  configurações de conversão { quality, maxHeight, speed, audioBitrate }
   * @param {() => boolean} o.isPremium   conta Premium (limite de 4 GB)
   * @param {(job) => string} o.captionFor
   * @param {object} [o.mediaImpl]         para testes
   */
  constructor({ dir, telegram, store, getSettings, isPremium, captionFor, mediaImpl = media }) {
    super();
    this.file = path.join(dir, 'queue.json');
    this.workDir = path.join(dir, 'work');
    this.telegram = telegram;
    this.store = store;
    this.getSettings = getSettings || (() => ({}));
    this.isPremium = isPremium || (() => false);
    this.captionFor = captionFor;
    this.media = mediaImpl;
    this.jobs = readJson(this.file, []);
    // O que estava no meio quando o app fechou volta como "interrompido"
    for (const j of this.jobs) if (ACTIVE.has(j.stage)) Object.assign(j, { stage: 'interrupted', detail: 'Interrompido quando o app fechou' });
    this.current = null; // { job, ac }
    this.paused = true; // começa quando o canal estiver aberto (setPaused(false))
    this.saveTimer = null;
  }

  list() { return this.jobs; }
  activeCount() { return this.jobs.filter((j) => j.stage === 'waiting' || ACTIVE.has(j.stage)).length; }
  isBusy() { return !!this.current; }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => writeJsonAtomic(this.file, this.jobs), 300);
    this.saveTimer.unref?.();
  }

  _update(job, patch) {
    Object.assign(job, patch, { updatedAt: Date.now() });
    this._save();
    this.emit('job', job);
    this.emit('changed', this.summary());
  }

  summary() {
    const pending = this.jobs.filter((j) => j.stage === 'waiting' || ACTIVE.has(j.stage));
    const cur = this.current?.job;
    return {
      active: pending.length,
      errors: this.jobs.filter((j) => j.stage === 'error').length,
      interrupted: this.jobs.filter((j) => j.stage === 'interrupted').length,
      paused: this.paused,
      current: cur ? { id: cur.id, name: cur.name, stage: cur.stage, percent: cur.percent } : null,
      // Progresso geral (0..1) para a barra da tarefa
      overall: pending.length ? (pending.reduce((n, j) => n + (j.overall || 0), 0) / pending.length) : null,
    };
  }

  /**
   * Adiciona arquivos. items: [{ kind: 'video'|'file'|'bundle', file, size?, target: { courseId, lessonId, itemId }, label, options? }]
   * "bundle" = pasta inteira, compactada em .zip antes de enviar.
   */
  add(items) {
    const created = items.map(({ kind, file, size, target, label, options }) => {
      const st = fs.statSync(file);
      return {
        id: crypto.randomUUID(), kind: kind || 'file', file, name: path.basename(file), size: size ?? st.size, target, label: label || path.basename(file), options: options || null,
        stage: 'waiting', percent: 0, overall: 0, detail: 'Na fila', speed: 0, eta: 0, error: null, plan: null, createdAt: Date.now(), updatedAt: Date.now(),
      };
    });
    this.jobs.push(...created);
    this._save();
    this.emit('changed', this.summary());
    created.forEach((j) => this.emit('job', j));
    this._next();
    return created;
  }

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (this.current?.job === job) { this.current.ac.abort(); return; }
    if (!FINAL.has(job.stage) && job.stage !== 'done') this._update(job, { stage: 'canceled', detail: 'Cancelado', overall: 0 });
  }

  retry(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !['error', 'canceled', 'interrupted'].includes(job.stage)) return;
    if (!fs.existsSync(job.file)) { this._update(job, { stage: 'error', error: 'O arquivo original não existe mais (foi movido ou apagado).' }); return; }
    this._update(job, { stage: 'waiting', percent: 0, overall: 0, detail: 'Na fila', error: null });
    this._next();
  }

  retryAll() { this.jobs.filter((j) => ['error', 'interrupted'].includes(j.stage)).forEach((j) => this.retry(j.id)); }

  remove(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (this.current?.job === job) this.current.ac.abort();
    this.jobs = this.jobs.filter((j) => j !== job);
    this._save();
    this.emit('removed', id);
    this.emit('changed', this.summary());
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => !['done', 'canceled'].includes(j.stage));
    this._save();
    this.emit('changed', this.summary());
    this.emit('reset', this.jobs);
  }

  /** Destino removido do catálogo (curso/aula/item apagado): cancela o que estiver na fila. */
  cancelForTarget(predicate) {
    for (const j of this.jobs) if (!['done', 'error', 'canceled'].includes(j.stage) && predicate(j.target)) this.cancel(j.id);
  }

  setPaused(p) {
    this.paused = !!p;
    this.emit('changed', this.summary());
    if (!p) this._next();
  }

  _next() {
    if (this.current || this.paused) return;
    const job = this.jobs.find((j) => j.stage === 'waiting');
    if (!job) { this.emit('idle'); return; }
    const ac = new AbortController();
    this.current = { job, ac };
    this._run(job, ac.signal)
      .catch(() => {})
      .finally(() => {
        this.current = null;
        fs.rm(path.join(this.workDir, job.id), { recursive: true, force: true, maxRetries: 3 }, () => {});
        setImmediate(() => this._next()); // todo caminho de saída chama o próximo
      });
  }

  async _run(job, signal) {
    if (job.kind !== 'video') return this._runFile(job, signal);
    const work = path.join(this.workDir, job.id);
    const M = this.media;
    try {
      if (!fs.existsSync(job.file)) throw Object.assign(new Error('O arquivo não existe mais (foi movido ou apagado).'), { friendly: true });

      // 1. Analisar: faixas, legendas externas, plano
      this._update(job, { stage: 'analyzing', percent: 0, overall: 0.02, detail: 'Lendo as faixas do vídeo…', error: null });
      const a = await M.analyzeFile(job.file);
      const opts = job.options || {};
      const choice = validChoice(opts.choice, a, M) || M.defaultChoice(a.info, a.externals, opts.prefs || {});
      const premium = this.isPremium();
      const limit = uploadLimit(premium);
      const settings = { ...this.getSettings(), ...(opts.settings || {}), limitBytes: limit };
      const makePlan = (extra = {}) => M.buildPlan(a.info, a, { ...choice, forceTranscode: !!opts.forceTranscode }, { ...settings, ...extra }, a.externals);
      let plan = makePlan();
      const savePlan = (p) => this._update(job, {
        plan: { mode: p.mode, reason: p.modeText, video: p.video, audio: p.audio, subtitle: p.subtitle, audios: p.audios, subtitles: p.subtitles, burn: p.burn, oversize: p.oversize, estimateBytes: p.estimateBytes },
        durationSec: a.durationSec, width: p.out.width, height: p.out.height, notes: choice.notes || [],
      });
      savePlan(plan);
      if (plan.oversize?.action === 'impossible') throw Object.assign(new Error(plan.oversize.text), { friendly: true });
      if (plan.oversize?.action === 'stop') throw tooBigError(plan.estimateBytes, premium, true);
      if (signal.aborted) throw abortErr();

      // 2. Legendas (separadas viram .vtt; a gravada vira arquivo para o filtro)
      let subs = { vtts: [] };
      if (plan.subtitles.length || plan.burn) {
        this._update(job, { detail: plan.subtitles.length > 1 ? `Preparando ${plan.subtitles.length} legendas…` : 'Preparando a legenda…' });
        subs = await M.prepareSubtitles(job.file, plan, work, { signal });
      }

      // 3. Converter (se precisar). Se o tamanho previsto passar do limite, refaz numa taxa que caiba.
      let uploadFile = job.file;
      const convertWeight = () => (plan.mode === 'transcode' ? 0.6 : plan.mode === 'ok' ? 0 : 0.1);
      const runConvert = async () => {
        const safeName = path.parse(job.file).name.replace(/[^\p{L}\p{N} ()._-]+/gu, '_');
        const out = path.join(work, `${safeName}.mp4`);
        const started = Date.now();
        this._update(job, { stage: 'converting', percent: 0, detail: plan.modeText, projectedBytes: 0 });
        await M.convert(job.file, out, plan, {
          durationSec: a.durationSec, signal, workDir: work, burnFile: subs.burnFile, subInput: subs.subInput, maxBytes: limit,
          onProgress: ({ fraction, speed, projectedBytes }) => {
            const elapsed = (Date.now() - started) / 1000;
            const eta = fraction > 0.02 ? elapsed / fraction - elapsed : 0;
            this._update(job, { percent: Math.round(fraction * 100), overall: 0.02 + fraction * convertWeight(), eta, speedX: speed, projectedBytes, detail: plan.modeText });
          },
        });
        return out;
      };
      const refit = (bytes) => {
        if (settings.oversize === 'ask' || plan.fit) throw tooBigError(bytes, premium);
        plan = makePlan({ forceFit: true });
        if (plan.oversize?.action === 'impossible') throw Object.assign(new Error(plan.oversize.text), { friendly: true });
        savePlan(plan);
        this._update(job, { notes: [...(job.notes || []), `Ficaria com ${formatBytes(bytes)}, acima do limite: reconvertendo a ~${plan.fit.videoKbps} kbps${plan.out.height ? ` (${plan.out.height}p)` : ''} para caber.`] });
      };
      if (plan.mode !== 'ok') {
        try {
          uploadFile = await runConvert();
        } catch (err) {
          if (!err.tooBig) throw err;
          refit(err.tooBig);
          uploadFile = await runConvert();
        }
      }
      if (signal.aborted) throw abortErr();
      if (fs.statSync(uploadFile).size > limit) {
        // Raro: passou mesmo assim (ex.: vídeo copiado maior que o estimado)
        refit(fs.statSync(uploadFile).size);
        uploadFile = await runConvert();
        if (fs.statSync(uploadFile).size > limit) throw tooBigError(fs.statSync(uploadFile).size, premium);
      }

      // 4. Miniatura + envio do vídeo
      const thumb = await M.thumbnail(uploadFile, path.join(work, 'thumb.jpg'), a.durationSec).catch(() => null);
      const size = fs.statSync(uploadFile).size;
      const startedUp = Date.now();
      const cw = convertWeight();
      this._update(job, { stage: 'uploading', percent: 0, uploadSize: size, detail: 'Enviando o vídeo para o canal…', eta: 0, speed: 0 });
      let lastEmit = 0;
      const sent = await this._sendWithRetry(uploadFile, {
        caption: this.captionFor(job),
        durationSec: a.durationSec,
        width: plan.out.width,
        height: plan.out.height,
        thumbPath: thumb,
        signal,
        onProgress: ({ fraction }) => {
          const now = Date.now();
          if (now - lastEmit < 400 && fraction < 1) return;
          lastEmit = now;
          const elapsed = (now - startedUp) / 1000;
          const speed = elapsed > 0 ? (fraction * size) / elapsed : 0;
          const eta = speed > 0 ? ((1 - fraction) * size) / speed : 0;
          this._update(job, { percent: Math.round(fraction * 100), overall: 0.02 + cw + fraction * (0.96 - cw), speed, eta });
        },
      }, job);
      // Faixas de áudio dentro do MP4, na ordem (a primeira é a principal)
      const video = { ...sent, audioTracks: plan.audios.map((x) => ({ lang: x.lang, label: x.title && !/^(stereo|5\.1|mono|default)$/i.test(x.title) && x.title !== x.label ? `${x.label} (${x.title})` : x.label })) };

      // 5. Legendas separadas
      const subtitles = [];
      for (const [i, v] of subs.vtts.entries()) {
        this._update(job, { detail: subs.vtts.length > 1 ? `Enviando a legenda ${i + 1} de ${subs.vtts.length}…` : 'Enviando a legenda…', overall: 0.97 });
        const caption = `💬 Legenda (${v.label}) — ${this.captionFor(job).replace(/^\S+\s/, '')}`;
        const ref = await this.telegram.sendDocument(fs.readFileSync(v.file), `${path.parse(job.name).name}${v.lang ? `.${v.lang}` : ''}${i ? `.${i + 1}` : ''}.vtt`, caption);
        subtitles.push({ messageId: ref.messageId, lang: v.lang || '', label: v.label });
      }

      // 6. Catálogo
      const fileRef = { messageId: sent.messageId, size: sent.size || size, mimeType: 'video/mp4', name: `${path.parse(job.name).name}.mp4` };
      const attached = this.store.attachFile(job.target, fileRef, { durationSec: a.durationSec, width: video.width, height: video.height, subtitles });
      this._update(job, {
        stage: 'done', percent: 100, overall: 1, messageId: sent.messageId, subtitleMessageIds: subtitles.map((x) => x.messageId), eta: 0, finalSize: size,
        detail: attached ? `Enviado e publicado no catálogo (${formatBytes(size)})` : 'Enviado, mas a aula foi removida do catálogo nesse meio-tempo',
        finishedAt: Date.now(),
      });
      this.emit('done', job, attached);
    } catch (err) {
      if (isCancel(err) || signal.aborted) {
        this._update(job, { stage: 'canceled', detail: 'Cancelado', overall: 0, eta: 0 });
        return;
      }
      this._update(job, { stage: 'error', error: friendlyError(err), detail: 'Falhou', eta: 0 });
      this.emit('failed', job);
    }
  }

  /** PDF, áudio, imagem, planilha… (e pastas, compactadas antes): envia como documento. */
  async _runFile(job, signal) {
    const work = path.join(this.workDir, job.id);
    try {
      if (!fs.existsSync(job.file)) throw Object.assign(new Error('O arquivo não existe mais (foi movido ou apagado).'), { friendly: true });
      let file = job.file;
      let name = job.name;
      if (job.kind === 'bundle') {
        name = `${job.name.replace(/[<>:"/\\|?*]+/g, '_')}.zip`;
        this._update(job, { stage: 'packing', percent: 0, overall: 0.02, detail: 'Compactando a pasta em .zip…', error: null });
        file = path.join(work, name);
        await zipFolder(job.file, file, { signal, onProgress: ({ fraction }) => this._update(job, { percent: Math.round(fraction * 100), overall: 0.02 + fraction * 0.2 }) });
      }
      // Formatos que o Player não toca/mostra: converte antes (o original continua igual)
      const ext = path.extname(name).slice(1).toLowerCase();
      if (tools.AUDIO_CONVERT.has(ext)) {
        this._update(job, { stage: 'converting', percent: 0, overall: 0.02, detail: `Convertendo o áudio .${ext} para .m4a…`, error: null });
        name = `${path.parse(name).name}.m4a`;
        file = await tools.audioToM4a(this.media, file, path.join(work, name), { signal, onProgress: ({ fraction }) => this._update(job, { percent: Math.round(fraction * 100), overall: 0.02 + fraction * 0.3 }) });
      } else if (tools.IMAGE_CONVERT.has(ext)) {
        this._update(job, { stage: 'converting', percent: 0, overall: 0.02, detail: `Convertendo a imagem .${ext} para .jpg…`, error: null });
        name = `${path.parse(name).name}.jpg`;
        const out = path.join(work, name);
        if (!(await this.media.imageToJpeg(file, out, { maxSide: 4000, quality: 2, signal }))) throw Object.assign(new Error(`Não foi possível converter a imagem .${ext}.`), { friendly: true });
        file = out;
      }
      const size = fs.statSync(file).size;
      const limit = uploadLimit(this.isPremium());
      if (size > limit) throw Object.assign(new Error(`O arquivo tem ${formatBytes(size)}, acima do limite de ${formatBytes(limit)} por arquivo do Telegram${this.isPremium() ? '' : ' (com Telegram Premium o limite é 4 GB)'}. Divida o arquivo ou remova-o da aula.`), { friendly: true });
      if (signal.aborted) throw abortErr();
      const base = job.kind === 'bundle' ? 0.22 : 0.02;
      const startedUp = Date.now();
      this._update(job, { stage: 'uploading', percent: 0, overall: base, uploadSize: size, detail: 'Enviando para o canal…', eta: 0, speed: 0, error: null });
      let lastEmit = 0;
      const mimeType = mimeOf(name);
      const sent = await this._sendWithRetry(file, {
        caption: this.captionFor(job), fileName: name, mimeType, signal,
        onProgress: ({ fraction }) => {
          const now = Date.now();
          if (now - lastEmit < 400 && fraction < 1) return;
          lastEmit = now;
          const elapsed = (now - startedUp) / 1000;
          const speed = elapsed > 0 ? (fraction * size) / elapsed : 0;
          const eta = speed > 0 ? ((1 - fraction) * size) / speed : 0;
          this._update(job, { percent: Math.round(fraction * 100), overall: base + fraction * (0.98 - base), speed, eta });
        },
      }, job, 'sendFile');
      const extra = mimeType === 'application/pdf' ? { pages: this.media.pdfPageCount?.(file) || 0 } : {};
      const fileRef = { messageId: sent.messageId, size: sent.size || size, mimeType, name };
      const attached = this.store.attachFile(job.target, fileRef, extra);
      this._update(job, {
        stage: 'done', percent: 100, overall: 1, messageId: sent.messageId, eta: 0, finalSize: size,
        detail: attached ? `Enviado e publicado no catálogo (${formatBytes(size)})` : 'Enviado, mas a aula foi removida do catálogo nesse meio-tempo',
        finishedAt: Date.now(),
      });
      this.emit('done', job, attached);
    } catch (err) {
      if (isCancel(err) || signal.aborted) {
        this._update(job, { stage: 'canceled', detail: 'Cancelado', overall: 0, eta: 0 });
        return;
      }
      this._update(job, { stage: 'error', error: friendlyError(err), detail: 'Falhou', eta: 0 });
      this.emit('failed', job);
    }
  }

  async _sendWithRetry(file, opts, job, method = 'sendVideo') {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.telegram[method](file, opts);
      } catch (err) {
        const wait = floodWaitSeconds(err);
        if (isCancel(err) || opts.signal.aborted) throw err;
        if (attempt >= 2 && !wait) throw err;
        const sec = wait || 5 * (attempt + 1);
        this._update(job, { detail: `O Telegram pediu uma pausa: tentando de novo em ${sec} s…`, percent: 0 });
        await new Promise((r) => { const t = setTimeout(r, sec * 1000); opts.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
        if (opts.signal.aborted) throw abortErr();
        this._update(job, { detail: 'Enviando para o canal…' });
      }
    }
  }

  flush() { clearTimeout(this.saveTimer); writeJsonAtomic(this.file, this.jobs); }
}

const abortErr = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });

/** A escolha feita na tela de opções ainda vale para este arquivo? (faixas existem) */
function validChoice(raw, a, M) {
  if (!raw) return null;
  const c = M.normalizeChoice ? M.normalizeChoice(raw) : raw;
  if ((c.audios || []).some((i) => !a.audios.some((x) => x.index === i))) return null;
  const subOk = (s) => (s.source === 'embedded' ? a.subtitles.some((x) => x.index === s.index) : fs.existsSync(s.path));
  if ((c.subtitles || []).some((s) => !subOk(s))) return null;
  if (c.burn && !subOk(c.burn)) return null;
  return { notes: [], ...c };
}

function tooBigError(bytes, premium, askMode = false) {
  const gb = (n) => `${(n / 1024 ** 3).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB`;
  const msg = `O vídeo ficaria com cerca de ${gb(bytes)}, acima do limite de ${premium ? '4 GB' : '2 GB'} por arquivo da sua conta${premium ? '' : ' (com Telegram Premium o limite é 4 GB)'}. `
    + (askMode
      ? 'Pela configuração "Se passar do limite: parar e avisar", nada foi enviado. Escolha "Arquivo menor", uma resolução menor ou menos faixas de áudio — ou ative "Reduzir automaticamente" em Configurações → Conversão.'
      : 'Tente a qualidade "Arquivo menor", uma resolução menor ou menos faixas de áudio nas opções do vídeo e envie de novo.');
  return Object.assign(new Error(msg), { friendly: true });
}

module.exports = { UploadQueue, uploadLimit };
