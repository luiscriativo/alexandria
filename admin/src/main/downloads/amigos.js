// Amigos Share direto (a API que o próprio site oferece para o Prowlarr), só com a sua chave: é o
// que dá as páginas seguintes. O Prowlarr entrega só os 100 mais recentes.
//
//   GET /api/v1/torrents?categories[]=58&per_page=100&page=N[&q=…]     Authorization: Bearer <chave>
// Chave: no site, Configurações → Integrações, cartão "Indexador (Prowlarr ou Jackett)".
// Os nomes dos campos vêm da definição do site no Prowlarr (amigosshare.yml). A paginação não está
// descrita lá, então é conferida na prática: se a página 2 vier igual à 1, o site não pagina e a
// tela fica só com a primeira.
'use strict';

const { torrentFiles } = require('./torrent-file');

const BASE = 'https://amigos-share.club';
const BOOKS = 58; // "Livros e HQs / Livros"
const CATEGORY = { book: [58], magazine: [62], comic: [20, 57] }; // Livros · Revistas · HQs e Mangás
const CATEGORY_LABEL = { book: 'Livros', magazine: 'Revistas', comic: 'HQs' };
const PER_MINUTE = 15;
const LIST_TTL = 5 * 60000;
const PER_PAGE = 100;
const MAX_PAGE = 2000;

class AmigosError extends Error {
  constructor(message, status = 0) { super(message); this.friendly = true; this.status = status; }
}

const text = (v, max = 300) => (v == null ? '' : String(v)).slice(0, max);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const httpsUrl = (s) => { try { const u = new URL(String(s || '')); return u.protocol === 'https:' ? u.toString().slice(0, 500) : ''; } catch { return ''; } };

/** https://amigos-share.club/torrents/77808 → "77808" */
const torrentId = (url) => { try { const u = new URL(url); return u.origin === BASE ? /^\/torrents\/(\d+)\/?$/.exec(u.pathname)?.[1] || '' : ''; } catch { return ''; } };

/** O link de download tem de ser do próprio site e deste torrent (ele vem assinado). */
function validLink(link, id, base = BASE) {
  try { const u = new URL(link); return u.origin === new URL(base).origin && new RegExp(`^/api/v1/torrents/${id}/download(/|$)`).test(u.pathname); } catch { return false; }
}

function toRelease(d, kind = 'book') {
  const info = httpsUrl(d?.details_url);
  const id = torrentId(info);
  const title = text(d?.title).trim();
  if (!id || !title) return null;
  const factor = num(d?.download_volume_factor);
  return {
    guid: info, infoUrl: info, indexerId: null, indexer: 'Amigos Share', title, size: num(d.size) || 0,
    seeders: num(d.seeders), leechers: num(d.leechers), grabs: num(d.grabs), files: num(d.num_files),
    publishDate: d.published_at ? text(d.published_at, 40) : null,
    categories: [CATEGORY_LABEL[kind] || 'Livros'], freeleech: factor === 0, halfleech: factor === 0.5, protocol: 'torrent', direct: 'amigosshare',
    format: '', audio: false, poster: httpsUrl(d.poster),
  };
}

class Amigos {
  /** @param {() => string} getKey */
  constructor(getKey, { fetchImpl = globalThis.fetch, now = () => Date.now(), base = BASE } = {}) {
    this.getKey = getKey;
    this.fetch = fetchImpl;
    this.now = now;
    this.base = base;
    this.calls = [];
    this.pages = new Map();
    this.links = new Map(); // torrent → link assinado do .torrent (nunca sai daqui)
    this.firstOf = new Map(); // busca → primeiro resultado da página 1 (para saber se o site pagina)
    this.noPaging = false;
  }

  configured() { return !!this.getKey(); }
  reset() { this.links.clear(); this.pages.clear(); this.firstOf.clear(); this.calls = []; this.noPaging = false; }

