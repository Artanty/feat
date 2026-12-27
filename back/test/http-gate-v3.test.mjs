// http-gate v3 contract tests — pin spec/http-gate.md (preflight) against the shipped
// v3 bundle, plus the v2 semantics the v3 core must keep when preflight is absent.
// The same index.js a browser loads; it evals in node: adapter block skips without a
// document, core lands on globalThis.featGate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const bundle = readFileSync(
  new URL('../features/http-gate/v3/js-web/index.js', import.meta.url),
  'utf8',
);
(0, eval)(bundle);
const { createGate } = globalThis.featGate;

const RESP_503 = { ok: false, status: 503 };
const RESP_200 = { ok: true, status: 200 };
const CFG = {
  rules: [{ on: 'ERROR', trigger: 503 }],
  recovery: { event: 'wake-up', payload: { target: 'https://x' } },
};
const PRE_CFG = {
  ...CFG,
  preflight: { url: 'https://back/healthz', timeoutMs: 8000 },
};

// flush the gate's promise chains (probe -> transport -> park -> recovery -> retry)
const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
  let res, rej;
  const p = new Promise((r, j) => { res = r; rej = j; });
  return { promise: p, resolve: res, reject: rej };
}

// transport script: 503s until wakeUp() flips, then 200; records every send
function fakeTransport() {
  const sends = [];
  let awake = false;
  return {
    sends,
    wakeUp: () => { awake = true; },
    sleep: () => { awake = false; },
    request: (url) => {
      sends.push(url);
      return Promise.resolve(awake ? RESP_200 : RESP_503);
    },
  };
}

// a gate whose recovery we resolve/reject manually from the test; signals recorded
function manualGate(transport, cfg = PRE_CFG) {
  const recoveries = [];
  const signals = [];
  let pending = deferred();
  const gate = createGate(cfg, {
    request: transport.request,
    recover: () => { recoveries.push(1); return pending.promise; },
    signal: (name) => signals.push(name),
  });
  return {
    gate, recoveries, signals,
    resolveRecovery: (v) => { pending.resolve(v); pending = deferred(); },
    rejectRecovery: (e) => { pending.reject(e); pending = deferred(); },
  };
}

// ---- v2 semantics kept when preflight is absent ----------------------------------------

test('no preflight: v2 behavior — first failure starts the episode', async () => {
  const t = fakeTransport();
  const { gate, recoveries, resolveRecovery } = manualGate(t, CFG);
  const [a, b] = [gate.request('/api/a'), gate.request('/api/b')];
  await tick();
  assert.equal(gate.state(), 'recovering');
  assert.equal(recoveries.length, 1);
  t.wakeUp();
  resolveRecovery();
  assert.equal((await a).status, 200);
  assert.equal((await b).status, 200);
  assert.deepEqual(t.sends.sort(), ['/api/a', '/api/a', '/api/b', '/api/b']);
});

test('no preflight: NETWORK rejection parks and recovers (v2 parity)', async () => {
  let fail = true;
  const sends = [];
  let pending = deferred();
  const gate = createGate(
    { rules: [{ on: 'NETWORK' }], recovery: CFG.recovery },
    {
      request: (url) => {
        sends.push(url);
        return fail ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(RESP_200);
      },
      recover: () => pending.promise,
    },
  );
  const p = gate.request('/api/library/users');
  await tick();
  fail = false;
  pending.resolve();
  assert.equal((await p).status, 200);
  assert.deepEqual(sends, ['/api/library/users', '/api/library/users']);
});

test('misconfigured gate = pure passthrough (no rules / no recovery event)', async () => {
  const t = fakeTransport();
  for (const cfg of [{}, { rules: CFG.rules }, { recovery: CFG.recovery }]) {
    const gate = createGate(cfg, {
      request: t.request,
      recover: () => deferred().promise,
    });
    assert.equal((await gate.request('/api/a')).status, 503);
  }
});

// ---- v3: preflight ---------------------------------------------------------------------

test('v3: awake backend — probe passes, held boot burst released in order, no recovery', async () => {
  const t = fakeTransport();
  t.wakeUp();
  const { gate, recoveries } = manualGate(t);
  assert.equal(gate.state(), 'idle');

  const reqs = [gate.request('/api/a'), gate.request('/api/b'), gate.request('/api/c')];
  assert.equal(gate.state(), 'probing');
  await tick();
  assert.equal(gate.state(), 'idle');
  assert.equal(recoveries.length, 0);
  const statuses = await Promise.all(reqs);
  assert.deepEqual(statuses.map((r) => r.status), [200, 200, 200]);
  // exactly ONE probe, then the product requests in original order
  assert.deepEqual(t.sends, ['https://back/healthz', '/api/a', '/api/b', '/api/c']);
});

test('v3: sleeping backend — probe 503 wakes FIRST, no product request sent before resume', async () => {
  const t = fakeTransport();
  const { gate, recoveries, signals, resolveRecovery } = manualGate(t);

  const reqs = [gate.request('/api/a'), gate.request('/api/b')];
  await tick();
  // the probe is the ONLY thing that touched the backend; the burst is held
  assert.deepEqual(t.sends, ['https://back/healthz']);
  assert.equal(gate.state(), 'recovering');
  assert.equal(recoveries.length, 1);
  assert.equal(signals[0], 'global-loading-start'); // the probe itself is silent

  t.wakeUp();
  resolveRecovery();
  assert.equal((await reqs[0]).status, 200);
  assert.equal((await reqs[1]).status, 200);
  assert.equal(gate.state(), 'resumed');
  assert.deepEqual(t.sends, ['https://back/healthz', '/api/a', '/api/b']);
});

