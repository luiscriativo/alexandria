// Tema antes de a página aparecer (sem piscar): o escolhido neste navegador ou o do sistema.
// Arquivo à parte porque a página não aceita scripts escritos dentro do HTML.
(function () {
  'use strict';
  var KEY = 'alexandria-tema';
  function resolve(pref) {
    if (pref === 'light' || pref === 'dark') return pref;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function read() { try { return localStorage.getItem(KEY) || 'system'; } catch (e) { return 'system'; } }
  function apply(pref) { document.documentElement.dataset.theme = resolve(pref); }
  apply(read());
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onChange = function () { if (read() === 'system') apply('system'); };
    if (mq.addEventListener) mq.addEventListener('change', onChange); else if (mq.addListener) mq.addListener(onChange);
  }
  window.alexandriaTheme = {
    get: read,
    set: function (pref) { try { localStorage.setItem(KEY, pref); } catch (e) { /* navegação privada: vale só nesta aba */ } apply(pref); },
  };
})();
