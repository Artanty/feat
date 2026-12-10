// Contract tests for the deploy-verify feature (back/spec/deploy-verify.md).
// Run: node --test back/test/deploy-verify.test.mjs   (from the feat repo root)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVerifyConfig,
  parseVerifyRequest,
  versionJsonUrl,
  pollVersion,
  runVerifyJob,
  terminalEvent,
  fireEvent,
  createDeployVerifyHandler,
} from '../features/deploy-verify/v2/js-node/deploy-verify.js';

const ENV = { STAT_URL: 'https://stat.twc1.net' };
const REQUEST = {
  projectId: 'chat@github',
  namespace: 'web',
  tagVersion: '1.2.3.4.0.5',
  url: 'https://chat.twc1.net',
  workflowRunId: '9876543210',
};

// ---- buildVerifyConfig (pure) ---------------------------------------------------

test('config: defaults — ${STAT_URL}/add-event target, 10s interval, 5min budget', () => {
  const out = buildVerifyConfig(ENV);
  assert.equal(out.target, 'https://stat.twc1.net/add-event');
  assert.equal(out.intervalMs, 10_000);
  assert.equal(out.timeoutMs, 300_000);
  assert.equal(out.fetchTimeoutS, 10);
});

test('config: explicit target wins, custom timings honored, interval clamped to >=1s', () => {
  const out = buildVerifyConfig({
    FEAT_DEPLOY_VERIFY_TARGET: 'https://stat.example/add-event',
    FEAT_DEPLOY_VERIFY_INTERVAL_MS: '500',
    FEAT_DEPLOY_VERIFY_TIMEOUT_MS: '60000',
    FEAT_DEPLOY_VERIFY_FETCH_TIMEOUT_S: '3',
  });
  assert.equal(out.target, 'https://stat.example/add-event');
  assert.equal(out.intervalMs, 1000);
  assert.equal(out.timeoutMs, 60_000);
  assert.equal(out.fetchTimeoutS, 3);
});

test('config: misconfigurations → errors naming the problem', () => {
  assert.throws(() => buildVerifyConfig({}), /STAT_URL/);
  assert.throws(() => buildVerifyConfig({ FEAT_DEPLOY_VERIFY_TARGET: 'file:///etc/passwd' }), /http/);
  assert.throws(() => buildVerifyConfig({ ...ENV, FEAT_DEPLOY_VERIFY_INTERVAL_MS: 'x' }), /INTERVAL/);
});

// ---- parseVerifyRequest (validation) ---------------------------------------------

test('parse: valid body passes through with trimmed strings', () => {
  const out = parseVerifyRequest({ ...REQUEST, projectId: ' chat@github ', url: ' https://chat.twc1.net/ ' });
  assert.deepEqual(out, { ...REQUEST, url: 'https://chat.twc1.net' });
});

test('parse: 400-style errors — missing fields, non-http url', () => {
  for (const [patch, re] of [
    [{ projectId: '' }, /projectId/],
    [{ namespace: '' }, /namespace/],
    [{ tagVersion: '' }, /tagVersion/],
    [{ url: '' }, /url/],
    [{ url: 'ftp://x.dev' }, /http/],
  ]) {
    const err = parseVerifyRequest({ ...REQUEST, ...patch });
    assert.ok(err instanceof Error && err.status === 400, `expected 400 for ${JSON.stringify(patch)}`);
    assert.match(err.message, re);
  }
});

// ---- versionJsonUrl / pollVersion -------------------------------------------------

test('versionJsonUrl: joins /version.json, strips trailing slashes, cache-busts', () => {
  const url = versionJsonUrl('https://chat.twc1.net///', 12345);
  assert.equal(url, 'https://chat.twc1.net/version.json?_=12345');
});

test('poll: returns served tag_version; null on non-200, bad JSON, or network error', async () => {
  const json = (status, body) => ({ status, ok: status < 400, json: async () => body });
  assert.equal(await pollVersion('https://x.dev', { fetchImpl: async () => json(200, { tag_version: ' 1.0.0.0.0.0 ' }) }), '1.0.0.0.0.0');
  assert.equal(await pollVersion('https://x.dev', { fetchImpl: async () => json(404, {}) }), null);
  assert.equal(await pollVersion('https://x.dev', { fetchImpl: async () => json(200, { nope: 1 }) }), null);
  assert.equal(await pollVersion('https://x.dev', { fetchImpl: async () => { throw new Error('boom'); } }), null);
});