test('v3: probe transport rejection (NETWORK rule) starts the episode', async () => {
  let fail = true;
  const sends = [];
  let pending = deferred();
  const gate = createGate(
    { ...PRE_CFG, rules: [{ on: 'NETWORK' }] },
    {
      request: (url) => {
        sends.push(url);
        return fail ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(RESP_200);
      },
      recover: () => pending.promise,
    },
  );
  const p = gate.request('/api/a');
  await tick();
  assert.deepEqual(sends, ['https://back/healthz']); // probe only, product held
  assert.equal(gate.state(), 'recovering');
  fail = false;
  pending.resolve();
  assert.equal((await p).status, 200);
  assert.deepEqual(sends, ['https://back/healthz', '/api/a']);
});

test('v3: hung probe times out (core race, no deps.probe) and recovers', async () => {
  const sends = [];
  let pending = deferred();
  const gate = createGate(
    { ...PRE_CFG, preflight: { url: 'https://back/healthz', timeoutMs: 20 }, rules: [{ on: 'NETWORK' }] },
    {
      request: (url) => {
        sends.push(url);
        return url === 'https://back/healthz'
          ? new Promise(() => {}) // hangs forever — the sleeping edge that never answers
          : Promise.resolve(RESP_200);
      },
      recover: () => pending.promise,
    },
  );
  const p = gate.request('/api/a');
  await new Promise((r) => setTimeout(r, 40)); // let the 20ms probe timeout fire
  assert.equal(gate.state(), 'recovering');
  assert.deepEqual(sends, ['https://back/healthz']);
  pending.resolve();
  assert.equal((await p).status, 200);
  assert.deepEqual(sends, ['https://back/healthz', '/api/a']);
});

test('v3: non-matching probe failure (500) — awake-but-broken: held released, no recovery', async () => {
  const sends = [];
  const recoveries = [];
  const gate = createGate(PRE_CFG, {
    request: (url) => {
      sends.push(url);
      return url === 'https://back/healthz'
        ? Promise.resolve({ ok: false, status: 500 })
        : Promise.resolve({ ok: false, status: 500 });
    },
    recover: () => { recoveries.push(1); return deferred().promise; },
  });
  const p = gate.request('/api/a');
  await tick();
  assert.equal(recoveries.length, 0); // 500 is not the sleep signal
  assert.equal((await p).status, 500); // the request sees its own real failure
  assert.deepEqual(sends, ['https://back/healthz', '/api/a']);
});

test('v3: probe runs ONCE per gate — later failures stay reactive (v2 semantics)', async () => {
  const t = fakeTransport();
  const { gate, recoveries, resolveRecovery } = manualGate(t);

  const first = gate.request('/api/a');
  await tick();
  assert.equal(recoveries.length, 1);
  t.wakeUp();
  resolveRecovery();
  assert.equal((await first).status, 200);

  t.sleep(); // backend sleeps again mid-session
  const again = gate.request('/api/b');
  await tick();
  assert.equal(recoveries.length, 2); // a NEW (reactive) episode
  assert.equal(t.sends.filter((u) => u === 'https://back/healthz').length, 1); // no second probe
  resolveRecovery();
  assert.equal((await again).status, 503); // parked got its original response back
});

test('v3: failed recovery — held reject FEAT_GATE_RECOVERY_FAILED (they were never sent)', async () => {
  const t = fakeTransport();
  const { gate, rejectRecovery } = manualGate(t);
  const heldP = gate.request('/api/held');
  await tick();
  assert.deepEqual(t.sends, ['https://back/healthz']); // never fed the sleeping backend
  rejectRecovery(new Error('give up'));
  await assert.rejects(heldP, (err) => err.code === 'FEAT_GATE_RECOVERY_FAILED');
  assert.equal(gate.state(), 'failed');
});

test('v3: misconfigured preflight (no url) — no probe, exact v2 first-contact', async () => {
  const t = fakeTransport();
  const { gate, recoveries, resolveRecovery } = manualGate(t, { ...CFG, preflight: { timeoutMs: 8000 } });
  const p = gate.request('/api/a');
  await tick();
  assert.deepEqual(t.sends, ['/api/a']); // sent directly, no probe URL touched
  assert.equal(recoveries.length, 1);
  assert.equal(gate.state(), 'recovering');
  resolveRecovery();
  assert.equal((await p).status, 503); // parked got its original response back
});

test('v3: probe uses the rules — url_pattern excluding the probe URL can never wake', async () => {
  const sends = [];
  const recoveries = [];
  const gate = createGate(
    {
      rules: [{ on: 'ERROR', trigger: 503, url_pattern: '^/api/' }],
      recovery: CFG.recovery,
      preflight: { url: 'https://back/healthz', timeoutMs: 8000 },
    },
    {
      request: (url) => {
        sends.push(url);
        return Promise.resolve(url === 'https://back/healthz' ? RESP_503 : RESP_200);
      },
      recover: () => { recoveries.push(1); return deferred().promise; },
    },
  );
  // the probe 503s but /healthz does not match ^/api/ — pass through, no episode;
  // held requests release and succeed against the (here awake) backend
  const p = gate.request('/api/a');
  await tick();
  assert.equal(recoveries.length, 0);
  assert.equal((await p).status, 200);
  assert.deepEqual(sends, ['https://back/healthz', '/api/a']);
});
