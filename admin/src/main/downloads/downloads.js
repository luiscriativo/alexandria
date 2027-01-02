// Downloads de livros: fontes (Prowlarr e os sites) → Transmission (baixa) → importação → fila de envio.
// Cada download é um registro em downloads.json, que anda por estes estados:
//
//   downloading  o Transmission está baixando
//   downloaded   terminou; o arquivo (ou a pasta) está acessível aqui e vai entrar na importação
//   importing    está na importação (sendo lido, ou esperando uma escolha sua na tela Importar)
//   uploading    as obras foram criadas e os arquivos estão na fila de envio
//   sent         o que tinha de ir para o canal já foi; o torrent continua semeando no servidor
//   removed      o torrent sumiu do Transmission antes de terminar
//   cleared      não está mais no servidor (você excluiu, ou saiu do Transmission)
//
// Cada download tem um destino (target), escolhido na hora de baixar e mudável depois:
//   desktop  entra na importação do Admin e vai para o canal (o caminho de sempre)
//   zima     é copiado para a entrada da biblioteca do Zima; não passa pela importação daqui
//   both     os dois
// A entrega no Zima (campo zima: { state: pending | copying | waiting | done | error, … }) anda por
// fora dos estados acima: o download termina, semeia e pode ser importado com o Zima desligado.
//
// Só entra aqui o que o Admin baixou. Nada é apagado sozinho: o torrent e os arquivos só saem do
// servidor quando você clica em "Excluir" e confirma (remove), e só com a etiqueta "alexandria".
// Veio do Pergamus; muda a ligação com o acervo (um download pode virar várias obras, ou nenhuma).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('../shared/store');
const { seedInfo } = require('./sites');
const { cleanGuid } = require('./prowlarr');

const LABEL = 'alexandria';
const HISTORY_DAYS = 60;
const SPACE_MARGIN = 2 * 1024 ** 3; // folga para o servidor não encher até o último byte
const LIVE = new Set(['downloading', 'downloaded', 'importing', 'uploading']);
const ON_SERVER = new Set([...LIVE, 'sent']); // ainda ocupa o servidor
const TARGETS = ['desktop', 'zima', 'both'];
const wantsZima = (r) => r.target === 'zima' || r.target === 'both';
const wantsDesktop = (r) => r.target !== 'zima';

// ── Pastas: caminho no servidor → caminho neste computador ───────────────