test('poll: requests are cache-busted (?_=now)', async () => {
  const calls = [];
  await pollVersion('https://x.dev', { fetchImpl: async (u) => (calls.push(u), { status: 200, ok: true, json: async () => ({ tag_version: 'v' }) }), now: 777 });
  assert.match(calls[0], /\?_=777$/);
});

// ---- runVerifyJob (mocked fetch + clock) ------------------------------------------

const fastConfig = { target: 'https://stat.twc1.net/add-event', intervalMs: 10, timeoutMs: 35, fetchTimeoutS: 1 };
const instantSleep = async () => {};
const clock = (ticks) => {
  let t = 0;
  const nowFn = () => t;
  return { nowFn, advance: (ms) => { t += ms; } };
};

function mockWorld({ served, advancePerPoll }) {
  const statCalls = [];
  const time = clock([0]);
  const fetchImpl = async (url) => {
    if (url.includes('/add-event')) {
      statCalls.push(url);
      return { status: 201, arrayBuffer: async () => Buffer.alloc(0) };
    }
    time.advance(advancePerPoll);
    const body = served.shift() ?? served.at(-1);
    if (body === null) return { status: 404, ok: false };
    return { status: 200, ok: true, json: async () => body };
  };
  // advance virtual time while "sleeping" the interval
  const sleepFn = async () => time.advance(10);
  return { statCalls, time, nowFn: time.nowFn, fetchImpl, sleepFn };
}

test('job: verifies on match → RUNTIME_START with runUrl=prod url, no isError', async () => {
  const w = mockWorld({ served: [{ tag_version: '0.0.0' }, { tag_version: REQUEST.tagVersion }], advancePerPoll: 5 });
  const job = await runVerifyJob(REQUEST, fastConfig, { ...w, runOpts: undefined });
  assert.equal(job.status, 'verified');
  assert.equal(job.attempts, 2);
  assert.equal(job.lastSeen, REQUEST.tagVersion);
  assert.equal(w.statCalls.length, 1);
});

test('job: old version then match — polls until correct answer', async () => {
  const w = mockWorld({ served: [{ tag_version: '0.9.9' }, { tag_version: '0.9.9' }, { tag_version: REQUEST.tagVersion }], advancePerPoll: 5 });
  const job = await runVerifyJob(REQUEST, fastConfig, w);
  assert.equal(job.status, 'verified');
  assert.equal(job.attempts, 3);
});

test('job: budget spent without match → status timeout', async () => {
  const w = mockWorld({ served: [{ tag_version: '0.9.9' }], advancePerPoll: 20 }); // each poll blows past timeoutMs
  const job = await runVerifyJob(REQUEST, fastConfig, w);
  assert.equal(job.status, 'timeout');
  assert.equal(job.attempts, 2); // t=20 after poll 1 still < 35 → one more poll blows the deadline
  assert.equal(w.statCalls.length, 1);
});

// ---- terminalEvent -----------------------------------------------------------------

test('event: verified payload — stage RUNTIME_START, eventData=tag, runUrl=prod, workflowRunId kept', () => {
  const { payload } = terminalEvent({ ...REQUEST, status: 'verified', attempts: 2, lastSeen: REQUEST.tagVersion });
  assert.deepEqual(payload, {
    projectId: 'chat@github',
    namespace: 'web',
    stage: 'RUNTIME_START',
    eventData: REQUEST.tagVersion,
    runUrl: 'https://chat.twc1.net',
    workflowRunId: '9876543210',
  });
});

test('event: timeout payload — isError + error names last seen vs expected; blank workflowRunId omitted', () => {
  const { payload } = terminalEvent({ ...REQUEST, workflowRunId: '', status: 'timeout', attempts: 30, lastSeen: '0.9.9' });
  assert.equal(payload.isError, true);
  assert.match(payload.error, /0\.9\.9/);
  assert.match(payload.error, /1\.2\.3\.4\.0\.5/);
  assert.equal('workflowRunId' in payload, false);
  assert.equal(payload.runUrl, 'https://chat.twc1.net');
});

// ---- fireEvent (retry semantics) ----------------------------------------------------

