/**
 * deploy-verify feature — post-deploy prod-URL version verifier (js-node, v2).
 *
 * Contract: back/spec/deploy-verify.md. Filled into a host's `route` slot by the
 * backend-slots loader (FEAT_DEPLOY_VERIFY_SLOT=route; optional
 * FEAT_DEPLOY_VERIFY_MOUNT=<path|true> override). The host is expected to be the
 * stat backend itself (the terminal event posts to ${STAT_URL}/add-event), but
 * the feature carries no stat-side knowledge beyond the target URL.
 *
 * POST /deploy-verify {projectId, namespace, tagVersion, url, workflowRunId?}
 * starts a fire-and-forget job: poll GET <url>/version.json (cache-busted)
 * every FEAT_DEPLOY_VERIFY_INTERVAL_MS until it serves tagVersion — then fire
 * the terminal RUNTIME_START event with runUrl=<prod url> (stat renders its
 * green "deploy live" row + the live-web link). Timeout → same stage with
 * isError + error. One loop per (projectId, namespace, tagVersion); the route
 * responds 202 before the first poll. No dependencies: pure logic + fetch.
 */

export const kind = 'route';
export const defaultMount = '/deploy-verify';

const DEFAULT_INTERVAL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_FETCH_TIMEOUT_S = 10;
const DEFAULT_BACKOFF_MS = [1000, 3000];
const MIN_INTERVAL_MS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function misconfigured(detail) {
  const err = new Error(`deploy-verify misconfigured: ${detail}`);
  err.status = 500;
  return err;
}

/** Same ${ENV} expansion as stat-event — the default target lives in ONE row:
 * FEAT_DEPLOY_VERIFY_TARGET=${STAT_URL}/add-event. Unset ref → misconfigured. */
function expandEnvRefs(template, env) {
  return template.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => {
    const value = env[name];
    if (typeof value !== 'string' || value.trim() === '') {
      throw misconfigured(`references unset env ${name}`);
    }
    return value.trim();
  });
}

/**
 * Build {target, intervalMs, timeoutMs, fetchTimeoutS} from env. Pure; throws
 * on misconfiguration. Clamp interval to >=1s (a hot loop would hammer prod).
 *
 * v2: a RELATIVE target (leading '/') is supported — the feature's natural host
 * is the stat backend itself, and `FEAT_DEPLOY_VERIFY_TARGET=/add-event` then
 * means "my own /add-event". Resolved against the process's own listening port
 * (PORT env; hosts like Render/VH always set it), so no absolute self-URL row
 * has to be kept in sync with where stat happens to live.
 */
