// lazyFill: uma lista que saiu da página não pode continuar presa na memória pelo observador.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { pathToFileURL } = require('url');
const path = require('path');

class FakeNode {
  constructor() { this.children = []; this.parent = null; this.style = {}; this.dataset = {}; this.className = ''; }
  get isConnected() { return this.parent ? this.parent.isConnected : false; }
  addEventListener() {}
  setAttribute() {}
  closest() { return null; }
  replaceChildren(...nodes) { this.children.forEach((c) => { c.parent = null; }); this.children = []; this.append(...nodes); }
  append(...nodes) { nodes.forEach((n) => { n.parent = this; this.children.push(n); }); }
  before(...nodes) {
    const list = this.parent.children;
    nodes.forEach((n) => { n.parent = this.parent; });
    list.splice(list.indexOf(this), 0, ...nodes);
  }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
}

class FakeObserver {
  static live = new Set();
  constructor(cb) { this.cb = cb; FakeObserver.live.add(this); }
  observe() {}
  unobserve() {}
  disconnect() { FakeObserver.live.delete(this); }
}

test('lazyFill', async (t) => {
  const page = new FakeNode();
  Object.defineProperty(page, 'isConnected', { value: true });
  const frames = [];
  const flush = () => frames.splice(0).forEach((f) => f());
  Object.assign(globalThis, {
    Node: FakeNode,
    document: { createElement: () => new FakeNode(), createTextNode: () => new FakeNode(), addEventListener() {} },
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: (f) => frames.push(f),
  });
  t.after(() => { for (const k of ['Node', 'document', 'IntersectionObserver', 'requestAnimationFrame']) delete globalThis[k]; });
  const { lazyFill } = await import(pathToFileURL(path.join(__dirname, '..', 'renderer', 'ui.js')).href);
  const rows = Array.from({ length: 161 }, (_, i) => i);
  const row = () => new FakeNode();
  const show = () => { const list = lazyFill(new FakeNode(), rows, row); page.replaceChildren(list); flush(); return list; };

  await t.test('redesenhar com um container novo não acumula observadores', () => {
    for (let i = 0; i < 500; i++) show();
    assert.strictEqual(FakeObserver.live.size, 1);
  });

  await t.test('a lista que continua na página segue crescendo', () => {
    const list = show();
    lazyFill(new FakeNode(), rows, row); // outra lista desenhada, ainda fora da página
    flush();
    const [io] = FakeObserver.live;
    io.cb([{ isIntersecting: true }]);
    assert.strictEqual(list.children.length, 120 + 1); // 2 lotes + a marca do fim da lista
  });

  await t.test('terminou de desenhar: libera o observador', () => {
    page.replaceChildren();
    show();
    const [io] = FakeObserver.live;
    io.cb([{ isIntersecting: true }]);
    io.cb([{ isIntersecting: true }]);
    assert.strictEqual(FakeObserver.live.size, 0);
  });
});
