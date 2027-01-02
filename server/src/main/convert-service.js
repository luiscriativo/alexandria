// Converter e juntar no servidor (Gerenciar): as obras do acervo que estão no HD.
//
//  - Uma conversão por vez; a tela acompanha pelo estado (convert:state), igual ao Admin.
//  - Converter cada obra:
//      'replace'    o arquivo novo passa a ser o principal da obra e o antigo vai para a lixeira
//                   da biblioteca (30 dias);
//      'alternate'  o arquivo novo fica na pasta da obra como outro formato.
//  - Juntar várias obras num arquivo só ('entrada'): o arquivo novo cai na pasta entrada e segue
//    o caminho de qualquer arquivo que chega (vira uma obra nova); as obras de origem continuam.
//  - Tudo é gravado nos temporários da biblioteca (no mesmo HD: mover para a pasta da obra é
//    instantâneo) e a pasta de trabalho é apagada no fim, dê certo ou não.
//
// Na entrada nada é convertido: conversão é só para o que já está no acervo.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { convert, TARGETS, TARGET_LABEL, describeResult } = require('./shared/convert');
const formats = require('./shared/formats');
const archive = require('./shared/archive');
const importer = require('./shared/importer');
const { userError, friendlyError, isCancel } = require('./shared/errors');

const rmQuiet = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* fica para a limpeza dos temporários */ } };
const baseOf = (name) => String(name).replace(/\.[a-z0-9]{2,5}$/i, '');
const titleOf = (w) => w.title || w.series || 'Obra';

