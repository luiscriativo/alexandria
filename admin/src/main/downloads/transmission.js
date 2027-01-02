// Transmission (o cliente de torrent do servidor): recebe os livros achados nas fontes e
// informa o andamento e o espaço livre.
//
// RPC do Transmission: POST <base>/rpc com usuário e senha (Basic) e o cabeçalho
// X-Transmission-Session-Id, que o servidor devolve na primeira resposta (409).
'use strict';

class TransmissionError extends Error {
  constructor(message, status = 0) { super(message); this.friendly = true; this.status = status; }
}

/** "192.168.0.250:9091" ou ".../transmission/web/" → "http://192.168.0.250:9091/transmission/rpc" */
function rpcUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new Error('Endereço do Transmission inválido. Exemplo: http://192.168.0.250:9091/transmission/'); }
  let p = u.pathname.replace(/\/(web\/?.*|rpc\/?)$/i, '').replace(/\/+$/, '');
  if (!p) p = '/transmission';
  return `${u.protocol}//${u.host}${p}/rpc`;
}

const STATUS = { 0: 'parado', 1: 'na fila para conferir', 2: 'conferindo', 3: 'na fila para baixar', 4: 'baixando', 5: 'na fila para semear', 6: 'semeando' };
const FIELDS = ['id', 'name', 'hashString', 'totalSize', 'sizeWhenDone', 'leftUntilDone', 'percentDone', 'isFinished', 'status', 'uploadRatio', 'uploadedEver',
  'doneDate', 'addedDate', 'secondsSeeding', 'downloadDir', 'labels', 'error', 'errorString', 'rateDownload', 'rateUpload', 'eta', 'peersSendingToUs', 'peersConnected', 'trackerStats'];

