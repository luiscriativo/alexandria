// Buscar livros e Downloads (só no Admin de mesa): junta as fontes (Prowlarr, CapybaraBR e Amigos
// Share diretos), marca o que já está no acervo, manda para o Transmission, põe o que baixou na
// importação e acompanha o semeio. Este arquivo liga as peças ao resto do Admin (index.js).
'use strict';

const fs = require('fs');
const path = require('path');
const { Prowlarr, baseUrl, bookTargets, onePerSite, KINDS } = require('./prowlarr');
const { Transmission, rpcUrl } = require('./transmission');
const { Capybara } = require('./capybara');
const { Amigos } = require('./amigos');
const { Downloads, TARGETS, wantsZima, wantsDesktop } = require('./downloads');
const { ZimaInbox } = require('./zima');
const { SITES, siteKey, siteName, siteList, normalizeGoals } = require('./sites');
const { parseRelease, parseIssue, key } = require('./release-title');
const { indexWorks, findOwned, findOwnedIssue, knownAuthor } = require('./owned');
const { torrentFiles } = require('./torrent-file');
const { CoverFinder } = require('./cover-finder');
const { SeenStore } = require('./seen');

const SORTS = ['date', 'seeders', 'size', 'name'];
const FINAL = new Set(['done', 'error', 'canceled', 'interrupted']);
const text = (v, max) => String(v ?? '').trim().slice(0, max);

// ── Configurações (entram no AppCore antes de o app abrir) ───────────────

const secretKeys = ['prowlarrKey', 'transmissionPassword', 'capybaraKey', 'amigosKey'];

const settingsDefaults = {
  prowlarrUrl: '', transmissionUrl: '', transmissionUser: '', dlLocalDir: '', seedGoals: {},
  dlHideOwned: true, dlCoverLookup: true, capybaraTypes: {},
  dlTarget: 'desktop', zimaInbox: '',
};

const settingsRules = {
  prowlarrUrl: (v) => { const s = text(v, 300); if (s) baseUrl(s); return s; },
  prowlarrKey: (v) => text(v, 200),
  transmissionUrl: (v) => { const s = text(v, 300); if (s) rpcUrl(s); return s; },
  transmissionUser: (v) => text(v, 100),
  transmissionPassword: (v) => String(v ?? '').slice(0, 200),
  capybaraKey: (v) => text(v, 300),
  amigosKey: (v) => text(v, 300),
  dlLocalDir: (v) => text(v, 500).replace(/[\\/]+$/, ''),
  seedGoals: (v) => normalizeGoals(v),
  dlHideOwned: (v) => !!v,
  dlCoverLookup: (v) => !!v,
  dlTarget: (v) => (TARGETS.includes(v) ? v : 'desktop'),
  zimaInbox: (v) => text(v, 500).replace(/[\\/]+$/, ''),
};

