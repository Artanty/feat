/**
 * stat-event feature — 'runtime started' boot report to a stat backend (js-node).
 *
 * Contract: back/spec/stat-event.md. Consumers load this via the backend-slots
 * loader (FEAT_STAT_EVENT_SLOT row; attach(app, settings) fires ONCE at mount =
 * backend init phase) or vendor + attach directly:
 *
 *     import { attachStatEvent } from './stat-event.js';
 *     await attachStatEvent(app, {});
 *
 * The event's identity comes from the serf-injected deploy envs (PROJECT_ID /
 * NAMESPACE / TAG_VERSION / WORKFLOW_RUN_ID / COMMIT in the deployed .env) — the
 * feature itself is pure config: WHERE to send is FEAT_STAT_EVENT_TARGET (default
 * ${STAT_URL}/add-event), WHAT stage is FEAT_STAT_EVENT_STAGE (default RUNTIME_START).
 * stat groups the event into its deploy run card by (projectId, namespace, tag).
 *
 * Fire-and-forget with retries: never awaited by the host boot, never throws —
 * failures are logged as [feat-stat-event] and forgotten (the deploy itself is
 * NOT telemetry-critical). No dependencies: pure logic + fetch.
 */
const DEFAULT_TIMEOUT_S = 10;
const DEFAULT_STAGE = 'RUNTIME_START';
const DEFAULT_BACKOFF_MS = [1000, 3000];
// the getVersion() placeholder for "no TAG_VERSION row" — a local/dev boot, not a deploy
const NON_DEPLOY_VERSIONS = new Set(['', '0.0.0.0']);

function misconfigured(detail) {
  const err = new Error(`stat-event misconfigured: ${detail}`);
  err.status = 500;
  return err;
}

/**
 * Resolve `${NAME}` references against the env (same expansion as req/callback),
 * so the default target can live in ONE row: FEAT_STAT_EVENT_TARGET=${STAT_URL}/add-event.
 * Unset referenced env → misconfigured naming the env.
 */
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
 * Build { url, stage, payload, timeoutS } from the settings + deploy identity envs.
 * Pure; throws on misconfiguration (no usable target). The payload omits empty
 * optional fields so the stat INSERT stores NULLs, not empty strings.
 */
export function buildStatEventRequest(settings = {}, env = process.env) {
  const targetRaw = (settings.target ?? '${STAT_URL}/add-event').trim();
  const url = expandEnvRefs(targetRaw, env);
  if (!/^https?:\/\//i.test(url)) throw misconfigured(`target must be http(s), got '${url}'`);

  const stage = (settings.stage ?? '').trim() || DEFAULT_STAGE;

  let timeoutS = DEFAULT_TIMEOUT_S;
  const timeoutRaw = (settings.timeout_s ?? settings.timeoutS ?? '').trim();
  if (timeoutRaw !== '') {
    const n = Number(timeoutRaw);
    if (!Number.isInteger(n) || n <= 0) throw misconfigured(`timeout_s must be a positive integer`);
    timeoutS = n;
  }

  const payload = {
    projectId: `${(env.PROJECT_ID ?? '').trim()}@github`,
    namespace: (env.NAMESPACE ?? '').trim(),
    stage,
    eventData: (env.TAG_VERSION ?? '').trim(),
  };
  const workflowRunId = (env.WORKFLOW_RUN_ID ?? '').trim();
  if (workflowRunId !== '') payload.workflowRunId = workflowRunId;
  const commit = (env.COMMIT ?? '').trim();
  if (commit !== '') payload.commitMessage = commit;

  return { url, stage, payload, timeoutS };
}

/**
 * Why this boot is not a deploy worth reporting: missing identity envs, or a
 * TAG_VERSION that is the local-dev placeholder. Null = report it. Evaluated
 * BEFORE target validation — a local boot is skipped quietly, never flagged as
 * misconfigured for also lacking STAT_URL.
 */
export function identitySkipReason(env = process.env) {
  if ((env.PROJECT_ID ?? '').trim() === '') return 'PROJECT_ID is not set (no serf deploy identity)';
  if ((env.NAMESPACE ?? '').trim() === '') return 'NAMESPACE is not set (no serf deploy identity)';
  const tag = (env.TAG_VERSION ?? '').trim();
  if (NON_DEPLOY_VERSIONS.has(tag)) return `TAG_VERSION '${tag}' is not a deployed tag (local boot)`;
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST the event with retries (default 2 retries, 1s/3s backoff — covers a cold
 * stat instance waking while its own deploy swaps instances). Resolves true/false,
 * NEVER throws. opts: { fetchImpl, retries, backoffMs } (test injection points).
 */
export async function fireStatEvent(request, opts = {}) {
  const doFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const retries = opts.retries ?? DEFAULT_BACKOFF_MS.length;
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const body = JSON.stringify(request.payload);

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 1000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutS * 1000);
    try {
      const res = await doFetch(request.url, {
        method: 'post',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
      });
      await res.arrayBuffer(); // drain; the response is deliberately discarded
      if (res.status >= 200 && res.status < 300) {
        console.log(`[feat-stat-event] fired -> POST ${request.url} (HTTP ${res.status})`);
        return true;
      }
      // 4xx will not heal on retry (validation/auth) — but the next attempt is
      // cheap and the log below names it; keep the loop simple and retry anyway
      console.error(`[feat-stat-event] attempt ${attempt + 1} -> HTTP ${res.status}`);
    } catch (e) {
      console.error(`[feat-stat-event] attempt ${attempt + 1} -> ${e?.message ?? e}`);
    } finally {
      clearTimeout(timer);
    }
  }
  console.error(`[feat-stat-event] giving up after ${retries + 1} attempts -> POST ${request.url}`);
  return false;
}

/**
 * Standard backend-feature entry (back/spec/backend-slots.md): validate the config
 * at mount time (loader logs + skips on throw = dormant), then fire the boot event
 * fire-and-forget. A boot WITHOUT deploy identity (local dev) logs + skips quietly —
 * that is a supported state, not a misconfiguration. Returns the fire promise so
 * direct vendors can await it; the loader ignores it.
 */
export function attachStatEvent(app, settings = {}, opts = {}) {
  const env = opts.env ?? settings.env ?? process.env;
  const skip = identitySkipReason(env); // local boot → quiet skip, before any config validation
  if (skip) {
    console.warn(`[feat-stat-event] skip: ${skip}`);
    return Promise.resolve(false);
  }
  const request = buildStatEventRequest(settings, env); // throws on bad target/timeout
  return fireStatEvent(request, opts);
}

/** Loader entry — legacy attach form, works on stat's loader v3/v4 alike. */
export function attach(app, settings = {}) {
  return attachStatEvent(app, settings);
}
