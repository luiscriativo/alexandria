// Entrega no Zima: copia o que baixou para a pasta entrada/ da biblioteca do Alexandria no servidor
// (a mesma por onde tudo chega lá). O servidor do Zima acha o arquivo sozinho, monta a ficha e
// guarda no acervo do HD. Aqui é só a cópia, com os cuidados:
//
//  - A biblioteca é reconhecida pela marca ".alexandria-volume". Sem a marca (HD desligado ou
//    desmontado no Zima), nada é gravado: a pasta existiria, mas no disco errado.
//  - A cópia vai primeiro para a pasta .tmp da biblioteca e só então é movida para a entrada,
//    no mesmo disco (instantâneo): o Zima nunca enxerga um arquivo pela metade.
//  - Zima desligado ou fora da rede: a conferência desiste em poucos segundos e a entrega fica
//    esperando; quem chama tenta de novo depois.
//  - O original não é tocado (ele continua semeando).
'use strict';

const fs = require('fs');
const path = require('path');

const MARKER = '.alexandria-volume';
const MARGIN = 1024 ** 3; // folga: o HD da biblioteca vive quase cheio
const PART = 'admin-envio-';

class ZimaError extends Error {
  constructor(message, code = '') { super(message); this.friendly = true; this.code = code; }
}

/** Uma promessa com prazo: pasta de rede de um servidor desligado pode travar por minutos. */
const within = (p, ms, fallback) => Promise.race([p, new Promise((r) => { setTimeout(() => r(fallback), ms).unref?.(); })]);
const stat = (p, ms = 5000) => within(fs.promises.stat(p).then((s) => s, () => null), ms, undefined); // undefined = não respondeu a tempo

class ZimaInbox {
  /**
   * @param {() => string} getDir  a pasta entrada/ da biblioteca, como este computador a enxerga
   */
  constructor(getDir, { timeoutMs = 5000 } = {}) {
    this.getDir = getDir;
    this.timeoutMs = timeoutMs;
  }

  configured() { return !!this.getDir(); }

  /**
   * Dá para entregar agora? { configured, online, reason, dir, free }
   * reason diz, em palavras, por que não (para a tela).
   */
  async check() {
    const dir = this.getDir();
    if (!dir) return { configured: false, online: false, reason: 'Ainda não sei onde fica a biblioteca do Zima. Veja em Configurações → Downloads.', dir: '', free: null };
    const root = path.dirname(dir);
    const out = (online, reason, free = null) => ({ configured: true, online, reason, dir, free });
    const mark = await stat(path.join(root, MARKER), this.timeoutMs);
    if (mark === undefined) return out(false, 'O Zima não respondeu (desligado ou fora da rede).');
    if (!mark) {
      const there = await stat(root, this.timeoutMs);
      if (there === undefined || !there) return out(false, 'O Zima não respondeu ou a pasta da biblioteca não existe mais (desligado, fora da rede ou pasta trocada).');
      return out(false, 'A pasta existe, mas a marca da biblioteca não está nela: o HD da biblioteca pode estar desligado ou desmontado no Zima. Nada é gravado até ele voltar.');
    }
    const inbox = await stat(dir, this.timeoutMs);
    if (!inbox || !inbox.isDirectory()) return out(false, 'A biblioteca do Zima está lá, mas a pasta "entrada" não foi encontrada.');
    let free = null;
    try { const s = await within(fs.promises.statfs(dir), this.timeoutMs, null); if (s) free = Number(s.bavail) * Number(s.bsize); } catch { /* o sistema não informou */ }
    return out(true, '', Number.isFinite(free) ? free : null);
  }

