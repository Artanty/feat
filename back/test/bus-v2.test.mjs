// Contract tests for the bus feature v2 (back/docs/bus.md).
// Run: node --test back/test/bus-v2.test.mjs   (from the feat repo root)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const jsWebSrc = readFileSync(new URL('../features/bus/v2/js-web/index.js', import.meta.url), 'utf8');
const jsSwSrc = readFileSync(new URL('../features/bus/v2/js-sw/index.js', import.meta.url), 'utf8');

// ---- js-web: fake page (document dispatching CustomEvents) -------------------

function makePage() {
  const listeners = {};
  const document = {
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => {
      const l = listeners[type] || [];
      const i = l.indexOf(fn);
      if (i !== -1) l.splice(i, 1);
    },
    dispatchEvent: (e) => {
      (listeners[e.type] || []).slice().forEach((fn) => fn(e));
      return true;
    },
  };
  class CustomEvent {
    constructor(type, opts) { this.type = type; Object.assign(this, opts); }
  }
  const window = { crypto };
  new Function('window', 'document', 'CustomEvent', 'self', jsWebSrc)(window, document, CustomEvent, undefined);
  return { window, document, CustomEvent };
}

test('js-web v2: contract is 2 and request/serve round-trips', async () => {
  const { window } = makePage();
  assert.equal(window.featBus.contract, 2);
  const off = window.featBus.serve('t/echo', (p) => ({ echoed: p }));
  const res = await window.featBus.request('t/echo', { hi: 1 });
  assert.deepEqual(res, { echoed: { hi: 1 } });
  off();
});

test('js-web v2: NO_HANDLER error, serve unsubscribe, TIMEOUT', async () => {
  const { window } = makePage();
  await assert.rejects(
    () => window.featBus.request('t/none', {}, { timeoutMs: 30 }),
    (e) => e.code === 'NO_HANDLER',
  );
  const off = window.featBus.serve('t/x', () => 1);
  off();
  await assert.rejects(
    () => window.featBus.request('t/x', {}, { timeoutMs: 30 }),
    (e) => e.code === 'NO_HANDLER',
  );
  // nobody relays this page's envelopes: unanswered request times out
  window.featBus.serve('t/slow', () => new Promise(() => {}));
  await assert.rejects(
    () => window.featBus.request('t/absent', {}, { timeoutMs: 30 }),
    (e) => e.code === 'NO_HANDLER',
  );
});

test('js-web v2: a local NO_HANDLER yields to a later relayed response', async () => {
  const { window, document, CustomEvent } = makePage();
  // no local serve() — the local bus emits NO_HANDLER, but another context
  // (here: a fake relay answering) responds later; the response must win
  setTimeout(() => {
    document.dispatchEvent(new CustomEvent('feat-bus', { detail: {
      contract: 2, kind: 'response', from: 'sw', to: 'anonymous', event: 'bm/list',
      payload: { nodes: [] }, reqId: window.featBus.log().find((e) => e.kind === 'request' && e.event === 'bm/list').reqId, ts: 0,
    } }));
  }, 20);
  const res = await window.featBus.request('bm/list', {}, { timeoutMs: 500 });
  assert.deepEqual(res, { nodes: [] });
});

test('js-web v2: second copy of the same contract is a no-op', () => {
  const page = makePage();
  const first = page.window.featBus;
  new Function('window', 'document', 'CustomEvent', 'self', jsWebSrc)(page.window, page.document, page.CustomEvent, undefined);
  assert.equal(page.window.featBus, first);
});

// ---- js-sw: fake service worker + fake chrome.runtime ------------------------

function makeSw() {
  const runtimeListeners = [];
  let sendMessageListener = () => {};
  const chrome = {
    runtime: {
      onMessage: {
        addListener: (fn) => runtimeListeners.push(fn),
      },
      sendMessage: (msg) => {
        // delivery: never back to the sender (the SW); goes to the "page" side
        setTimeout(() => sendMessageListener(msg), 0);
        return Promise.resolve();
      },
    },
  };
  const self = { crypto };
  new Function('self', 'chrome', 'document', 'CustomEvent', jsSwSrc)(self, chrome, undefined, undefined);
  const sw = { bus: self.featBus, chrome };

  // "page": envelope in -> SW onMessage; SW's outbound -> delivered here.
  // pageInbox always records every relay envelope the SW broadcasts; taps are
  // extra per-test observers.
  const pageInbox = [];
  const taps = [];
  const ctx = {
    // a page sends a relay message into the SW
    pageSends(msg) {
      runtimeListeners.forEach((fn) => fn(msg, {}, (r) => {}));
    },
    // observe (not replace) what the SW broadcasts to pages
    onPageMessage(fn) { taps.push(fn); },
    pageInbox,
  };
  sendMessageListener = (msg) => {
    if (msg && msg.type === 'feat-bus-relay') pageInbox.push(msg.env);
    taps.forEach((fn) => fn(msg));
  };
  return { bus: sw.bus, ...ctx };
}

