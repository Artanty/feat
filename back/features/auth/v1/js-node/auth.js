/**
 * auth feature — consumer-side token validation + save-temp ingest (js-node).
 *
 * Contract: back/spec/auth.md. Mounted via the backend-slots loader
 * (FEAT_AUTH_SLOT row; attach(app, settings) with the FEAT_AUTH_* env rows as
 * lowercased settings) or vendored + attached directly:
 *
 *     import { attachAuth } from './auth.js';
 *     attachAuth(app, { storage_dir: 'storage', endpoint: '/save-temp' });
 *
 * What attach registers on the Express-shaped app:
 *   1. validation middleware (app.use): Authorization: Bearer <token> is validated
 *      LOCALLY against the save-temp file au@back pushed at login —
 *      <storageDir>/<encodeURIComponent(origin)>/<shortHash(token)>.json — hit sets
 *      x-user-handler on the request, miss answers 401 JSON. OPTIONS + public paths
 *      pass through. No request to au is ever made (owner's requirement).
 *   2. POST <endpoint>/save + POST <endpoint>/check — the au@back /token-share/share
 *      push contract (shapes shared with doro@back routes/saveTempRoutes.ts).
 *
 * shortHash = md5 hex[0:16] — SHARED IDENTITY with au@back / doro@back; the file
 * names this module reads are the ones those services write. No dependencies.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

export function shortHash(input) {
  return createHash('md5').update(String(input)).digest('hex').substring(0, 16);
}

/** doro's sanitizePath: strip .., keep [\w\-.%], collapse slashes, trim ends. */
export function sanitizePath(input) {
  return String(input)
    .replace(/\.\./g, '')
    .replace(/[^\w\-.%]/g, '_')
    .replace(/\/+/g, '/')
    .replace(/^\/|\/$/g, '');
}

/** Pure: absolute-ish file path for an origin+token pair. */
export function tokenFilePath(storageDir, origin, token) {
  return join(storageDir, sanitizePath(encodeURIComponent(origin)), `${sanitizePath(shortHash(token))}.json`);
}

async function ensureDir(dirPath) {
  try {
    await fs.mkdir(dirPath, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
}

/**
 * Validation middleware factory. opts: { storageDir, publicPaths?: string[] }.
 * Express-shaped (req, res, next); reads req.headers, writes req.headers — portable
 * across express 4 / the raw-node adapters hosts use.
 */
export function createAuthMiddleware(opts = {}) {
  const storageDir = opts.storageDir || 'storage';
  const publicPaths = (opts.publicPaths || []).map((p) => String(p));
  // filePath -> parsed data (negative-cached as null; /save refreshes via the shared store)
  const cache = opts.cache || new Map();

  function isPublic(url) {
    const u = String(url || '').split('?')[0];
    return publicPaths.some((p) => u === p || u.startsWith(`${p}/`) || u.startsWith(p));
  }

  return async function authMiddleware(req, res, next) {
    try {
      if (req.method === 'OPTIONS' || isPublic(req.url || req.originalUrl)) return next();

      const header = String(req.headers['authorization'] || '');
      const m = /^Bearer\s+(.+)$/i.exec(header.trim());
      if (!m) return res.status(401).json({ message: 'unauthorized' });
      const token = m[1].trim();

      const origin = req.headers['x-web-host-url'] || req.headers.origin || '';
      if (!origin) return res.status(401).json({ message: 'unauthorized' });

      const filePath = tokenFilePath(storageDir, origin, token);
      let data = cache.get(filePath);
      if (data === undefined) {
        try {
          data = JSON.parse(await fs.readFile(filePath, 'utf8'));
          cache.set(filePath, data);
        } catch {
          cache.set(filePath, null); // negative cache; /save invalidates on push
          data = null;
        }
      }
      if (!data || data.accessToken !== token) {
        return res.status(401).json({ message: 'unauthorized' });
      }
      req.headers['x-user-handler'] = data.userHandler;
      return next();
    } catch (e) {
      return next(e);
    }
  };
}

/**
 * Save-temp handlers factory. opts: { storageDir }. Returns { save(req,res), check(req,res) }
 * — plain express-shaped POST handlers (host body parser required).
 */
export function createSaveTempHandlers(opts = {}) {
  const storageDir = opts.storageDir || 'storage';
  const cache = opts.cache || new Map(); // shared with the middleware when passed

  return {
    async save(req, res) {
      try {
        const { path: rawPath, fileName, data } = req.body || {};
        if (!rawPath || !fileName || !data) {
          return res.status(400).json({ message: 'path, fileName and data are required' });
        }
        const safePath = sanitizePath(String(rawPath));
        const safeFileName = sanitizePath(String(fileName));
        const storagePath = join(safePath, safeFileName);
        const filePath = join(storageDir, storagePath);
        await ensureDir(join(storageDir, safePath));
        await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
        cache.set(filePath, data); // refresh the validation cache on push
        return res.json({ success: true, message: 'Data saved successfully', storagePath });
      } catch (error) {
        console.error('[feat-auth] save failed:', error?.message ?? error);
        return res.status(500).json({ message: 'Failed to save data' });
      }
    },

    async check(req, res) {
      try {
        const { hostOrigin, data } = req.body || {};
        const token = data && data.accessToken;
        if (!hostOrigin || !token) return res.json({ validationResult: false });
        const filePath = tokenFilePath(storageDir, hostOrigin, token);
        try {
          const stored = JSON.parse(await fs.readFile(filePath, 'utf8'));
          return res.json({ validationResult: stored.accessToken === token });
        } catch {
          return res.json({ validationResult: false });
        }
      } catch (error) {
        console.error('[feat-auth] check failed:', error?.message ?? error);
        return res.status(500).json({ message: 'Failed to check data' });
      }
    },
  };
}

function misconfigured(detail) {
  const err = new Error(`auth misconfigured: ${detail}`);
  err.status = 500;
  return err;
}

/**
 * Register middleware + ingest routes on the consumer's app (legacy attach entry,
 * back/spec/backend-slots.md). Throws at mount time on bad settings — the loader
 * logs + skips, the feature stays dormant.
 */
export function attachAuth(app, settings = {}) {
  const endpoint = (settings.endpoint ?? '/save-temp').trim() || '/save-temp';
  if (!/^\/[\w\-./]*$/.test(endpoint)) throw misconfigured(`bad endpoint "${endpoint}"`);

  const storageDir = (settings.storage_dir ?? settings.storageDir ?? 'storage').trim() || 'storage';
  const publicPaths = String(settings.public_paths ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  publicPaths.push(endpoint); // the ingest routes must never require a token

  // one store: the middleware reads it, /save refreshes it — a pushed token
  // validates immediately even after a negative cache entry
  const cache = new Map();
  const middleware = createAuthMiddleware({ storageDir, publicPaths, cache });
  const handlers = createSaveTempHandlers({ storageDir, cache });

  app.use(middleware);
  app.post(`${endpoint}/save`, handlers.save);
  app.post(`${endpoint}/check`, handlers.check);
  return { middleware, handlers };
}

/** Standard backend-feature entry: settings from the loader. */
export function attach(app, settings = {}) {
  return attachAuth(app, settings);
}
