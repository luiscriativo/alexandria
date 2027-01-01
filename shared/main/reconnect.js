// A conexão com o Telegram que se refaz sozinha, igual no leitor de desktop, no Admin e no
// Android: quem abre o app sem internet não precisa fechar e abrir de novo quando ela volta.
//
// Sem conexão, tenta de novo logo e depois mais espaçado. Quando a internet volta (as telas
// avisam) ou a janela volta para a frente, tenta na hora em vez de esperar a próxima tentativa.
'use strict';

const RETRY_STEPS_MS = [5000, 10000, 20000]; // espera antes da 1ª, da 2ª e das demais novas tentativas
const OPEN_PATIENCE_MS = 20000; // abrir o canal: passou disso sem resposta, voltar para a janela tenta de novo

class Reconnector {
  /**
   * @param {object} o
   * @param {object} o.telegram                 o TelegramService (ou o de demonstração)
   * @param {() => Promise<void>} o.afterReady  com a conta pronta: abre o canal salvo (se falhar, conta como falha de conexão)
   * @param {() => boolean} o.settled           true quando não falta nada: conta pronta e, se há canal escolhido, ele aberto
   * @param {() => void} [o.onFail]             uma tentativa falhou: hora de avisar as telas
   * @param {number[]} [o.steps]                esperas entre as tentativas, em ms
   * @param {number} [o.openPatienceMs]         quanto esperar o canal abrir antes de considerar a tentativa parada
   */
  constructor({ telegram, afterReady, settled, onFail, steps = RETRY_STEPS_MS, openPatienceMs = OPEN_PATIENCE_MS }) {
    this.telegram = telegram;
    this.afterReady = afterReady;
    this.settled = settled;
    this.onFail = onFail;
    this.steps = steps;
    this.openPatienceMs = openPatienceMs;
    this.timer = null;
    this.fails = 0;
    this.running = null;  // a tentativa em andamento (várias chamadas juntas esperam a mesma)
    this.run = 0;         // a tentativa que vale: uma que foi trocada por outra não marca mais nada
    this.openingAt = 0;   // desde quando a tentativa em andamento espera o canal abrir
  }

  /** Conecta e abre o canal. Se falhar, marca a próxima tentativa. Devolve se conectou. */
  ensure() { return this.running || this._start(); }

  _start() {
    const p = this._attempt().finally(() => { if (this.running === p) this.running = null; });
    this.running = p;
    return p;
  }

  async _attempt() {
    const run = ++this.run;
    clearTimeout(this.timer);
    this.openingAt = 0;
    try {
      const st = await this.telegram.connect();
      if (st.state === 'ready') { this.openingAt = Date.now(); await this.afterReady(); }
      if (run === this.run) this.fails = 0;
      return true;
    } catch {
      this.onFail?.();
      // Trocada por outra (a rede voltou, ou esta ficou parada): é a outra que marca a próxima
      if (run !== this.run) return false;
      clearTimeout(this.timer);
      const wait = this.steps[Math.min(this.fails, this.steps.length - 1)];
      this.fails++;
      this.timer = setTimeout(() => this.ensure(), wait);
      return false;
    }
  }

  /**
   * O app voltou para a frente ou (online) a internet acabou de voltar. Devolve true quando está
   * tudo no lugar e não há o que refazer. Sem conexão, ou sem o canal aberto, tenta agora; se a
   * internet voltou, a tentativa em andamento (presa na rede que não existia) é largada.
   */
  wake({ online = false } = {}) {
    if (this.settled()) return true;
    const state = this.telegram.status.state;
    if (state === 'no-credentials' || state === 'logged-out') return false; // falta a pessoa entrar: não é falta de rede
    if (online) this.telegram.abandonConnect?.();
    else {
      // Já há uma tentativa andando (conectando, ou abrindo o canal há pouco): não começa outra por cima
      const stuck = this.openingAt && Date.now() - this.openingAt >= this.openPatienceMs;
      if (this.telegram.connecting || (this.running && !stuck)) return false;
    }
    this.fails = 0;
    this._start().catch(() => {});
    return false;
  }

  stop() { clearTimeout(this.timer); }
}

module.exports = { Reconnector, RETRY_STEPS_MS };