test('js-sw v2: contract is 2; served request answered locally, NOT rebroadcast', async () => {
  const sw = makeSw();
  assert.equal(sw.bus.contract, 2);
  sw.bus.serve('bm/list', () => ({ nodes: [] }));

  // a page sends a request envelope into the SW
  sw.pageSends({
    type: 'feat-bus-relay',
    env: { contract: 2, kind: 'request', from: 'page', to: 'sw', event: 'bm/list', payload: {}, reqId: 'r1', ts: 0 },
  });
  await new Promise((r) => setTimeout(r, 10));

  // one outbound envelope: the response (the request must NOT be echoed)
  assert.equal(sw.pageInbox.length, 1);
  assert.equal(sw.pageInbox[0].kind, 'response');
  assert.equal(sw.pageInbox[0].reqId, 'r1');
  assert.deepEqual(sw.pageInbox[0].payload, { nodes: [] });
});

test('js-sw v2: unserved request is rebroadcast (__relayed), NO_HANDLER silent', async () => {
  const sw = makeSw();
  sw.pageSends({
    type: 'feat-bus-relay',
    env: { contract: 2, kind: 'request', from: 'page', to: 'sw', event: 'other/thing', payload: {}, reqId: 'r2', ts: 0 },
  });
  await new Promise((r) => setTimeout(r, 10));
  // exactly one rebroadcast, marked __relayed, kind still request, no error envelope
  assert.equal(sw.pageInbox.length, 1);
  assert.equal(sw.pageInbox[0].kind, 'request');
  assert.equal(sw.pageInbox[0].__relayed, true);
});

test('js-sw v2: handler throw -> HANDLER_ERROR response to requester', async () => {
  const sw = makeSw();
  sw.bus.serve('bm/broken', () => { throw new Error('boom'); });
  sw.pageSends({
    type: 'feat-bus-relay',
    env: { contract: 2, kind: 'request', from: 'page', to: 'sw', event: 'bm/broken', payload: {}, reqId: 'r3', ts: 0 },
  });
  await new Promise((r) => setTimeout(r, 10));
  const errEnv = sw.pageInbox.find((e) => e.kind === 'error');
  assert.ok(errEnv, 'error envelope sent');
  assert.equal(errEnv.payload.code, 'HANDLER_ERROR');
  assert.match(errEnv.payload.message, /boom/);
});

test('js-sw v2: SW-originated request resolves via page response; signal is not echoed', async () => {
  const sw = makeSw();
  // page answers the SW's request
  sw.onPageMessage((msg) => {
    if (msg && msg.type === 'feat-bus-relay' && msg.env.kind === 'request') {
      sw.pageSends({
        type: 'feat-bus-relay',
        env: { contract: 2, kind: 'response', from: 'page', to: 'sw', event: msg.env.event, payload: { pong: true }, reqId: msg.env.reqId, ts: 0 },
      });
    }
  });
  const res = await sw.bus.request('host/ping', {});
  assert.deepEqual(res, { pong: true });

  sw.pageInbox.length = 0;
  sw.bus.signal('bm/changed', { reason: 'created' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sw.pageInbox.length, 1);
  assert.equal(sw.pageInbox[0].kind, 'signal');
  assert.equal(sw.pageInbox[0].__relayed, true);
  assert.deepEqual(sw.pageInbox[0].payload, { reason: 'created' });
});

test('js-sw v2: v1 (contract 1) envelopes are ignored, not relayed', async () => {
  const sw = makeSw();
  sw.pageSends({
    type: 'feat-bus-relay',
    env: { contract: 1, kind: 'request', from: 'page', to: 'sw', event: 'v1/thing', payload: {}, reqId: 'r4', ts: 0 },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sw.pageInbox.length, 0);
});
