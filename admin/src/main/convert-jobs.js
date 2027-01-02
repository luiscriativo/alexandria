// Converter e juntar no Admin: as obras do acervo, depois de importadas.
//
//  - Uma conversão por vez. A tela acompanha pelo estado (convert:state): qual arquivo, qual
//    página, e no fim o que aconteceu com cada um.
//  - De onde vem o arquivo de cada obra: do computador (o original, se ainda estiver aqui) ou,
//    sem o original, baixado do canal para uma pasta de trabalho e apagado em seguida.
//  - Para onde vai o resultado:
//      'folder'     salvo numa pasta que você escolhe (nada muda no acervo);
//      'import'     as obras juntas entram na importação de sempre e viram uma obra nova (as de
//                   origem continuam como estão);
//      'replace'    troca o arquivo da obra: o novo vai para a fila de envio e o antigo só sai do
//                   canal quando o novo chegou;
//      'alternate'  fica como outro formato da mesma obra (o leitor oferece os dois).
//  - Os originais nunca são alterados nem apagados do computador.
//  - Pasta de trabalho (`converter/` na pasta de dados): `trabalho` e `origem` são apagadas a cada
//    conversão e ao abrir o app; em `pronto` fica o que ainda vai ser enviado ou importado, e sai
//    quando ninguém mais usa.
//
// Na importação nada é convertido. O que a importação faz com um pacote (um compactado com várias
// HQs dentro) é separar: cada arquivo de dentro entra como uma obra (unpack).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { convert, TARGETS, TARGET_LABEL, describeResult } = require('./shared/convert');
const formats = require('./shared/formats');
const archive = require('./shared/archive');
const importer = require('./shared/importer');
const { userError, friendlyError, isCancel, rawMessage } = require('./shared/errors');

const GRACE_MS = 2 * 60 * 1000; // o que acabou de ficar pronto espera isto antes de poder ser limpo
const rmQuiet = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); return true; } catch { return false; } };
const baseOf = (name) => String(name).replace(/\.[a-z0-9]{2,5}$/i, '');

/**
 * @param {object} o
 * @param {object} o.core                 AppCore (send, stream, settings)
 * @param {(...p: string[]) => string} o.userDir
 * @param {() => object} o.imaging        a janela escondida que desenha PDFs e regrava imagens
 * @param {() => object} o.store          o catálogo
 * @param {object} o.queue                a fila de envio
 * @param {() => object} o.sources        workId → { path, pack }
 * @param {() => void} o.saveSources
 * @param {(w: object) => string} o.displayTitle
 * @param {(paths: string[], hints?: Map<string, object>) => void} o.toImport   põe arquivos na importação (com os dados de cada um)
 * @param {() => Set<string>} o.inUse     caminhos (em minúsculas) que a importação e a fila ainda usam
 * @param {object} o.electron             { dialog, shell }
 */
