// O Node embutido no APK (nodejs-mobile) vem sem o suporte a idiomas: não existe "Intl", a
// ordenação não entende acentos nem números ("pág 10" viria antes de "pág 2"), os números saem
// sem o ponto de milhar e a vírgula, e String.normalize não faz nada.
//
// Aqui fica só o que a parte principal do Alexandria usa, em português do Brasil:
//   Intl.Collator e localeCompare   ordenação sem ligar para acento e maiúsculas, com números em ordem natural
//   Number.toLocaleString           "1.234,5"
//   Date.toLocale*String            "13/12/2026, 09:28"
//   String.normalize('NFD')         separa a letra do acento (para tirar os acentos numa busca)
//
// As telas não precisam disto: rodam no WebView, que tem o suporte completo.
'use strict';

// acento → letras que o levam | as mesmas letras sem ele
const MARKS = [
  ['\u0300', 'àèìòùÀÈÌÒÙ', 'aeiouAEIOU'],
  ['\u0301', 'áéíóúýÁÉÍÓÚÝ', 'aeiouyAEIOUY'],
  ['\u0302', 'âêîôûÂÊÎÔÛ', 'aeiouAEIOU'],
  ['\u0303', 'ãõñÃÕÑ', 'aonAON'],
  ['\u0308', 'äëïöüÿÄËÏÖÜ', 'aeiouyAEIOU'],
  ['\u030a', 'åÅ', 'aA'],
  ['\u0327', 'çÇ', 'cC'],
];
const DECOMPOSED = new Map();
for (const [mark, withMark, plain] of MARKS) [...withMark].forEach((c, i) => DECOMPOSED.set(c, plain[i] + mark));
const ACCENTED = /[\u00c0-\u00ff]/g;

/** "é" → "e" + acento (só as letras acentuadas do português e vizinhas). */
function decompose(text) { return String(text).replace(ACCENTED, (c) => DECOMPOSED.get(c) || c); }

/** Sem acentos e em minúsculas: a base da ordenação. */
function fold(text) { return decompose(text).replace(/[\u0300-\u036f]/g, '').toLowerCase(); }

const CHUNKS = /(\d+)|(\D+)/g;
/** Compara trecho a trecho: os de números pelo valor, os de texto pela ordem das letras. */
function naturalCompare(a, b) {
  const x = a.match(CHUNKS) || [];
  const y = b.match(CHUNKS) || [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const nx = /^\d/.test(x[i]);
    const ny = /^\d/.test(y[i]);
    if (nx && ny) {
      const p = x[i].replace(/^0+(?=\d)/, '');
      const q = y[i].replace(/^0+(?=\d)/, '');
      if (p.length !== q.length) return p.length < q.length ? -1 : 1;
      if (p !== q) return p < q ? -1 : 1;
    } else if (x[i] !== y[i]) {
      if (nx !== ny) return nx ? -1 : 1; // números antes de letras
      return x[i] < y[i] ? -1 : 1;
    }
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

class Collator {
  constructor(_locales, options = {}) {
    this.numeric = !!options.numeric;
    // "base": acento e maiúscula não contam; senão, só desempatam
    this.base = options.sensitivity === 'base';
    this.compare = this.compare.bind(this);
  }

  compare(a, b) {
    const s = String(a);
    const t = String(b);
    const x = fold(s);
    const y = fold(t);
    const r = this.numeric ? naturalCompare(x, y) : x < y ? -1 : x > y ? 1 : 0;
    if (r || this.base) return r;
    return s < t ? -1 : s > t ? 1 : 0;
  }

  resolvedOptions() { return { locale: 'pt-BR', numeric: this.numeric, sensitivity: this.base ? 'base' : 'variant' }; }
}

/** 1234.5 → "1.234,5" (pt-BR). */
function formatNumber(value, options = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(n);
  const min = Math.max(0, Math.min(20, options.minimumFractionDigits ?? 0));
  const max = Math.max(min, Math.min(20, options.maximumFractionDigits ?? Math.max(min, 3)));
  let [int, frac = ''] = Math.abs(n).toFixed(max).split('.');
  frac = frac.replace(/0+$/, '').padEnd(min, '0');
  int = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const zero = !Number(int.replace(/\./g, '')) && !Number(frac);
  return `${n < 0 && !zero ? '-' : ''}${int}${frac ? `,${frac}` : ''}`;
}

const two = (n) => String(n).padStart(2, '0');
const dateText = (d) => `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}`;
const timeText = (d, seconds) => `${two(d.getHours())}:${two(d.getMinutes())}${seconds ? `:${two(d.getSeconds())}` : ''}`;

/** Instala no Node o que falta. Chamado só quando não existe "Intl" (ou em teste, com force). */
function install({ force = false } = {}) {
  if (typeof Intl !== 'undefined' && !force) return false;
  globalThis.Intl = { Collator };
  // eslint-disable-next-line no-extend-native
  String.prototype.localeCompare = function localeCompare(that, locales, options) { return new Collator(locales, options).compare(String(this), String(that)); };
  // eslint-disable-next-line no-extend-native
  String.prototype.normalize = function normalize(form) { return form === 'NFD' || form === 'NFKD' ? decompose(this) : String(this); };
  // eslint-disable-next-line no-extend-native
  Number.prototype.toLocaleString = function toLocaleString(_locales, options) { return formatNumber(this, options); };
  // eslint-disable-next-line no-extend-native
  Date.prototype.toLocaleDateString = function toLocaleDateString() { return dateText(this); };
  // eslint-disable-next-line no-extend-native
  Date.prototype.toLocaleTimeString = function toLocaleTimeString(_locales, options) { return timeText(this, options?.timeStyle !== 'short'); };
  // eslint-disable-next-line no-extend-native
  Date.prototype.toLocaleString = function toLocaleString(_locales, options) { return `${dateText(this)}, ${timeText(this, options?.timeStyle !== 'short')}`; };
  return true;
}

module.exports = { install, Collator, formatNumber, decompose, fold, naturalCompare };