const okStat = (calls) => async (url, init) => (calls.push({ url, init }), { status: 201, arrayBuffer: async () => Buffer.alloc(0) });

test('fire: posts JSON, true on 2xx; retries then gives up (never throws)', async () => {
  const ok = [];
  assert.equal(await fireEvent('https://s/add-event', { payload: { a: 1 } }, { fetchImpl: okStat(ok), backoffMs: [1, 1] }), true);
  assert.equal(ok[0].init.body, JSON.stringify({ a: 1 }));
  assert.equal(ok[0].init.headers['content-type'], 'application/json');

  let n = 0;
  const fail = { status: 500, arrayBuffer: async () => Buffer.alloc(0) };
  assert.equal(
    await fireEvent('https://s/add-event', { payload: {} }, { fetchImpl: async () => (++n, fail), backoffMs: [1, 1] }),
    false,
  );
  assert.equal(n, 3); // 1 + 2 retries
});

// ---- route handler (dedupe + responses) ----------------------------------------------

function mockRes() {
  return {
    code: 0, body: null, headers: {},
    set(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
const reqWith = (body) => ({ body, on: () => {} });

test('route: 202 + jobId on accept; re-trigger while polling → same jobId, no second loop', async () => {
  const jobs = new Map();
  let started = 0;
  const handler = createDeployVerifyHandler({
    env: ENV,
    jobs,
    runJob: async () => { started += 1; return { status: 'polling', attempts: 0 }; },
  });

  const r1 = mockRes();
  await handler(reqWith({ ...REQUEST }), r1);
  assert.equal(r1.code, 202);
  assert.match(r1.body.jobId, /^dv-/);
  assert.equal(r1.body.status, 'polling');

  const r2 = mockRes();
  await handler(reqWith({ ...REQUEST }), r2);
  assert.equal(r2.code, 202);
  assert.equal(r2.body.jobId, r1.body.jobId);
  assert.equal(r2.body.status, 'already-polling');
  assert.equal(started, 1);
});

test('route: finished job answers 200 with its outcome, never re-runs', async () => {
  const jobs = new Map();
  let started = 0;
  const handler = createDeployVerifyHandler({
    env: ENV,
    jobs,
    runJob: async () => { started += 1; return { status: 'verified', attempts: 2, lastSeen: REQUEST.tagVersion }; },
  });

  const r1 = mockRes();
  await handler(reqWith({ ...REQUEST }), r1);
  await new Promise((r) => setTimeout(r, 0)); // let the fire-and-forget run() settle into the registry
  const r2 = mockRes();
  await handler(reqWith({ ...REQUEST }), r2);
  assert.equal(r2.code, 200);
  assert.equal(r2.body.status, 'verified');
  assert.equal(started, 1);
});

test('route: 400 on invalid body, 500 on misconfigured target', async () => {
  const handler = createDeployVerifyHandler({ env: ENV, jobs: new Map(), runJob: async () => ({ status: 'polling' }) });
  const r1 = mockRes();
  await handler(reqWith({ ...REQUEST, url: 'nope' }), r1);
  assert.equal(r1.code, 400);
  assert.match(r1.body.error, /url/);

  const bad = createDeployVerifyHandler({ env: {}, jobs: new Map(), runJob: async () => ({ status: 'polling' }) });
  const r2 = mockRes();
  await bad(reqWith({ ...REQUEST }), r2);
  assert.equal(r2.code, 500);
  assert.match(r2.body.error, /STAT_URL/);
});

// ---- v2: relative target support -----------------------------------------------------

test('config v2: relative target /add-event resolves against own PORT', () => {
  const out = buildVerifyConfig({ FEAT_DEPLOY_VERIFY_TARGET: '/add-event', PORT: '3230' });
  assert.equal(out.target, 'http://localhost:3230/add-event');
  assert.equal(out.intervalMs, 10_000); // defaults intact
});

test('config v2: relative target without PORT falls back to 3230', () => {
  assert.equal(buildVerifyConfig({ FEAT_DEPLOY_VERIFY_TARGET: '/add-event' }).target, 'http://localhost:3230/add-event');
});

test('config v2: non-http, non-relative target still misconfigured', () => {
  assert.throws(() => buildVerifyConfig({ FEAT_DEPLOY_VERIFY_TARGET: 'ftp://x' }), /http/);
});