/** O caminho p está dentro de base (ou é o próprio)? Pastas de rede no Windows: sem diferenciar maiúsculas. */
function isUnder(p, base) {
  if (!p || !base) return false;
  const n = (s) => path.resolve(String(s)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const a = n(p); const b = n(base);
  return a === b || a.startsWith(`${b}/`);
}

/**
 * @param {object} c
 * @param {import('../shared/app-core').AppCore} c.core
 * @param {(...p) => string} c.userDir
 * @param {() => Array} c.works                obras do catálogo
 * @param {() => boolean} c.catalogLoaded
 * @param {(id) => object|null} c.getWork
 * @param {() => Array} c.jobs                 envios da fila
 * @param {() => object} c.sources             obra → { path } (de onde veio o arquivo)
 * @param {() => ({ paths: string[], running: boolean })} c.importing  arquivos que a importação tem agora
 * @param {(paths: string[]) => Promise} c.addToImport
 * @param {(q, opts) => Promise} c.lookup      busca de metadados na internet (capa)
 * @param {object} c.electron                  { shell, dialog }
 * @param {(name) => string|null} [c.devArg]
 */
function setupDownloads(c) {
  const { core } = c;
  const get = (k) => core.settings.get(k);
  const dev = (name) => (c.devArg ? c.devArg(name) : null);

  const prowlarr = new Prowlarr(() => ({ url: get('prowlarrUrl'), key: get('prowlarrKey') }));
  const transmission = new Transmission(() => ({ url: get('transmissionUrl'), user: get('transmissionUser'), pass: get('transmissionPassword') }));
  // Só em desenvolvimento: --dl-fake=http://127.0.0.1:8497 aponta tudo para scripts/fake-downloads.js
  const fake = dev('dl-fake');
  if (fake && !get('prowlarrUrl')) {
    core.settings.set({ prowlarrUrl: fake, prowlarrKey: 'demo', transmissionUrl: fake, dlLocalDir: path.resolve(dev('dl-fake-dir') || c.userDir('..', 'downloads')) });
  }
  // A chave de cada site com API própria é a que você já pôs no Prowlarr (nada é digitado nem guardado aqui)
  if (core.settings.hasSecret('capybaraKey') || core.settings.hasSecret('amigosKey')) core.settings.set({ capybaraKey: '', amigosKey: '' }); // de uma versão anterior, que pedia as chaves
  const fromProwlarr = { at: 0, keys: {} };
  if (fake && !get('zimaInbox')) core.settings.set({ zimaInbox: path.resolve(dev('dl-fake-dir') || c.userDir('..', 'downloads'), '..', 'zima-biblioteca', 'entrada') });
  const capybara = new Capybara(() => fromProwlarr.keys.capybarabr || '', fake ? { base: `${fake}/capy` } : {});
  const amigos = new Amigos(() => fromProwlarr.keys.amigosshare || '', fake ? { base: `${fake}/amigos` } : {});
  /** Lê do Prowlarr as chaves dos sites (a cada 10 minutos, ou quando o Prowlarr muda). */
  async function loadSiteKeys(force = false) {
    if (!prowlarr.configured() || (!force && Date.now() - fromProwlarr.at < 600000)) return;
    fromProwlarr.at = Date.now();
    try {
      const before = JSON.stringify(fromProwlarr.keys);
      fromProwlarr.keys = await prowlarr.siteKeys();
      if (JSON.stringify(fromProwlarr.keys) !== before) { capybara.reset(); amigos.reset(); }
    } catch { /* sem o Prowlarr agora: fica o que já se sabia */ }
  }
  const keyInfo = () => ({ capybara: capybara.configured(), amigos: amigos.configured() });
  const direct = { capybarabr: capybara, amigosshare: amigos };
  // Resultados que vieram direto de um site baixam pelo próprio site (nunca com a chave do Prowlarr)
  prowlarr.direct = (rel) => { const s = direct[rel.direct]; if (!s) throw Object.assign(new Error('Este resultado não pode ser baixado agora.'), { friendly: true }); return s.torrent(rel); };
  const covers = new CoverFinder({ file: c.userDir('capas-da-busca.json'), lookup: c.lookup });
  // O que você já olhou na busca e decidiu não baixar agora (some da grade até o filtro pedir)
  const seen = new SeenStore(c.userDir('busca-verificados.json'));

  // ── O que este download virou no acervo ──

  const running = new Set(); // downloads cuja leitura na importação ainda não terminou
  const repairDir = (id) => c.userDir('baixados-consertados', id);
  const mine = (item, p) => isUnder(p, item.localPath) || isUnder(p, repairDir(item.id));

  function uploadState(item) {
    if (running.has(item.id)) return { state: 'importing', works: item.works || 0 };
    if (!item.localPath) return { state: 'unknown', works: 0 };
    const imp = c.importing();
    const jobs = c.jobs().filter((j) => mine(item, j.file));
    const ids = new Set([...(item.workIds || []), ...jobs.map((j) => j.target?.workId).filter(Boolean)]);
    for (const [id, src] of Object.entries(c.sources() || {})) if (src?.path && mine(item, src.path)) ids.add(id);
    const existing = [...ids].filter((id) => c.getWork(id));
    const title = existing.length ? c.getWork(existing[0])?.title || '' : '';
    const out = (state) => ({ state, works: existing.length, title, ids: [...ids].slice(-200) });
    if (imp.paths.some((p) => mine(item, p))) return out('importing');
    if (jobs.some((j) => !FINAL.has(j.stage))) return out('pending');
    if (jobs.some((j) => ['error', 'interrupted'].includes(j.stage))) return out('attention');
    if (!c.catalogLoaded()) return out('unknown');
    return out(existing.length ? 'done' : 'none');
  }

  const downloads = new Downloads({
    dir: c.userDir(), transmission, prowlarr,
    getSettings: () => ({ localDir: get('dlLocalDir'), seedGoals: get('seedGoals') }),
    uploadState,
  });
  // Para a tela separar "sendo lido agora" de "esperando uma escolha sua"
  downloads.isReading = (r) => running.has(r.id) || (r.state === 'importing' && c.importing().running);

  /** Um download terminou e o arquivo está acessível: entra na importação (você revisa lá, como sempre). */
  function onReady(r) {
    if (running.has(r.id) || r.state !== 'downloaded' || r.importedAt) return;
    zimaSoon(); // o arquivo chegou: se o destino inclui o Zima, a cópia pode começar
    if (!wantsDesktop(r)) { downloads.skipImport(r.id); return; } // só para o Zima: não passa pela importação daqui
    running.add(r.id);
    downloads.importing(r.id);
    Promise.resolve().then(() => c.addToImport([r.localPath]))
      .then(() => { running.delete(r.id); downloads.imported(r.id); })
      .catch((err) => { running.delete(r.id); downloads.importFailed(r.id, err?.friendly ? err.message : `A importação não começou: ${err?.message || err}`); });
  }

  /**
   * EPUB com o final estragado que está semeando: o conserto não pode regravar o arquivo (o
   * torrent passaria a ter um arquivo diferente). Devolve o caminho de uma cópia para consertar,
   * ou null quando o arquivo não é de um download (aí o conserto é no próprio arquivo, como antes).
   */
  async function copyFor(file) {
    const item = downloads.list().find((r) => r.localPath && r.state !== 'cleared' && isUnder(file, r.localPath));
    if (!item) return null;
    const dir = repairDir(item.id);
    await fs.promises.mkdir(dir, { recursive: true });
    const copy = path.join(dir, path.basename(file));
    await fs.promises.copyFile(file, copy);
    return copy;
  }

  /** Cópias consertadas de downloads que já saíram do servidor (ou que nem existem mais) não servem para nada. */
  function cleanRepairs() {
    const root = c.userDir('baixados-consertados');
    let names;
    try { names = fs.readdirSync(root); } catch { return; }
    const live = new Set(downloads.list().filter((r) => r.state !== 'cleared' && r.state !== 'removed').map((r) => r.id));
    const used = new Set(c.jobs().filter((j) => !FINAL.has(j.stage) || j.stage === 'error' || j.stage === 'interrupted').map((j) => path.dirname(String(j.file || ''))));
    for (const n of names) {
      const dir = path.join(root, n);
      if (live.has(n) || used.has(dir)) continue;
      fs.rm(dir, { recursive: true, force: true }, () => {});
    }
  }

  // ── Entrega no Zima ──
  //
  // Quem tem o Zima no destino é copiado para a entrada da biblioteca de lá, um por vez. Com o
  // Zima desligado (ou o HD da biblioteca desmontado) a entrega fica esperando e é tentada de novo
  // sozinha a cada minuto; nada mais para por causa disso: o download termina, semeia e, se o
  // destino inclui o desktop, entra na importação normalmente.

  const zima = new ZimaInbox(() => get('zimaInbox'));
  let zimaStatus = { configured: !!get('zimaInbox'), online: null, reason: '', dir: get('zimaInbox') || '', free: null, pending: 0 };
  let zimaBusy = false;
  let zimaTimer = null;
  const setZima = (st) => {
    const next = { ...st, pending: downloads.items.filter((r) => wantsZima(r) && r.zima && r.zima.state !== 'done' && r.state !== 'cleared' && r.state !== 'removed').length };
    if (JSON.stringify(next) === JSON.stringify(zimaStatus)) return;
    zimaStatus = next;
    core.send('dl:zima', zimaStatus);
  };

  function zimaSoon(ms = 500) {
    clearTimeout(zimaTimer);
    zimaTimer = setTimeout(() => { zimaTick().catch(() => {}); }, ms);
    zimaTimer.unref?.();
  }

  /** Uma rodada: confere o Zima e entrega o que está esperando. */
  async function zimaTick() {
    if (zimaBusy) return;
    zimaBusy = true;
    try {
      const todo = downloads.zimaPending();
      const st = await zima.check();
      setZima(st);
      if (!todo.length) return;
      if (!st.online) {
        for (const r of todo) if (r.zima.state !== 'waiting' || r.zima.error !== st.reason) downloads.zimaSet(r.id, { state: 'waiting', error: st.reason });
        return;
      }
      for (const r of todo) {
        if (!downloads.get(r.id) || !wantsZima(r) || r.zima?.state === 'done') continue; // mudou enquanto a rodada andava
        downloads.zimaSet(r.id, { state: 'copying', error: '' });
        try {
          const out = await zima.deliver(r.localPath, { id: r.id, size: r.size });
          downloads.zimaSet(r.id, { state: 'done', error: '', name: out.name });
        } catch (err) {
          const offline = err?.code === 'OFFLINE' || err?.code === 'NOT_CONFIGURED';
          // Zima caiu no meio: espera; outro problema (sem espaço, permissão) fica como erro até você mandar de novo
          downloads.zimaSet(r.id, { state: offline ? 'waiting' : 'error', error: err?.friendly ? err.message : `A cópia para o Zima falhou: ${err?.message || err}` });
          if (offline) break;
        }
      }
      setZima(await zima.check());
    } finally {
      zimaBusy = false;
      // Enquanto houver entrega esperando, tenta de novo a cada minuto (o Zima pode ter voltado)
      if (downloads.zimaPending().some((r) => r.zima.state !== 'error')) zimaSoon(60000);
    }
  }

  /** "Tentar agora": os que deram erro voltam a esperar, e a rodada começa já. */
  function zimaRetry(id) {
    for (const r of downloads.items) if (wantsZima(r) && r.zima && ['error', 'waiting'].includes(r.zima.state) && (!id || r.id === id)) downloads.zimaSet(r.id, { state: 'pending', error: '' });
    zimaSoon(0);
  }

  /** Procura a biblioteca do Zima na rede (pela marca), nos discos compartilhados do servidor do Transmission. */
  async function findZima() {
    let host = '';
    try { host = new URL(/^https?:/i.test(get('transmissionUrl')) ? get('transmissionUrl') : `http://${get('transmissionUrl')}`).hostname; } catch { /* sem endereço */ }
    if (!host || /^(localhost|127\.0\.0\.1)$/i.test(host)) return { ok: true, found: [], host };
    return { ok: true, host, found: await zima.find(host, await networkShares(host)) };
  }

  // ── Fontes e busca ──

  let indexerCache = null;
  async function cachedIndexers(force = false) {
    if (!force && indexerCache && Date.now() - indexerCache.at < 600000) return indexerCache.list;
    const list = await prowlarr.indexers();
    indexerCache = { at: Date.now(), list };
    return list;
  }

  /** As fontes de livros que dá para usar agora: [{ key, name, target?, direct }] */
  async function sourceList(kind = 'book') {
    let targets = [];
    let prowlarrError = null;
    await loadSiteKeys();
    if (prowlarr.configured()) {
      try { targets = onePerSite(bookTargets(await cachedIndexers(), kind)); } catch (err) { prowlarrError = err.message; indexerCache = null; }
    }
    const out = new Map();
    for (const t of targets) out.set(t.site || `ix${t.id}`, { key: t.site || `ix${t.id}`, name: siteName(t.site, t.name), target: t, direct: null });
    for (const [k, s] of Object.entries(direct)) {
      if (!s.configured()) continue;
      out.set(k, { ...(out.get(k) || { key: k, name: SITES[k].name, target: null }), direct: s });
    }
    return { list: [...out.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')), prowlarrError };
  }

  // Últimos resultados: a tela pede pelo código (guid); os links (com a sua chave) ficam só aqui
  const lastResults = new Map();
  function remember(list) {
    if (lastResults.size > 6000) lastResults.clear();
    for (const r of list) lastResults.set(r.guid, r);
  }

  let ownedIndex = null;
  const owned = () => (ownedIndex = ownedIndex || indexWorks(c.works()));

  /** Um resultado como a tela vê: título e autor lidos do nome, o que já está no acervo, o download. */
  function decorate(r) {
    const idx = owned();
    const kind = r.kind || 'book';
    const p = kind === 'book' ? parseRelease(r.title, { knownAuthor: knownAuthor(idx) }) : parseIssue(r.title);
    const site = siteKey(r.indexer);
    const d = downloads.list().find((x) => x.guid && x.guid === r.guid);
    // Pelo nome, ou porque este mesmo resultado já foi baixado e virou obra do acervo
    const viaDownload = d?.works && (d.workIds || []).map((id) => c.getWork(id)).find(Boolean);
    const has = (kind === 'book' ? findOwned(p, idx) : findOwnedIssue(r.title, idx)) || (viaDownload ? { id: viaDownload.id, title: viaDownload.title, formats: [viaDownload.format].filter(Boolean), size: viaDownload.file?.size || 0, exact: true } : null);
    const { downloadUrl, magnetUrl, direct: via, audio, ...slim } = r;
    return {
      ...slim, kind, site, siteName: siteName(site, r.indexer),
      display: { title: p.title, author: p.author, year: p.year, series: p.series, pack: p.pack },
      format: r.format || p.format || '',
      poster: r.poster || covers.cached(p.title, p.author) || '',
      posterFound: !r.poster && !!covers.cached(p.title, p.author),
      owned: has,
      seen: seen.has(r.guid),
      download: d ? { id: d.id, state: d.state, target: d.target } : null,
    };
  }

  const isAudio = (r) => r.audio || ((r.kind || 'book') === 'book' && parseRelease(r.title).audio);

  /**
   * Uma página de livros. query vazio = novidades. source: 'all' ou o código de um site.
   * Cada site responde pelo melhor caminho que tem: direto (com páginas) ou pelo Prowlarr (só a
   * primeira página). Um site fora do ar não derruba os outros.
   */
  async function browse({ query = '', page = 1, source = 'all', sort = '', fresh = false, kind = 'book' } = {}) {
    if (!KINDS[kind]) kind = 'book';
    const q = text(query, 120);
    if (q && q.length < 2) throw c.userError('Digite pelo menos 2 letras para procurar.');
    const n = Math.max(1, Math.floor(Number(page)) || 1);
    const order = SORTS.includes(sort) ? sort : q ? 'seeders' : 'date';
    const { list, prowlarrError } = await sourceList(kind);
    if (!list.length) {
      if (prowlarrError) throw c.userError(prowlarrError);
      throw c.userError(`Nenhuma fonte tem a categoria de ${KINDS[kind].label.toLowerCase()}: confira no Prowlarr se Amigos Share, BJ-Share ou CapybaraBR estão ligados.`, 'NO_SOURCE');
    }
    const wanted = list.filter((s) => source === 'all' || s.key === source);
    if (!wanted.length) throw c.userError('Essa fonte não está mais disponível.', 'NO_SOURCE');
    capybara.rememberTypes(get('capybaraTypes'));
    const started = Date.now();
    const runs = wanted.map(async (s) => {
      if (s.direct) {
        try {
          const r = await s.direct.page({ name: q, page: n, sort: order, fresh, kind });
          return { ...s, paged: !r.noPaging, hasNext: r.hasNext, results: r.results };
        } catch (err) {
          // O caminho direto falhou: na primeira página, o Prowlarr ainda resolve
          if (!(s.target && n === 1)) return { ...s, paged: true, hasNext: false, results: [], error: err.message };
          s = { ...s, directError: err.message };
        }
      }
      if (!s.target || n > 1) return { ...s, paged: false, hasNext: false, results: [], beyond: n > 1 };
      try {
        const opts = { indexerIds: [s.target.id], categories: s.target.categories, limit: 100 };
        const results = q ? await prowlarr.search(q, opts) : await prowlarr.latest(opts);
        return { ...s, paged: false, hasNext: false, results, error: s.directError ? `sem as páginas (${s.directError})` : null, soft: !!s.directError };
      } catch (err) { return { ...s, paged: false, hasNext: false, results: [], error: err.message }; }
    });
    const done = await Promise.all(runs);
    // O Prowlarr devolve lista vazia quando o site falha: pergunta a ele se foi isso
    const silent = done.filter((s) => !s.direct && s.target && !s.error && !s.results.length && n === 1);
    if (silent.length) {
      const status = await prowlarr.indexerStatus().catch(() => []);
      for (const s of silent) {
        const st = status.find((x) => x.indexerId === s.target.id);
        if (st && ((Date.parse(st.disabledTill) || 0) > Date.now() || (Date.parse(st.mostRecentFailure) || 0) >= started - 5000)) s.error = 'o Prowlarr não está conseguindo falar com este site agora';
      }
    }
    const types = capybara.knownTypes();
    if (JSON.stringify(types) !== JSON.stringify(get('capybaraTypes') || {})) core.settings.set({ capybaraTypes: types });

    for (const s of done) for (const r of s.results) r.kind = kind;
    let results = done.flatMap((s) => s.results).filter((r) => !isAudio(r));
    const seen = new Set();
    results = results.filter((r) => r.guid && !seen.has(r.guid) && seen.add(r.guid));
    const by = {
      date: (a, b) => (Date.parse(b.publishDate) || 0) - (Date.parse(a.publishDate) || 0),
      seeders: (a, b) => (b.seeders ?? -1) - (a.seeders ?? -1) || (Date.parse(b.publishDate) || 0) - (Date.parse(a.publishDate) || 0),
      size: (a, b) => (b.size || 0) - (a.size || 0),
      name: (a, b) => a.title.localeCompare(b.title, 'pt-BR'),
    }[order];
    results.sort(by);
    remember(results);
    return {
      ok: true, kind, query: q, page: n, sort: order, source, checkedAt: Date.now(),
      hasNext: done.some((s) => s.hasNext),
      results: results.map(decorate),
      sources: list.map((s) => {
        const d = done.find((x) => x.key === s.key);
        return { key: s.key, name: s.name, paged: d ? !!d.paged : !!s.direct, count: d ? d.results.filter((r) => !isAudio(r)).length : null, error: d?.error || null, soft: !!d?.soft, beyond: !!d?.beyond };
      }),
    };
  }

  const find = (guid) => {
    const r = lastResults.get(guid);
    if (!r) throw c.userError('Esse resultado expirou. Atualize a lista e tente de novo.', 'NOT_FOUND');
    return r;
  };

  /** A ficha: o mesmo livro em outras fontes e, do acervo, com o que comparar. */
  function details(guid) {
    const rel = find(guid);
    const me = decorate(rel);
    const k = key(me.display.title);
    const others = k ? [...lastResults.values()].filter((r) => r.guid !== guid && (r.kind || 'book') === me.kind && !isAudio(r)).map(decorate).filter((o) => key(o.display.title) === k).slice(0, 6) : [];
    const w = me.owned ? c.getWork(me.owned.id) : null;
    const goal = siteList([rel.indexer], get('seedGoals')).find((s) => s.key === me.site);
    return {
      ok: true, result: me, others, goalDays: goal?.days ?? null,
      ownedWork: w ? { id: w.id, title: w.title, authors: w.authors || [], format: w.format, size: w.file?.size || 0, formats: me.owned.formats, cover: w.cover || null } : null,
    };
  }

  /** Os arquivos de dentro do .torrent (um pedido ao site, só quando você pede). */
  async function files(guid) {
    const rel = find(guid);
    const t = await prowlarr.fetchTorrent(rel);
    if (!t.metainfo) throw c.userError('Este resultado só tem link magnético: a lista de arquivos só aparece depois de baixar.', 'MAGNET');
    const f = torrentFiles(t.metainfo);
    return { ok: true, name: f.name, count: f.count, size: f.size, files: f.files.slice(0, 500) };
  }

  /** Manda vários para o Transmission, um por vez. Um que falha não para os outros. */
  async function grab(guids, target) {
    const dest = TARGETS.includes(target) ? target : get('dlTarget');
    if (TARGETS.includes(target) && target !== get('dlTarget')) core.settings.set({ dlTarget: target }); // a escolha vale para os próximos
    const list = [...new Set((Array.isArray(guids) ? guids : [guids]).filter((g) => typeof g === 'string'))].slice(0, 200);
    if (!list.length) throw c.userError('Nada selecionado para baixar.');
    const out = [];
    for (const guid of list) {
      const rel = lastResults.get(guid);
      if (!rel) { out.push({ guid, error: 'Esse resultado expirou. Atualize a lista.' }); continue; }
      try {
        const p = (rel.kind || 'book') === 'book' ? parseRelease(rel.title, { knownAuthor: knownAuthor(owned()) }) : parseIssue(rel.title);
        const r = await downloads.grab({ ...rel, poster: rel.poster || covers.cached(p.title, p.author), display: { title: p.title, author: p.author } }, { target: dest });
        out.push({ guid, id: r.item.id, duplicate: r.duplicate, title: p.title });
      } catch (err) {
        out.push({ guid, title: rel.title, error: err?.friendly ? err.message : c.friendlyError(err), code: err?.code || '' });
        if (['NO_SPACE'].includes(err?.code) || /Sem conexão com o Transmission|recusou o usuário/i.test(String(err?.message))) {
          // Sem servidor ou sem espaço, os próximos dariam o mesmo erro
          for (const g of list.slice(list.indexOf(guid) + 1)) out.push({ guid: g, skipped: true });
          break;
        }
      }
    }
    zimaSoon();
    return { ok: true, target: dest, results: out, items: out.filter((x) => x.id).map((x) => downloads.publicItem(downloads.get(x.id))), updated: list.map((g) => lastResults.get(g)).filter(Boolean).map(decorate) };
  }

  // ── Excluir e pastas ──

  /** Existe? Pasta de rede de um servidor desligado pode travar: desiste em alguns segundos. */
  const pathExists = (p, ms = 4000) => Promise.race([fs.promises.stat(p).then(() => true, () => false), new Promise((r) => { setTimeout(() => r(false), ms).unref?.(); })]);
  const folderExists = (p, ms = 4000) => Promise.race([fs.promises.stat(p).then((s) => s.isDirectory(), () => false), new Promise((r) => { setTimeout(() => r(false), ms).unref?.(); })]);
  const listDirs = (p, ms = 6000) => Promise.race([
    fs.promises.readdir(p, { withFileTypes: true }).then((l) => l.filter((d) => d.isDirectory() && !/^[.$@#]/.test(d.name)).map((d) => d.name), () => []),
    new Promise((r) => { setTimeout(() => r([]), ms).unref?.(); }),
  ]);

  /** Exclui do servidor e confere se os arquivos saíram mesmo (o Transmission apaga em segundo plano). */
  async function removeDownload(id, confirmed) {
    const r = await downloads.remove(id, confirmed);
    if (!r.removed) return { ok: true, ...r };
    fs.rm(repairDir(id), { recursive: true, force: true }, () => {});
    if (!r.localPath) return { ok: true, ...r };
    for (let i = 0; i < 8 && await pathExists(r.localPath); i++) await new Promise((ok) => { setTimeout(ok, 1000); });
    return { ok: true, ...r, leftover: await pathExists(r.localPath) };
  }

  async function testTransmission() {
    transmission.sessionId = null;
    const v = await transmission.test();
    const local = get('dlLocalDir') || '';
    const free = await transmission.freeSpace(v.downloadDir);
    return { ok: true, ...v, dir: v.downloadDir, local, localOk: !!local && await folderExists(local), free };
  }

  /** Compartilhamentos de disco de um servidor da rede (Windows: "net view"). */
  function networkShares(host) {
    if (process.platform !== 'win32') return Promise.resolve([]);
    return new Promise((resolve) => {
      require('child_process').execFile('net', ['view', `\\\\${host}`, '/all'], { timeout: 15000, windowsHide: true }, (err, out) => {
        if (err) { resolve([]); return; }
        resolve(String(out).split(/\r?\n/).map((l) => l.match(/^(.+?)\s{2,}(Disco|Disk)\b/i)?.[1]?.trim()).filter((n) => n && !n.endsWith('$')));
      });
    });
  }

  /**
   * Onde a pasta de download do Transmission (caminho de dentro do contêiner) aparece na rede.
   * Procura nos compartilhamentos do servidor pastas com o mesmo nome e confirma com os torrents
   * que já estão lá. (Do Pergamus.)
   */
  async function guessLocalDir() {
    const v = await transmission.test();
    const dir = v.downloadDir;
    let host = '';
    try { host = new URL(/^https?:/i.test(get('transmissionUrl')) ? get('transmissionUrl') : `http://${get('transmissionUrl')}`).hostname; } catch { /* sem endereço */ }
    const parts = String(dir || '').split('/').filter(Boolean);
    if (!host || !parts.length) return { ok: true, dir, found: null };
    if (/^(localhost|127\.0\.0\.1)$/i.test(host)) return { ok: true, dir, found: await folderExists(dir) ? dir : null };
    const last = parts[parts.length - 1].toLowerCase();
    const candidates = new Set();
    for (let i = 0; i < parts.length; i++) {
      const cand = `\\\\${host}\\${parts.slice(i).join('\\')}`;
      if (await folderExists(cand)) candidates.add(cand);
    }
    for (const share of await networkShares(host)) {
      const root = `\\\\${host}\\${share}`;
      for (const a of await listDirs(root)) {
        if (a.toLowerCase() === last) { candidates.add(`${root}\\${a}`); continue; }
        for (const b of await listDirs(`${root}\\${a}`)) if (b.toLowerCase() === last) candidates.add(`${root}\\${a}\\${b}`);
      }
    }
    const list = [...candidates];
    if (!list.length) return { ok: true, dir, found: null };
    let names = [];
    try { names = (await transmission.torrents()).filter((t) => t.done && t.dir.replace(/\/+$/, '') === dir.replace(/\/+$/, '')).map((t) => t.name).slice(0, 30); } catch { /* sem torrents para conferir */ }
    if (!names.length) return { ok: true, dir, found: list.length === 1 ? list[0] : null, candidates: list };
    let best = null;
    for (const cand of list) {
      const inside = new Set((await fs.promises.readdir(cand).catch(() => [])).map((x) => x.toLowerCase()));
      const hits = names.filter((x) => inside.has(x.toLowerCase())).length;
      if (hits && (!best || hits > best.hits)) best = { path: cand, hits };
    }
    return { ok: true, dir, found: best?.path || null, confirmed: best ? best.hits : 0, candidates: list };
  }

  // ── IPC e eventos ──

  const show = () => { core.showMain?.(); core.send('dl:show'); };

  function register(handle) {
    handle('dl:state', async () => { await loadSiteKeys(); return { ok: true, status: downloads.publicStatus(), items: downloads.publicList(), sources: keyInfo(), zima: zimaStatus }; });
    handle('dl:browse', (opts) => browse(opts || {}));
    handle('dl:details', (guid) => details(String(guid)));
    handle('dl:files', (guid) => files(String(guid)));
    handle('dl:cover', async (guid) => {
      if (!get('dlCoverLookup')) return { ok: true, url: '' };
      const rel = lastResults.get(String(guid));
      if (!rel || rel.poster || (rel.kind || 'book') !== 'book') return { ok: true, url: rel?.poster || '' }; // HQs e revistas não estão nas bases de livros
      const p = parseRelease(rel.title, { knownAuthor: knownAuthor(owned()) });
      return { ok: true, url: await covers.find(p.title, p.author) };
    });
    handle('dl:grab', (guids, target) => grab(guids, target));
    handle('dl:setTarget', (id, target) => {
      const r = downloads.setTarget(String(id), target);
      if (!r) throw c.userError('Este download não está mais no servidor.', 'NOT_FOUND');
      zimaSoon(0);
      return { ok: true, item: downloads.publicItem(r) };
    });
    handle('dl:zima', async () => { setZima(await zima.check()); return { ok: true, zima: zimaStatus }; });
    handle('dl:zimaRetry', (id) => { zimaRetry(id ? String(id) : ''); return { ok: true }; });
    handle('dl:zimaFind', async () => {
      const r = await findZima();
      if (r.found.length === 1) { core.settings.set({ zimaInbox: r.found[0] }); setZima(await zima.check()); }
      return { ...r, saved: r.found.length === 1 ? r.found[0] : null, zima: zimaStatus };
    });
    handle('dl:pickZima', async () => {
      const r = await c.electron.dialog.showOpenDialog(core.win, { title: 'A pasta "entrada" da biblioteca do Alexandria no Zima', defaultPath: get('zimaInbox') || undefined, properties: ['openDirectory'] });
      return { ok: true, path: r.canceled ? null : r.filePaths[0] };
    });
    handle('dl:seen', (guids, on) => ({ ok: true, changed: seen.mark(Array.isArray(guids) ? guids.slice(0, 5000) : [], on !== false), total: seen.count() }));
    handle('dl:watch', (on) => { downloads.setWatching(!!on); return { ok: true }; });
    handle('dl:refresh', async () => { await downloads.poll(); return { ok: true }; });
    handle('dl:forget', (id) => { downloads.forget(id); return { ok: true }; });
    handle('dl:removeCheck', async (id) => ({ ok: true, check: await downloads.removeCheck(id) }));
    handle('dl:remove', (id, confirmed) => removeDownload(id, confirmed));
    handle('dl:notifyGoal', (id, on) => { downloads.notifyGoal(id, on); return { ok: true }; });
    handle('dl:resume', async (id) => { await downloads.resume(id); return { ok: true }; });
    handle('dl:reimport', (id) => {
      if (!downloads.reimport(id)) throw c.userError('O arquivo deste download não está acessível neste computador agora.', 'NOT_FOUND');
      return { ok: true };
    });
    handle('dl:open', async (id) => {
      const r = downloads.get(id);
      if (!r?.localPath || !(await pathExists(r.localPath))) throw c.userError('O arquivo deste download não está acessível neste computador.', 'NOT_FOUND');
      c.electron.shell.showItemInFolder(r.localPath);
      return { ok: true };
    });
    handle('dl:sites', async () => {
      const list = prowlarr.configured() ? await cachedIndexers().catch(() => []) : [];
      return { ok: true, sites: siteList(bookTargets(list).map((t) => t.name), get('seedGoals')) };
    });
    handle('dl:testProwlarr', async () => {
      const v = await prowlarr.test();
      const targets = onePerSite(bookTargets(await cachedIndexers(true)));
      await loadSiteKeys(true);
      // Os sites com API própria: a chave que está no Prowlarr dá as páginas seguintes?
      const pages = [];
      for (const [k, s] of Object.entries(direct)) {
        if (!targets.some((t) => t.site === k)) continue;
        if (!s.configured()) { pages.push({ name: SITES[k].name, ok: false, error: 'o Prowlarr não informou a chave deste site' }); continue; }
        try { s.reset(); await s.test(); pages.push({ name: SITES[k].name, ok: true }); } catch (err) { pages.push({ name: SITES[k].name, ok: false, error: err.message }); }
      }
      return { ok: true, ...v, sites: targets.map((t) => siteName(t.site, t.name)), pages };
    });
    handle('dl:testTransmission', () => testTransmission());
    handle('dl:guessLocal', () => guessLocalDir());
    handle('dl:pickFolder', async () => {
      const r = await c.electron.dialog.showOpenDialog(core.win, { title: 'Onde a pasta de download do Transmission aparece neste computador', defaultPath: get('dlLocalDir') || undefined, properties: ['openDirectory'] });
      return { ok: true, path: r.canceled ? null : r.filePaths[0] };
    });
  }

  function start() {
    downloads.on('item', (r) => (r.state === 'cleared' ? core.send('dl:removed', r.id) : core.send('dl:item', downloads.publicItem(r))));
    downloads.on('removed', (id) => core.send('dl:removed', id));
    downloads.on('status', (s) => core.send('dl:status', s));
    downloads.on('ready', onReady);
    downloads.on('goal', (r) => core.notify('Chegou na sua meta de semeio', `${r.workTitle || r.display?.title || r.title}: já pode excluir do servidor.`, show));
    downloads.on('problem', (r) => core.notify('Problema num download', `${r.display?.title || r.title}: ${/space|espa/i.test(r.error) ? 'o disco do servidor encheu. Libere espaço e clique em "Retomar".' : r.error}`, show));
    let wasOnline = null;
    downloads.on('status', (s) => {
      if (s.online && wasOnline === false) downloads.schedule(0); // o servidor voltou: anda com tudo na hora
      if (s.online != null) wasOnline = s.online;
    });
    core.on('settings', (patch) => {
      if (['transmissionUrl', 'transmissionUser', 'transmissionPassword'].some((k) => k in patch)) transmission.sessionId = null;
      if (Object.keys(patch).some((k) => /^(transmission|dl)/.test(k))) downloads.schedule(0);
      if ('googleBooksKey' in patch) covers.resume(); // chave nova: volta a procurar capas agora
      if ('seedGoals' in patch) core.send('dl:reset', downloads.publicList());
      if ('prowlarrUrl' in patch || 'prowlarrKey' in patch) { indexerCache = null; fromProwlarr.at = 0; fromProwlarr.keys = {}; }
    });
    core.on('settings', (patch) => { if ('zimaInbox' in patch) zimaSoon(0); });
    // Sem a pasta do Zima anotada: procura sozinho uma vez (pela marca da biblioteca, nos discos do servidor)
    if (!get('zimaInbox') && get('transmissionUrl')) setTimeout(() => { findZima().then((r) => { if (r.found.length === 1 && !get('zimaInbox')) { core.settings.set({ zimaInbox: r.found[0] }); zimaSoon(0); } }).catch(() => {}); }, 8000).unref?.();
    zimaSoon(5000);
    cleanRepairs();
    downloads.start();
    setTimeout(changed, 6000).unref?.(); // confere com o acervo o que ficou como "fora do acervo"
    // Prontos que ficaram esperando (o app fechou antes de entrarem na importação)
    setTimeout(() => { for (const r of downloads.waiting()) onReady(r); }, 4000).unref?.();
  }

  let relinkTimer = null;
  /** A importação, a fila ou o catálogo mudaram: confere os downloads que dependem deles. */
  function changed() {
    if (relinkTimer) return;
    relinkTimer = setTimeout(() => { relinkTimer = null; downloads.relink(); }, 800);
    relinkTimer.unref?.();
  }

  return {
    register, start, changed, copyFor, downloads,
    catalogChanged: () => { ownedIndex = null; changed(); },
    stop: () => { if (seen.timer) seen.flush(); downloads.stop(); },
    busy: () => downloads.list().some((r) => r.state === 'importing' && running.has(r.id)),
  };
}

module.exports = { setupDownloads, settingsDefaults, settingsRules, secretKeys, isUnder };