function normalizePathMap(list) {
  if (!Array.isArray(list)) throw new Error('Lista de pastas inválida.');
  const out = [];
  for (const e of list.slice(0, 50)) {
    const remote = String(e?.remote || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const local = String(e?.local || '').trim().replace(/[\\/]+$/, '');
    if (!remote && !local) continue;
    if (!remote || !local) throw new Error('Cada pasta precisa do caminho no servidor e do caminho neste computador.');
    if (!out.some((x) => x.remote === remote)) out.push({ remote, local });
  }
  return out;
}

/**
 * Caminho no servidor → caminho neste computador, pela equivalência mais específica.
 * Sem equivalência, devolve o próprio caminho se ele existir aqui (Transmission no mesmo PC); senão null.
 */
function mapRemotePath(remotePath, pathMap = [], exists = fs.existsSync) {
  const rp = String(remotePath || '').replace(/\\/g, '/');
  if (!rp) return null;
  const sorted = [...pathMap].sort((a, b) => b.remote.length - a.remote.length);
  for (const m of sorted) {
    const r = m.remote.replace(/\\/g, '/').replace(/\/+$/, '');
    const same = (a, b) => (/^[a-z]:/i.test(r) ? a.toLowerCase() === b.toLowerCase() : a === b); // caminho do Windows não diferencia maiúsculas
    if (!(same(rp, r) || same(rp.slice(0, r.length + 1), `${r}/`))) continue;
    const rest = rp.slice(r.length).replace(/^\/+/, '');
    const windowsLike = /^[a-z]:|^\\\\/i.test(m.local) || m.local.includes('\\');
    const sep = windowsLike ? '\\' : '/';
    return rest ? `${m.local}${sep}${windowsLike ? rest.replace(/\//g, '\\') : rest}` : m.local;
  }
  return exists(remotePath) ? remotePath : null;
}

const joinRemote = (dir, name) => `${String(dir || '').replace(/[\\/]+$/, '')}/${name}`;

/** O mesmo lugar no servidor, ou um dentro do outro? (excluir um apagaria arquivos do outro) */
function pathsOverlap(a, b) {
  const x = a.replace(/\\/g, '/').replace(/\/+$/, ''); const y = b.replace(/\\/g, '/').replace(/\/+$/, '');
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

// Do mais tranquilo ao mais sério: se piorou entre o aviso e o clique, o aviso aparece de novo
const REMOVE_LEVELS = ['ok', 'goal', 'alone', 'downloading', 'notSaved', 'blocked'];

// ── Gerenciador ──────────────────────────────────────────────────────────

class Downloads extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                pasta do perfil (downloads.json)
   * @param {import('./transmission').Transmission} o.transmission
   * @param {import('./prowlarr').Prowlarr} o.prowlarr
   * @param {() => object} o.getSettings  { localDir }
   * @param {(item) => { state: 'importing'|'pending'|'attention'|'done'|'none'|'unknown', works: number, title?: string }} o.uploadState
   *        como está no acervo o que veio deste download
   * @param {(item) => string} [o.inUse]  por que os arquivos estão em uso agora ('' = livre)
   * @param {(p) => boolean} [o.exists]
   */
  constructor({ dir, transmission, prowlarr, getSettings, uploadState, inUse = () => '', exists = fs.existsSync, now = () => Date.now() }) {
    super();
    this.file = path.join(dir, 'downloads.json');
    this.tr = transmission;
    this.pw = prowlarr;
    this.getSettings = getSettings;
    this.uploadState = uploadState;
    this.inUse = inUse;
    this.exists = exists;
    this.now = now;
    const saved = readJson(this.file, {});
    const list = Array.isArray(saved) ? saved : Array.isArray(saved?.items) ? saved.items : [];
    this.items = list.filter((r) => r && r.id);
    // Todo torrent que o Admin já acompanhou: se sair da lista e ainda estiver no servidor, volta
    // como "já enviado" (para você poder excluir), nunca como download novo
    this.seen = new Set([...(Array.isArray(saved?.seen) ? saved.seen : []), ...this.items.map((r) => r.hash)].filter(Boolean));
    for (const r of this.items) {
      // A lista da tela Importar não sobrevive a fechar o app: o que estava nela (sendo lido ou
      // esperando uma escolha sua) entra de novo sozinho. O que já foi para o acervo é reconhecido como igual.
      if (r.state === 'importing') { r.state = 'downloaded'; r.importedAt = null; }
      if (!TARGETS.includes(r.target)) r.target = 'desktop'; // baixado antes de existir a escolha do destino
      if (r.zima?.state === 'copying') r.zima = { ...r.zima, state: 'pending' }; // a cópia foi interrompida: recomeça
      r.misses = 0;
      const g = cleanGuid(r.guid); // gravado com a chave pessoal dentro
      if (g !== (r.guid || '')) { r.guid = g; this.dirty = true; }
    }
    // Histórico do que já saiu do servidor há mais de 60 dias some sozinho (a lista não cresce para sempre)
    const old = this.now() - HISTORY_DAYS * 86400000;
    this.items = this.items.filter((r) => ON_SERVER.has(r.state) || (r.uploadedAt || r.updatedAt || 0) > old);
    this.status = { online: null, error: null, freeSpace: null, checkedAt: null, version: '', saveError: null };
    this.timer = null;
    this.saveTimer = null;
    this.watching = false;
    this.polling = null;
    this.freeAt = 0;
    this.remoteDir = ''; // pasta de download do Transmission, como ele enxerga
    this.scanAt = 0;
    if (this.dirty) this.save();
  }

  /**
   * Pasta de download do Transmission → onde ela aparece neste computador (localDir).
   * pathMap extra (só nos testes e para quem precisar de mais de uma).
   */
  pathMap() {
    const s = this.getSettings();
    const extra = s.pathMap || [];
    return this.remoteDir && s.localDir ? [{ remote: this.remoteDir.replace(/\\/g, '/').replace(/\/+$/, ''), local: s.localDir }, ...extra] : extra;
  }

  configured() { return { prowlarr: this.pw.configured(), transmission: this.tr.configured() }; }

  list() { return this.items; }
  /** Como a tela recebe um download: com o semeio e a meta calculados na hora. */
  publicItem(r) { return { ...r, seed: seedInfo(r, this.getSettings().seedGoals), reading: !!this.isReading?.(r) }; }
  publicList() { return this.items.filter((r) => r.state !== 'cleared').map((r) => this.publicItem(r)); }
  get(id) { return this.items.find((r) => r.id === id) || null; }
  publicStatus() { return { ...this.status, configured: this.configured(), label: LABEL }; }

  /**
   * Grava downloads.json (atômico: a luz acabando no meio não corrompe o arquivo).
   * Disco cheio neste PC não derruba o acompanhamento: avisa e tenta de novo na próxima mudança.
   */
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      for (const r of this.items) if (r.hash) this.seen.add(r.hash);
      writeJsonAtomic(this.file, { version: 2, items: this.items, seen: [...this.seen].slice(-5000) });
      if (this.status.saveError) this._setStatus({ saveError: null });
    } catch (err) {
      this._setStatus({ saveError: /ENOSPC/i.test(String(err?.code || err?.message)) ? 'O disco deste computador está cheio: não consegui gravar a lista de downloads.' : `Não consegui gravar a lista de downloads: ${err.message}` });
    }
  }

  /** Andamento (porcentagem, velocidade) muda a cada poucos segundos: grava no máximo a cada 15 s. */
  saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(), 15000);
    this.saveTimer.unref?.();
  }

  /** soft: só andamento (grava depois); mudança de estado grava na hora. */
  _update(r, patch, { soft = false } = {}) {
    const hadError = !!r.error;
    Object.assign(r, patch, { updatedAt: this.now() });
    if (soft) this.saveSoon(); else this.save();
    this.emit('item', r);
    if (!hadError && r.error && LIVE.has(r.state)) this.emit('problem', r);
  }

  _setStatus(patch) {
    const before = JSON.stringify(this.status);
    Object.assign(this.status, patch);
    if (JSON.stringify(this.status) !== before) this.emit('status', this.publicStatus());
  }

  // ── Procurar e baixar ──

  /** Manda um resultado (do Prowlarr ou de um site direto) para o Transmission. */
  async grab(release, { target = 'desktop' } = {}) {
    const s = this.getSettings();
    const known = this.items.find((r) => r.guid && r.guid === release.guid && LIVE.has(r.state));
    if (known) return { item: known, duplicate: true };
    // Espaço no servidor antes de pedir
    const session = await this.tr.test().catch((err) => { this._setStatus({ online: false, error: err.message }); throw err; });
    const dir = session.downloadDir;
    this.remoteDir = session.downloadDir || this.remoteDir;
    const free = await this.tr.freeSpace(dir);
    if (free != null) this._setStatus({ freeSpace: free });
    // Os downloads em andamento ainda vão ocupar o que falta deles
    const coming = this.items.filter((r) => r.state === 'downloading').reduce((n, r) => n + Math.max(0, (r.size || 0) * (1 - (r.percent || 0))), 0);
    const room = free == null ? null : free - coming - SPACE_MARGIN;
    if (room != null && release.size && release.size > room) {
      throw Object.assign(new Error(`Não há espaço no servidor: o livro tem ${fmt(release.size)} e sobram ${fmt(Math.max(0, free))} em ${dir}${coming ? `, dos quais ${fmt(coming)} já estão reservados para os downloads em andamento` : ''}. Libere espaço no servidor e tente de novo.`), { friendly: true, code: 'NO_SPACE' });
    }
    const torrent = await this.pw.fetchTorrent(release);
    const added = await this.tr.add({ ...torrent, label: LABEL }); // sempre na pasta padrão do Transmission
    const same = this.items.find((r) => r.hash === added.hash && LIVE.has(r.state));
    if (same) return { item: same, duplicate: true };
    const item = {
      id: crypto.randomUUID(), hash: added.hash, guid: release.guid, title: release.title, name: added.name || release.title,
      indexer: release.indexer || '', infoUrl: release.infoUrl || '', size: release.size || 0, freeleech: !!release.freeleech,
      state: 'downloading', percent: 0, rate: 0, eta: 0, ratio: 0, seedingSec: 0, peers: 0, seeding: false, others: null, uploaded: 0, tracker: '',
      remoteDir: '', localPath: '', pathError: '', error: '', works: 0, workTitle: '', poster: release.poster || '', display: release.display || null,
      addedAt: this.now(), doneAt: null, uploadedAt: null, updatedAt: this.now(),
      adopted: added.duplicate, // já estava no Transmission (adicionado por fora)
      kind: release.kind || 'book', target: TARGETS.includes(target) ? target : 'desktop',
      zima: target === 'zima' || target === 'both' ? { state: 'pending', error: '', at: null } : null,
    };
    this.items.unshift(item);
    this.save();
    this.emit('item', item);
    this.schedule(0);
    return { item, duplicate: false };
  }

  // ── Acompanhar ──

  /** Já está no servidor este livro, deste site ou de outro? Devolve o download ou null. */
  findLive(release, same) {
    return this.items.find((r) => ON_SERVER.has(r.state) && ((r.guid && r.guid === release.guid) || same(r, release))) || null;
  }

  /** Liga/desliga a atualização rápida (tela de downloads aberta). */
  setWatching(on) { this.watching = !!on; this.schedule(on ? 0 : undefined); }

  start() { this.schedule(1500); }
  /** Para os relógios e grava o que estava pendente (ao fechar o app). */
  stop() { clearTimeout(this.timer); this.timer = null; if (this.saveTimer) this.save(); }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!this.tr.configured()) return;
    const live = this.items.filter((r) => LIVE.has(r.state));
    const seeding = this.items.some((r) => r.state === 'sent');
    const fast = this.watching || live.some((r) => r.state === 'downloading');
    // Servidor fora do ar: insiste devagar (sem martelar a rede), mesmo sem nada para acompanhar
    const offline = this.status.online === false;
    const wait = ms ?? (offline ? (live.length || this.watching ? 30000 : seeding ? 300000 : 0) : fast ? 4000 : live.length ? 60000 : seeding ? 300000 : 0);
    if (!wait && ms !== 0) return; // nada para acompanhar
    this.timer = setTimeout(() => { this.poll().catch(() => {}).finally(() => this.schedule()); }, wait);
    this.timer.unref?.();
  }

  /** Uma rodada: lê os torrents do Admin no Transmission e anda com os estados. */
  poll() {
    if (this.polling) return this.polling;
    this.polling = this._poll().finally(() => { this.polling = null; });
    return this.polling;
  }

  async _poll() {
    if (!this.tr.configured()) return;
    const live = this.items.filter((r) => ON_SERVER.has(r.state) && r.hash);
    let torrents;
    try {
      torrents = await this.tr.torrents(live.length ? live.map((r) => r.hash) : []);
    } catch (err) {
      this._setStatus({ online: false, error: err.message, checkedAt: this.now() });
      return;
    }
    this._setStatus({ online: true, error: null, checkedAt: this.now() });
    // Espaço livre no servidor: a cada 5 minutos
    if (!this.freeAt || this.now() - this.freeAt > 300000) {
      this.freeAt = this.now();
      try {
        const dir = (await this.tr.test()).downloadDir;
        this.remoteDir = dir || this.remoteDir;
        const free = await this.tr.freeSpace(dir);
        if (free != null) this._setStatus({ freeSpace: free });
      } catch { /* fica o último valor */ }
    }
    await this._adoptOrphans();
    const map = new Map(torrents.map((t) => [t.hash, t]));
    for (const r of live) {
      if (!ON_SERVER.has(r.state)) continue; // excluído enquanto esta rodada lia
      const t = map.get(r.hash);
      if (!t) {
        // Sumiu: só acredita na segunda rodada (o Transmission recém-ligado pode responder antes de carregar tudo)
        r.misses = (r.misses || 0) + 1;
        if (r.misses >= 2) this._gone(r);
        continue;
      }
      r.misses = 0;
      try { await this._step(r, t); } catch { /* um download com problema não para os outros */ }
    }
  }

  /**
   * Torrents com a etiqueta "alexandria" que não estão na lista (confere a cada 5 minutos):
   * - nunca vistos: a luz acabou entre o Transmission aceitar e o Admin gravar. Volta a acompanhar.
   * - já vistos: foram tirados da lista numa versão anterior, mas ainda ocupam o servidor. Voltam
   *   como enviados, para você poder excluir (nunca como download novo).
   */
  async _adoptOrphans() {
    if (this.scanAt && this.now() - this.scanAt < 300000) return;
    this.scanAt = this.now();
    let all;
    try { all = await this.tr.torrents(); } catch { return; }
    const listed = new Set(this.items.filter((r) => r.state !== 'cleared').map((r) => r.hash));
    for (const t of all) {
      if (!t.hash || listed.has(t.hash) || !(t.labels || []).includes(LABEL)) continue;
      const known = this.seen.has(t.hash);
      // Histórico do mesmo torrent (excluído e baixado de novo por fora): o novo registro substitui
      const past = this.items.find((r) => r.hash === t.hash);
      if (past) this.items.splice(this.items.indexOf(past), 1);
      const item = {
        id: crypto.randomUUID(), hash: t.hash, guid: past?.guid || '', title: past?.title || t.name, name: t.name, indexer: past?.indexer || '', infoUrl: past?.infoUrl || '', size: t.size, freeleech: !!past?.freeleech,
        state: known ? 'sent' : 'downloading', percent: t.percent, rate: 0, eta: 0, ratio: 0, seedingSec: t.seedingSec || 0, peers: 0, seeding: !!t.seeding, others: null, uploaded: t.uploaded || 0, tracker: t.tracker || '',
        remoteDir: t.dir, localPath: '', pathError: '', error: '', works: past?.works || 0, workTitle: past?.workTitle || '', poster: past?.poster || '', display: past?.display || null,
        addedAt: t.addedAt || this.now(), doneAt: known ? t.doneAt : null, uploadedAt: null, updatedAt: this.now(), adopted: true,
      };
      this.items.unshift(item);
      this.save();
      this.emit('item', item);
      await this._step(item, t).catch(() => {});
    }
  }

  _gone(r) {
    if (r.state === 'sent') { this._update(r, { state: 'cleared', clearedAt: this.now(), seeding: false, others: null }); return; }
    // Tirado do Transmission por fora. Se a pasta ainda está aqui e não foi enviada, dá para importar.
    if (['downloaded', 'importing'].includes(r.state) && r.localPath && this.exists(r.localPath)) return;
    if (r.state === 'uploading' && r.localPath && this.exists(r.localPath)) return; // a fila ainda lê os arquivos
    this._update(r, { state: 'removed', error: r.state === 'uploading' ? 'O torrent e os arquivos sumiram antes do envio terminar: o que faltava não vai subir.' : 'O torrent foi removido do Transmission.' });
  }

  /** Semeio: quem mais está enviando. O tracker conta você junto. */
  _seedPatch(t) {
    const others = t.seeders == null ? null : Math.max(0, t.seeders - (t.seeding ? 1 : 0));
    return { seedingSec: t.seedingSec || 0, seeding: !!t.seeding, others, uploaded: t.uploaded || 0, ratio: t.ratio || 0, tracker: t.tracker || '' };
  }

  async _step(r, t) {
    const s = this.getSettings();
    const progress = { percent: t.percent, rate: t.rate, eta: t.eta, peers: t.peers, upRate: t.upRate, size: t.size || r.size, name: t.name || r.name, remoteDir: t.dir, error: t.error, stopped: t.stopped, ...this._seedPatch(t) };
    // Semeando, o tempo anda a cada leitura: só conta como mudança quando vira o minuto
    const same = (k, v) => (k === 'seedingSec' ? Math.floor((r[k] || 0) / 60) === Math.floor(v / 60) : r[k] === v);
    const changed = Object.entries(progress).some(([k, v]) => !same(k, v));

    if (r.state === 'sent') {
      // Sem a etiqueta (já estava no Transmission, ou você tirou): depois de enviado, não é mais do Admin
      if (Array.isArray(t.labels) && !t.labels.includes(LABEL)) { this._cleared(r); return; }
      const local = r.localPath ? {} : { localPath: mapRemotePath(joinRemote(t.dir, t.name), this.pathMap(), this.exists) || '', remotePath: joinRemote(t.dir, t.name) };
      const { rate, eta, peers, upRate, ...seed } = progress; // velocidade não aparece aqui: não precisa gravar
      const before = seedInfo(r, s.seedGoals);
      const diff = Object.entries({ ...seed, ...local }).some(([k, v]) => !same(k, v));
      if (diff) this._update(r, { ...seed, ...local }, { soft: true });
      if (r.notifyGoal && seedInfo(r, s.seedGoals).reached) { this._update(r, { notifyGoal: false }); this.emit('goal', r, before); }
      return;
    }

    if (r.state === 'downloading') {
      if (!t.done) { if (changed) this._update(r, progress, { soft: true }); return; }
      const remote = joinRemote(t.dir, t.name);
      const local = mapRemotePath(remote, this.pathMap(), this.exists);
      let pathError = '';
      if (!local) pathError = !s.localDir ? 'Diga em Configurações → Downloads onde a pasta de download do Transmission aparece neste computador.' : `Este torrent foi salvo em "${t.dir}", fora da pasta de download do Transmission (${this.remoteDir || '?'}): importe à mão.`;
      else if (!this.exists(local)) pathError = `"${local}" não está acessível agora (servidor desligado ou rede fora?). Tento de novo sozinho a cada minuto.`;
      this._update(r, { ...progress, state: 'downloaded', doneAt: t.doneAt || this.now(), localPath: local || '', remotePath: remote, pathError });
      if (!pathError) this.emit('ready', r);
      return;
    }

    if (r.state === 'downloaded') {
      // O arquivo não estava acessível: tenta de novo (o mapeamento pode ter sido corrigido)
      if (r.pathError) {
        const local = mapRemotePath(r.remotePath || joinRemote(t.dir, t.name), this.pathMap(), this.exists);
        if (local && this.exists(local)) { this._update(r, { ...progress, localPath: local, pathError: '' }); this.emit('ready', r); return; }
      } else if (!r.importedAt) this.emit('ready', r); // ficou esperando (app fechado, outra importação): entra agora
      if (changed) this._update(r, progress, { soft: true });
      return;
    }

    if (r.state === 'importing' || r.state === 'uploading') {
      if (!this._link(r, progress) && changed) this._update(r, progress, { soft: true });
    }
  }

  /**
   * Anda com um download que está na importação ou na fila de envio, conforme o acervo.
   * true se mudou de estado.
   */
  _link(r, progress = {}) {
    const up = this.uploadState(r);
    const works = up.works || 0;
    const info = { works, workTitle: up.title || r.workTitle || '', ...(up.ids ? { workIds: up.ids } : {}) };
    if (up.state === 'unknown') return false;
    if (up.state === 'importing') {
      if (r.state === 'importing') { if (works !== (r.works || 0)) this._update(r, { ...progress, ...info }); return false; }
      this._update(r, { ...progress, ...info, state: 'importing', attention: '' });
      return true;
    }
    if (up.state === 'done' || up.state === 'none') {
      this._update(r, { ...progress, ...info, state: 'sent', uploadedAt: this.now(), attention: '', rate: 0, eta: 0 });
      this.emit('uploaded', r);
      return true;
    }
    const attention = up.state === 'attention' ? 'Há arquivos com erro ou parados na fila de envio.' : '';
    if (r.state !== 'uploading' || attention !== (r.attention || '') || works !== (r.works || 0)) { this._update(r, { ...progress, ...info, state: 'uploading', attention }); return true; }
    return false;
  }

  /** A importação ou a fila de envio andou: confere os downloads que dependem delas (sem esperar o Transmission). */
  relink() {
    for (const r of this.items) {
      if (r.state === 'importing' || r.state === 'uploading') this._link(r);
      // Dado como "nada entrou no acervo" e o acervo diz outra coisa (o envio veio depois): corrige
      else if (r.state === 'sent' && !r.works) {
        const up = this.uploadState(r);
        if (up.state === 'importing' || up.state === 'pending' || up.state === 'attention') this._update(r, { state: 'importing' });
        else if (up.works) this._update(r, { works: up.works, workTitle: up.title || '', ...(up.ids ? { workIds: up.ids } : {}) });
        if (r.state === 'importing') this._link(r);
      }
    }
  }

  // ── Ligação com a importação e o acervo ──

  /** O arquivo deste download entrou na importação. */
  importing(id) { const r = this.get(id); if (r && r.state === 'downloaded') this._update(r, { state: 'importing', importError: '' }); }
  /** A leitura terminou (o que não espera escolha já foi para o acervo). */
  imported(id) { const r = this.get(id); if (r) { this._update(r, { importedAt: this.now() }); this._link(r); } }
  /** A importação não pôde começar: fica para você mandar de novo. */
  /** Destino só o Zima: não entra na importação daqui; vai direto para "semeando". */
  skipImport(id) { const r = this.get(id); if (r && r.state === 'downloaded') this._update(r, { state: 'sent', importedAt: this.now(), uploadedAt: this.now(), rate: 0, eta: 0 }); }

  /**
   * Muda o destino de um download. Acrescentar o Zima cria a entrega; acrescentar o desktop a um
   * que era só do Zima devolve o arquivo para a importação.
   */
  setTarget(id, target) {
    const r = this.get(id);
    if (!r || !TARGETS.includes(target) || !ON_SERVER.has(r.state)) return null;
    const hadDesktop = wantsDesktop(r);
    const patch = { target };
    if (target === 'zima' || target === 'both') { if (r.zima?.state !== 'done') patch.zima = { state: 'pending', error: '', at: null }; } else if (r.zima?.state !== 'done') patch.zima = null;
    this._update(r, patch);
    if (!hadDesktop && wantsDesktop(r) && r.state === 'sent' && !r.works) this.reimport(id);
    return r;
  }

  /** A entrega no Zima andou. */
  zimaSet(id, patch) { const r = this.get(id); if (r && wantsZima(r)) this._update(r, { zima: { ...(r.zima || {}), ...patch, at: this.now() } }); }

  /** O que falta entregar no Zima e já tem arquivo para copiar. */
  zimaPending() { return this.items.filter((r) => wantsZima(r) && ON_SERVER.has(r.state) && r.state !== 'downloading' && r.localPath && !r.pathError && r.zima && r.zima.state !== 'done' && r.zima.state !== 'copying'); }

  importFailed(id, message) { const r = this.get(id); if (r) this._update(r, { state: 'downloaded', importedAt: this.now(), importError: message }); }
  /** "Importar de novo": volta a esperar a importação. */
  reimport(id) {
    const r = this.get(id);
    if (!r || !['downloaded', 'sent'].includes(r.state) || !r.localPath) return false;
    this._update(r, { state: 'downloaded', importedAt: null, importError: '', pathError: this.exists(r.localPath) ? '' : `"${r.localPath}" não está acessível agora.` });
    if (!r.pathError) this.emit('ready', r);
    return !r.pathError;
  }

  /** Tira da lista o que não está mais no servidor. O que ainda está lá só sai com remove(). */
  forget(id) {
    const i = this.items.findIndex((r) => r.id === id);
    if (i < 0 || ON_SERVER.has(this.items[i].state)) return;
    this.items.splice(i, 1);
    this.save();
    this.emit('removed', id);
  }

  /** "Me avise quando puder": uma notificação quando chegar na meta. */
  notifyGoal(id, on) { const r = this.get(id); if (r) this._update(r, { notifyGoal: !!on }); }

  // ── Excluir do servidor ──

  /**
   * O que acontece se excluir agora, conferido na hora no Transmission:
   * { level, reason?, saved, seed, item, torrent }
   *   blocked      não dá agora (reason diz por quê)
   *   notSaved     o que veio deste download não está (inteiro) no acervo
   *   downloading  ainda baixando: excluir cancela
   *   alone        só você está enviando
   *   goal         ainda não chegou na sua meta
   *   ok           pode excluir
   *   gone         já não está no Transmission
   * shared: { name, count } quando outro torrent usa os mesmos arquivos (o mesmo livro baixado de
   * dois sites). Nesse caso sai só o torrent; os arquivos saem com o último que os usa.
   */
  async removeCheck(id) {
    const r = this.get(id);
    if (!r || !ON_SERVER.has(r.state)) throw Object.assign(new Error('Este download não está mais na lista.'), { friendly: true, code: 'NOT_FOUND' });
    const blocked = (reason) => ({ level: 'blocked', reason, item: this.publicItem(r) });
    if (!r.hash) return blocked('Este download não tem um torrent para excluir.');
    const all = await this.tr.torrents();
    const t = all.find((x) => x.hash === r.hash);
    if (!t) return { level: 'gone', item: this.publicItem(r) };
    Object.assign(r, this._seedPatch(t), { size: t.size || r.size, error: t.error || '' });
    if (!(t.labels || []).includes(LABEL)) return blocked('Este torrent não tem a etiqueta "alexandria" no Transmission (ele já estava lá antes, ou a etiqueta foi tirada). Por segurança, exclua por lá.');
    // Os mesmos arquivos em outro torrent (o mesmo livro baixado de dois sites, por exemplo)
    const mine = joinRemote(t.dir, t.name);
    if (!t.name || !t.dir) return blocked('O Transmission não informou onde estão os arquivos. Tente de novo em instantes.');
    const flat = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const others = all.filter((x) => x.hash !== t.hash && x.name && x.dir && pathsOverlap(joinRemote(x.dir, x.name), mine));
    // O outro usa só uma parte desta pasta: tirar este torrent deixaria o resto sem dono no servidor
    const part = others.find((x) => flat(joinRemote(x.dir, x.name)).startsWith(`${flat(mine)}/`));
    if (part) return blocked(`Outro torrent ("${part.name}") usa só uma parte dos arquivos deste. Exclua o outro primeiro; depois este sai com tudo.`);
    const shared = others.length ? { name: others[0].name, count: others.length } : null;
    const up = this.uploadState(r);
    if (up.state === 'importing') return blocked('A importação ainda está com arquivos deste download (lendo, ou esperando uma escolha sua na tela Importar). Resolva lá primeiro.');
    if (up.state === 'pending') return blocked('O que veio deste download ainda está subindo para o canal, e o envio lê os arquivos do servidor. Quando terminar, você consegue excluir.');
    const busy = this.inUse(r);
    if (busy) return blocked(busy);
    // Guardado onde você pediu? No desktop (acervo do canal), no Zima (entrada da biblioteca) ou nos dois
    const desk = !wantsDesktop(r) ? 'yes' : up.state === 'done' ? 'yes' : up.state === 'unknown' ? 'unknown' : up.state === 'attention' ? 'partial' : 'no';
    const zimaOk = !wantsZima(r) || r.zima?.state === 'done';
    if (r.zima?.state === 'copying') return blocked('Este download está sendo copiado para o Zima agora. Espere a cópia terminar.');
    const saved = desk !== 'yes' ? desk : zimaOk ? 'yes' : 'zima';
    const out = { saved, shared, item: this.publicItem(r), seed: this.publicItem(r).seed, torrent: { name: t.name, dir: t.dir, size: t.size || r.size, percent: t.percent } };
    if (!t.done) return { ...out, level: 'downloading' };
    if (saved !== 'yes') return { ...out, level: 'notSaved' };
    if (out.seed.gone) return { ...out, level: 'ok' }; // o site apagou o torrent: não há mais o que semear
    if (out.seed.others === 0) return { ...out, level: 'alone' };
    return { ...out, level: out.seed.reached ? 'ok' : 'goal' };
  }

  /**
   * Exclui o torrent e os arquivos dele do servidor. confirmed: o nível do aviso que você viu; se a
   * situação ficou mais séria desde então, não exclui e devolve { changed, check }. Quando outro
   * torrent usa os mesmos arquivos, sai só o torrent ({ kept: nome do outro }).
   */
  async remove(id, confirmed) {
    if (this.removing?.has(id)) throw Object.assign(new Error('Este download já está sendo excluído.'), { friendly: true });
    (this.removing ||= new Set()).add(id);
    // Um de cada vez: dois torrents dos mesmos arquivos excluídos juntos veriam um ao outro e
    // nenhum apagaria os arquivos
    const turn = this.removeTurn || Promise.resolve();
    let release;
    this.removeTurn = new Promise((ok) => { release = ok; });
    await turn;
    try {
      const check = await this.removeCheck(id);
      const r = this.get(id);
      if (check.level === 'gone') { this._cleared(r); return { gone: true }; }
      if (check.level === 'blocked') return { changed: true, check };
      if (!(REMOVE_LEVELS.indexOf(check.level) <= REMOVE_LEVELS.indexOf(confirmed))) return { changed: true, check };
      await this.tr.remove(r.hash, { keepFiles: !!check.shared });
      // Só diz que excluiu depois de o Transmission confirmar que o torrent não está mais lá
      const left = await this.tr.torrents([r.hash]).catch(() => null);
      if (left === null || left.some((x) => x.hash === r.hash)) {
        this.schedule(0);
        throw Object.assign(new Error('O Transmission aceitou o pedido, mas ainda não confirmou a exclusão. A lista se atualiza sozinha em instantes.'), { friendly: true });
      }
      this._cleared(r);
      this.freeAt = 0; // o espaço livre mudou
      this.schedule(0);
      // Os arquivos ficaram para o outro torrent: nada foi liberado, e não há o que conferir no disco
      if (check.shared) return { removed: true, kept: check.shared.name, localPath: '', size: 0 };
      return { removed: true, localPath: r.localPath || '', size: r.size || 0 };
    } finally { this.removing.delete(id); release(); }
  }

  _cleared(r) {
    // Não enviado: não fica como "no canal"; some da tela e vira histórico ("Baixado antes")
    this._update(r, { state: 'cleared', clearedAt: this.now(), rate: 0, eta: 0, seeding: false, others: null, notifyGoal: false, error: '', importError: '', pathError: '', attention: '' });
  }

  async resume(id) { const r = this.get(id); if (r?.hash) { await this.tr.start([r.hash]); this.schedule(0); } }

  /** Downloads prontos que ainda não entraram na importação. */
  waiting() { return this.items.filter((r) => r.state === 'downloaded' && !r.pathError && !r.importedAt).sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0)); }
}

function fmt(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toLocaleString('pt-BR', { maximumFractionDigits: i >= 3 ? 1 : 0 })} ${u[i]}`;
}

module.exports = { Downloads, normalizePathMap, mapRemotePath, pathsOverlap, LABEL, ON_SERVER, LIVE, TARGETS, wantsZima, wantsDesktop };