  /**
   * Copia um arquivo ou uma pasta para a entrada. Devolve { name, already }.
   * id: código do download (dá nome à pasta de trabalho, para um envio interrompido recomeçar limpo).
   */
  async deliver(source, { id, size = 0, signal } = {}) {
    const st = await this.check();
    if (!st.online) throw new ZimaError(st.reason, st.configured ? 'OFFLINE' : 'NOT_CONFIGURED');
    const src = await stat(source, this.timeoutMs);
    if (!src) throw new ZimaError('O arquivo baixado não está acessível neste computador agora.', 'NO_SOURCE');
    const bytes = src.isDirectory() ? size : src.size;
    if (st.free != null && bytes && bytes + MARGIN > st.free) throw new ZimaError(`Não cabe no HD da biblioteca do Zima: o arquivo tem ${fmt(bytes)} e sobram ${fmt(st.free)}.`, 'NO_SPACE');
    const name = path.basename(source);
    let dest = path.join(st.dir, name);
    // Já está lá (um envio anterior que não chegou a ser anotado): não copia de novo
    const there = await stat(dest, this.timeoutMs);
    if (there && !src.isDirectory() && there.size === src.size) return { name, already: true };
    if (there) {
      const ext = src.isDirectory() ? '' : path.extname(name);
      const stem = ext ? name.slice(0, -ext.length) : name;
      for (let i = 2; i < 50; i++) { dest = path.join(st.dir, `${stem} (${i})${ext}`); if (!(await stat(dest, this.timeoutMs))) break; }
    }
    const root = path.dirname(st.dir);
    const work = path.join(root, '.tmp', `${PART}${String(id || 'x').replace(/[^\w-]/g, '')}`);
    await fs.promises.rm(work, { recursive: true, force: true });
    await fs.promises.mkdir(work, { recursive: true });
    const temp = path.join(work, path.basename(dest));
    try {
      if (src.isDirectory()) await copyTree(source, temp, signal);
      else await fs.promises.copyFile(source, temp);
      // A marca sumiu no meio (HD desligado): o que foi copiado não vale
      if (!(await stat(path.join(root, MARKER), this.timeoutMs))) throw new ZimaError('O HD da biblioteca do Zima saiu no meio da cópia. Tento de novo quando ele voltar.', 'OFFLINE');
      await fs.promises.rename(temp, dest);
    } catch (err) {
      if (err instanceof ZimaError) throw err;
      const code = String(err?.code || '');
      throw new ZimaError(code === 'ENOSPC' ? 'O HD da biblioteca do Zima encheu no meio da cópia.' : /EPERM|EACCES/.test(code) ? 'O Zima não deixou gravar na biblioteca (permissão da pasta de rede).' : `A cópia para o Zima falhou: ${err?.message || err}`, code === 'ENOSPC' ? 'NO_SPACE' : /ENOENT|ETIMEDOUT|EBUSY|UNKNOWN|ENETUNREACH|EHOSTUNREACH/.test(code) ? 'OFFLINE' : 'FAILED');
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
    }
    return { name: path.basename(dest), already: false };
  }

  /**
   * Procura a biblioteca nos discos compartilhados de um servidor: a pasta que tem a marca, na
   * raiz de um compartilhamento ou até dois níveis abaixo. Devolve as pastas "entrada" achadas.
   */
  async find(host, shares) {
    const found = [];
    const dirs = (p) => within(fs.promises.readdir(p, { withFileTypes: true }).then((l) => l.filter((d) => d.isDirectory() && !/^[.$@#]/.test(d.name)).map((d) => path.join(p, d.name)), () => []), 6000, []);
    const has = async (p) => !!(await stat(path.join(p, MARKER), this.timeoutMs));
    for (const share of shares) {
      const root = `\\\\${host}\\${share}`;
      if (await has(root)) { found.push(path.join(root, 'entrada')); continue; }
      for (const a of await dirs(root)) {
        if (await has(a)) { found.push(path.join(a, 'entrada')); continue; }
        for (const b of (await dirs(a)).slice(0, 60)) if (await has(b)) found.push(path.join(b, 'entrada'));
      }
    }
    return found;
  }
}

/**
 * Copia uma pasta inteira, arquivo por arquivo. (O fs.cp do Node tenta acertar as permissões das
 * pastas no fim, e a pasta de rede do Zima recusa: "EINVAL … chmod". Aqui só se cria e se copia.)
 */
async function copyTree(from, to, signal, depth = 0) {
  if (depth > 40) throw new ZimaError('A pasta tem níveis demais para copiar.', 'FAILED');
  await fs.promises.mkdir(to, { recursive: true });
  for (const e of await fs.promises.readdir(from, { withFileTypes: true })) {
    if (signal?.aborted) throw new ZimaError('A cópia para o Zima foi interrompida.', 'FAILED');
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) await copyTree(a, b, signal, depth + 1);
    else if (e.isFile()) await fs.promises.copyFile(a, b);
  }
}

function fmt(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toLocaleString('pt-BR', { maximumFractionDigits: i >= 3 ? 1 : 0 })} ${u[i]}`;
}

module.exports = { ZimaInbox, ZimaError, MARKER };
