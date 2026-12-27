// http-gate v4 contract tests — pin the v4 section of spec/http-gate.md (per-rule
// recovery) against the shipped v4 bundle, plus the v3 semantics the v4 core must
// keep. The same index.js a browser loads; it evals in node: adapter block skips
// without a document, core lands on globalThis.featGate.
// Run: node --test 'back/test/*.test.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const bundle = readFileSync(
  new URL('../features/http-gate/v4/js-web/index.js', import.meta.url),
  'utf8',
);
(0, eval)(bundle);
const { createGate, contract } = globalThis.featGate;

const RESP_200 = { ok: true, status: 200 };
const RESP_401 = { ok: false, status: 401 };
const RESP_503 = { ok: false, status: 503 };

// flush the gate's promise chains (transport -> park -> recovery -> retry)
const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
  let res, rej;
  const p = new Promise((r, j) => { res = r; rej = j; });
  return { promise: p, resolve: res, reject: rej };
}

// the canonical v4 config: 503 → global wake-up, 401 → per-rule auth.refresh
const CFG = {
  rules: [
    { on: 'ERROR', trigger: 401, recovery: { event: 'auth.refresh' } },
    { on: 'ERROR', trigger: 503 },
    { on: 'NETWORK' },
  ],
  recovery: { event: 'wake-up', payload: { target: 'https://x' } },
};

// records each recovery the core requests; resolves them manually
function manualGate(transport, cfg = CFG) {
  const recoveries = [];
  let pending = deferred();
  const gate = createGate(cfg, {
    request: transport.request,
    recover: (recovery) => { recoveries.push(recovery); return pending.promise; },
  });
  return { gate, recoveries, next: () => { const p = pending; pending = deferred(); return p; } };
}

test('v4 contract version', () => assert.equal(contract, 4));

test('401 uses the rule recovery; 503 uses the global one', async () => {
  const transport = { request: () => Promise.resolve(RESP_401) };
  const { gate, recoveries, next } = manualGate(transport);
  const p = gate.request('https://api/data');
  await tick();
  assert.equal(recoveries.length, 1);
  assert.deepEqual(recoveries[0], { event: 'auth.refresh' }); // rule override, not wake-up
  next().resolve({});
  const resp = await p;
  assert.equal(resp, RESP_401); // retried once — the parked response settles (loop guard)
  assert.equal(recoveries.length, 1);

  const transport503 = { request: () => Promise.resolve(RESP_503) };
  const g2 = manualGate(transport503);
  const p2 = g2.gate.request('https://api/data');
  await tick();
  assert.deepEqual(g2.recoveries[0], { event: 'wake-up', payload: { target: 'https://x' } });
  g2.next().resolve({});
  assert.equal(await p2, RESP_503);
});

test('mixed failures: parked-then-retried 401 after a wake episode starts its own episode', async () => {
  // transport: 503 once (wake), then 401 once (auth), then 200
  const responses = [RESP_503, RESP_401, RESP_200];
  const transport = { request: () => Promise.resolve(responses.shift()) };
  const { gate, recoveries, next } = manualGate(transport);

  const p = gate.request('https://api/data');
  await tick();
  assert.deepEqual(recoveries[0], { event: 'wake-up', payload: { target: 'https://x' } }); // 503 → global
  next().resolve({}); // awake
  await tick();
  // the retried request saw 401 — a FRESH episode with the rule's recovery is allowed
  assert.equal(recoveries.length, 2);
  assert.deepEqual(recoveries[1], { event: 'auth.refresh' });
  next().resolve({}); // refreshed
  assert.equal(await p, RESP_200);
});

test('global-only config (no rule recoveries) still works — v3 behavior', async () => {
  const cfg = { rules: [{ on: 'ERROR', trigger: 503 }], recovery: { event: 'wake-up' } };
  const transport = { request: () => Promise.resolve(RESP_503) };
  const { gate, recoveries, next } = manualGate(transport, cfg);
  const p = gate.request('https://api/data');
  await tick();
  assert.deepEqual(recoveries[0], { event: 'wake-up' });
  next().resolve({});
  assert.equal(await p, RESP_503);
});

test('rule recovery alone suffices — global recovery optional in v4', async () => {
  const cfg = { rules: [{ on: 'ERROR', trigger: 401, recovery: { event: 'auth.refresh' } }] };
  const transport = { request: () => Promise.resolve(RESP_401) };
  const { gate, recoveries, next } = manualGate(transport, cfg);
  const p = gate.request('https://api/data');
  await tick();
  assert.equal(recoveries.length, 1);
  next().resolve({});
  assert.equal(await p, RESP_401);
});

test('misconfigured (no rules at all) = passthrough even with rule recoveries gone', async () => {
  const sent = [];
  const gate = createGate({}, {
    request: (url) => { sent.push(url); return Promise.resolve(RESP_401); },
    recover: () => Promise.resolve({}),
  });
  assert.equal(await gate.request('https://api/x'), RESP_401);
  assert.deepEqual(sent, ['https://api/x']);
});

test('single-flight: concurrent matching failures share ONE recovery', async () => {
  const transport = { request: () => Promise.resolve(RESP_401) };
  const { gate, recoveries, next } = manualGate(transport);
  const ps = [gate.request('https://api/a'), gate.request('https://api/b'), gate.request('https://api/c')];
  await tick();
  assert.equal(recoveries.length, 1);
  next().resolve({});
  const results = await Promise.all(ps);
  results.forEach((r) => assert.equal(r, RESP_401)); // each parked request retried once
});

test('recovery failure: parked settle with original outcome, held reject (v2/v3 keep)', async () => {
  const responses = [RESP_401, RESP_200];
  const transport = { request: () => Promise.resolve(responses.shift()) };
  const { gate, recoveries, next } = manualGate(transport);
  const parked = gate.request('https://api/first');
  await tick();
  const held = gate.request('https://api/held'); // arrives while recovering — never sent
  await tick();
  assert.equal(recoveries.length, 1);
  next().reject(new Error('no'));
  assert.equal(await parked, RESP_401);
  await assert.rejects(held, (e) => e.code === 'FEAT_GATE_RECOVERY_FAILED');
});

test('per-rule url_pattern scopes the rule recovery', async () => {
  const cfg = {
    rules: [
      { on: 'ERROR', trigger: 401, url_pattern: 'api/authed', recovery: { event: 'auth.refresh' } },
      { on: 'ERROR', trigger: 401 }, // everywhere else: global
    ],
    recovery: { event: 'wake-up' },
  };
  const transport = { request: (url) => Promise.resolve(url.includes('authed') ? RESP_401 : RESP_401) };
  const { gate, recoveries, next } = manualGate(transport, cfg);
  const scoped = gate.request('https://api/authed/data');
  await tick();
  assert.deepEqual(recoveries[0], { event: 'auth.refresh' });
  next().resolve({});
  await scoped;
  const other = gate.request('https://other/data');
  await tick();
  assert.deepEqual(recoveries[1], { event: 'wake-up' }); // unscoped 401 → global
  next().resolve({});
  await other;
});
