// auth v2 contract tests — pin spec/auth.md (v2 section) against the shipped v2 bundle.
// js-node half: re-pin the v1 identity/helpers from the v2 copy (behavior identical).
// js-web half: eval the SHIPPED features copy with a minimal DOM shim (no browser here) —
// same eval-the-bundle style as http-gate/wake-up tests, plus just enough element plumbing
// to drive the two custom elements: localStorage, shadow innerHTML strings, document events.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import {
  shortHash, tokenFilePath, createAuthMiddleware, createSaveTempHandlers, attachAuth,
} from '../features/auth/v2/js-node/auth.js';

// ---- js-node (v2 = v1 behavior; identity re-pinned from the v2 copy) -------------------

test('shortHash identity is unchanged in the v2 copy', () => {
  const expected = createHash('md5').update('token-1').digest('hex').substring(0, 16);
  assert.equal(shortHash('token-1'), expected);
});

test('tokenFilePath shape is unchanged in the v2 copy', () => {
  const p = tokenFilePath('/tmp/s', 'http://localhost:4222', 'tok');
  assert.ok(p.includes('http%3A%2F%2Flocalhost%3A4222'));
  assert.ok(p.endsWith(`${shortHash('tok')}.json`));
});

test('attachAuth mounts middleware + ingest routes (v2 copy)', () => {
  const mounted = { uses: [], posts: [] };
  const app = { use: (mw) => mounted.uses.push(mw), post: (p, h) => mounted.posts.push([p, h]) };
  attachAuth(app, { storage_dir: '/tmp/feat-auth-v2' });
  assert.equal(mounted.uses.length, 1);
  assert.deepEqual(mounted.posts.map(([p]) => p).sort(), ['/save-temp/check', '/save-temp/save']);
});

// ---- js-web: DOM shim ------------------------------------------------------------------

const LS = new Map();
const elements = {};        // customElements registry (our define captures the class)
const docListeners = [];   // document.addEventListener records

class FakeCustomEvent {
  constructor(type, opts) { this.type = type; this.detail = (opts && opts.detail) || {}; }
}
class FakeNode {
  constructor() {
    this.listeners = {};
    this.parentNode = null;
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const l = this.listeners[type] || [];
    const i = l.indexOf(fn);
    if (i !== -1) l.splice(i, 1);
  }
  dispatchEvent(ev) {
    (this.listeners[ev.type] || []).slice().forEach((fn) => fn(ev));
    return true;
  }
}
class FakeShadowRoot {
  constructor() {
    this.html = '';
    this.handlers = {};
  }
  set innerHTML(v) { this.html = v; }
  get innerHTML() { return this.html; }
  querySelector(sel) {
    // record the click binding target; the auth elements only ever bind 'click'
    // (via addEventListener) and read '.value' (never present in these renders)
    const target = { sel, listeners: {} };
    target.addEventListener = (t, fn) => { this.handlers[sel] = fn; };
    return target;
  }
}
class FakeHTMLElement extends FakeNode {
  attachShadow() { this.shadowRoot = new FakeShadowRoot(); return this.shadowRoot; }
  getAttribute(name) { return this.attrs && this.attrs[name] !== undefined ? this.attrs[name] : null; }
  dispatchEvent(ev) {
    // bubbling CustomEvents reach document listeners (that is how AuthUser follows the login)
    (this.listeners[ev.type] || []).slice().forEach((fn) => fn(ev));
    (FakeHTMLElement.doc.listeners[ev.type] || []).slice().forEach((fn) => fn(ev));
    return true;
  }
}
FakeHTMLElement.doc = new FakeNode();

const busServes = []; // {event, handler} in registration order (first wins, like featBus)
const fakeBus = {
  serve(event, handler) { busServes.push({ event, handler }); return () => {}; },
};

globalThis.localStorage = {
  getItem: (k) => (LS.has(k) ? LS.get(k) : null),
  setItem: (k, v) => LS.set(k, String(v)),
  removeItem: (k) => LS.delete(k),
};
globalThis.CustomEvent = FakeCustomEvent;
globalThis.HTMLElement = FakeHTMLElement;
globalThis.document = {
  addEventListener: (type, fn) => docListeners.push({ type, fn }),
  removeEventListener: (type, fn) => {
    const i = docListeners.findIndex((d) => d.type === type && d.fn === fn);
    if (i !== -1) docListeners.splice(i, 1);
  },
  dispatchEvent: (ev) => {
    docListeners.filter((d) => d.type === ev.type).forEach((d) => d.fn(ev));
    return true;
  },
};
globalThis.customElements = {
  get: (name) => elements[name],
  define: (name, cls) => { elements[name] = cls; },
};
// the bundles address window.* — in node the global object IS the window
globalThis.window = globalThis;

