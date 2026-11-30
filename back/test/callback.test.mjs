// Contract tests for the callback feature (back/spec/callback.md).
// Run: node --test back/test/callback.test.mjs   (from the feat repo root)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { buildCallbackRequest, fireCallback, createCallbackMiddleware, attachCallback } from '../features/callback/v1/js-node/callback.js';

const TIK_SETTINGS = {
  endpoint: '/add-event',
  target: '${TIK_URL}/updateEventsState',
  method: 'post',
  headers: '{"Authorization": "Bearer ${TIK_TOKEN}", "x-web-host-url": "https://stat.twc1.net"}',
  body: '{"projectId":"stat@back","data":[{"id":"statehash","cur":"{{$now}}","tikAction":"upsert"}]}',
  timeout_s: '5',
  env: { TIK_URL: 'https://tik.dev/tik', TIK_TOKEN: 't0p' },
};

const okFetch = (calls) => async (url, init) => {
  calls.push({ url, init });
  return { status: 200, arrayBuffer: async () => Buffer.alloc(0) };
};

// ---- buildCallbackRequest (pure) ---------------------------------------------

test('build: full tik-shaped recipe — ${ENV} refs + {{$now}} substituted', () => {
  const out = buildCallbackRequest(TIK_SETTINGS, '2026-11-29T10:00:00.000Z');
  assert.equal(out.url, 'https://tik.dev/tik/updateEventsState');
  assert.equal(out.method, 'post');
  assert.equal(out.headers.Authorization, 'Bearer t0p');
  assert.equal(out.headers['x-web-host-url'], 'https://stat.twc1.net');
  assert.deepEqual(JSON.parse(out.body), {
    projectId: 'stat@back',
    data: [{ id: 'statehash', cur: '2026-11-29T10:00:00.000Z', tikAction: 'upsert' }],
  });
  assert.equal(out.headers['content-type'], 'application/json'); // auto when body sent
  assert.equal(out.timeoutS, 5);
});

test('build: defaults — method post, default body = bare {{$now}} string, timeout 5', () => {
  const out = buildCallbackRequest({ target: 'https://x.dev/hook', env: {} }, '2026-11-29T10:00:00.000Z');
  assert.equal(out.method, 'post');
  assert.equal(out.body, '2026-11-29T10:00:00.000Z'); // JSON.parse → string → kept verbatim
  assert.equal(out.headers['content-type'], 'application/json');
  assert.equal(out.timeoutS, 5);
});

test('build: object body re-serialized after substitution', () => {
  const out = buildCallbackRequest({ target: 'https://x.dev/', body: '{"at":"{{$now}}"}', env: {} }, 'T');
  assert.equal(out.body, '{"at":"T"}');
});

test('build: non-JSON string body forwarded verbatim (content-type still json, like req)', () => {
  const out = buildCallbackRequest({ target: 'https://x.dev/', body: 'raw-at-{{$now}}', env: {} }, 'T');
  assert.equal(out.body, 'raw-at-T');
  assert.equal(out.headers['content-type'], 'application/json');
});

test('build: hop-by-hop headers never sent', () => {
  const out = buildCallbackRequest({
    target: 'https://x.dev/',
    headers: '{"Host": "evil", "Content-Length": "5", "Authorization": "Bearer ok"}',
    env: {},
  });
  assert.equal(out.headers.Host, undefined);
  assert.equal(out.headers['Content-Length'], undefined);
  assert.equal(out.headers.Authorization, 'Bearer ok');
});

test('build: misconfigurations → errors naming the problem', () => {
  assert.throws(() => buildCallbackRequest({ env: {} }), /TARGET is required/);
  assert.throws(() => buildCallbackRequest({ target: 'file:///etc/passwd', env: {} }), /http/);
  assert.throws(() => buildCallbackRequest({ target: 'https://x.dev/', method: 'head', env: {} }), /method/);
  assert.throws(() => buildCallbackRequest({ target: 'https://x.dev/', headers: 'notjson', env: {} }), /headers/);
  assert.throws(() => buildCallbackRequest({ target: 'https://x.dev/', timeout_s: 'x', env: {} }), /timeout/);
  assert.throws(() => buildCallbackRequest({ target: '${NOT_SET_ANYWHERE}/x', env: {} }), /NOT_SET_ANYWHERE/);
  assert.throws(() => buildCallbackRequest({ target: 'https://x.dev/{{nope}}', env: {} }), /\{\{nope\}\}/);
});

// ---- fireCallback (mocked fetch) ---------------------------------------------