class ConvertService extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./library-volume').LibraryVolume} o.library
   * @param {import('./library-store').LibraryStore} o.store
   * @param {import('./inbox').Inbox} o.inbox
   * @param {object} o.imaging
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ library, store, inbox, imaging, log = () => {} }) {
    super();
    Object.assign(this, { library, store, inbox, imaging, log });
    this.job = null;
  }

  get root() { return path.join(this.store.root, '.tmp', 'converter'); }

  _hooks() {
    return {
      renderPdfPage: (file, index) => this.imaging.pdfPage(file, index, true),
      toJpeg: (input, opts) => this.imaging.toJpeg(input, opts),
    };
  }

  publicState() {
    const j = this.job;
    return j ? { id: j.id, mode: j.mode, to: j.to, dest: j.dest, running: j.running, canceled: j.canceled, index: j.index, count: j.count, label: j.label, stage: j.stage, page: j.page, pages: j.pages, done: j.done, total: j.total, part: j.part, parts: j.parts, results: j.results } : null;
  }

  _send(force = false) {
    clearTimeout(this._pending);
    const now = Date.now();
    if (force || now - (this._last || 0) > 250) { this._last = now; this.emit('state', this.publicState()); } else { this._pending = setTimeout(() => this._send(true), 270); this._pending.unref?.(); }
  }

  /** O arquivo principal de uma obra no HD: { file, format, label, work }. */
  _sourceOf(id) {
    const w = this.store.getWork(id);
    if (!w?.local) throw userError('Esta obra não está mais no acervo.', 'NOT_FOUND');
    const file = path.join(this.store.dirOf(w), w.local.file);
    if (w.missing || !fs.existsSync(file)) throw userError(`O arquivo de "${titleOf(w)}" não foi encontrado no HD.`, 'MISSING');
    return { file, format: w.format, label: titleOf(w), work: w };
  }

  async _alreadyThere(src, to) {
    if (src.format !== to) return false;
    if (!formats.COMIC_FORMATS.has(to)) return true;
    const listing = await archive.listPages(src.file, src.format).catch(() => null);
    return !!listing && !listing.parts;
  }

  /** Um lugar novo nos temporários para um arquivo com este nome. */
  _tmpOut(name) {
    const dir = path.join(this.root, 'pronto', crypto.randomBytes(5).toString('hex'));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, name);
  }

  run(spec) {
    const to = String(spec?.to || '');
    const mode = spec?.mode === 'merge' ? 'merge' : 'each';
    const dest = String(spec?.dest || '');
    const ids = (Array.isArray(spec?.items) ? spec.items : []).map((x) => x?.workId).filter(Boolean).map(String);
    if (!TARGETS.includes(to)) throw userError(to === 'cbr' ? 'Não dá para gravar CBR: o formato RAR é fechado, só o programa RAR grava.' : 'Escolha o formato de saída.', 'BAD_TARGET');
    if (!ids.length) throw userError('Nenhuma obra escolhida.', 'EMPTY');
    if (mode === 'merge' && ids.length < 2) throw userError('Para juntar, escolha pelo menos duas obras.', 'FEW');
    if (!(mode === 'merge' ? ['entrada'] : ['replace', 'alternate']).includes(dest)) throw userError('Escolha para onde vai o resultado.', 'BAD_DEST');
    if (this.job?.running) throw userError('Já há uma conversão em andamento. Espere ela terminar ou cancele.', 'BUSY');
    this.library.assertWritable();

    const me = this.job = { id: crypto.randomUUID(), mode, to, dest, running: true, canceled: false, ac: new AbortController(), index: 0, count: mode === 'merge' ? 1 : ids.length, label: '', stage: 'starting', page: 0, pages: 0, done: 0, total: 0, part: 0, parts: mode === 'merge' ? ids.length : 0, results: [] };
    const signal = me.ac.signal;
    const workDir = path.join(this.root, 'trabalho', me.id);
    const progress = (p) => { Object.assign(me, { stage: 'converting', page: p.page, pages: p.pages, done: p.done, total: p.total, part: p.source, parts: p.sources }); this._send(); };
    const one = (srcs, out) => convert({ sources: srcs.map((s) => ({ file: s.file, format: s.format })), out, to, workDir: path.join(workDir, crypto.randomBytes(4).toString('hex')), signal, onProgress: progress, ...this._hooks() });
    this._send(true);

    (async () => {
      try {
        if (mode === 'merge') {
          me.label = String(spec.name || '').trim() || 'Arquivos juntos';
          const srcs = ids.map((id) => this._sourceOf(id));
          me.parts = srcs.length;
          const out = this._tmpOut(formats.fileNameFor(me.label, to));
          const r = await one(srcs, out);
          // Para a pasta entrada, com um nome que ainda não existe lá: o arquivo chega inteiro de uma vez
          const inbox = path.join(this.store.root, 'entrada');
          fs.mkdirSync(inbox, { recursive: true });
          let final = path.join(inbox, path.basename(out));
          for (let n = 2; fs.existsSync(final); n++) final = path.join(inbox, `${baseOf(path.basename(out))} (${n}).${to}`);
          fs.renameSync(out, final);
          rmQuiet(path.dirname(out));
          this.inbox.complete?.add(path.resolve(final));
          me.results.push({ label: me.label, ok: true, text: `${srcs.length} obras juntas: ${describeResult(r)}`, pages: r.pages, size: r.bytes });
          this.inbox.scan().catch((err) => this.log(`converter: procurar na entrada: ${err.message}`));
        } else {
          for (const [i, id] of ids.entries()) {
            if (signal.aborted) break;
            Object.assign(me, { index: i, stage: 'preparing', page: 0, pages: 0, done: 0, total: 0 });
            let out = null;
            try {
              const src = this._sourceOf(id);
              me.label = src.label;
              this._send(true);
              const w = src.work;
              if (dest === 'alternate' && w.format === to) throw userError(`Esta obra já está em ${TARGET_LABEL[to]}.`, 'SAME');
              if (dest === 'replace' && (w.local.alternates || []).some((a) => a.format === to)) throw userError(`Esta obra já tem um ${TARGET_LABEL[to]} como outro formato. Use "Tornar principal" na ficha dela.`, 'HAS_ALT');
              if (dest === 'replace' && await this._alreadyThere(src, to)) { me.results.push({ label: src.label, ok: true, skipped: true, text: `Já está em ${TARGET_LABEL[to]}: nada a fazer.` }); continue; }
              out = this._tmpOut(formats.fileNameFor(baseOf(w.local.file), to));
              const r = await one([src], out);
              const d = await importer.analyzeEntry({ path: out, name: path.basename(out), size: fs.statSync(out).size, folder: false }, { imaging: this.imaging, signal });
              if (d.error) throw userError(`O arquivo convertido não passou na conferência: ${d.error}`, 'VERIFY');
              if (d.pages && d.pages !== r.pages) throw userError('O arquivo convertido não passou na conferência (as páginas não batem).', 'VERIFY');
              d.fromChannel = true; // está nos temporários da biblioteca, não na entrada (library-store._source)
              let next;
              if (dest === 'replace') {
                const oldFormat = w.format;
                await this.store.addAlternate(id, d, { promote: true, signal });
                next = this.store.removeAlternate(id, oldFormat);
              } else next = await this.store.addAlternate(id, d, { signal });
              out = null;
              this.emit('work', next);
              me.results.push({ label: src.label, ok: true, text: `${describeResult(r, formats.FORMAT_LABEL[src.format])}${dest === 'replace' ? ' O arquivo antigo foi para a lixeira da biblioteca (30 dias).' : ''}`, pages: r.pages, size: r.bytes });
            } catch (err) {
              if (isCancel(err) || signal.aborted) break;
              me.results.push({ label: me.label || 'Obra', ok: false, text: friendlyError(err) });
            } finally {
              if (out) rmQuiet(path.dirname(out));
              this._send(true);
            }
          }
        }
      } catch (err) {
        if (!(isCancel(err) || signal.aborted)) me.results.push({ label: me.label || 'Conversão', ok: false, text: friendlyError(err) });
      } finally {
        me.canceled = signal.aborted;
        me.running = false;
        me.stage = 'done';
        rmQuiet(this.root);
        this._send(true);
      }
    })().catch((err) => this.log(`converter: ${err.message}`));
    return { ok: true, state: this.publicState() };
  }

  cancel() { if (this.job?.running) this.job.ac.abort(); return { ok: true }; }
  dismiss() { if (this.job && !this.job.running) this.job = null; this._send(true); return { ok: true }; }

}

module.exports = { ConvertService };