const bundle = readFileSync(
  new URL('../features/auth/v2/js-web/index.js', import.meta.url),
  'utf8',
);
(0, eval)(bundle);

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  LS.clear();
  busServes.length = 0;
  docListeners.length = 0;
  globalThis.featBus = fakeBus;
});

function loginEl(attrs = {}) {
  const el = new elements['auth-login']();
  el.attrs = { 'au-back-url': 'http://au', ...attrs };
  el.connectedCallback();
  return el;
}

function userEl(attrs = {}) {
  const el = new elements['auth-user']();
  el.attrs = attrs;
  el.connectedCallback();
  return el;
}

// ---- <auth-login> v2: v1 behavior + the new auth.signout serve ------------------------

test('auth.session serve reads the localStorage session (null when signed out)', () => {
  const el = loginEl();
  const session = busServes.find((s) => s.event === 'auth.session').handler();
  assert.equal(session, null);
  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('userName', 'artyom');
  assert.deepEqual(busServes.find((s) => s.event === 'auth.session').handler(), {
    accessToken: 'tok-1', userName: 'artyom',
  });
  el.disconnectedCallback();
});

test('auth.signout serve: clears storage, fires auth-signed-out (login element)', () => {
  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('refreshToken', 'rt-1');
  localStorage.setItem('userName', 'artyom');
  const el = loginEl();
  const fired = [];
  el.addEventListener('auth-signed-out', (e) => fired.push(e));
  const res = busServes.find((s) => s.event === 'auth.signout').handler({});
  assert.deepEqual(res, { signedOut: true });
  assert.equal(localStorage.getItem('accessToken'), null);
  assert.equal(localStorage.getItem('refreshToken'), null);
  assert.equal(localStorage.getItem('userName'), null);
  assert.equal(fired.length, 1);
});

test('signed-in login renders the badge, not the form', () => {
  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('userName', 'artyom');
  const el = loginEl();
  assert.ok(el.shadowRoot.innerHTML.includes('artyom'));
  assert.ok(el.shadowRoot.innerHTML.includes('sign out'));
  assert.ok(!el.shadowRoot.innerHTML.includes('class="email"'));
});

// ---- <auth-user> v2: the display chrome ------------------------------------------------

test('renders the name with a sign-out control when signed in', () => {
  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('userName', 'artyom');
  const el = userEl();
  assert.ok(el.shadowRoot.innerHTML.includes('artyom'));
  assert.ok(el.shadowRoot.innerHTML.includes('sign out'));
});

test('renders NOTHING when signed out — the login element owns that screen', () => {
  const el = userEl();
  assert.equal(el.shadowRoot.innerHTML, '');
});

test('signout="off" renders the name only', () => {
  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('userName', 'artyom');
  const el = userEl({ signout: 'off' });
  assert.ok(el.shadowRoot.innerHTML.includes('artyom'));
  assert.ok(!el.shadowRoot.innerHTML.includes('sign out'));
});

test('follows the auth-* document events: signs in, refreshes the name, signs out', () => {
  const el = userEl();
  assert.equal(el.shadowRoot.innerHTML, '');

  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('userName', 'artyom');
  document.dispatchEvent(new FakeCustomEvent('auth-signed-in'));
  assert.ok(el.shadowRoot.innerHTML.includes('artyom'));

  localStorage.setItem('userName', 'artyom2');
  document.dispatchEvent(new FakeCustomEvent('auth-refreshed'));
  assert.ok(el.shadowRoot.innerHTML.includes('artyom2'));

  localStorage.removeItem('accessToken');
  document.dispatchEvent(new FakeCustomEvent('auth-signed-out'));
  assert.equal(el.shadowRoot.innerHTML, '');
});

test('auth-user signout(): clears storage and fires auth-signed-out', () => {
  localStorage.setItem('accessToken', 'tok-1');
  localStorage.setItem('userName', 'artyom');
  const el = userEl();
  const fired = [];
  el.addEventListener('auth-signed-out', (e) => fired.push(e));
  el.signout();
  assert.equal(localStorage.getItem('accessToken'), null);
  assert.equal(fired.length, 1);
  assert.equal(el.shadowRoot.innerHTML, '');
});

test('auth-user serves auth.signout as its own fallback (hosts mounting only the display)', () => {
  const el = userEl();
  const serve = busServes.find((s) => s.event === 'auth.signout');
  assert.ok(serve);
  assert.deepEqual(serve.handler({}), { signedOut: true });
});

test('disconnect unserves the bus and detaches the document listeners', () => {
  const el = userEl();
  assert.equal(docListeners.length, 3);
  el.disconnectedCallback();
  assert.equal(docListeners.length, 0);
});