test('fire: posts the built request, returns true, response discarded', async () => {
  const calls = [];
  const ok = await fireCallback(
    { url: 'https://tik.dev/tik/updateEventsState', method: 'post', headers: { 'content-type': 'application/json' }, body: '"T"', timeoutS: 5 },
    { fetchImpl: okFetch(calls) },
  );
  assert.equal(ok, true);
  assert.equal(calls[0].url, 'https://tik.dev/tik/updateEventsState');
  assert.equal(calls[0].init.body, '"T"');
});

test('fire: connect failure → false, never throws', async () => {
  const ok = await fireCallback(
    { url: 'https://down.dev/', method: 'post', headers: {}, body: 'x', timeoutS: 5 },
    { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } },
  );
  assert.equal(ok, false);
});

test('fire: timeout aborts the request', async () => {
  let aborted = null;
  const ok = await fireCallback(
    { url: 'https://slow.dev/', method: 'post', headers: {}, body: 'x', timeoutS: 1 },
    {
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => { aborted = init.signal.reason; reject(new Error('aborted')); });
      }),
    },
  );
  assert.equal(ok, false);
  assert.ok(aborted !== null);
});

// ---- middleware (fake res with 'finish') --------------------------------------

const fakeRes = () => {
  const r = new EventEmitter();
  r.statusCode = 201;
  return r;
};

const tick = () => new Promise((r) => setTimeout(r, 10));

test('middleware: fires after 2xx finish, {{$now}} fresh at fire time', async () => {
  const calls = [];
  const mw = createCallbackMiddleware({
    settings: { ...TIK_SETTINGS, body: '{"at":"{{$now}}"}' },
    fetchImpl: okFetch(calls),
  });
  const res = fakeRes();
  mw({ method: 'POST', url: '/add-event' }, res, () => {});
  res.emit('finish');
  await tick();
  assert.equal(calls.length, 1);
  assert.match(JSON.parse(calls[0].init.body).at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
});

test('middleware: no fire on 4xx/5xx finish', async () => {
  const calls = [];
  const mw = createCallbackMiddleware({ settings: TIK_SETTINGS, fetchImpl: okFetch(calls) });
  const res = fakeRes();
  mw({ method: 'POST', url: '/add-event' }, res, () => {});
  res.statusCode = 400;
  res.emit('finish');
  res.statusCode = 500;
  res.emit('finish');
  await tick();
  assert.equal(calls.length, 0);
});

test('middleware: misconfig at fire time → logged, skipped, does not throw', async () => {
  const calls = [];
  const mw = createCallbackMiddleware({
    settings: { ...TIK_SETTINGS, target: '${MISSING_ENV}/x' },
    fetchImpl: okFetch(calls),
  });
  const res = fakeRes();
  mw({ method: 'POST', url: '/add-event' }, res, () => {});
  res.emit('finish'); // must not throw
  await tick();
  assert.equal(calls.length, 0);
});

// ---- attach (loader contract) --------------------------------------------------

test('attach: mounts app.use(<endpoint>, mw); throws without endpoint', () => {
  const mounted = [];
  const app = { use: (path, mw) => mounted.push({ path, mw }) };
  const mw = attachCallback(app, TIK_SETTINGS);
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].path, '/add-event');
  assert.equal(mounted[0].mw, mw);
  assert.throws(() => attachCallback(app, { target: 'https://x.dev/' }), /ENDPOINT is required/);
});

test('attach: validates the recipe at mount time (loader logs + skips on throw)', () => {
  const app = { use: () => {} };
  assert.throws(() => attachCallback(app, { endpoint: '/add-event' }), /TARGET is required/);
});

// ---- loader-style settings (keys lowercased) -----------------------------------

test('attach via loader settings shape: mounted mw fires with lowercased settings', async () => {
  const calls = [];
  const loaderSettings = {
    slot: 'callback',
    endpoint: '/add-event',
    target: 'https://tik.dev/tik/updateEventsState',
    method: 'post',
    body: '{"cur":"{{$now}}"}',
    timeout_s: '5',
  };
  let mountedMw = null;
  const app = { use: (_path, mw) => { mountedMw = mw; } };
  const saved = globalThis.fetch;
  globalThis.fetch = okFetch(calls); // attachCallback has no fetchImpl injection — fires via global fetch
  try {
    attachCallback(app, loaderSettings);
    const res = fakeRes();
    mountedMw({ method: 'POST', url: '/add-event' }, res, () => {});
    res.emit('finish');
    await tick();
  } finally {
    globalThis.fetch = saved;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://tik.dev/tik/updateEventsState');
  assert.match(JSON.parse(calls[0].init.body).cur, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
});