export function buildVerifyConfig(env = process.env) {
  const read = (name) => (env[name] ?? '').trim();

  const int = (name, fallback) => {
    const raw = read(name);
    if (raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw misconfigured(`${name} must be a positive number`);
    return Math.floor(n);
  };

  let target = expandEnvRefs(read('FEAT_DEPLOY_VERIFY_TARGET') || '${STAT_URL}/add-event', env);
  if (target.startsWith('/')) {
    const port = int('PORT', 3230);
    target = `http://localhost:${port}${target}`;
  }
  if (!/^https?:\/\//i.test(target)) throw misconfigured(`target must be http(s) or start with '/', got '${target}'`);

  const intervalMs = Math.max(MIN_INTERVAL_MS, int('FEAT_DEPLOY_VERIFY_INTERVAL_MS', DEFAULT_INTERVAL_MS));
  const timeoutMs = Math.max(intervalMs, int('FEAT_DEPLOY_VERIFY_TIMEOUT_MS', DEFAULT_TIMEOUT_MS));
  const fetchTimeoutS = int('FEAT_DEPLOY_VERIFY_FETCH_TIMEOUT_S', DEFAULT_FETCH_TIMEOUT_S);
  return { target, intervalMs, timeoutMs, fetchTimeoutS };
}

/**
 * Validate the trigger body. Returns the normalized job request, or a 400-style
 * Error naming the first problem. workflowRunId/commitMessage stay optional —
 * omitted downstream when blank (stat stores NULL, not empty string).
 */
export function parseVerifyRequest(body = {}) {
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const projectId = str(body.projectId);
  const namespace = str(body.namespace);
  const tagVersion = str(body.tagVersion);
  const url = str(body.url);
  const workflowRunId = str(body.workflowRunId);

  if (projectId === '') return badRequest('projectId is required');
  if (namespace === '') return badRequest('namespace is required');
  if (tagVersion === '') return badRequest('tagVersion is required');
  if (!/^https?:\/\//i.test(url)) return badRequest(`url must be http(s), got '${url || '<empty>'}'`);
  const normalizedUrl = url.replace(/\/+$/, '');

  return { projectId, namespace, tagVersion, url: normalizedUrl, workflowRunId };
}

function badRequest(detail) {
  const err = new Error(detail);
  err.status = 400;
  return err;
}

/** <url>/version.json with a cache-buster — a CDN must never serve it stale. */
export function versionJsonUrl(url, now = Date.now()) {
  return `${url.replace(/\/+$/, '')}/version.json?_=${now}`;
}

/**
 * One poll attempt: fetch version.json, resolve the served tag_version or null
 * (non-200 / bad JSON / network error — all just "not yet"). Never throws.
 */
export async function pollVersion(url, opts = {}) {
  const doFetch = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (opts.fetchTimeoutS ?? DEFAULT_FETCH_TIMEOUT_S) * 1000);
  try {
    const res = await doFetch(versionJsonUrl(url, opts.now), { signal: controller.signal });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.tag_version === 'string' ? body.tag_version.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run one verify job to completion: poll until tag_version matches or the
 * budget is spent, then fire the terminal RUNTIME_START event (with retries,
 * stat-event style — never throws). Returns the finished job record.
 * opts: {fetchImpl, sleepFn, nowFn} — test injection points.
 */
export async function runVerifyJob(request, config, opts = {}) {
  const doFetch = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const doSleep = opts.sleepFn ?? sleep;
  const nowFn = opts.nowFn ?? Date.now;

  const job = { ...request, startedAt: nowFn(), attempts: 0, lastSeen: null, status: 'polling' };
  const deadline = job.startedAt + config.timeoutMs;
  let first = true;
  while (nowFn() < deadline) {
    if (!first) await doSleep(config.intervalMs);
    first = false;
    job.attempts += 1;
    job.lastSeen = await pollVersion(job.url, {
      fetchImpl: doFetch,
      fetchTimeoutS: config.fetchTimeoutS,
      now: nowFn(),
    });
    if (job.lastSeen === job.tagVersion) {
      job.status = 'verified';
      break;
    }
  }
  if (job.status === 'polling') job.status = 'timeout'; // budget spent without a match

  const event = terminalEvent(job);
  await fireEvent(config.target, event, { fetchImpl: doFetch });
  console.log(`[feat-deploy-verify] ${job.status} ${job.projectId}/${job.namespace}@${job.tagVersion} after ${job.attempts} poll(s), last seen '${job.lastSeen}'`);
  return job;
}

/** The stat payload: green "deploy live" row for the match, a failing one for
 * the timeout — runUrl carries the prod web link either way. */
export function terminalEvent(job) {
  const payload = {
    projectId: job.projectId,
    namespace: job.namespace,
    stage: 'RUNTIME_START',
    eventData: job.tagVersion,
    runUrl: job.url,
  };
  if (job.workflowRunId !== '') payload.workflowRunId = job.workflowRunId;
  if (job.status === 'verified') return { payload };
  payload.isError = true;
  payload.error = `deploy-verify timeout after ${job.attempts} poll(s): prod served '${job.lastSeen ?? 'no version.json'}', expected '${job.tagVersion}'`;
  return { payload };
}

/** POST with retries (1s/3s backoff — covers a cold stat instance). Resolves
 * true/false, NEVER throws: the report is telemetry, never deploy-critical. */
export async function fireEvent(url, { payload }, opts = {}) {
  const doFetch = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const retries = opts.retries ?? DEFAULT_BACKOFF_MS.length;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const body = JSON.stringify(payload);

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 1000);
    try {
      const res = await doFetch(url, {
        method: 'post',
        headers: { 'content-type': 'application/json' },
        body,
      });
      if (res.status >= 200 && res.status < 300) return true;
      console.error(`[feat-deploy-verify] event attempt ${attempt + 1} -> HTTP ${res.status}`);
    } catch (e) {
      console.error(`[feat-deploy-verify] event attempt ${attempt + 1} -> ${e?.message ?? e}`);
    }
  }
  console.error(`[feat-deploy-verify] giving up after ${retries + 1} attempts -> POST ${url}`);
  return false;
}

/** Accumulate a JSON request body (works with or without express.json upstream). */
function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw === '' ? {} : JSON.parse(raw));
      } catch (e) {
        reject(badRequest(`invalid JSON body: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Build the (req, res) route handler around a job registry. The registry keys
 * by projectId|namespace|tagVersion: a re-trigger while a job polls returns the
 * SAME jobId (no second loop); a finished job never re-runs (the deploy that
 * finished it already reported).
 */
export function createDeployVerifyHandler(opts = {}) {
  const env = opts.env ?? process.env;
  const jobs = opts.jobs ?? new Map();
  const run = opts.runJob ?? runVerifyJob;
  let seq = 0;

  return async (req, res) => {
    res.set('access-control-allow-origin', '*');
    try {
      const parsed = parseVerifyRequest(await readBody(req)); // returns a 400-style Error on bad input
      if (parsed instanceof Error) throw parsed;
      const request = parsed;
      const key = `${request.projectId}|${request.namespace}|${request.tagVersion}`;
      const existing = jobs.get(key);

      if (existing) {
        res.status(existing.status === 'polling' ? 202 : 200);
        res.json({ jobId: existing.id, status: existing.status === 'polling' ? 'already-polling' : existing.status });
        return;
      }

      const config = buildVerifyConfig(env); // throws misconfigured → 500 below
      const job = { id: `dv-${++seq}`, key, ...request, status: 'polling' };
      jobs.set(key, job);
      res.status(202);
      res.json({ jobId: job.id, status: 'polling' });

      // fire-and-forget; the registry row is replaced with the finished record
      run(request, config, opts.runOpts ?? {}).then((finished) => jobs.set(key, { ...job, ...finished }));
    } catch (e) {
      res.status(e.status ?? 500);
      res.json({ error: e.message });
    }
  };
}

export const routes = { 'POST /': createDeployVerifyHandler() };
