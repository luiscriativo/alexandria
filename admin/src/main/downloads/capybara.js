// CapybaraBR direto (API do UNIT3D), só com a sua chave: é o que dá páginas de verdade ("Próxima"),
// o formato de cada livro e a imagem da descrição. O Prowlarr só entrega os 100 mais recentes.
//
//   GET /api/torrents/filter?categories[]=11&perPage=100&page=N[&name=…][&types[]=…]
// Chave: no site, My Settings → API Key. Vai só no cabeçalho, e só para o CapybaraBR.
// Veio do Pergamus (lá a categoria é a de cursos); o limite de pedidos e os cuidados são os mesmos.
'use strict';

const { quickImages } = require('./bbcode');
const { torrentFiles } = require('./torrent-file');

const BASE = 'https://capybarabr.com';
const BOOKS = 11; // categoria "Livros"
const CATEGORY = { book: 11, magazine: 13, comic: 10 }; // "Livros", "Revistas", "HQs"
const CATEGORY_LABEL = { book: 'Livros', magazine: 'Revistas', comic: 'HQs' };
const PER_MINUTE = 15; // o padrão do site é 30 por minuto: fica na metade
const LIST_TTL = 5 * 60000; // o próprio site guarda a resposta por 5 minutos
const PER_PAGE = 100;
const MAX_PAGE = 2000;
const BANNER_AT = 3; // a mesma imagem em 3 livros ou mais é banner de quem postou, não é a capa
const SORT_FIELDS = { date: 'created_at', seeders: 'seeders', size: 'size', name: 'name' };
// O "tipo" de um livro no site é o formato do arquivo
const EBOOK_TYPES = new Set(['epub', 'pdf', 'mobi', 'azw3', 'azw', 'kfx', 'fb2', 'cbr', 'cbz']);
const AUDIO_TYPES = new Set(['mp3', 'm4b', 'm4a', 'flac', 'aac', 'audiobook', 'audiolivro']);

class CapybaraError extends Error {
  constructor(message, status = 0) { super(message); this.friendly = true; this.status = status; }
}

const text = (v, max = 300) => (v == null ? '' : String(v)).slice(0, max);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const httpsUrl = (s) => { try { const u = new URL(String(s || '')); return u.protocol === 'https:' ? u.toString().slice(0, 500) : ''; } catch { return ''; } };

/** O link de download tem de ser do próprio site e deste torrent (a chave vai no fim dele). */
function validLink(link, id) {
  try { const u = new URL(link); return u.origin === BASE && !u.search && new RegExp(`^/torrent/download/${id}\\.[A-Za-z0-9]+$`).test(u.pathname); } catch { return false; }
}

/** Um livro da API no formato dos resultados do Prowlarr. Baixa pela própria API (direct). */
function toRelease(d, poster = '', kind = 'book') {
  const a = d?.attributes || {};
  const id = String(d?.id ?? '');
  const title = text(a.name).trim();
  if (!/^\d+$/.test(id) || !title) return null;
  const free = Number(String(a.freeleech ?? '').replace('%', '')) || 0;
  const url = `${BASE}/torrents/${id}`;
  const type = text(a.type, 40).trim().toLowerCase();
  return {
    guid: url, infoUrl: url, indexerId: null, indexer: 'CapybaraBR', title, size: num(a.size) || 0,
    seeders: num(a.seeders), leechers: num(a.leechers), grabs: num(a.times_completed), files: num(a.num_file),
    // O site escreve a hora de Brasília com "Z" no fim
    publishDate: a.created_at ? text(a.created_at, 40).replace(/(\.\d+)?Z$/, '-03:00') : null,
    categories: [CATEGORY_LABEL[kind] || 'Livros'], freeleech: free >= 100, halfleech: free >= 50 && free < 100, protocol: 'torrent', direct: 'capybarabr',
    format: EBOOK_TYPES.has(type) ? type : '', audio: AUDIO_TYPES.has(type), poster,
  };
}

class Capybara {
  /** @param {() => string} getKey */
  constructor(getKey, { fetchImpl = globalThis.fetch, now = () => Date.now(), base = BASE } = {}) {
    this.getKey = getKey;
    this.fetch = fetchImpl;
    this.now = now;
    this.base = base;
    this.calls = [];
    this.pages = new Map();
    this.links = new Map(); // torrent → link do .torrent (tem a chave: nunca sai daqui)
    this.types = new Map(); // formato de LIVRO ("epub", "mp3") → código dele no site; só o que apareceu na categoria Livros
    this.learned = false; // nesta sessão já olhei a categoria Livros sem filtro (para conhecer formatos novos)
  }

