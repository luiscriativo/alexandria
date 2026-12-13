// Prowlarr: procura livros nos indexadores (Amigos Share, BJ-Share, CapybaraBR…) e entrega o
// .torrent (ou o magnet) de um resultado. Quem baixa é o Transmission.
// O Prowlarr não pagina: cada site devolve só o que entrou por último (ou o que a busca achou).
//
// API v1: GET /api/v1/search?query=…&type=search, /api/v1/indexer, /api/v1/system/status,
// sempre com o cabeçalho X-Api-Key (Prowlarr → Settings → General → API Key).
'use strict';

const { siteKey } = require('./sites');

class ProwlarrError extends Error {
  constructor(message, status = 0) { super(message); this.friendly = true; this.status = status; }
}

/** "192.168.0.250:9696" ou "http://servidor:9696/prowlarr/" → "http://192.168.0.250:9696" (sem barra no fim). */
function baseUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new Error('Endereço do Prowlarr inválido. Exemplo: http://192.168.0.250:9696'); }
  const p = u.pathname.replace(/\/(api\/?.*)?$/i, '').replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${p}`;
}

/**
 * Código de um resultado sem a sua chave pessoal. O Prowlarr usa o link de download como código, e
 * o do CapybaraBR tem a chave no endereço (…/download/103531.CHAVE). O código é guardado em disco
 * e vai para a tela: fica só a parte que identifica o torrent.
 */
function cleanGuid(raw) {
  const s = String(raw || '');
  if (!/^https?:/i.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { return s; }
  const unit3d = /^(.*)\/torrents?\/download\/(\d+)(\.[^/]*)?$/i.exec(u.pathname);
  if (unit3d) return `${u.origin}${unit3d[1]}/torrents/${unit3d[2]}`;
  // Amigos Share: …/api/v1/torrents/77808/download/354?signature=… (número da conta e assinatura)
  const amigos = /^\/api\/v\d+\/torrents\/(\d+)\/download(\/|$)/i.exec(u.pathname);
  if (amigos) return `${u.origin}/torrents/${amigos[1]}`;
  let changed = false;
  for (const k of [...u.searchParams.keys()]) if (/^(auth|authkey|auth_key|torrent_pass|passkey|rsskey|rss_key|apikey|api_key|api_token|token|signature|sig|expires)$/i.test(k)) { u.searchParams.delete(k); changed = true; }
  const path = u.pathname.replace(/([./])[0-9a-f]{24,}(?=$|\/|\.)/gi, '');
  if (path !== u.pathname) { u.pathname = path; changed = true; }
  return changed ? u.toString() : s;
}

/** Um resultado enxuto (só torrents: o Transmission não baixa usenet). */
function slimRelease(r) {
  const flags = (r.indexerFlags || []).map((f) => String(f).toLowerCase());
  return {
    guid: cleanGuid(r.guid || r.downloadUrl || r.magnetUrl || ''),
    indexerId: r.indexerId ?? null,
    indexer: r.indexer || '',
    title: String(r.title || r.fileName || '').trim(),
    size: Number(r.size) || 0,
    seeders: Number.isFinite(r.seeders) ? r.seeders : null,
    leechers: Number.isFinite(r.leechers) ? r.leechers : null,
    grabs: Number.isFinite(r.grabs) ? r.grabs : null,
    files: Number.isFinite(r.files) ? r.files : null,
    publishDate: r.publishDate || null, // quando foi postado no indexador
    poster: /^https:\/\//i.test(r.posterUrl || '') ? String(r.posterUrl).slice(0, 500) : '', // capa, quando o site manda
    infoUrl: r.infoUrl || r.commentUrl || '',
    downloadUrl: r.downloadUrl || '',
    magnetUrl: r.magnetUrl || '',
    categories: [...new Set((r.categories || []).map((c) => c?.name).filter(Boolean))],
    freeleech: flags.includes('freeleech') || (r.downloadVolumeFactor === 0),
    halfleech: flags.includes('halfleech') || (r.downloadVolumeFactor === 0.5),
    protocol: r.protocol || 'torrent',
  };
}

/** Ordem: mais seeders primeiro (o que baixa mais rápido); empate, o mais novo. */
function sortReleases(list) {
  return [...list].sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1) || (Date.parse(b.publishDate) || 0) - (Date.parse(a.publishDate) || 0));
}

class Prowlarr {
  /** @param {() => { url, key }} getConfig */
  constructor(getConfig, fetchImpl = globalThis.fetch) {
    this.getConfig = getConfig;
    this.fetch = fetchImpl;
    this.direct = null; // async (release) → Buffer: resultados que não vieram do Prowlarr (release.direct)
    this.reserve = null; // async (release) → Buffer | null: outro jeito de pegar o .torrent quando o Prowlarr falha
    this.torrents = new Map(); // guid → { metainfo, at }: .torrent já pego (detalhes e depois baixar pedem uma vez só)
  }

  configured() { const c = this.getConfig(); return !!(c?.url && c?.key); }

  async request(pathAndQuery, { timeout = 20000, raw = false } = {}) {
    const c = this.getConfig();
    if (!c?.url || !c?.key) throw new ProwlarrError('Configure o Prowlarr (endereço e chave da API) em Configurações → Downloads.');
    const url = `${baseUrl(c.url)}${pathAndQuery}`;
    let res;
    try {
      res = await this.fetch(url, { headers: { 'X-Api-Key': c.key, Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      throw new ProwlarrError(/timeout|abort/i.test(String(err?.name || err)) ? 'O Prowlarr demorou demais para responder (os indexadores podem estar lentos). Tente de novo.' : `Sem conexão com o Prowlarr em ${baseUrl(c.url)}. Confira o endereço e se o servidor está ligado.`);
    }
    if (res.status === 401) throw new ProwlarrError('O Prowlarr recusou a chave da API. Copie de novo em Prowlarr → Settings → General → API Key.', 401);
    if (!res.ok) {
      let msg = '';
      try { const d = await res.json(); msg = d?.message || (Array.isArray(d) ? d.map((x) => x.errorMessage).filter(Boolean).join(' ') : ''); } catch { /* sem detalhe */ }
      throw new ProwlarrError(`O Prowlarr respondeu com erro ${res.status}${msg ? `: ${msg}` : '.'}`, res.status);
    }
    return raw ? res : res.json();
  }

  async test() {
    const s = await this.request('/api/v1/system/status');
    return { version: s.version || '' };
  }

  /** Indexadores ligados que baixam torrent, com as categorias de cada um. */
  async indexers() {
    const list = await this.request('/api/v1/indexer');
    return (Array.isArray(list) ? list : [])
      .filter((x) => (x.protocol || 'torrent') === 'torrent')
      .map((x) => ({ id: x.id, name: x.name || `Indexador ${x.id}`, enabled: x.enable !== false, privacy: x.privacy || '', categories: flattenCategories(x.capabilities?.categories) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  /**
   * As chaves de API que você já pôs no Prowlarr para os sites que têm API própria (CapybaraBR e
   * Amigos Share): { capybarabr, amigosshare }. Servem para o Admin navegar página por página
   * direto no site, sem você digitar a mesma chave duas vezes. Ficam só na memória. O cookie do
   * BJ-Share nunca é lido.
   */
  async siteKeys() {
    const list = await this.request('/api/v1/indexer');
    const out = {};
    for (const x of Array.isArray(list) ? list : []) {
      if (x.enable === false) continue;
      const site = siteKey(x.definitionName, x.name);
      if (!['capybarabr', 'amigosshare'].includes(site) || out[site]) continue;
      const v = String((x.fields || []).find((f) => f?.name === 'apikey')?.value ?? '').trim();
      if (v && !/^\*+$/.test(v)) out[site] = v; // versões que escondem o valor devolvem só asteriscos
    }
    return out;
  }

  /** Uma busca no Prowlarr: só torrents com link, sem repetir. */
  async _search(query, { indexerIds = [], categories = [], limit = 100, offset = 0 } = {}) {
    const params = new URLSearchParams({ query, type: 'search', limit: String(limit), offset: String(offset) });
    for (const id of indexerIds) params.append('indexerIds', String(id));
    for (const id of categories) params.append('categories', String(id));
    const list = await this.request(`/api/v1/search?${params}`, { timeout: 90000 });
    const seen = new Set();
    const out = [];
    for (const r of Array.isArray(list) ? list : []) {
      if (r.protocol && r.protocol !== 'torrent') continue;
      const s = slimRelease(r);
      if (!s.title || (!s.downloadUrl && !s.magnetUrl) || seen.has(s.guid)) continue;
      seen.add(s.guid);
      out.push(s);
    }
    return out;
  }

  /** Procura. indexerIds vazio = todos os ligados; categories vazio = todas. */
  async search(query, opts = {}) {
    const q = String(query || '').trim();
    if (q.length < 2) throw new ProwlarrError('Digite pelo menos 2 letras para procurar.');
    return sortReleases(await this._search(q, opts));
  }

  /**
   * Novidades: busca sem texto (o indexador devolve o que entrou por último), mais recente
   * primeiro. offset/limit para paginar — quantas páginas existem depende do indexador.
   */
  async latest(opts = {}) {
    return (await this._search('', opts)).sort((a, b) => (Date.parse(b.publishDate) || 0) - (Date.parse(a.publishDate) || 0));
  }

  /**
   * Uma busca por site, ao mesmo tempo, cada uma só com as categorias de livro daquele site.
   * (Numa busca só para todos, o código 100010 é "E-Books" no BJ-Share e "HQs" no CapybaraBR.)
   * targets: de bookTargets(). run: (target) → resultados.
   * Um site fora do ar não derruba os outros: vem em warnings. Todos fora: dá erro.
   */
  async perSite(targets, run) {
    const started = Date.now();
    const done = await Promise.allSettled(targets.map((t) => run(t)));
    const ok = done.filter((d) => d.status === 'fulfilled');
    if (!ok.length && done.length) throw done[0].reason;
    const warnings = [];
    const empty = [];
    const results = [];
    done.forEach((d, i) => {
      const t = targets[i];
      if (d.status === 'rejected') warnings.push({ site: t.name, message: d.reason?.message || 'não respondeu' });
      else if (!d.value.length) empty.push(t);
      else results.push(...d.value);
    });
    // O Prowlarr devolve lista vazia quando o site falha: pergunta a ele se foi isso
    if (empty.length) {
      const status = await this.indexerStatus().catch(() => []);
      for (const t of empty) {
        const st = status.find((x) => x.indexerId === t.id);
        const failing = st && ((Date.parse(st.disabledTill) || 0) > Date.now() || (Date.parse(st.mostRecentFailure) || 0) >= started - 5000);
        if (failing) warnings.push({ site: t.name, message: 'o Prowlarr não está conseguindo falar com este site agora' });
      }
    }
    return { results, warnings };
  }

  async indexerStatus() {
    const list = await this.request('/api/v1/indexerstatus');
    return Array.isArray(list) ? list : [];
  }

  /**
   * O .torrent de um resultado: { metainfo: Buffer } ou { magnet }.
   * O link de download do Prowlarr devolve o arquivo ou redireciona para um magnet.
   */
  async fetchTorrent(release) {
    const now = Date.now();
    for (const [k, v] of this.torrents) if (now - v.at > 15 * 60000) this.torrents.delete(k);
    const hit = release.guid && this.torrents.get(release.guid);
    if (hit) return { metainfo: hit.metainfo };
    let t;
    // Nunca pelo caminho do Prowlarr: ele mandaria a chave do Prowlarr para outro site
    if (release.direct) { if (!this.direct) throw new ProwlarrError('Este resultado não pode ser baixado agora.'); t = { metainfo: await this.direct(release) }; } else try { t = await this._fetchTorrent(release); } catch (err) {
      const metainfo = this.reserve ? await this.reserve(release).catch((e) => { err.message += ` A reserva também não deu: ${e.message}`; return null; }) : null;
      if (!metainfo) throw err;
      t = { metainfo, reserve: true };
    }
    if (release.guid && t.metainfo && t.metainfo.length < 10 * 1024 * 1024) {
      if (this.torrents.size >= 20) this.torrents.delete(this.torrents.keys().next().value);
      this.torrents.set(release.guid, { metainfo: t.metainfo, at: now });
    }
    return t;
  }

  async _fetchTorrent(release) {
    if (/^magnet:/i.test(release.magnetUrl || '') && !release.downloadUrl) return { magnet: release.magnetUrl };
    let link = release.downloadUrl || release.magnetUrl;
    if (/^magnet:/i.test(link)) return { magnet: link };
    const c = this.getConfig();
    link = sameOrigin(link, c?.url);
    for (let hop = 0; hop < 5; hop++) {
      let res;
      try {
        res = await this.fetch(link, { headers: { 'X-Api-Key': c?.key || '' }, redirect: 'manual', signal: AbortSignal.timeout(60000) });
      } catch {
        throw new ProwlarrError('Não consegui baixar o .torrent pelo Prowlarr. O indexador pode estar fora do ar: tente de novo em instantes.');
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location') || '';
        if (/^magnet:/i.test(loc)) return { magnet: loc };
        if (!loc) break;
        link = new URL(loc, link).toString();
        continue;
      }
      if (res.status === 401) throw new ProwlarrError('O Prowlarr recusou a chave da API ao baixar o .torrent.', 401);
      if (!res.ok) throw new ProwlarrError(`O indexador não entregou o .torrent (erro ${res.status}). Pode ser limite de downloads no site: confira a sua conta lá.`, res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length && buf[0] === 0x64 /* "d": arquivo bencode */) return { metainfo: buf };
      const text = buf.toString('utf8', 0, Math.min(buf.length, 4000)).trim();
      if (/^magnet:/i.test(text)) return { magnet: text.split(/\s/)[0] };
      throw new ProwlarrError('O indexador devolveu uma página em vez do .torrent (pode pedir login ou ter atingido o limite). Abra o resultado no site para conferir.');
    }
    throw new ProwlarrError('O link do .torrent redirecionou demais.');
  }
}

/**
 * Categorias de um indexador, numa lista só: { id, name, parent }. As do próprio site (ex.: "Cursos"
 * no BJ-Share) vêm com id acima de 100000 e são as que filtram de verdade.
 */
function flattenCategories(cats) {
  const out = [];
  for (const c of Array.isArray(cats) ? cats : []) {
    if (c?.id == null) continue;
    out.push({ id: c.id, name: String(c.name || c.id), parent: null });
    for (const s of c.subCategories || []) if (s?.id != null) out.push({ id: s.id, name: String(s.name || s.id), parent: c.id });
  }
  return out;
}

// As categorias do próprio site (código acima de 100000) para cada tipo de obra:
//   livros    "E-Books" no BJ-Share, "Livros" no CapybaraBR, "Livros e HQs / Livros" no Amigos Share
//   revistas  "Revistas" nos três
//   HQs       "HQs" nos três e "Mangás" no Amigos Share (a categoria de HQs adultas fica de fora)
// Audiolivros nunca entram.
const KINDS = {
  book: { re: /^(e-?books?|livros?|books?)$/i, std: 7020, label: 'Livros' },
  magazine: { re: /^(revistas?|magazines?|mags?)$/i, std: 7010, label: 'Revistas' },
  comic: { re: /^(hqs?|quadrinhos|gibis?|comics?|mang[aá]s?)$/i, std: 7030, label: 'HQs' },
};

/** Categorias de um indexador para um tipo. Sem uma do próprio site, vale a padrão (7020, 7010 ou 7030). */
function bookCategories(indexer, kind = 'book') {
  const k = KINDS[kind] || KINDS.book;
  const own = (indexer?.categories || []).filter((c) => c.id >= 100000 && k.re.test(String(c.name).split('/').pop().trim()));
  if (own.length) return own.map((c) => c.id);
  return (indexer?.categories || []).filter((c) => c.id === k.std).map((c) => c.id);
}

/** Onde procurar: um alvo por indexador ligado que tenha categoria daquele tipo. */
function bookTargets(indexers, kind = 'book') {
  return (indexers || []).filter((x) => x.enabled !== false)
    .map((x) => ({ id: x.id, name: x.name, site: siteKey(x.name), categories: bookCategories(x, kind) }))
    .filter((t) => t.categories.length);
}

/** Um alvo por site: o mesmo site cadastrado duas vezes no Prowlarr daria as mesmas novidades (e o dobro de pedidos). */
function onePerSite(targets) {
  const bySite = new Map();
  for (const t of targets) {
    const k = siteKey(t.name) || t.id;
    if (!bySite.has(k) || t.name.length < bySite.get(k).name.length) bySite.set(k, t);
  }
  return [...bySite.values()];
}

/** O Prowlarr às vezes monta o link com "localhost": troca pelo endereço que você configurou. */
function sameOrigin(link, configured) {
  try {
    const u = new URL(link);
    if (!/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i.test(u.hostname) || !configured) return link;
    const b = new URL(baseUrl(configured));
    if (/^(localhost|127\.0\.0\.1)$/i.test(b.hostname)) return link;
    u.protocol = b.protocol; u.host = b.host;
    return u.toString();
  } catch { return link; }
}

module.exports = { Prowlarr, ProwlarrError, baseUrl, cleanGuid, slimRelease, sortReleases, sameOrigin, flattenCategories, bookCategories, bookTargets, onePerSite, KINDS };