function setupConvert({ core, userDir, imaging, store, queue, sources, saveSources, displayTitle, toImport, inUse, electron }) {
  const root = () => userDir('converter');
  const workRoot = () => path.join(root(), 'trabalho');
  const fetchRoot = () => path.join(root(), 'origem');
  const readyRoot = () => path.join(root(), 'pronto');
  let job = null;

  const hooks = () => ({
    // O limite de tamanho é o mesmo de sempre (4200); dizê-lo só dispensa a medição da página, que aqui não serve para nada
    renderPdfPage: (file, index) => imaging().pdfPage(core.stream.registerLocal(file, 'application/pdf'), index, true, 4200),
    toJpeg: (input, opts) => imaging().toJpeg(input, opts),
  });

  const publicState = () => (job ? {
    id: job.id, mode: job.mode, to: job.to, dest: job.dest, running: job.running, canceled: job.canceled,
    index: job.index, count: job.count, label: job.label, stage: job.stage, page: job.page, pages: job.pages, done: job.done, total: job.total, part: job.part, parts: job.parts,
    results: job.results,
  } : null);
  let lastSent = 0;
  let pending = null;
  const send = (force = false) => {
    clearTimeout(pending);
    const now = Date.now();
    if (force || now - lastSent > 200) { lastSent = now; core.send('convert:state', publicState()); } else { pending = setTimeout(() => send(true), 220); pending.unref?.(); }
  };

  /** Apaga de `pronto` o que nem a importação nem a fila usam mais. */
  function sweep() {
    let dirs;
    try { dirs = fs.readdirSync(readyRoot(), { withFileTypes: true }); } catch { return; }
    const busy = inUse();
    for (const d of dirs) {
      const dir = path.join(readyRoot(), d.name);
      let files = [];
      try { files = d.isDirectory() ? fs.readdirSync(dir).map((n) => path.join(dir, n)) : [dir]; } catch { continue; }
      let kept = 0;
      for (const f of files) {
        let age = Infinity;
        try { age = Date.now() - fs.statSync(f).mtimeMs; } catch { continue; }
        if (busy.has(path.resolve(f).toLowerCase()) || age < GRACE_MS) { kept++; continue; }
        if (!rmQuiet(f)) kept++;
      }
      if (!kept && d.isDirectory()) rmQuiet(dir);
    }
  }

  /** O que acabou de ficar pronto (ou de ser enviado) ainda está no prazo de espera: passa de novo depois dele. */
  let later = null;
  function sweepLater() {
    clearTimeout(later);
    later = setTimeout(sweep, GRACE_MS + 5000);
    later.unref?.();
  }

  /** Um lugar novo em `pronto` para um arquivo com este nome (uma pasta por arquivo: o nome fica inteiro). */
  function readyPath(name) {
    const dir = path.join(readyRoot(), crypto.randomBytes(5).toString('hex'));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, name);
  }

  /** Um nome que ainda não existe na pasta: "Nome.cbz", "Nome (2).cbz"… */
  function freeName(dir, base, ext) {
    const clean = baseOf(formats.fileNameFor(base, ext));
    for (let n = 1; n < 1000; n++) {
      const p = path.join(dir, `${clean}${n === 1 ? '' : ` (${n})`}.${ext}`);
      if (!fs.existsSync(p)) return p;
    }
    return path.join(dir, `${clean} ${crypto.randomBytes(3).toString('hex')}.${ext}`);
  }

  /** Baixa do canal o arquivo principal de uma obra para a pasta de trabalho. */
  async function fetchWork(w, signal) {
    const file = path.join(fetchRoot(), `${w.id}.${w.format}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const res = await fetch(core.stream.fileUrl(w.file.messageId, formats.MIME[w.format]), { signal });
    if (!res.ok || !res.body) throw userError('Não foi possível baixar o arquivo do canal.', 'DOWNLOAD');
    const total = Number(res.headers.get('content-length')) || w.file.size || 0;
    const out = fs.createWriteStream(file);
    let done = 0;
    try {
      for await (const chunk of res.body) {
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        done += chunk.length;
        Object.assign(job, { stage: 'fetching', done, total });
        send();
      }
    } catch (err) {
      await new Promise((r) => out.end(r));
      rmQuiet(file);
      throw err;
    }
    await new Promise((r) => out.end(r));
    if (total && done !== total) { rmQuiet(file); throw userError('O arquivo do canal chegou incompleto. Tente de novo.', 'INCOMPLETE'); }
    return file;
  }

  /** De onde ler o arquivo de uma obra: { file, format, folder, label, base, work, fetched }. */
  async function sourceOf(item, signal) {
    const w = store().getWork(item.workId);
    if (!w) throw userError('Esta obra não existe mais.', 'NOT_FOUND');
    const src = sources()[w.id];
    const base = baseOf(importer.uploadName(w));
    const label = displayTitle(w);
    if (src?.path && fs.existsSync(src.path)) {
      if (src.pack) return { file: src.path, folder: true, format: 'cbz', label, base, work: w };
      // O original pode ser de antes de uma troca de arquivo: só vale se ainda é do formato da obra
      if (formats.detectFormat(src.path) === w.format) return { file: src.path, format: w.format, label, base, work: w };
    }
    if (!w.file?.messageId) throw userError(`"${label}" ainda não tem arquivo no canal e o original não está mais neste computador.`, 'MISSING');
    const file = await fetchWork(w, signal);
    return { file, format: w.format, label, base, work: w, fetched: true };
  }

  /** Já está no formato pedido e não tem nada para desembrulhar? */
  async function alreadyThere(src, to) {
    if (src.folder || src.format !== to) return false;
    if (!formats.COMIC_FORMATS.has(to)) return true; // PDF para PDF
    const listing = await archive.listPages(src.file, src.format).catch(() => null);
    return !!listing && !listing.parts;
  }

  const fromLabel = (srcs) => [...new Set(srcs.map((s) => (s.folder ? 'pasta de imagens' : formats.FORMAT_LABEL[s.format] || s.format)))].join(' + ');

  /** O arquivo pronto vai para a obra: como principal (troca) ou como outro formato. */
  async function deliverToWork(w, out, r, dest) {
    const d = await importer.analyzeEntry({ path: out, name: path.basename(out), size: fs.statSync(out).size, folder: false }, { imaging: imaging() });
    if (d.error) throw userError(`O arquivo convertido não passou na conferência: ${d.error}`, 'VERIFY');
    if (d.pages && r.pages && d.pages !== r.pages) throw userError('O arquivo convertido não passou na conferência (as páginas não batem).', 'VERIFY');
    const fresh = store().getWork(w.id);
    if (!fresh) throw userError('A obra foi apagada enquanto o arquivo era convertido.', 'NOT_FOUND');
    const name = importer.uploadName({ ...fresh, format: d.format });
    const common = { file: out, name, mimeType: formats.MIME[d.format], size: d.size, workId: w.id, pages: d.pages || r.pages, fingerprint: d.fingerprint, sourceName: path.basename(out) };
    if (dest === 'replace') queue.add([{ ...common, label: `${displayTitle(fresh)} · troca para ${TARGET_LABEL[d.format]}`, slot: 'main', replace: true, format: d.format }]);
    else queue.add([{ ...common, label: `${displayTitle(fresh)} · ${TARGET_LABEL[d.format]}`, slot: d.format }]);
  }

  async function run(spec) {
    const to = String(spec?.to || '');
    const mode = spec?.mode === 'merge' ? 'merge' : 'each';
    const dest = String(spec?.dest || '');
    const items = Array.isArray(spec?.items) ? spec.items.filter((x) => x && x.workId) : [];
    if (!TARGETS.includes(to)) throw userError(to === 'cbr' ? 'Não dá para gravar CBR: o formato RAR é fechado, só o programa RAR grava.' : 'Escolha o formato de saída.', 'BAD_TARGET');
    if (!items.length) throw userError('Nenhuma obra escolhida.', 'EMPTY');
    if (mode === 'merge' && items.length < 2) throw userError('Para juntar, escolha pelo menos duas obras.', 'FEW');
    const allowed = mode === 'merge' ? ['import', 'folder'] : ['replace', 'alternate', 'folder'];
    if (!allowed.includes(dest)) throw userError('Escolha para onde vai o resultado.', 'BAD_DEST');
    if (dest === 'folder' && !(spec.folder && fs.existsSync(spec.folder))) throw userError('Escolha a pasta onde salvar.', 'NO_FOLDER');
    if (job?.running) throw userError('Já há uma conversão em andamento. Espere ela terminar ou cancele.', 'BUSY');
    if (mode === 'each' && (dest === 'replace' || dest === 'alternate')) {
      for (const it of items) {
        const w = store().getWork(it.workId);
        if (!w) continue;
        if (queue.pendingFor(w.id)) throw userError(`"${displayTitle(w)}" tem um envio em andamento. Espere ele terminar.`, 'PENDING');
      }
    }

    job = { id: crypto.randomUUID(), mode, to, dest, running: true, canceled: false, ac: new AbortController(), index: 0, count: mode === 'merge' ? 1 : items.length, label: '', stage: 'starting', page: 0, pages: 0, done: 0, total: 0, part: 0, parts: mode === 'merge' ? items.length : 0, results: [] };
    const me = job;
    const signal = me.ac.signal;
    const workDir = path.join(workRoot(), me.id);
    rmQuiet(fetchRoot());
    send(true);
    const toImportPaths = [];
    const hints = new Map();
    const progress = (p) => { Object.assign(me, { stage: 'converting', page: p.page, pages: p.pages, done: p.done, total: p.total, part: p.source, parts: p.sources }); send(); };

    const oneOutput = async (srcs, base) => {
      const out = dest === 'folder' ? freeName(spec.folder, base, to) : readyPath(formats.fileNameFor(base, to));
      const r = await convert({ sources: srcs.map((s) => ({ file: s.file, format: s.format, folder: !!s.folder })), out, to, workDir: path.join(workDir, crypto.randomBytes(4).toString('hex')), signal, onProgress: progress, ...hooks() });
      return { out, r };
    };

    (async () => {
      try {
        if (mode === 'merge') {
          me.label = String(spec.name || '').trim() || 'Arquivos juntos';
          const srcs = [];
          for (const [i, it] of items.entries()) {
            Object.assign(me, { stage: 'preparing', part: i, parts: items.length });
            send();
            srcs.push(await sourceOf(it, signal));
          }
          const { out, r } = await oneOutput(srcs, me.label);
          const text = `${srcs.length} obras juntas: ${describeResult(r, fromLabel(srcs))}`;
          if (dest === 'import') {
            toImportPaths.push(out);
            // A obra nova nasce com os dados da primeira obra de origem (menos o que é de cada edição)
            const first = srcs.find((s) => s.work)?.work;
            const hint = { title: me.label };
            if (first) for (const k of ['kind', 'series', 'authors', 'artists', 'translators', 'publisher', 'year', 'language', 'category', 'tags', 'rtl']) if (first[k] != null && first[k] !== '' && !(Array.isArray(first[k]) && !first[k].length)) hint[k] = first[k];
            hints.set(out, hint);
          }
          me.results.push({ label: me.label, ok: true, text, file: out, pages: r.pages, size: r.bytes });
        } else {
          for (const [i, it] of items.entries()) {
            if (signal.aborted) break;
            Object.assign(me, { index: i, label: store().getWork(it.workId) ? displayTitle(store().getWork(it.workId)) : 'Obra', stage: 'preparing', page: 0, pages: 0, done: 0, total: 0 });
            send(true);
            let src = null;
            try {
              src = await sourceOf(it, signal);
              me.label = src.label;
              if ((dest === 'replace' || dest === 'alternate') && src.work) {
                const w = src.work;
                if (dest === 'alternate' && w.format === to) throw userError(`Esta obra já está em ${TARGET_LABEL[to]}.`, 'SAME');
                if (dest === 'replace' && (w.alternates || []).some((a) => a.format === to)) throw userError(`Esta obra já tem um ${TARGET_LABEL[to]} como outro formato. Use "Tornar principal" na ficha dela.`, 'HAS_ALT');
              }
              if (dest !== 'alternate' && await alreadyThere(src, to)) { me.results.push({ label: src.label, ok: true, skipped: true, text: `Já está em ${TARGET_LABEL[to]}: nada a fazer.` }); continue; }
              const { out, r } = await oneOutput([src], src.base);
              const text = describeResult(r, fromLabel([src]));
              if (dest === 'replace' || dest === 'alternate') await deliverToWork(src.work, out, r, dest);
              me.results.push({ label: src.label, ok: true, text, file: out, pages: r.pages, size: r.bytes });
            } catch (err) {
              if (isCancel(err) || signal.aborted) break;
              me.results.push({ label: me.label, ok: false, text: friendlyError(err) });
            } finally {
              if (src?.fetched) rmQuiet(src.file);
              send(true);
            }
          }
        }
        if (toImportPaths.length) toImport(toImportPaths, hints);
      } catch (err) {
        if (!(isCancel(err) || signal.aborted)) me.results.push({ label: me.label || 'Conversão', ok: false, text: friendlyError(err) });
      } finally {
        me.canceled = signal.aborted;
        me.running = false;
        me.stage = 'done';
        rmQuiet(workDir);
        rmQuiet(fetchRoot());
        try { fs.rmdirSync(workRoot()); } catch { /* ainda tem a pasta de uma conversão da importação */ }
        send(true);
        sweep();
        sweepLater();
      }
    })().catch((err) => { console.error(`converter: ${rawMessage(err)}`); });
    return { ok: true, state: publicState() };
  }

  // O arquivo principal trocado por um convertido chegou ao canal: o original guardado já não é o
  // arquivo da obra (era o de antes da conversão), então a obra deixa de apontar para ele
  queue.on('done', (j, attached) => {
    if (attached && j.target?.replace && j.target?.slot === 'main' && j.target?.format) {
      const map = sources();
      if (map[j.target.workId]) { delete map[j.target.workId]; saveSources(); }
    }
    sweep();
    sweepLater();
  });

  /**
   * Um pacote (compactado com várias HQs, PDFs ou livros dentro, ou uma HQ embrulhada): cada
   * arquivo de dentro sai para a pasta de trabalho e segue na importação como uma obra. O pacote
   * em si não é alterado. → [{ path, name, size, folder: false, from }] ou lança o motivo.
   */
  async function unpack(d, { signal } = {}) {
    const dir = path.join(readyRoot(), crypto.randomBytes(5).toString('hex'));
    try {
      const files = await archive.extractFiles(d.path, d.format, d.bundle, dir, { signal });
      if (!files.length) throw userError('nenhum arquivo saiu de dentro dele', 'EMPTY');
      return files.map((f) => ({ path: f.file, name: path.basename(f.file), size: f.size, folder: false, from: d.name }));
    } catch (err) {
      rmQuiet(dir);
      throw err;
    }
  }

  function register(handle) {
    handle('convert:pickFolder', async () => {
      const r = await electron.dialog.showOpenDialog(core.win, { title: 'Pasta onde salvar o resultado', properties: ['openDirectory', 'createDirectory'] });
      return r.canceled || !r.filePaths[0] ? { ok: false, canceled: true } : { ok: true, folder: r.filePaths[0] };
    });
    handle('convert:run', (spec) => run(spec));
    handle('convert:state', () => publicState());
    handle('convert:cancel', () => { if (job?.running) job.ac.abort(); return { ok: true }; });
    handle('convert:dismiss', () => { if (job && !job.running) job = null; send(true); return { ok: true }; });
    handle('convert:reveal', (file) => { if (job?.results.some((r) => r.file === file) && fs.existsSync(file)) electron.shell.showItemInFolder(file); return { ok: true }; });
  }

  /** Ao abrir o app: o que sobrou de uma conversão interrompida sai; o que espera envio fica. */
  function start() {
    rmQuiet(workRoot());
    rmQuiet(fetchRoot());
    sweep();
  }

  return { register, start, sweep, unpack, busy: () => !!job?.running };
}

module.exports = { setupConvert };
