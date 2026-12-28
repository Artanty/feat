// wake-up v5 js-web contract tests — pin the v5.1 anti-stranding rules found live on
// plist.twc1.net (HAR 2026-12-28): an in-flight wake must ALWAYS settle its waiters.
//   1. element disconnected mid-wake → the wake still completes and resolves (the
//      http-gate's bus request must never dangle until its 200s timeout).
//   2. an unreadable noy reply body → the wake FAILS (rejects), it does not hang.
// Minimal DOM shim, same eval-the-bundle style as auth-v2/http-gate web tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ---- DOM shim -----------------------------------------------------------------------------

class FakeShadow {
  constructor() { this.innerHTML = ''; }
}
class FakeElement {
  constructor() {
    this.shadowRoot = null;
    this.__attrs = new Map();
  }
  attachShadow() { this.shadowRoot = new FakeShadow(); return this.shadowRoot; }
  hasAttribute(name) { return this.__attrs.has(name); }
  getAttribute(name) { return this.__attrs.get(name) ?? null; }
  setAttribute(name, v) { this.__attrs.set(name, String(v)); }
  dispatchEvent() { return true; }
}
class FakeCustomEvent {
  constructor(type, opts) { this.type = type; this.detail = (opts && opts.detail) || {}; }
}

const registered = {};
globalThis.window = globalThis; // the bundle reads window.featBus / writes nothing global
globalThis.HTMLElement = FakeElement;
globalThis.CustomEvent = FakeCustomEvent;
globalThis.customElements = {
  define: (name, cls) => { registered[name] = cls; },
  get: (name) => registered[name],
};
// serveBus binds at once (no interval polling in tests)
let servedHandler = null;
globalThis.featBus = { serve: (event, handler) => { servedHandler = handler; return () => {}; } };

eval(readFileSync(new URL('../features/wake-up/v5/js-web/index.js', import.meta.url), 'utf8'));
const WakeServer = registered['wake-server'];

function newElement() {
  const el = new WakeServer();
  el.setAttribute('manual', ''); // Shell's app-init shape: dormant until a bus request
  el.connectedCallback();
  return el;
}

function noyResponse(body) {
  return { ok: true, status: 200, json: () => Promise.resolve(body) };
}

// ---- tests ---------------------------------------------------------------------------------

test('v5.1: disconnect mid-wake does not strand the waiters — the wake still resolves', async () => {
  let releaseNoy;
  globalThis.fetch = () => new Promise((resolve) => { releaseNoy = () => resolve(noyResponse(
    { request: 'completed', wake: { awake: true, attempts: 1, elapsedMs: 940, strategy: 'snapdeploy' } },
  )); });

  const el = newElement();
  const waiters = [el.onWakeRequest({
    target: 'https://back.example/healthz', mode: 'noy', proxy: 'https://noy.example',
  })];
  assert.equal(el.__state, 'waking');

  el.disconnectedCallback(); // the host unmounts the slot mid-episode (the live bug)
  releaseNoy(); // ...and the noy reply lands afterwards

  const settled = await Promise.all(waiters);
  assert.equal(settled[0].awake, true);
  assert.equal(settled[0].strategy, 'snapdeploy');
});

test('v5.1: an unreadable noy body FAILS the waiters instead of hanging them', async () => {
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('bad body')) });

  const el = newElement();
  const p = el.onWakeRequest({
    target: 'https://back.example/healthz', mode: 'noy', proxy: 'https://noy.example',
  });
  await assert.rejects(p, /noy failed/);
  assert.equal(el.__state, 'error');
});

test('regression keep: a completed wake before disconnect settles normally', async () => {
  globalThis.fetch = () => Promise.resolve(noyResponse(
    { request: 'completed', wake: { awake: true, attempts: 1, elapsedMs: 5, strategy: 'snapdeploy' } },
  ));
  const el = newElement();
  const p = el.onWakeRequest({
    target: 'https://back.example/healthz', mode: 'noy', proxy: 'https://noy.example',
  });
  const result = await p;
  assert.equal(result.awake, true);
  el.disconnectedCallback(); // after the episode: plain stop, nothing dangling
});
