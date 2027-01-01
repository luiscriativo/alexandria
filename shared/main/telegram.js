// Conexão com o Telegram como conta de usuário (MTProto, via GramJS).
//
// Bots não servem: a API de bots só baixa arquivos de até 20 MB. Como usuário, o app lê o
// canal privado como o próprio Telegram faz e consegue baixar qualquer trecho de um arquivo
// (o leitor de PDF abre a página 300 sem baixar as 299 anteriores).
//
// As credenciais (api_id/api_hash) e a sessão vêm de fora (Configurações do app,
// criptografadas) — nada fica escrito no código.
'use strict';

const { EventEmitter } = require('events');
const { CHUNK } = require('./range-reader');
const { userError, floodWaitSeconds, rawMessage } = require('./errors');
const { coverPhotoAt, LOOK_BACK } = require('./cover-guess');

const CATALOG_FILENAME = 'alexandria-catalogo.json.gz';
const MESSAGE_TTL_MS = 30 * 60 * 1000; // referência de arquivo "fresca" por 30 min
const COVER_SIZE = 'x'; // tamanho de foto do Telegram com até 800 px no lado maior
const IMAGE_DOWNLOADS = 4; // capas baixando ao mesmo tempo, no máximo
const CONNECT_TIMEOUT_MS = 40 * 1000; // abrir a conexão: passou disso, é falha de rede
const LOGIN_CHECK_TIMEOUT_MS = 30 * 1000; // com a conexão aberta, saber se há login: passou disso, a rede caiu no meio