  async request(pathAndQuery, { timeout = 20000 } = {}) {
    const key = this.getKey();
    if (!key) throw new AmigosError('Falta a chave da API do Amigos Share, em Configurações → Downloads.');
    const t = this.now();
    this.calls = this.calls.filter((x) => t - x < 60000);
    if (this.calls.length >= PER_MINUTE) throw new AmigosError('Muitos pedidos ao Amigos Share em pouco tempo. Espere um minuto e tente de novo.', 429);
    this.calls.push(t);
    let res;
    try {
      res = await this.fetch(`${this.base}/api/v1${pathAndQuery}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      throw new AmigosError(/timeout|abort/i.test(String(err?.name || err)) ? 'O Amigos Share demorou demais para responder.' : 'Sem conexão com o Amigos Share agora.');
    }
    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) throw new AmigosError('O Amigos Share recusou a chave da API. Confira em Configurações → Integrações, no site.', 401);
    if (res.status === 429) throw new AmigosError('O Amigos Share pediu para ir mais devagar. Espere um minuto e tente de novo.', 429);
    if (!res.ok) throw new AmigosError(`O Amigos Share respondeu com erro ${res.status}.`, res.status);
    try { return await res.json(); } catch { throw new AmigosError('O Amigos Share respondeu algo que não entendi (manutenção?). Tente mais tarde.'); }
  }

  async _list(name, perPage, page, kind = 'book') {
    const q = new URLSearchParams({ per_page: String(perPage) });
    for (const c of CATEGORY[kind] || CATEGORY.book) q.append('categories[]', String(c));
    if (name) q.set('q', name);
    if (page > 1) q.set('page', String(page));
    const d = await this.request(`/torrents?${q}`);
    if (!Array.isArray(d?.data)) throw new AmigosError('O Amigos Share respondeu sem a lista de livros.');
    if (this.links.size > 5000) this.links.clear();
    for (const x of d.data) { const id = torrentId(x?.details_url); if (id && validLink(x.download_url, id)) this.links.set(id, x.download_url); }
    // O site diz se há mais (formatos comuns de paginação); se não disser, vale "veio uma página cheia"
    const meta = d.meta || {};
    const says = d.links?.next !== undefined ? !!d.links.next : d.next_page_url !== undefined ? !!d.next_page_url
      : Number.isFinite(meta.last_page) && Number.isFinite(meta.current_page) ? meta.current_page < meta.last_page : null;
    return { data: d.data, hasNext: says ?? d.data.length >= perPage, told: says !== null };
  }

  /** Uma página de livros: { results, page, hasNext }. */
  async page({ name = '', page = 1, fresh = false, kind = 'book' } = {}) {
    const n = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(page)) || 1));
    const q = String(name || '').trim();
    const cacheKey = JSON.stringify([q.toLowerCase(), n, kind]);
    const firstKey = `${kind}|${q.toLowerCase()}`;
    const hit = this.pages.get(cacheKey);
    if (hit && !fresh && this.now() - hit.at < LIST_TTL) return { ...hit.out, results: hit.out.results.map((r) => ({ ...r })) };
    if (n > 1 && this.noPaging) return { results: [], page: n, hasNext: false, noPaging: true };
    const got = await this._list(q, PER_PAGE, n, kind);
    const first = got.data[0]?.details_url || '';
    if (n === 1) this.firstOf.set(firstKey, first);
    // A página pedida veio igual à primeira: o site ignorou o número da página
    else if (first && this.firstOf.get(firstKey) === first) { this.noPaging = true; return { results: [], page: n, hasNext: false, noPaging: true }; }
    const out = { results: got.data.map((d) => toRelease(d, kind)).filter(Boolean), page: n, hasNext: got.hasNext && !this.noPaging && got.data.length > 0 };
    if (this.pages.size > 40) this.pages.clear();
    this.pages.set(cacheKey, { at: this.now(), out });
    return { ...out, results: out.results.map((r) => ({ ...r })) };
  }

  /** O .torrent de um livro, pelo link assinado que a própria API deu. */
  async torrent(release) {
    const id = torrentId(release?.infoUrl || release?.guid || '');
    if (!id) throw new AmigosError('Livro sem código no Amigos Share.');
    const link = this.links.get(id);
    if (!link) throw new AmigosError('O link deste .torrent expirou. Atualize a lista e tente de novo.');
    let res;
    try { res = await this.fetch(link.replace(BASE, this.base), { headers: { Authorization: `Bearer ${this.getKey()}` }, redirect: 'manual', signal: AbortSignal.timeout(60000) }); } catch { throw new AmigosError('Sem conexão com o Amigos Share ao pegar o .torrent.'); }
    if (res.status === 429) throw new AmigosError('O Amigos Share pediu para ir mais devagar. Espere um minuto e tente de novo.', 429);
    if (!res.ok) throw new AmigosError(`O Amigos Share não entregou o .torrent (erro ${res.status}). Confira se a sua conta pode baixar.`, res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 30 * 1024 * 1024) throw new AmigosError('O Amigos Share mandou um arquivo grande demais para ser um .torrent.');
    try { torrentFiles(buf); } catch { throw new AmigosError('O Amigos Share mandou uma página em vez do .torrent. Abra o livro no site para conferir.'); }
    return buf;
  }

  /** Confere a chave (um pedido). */
  async test() { const r = await this._list('', 1, 1); return { ok: true, sample: text(r.data[0]?.title) }; }
}

module.exports = { Amigos, AmigosError, toRelease, torrentId, validLink, BOOKS };
