// Contract tests for the stat-event feature (back/spec/stat-event.md).
// Run: node --test back/test/stat-event.test.mjs   (from the feat repo root)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStatEventRequest, identitySkipReason, fireStatEvent, attachStatEvent } from '../features/stat-event/v1/js-node/stat-event.js';

const DEPLOY_ENV = {
  PROJECT_ID: 'stat',
  NAMESPACE: 'back',
  TAG_VERSION: '1.0.36.1.0.44',
  WORKFLOW_RUN_ID: '1234567890',
  COMMIT: 'runtime started via feat',
  STAT_URL: 'https://stat-3lmc.onrender.com',
};

const okFetch = (calls) => async (url, init) => {
  calls.push({ url, init });
  return { status: 201, arrayBuffer: async () => Buffer.alloc(0) };
};

// ---- buildStatEventRequest (pure) ----------------------------------------------

test('build: default target = ${STAT_URL}/add-event, stage RUNTIME_START, full identity payload', () => {
  const out = buildStatEventRequest({}, DEPLOY_ENV);
  assert.equal(out.url, 'https://stat-3lmc.onrender.com/add-event');
  assert.equal(out.stage, 'RUNTIME_START');
  assert.deepEqual(out.payload, {
    projectId: 'stat@github',
    namespace: 'back',
    stage: 'RUNTIME_START',
    eventData: '1.0.36.1.0.44',
    workflowRunId: '1234567890',
    commitMessage: 'runtime started via feat',
  });
  assert.equal(out.timeoutS, 10);
});

test('build: explicit target wins, custom stage/timeout honored', () => {
  const out = buildStatEventRequest(
    { target: 'https://stat.example/add-event', stage: 'BOOT', timeout_s: '3' },
    DEPLOY_ENV,
  );
  assert.equal(out.url, 'https://stat.example/add-event');
  assert.equal(out.payload.stage, 'BOOT');
  assert.equal(out.timeoutS, 3);
});

test('build: empty optional identity fields are OMITTED (NULL in stat, not empty string)', () => {
  const out = buildStatEventRequest(
    {},
    { ...DEPLOY_ENV, WORKFLOW_RUN_ID: ' ', COMMIT: '' },
  );
  assert.equal('workflowRunId' in out.payload, false);
  assert.equal('commitMessage' in out.payload, false);
});

test('build: misconfigurations → errors naming the problem', () => {
  assert.throws(() => buildStatEventRequest({}, { ...DEPLOY_ENV, STAT_URL: '' }), /STAT_URL/);
  assert.throws(() => buildStatEventRequest({ target: 'file:///etc/passwd' }, DEPLOY_ENV), /http/);
  assert.throws(() => buildStatEventRequest({ target: 'https://x.dev/', timeout_s: 'x' }, DEPLOY_ENV), /timeout/);
});

// ---- identitySkipReason (local-dev guards) ---------------------------------------

test('skip: deployed identity reports (null)', () => {
  assert.equal(identitySkipReason(DEPLOY_ENV), null);
});

test('skip: local boots — missing PROJECT_ID/NAMESPACE or placeholder TAG_VERSION', () => {
  assert.match(identitySkipReason({}), /PROJECT_ID/);
  assert.match(identitySkipReason({ PROJECT_ID: 'stat' }), /NAMESPACE/);
  assert.match(identitySkipReason({ ...DEPLOY_ENV, TAG_VERSION: '0.0.0.0' }), /local boot/);
});

// ---- fireStatEvent (mocked fetch) ------------------------------------------------

const fastOpts = { retries: 2, backoffMs: [1, 1] };

test('fire: posts the payload as JSON, true on 2xx', async () => {
  const calls = [];
  const ok = await fireStatEvent(buildStatEventRequest({}, DEPLOY_ENV), {
    ...fastOpts,
    fetchImpl: okFetch(calls),
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body).projectId, 'stat@github');
});

test('fire: retries transient failures, succeeds on attempt 2', async () => {
  let calls = 0;
  const ok = await fireStatEvent(buildStatEventRequest({}, DEPLOY_ENV), {
    ...fastOpts,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) throw new Error('ECONNREFUSED (cold stat)');
      return { status: 201, arrayBuffer: async () => Buffer.alloc(0) };
    },
  });
  assert.equal(ok, true);
  assert.equal(calls, 2);
});

test('fire: gives up after retries, resolves false, never throws', async () => {
  let calls = 0;
  const ok = await fireStatEvent(buildStatEventRequest({}, DEPLOY_ENV), {
    ...fastOpts,
    fetchImpl: async () => {
      calls++;
      throw new Error('down');
    },
  });
  assert.equal(ok, false);
  assert.equal(calls, 3); // 1 + 2 retries
});

test('fire: timeout aborts the attempt (counts as a failed one)', async () => {
  let aborted = null;
  const ok = await fireStatEvent(
    { ...buildStatEventRequest({}, DEPLOY_ENV), timeoutS: 1 },
    {
      retries: 0,
      fetchImpl: (_url, init) => new Promise((_r, reject) => {
        init.signal.addEventListener('abort', () => { aborted = init.signal.reason; reject(new Error('aborted')); });
      }),
    },
  );
  assert.equal(ok, false);
  assert.ok(aborted !== null);
});

// ---- attachStatEvent (loader contract) --------------------------------------------

test('attach: fires exactly once per mount, returns true; app arg unused (boot hook)', async () => {
  const calls = [];
  let appCalls = 0;
  const app = new Proxy({}, { get: () => () => { appCalls++; } });
  const ok = await attachStatEvent(app, {}, { ...fastOpts, env: DEPLOY_ENV, fetchImpl: okFetch(calls) });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(appCalls, 0);
});

test('attach: local identity (no TAG_VERSION) → quiet skip, resolves false, no request', async () => {
  const calls = [];
  const ok = await attachStatEvent({}, {}, {
    ...fastOpts,
    env: { ...DEPLOY_ENV, TAG_VERSION: '0.0.0.0' },
    fetchImpl: okFetch(calls),
  });
  assert.equal(ok, false);
  assert.equal(calls.length, 0);
});

test('attach: misconfigured target → throws synchronously (loader logs + skips = dormant)', async () => {
  assert.throws(
    () => attachStatEvent({}, {}, { env: { ...DEPLOY_ENV, STAT_URL: '' }, fetchImpl: okFetch([]) }),
    /STAT_URL/,
  );
});

test('attach via loader settings shape: lowercased FEAT_ rows reach the feature', async () => {
  const calls = [];
  const loaderSettings = { slot: 'init', target: 'https://stat.example/add-event', stage: 'RUNTIME_START', timeout_s: '2' };
  const ok = await attachStatEvent({}, loaderSettings, { ...fastOpts, env: DEPLOY_ENV, fetchImpl: okFetch(calls) });
  assert.equal(ok, true);
  assert.equal(calls[0].url, 'https://stat.example/add-event');
  assert.equal(JSON.parse(calls[0].init.body).namespace, 'back');
});
