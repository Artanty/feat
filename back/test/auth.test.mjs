// Contract tests for the auth feature (back/spec/auth.md). Run: node --test 'back/test/*.test.mjs'
// js-web half is browser-only (no DOM here); these pin the js-node contract + pure helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  shortHash, sanitizePath, tokenFilePath, createAuthMiddleware, createSaveTempHandlers, attachAuth,
} from '../features/auth/v1/js-node/auth.js';

// ---- shortHash (SHARED IDENTITY with au@back / doro@back) ----------------------------

test('shortHash = md5 hex first 16 chars', () => {
  const expected = createHash('md5').update('token-1').digest('hex').substring(0, 16);
  assert.equal(shortHash('token-1'), expected);
  assert.equal(shortHash('token-1').length, 16);
});

// ---- sanitizePath / tokenFilePath (pure) ----------------------------------------------

test('sanitizePath strips traversal and special chars (doro parity)', () => {
  assert.equal(sanitizePath('../etc/passwd'), '_etc_passwd');
  assert.equal(sanitizePath('a//b/'), 'a__b_'); // doro replaces / with _ BEFORE its (dead) collapse step
  assert.equal(sanitizePath('http%3A%2F%2Flocalhost%3A4222'), 'http%3A%2F%2Flocalhost%3A4222');
});

test('tokenFilePath = <dir>/<encoded origin>/<shortHash(token)>.json', () => {
  const p = tokenFilePath('/tmp/s', 'http://localhost:4222', 'tok');
  assert.ok(p.includes(join('/tmp/s', 'http%3A%2F%2Flocalhost%3A4222')));
  assert.ok(p.endsWith(`${shortHash('tok')}.json`));
});

// ---- helpers -------------------------------------------------------------------------

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

const ORIGIN = 'http://localhost:4222';
const TOKEN = 'access-token-1';
const PAYLOAD = { userHandler: 'uh_1', accessToken: TOKEN, refreshToken: 'rt_1', auBackUrl: 'http://au' };

async function seedSaveTemp(dir) {
  const handlers = createSaveTempHandlers({ storageDir: dir });
  const res = fakeRes();
  await handlers.save({ body: { path: encodeURIComponent(ORIGIN), fileName: `${shortHash(TOKEN)}.json`, data: PAYLOAD } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  return handlers;
}

// ---- save / check handlers -----------------------------------------------------------

test('save writes the file au@back would find; check validates by origin+token', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feat-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const handlers = await seedSaveTemp(dir);
  const onDisk = JSON.parse(await readFile(tokenFilePath(dir, ORIGIN, TOKEN), 'utf8'));
  assert.equal(onDisk.userHandler, 'uh_1');

  const ok = fakeRes();
  await handlers.check({ body: { hostOrigin: ORIGIN, data: { accessToken: TOKEN } } }, ok);
  assert.deepEqual(ok.body, { validationResult: true });

  const badOrigin = fakeRes();
  await handlers.check({ body: { hostOrigin: 'http://other:1', data: { accessToken: TOKEN } } }, badOrigin);
  assert.deepEqual(badOrigin.body, { validationResult: false });

  const badToken = fakeRes();
  await handlers.check({ body: { hostOrigin: ORIGIN, data: { accessToken: 'nope' } } }, badToken);
  assert.deepEqual(badToken.body, { validationResult: false });

  const missing = fakeRes();
  await handlers.save({ body: { fileName: 'x.json' } }, missing);
  assert.equal(missing.statusCode, 400);
});

// ---- validation middleware -----------------------------------------------------------

test('middleware: 401 without/with-unknown Bearer, next() with x-user-handler on hit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feat-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await seedSaveTemp(dir);

  const mw = createAuthMiddleware({ storageDir: dir, publicPaths: ['/healthz'] });
  const nextCalls = [];

  const noHeader = fakeRes();
  await mw({ method: 'GET', url: '/api/data', headers: {} }, noHeader, () => nextCalls.push('noHeader'));
  assert.equal(noHeader.statusCode, 401);

  const unknown = fakeRes();
  await mw({ method: 'GET', url: '/api/data', headers: { authorization: 'Bearer wrong' } }, unknown, () => {});
  assert.equal(unknown.statusCode, 401);

  const hitReq = { method: 'GET', url: '/api/data', headers: { authorization: `Bearer ${TOKEN}`, 'x-web-host-url': ORIGIN } };
  const hit = fakeRes();
  await mw(hitReq, hit, () => nextCalls.push('hit'));
  assert.equal(nextCalls.length, 1); // only the hit reaches next()
  assert.equal(hitReq.headers['x-user-handler'], 'uh_1');

  const pub = fakeRes();
  await mw({ method: 'GET', url: '/healthz', headers: {} }, pub, () => nextCalls.push('public'));
  assert.equal(nextCalls.length, 2);

  const options = fakeRes();
  await mw({ method: 'OPTIONS', url: '/api/data', headers: {} }, options, () => nextCalls.push('options'));
  assert.equal(nextCalls.length, 3);
});

