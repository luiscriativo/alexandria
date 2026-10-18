// Catálogo no leitor: abre na hora com a cópia guardada no computador e confere no canal
// se há novidade (sem baixar o arquivo de novo quando nada mudou).
'use strict';

const path = require('path');
const { EventEmitter } = require('events');
const { readJson, writeJsonAtomic } = require('./shared/store');
const { parseCatalog } = require('./shared/catalog');
const { friendlyError } = require('./shared/errors');

const POLL_MS = 5 * 60 * 1000;

class CatalogManager extends EventEmitter {
  constructor({ dir, telegram, getChannelId }) {
    super();
    this.file = path.join(dir, 'catalog-cache.json');
    // O catálogo vem compactado (gzip): a cópia local guarda os bytes em base64
    this.telegram = telegram;
    this.getChannelId = getChannelId;
    this.state = { status: 'empty', catalog: null, warnings: [], error: null, checkedAt: null, fromCache: false };
    this.cache = readJson(this.file, null);
    this.timer = null;
    this.loading = null;
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  /** Mostra a cópia local (se for do mesmo canal), sem esperar a internet. */
  loadCached() {
    const c = this.cache;
    if (!c || c.channelId !== this.getChannelId() || !c.data) return false;
    try {
      const { catalog, warnings } = parseCatalog(Buffer.from(c.data, 'base64'));
      this._set({ status: 'ready', catalog, warnings, error: null, fromCache: true, checkedAt: c.fetchedAt });
      return true;
    } catch { return false; }
  }

  /** Busca no canal. force=false: só baixa se a mensagem do catálogo mudou. */
  refresh({ force = false } = {}) {
    if (this.loading) return this.loading;
    this.loading = this._refresh(force).finally(() => { this.loading = null; });
    return this.loading;
  }

  async _refresh(force) {
    const channelId = this.getChannelId();
    if (!channelId) return this.state;
    if (!this.state.catalog) this._set({ status: 'loading', error: null });
    try {
      if (!force && this.cache?.channelId === channelId && this.cache.messageId) {
        const stamp = await this.telegram.catalogStamp(this.cache.messageId).catch(() => null);
        if (stamp && stamp === this.cache.editDate) {
          if (!this.state.catalog) this.loadCached();
          this._set({ fromCache: false, checkedAt: Date.now(), error: null });
          return this.state;
        }
      }
      const remote = await this.telegram.readCatalog();
      if (!remote) {
        this.cache = null;
        this._set({ status: 'no-catalog', catalog: null, warnings: [], error: null, fromCache: false, checkedAt: Date.now() });
        return this.state;
      }
      const { catalog, warnings } = parseCatalog(remote.data);
      const isNew = !!this.cache && this.cache.editDate !== remote.editDate; // novidade (não a primeira carga)
      this.cache = { channelId, messageId: remote.messageId, editDate: remote.editDate, data: Buffer.from(remote.data).toString('base64'), fetchedAt: Date.now() };
      writeJsonAtomic(this.file, this.cache);
      this._set({ status: 'ready', catalog, warnings, error: null, fromCache: false, checkedAt: Date.now() });
      if (isNew) this.emit('updated', catalog);
      return this.state;
    } catch (err) {
      // Sem internet: continua mostrando o que já tinha, com um aviso
      this._set({ status: this.state.catalog ? 'ready' : 'error', error: friendlyError(err), fromCache: !!this.state.catalog });
      return this.state;
    }
  }

  startPolling() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.refresh(), POLL_MS);
  }

  stop() { clearInterval(this.timer); }

  reset() {
    this.cache = null;
    this._set({ status: 'empty', catalog: null, warnings: [], error: null, fromCache: false });
  }
}

module.exports = { CatalogManager };