/** Só o servidor do tracker ("tracker.site.org"): o endereço completo tem a sua chave pessoal e não é guardado. */
function trackerHost(t) {
  for (const s of t.trackerStats || []) {
    const raw = s.host || s.announce || '';
    try { const host = new URL(/^\w+:\/\//.test(raw) ? raw : `http://${raw}`).hostname; if (host) return host; } catch { /* próximo */ }
  }
  return '';
}

/** Quantos estão enviando, segundo o tracker (você incluso). null se ele não informou. */
function seederCount(t) {
  const n = Math.max(-1, ...(t.trackerStats || []).map((s) => (Number.isFinite(s.seederCount) ? s.seederCount : -1)));
  return n >= 0 ? n : null;
}

/** Um torrent enxuto. */
function slimTorrent(t, now = Date.now()) {
  const percent = Math.max(0, Math.min(1, t.percentDone ?? 0));
  const done = percent >= 1 || (t.leftUntilDone === 0 && (t.sizeWhenDone || 0) > 0);
  const doneAt = t.doneDate ? t.doneDate * 1000 : null;
  return {
    id: t.id, hash: String(t.hashString || '').toLowerCase(), name: t.name || '', size: t.sizeWhenDone || t.totalSize || 0,
    percent, done, status: STATUS[t.status] || '', stopped: t.status === 0,
    ratio: Math.round((t.uploadRatio > 0 ? t.uploadRatio : 0) * 100) / 100, uploaded: t.uploadedEver || 0,
    // Tempo semeando: o Transmission conta só o tempo ligado; sem esse número, desde que terminou
    seedingSec: t.secondsSeeding > 0 ? t.secondsSeeding : doneAt ? Math.max(0, Math.floor((now - doneAt) / 1000)) : 0,
    addedAt: t.addedDate ? t.addedDate * 1000 : null, doneAt, dir: t.downloadDir || '', labels: t.labels || [],
    rate: t.rateDownload || 0, upRate: t.rateUpload || 0, eta: t.eta > 0 ? t.eta : 0, peers: t.peersSendingToUs || 0, connected: t.peersConnected || 0,
    error: t.error ? (t.errorString || 'erro') : '',
    seeding: t.status === 6, seeders: seederCount(t), tracker: trackerHost(t),
  };
}

class Transmission {
  /** @param {() => { url, user, pass }} getConfig */
  constructor(getConfig, fetchImpl = globalThis.fetch) {
    this.getConfig = getConfig;
    this.fetch = fetchImpl;
    this.sessionId = null;
  }

  configured() { const c = this.getConfig(); return !!(c?.url); }

  async rpc(method, args = {}, { timeout = 20000 } = {}) {
    const c = this.getConfig();
    if (!c?.url) throw new TransmissionError('Configure o Transmission em Configurações → Downloads.');
    const url = rpcUrl(c.url);
    const headers = { 'Content-Type': 'application/json' };
    if (c.user || c.pass) headers.Authorization = `Basic ${Buffer.from(`${c.user || ''}:${c.pass || ''}`).toString('base64')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.sessionId) headers['X-Transmission-Session-Id'] = this.sessionId;
      let res;
      try {
        res = await this.fetch(url, { method: 'POST', headers, body: JSON.stringify({ method, arguments: args }), signal: AbortSignal.timeout(timeout) });
      } catch (err) {
        throw new TransmissionError(/timeout|abort/i.test(String(err?.name || err)) ? 'O Transmission demorou demais para responder.' : `Sem conexão com o Transmission em ${url}. Confira o endereço e se o servidor está ligado.`);
      }
      if (res.status === 409) { this.sessionId = res.headers.get('x-transmission-session-id'); continue; } // primeira conversa: pega a sessão
      if (res.status === 401) throw new TransmissionError('O Transmission recusou o usuário ou a senha. Confira em Configurações → Downloads.', 401);
      if (res.status === 403) throw new TransmissionError('O Transmission não aceita conexões deste computador (lista de endereços permitidos, "rpc-whitelist").', 403);
      if (!res.ok) throw new TransmissionError(`O Transmission respondeu com erro ${res.status}.`, res.status);
      const d = await res.json();
      if (d.result !== 'success') throw new TransmissionError(`O Transmission recusou o pedido: ${d.result}.`);
      return d.arguments || {};
    }
    throw new TransmissionError('O Transmission não aceitou a sessão.');
  }

  async test() {
    const s = await this.rpc('session-get', { fields: ['version', 'download-dir', 'rpc-version'] });
    return { version: s.version || '', downloadDir: s['download-dir'] || '', rpcVersion: s['rpc-version'] || 0 };
  }

  /** Torrents (todos, ou só os códigos pedidos). */
  async torrents(hashes) {
    const args = { fields: FIELDS };
    if (hashes) { if (!hashes.length) return []; args.ids = hashes; }
    const r = await this.rpc('torrent-get', args, { timeout: 30000 });
    return (r.torrents || []).map((t) => slimTorrent(t));
  }

  /**
   * Adiciona um torrent: { metainfo (Buffer do .torrent) | magnet, dir?, label? }.
   * Devolve { id, hash, name, duplicate }.
   */
  async add({ metainfo, magnet, dir = '', label = '' }) {
    const args = { paused: false };
    if (metainfo) args.metainfo = Buffer.from(metainfo).toString('base64');
    else if (magnet) args.filename = magnet;
    else throw new TransmissionError('Nada para adicionar ao Transmission.');
    if (dir) args['download-dir'] = dir;
    let r;
    try {
      r = await this.rpc('torrent-add', label ? { ...args, labels: [label] } : args, { timeout: 60000 });
    } catch (err) {
      // Transmission 3 não conhece "labels": tenta sem
      if (!label || !/argument|labels|invalid/i.test(String(err?.message))) throw err;
      r = await this.rpc('torrent-add', args, { timeout: 60000 });
    }
    const t = r['torrent-added'] || r['torrent-duplicate'];
    if (!t) throw new TransmissionError('O Transmission não confirmou o torrent.');
    return { id: t.id, hash: String(t.hashString || '').toLowerCase(), name: t.name || '', duplicate: !!r['torrent-duplicate'] };
  }

  /** Espaço livre (bytes) numa pasta do servidor; null se ele não souber dizer. */
  async freeSpace(dir) {
    if (!dir) return null;
    try {
      const r = await this.rpc('free-space', { path: dir });
      return Number.isFinite(r['size-bytes']) ? r['size-bytes'] : null;
    } catch { return null; }
  }

  async start(hashes) { await this.rpc('torrent-start', { ids: hashes }); }

  /**
   * Tira o torrent e apaga os arquivos dele do servidor. keepFiles: sai só o torrent (outro torrent
   * usa os mesmos arquivos). Quem chama confere antes (Downloads.remove).
   */
  async remove(hash, { keepFiles = false } = {}) {
    if (!/^[0-9a-f]{40,64}$/i.test(String(hash || ''))) throw new TransmissionError('Torrent sem identificação: nada foi excluído.'); // nunca um pedido sem alvo
    await this.rpc('torrent-remove', { ids: [hash], 'delete-local-data': !keepFiles }, { timeout: 60000 });
  }
}

module.exports = { Transmission, TransmissionError, rpcUrl, slimTorrent };