test('middleware reads Origin header as fallback and negative-caches misses', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feat-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await seedSaveTemp(dir);

  const cache = new Map();
  const mw = createAuthMiddleware({ storageDir: dir, cache });
  const req = { method: 'GET', url: '/x', headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN } };
  await mw(req, fakeRes(), () => {});
  assert.equal(req.headers['x-user-handler'], 'uh_1');

  const miss = fakeRes();
  await mw({ method: 'GET', url: '/x', headers: { authorization: 'Bearer miss', origin: ORIGIN } }, miss, () => {});
  assert.equal(miss.statusCode, 401);
  assert.equal(cache.get(tokenFilePath(dir, ORIGIN, 'miss')), null);
});

test('pushed token validates immediately through the shared cache (negative entry refreshed)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feat-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cache = new Map();
  const mw = createAuthMiddleware({ storageDir: dir, cache });
  const handlers = createSaveTempHandlers({ storageDir: dir, cache });
  const token2 = 'late-token';

  const before = fakeRes();
  await mw({ method: 'GET', url: '/x', headers: { authorization: `Bearer ${token2}`, 'x-web-host-url': ORIGIN } }, before, () => {});
  assert.equal(before.statusCode, 401); // negative-cached

  await handlers.save({ body: { path: encodeURIComponent(ORIGIN), fileName: `${shortHash(token2)}.json`, data: { ...PAYLOAD, accessToken: token2 } } }, fakeRes());

  const after = { method: 'GET', url: '/x', headers: { authorization: `Bearer ${token2}`, 'x-web-host-url': ORIGIN } };
  await mw(after, fakeRes(), () => {});
  assert.equal(after.headers['x-user-handler'], 'uh_1');
});

// ---- attach (loader entry shape) ------------------------------------------------------

test('attachAuth mounts middleware + ingest routes on a fake app', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feat-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mounted = { uses: [], posts: [] };
  const app = {
    use: (mw) => mounted.uses.push(mw),
    post: (path, h) => mounted.posts.push([path, h]),
  };
  attachAuth(app, { storage_dir: dir });
  assert.equal(mounted.uses.length, 1);
  assert.deepEqual(mounted.posts.map(([p]) => p).sort(), ['/save-temp/check', '/save-temp/save']);

  // the ingest endpoint is public: no auth needed to receive au's push
  const saveHandler = mounted.posts.find(([p]) => p === '/save-temp/save')[1];
  const res = fakeRes();
  await saveHandler({ body: { path: encodeURIComponent(ORIGIN), fileName: `${shortHash(TOKEN)}.json`, data: PAYLOAD } }, res);
  assert.equal(res.statusCode, 200);

  // and the mounted middleware now accepts the token
  const req = { method: 'GET', url: '/x', headers: { authorization: `Bearer ${TOKEN}`, 'x-web-host-url': ORIGIN } };
  await mounted.uses[0](req, fakeRes(), () => {});
  assert.equal(req.headers['x-user-handler'], 'uh_1');
});

test('attachAuth rejects a malformed endpoint (loader logs + skips)', () => {
  assert.throws(() => attachAuth({ use() {}, post() {} }, { endpoint: 'no-slash' }), /bad endpoint/);
});

// ---- file-format parity with the platform ---------------------------------------------

test('file name matches the au@back / doro@back convention', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feat-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // what doro's /save-temp would have on disk
  const doroStyle = join(dir, 'http%3A%2F%2Flocalhost%3A4222', `${shortHash(TOKEN)}.json`);
  await mkdir(join(dir, 'http%3A%2F%2Flocalhost%3A4222'), { recursive: true });
  await writeFile(doroStyle, JSON.stringify(PAYLOAD), 'utf8');

  const mw = createAuthMiddleware({ storageDir: dir });
  const req = { method: 'GET', url: '/x', headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN } };
  await mw(req, fakeRes(), () => {});
  assert.equal(req.headers['x-user-handler'], 'uh_1');
});
