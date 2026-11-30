/**
 * callback feature — env-defined outbound request fired after a successful (2xx)
 * trigger response (js-node).
 *
 * Contract: back/spec/callback.md. Consumers load this via the backend-slots loader
 * (FEAT_CALLBACK_SLOT row; attach(app, settings) with the FEAT_CALLBACK_* env rows as
 * lowercased settings) or vendor + attach directly:
 *
 *     import { attachCallback } from './callback.js';
 *     attachCallback(app, { endpoint: '/add-event', target: 'https://tik/updateEventsState', ... });
 *
 * Trigger = FEAT_CALLBACK_ENDPOINT path: middleware calls next() immediately, then on
 * res 'finish' with a 2xx status fires the outbound request fire-and-forget (never
 * awaited, never throws — failures logged as [feat-callback]). Placeholders:
 * ${UPPER_SNAKE} env refs (same as req) resolved first; {{$now}} → current time string
 * at fire time (the v1 state-hash). No dependencies: pure logic + Express-shaped mw.
 */
const HOP_HEADERS = new Set(['connection', 'content-length', 'transfer-encoding', 'host', 'accept-encoding']);
const ALLOWED_METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const DEFAULT_TIMEOUT_S = 5;

function misconfigured(detail) {
  const err = new Error(`callback misconfigured: ${detail}`);
  err.status = 500;
  return err;
}

/**
 * Resolve `${NAME}` references against the env BEFORE {{$now}} substitution, so shared
 * values live in ONE row (e.g. FEAT_CALLBACK_TARGET = ${TIK_URL}/updateEventsState).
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

/** Replace {{$now}} with the fire-time string; any other {{name}} → misconfigured. */
function substitute(template, now) {
  const missing = new Set();
  const out = template.replace(/\{\{\s*\$?([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key) => {
    if (key === 'now') return now;
    missing.add(key);
    return '';
  });
  if (missing.size > 0) {
    throw misconfigured(`unknown placeholder {{${[...missing].sort().join(', ')}}} (v1 supports only {{$now}})`);
  }
  return out;
}

/** Build { url, method, headers, body, timeoutS } from the settings. Pure. */
export function buildCallbackRequest(settings, now = new Date().toISOString()) {
  const env = settings.env ?? process.env;
  const target = (settings.target ?? '').trim();
  if (target === '') throw misconfigured('FEAT_CALLBACK_TARGET is required');

  const method = (settings.method ?? 'post').toLowerCase();
  if (!ALLOWED_METHODS.includes(method)) throw misconfigured(`method must be ${ALLOWED_METHODS.join('|')}`);

  const url = substitute(expandEnvRefs(target, env), now);
  if (!/^https?:\/\//i.test(url)) throw misconfigured('target must be http(s)');

  let headers = {};
  const headersRaw = (settings.headers ?? '').trim();
  if (headersRaw !== '') {
    try {
      headers = JSON.parse(substitute(expandEnvRefs(headersRaw, env), now));
    } catch (e) {
      if (e.status) throw e;
      throw misconfigured(`headers is not valid JSON (${e.message})`);
    }
    if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
      throw misconfigured('headers must be a JSON object');
    }
  }
  headers = Object.fromEntries(
    Object.entries(headers).filter(([k]) => !HOP_HEADERS.has(String(k).toLowerCase()))
  );

  // absent _BODY = the default state-hash payload: a bare JSON string of the current time
  const bodyRaw = (settings.body ?? '{{$now}}').trim();
  let body;
  if (method !== 'get' && bodyRaw !== '') {
    const substituted = substitute(expandEnvRefs(bodyRaw, env), now);
    try {
      const parsed = JSON.parse(substituted);
      body = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch {
      body = substituted; // non-JSON string template forwarded verbatim
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }

  let timeoutS = DEFAULT_TIMEOUT_S;
  const timeoutRaw = (settings.timeout_s ?? settings.timeoutS ?? '').trim();
  if (timeoutRaw !== '') {
    const n = Number(timeoutRaw);
    if (!Number.isInteger(n) || n <= 0) throw misconfigured('timeout_s must be a positive integer');
    timeoutS = n;
  }

  return { url, method, headers, body, timeoutS };
}

/**
 * Fire one outbound request. Fire-and-forget by contract: resolves false + logs on any
 * failure, never throws. The outbound response is discarded (status logged).
 */
export async function fireCallback(request, opts = {}) {
  const doFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutS * 1000);
  try {
    const res = await doFetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    });
    await res.arrayBuffer(); // drain; the response is deliberately discarded
    console.log(`[feat-callback] fired -> ${request.method} ${request.url} (HTTP ${res.status})`);
    return true;
  } catch (e) {
    console.error(`[feat-callback] failed -> ${request.method} ${request.url}: ${e?.message ?? e}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Core middleware — mounts semantics without Express: calls next() immediately, fires on
 * res 'finish' with a 2xx status. The request is rebuilt per fire so {{$now}} is fresh.
 */
export function createCallbackMiddleware(opts = {}) {
  const doFetch = opts.fetchImpl;
  const settings = opts.settings ?? {};
  return (req, res, next) => {
    res.on('finish', () => {
      const status = res.statusCode;
      if (status < 200 || status >= 300) return;
      try {
        const request = buildCallbackRequest(settings);
        void (doFetch ? fireCallback(request, { fetchImpl: doFetch }) : fireCallback(request));
      } catch (e) {
        console.error(`[feat-callback] skip (${req.method} ${req.originalUrl ?? req.url}):`, e?.message ?? e);
      }
    });
    next();
  };
}

/**
 * Register the trigger middleware on the consumer's Express app:
 * app.use(<endpoint>, mw). Throws at mount time on missing endpoint/target or any
 * other misconfiguration — the loader logs + skips, the feature stays dormant.
 */
export function attachCallback(app, settings = {}) {
  const endpoint = (settings.endpoint ?? '').trim();
  if (endpoint === '') throw misconfigured('FEAT_CALLBACK_ENDPOINT is required');
  buildCallbackRequest(settings); // validate once at attach; per-fire rebuild keeps {{$now}} fresh
  const mw = createCallbackMiddleware({ settings });
  app.use(endpoint, mw);
  return mw;
}

/** Standard backend-feature entry (back/spec/backend-slots.md): settings from the loader. */
export function attach(app, settings = {}) {
  return attachCallback(app, settings);
}