let tg; // carregado sob demanda (a biblioteca é pesada)
function lib() {
  if (!tg) {
    const telegram = require('telegram');
    const { StringSession } = require('telegram/sessions');
    const { Logger, LogLevel } = require('telegram/extensions/Logger');
    const { CustomFile } = require('telegram/client/uploads');
    tg = { ...telegram, StringSession, Logger, LogLevel, CustomFile };
  }
  return tg;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIALOGS_TTL_MS = 20 * 1000; // a lista de conversas lida há pouco serve para as aberturas seguidas

/**
 * O código de um link de convite do Telegram ("https://t.me/+AbCd", "t.me/joinchat/AbCd",
 * "tg://join?invite=AbCd"), ou '' se o texto não for um.
 */
function inviteHash(link) {
  const t = String(link || '').trim();
  const m = /(?:^|\/\/|\s)(?:t|telegram)\.(?:me|dog)\/(?:\+|joinchat\/)([\w-]{8,})/i.exec(t) || /^tg:\/\/join\?invite=([\w-]{8,})/i.exec(t) || /^\+([\w-]{8,})$/.exec(t);
  return m ? m[1] : '';
}

/** O convite não serve (venceu, foi cancelado, a conta foi tirada do canal…): a mensagem para a pessoa. */
function inviteError(err) {
  const raw = rawMessage(err);
  if (/INVITE_HASH_EXPIRED|INVITE_HASH_INVALID|INVITE_HASH_EMPTY/.test(raw)) return userError('Este link de convite não vale mais. Peça um link novo a quem compartilhou.', 'INVITE_EXPIRED');
  if (/USER_CHANNELS_TOO_MUCH|CHANNELS_TOO_MUCH/.test(raw)) return userError('Esta conta já participa do máximo de canais que o Telegram permite. Saia de algum canal e tente de novo.', 'TOO_MANY_CHANNELS');
  if (/INVITE_REQUEST_SENT/.test(raw)) return userError('Este convite pede a aprovação de quem compartilhou. O pedido foi enviado; tente de novo depois de aprovado.', 'INVITE_PENDING');
  if (/CHANNEL_PRIVATE|USER_BANNED_IN_CHANNEL|CHANNEL_BANNED/.test(raw)) return userError('Quem compartilhou tirou o acesso desta conta.', 'INVITE_BLOCKED');
  return err;
}

const abortError = () => Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' });
/** A rede não responde: o mesmo erro ao abrir a conexão e ao esperar a primeira resposta. */
const offline = () => Object.assign(new Error('ENETUNREACH: sem conexão com o Telegram'), { code: 'ENETUNREACH' });

function fileNameOf(doc) {
  const a = doc?.attributes?.find((x) => x.className === 'DocumentAttributeFilename');
  return a ? a.fileName : '';
}

/** Dados da conta para a interface. Premium envia arquivos de até 4 GB (conta comum: 2 GB). */
function userFrom(me) {
  return {
    id: String(me.id),
    name: [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || 'Conta do Telegram',
    username: me.username || '',
    phone: me.phone ? `+${me.phone}` : '',
    premium: !!me.premium,
  };
}

class TelegramService extends EventEmitter {
  /**
   * @param {object} o
   * @param {() => { apiId: number, apiHash: string, session: string }} o.getConfig
   * @param {(session: string) => void} o.saveSession
   * @param {string} o.appName       ex.: "Alexandria"
   * @param {string} o.appVersion
   * @param {string} [o.deviceModel] como o app aparece em Dispositivos no Telegram (padrão: nome e sistema)
   */
  constructor({ getConfig, saveSession, appName, appVersion, deviceModel }) {
    super();
    this.getConfig = getConfig;
    this.saveSession = saveSession;
    this.appName = appName;
    this.appVersion = appVersion;
    this.deviceModel = deviceModel || '';
    this.client = null;
    this.status = { state: 'idle', user: null, error: null };
    this.channel = null;      // entidade Api.Channel
    this.channelInfo = null;  // { id, title, isAdmin, isBroadcast }
    this.messageCache = new Map(); // id → { msg, at }
    this.pendingGets = null;       // pedidos de mensagem juntados numa só chamada (getMessage)
    this.floodUntil = 0;           // até quando o Telegram pediu pausa (pausas longas, acima de 30 s)
    this.imageSlots = { free: IMAGE_DOWNLOADS, waiting: [] };
    this.connecting = null;
    this.connectRun = 0;     // a tentativa de conexão que vale (uma largada não mexe mais no estado)
    this.abortOpen = null;   // larga a abertura de conexão em andamento (abandonConnect)
    this.connectTimeoutMs = CONNECT_TIMEOUT_MS;
    this.loginCheckTimeoutMs = LOGIN_CHECK_TIMEOUT_MS;
    this.loginAbort = null;
    this.phoneLogin = null;
  }

  _set(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  hasCredentials() {
    const c = this.getConfig();
    return !!(c.apiId && c.apiHash);
  }

  /** Conecta (ou reconecta) e descobre se já existe login. Pode ser chamado várias vezes. */
  connect() {
    if (this.connecting) return this.connecting;
    const p = this._connect().finally(() => { if (this.connecting === p) this.connecting = null; });
    this.connecting = p;
    return p;
  }

  /**
   * A rede acabou de voltar: a tentativa que está abrindo a conexão ficou presa na rede que não
   * existia e só desistiria ao fim do tempo limite (até 40 s com o app parado em "sem conexão").
   * Ela é largada aqui, e o próximo connect() começa do zero, com um cliente novo. Devolve true
   * se havia uma tentativa para largar.
   */
  abandonConnect() {
    const abort = this.abortOpen;
    if (!abort) return false;
    this.abortOpen = null;
    this.connecting = null;
    this.connectRun++;
    this.client = null;
    this.channel = null;
    this.messageCache.clear();
    abort();
    return true;
  }

  async _connect() {
    const run = ++this.connectRun;
    const cfg = this.getConfig();
    if (!cfg.apiId || !cfg.apiHash) { this._set({ state: 'no-credentials', user: null, error: null }); return this.status; }
    if (this.client?.connected && this.status.state === 'ready') return this.status;
    this._set({ state: 'connecting', error: null });
    try {
      if (!this.client) {
        const { TelegramClient, StringSession, Logger, LogLevel } = lib();
        this.client = new TelegramClient(new StringSession(cfg.session || ''), Number(cfg.apiId), cfg.apiHash, {
          connectionRetries: 5,
          retryDelay: 1500,
          autoReconnect: true,
          floodSleepThreshold: 30,
          deviceModel: this.deviceModel || `${this.appName} (${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux'})`,
          systemVersion: process.platform,
          appVersion: this.appVersion,
          langCode: 'pt',
          systemLangCode: 'pt-BR',
          baseLogger: new Logger(LogLevel.NONE),
        });
      }
      await this._openConnection();
      // A rede pode cair logo depois de abrir: sem limite, estas perguntas esperariam para sempre
      const client = this.client;
      const authorized = await this._orOffline(client, client.checkAuthorization());
      if (!authorized) { this._set({ state: 'logged-out', user: null }); return this.status; }
      await this._orOffline(client, this._afterLogin());
      return this.status;
    } catch (err) {
      if (run !== this.connectRun) throw err; // tentativa largada: outra já está no lugar dela
      const msg = rawMessage(err);
      if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(msg)) {
        this.saveSession('');
        await this._dropClient();
        this._set({ state: 'logged-out', user: null, error: err });
        return this.status;
      }
      this._set({ state: 'error', error: err });
      throw err;
    }
  }

  /**
   * Abre a conexão do cliente, com tempo limite.
   *
   * Sem internet a biblioteca não avisa: depois das tentativas, o connect() dela volta sem erro e
   * sem conexão, e o pedido seguinte ficaria esperando para sempre. O app parava em "Conectando"
   * e só voltava ao ser fechado e aberto, mesmo com a internet de volta. Aqui isso vira um erro
   * de rede, e o cliente é descartado: quem chamou tenta de novo (com um cliente novo).
   */
  async _openConnection() {
    const client = this.client;
    const attempt = Promise.resolve().then(() => client.connect());
    let timer;
    let abort;
    const stopped = new Promise((_, reject) => { abort = () => reject(offline()); });
    stopped.catch(() => {}); // largada depois de a corrida acabar: ninguém mais espera por ela
    this.abortOpen = abort;
    try {
      await Promise.race([attempt, stopped, new Promise((_, reject) => { timer = setTimeout(() => reject(offline()), this.connectTimeoutMs); })]);
      if (!client.connected) throw offline();
    } catch (err) {
      if (this.client === client) { this.client = null; this.channel = null; this.messageCache.clear(); }
      // As tentativas da biblioteca podem ainda estar em andamento: fecha de vez quando acabarem
      attempt.catch(() => {}).then(() => client.destroy()).catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
      if (this.abortOpen === abort) this.abortOpen = null;
    }
  }

  /** Espera uma resposta do Telegram logo depois de conectar; se ela não vem, é falha de rede e o cliente é descartado. */
  async _orOffline(client, promise) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(offline()), this.loginCheckTimeoutMs); })]);
    } catch (err) {
      if (err?.code === 'ENETUNREACH' && this.client === client) {
        this.client = null;
        this.channel = null;
        this.messageCache.clear();
        Promise.resolve(promise).catch(() => {}); // a resposta atrasada não vira erro solto
        Promise.resolve().then(() => client.destroy()).catch(() => {});
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _afterLogin() {
    const client = this.client;
    const me = await client.getMe();
    if (this.client !== client) throw offline(); // a resposta chegou tarde: este cliente já foi descartado
    this.saveSession(client.session.save());
    this._set({ state: 'ready', error: null, user: userFrom(me) });
  }

  /**
   * Relê a conta (getMe). Serve para notar quem assinou ou cancelou o Premium sem precisar
   * reconectar: o limite por arquivo muda de 2 GB para 4 GB. Falhas mantêm o que já se sabia.
   */
  async refreshUser() {
    if (this.status.state !== 'ready' || !this.client) return this.status.user;
    try {
      const user = userFrom(await this.client.getMe());
      const cur = this.status.user || {};
      if (user.premium !== cur.premium || user.name !== cur.name || user.username !== cur.username) this._set({ user });
    } catch { /* sem rede: fica com o status anterior */ }
    return this.status.user;
  }

  async _dropClient() {
    const c = this.client;
    this.client = null;
    this.channel = null;
    this.messageCache.clear();
    if (c) { try { await c.destroy(); } catch { /* já desconectado */ } }
  }

  /** Credenciais trocadas: recomeça do zero. */
  async reset() {
    this.cancelLogin();
    await this._dropClient();
    this._set({ state: 'idle', user: null, error: null });
  }

  async disconnect() { await this._dropClient(); }

  _requireClient() {
    if (!this.client) throw userError('O app não está conectado ao Telegram.', 'NOT_CONNECTED');
    return this.client;
  }

  _apiCreds() {
    const c = this.getConfig();
    return { apiId: Number(c.apiId), apiHash: c.apiHash };
  }

  // ── Login por QR code ─────────────────────────────────────────────────────

  cancelLogin() {
    this.loginAbort?.abort();
    this.loginAbort = null;
    this.phoneLogin = null;
  }

  /**
   * Entra escaneando um QR code com o celular (Telegram → Configurações → Dispositivos →
   * Conectar dispositivo). onQr(url, expiresAt) é chamado a cada novo código.
   * onPassword(hint) → Promise<string> quando a conta tem verificação em duas etapas.
   */
  async loginWithQr({ onQr, onPassword, onPasswordError }) {
    const { Api } = lib();
    await this.connect();
    if (this.status.state === 'ready') return this.status.user;
    const client = this._requireClient();
    this.cancelLogin();
    const ac = new AbortController();
    this.loginAbort = ac;
    const creds = this._apiCreds();

    let scanned = false;
    let wake = null;
    const handler = (update) => {
      if (update instanceof Api.UpdateLoginToken) { scanned = true; wake?.(); }
    };
    client.addEventHandler(handler);
    ac.signal.addEventListener('abort', () => wake?.());

    try {
      let result;
      for (;;) {
        if (ac.signal.aborted) throw abortError();
        result = await client.invoke(new Api.auth.ExportLoginToken({ ...creds, exceptIds: [] }));
        if (result instanceof Api.auth.LoginTokenMigrateTo) {
          await client._switchDC(result.dcId);
          result = await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }));
        }
        if (result instanceof Api.auth.LoginTokenSuccess) break;
        if (scanned) continue; // escaneado: o próximo export devolve o sucesso
        const url = `tg://login?token=${Buffer.from(result.token).toString('base64url')}`;
        const expiresAt = result.expires * 1000;
        onQr(url, expiresAt);
        const waitMs = Math.max(5000, Math.min(expiresAt - Date.now() - 2000, 30000));
        await new Promise((resolve) => { wake = resolve; setTimeout(resolve, waitMs); });
        wake = null;
      }
      await this._afterLogin();
      return this.status.user;
    } catch (err) {
      if (rawMessage(err).includes('SESSION_PASSWORD_NEEDED')) {
        await this._passwordStep({ onPassword, onPasswordError, signal: ac.signal });
        return this.status.user;
      }
      throw err;
    } finally {
      client.removeEventHandler(handler, undefined);
      if (this.loginAbort === ac) this.loginAbort = null;
    }
  }

  async _passwordStep({ onPassword, onPasswordError, signal }) {
    const client = this._requireClient();
    await client.signInWithPassword(this._apiCreds(), {
      password: async (hint) => {
        if (signal?.aborted) throw abortError();
        const pw = await onPassword(hint || '');
        if (!pw) throw abortError();
        return pw;
      },
      onError: async (err) => {
        if (signal?.aborted || /USER_CANCELED/.test(rawMessage(err))) return true;
        onPasswordError?.(err);
        return false; // pede a senha de novo
      },
    });
    await this._afterLogin();
  }

  // ── Login por telefone ────────────────────────────────────────────────────

  async sendPhoneCode(phone) {
    await this.connect();
    const client = this._requireClient();
    const clean = String(phone).replace(/[^\d+]/g, '');
    const r = await client.sendCode(this._apiCreds(), clean);
    this.phoneLogin = { phone: clean, phoneCodeHash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signInWithCode(code, { onPassword, onPasswordError }) {
    const { Api } = lib();
    const client = this._requireClient();
    if (!this.phoneLogin) throw userError('Peça o código primeiro.', 'NO_CODE');
    try {
      await client.invoke(new Api.auth.SignIn({
        phoneNumber: this.phoneLogin.phone,
        phoneCodeHash: this.phoneLogin.phoneCodeHash,
        phoneCode: String(code).replace(/\D/g, ''),
      }));
      await this._afterLogin();
    } catch (err) {
      if (!rawMessage(err).includes('SESSION_PASSWORD_NEEDED')) throw err;
      const ac = new AbortController();
      this.loginAbort = ac;
      await this._passwordStep({ onPassword, onPasswordError, signal: ac.signal });
    }
    this.phoneLogin = null;
    return this.status.user;
  }

  async logout() {
    const { Api } = lib();
    try { if (this.client) await this.client.invoke(new Api.auth.LogOut()); } catch { /* já saiu */ }
    this.saveSession('');
    await this._dropClient();
    this.channelInfo = null;
    this._set({ state: 'logged-out', user: null, error: null });
  }

  // ── Canal ────────────────────────────────────────────────────────────────

  /** Canais e grupos da conta (para escolher o canal do catálogo). */
  async listChannels({ fresh = true } = {}) {
    const { Api } = lib();
    const dialogs = await this._dialogs({ fresh });
    return dialogs
      .filter((d) => d.entity instanceof Api.Channel)
      .map((d) => this._describeChannel(d.entity))
      .sort((a, b) => Number(b.isBroadcast) - Number(a.isBroadcast) || a.title.localeCompare(b.title, 'pt-BR'));
  }

  /**
   * As conversas da conta. Abrir o acervo, a estante e as estantes de amigos em seguida usa uma
   * leitura só (cada uma é uma ida ao Telegram, e ele limita quantas se faz).
   */
  async _dialogs({ fresh = false } = {}) {
    const client = this._requireClient();
    const root = this.parent || this;
    const c = root.dialogCache;
    if (!fresh && c && c.client === client && Date.now() - c.at < DIALOGS_TTL_MS) return c.list;
    const list = client.getDialogs({ limit: 500 });
    root.dialogCache = { client, at: Date.now(), list };
    try { return await list; } catch (err) { if (root.dialogCache?.list === list) root.dialogCache = null; throw err; }
  }

  _describeChannel(ch) {
    return {
      id: String(ch.id),
      title: ch.title || 'Sem nome',
      isBroadcast: !!ch.broadcast,
      isCreator: !!ch.creator,
      isAdmin: !!(ch.creator || ch.adminRights),
      canPost: !!(ch.creator || ch.adminRights?.postMessages || (!ch.broadcast && !ch.defaultBannedRights?.sendMedia)),
      isPrivate: !ch.username,
    };
  }

  /** Abre o canal pelo id. A "chave de acesso" é de cada conta, então é sempre buscada aqui. */
  async useChannel(channelId) {
    const { Api } = lib();
    const client = this._requireClient();
    if (this.parent && this.channelClient !== client) this.channel = null;
    if (this.channel && String(this.channel.id) === String(channelId)) return this.channelInfo;
    this.channel = null;
    this.messageCache.clear();
    const find = (dialogs) => dialogs.find((x) => x.entity instanceof Api.Channel && String(x.entity.id) === String(channelId));
    // Não está na lista lida há pouco: pode ter entrado agora (um convite aceito), então lê de novo
    const d = find(await this._dialogs()) || find(await this._dialogs({ fresh: true }));
    if (!d) throw userError('O canal não foi encontrado nesta conta. Confira se a conta participa do canal (e se o convite foi aceito).', 'CHANNEL_NOT_FOUND');
    this.channel = d.entity;
    this.channelClient = client;
    this.channelInfo = this._describeChannel(d.entity);
    return this.channelInfo;
  }

  _requireChannel() {
    // Outro canal com a mesma conexão: se a conexão foi refeita, o canal precisa ser aberto de novo
    if (this.parent && this.channelClient !== this.client) this.channel = null;
    if (!this.channel) throw userError('Nenhum canal escolhido. Escolha o canal em Configurações.', 'NO_CHANNEL');
    return this.channel;
  }

  /**
   * Outro canal com a mesma conexão e a mesma conta (ex.: a estante pessoal de quem lê, ao lado
   * do canal do acervo). Devolve um serviço igual a este, que só não divide o canal aberto e
   * as mensagens guardadas; login, conexão e limites continuam sendo os deste.
   * (O Telegram de mentira recebe aqui o nome da pasta do canal; este não precisa de nada.)
   */
  secondary() {
    const view = Object.create(this);
    view.parent = this;
    view.channel = null;
    view.channelInfo = null;
    view.channelClient = null;
    view.messageCache = new Map();
    view.pendingGets = null;
    return view;
  }

  /** Cria um canal privado nesta conta e o abre. Devolve os dados dele (como useChannel). */
  async createChannel(title, about = '') {
    const { Api } = lib();
    const client = this._requireClient();
    const r = await client.invoke(new Api.channels.CreateChannel({ title: String(title).slice(0, 120), about: String(about).slice(0, 250), broadcast: true }));
    const ch = (r.chats || []).find((c) => c instanceof Api.Channel);
    if (!ch) throw userError('O Telegram não devolveu o canal criado. Tente de novo.', 'CHANNEL_NOT_CREATED');
    this.messageCache.clear();
    this.channel = ch;
    this.channelClient = client;
    this.channelInfo = this._describeChannel(ch);
    (this.parent || this).dialogCache = null;
    return this.channelInfo;
  }

  // ── Compartilhar um canal por convite (a estante pessoal, shelf.js e friend-shelves.js) ──

  /** A descrição do canal aberto. */
  async channelAbout() {
    const { Api } = lib();
    const full = await this._requireClient().invoke(new Api.channels.GetFullChannel({ channel: this._requireChannel() }));
    return String(full.fullChat?.about || '');
  }

  /** Troca a descrição do canal aberto (só quem administra). */
  async setChannelAbout(about) {
    const { Api } = lib();
    try { await this._requireClient().invoke(new Api.messages.EditChatAbout({ peer: this._requireChannel(), about: String(about).slice(0, 250) })); } catch (err) {
      if (!/CHAT_ABOUT_NOT_MODIFIED/.test(rawMessage(err))) throw err;
    }
  }

  /**
   * O link de convite do canal aberto, criado por este app (o mesmo de antes, enquanto valer;
   * senão cria um). Só quem administra o canal.
   * @param {string} label  o nome do link na lista de convites do canal (é por ele que o app o reconhece)
   */
  async shareLink(label = 'Alexandria') {
    const { Api } = lib();
    const client = this._requireClient();
    const channel = this._requireChannel();
    const old = await client.invoke(new Api.messages.GetExportedChatInvites({ peer: channel, adminId: new Api.InputUserSelf(), limit: 50 })).catch(() => null);
    const kept = (old?.invites || []).find((i) => i.link && !i.revoked && i.title === label && !i.expireDate && !i.usageLimit && !i.requestNeeded);
    if (kept) return kept.link;
    const made = await client.invoke(new Api.messages.ExportChatInvite({ peer: channel, title: label }));
    if (!made?.link) throw userError('O Telegram não devolveu o link de convite. Tente de novo.', 'NO_INVITE');
    return made.link;
  }

  /** Cancela um link de convite do canal aberto: ninguém mais entra por ele (quem já entrou continua). */
  async revokeShareLink(link) {
    const { Api } = lib();
    try { await this._requireClient().invoke(new Api.messages.EditExportedChatInvite({ peer: this._requireChannel(), link: String(link), revoked: true })); } catch (err) {
      if (!/INVITE_HASH_EXPIRED|INVITE_REVOKED_MISSING|CHAT_INVITE_PERMANENT/.test(rawMessage(err))) throw err;
    }
  }

  /** Quem participa do canal aberto, fora esta conta. → [{ id, name, username }] (só quem administra vê) */
  async channelMembers() {
    const client = this._requireClient();
    const users = await client.getParticipants(this._requireChannel(), { limit: 200 });
    this.memberEntities = new Map();
    const out = [];
    for (const u of users || []) {
      if (!u || u.self || u.deleted || u.bot) continue;
      this.memberEntities.set(String(u.id), u);
      out.push({ id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || 'Conta do Telegram', username: u.username || '' });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  /** Tira uma pessoa do canal aberto; ela não volta a entrar pelo convite. */
  async removeChannelMember(userId) {
    const { Api } = lib();
    const client = this._requireClient();
    const channel = this._requireChannel();
    if (!this.memberEntities?.has(String(userId))) await this.channelMembers();
    const user = this.memberEntities.get(String(userId));
    if (!user) return; // já não participa
    await client.invoke(new Api.channels.EditBanned({ channel, participant: user, bannedRights: new Api.ChatBannedRights({ untilDate: 0, viewMessages: true }) }));
    this.memberEntities.delete(String(userId));
  }

  /**
   * O que há por trás de um link de convite, sem entrar.
   * → { title, about, isBroadcast, joined, isCreator, id } (id só quando a conta já participa)
   */
  async checkInvite(link) {
    const { Api } = lib();
    const client = this._requireClient();
    const hash = inviteHash(link);
    if (!hash) throw userError('Isto não parece um link de convite do Telegram. Ele começa com https://t.me/+', 'BAD_INVITE');
    let r;
    try { r = await client.invoke(new Api.messages.CheckChatInvite({ hash })); } catch (err) { throw inviteError(err); }
    if (r.chat) {
      const ch = r.chat;
      const joined = r instanceof Api.ChatInviteAlready && !ch.left;
      return { title: ch.title || '', about: '', isBroadcast: ch instanceof Api.Channel && !!ch.broadcast, joined, isCreator: !!ch.creator, id: joined ? String(ch.id) : null };
    }
    return { title: r.title || '', about: r.about || '', isBroadcast: !!(r.channel && r.broadcast), joined: false, isCreator: false, id: null, needsApproval: !!r.requestNeeded };
  }

  /** Entra no canal do convite. → os dados do canal (como useChannel). Num "outro canal" (secondary), já o deixa aberto. */
  async joinInvite(link) {
    const { Api } = lib();
    const client = this._requireClient();
    const hash = inviteHash(link);
    if (!hash) throw userError('Isto não parece um link de convite do Telegram. Ele começa com https://t.me/+', 'BAD_INVITE');
    (this.parent || this).dialogCache = null;
    let ch = null;
    try {
      const r = await client.invoke(new Api.messages.ImportChatInvite({ hash }));
      ch = (r.chats || []).find((c) => c instanceof Api.Channel) || null;
    } catch (err) {
      if (!/USER_ALREADY_PARTICIPANT/.test(rawMessage(err))) throw inviteError(err);
    }
    if (!ch) {
      // Já participava (ou o Telegram não devolveu o canal): o próprio convite diz qual é
      const r = await client.invoke(new Api.messages.CheckChatInvite({ hash })).catch(() => null);
      ch = r?.chat instanceof Api.Channel ? r.chat : null;
    }
    if (!ch) throw userError('O Telegram não devolveu o canal do convite. Tente de novo.', 'NO_CHANNEL');
    // Chamado num "outro canal" (secondary): ele já fica aberto, sem procurar de novo nas conversas
    if (this.parent) { this.messageCache.clear(); this.channel = ch; this.channelClient = client; this.channelInfo = this._describeChannel(ch); }
    return this._describeChannel(ch);
  }

  /** Sai do canal aberto (um canal em que a conta só participa). */
  async leaveChannel() {
    const { Api } = lib();
    const client = this._requireClient();
    const channel = this._requireChannel();
    try { await client.invoke(new Api.channels.LeaveChannel({ channel })); } catch (err) {
      if (!/USER_NOT_PARTICIPANT|CHANNEL_PRIVATE/.test(rawMessage(err))) throw err;
    }
    this.channel = null;
    this.channelInfo = null;
    this.messageCache.clear();
    (this.parent || this).dialogCache = null;
  }

  async getMessage(id, { fresh = false } = {}) {
    id = Number(id);
    const cached = this.messageCache.get(id);
    if (!fresh && cached && Date.now() - cached.at < MESSAGE_TTL_MS) return cached.msg;
    const msg = await this._getMessageBatched(id);
    if (!msg || msg.className === 'MessageEmpty') {
      this.messageCache.delete(id);
      throw userError('A mensagem não existe mais no canal (pode ter sido apagada).', 'MESSAGE_NOT_FOUND');
    }
    this.messageCache.set(id, { msg, at: Date.now() });
    return msg;
  }

  /**
   * Junta os pedidos que chegam quase juntos (ex.: as capas de uma tela inteira) numa só
   * chamada ao Telegram, de até 100 mensagens, em vez de uma ida e volta por capa.
   */
  _getMessageBatched(id) {
    const client = this._requireClient();
    const channel = this._requireChannel();
    if (!this.pendingGets) {
      const batch = { waiters: new Map() };
      this.pendingGets = batch;
      setTimeout(async () => {
        if (this.pendingGets === batch) this.pendingGets = null;
        const ids = [...batch.waiters.keys()];
        for (let i = 0; i < ids.length; i += 100) {
          const part = ids.slice(i, i + 100);
          try {
            const msgs = await client.getMessages(channel, { ids: part });
            part.forEach((x, k) => batch.waiters.get(x).forEach(({ resolve }) => resolve(msgs[k] || null)));
          } catch (err) {
            this._noteFlood(err);
            part.forEach((x) => batch.waiters.get(x).forEach(({ reject }) => reject(err)));
          }
        }
      }, 15);
    }
    const batch = this.pendingGets;
    return new Promise((resolve, reject) => {
      if (!batch.waiters.has(id)) batch.waiters.set(id, []);
      batch.waiters.get(id).push({ resolve, reject });
    });
  }

  // ── Download (streaming) ─────────────────────────────────────────────────

  /** Fonte de um arquivo para o servidor local e os downloads: tamanho, tipo e leitor de pedaços. */
  async fileSource(messageId) {
    const id = Number(messageId);
    const msg = await this.getMessage(id);
    const doc = msg.media?.document;
    if (!doc) throw userError('Esta mensagem não tem um arquivo.', 'NOT_FILE');
    return {
      size: Number(doc.size),
      mimeType: doc.mimeType || 'application/octet-stream',
      fetchChunk: (offset, limit) => this.fetchChunk(id, offset, limit),
    };
  }

  /** Um pedaço do arquivo de uma mensagem. Trata referência expirada, troca de servidor e pausas. */
  async fetchChunk(messageId, offset, limit = CHUNK) {
    const { Api, utils, errors } = lib();
    const client = this._requireClient();
    for (let attempt = 0; attempt < 4; attempt++) {
      const msg = await this.getMessage(messageId, { fresh: attempt > 0 });
      const info = utils.getFileInfo(msg.media);
      let sender = await client.getSender(info.dcId);
      try {
        const req = new Api.upload.GetFile({ location: info.location, offset: require('big-integer')(offset), limit, precise: false });
        let r;
        try {
          r = await client.invokeWithSender(req, sender);
        } catch (err) {
          if (err instanceof errors.FileMigrateError) {
            sender = await client.getSender(err.newDc);
            r = await client.invokeWithSender(req, sender);
          } else throw err;
        }
        if (r instanceof Api.upload.FileCdnRedirect) throw userError('Este arquivo está num servidor CDN do Telegram, ainda não suportado.', 'CDN');
        return Buffer.from(r.bytes);
      } catch (err) {
        const raw = rawMessage(err);
        const wait = floodWaitSeconds(err);
        if (/FILE_REFERENCE_(EXPIRED|INVALID)/.test(raw)) continue; // busca a mensagem de novo
        if (wait && wait <= 60) { await sleep(wait * 1000); continue; }
        if (/TIMEOUT|Not connected|disconnected/i.test(raw) && attempt < 3) { await sleep(800 * (attempt + 1)); continue; }
        throw err;
      }
    }
    throw userError('O Telegram não entregou o arquivo depois de várias tentativas.', 'DOWNLOAD_FAILED');
  }

  /** Baixa o arquivo inteiro de uma mensagem (arquivos pequenos). */
  async downloadFile(messageId) { return this._download(messageId, false); }

  /**
   * Baixa uma imagem (capa). De uma foto vem a versão de 800 px que o Telegram já guarda
   * (bem menor que a original e de sobra para as capas na tela); de um documento, ele inteiro.
   */
  async downloadImage(messageId) {
    if (this._floodPaused()) throw this._pauseError();
    await this._imageSlot();
    try {
      // A pausa pode ter começado enquanto esta capa esperava a vez
      if (this._floodPaused()) throw this._pauseError();
      return await this._download(messageId, true);
    } catch (err) {
      throw this._noteFlood(err) ? this._pauseError() : err;
    } finally {
      this._releaseImageSlot();
    }
  }

  /**
   * Pausas de até 30 s a biblioteca já espera sozinha (floodSleepThreshold). Uma mais longa chega
   * como erro: guarda até quando ela vale, para as capas não insistirem enquanto isso (insistir
   * durante a pausa pode fazer o Telegram aumentá-la).
   */
  _noteFlood(err) {
    const wait = floodWaitSeconds(err);
    if (!wait) return false;
    this.floodUntil = Math.max(this.floodUntil, Date.now() + wait * 1000);
    return true;
  }

  _floodPaused() { return Date.now() < this.floodUntil; }

  _pauseError() { return userError('O Telegram pediu uma pausa; as capas voltam a carregar depois dela.', 'FLOOD_PAUSE'); }

  _imageSlot() {
    if (this.imageSlots.free > 0) { this.imageSlots.free--; return Promise.resolve(); }
    return new Promise((resolve) => this.imageSlots.waiting.push(resolve));
  }

  _releaseImageSlot() {
    const next = this.imageSlots.waiting.shift();
    if (next) next(); else this.imageSlots.free++;
  }

  async _download(messageId, coverSize) {
    const client = this._requireClient();
    const get = async (fresh) => {
      const msg = await this.getMessage(Number(messageId), { fresh });
      const small = coverSize && (msg.media?.photo?.sizes || []).some((s) => s.type === COVER_SIZE);
      return client.downloadMedia(msg, small ? { thumb: COVER_SIZE } : {});
    };
    try {
      return await get(false);
    } catch (err) {
      if (!/FILE_REFERENCE/.test(rawMessage(err))) throw err;
      return get(true);
    }
  }

  // ── Catálogo ─────────────────────────────────────────────────────────────

  /**
   * O arquivo que este canal guarda. Num canal aberto com secondary() pode ser outro que não o
   * catálogo (docName): o progresso de leitura e os favoritos (account-sync.js) são lidos e
   * gravados do mesmo jeito. Com secondDoc, é o segundo arquivo do canal: não toma a fixação do primeiro.
   */
  _docName() { return this.docName || CATALOG_FILENAME; }

  _isCatalogMessage(msg) {
    return !!msg?.media?.document && fileNameOf(msg.media.document) === this._docName();
  }

  /**
   * A marca do arquivo que está na mensagem: a data da edição mais o número do arquivo, que o
   * Telegram troca a cada gravação. Só a data não basta para quem grava com frequência (o
   * progresso de leitura): ela tem precisão de segundos, e duas gravações no mesmo segundo
   * pareceriam uma só.
   */
  _docStampOf(msg) {
    return this._isCatalogMessage(msg) ? `${msg.editDate || msg.date}:${msg.media.document.id}` : null;
  }

  /** A marca do arquivo da mensagem agora (para saber se outro aparelho gravou, sem baixar). */
  async docStamp(messageId) {
    return this._docStampOf(await this.getMessage(messageId, { fresh: true }));
  }

  /** Acha a mensagem do catálogo: primeiro a fixada; se não for ela, procura nos documentos do canal. */
  async findCatalogMessage() {
    const { Api } = lib();
    const client = this._requireClient();
    const channel = this._requireChannel();
    try {
      const full = await client.invoke(new Api.channels.GetFullChannel({ channel }));
      const pinned = full.fullChat.pinnedMsgId;
      if (pinned) {
        const msg = await this.getMessage(pinned, { fresh: true }).catch(() => null);
        if (this._isCatalogMessage(msg)) return msg;
      }
    } catch { /* segue para a busca */ }
    // Sem a fixação, procura entre os documentos do mais novo para o mais antigo. Num canal
    // grande (cada legenda também é documento) o catálogo pode estar bem para trás.
    for await (const m of client.iterMessages(channel, { limit: 5000, filter: new Api.InputMessagesFilterDocument() })) {
      if (this._isCatalogMessage(m)) return m;
    }
    return null;
  }

  /** { data (Buffer), messageId, editDate } ou null se o canal ainda não tem catálogo. */
  async readCatalog() {
    const client = this._requireClient();
    const msg = await this.findCatalogMessage();
    if (!msg) return null;
    this.messageCache.set(msg.id, { msg, at: Date.now() });
    const buf = await client.downloadMedia(msg, {});
    return { data: Buffer.from(buf), messageId: msg.id, editDate: msg.editDate || msg.date, stamp: this._docStampOf(msg) };
  }

  /** Data de edição da mensagem do catálogo (para o Player saber se mudou, sem baixar). */
  async catalogStamp(messageId) {
    const msg = await this.getMessage(messageId, { fresh: true });
    if (!this._isCatalogMessage(msg)) return null;
    return msg.editDate || msg.date;
  }

  // ── Escrita (só no Admin) ────────────────────────────────────────────────

  /**
   * Publica o catálogo. Tenta substituir o arquivo na mesma mensagem (mantém o número e a
   * fixação); se não der, envia uma nova, fixa sem notificar e apaga a anterior.
   */
  async writeCatalog(data, caption, previousMessageId) {
    const { CustomFile } = lib();
    const client = this._requireClient();
    const channel = this._requireChannel();
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const file = () => new CustomFile(this._docName(), buf.length, '', buf);
    this.lastDocStamp = null; // a marca do que acabou de ser gravado (null: o Telegram não a devolveu)
    if (previousMessageId) {
      try {
        const edited = await client.editMessage(channel, { message: Number(previousMessageId), text: caption, file: file(), forceDocument: true });
        this.lastDocStamp = this._docStampOf(edited);
        this.messageCache.delete(Number(previousMessageId));
        return Number(previousMessageId);
      } catch (err) {
        if (/CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|FLOOD_WAIT/.test(rawMessage(err))) throw err;
        // mensagem apagada ou edição recusada: segue enviando uma nova
      }
    }
    const msg = await client.sendFile(channel, { file: file(), caption, forceDocument: true, silent: true });
    this.lastDocStamp = this._docStampOf(msg);
    if (!this.secondDoc) await this._pinQuietly(msg.id);
    if (previousMessageId && Number(previousMessageId) !== msg.id) await this.deleteMessages([Number(previousMessageId)]).catch(() => {});
    return msg.id;
  }

  async _pinQuietly(messageId) {
    const { Api } = lib();
    const client = this._requireClient();
    try {
      const r = await client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this._requireChannel(), id: messageId, silent: true }));
      // No canal, fixar cria uma mensagem de serviço ("fixou uma mensagem"): apaga para não poluir
      const service = (r?.updates || [])
        .map((u) => u.message)
        .filter((m) => m && m.className === 'MessageService')
        .map((m) => m.id);
      if (service.length) await this.deleteMessages(service).catch(() => {});
    } catch { /* sem fixar, a busca por documento ainda encontra o catálogo */ }
  }

  /**
   * Envia um arquivo do computador como documento (PDF, EPUB, CBZ…), com progresso e a
   * capa como miniatura (thumbPath: JPEG de até 320 px). Devolve { messageId, size, mimeType, name }.
   */
  async sendFile(filePath, { caption, fileName, mimeType, thumbPath, onProgress, signal }) {
    const { CustomFile } = lib();
    const client = this._requireClient();
    const channel = this._requireChannel();
    const progressCallback = (fraction) => onProgress?.({ fraction: Math.min(1, Number(fraction) || 0) });
    if (signal) {
      if (signal.aborted) throw abortError();
      signal.addEventListener('abort', () => { progressCallback.isCanceled = true; }, { once: true });
    }
    const size = require('fs').statSync(filePath).size;
    const name = fileName || require('path').basename(filePath);
    const msg = await client.sendFile(channel, {
      file: new CustomFile(name, size, filePath),
      caption,
      thumb: thumbPath || undefined,
      forceDocument: true,
      workers: 4,
      silent: true,
      progressCallback,
    });
    if (signal?.aborted) { await this.deleteMessages([msg.id]).catch(() => {}); throw abortError(); }
    const doc = msg.media?.document;
    return { messageId: msg.id, size: Number(doc?.size || size), mimeType: doc?.mimeType || mimeType || 'application/octet-stream', name };
  }

  /** Envia uma imagem (capa) como foto. */
  async sendPhoto(fileOrBuffer, caption) {
    const { CustomFile } = lib();
    const client = this._requireClient();
    const file = Buffer.isBuffer(fileOrBuffer) ? new CustomFile('capa.jpg', fileOrBuffer.length, '', fileOrBuffer) : fileOrBuffer;
    const msg = await client.sendFile(this._requireChannel(), { file, caption, silent: true, forceDocument: false });
    return { messageId: msg.id };
  }

  /** Envia um arquivo como documento (ex.: legenda .vtt). */
  async sendDocument(buffer, fileName, caption) {
    const { CustomFile } = lib();
    const client = this._requireClient();
    const msg = await client.sendFile(this._requireChannel(), { file: new CustomFile(fileName, buffer.length, '', buffer), caption, forceDocument: true, silent: true });
    return { messageId: msg.id };
  }

  async editCaption(messageId, caption) {
    const client = this._requireClient();
    try { await client.editMessage(this._requireChannel(), { message: Number(messageId), text: caption }); } catch (err) {
      if (!/MESSAGE_NOT_MODIFIED/.test(rawMessage(err))) throw err;
    }
  }

  async deleteMessages(ids) {
    if (!ids.length) return;
    const client = this._requireClient();
    await client.deleteMessages(this._requireChannel(), ids.map(Number), { revoke: true });
    ids.forEach((id) => this.messageCache.delete(Number(id)));
  }

  // ── Pedidos de quem lê (requests.js) ─────────────────────────────────────
  // Quem lê manda um texto no privado de quem administra; o @usuário de quem recebe fica numa
  // nota (mensagem de texto com uma tag) no canal, que todos os participantes conseguem ler.

  /** A nota mais recente do canal com a tag → { messageId, text } ou null. */
  async findChannelNote(tag) {
    const client = this._requireClient();
    const msgs = await client.getMessages(this._requireChannel(), { search: String(tag), limit: 5 });
    const m = (msgs || []).find((x) => x && x.className === 'Message' && String(x.message || '').includes(tag));
    return m ? { messageId: m.id, text: m.message || '' } : null;
  }

  /** Grava a nota no canal (edita a que já existe, se for desta conta; senão manda outra). */
  async saveChannelNote(text, messageId = null) {
    const client = this._requireClient();
    const channel = this._requireChannel();
    if (messageId) {
      try { await client.editMessage(channel, { message: Number(messageId), text: String(text), linkPreview: false }); return { messageId: Number(messageId) }; } catch (err) {
        if (/MESSAGE_NOT_MODIFIED/.test(rawMessage(err))) return { messageId: Number(messageId) };
        // apagada ou de outra conta: manda uma nova
      }
    }
    const msg = await client.sendMessage(channel, { message: String(text), linkPreview: false, silent: true });
    return { messageId: msg.id };
  }

  async _userEntity(username) {
    const client = this._requireClient();
    const u = String(username || '').replace(/^@/, '').trim();
    if (!u) throw userError('Ninguém está configurado para receber os pedidos.', 'NO_RECIPIENT');
    return client.getEntity(u);
  }

  /** Manda um texto no privado de @username (quem lê → quem administra). Devolve { messageId }. */
  async sendPrivateMessage(username, text) {
    const client = this._requireClient();
    const entity = await this._userEntity(username);
    const msg = await client.sendMessage(entity, { message: String(text), linkPreview: false });
    return { messageId: msg.id };
  }

  /** Apaga (para os dois lados) uma mensagem que este app mandou no privado. */
  async deletePrivateMessage(username, messageId) {
    const client = this._requireClient();
    const entity = await this._userEntity(username);
    await client.deleteMessages(entity, [Number(messageId)], { revoke: true });
  }

  /**
   * Apaga, para os dois lados da conversa, mensagens de conversas privadas desta conta (os
   * pedidos que o Admin exclui). Numa conversa privada o número da mensagem já é único na conta,
   * então não é preciso dizer de qual conversa ela é. messages: [{ messageId }]
   */
  async deleteRequestMessages(messages) {
    const { Api } = lib();
    const client = this._requireClient();
    const ids = [...new Set((messages || []).map((m) => Number(m.messageId)).filter(Boolean))];
    for (let i = 0; i < ids.length; i += 100) {
      await client.invoke(new Api.messages.DeleteMessages({ id: ids.slice(i, i + 100), revoke: true }));
    }
  }

  /**
   * Quais destas mensagens que este app mandou no privado de @username ainda existem (as que
   * sumiram foram excluídas por quem administra). → Set de números de mensagem
   */
  async privateMessagesExist(username, ids) {
    const client = this._requireClient();
    const entity = await this._userEntity(username);
    const wanted = [...new Set((ids || []).map(Number).filter(Boolean))];
    const out = new Set();
    for (let i = 0; i < wanted.length; i += 100) {
      const part = wanted.slice(i, i + 100);
      const msgs = await client.getMessages(entity, { ids: part });
      part.forEach((id, k) => { if (msgs[k] && msgs[k].className === 'Message') out.add(id); });
    }
    return out;
  }

  /**
   * Mensagens com a tag em todas as conversas privadas desta conta (os pedidos chegam no
   * privado de quem administra). Mais novas primeiro.
   * → [{ messageId, chatId, date (ms), text, from: { id, name, username } }]
   */
  async searchRequests(tag, { limit = 500 } = {}) {
    const { Api } = lib();
    const client = this._requireClient();
    const out = [];
    const users = new Map();
    let offsetRate = 0;
    let offsetId = 0;
    let offsetPeer = new Api.InputPeerEmpty();
    for (let page = 0; page < 10 && out.length < limit; page++) {
      const r = await client.invoke(new Api.messages.SearchGlobal({ q: tag, filter: new Api.InputMessagesFilterEmpty(), minDate: 0, maxDate: 0, offsetRate, offsetPeer, offsetId, limit: 100 }));
      for (const u of r.users || []) users.set(String(u.id), u);
      const msgs = (r.messages || []).filter((m) => m.className === 'Message');
      for (const m of msgs) {
        if (!(m.peerId instanceof Api.PeerUser)) continue; // grupos e canais não contam
        const peer = String(m.peerId.userId);
        const u = users.get(peer);
        const from = m.out
          ? { id: String(this.status.user?.id || 'me'), name: this.status.user?.name || 'Você', username: this.status.user?.username || '' }
          : { id: peer, name: [u?.firstName, u?.lastName].filter(Boolean).join(' ') || u?.username || `Usuário ${peer}`, username: u?.username || '' };
        out.push({ messageId: m.id, chatId: peer, date: Number(m.date) * 1000, text: m.message || '', from });
      }
      // messages.Messages = veio tudo; MessagesSlice com nextRate = há mais páginas
      if (!msgs.length || !(r instanceof Api.messages.MessagesSlice) || r.nextRate == null) break;
      const last = msgs[msgs.length - 1];
      offsetRate = r.nextRate;
      offsetId = last.id;
      try { offsetPeer = await client.getInputEntity(last.peerId); } catch { break; }
    }
    return out.sort((a, b) => b.date - a.date);
  }

  // ── Fontes do Telegram (Admin): arquivos de outros canais e grupos da conta ──────────────
  // Só leitura: nada é postado, nenhuma conversa é marcada como lida e a conta não entra nem
  // sai de lugar nenhum. Cada conversa é chamada por uma chave: "c<número>" (canal ou
  // supergrupo) ou "g<número>" (grupo comum).

  /** As pastas de conversas da conta (as que a pessoa cria no Telegram). → [{ id, title, chats }] */
  async listFolders() {
    const { Api } = lib();
    const client = this._requireClient();
    const r = await client.invoke(new Api.messages.GetDialogFilters());
    const list = Array.isArray(r) ? r : r?.filters || [];
    return list.filter((f) => f && f.id != null && (f.includePeers || f.pinnedPeers)).map((f) => ({
      id: Number(f.id),
      title: String(typeof f.title === 'string' ? f.title : f.title?.text || '').trim() || `Pasta ${f.id}`,
      chats: this._folderPeers(f).length,
    }));
  }

  /** Os canais e grupos postos à mão numa pasta (pessoas e bots ficam de fora). */
  _folderPeers(f) {
    const { Api } = lib();
    const seen = new Set();
    return [...(f.pinnedPeers || []), ...(f.includePeers || [])].filter((p) => {
      const key = p instanceof Api.InputPeerChannel ? `c${p.channelId}` : p instanceof Api.InputPeerChat ? `g${p.chatId}` : null;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      p._key = key;
      return true;
    });
  }

  /**
   * As conversas de uma pasta, com o que dá para saber de cada uma.
   * → [{ key, title, kind: 'channel' | 'group', username, protected, gone, reason }]
   * gone: a conta não alcança mais a conversa (apagada, banida, saiu). Lança NO_FOLDER se a
   * pasta não existe mais.
   */
  async folderChats(folderId) {
    const { Api } = lib();
    const client = this._requireClient();
    const r = await client.invoke(new Api.messages.GetDialogFilters());
    const f = (Array.isArray(r) ? r : r?.filters || []).find((x) => Number(x?.id) === Number(folderId));
    if (!f) throw userError('Esta pasta não existe mais no Telegram.', 'NO_FOLDER');
    this.chatEntities = this.chatEntities || new Map();
    const out = [];
    for (const p of this._folderPeers(f)) {
      const key = p._key;
      try {
        const e = await client.getEntity(p);
        const forbidden = e instanceof Api.ChannelForbidden || e instanceof Api.ChatForbidden;
        const gone = forbidden || !!e.left || !!e.kicked || !!e.deactivated;
        if (!gone) this.chatEntities.set(key, e); else this.chatEntities.delete(key);
        out.push({ key, title: e.title || key, kind: e instanceof Api.Channel && e.broadcast ? 'channel' : 'group', username: e.username || '', protected: !!e.noforwards, gone, reason: gone ? (forbidden ? 'sem acesso' : e.left ? 'você saiu' : 'encerrada') : '' });
      } catch (err) {
        if (floodWaitSeconds(err)) throw err;
        this.chatEntities.delete(key);
        out.push({ key, title: '', kind: 'channel', username: '', protected: false, gone: true, reason: rawMessage(err).slice(0, 80) });
      }
    }
    return out;
  }

  _chatEntity(key) {
    const e = this.chatEntities?.get(String(key));
    if (!e) throw userError('Esta fonte não está mais acessível.', 'SOURCE_GONE');
    return e;
  }

  /**
   * Mensagens com arquivo de uma conversa, das mais novas para as mais antigas.
   * offsetId: só as anteriores a esta; minId: só as posteriores a esta.
   * → { items: [{ id, name, size, mime, caption, date (ms) }], lowest, end, count, total }
   * count: mensagens com arquivo nesta página; total: quantas a conversa tem ao todo (para a barra de progresso).
   */
  async chatDocuments(key, { offsetId = 0, minId = 0, limit = 100 } = {}) {
    const { Api } = lib();
    const client = this._requireClient();
    const msgs = await client.getMessages(this._chatEntity(key), { filter: Api.InputMessagesFilterDocument, limit, offsetId, minId });
    const items = [];
    let lowest = 0;
    for (const m of msgs || []) {
      if (!m || m.className !== 'Message') continue;
      lowest = lowest ? Math.min(lowest, m.id) : m.id;
      const doc = m.media?.document;
      if (!doc) continue;
      const attr = (doc.attributes || []).find((a) => a.className === 'DocumentAttributeFilename');
      if (!attr?.fileName) continue;
      items.push({ id: m.id, name: String(attr.fileName), size: Number(doc.size) || 0, mime: doc.mimeType || '', caption: String(m.message || '').slice(0, 600), date: Number(m.date) * 1000 });
    }
    return { items, lowest, end: !msgs || msgs.length < limit, count: (msgs || []).length, total: Number.isFinite(Number(msgs?.total)) ? Number(msgs.total) : null };
  }

  /** Quais destas mensagens ainda existem (e ainda têm arquivo). → Set */
  async chatMessagesExist(key, ids) {
    const client = this._requireClient();
    const wanted = [...new Set((ids || []).map(Number).filter(Boolean))];
    const out = new Set();
    for (let i = 0; i < wanted.length; i += 100) {
      const part = wanted.slice(i, i + 100);
      const msgs = await client.getMessages(this._chatEntity(key), { ids: part });
      part.forEach((id, k) => { if (msgs[k] && msgs[k].className === 'Message' && msgs[k].media?.document) out.add(id); });
    }
    return out;
  }

  /**
   * A capa de um arquivo de outra conversa, como imagem pequena (Buffer) ou null:
   *  1. a miniatura que o próprio Telegram gerou para o arquivo (comum em PDF);
   *  2. senão, a foto postada antes dele — o costume de muitos canais é mandar a capa e, em
   *     seguida, o arquivo; ou um álbum de capas e, em seguida, os arquivos na mesma ordem (aí vale
   *     a foto da mesma posição: ver cover-guess.js). Só vale foto de quem postou o arquivo, até
   *     15 minutos antes.
   */
  async chatCover(key, messageId) {
    const client = this._requireClient();
    const id = Number(messageId);
    const ids = [id, ...Array.from({ length: LOOK_BACK }, (_, k) => id - 1 - k)].filter((n) => n > 0);
    const msgs = await client.getMessages(this._chatEntity(key), { ids });
    const at = (n) => { const m = msgs[ids.indexOf(n)]; return m && m.className === 'Message' ? m : null; };
    const doc = at(id);
    if (!doc?.media?.document) return null;
    const pickThumb = (sizes) => (sizes || []).filter((s) => ['PhotoSize', 'PhotoSizeProgressive'].includes(s.className) && (s.w || 0) >= 80).sort((a, b) => Math.abs((a.w || 0) - 320) - Math.abs((b.w || 0) - 320))[0];
    const own = pickThumb(doc.media.document.thumbs);
    if (own) { try { const buf = await client.downloadMedia(doc, { thumb: own }); if (buf?.length) return Buffer.from(buf); } catch (err) { if (floodWaitSeconds(err)) throw err; } }
    const who = (m) => String(m.fromId?.userId || m.fromId?.channelId || m.peerId?.channelId || '');
    const before = ids.slice(1).map((n) => at(n));
    const kind = (m) => (!m ? null : m.media?.document ? 'doc' : m.media?.photo && who(m) === who(doc) && Math.abs(Number(doc.date) - Number(m.date)) <= 15 * 60 && pickThumb(m.media.photo.sizes) ? 'photo' : null);
    const pos = coverPhotoAt(before.map(kind));
    if (pos < 0) return null;
    const m = before[pos];
    const buf = await client.downloadMedia(m, { thumb: pickThumb(m.media.photo.sizes) });
    return buf?.length ? Buffer.from(buf) : null;
  }

  /** O arquivo de uma mensagem de outra conversa: tamanho, nome e leitor de pedaços. */
  async chatFileSource(key, messageId) {
    const { Api, utils, errors } = lib();
    const client = this._requireClient();
    const id = Number(messageId);
    const load = async () => {
      const [m] = await client.getMessages(this._chatEntity(key), { ids: [id] });
      if (!m || m.className !== 'Message' || !m.media?.document) throw userError('Este arquivo não está mais na fonte (a mensagem foi apagada).', 'NOT_FOUND');
      return m;
    };
    let msg = await load();
    const doc = msg.media.document;
    const attr = (doc.attributes || []).find((a) => a.className === 'DocumentAttributeFilename');
    const fetchChunk = async (offset, limit = CHUNK) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) msg = await load();
        const info = utils.getFileInfo(msg.media);
        let sender = await client.getSender(info.dcId);
        try {
          const req = new Api.upload.GetFile({ location: info.location, offset: require('big-integer')(offset), limit, precise: false });
          let r;
          try { r = await client.invokeWithSender(req, sender); } catch (err) {
            if (!(err instanceof errors.FileMigrateError)) throw err;
            sender = await client.getSender(err.newDc);
            r = await client.invokeWithSender(req, sender);
          }
          if (r instanceof Api.upload.FileCdnRedirect) throw userError('Este arquivo está num servidor CDN do Telegram, ainda não suportado.', 'CDN');
          return Buffer.from(r.bytes);
        } catch (err) {
          const raw = rawMessage(err);
          const wait = floodWaitSeconds(err);
          if (/FILE_REFERENCE_(EXPIRED|INVALID)/.test(raw)) continue;
          // O Telegram pediu uma pausa: quem lê as fontes em segundo plano (capas, medidas) fica sabendo e para
          if (wait) this.emit('flood-wait', wait);
          if (wait && wait <= 60) { await sleep(wait * 1000); continue; }
          if (/TIMEOUT|Not connected|disconnected/i.test(raw) && attempt < 3) { await sleep(800 * (attempt + 1)); continue; }
          throw err;
        }
      }
      throw userError('O Telegram não entregou o arquivo depois de várias tentativas.', 'DOWNLOAD_FAILED');
    };
    return { size: Number(doc.size) || 0, name: attr?.fileName || `arquivo-${id}`, mimeType: doc.mimeType || 'application/octet-stream', fetchChunk };
  }
}

module.exports = { TelegramService, CATALOG_FILENAME, inviteHash };