  configured() { return !!this.getKey(); }

  /** Chave trocada: esquece o que veio com a anterior. */
  reset() { this.links.clear(); this.pages.clear(); this.calls = []; this.learned = false; }

  async request(pathAndQuery, { timeout = 20000 } = {}) {
    const key = this.getKey();
    if (!key) throw new CapybaraError('Falta a chave da API do CapybaraBR, em Configurações → Downloads.');
    const t = this.now();
    this.calls = this.calls.filter((x) => t - x < 60000);
    if (this.calls.length >= PER_MINUTE) throw new CapybaraError('Muitos pedidos ao CapybaraBR em pouco tempo. Espere um minuto e tente de novo.', 429);
    this.calls.push(t);
    let res;
    try {
      // redirect manual: sem login, o site manda para a tela de entrada — a chave não segue junto
      res = await this.fetch(`${this.base}/api${pathAndQuery}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      throw new CapybaraError(/timeout|abort/i.test(String(err?.name || err)) ? 'O CapybaraBR demorou demais para responder.' : 'Sem conexão com o CapybaraBR agora.');
    }
    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) throw new CapybaraError('O CapybaraBR recusou a chave da API. Gere ou copie de novo no site: My Settings → API Key.', 401);
    if (res.status === 404) throw new CapybaraError('Este livro não está mais no CapybaraBR.', 404);
    if (res.status === 429) throw new CapybaraError('O CapybaraBR pediu para ir mais devagar. Espere um minuto e tente de novo.', 429);
    if (!res.ok) throw new CapybaraError(`O CapybaraBR respondeu com erro ${res.status}.`, res.status);
    try { return await res.json(); } catch { throw new CapybaraError('O CapybaraBR respondeu algo que não entendi (manutenção?). Tente mais tarde.'); }
  }

  /** Formatos já vistos e o código de cada um no site (guardados entre uma vez e outra). */
  knownTypes() { return Object.fromEntries([...this.types].sort((x, y) => x[0].localeCompare(y[0]))); }
  rememberTypes(o) { for (const [k, v] of Object.entries(o || {}).slice(0, 60)) if (k && Number.isInteger(v) && v > 0 && !this.types.has(k)) this.types.set(k, v); }

  async _filter(name, perPage, { page = 1, sort = 'date', types = [], kind = 'book' } = {}) {
    const q = new URLSearchParams({ sortField: SORT_FIELDS[sort] || SORT_FIELDS.date, sortDirection: sort === 'name' ? 'asc' : 'desc', perPage: String(perPage) });
    if (page > 1) q.set('page', String(page));
    q.append('categories[]', String(CATEGORY[kind] || BOOKS));
    for (const t of types) q.append('types[]', String(t));
    if (name) q.set('name', name);
    const d = await this.request(`/torrents/filter?${q}`);
    if (!Array.isArray(d?.data)) throw new CapybaraError('O CapybaraBR respondeu sem a lista de livros.');
    if (this.links.size > 5000) this.links.clear();
    for (const x of d.data) {
      const id = String(x?.id ?? '');
      const a = x?.attributes || {};
      if (validLink(a.download_link, id)) this.links.set(id, a.download_link);
      const type = text(a.type, 40).trim().toLowerCase();
      // Só os formatos vistos em Livros entram no filtro de livros (CBR de uma HQ não é formato de livro)
      if (kind === 'book' && type && Number.isInteger(Number(a.type_id)) && Number(a.type_id) > 0) this.types.set(type, Number(a.type_id));
    }
    return { data: d.data, hasNext: !!d.links?.next && d.data.length > 0 };
  }

  /** Capa de cada livro: a que o site diz ter, ou a primeira imagem da descrição que não seja banner. */
  _posters(data) {
    const pics = new Map();
    const used = new Map();
    for (const d of data) {
      const meta = httpsUrl(d?.attributes?.meta?.poster);
      const urls = [...(meta && !/placeholder/i.test(meta) ? [meta] : []), ...quickImages(d?.attributes?.description, 6).map(httpsUrl).filter(Boolean)];
      pics.set(d.id, urls);
      for (const u of new Set(urls)) used.set(u, (used.get(u) || 0) + 1);
    }
    return (d) => (pics.get(d.id) || []).find((u) => used.get(u) < BANNER_AT) || '';
  }

  /**
   * Uma página de livros: { results, page, hasNext }.
   * Navegando (sem busca), pede ao site só os formatos de e-book já conhecidos: a categoria "Livros"
   * de lá é quase toda de audiolivros. Na busca vem tudo e os audiolivros saem aqui.
   */
  async page({ name = '', page = 1, sort = 'date', fresh = false, kind = 'book' } = {}) {
    const n = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(page)) || 1));
    const q = String(name || '').trim();
    const cacheKey = JSON.stringify([q.toLowerCase(), n, sort, kind]);
    const hit = this.pages.get(cacheKey);
    if (hit && !fresh && this.now() - hit.at < LIST_TTL) return { ...hit.out, results: hit.out.results.map((r) => ({ ...r })) };
    // Na categoria Livros quase tudo é audiolivro. Navegando, peço ao site só os formatos que não
    // são de áudio. Para não esconder um formato que ainda não conheço, uma vez por sessão olho a
    // lista sem filtro (os 100 mais recentes) e aprendo os formatos que aparecerem.
    const notAudio = () => [...this.types].filter(([k]) => !AUDIO_TYPES.has(k)).map(([, v]) => v);
    const hasAudio = () => [...this.types.keys()].some((k) => AUDIO_TYPES.has(k));
    let types = [];
    let got = null;
    if (kind === 'book' && !q) {
      if (!this.learned) { const raw = await this._filter('', PER_PAGE, { page: 1, sort: 'date', kind }); this.learned = true; if (n === 1 && sort === 'date' && !(hasAudio() && notAudio().length)) got = raw; }
      if (hasAudio() && notAudio().length) types = notAudio();
    }
    if (!got) got = await this._filter(q, PER_PAGE, { page: n, sort, types, kind });
    const poster = this._posters(got.data);
    const out = { results: got.data.map((d) => toRelease(d, poster(d), kind)).filter((r) => r && !r.audio), page: n, hasNext: got.hasNext, filtered: types.length > 0 };
    if (this.pages.size > 40) this.pages.clear();
    this.pages.set(cacheKey, { at: this.now(), out });
    return { ...out, results: out.results.map((r) => ({ ...r })) };
  }

  /** O .torrent de um livro, pelo link que a própria API deu. */
  async torrent(release) {
    const id = /\/torrents\/(\d+)$/.exec(String(release?.infoUrl || release?.guid || ''))?.[1] || '';
    if (!id) throw new CapybaraError('Livro sem código no CapybaraBR.');
    let link = this.links.get(id);
    if (!link) {
      const d = await this.request(`/torrents/${id}`);
      link = (d?.data && !d.attributes ? d.data : d)?.attributes?.download_link;
      if (!validLink(link, id)) throw new CapybaraError('O CapybaraBR não informou o link deste .torrent. Abra o livro no site para conferir.');
    }
    let res;
    try { res = await this.fetch(link.replace(BASE, this.base), { redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(60000) }); } catch { throw new CapybaraError('Sem conexão com o CapybaraBR ao pegar o .torrent.'); }
    if (res.status >= 300 && res.status < 400) { this.links.delete(id); throw new CapybaraError('O CapybaraBR não entregou o .torrent (a chave de download pode ter mudado). Tente de novo.', res.status); }
    if (res.status === 404) throw new CapybaraError('Este livro não está mais no CapybaraBR.', 404);
    if (res.status === 429) throw new CapybaraError('O CapybaraBR pediu para ir mais devagar. Espere um minuto e tente de novo.', 429);
    if (!res.ok) throw new CapybaraError(`O CapybaraBR não entregou o .torrent (erro ${res.status}). Confira se a sua conta pode baixar.`, res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 30 * 1024 * 1024) throw new CapybaraError('O CapybaraBR mandou um arquivo grande demais para ser um .torrent.');
    try { torrentFiles(buf); } catch { throw new CapybaraError('O CapybaraBR mandou uma página em vez do .torrent. Abra o livro no site para conferir.'); }
    return buf;
  }

  /** Confere a chave (um pedido). */
  async test() { const r = await this._filter('', 1); return { ok: true, sample: text(r.data[0]?.attributes?.name) }; }
}

module.exports = { Capybara, CapybaraError, toRelease, validLink, BOOKS };
