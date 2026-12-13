// Os sites (indexadores) e o semeio: quem é o site de um download, qual é a sua meta de dias e
// quanto falta para ela. Veio do Pergamus (mesmas regras, mesmas palavras).
//
// A meta é sua: 7 dias por site, ajustável em Configurações → Downloads. O Amigos Share pede 7 dias
// de semeio (dito pelo Luis em 26/11/2026); a definição do CapybaraBR no Prowlarr também fala em
// 7 dias. Nada é excluído sozinho: os dias só alimentam a contagem e o aviso antes de excluir.
'use strict';

const DEFAULT_GOAL_DAYS = 7;
const MAX_GOAL_DAYS = 365;

const SITES = {
  capybarabr: { name: 'CapybaraBR', match: /capybara/, facts: [['Ratio da conta', 'mínimo 1,0']], asksSeeders: true },
  bjshare: { name: 'BJ-Share', match: /bjshare/, facts: [['Free', 'a partir de 4 GB'], ['Ratio da conta', 'mínimo 1,0']], asksSeeders: false },
  amigosshare: { name: 'Amigos Share', match: /amigosshare/, facts: [['Regra do site', 'semear por 7 dias']], asksSeeders: false },
};

/** O tracker diz que o torrent não existe mais ("Torrent não registrado!", "Unregistered torrent"). */
const GONE = /unregistered|not registered|n[ãa]o (est[áa] )?registrado|torrent not (found|exist)|torrent n[ãa]o (foi )?(encontrado|existe)|torrent (was )?(deleted|removed)|torrent (foi )?(apagado|removido|exclu[íi]do)|trumped/i;

const slug = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\(api\)/g, '').replace(/[^a-z0-9]+/g, '');

/** Código do site pelo nome do indexador ("CapybaraBR (API)") ou pelo endereço do tracker. '' se não der. */
function siteKey(...names) {
  for (const n of names) {
    const s = slug(n);
    if (!s) continue;
    const known = Object.keys(SITES).find((k) => SITES[k].match.test(s));
    if (known) return known;
  }
  return slug(names[0]).slice(0, 40);
}

const siteName = (key, fallback = '') => SITES[key]?.name || fallback || '';

/** { site: dias } → só inteiros de 0 (sem meta) a 365. */
function normalizeGoals(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, days] of Object.entries(v).slice(0, 50)) {
    const key = slug(k).slice(0, 40);
    const n = Number(days);
    if (!key) continue;
    if (!Number.isInteger(n) || n < 0 || n > MAX_GOAL_DAYS) throw new Error(`Use uma meta entre 0 e ${MAX_GOAL_DAYS} dias (0 = sem meta).`);
    out[key] = n;
  }
  return out;
}

const goalDays = (key, goals = {}) => (Number.isInteger(goals?.[key]) ? goals[key] : DEFAULT_GOAL_DAYS);

/**
 * Como está o semeio de um download terminado.
 * others: quantas outras pessoas estão enviando (null = o tracker não informou).
 */
function seedInfo(item, goals) {
  const key = siteKey(item.indexer, item.tracker);
  const days = goalDays(key, goals);
  const goalSec = days * 86400;
  const sec = Math.max(0, Math.floor(item.seedingSec || 0));
  const leftSec = Math.max(0, goalSec - sec);
  return {
    site: key, siteName: siteName(key, item.indexer), goalDays: days, goalSec, sec, leftSec, reached: leftSec === 0,
    percent: goalSec ? Math.min(100, (sec / goalSec) * 100) : 100,
    running: !!item.seeding, others: Number.isFinite(item.others) ? item.others : null,
    // false: o download contou no seu ratio, e o que você enviou devolve. null: não se sabe (torrent que voltou para a lista)
    free: item.guid ? !!item.freeleech : null, uploaded: item.uploaded || 0,
    asksSeeders: !!SITES[key]?.asksSeeders,
    gone: GONE.test(item.error || ''),
    noTimeRule: !!SITES[key]?.noTimeRule, // o site diz com todas as letras que não pune por tempo
  };
}

/** Para as Configurações: cada site com livros, a meta e o que o site diz. */
function siteList(indexerNames, goals) {
  const keys = new Map(Object.keys(SITES).map((k) => [k, SITES[k].name]));
  for (const n of indexerNames || []) { const k = siteKey(n); if (k && !keys.has(k)) keys.set(k, n); }
  return [...keys].map(([key, name]) => ({ key, name, days: goalDays(key, goals), facts: SITES[key]?.facts || [] }));
}

module.exports = { SITES, GONE, DEFAULT_GOAL_DAYS, MAX_GOAL_DAYS, siteKey, siteName, normalizeGoals, goalDays, seedInfo, siteList };
