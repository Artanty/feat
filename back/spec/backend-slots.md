# backend-slots — feature spec (SDD contract)

When to use: a BACKEND project hosts feat backend features (req, get-updates, later
middleware features like an auth-interceptor) and must not know feature specifics.
WHO fills a slot is CONFIG (env rows); WHERE each slot sits is HOST CODE; a FEATURE
declares its kind + defaults. This is the backend twin of the frontend FeatureSlot
pattern (know/entries/feature-slots.md).

Spec-driven rule: **this file is the contract**. Tests (`back/test/backend-slots.test.mjs`)
pin it; any-language implementations pass when they satisfy both. js-node first (`py`
when a Flask consumer needs it).

## Concept inversion

WITHOUT slots, the app hardcodes the feature:
`import { attachReq } from './features/req/req.js'; attachReq(app);` — the project knows
the feature. WITH slots the app knows only the slot call:

```js
import { mountBackendFeatures } from './features/loader.js';
await mountBackendFeatures(app);   // mounts whatever the deploy config says
```

## Config (env rows, read at mount time)

The SLOT row is the toggle — absent/empty = the feature stays dormant:

    FEAT_<ID>_SLOT=<slotName>     # required: which slot the feature fills
    FEAT_<ID>_VERSION=vN|latest   # optional (v4): version pin; default latest
    FEAT_<ID>_MOUNT=<path|true>   # route slot only, optional: path override;
                                  #   `true` = the feature's defaultMount (canonical)
    FEAT_<ID>_<SETTING>           # extra feature settings, passed verbatim
    FEAT_URL=<feat host>          # remote resolution base for not-vendored features

- `<ID>` upper snake (`REQ`, `GET_UPDATES`), `<id>` = ID lowercased with underscores →
  hyphens (`req`, `get-updates`) — the vendored dir name. Avoid mounted IDs that are
  underscore-prefixes of each other (`GET` vs `GET_UPDATES` — settings collision).
- A feature's CANONICAL endpoint path is declared by the feature itself
  (`defaultMount`) — projects standardize on `=true` (or omit `_MOUNT` entirely) so the
  path is identical everywhere; an explicit path is a deliberate local override.
- Slots are lowercase names. `route` is the built-in slot (HTTP endpoints). Every
  other slot name is a HOST-DEFINED anchor (see Loader semantics).

## Feature entries (contract for every backend feature)

A js-node feature module exports exactly ONE of:

```js
// 1. route feature (v3)
export const kind = 'route';
export const defaultMount = '/get-updates';          // canonical path
export const routes = { 'GET /': (req, res) => … };  // '<METHOD> <relative-path>' keys

// 2. middleware feature (v3) — e.g. an auth-interceptor
export const kind = 'middleware';
export const middleware = (req, res, next) => …;

// 3. legacy entry (pre-v3; req v1) — the feature registers itself
export function attach(app, settings) { … }
```

Route paths in `routes` are RELATIVE to the mount (`'GET /:name'` at `/req` →
`GET /req/:name`). The feature must not assume auth — placement/auth policy is the
host's business.

## Catalog (env-requirements source of truth)

Each feature version MAY ship `features/<feat>/<vN>/feat.json`:
`{kind?, defaultMount?, envs: [{name, required, description}]}` (namespace-agnostic).
`GET /catalog.json` aggregates every feature/version: `{features: {name: {latest,
versions: {vN: {kind?, defaultMount?, envs, namespaces}}}}}` (namespaces = dir scan).
Consumers: safe's feat tab (readonly env display + project validation) and loader v4+
(pre-mount validation). Versions without feat.json appear with `envs: []`.

## Loader semantics

1. Scan env for `^FEAT_([A-Z0-9]+(_[A-Z0-9]+)*)_SLOT$` rows with non-empty values
  (the toggle). For each, in stable (sorted by id) order:
2. RESOLVE VERSION + VALIDATE ENVS (v4): one shared `GET <FEAT_URL>/catalog.json`
  per mount. Version = `FEAT_<ID>_VERSION` pin (`vN`) or the catalog's `latest`;
  a pin not present in the catalog → the feature fails to mount. Every env the
  version's catalog entry marks `required` must be present and non-empty in the
  process env, else the feature is skipped with an error naming the rows. Catalog
  unreachable → mounting proceeds unvalidated (warning; the module fetch needs the
  same host anyway) with the manifest as the latest-version fallback.
3. RESOLVE the module LOCAL-FIRST: `<vendoredDir>/<id>/<id>.js` if readable
  (a deliberate version pin); otherwise fetch from the feat host —
  `GET <FEAT_URL>/<id>/<version>/<namespace>/<id>.js` — and import the source via a
  `data:` URL (single-file main module; nothing is written to the consumer repo).
  No local file + no `FEAT_URL` → resolution fails. PLATFORM RULE: the namespace
  segment is the LOADER's identity (the js-node loader always requests `js-node`;
  a py consumer vendors a py loader) — never serf or env knowledge.
4. REGISTER per the feature entry:
   - legacy `attach`: call `attach(app, { ...settings, mount, slot })`.
   - `kind 'route'` (must have `SLOT=route`): register each routes entry on the app;
     mount path = `_MOUNT` override, else `defaultMount` (no both → fail).
   - `kind 'middleware'`: append to the named anchor the HOST placed via
     `feat.slot(<name>)`; several features in one anchor run in sorted-id order.
     A `SLOT` naming an anchor the host never placed → fail.
5. **Silent-fail per feature**: resolution/registration failure is logged to
  console.error and SKIPPED — a broken feature (or an unreachable feat host) must
  never break the host boot. Other features still mount.
6. Returns the mounted feature ids (for logging/tests).

Host API: simple hosts (routes only) call `mountBackendFeatures(app)`. Hosts with
middleware positions use `createFeatLoader()`:

```js
const feat = createFeatLoader();
app.use(express.json());
app.use(feat.slot('pre-auth'));   // anchor — WHERE is host knowledge
await feat.mount(app);            // SLOT rows fill anchors + routes
```

The loader is dependency-free; consumers vendor ONLY `loader.js` (+ `loader.d.ts`).

## py loader (py namespace, v4 semantics — 2026-11-30)

`features/loader/v4/py/loader.py` is the py (Flask/wsgi) twin: same config rows,
same resolution order (local-first → catalog/manifest-pinned remote fetch), same
silent-fail doctrine, same version pin + required-env validation via
`/catalog.json`. Differences from js-node, all forced by the platform:

- Consumers vendor ONE file — `features/loader.py` — and call
  `mount_backend_features(app)` (sync; py has no await) at boot. There is no
  `createFeatLoader()`/anchors API in py v1: Flask `before_request` hooks make
  express-style middleware chains a separate design; no py middleware features
  exist yet.
- Remote modules are imported by `exec` into a fresh module (the data:-URL
  analog) — the fetched URL is `<FEAT_URL>/<id>/<version>/py/<id>.py`
  (namespace `py` is the loader's identity, same platform rule).
- py feature entries (a module exposes ONE of these):
  - `KIND = 'route'` + `DEFAULT_MOUNT` + `register(app, settings)` — the
    py-native entry: the feature registers its routes itself, so the loader can
    hand it settings (`mount`, `slot`, `app_root` + `FEAT_<ID>_<SETTING>` rows).
    Flask has no express-style `(req, res)` handler map to register on its behalf.
  - `KIND = 'route'` + `DEFAULT_MOUNT` + `ROUTES = {'GET /': view}` — static map
    of Flask views (return `(body, status, headers)`), paths relative to mount.
  - legacy `attach(app, settings)` (pre-loader features; thru-style blueprints).
- `settings['app_root']`: the loader injects the consumer app root (the dir
  above its own vendored location). Passenger/wsgi hosts do NOT chdir into the
  app dir — features reading consumer files (requirements.txt, ...) must anchor
  on `app_root`, not `os.getcwd()` (found live on seer@VH 2026-11-30: a
  cwd-anchored read silently returned `{}`).
- py3.6-compatible, stdlib-only (the Timeweb VH host python has no pip of its
  own; the loader must run inside any consumer venv without new deps).

Tests: `back/test/test_backend_slots_v4_py.py` (discovery/settings, local-first,
catalog validation + pin, mount override/`true`, manifest fallback, silent-fail,
legacy attach) — run like the other py suites: `cd back &&
../.venv-test/bin/pytest test/test_backend_slots_v4_py.py`.

## Slot registry

The slot a feature typically occupies (naming lives in know/entries/feature-slots.md):

- `route` (built-in) — HTTP endpoints. Residents: feat `req` v1 (legacy attach),
  feat `get-updates` v2 (kind route).
- `backend-thru` — HTTP-layer pass-through. Resident: feat `thru` (py; predates the
  loader, registered directly for now).
- host-named middleware anchors (e.g. `pre-auth`) — for future middleware features.

## Versions

- **v4** (2026-11-26) — `FEAT_<ID>_VERSION` pin (vN|latest, default latest; excluded
  from settings) + pre-mount required-env validation via one shared `/catalog.json`
  fetch per mount; catalog unreachable → unvalidated mount + manifest fallback.
  Platform rule: the namespace is the loader's identity (js-node hardcoded;
  opts.namespace for tests only). All v3 semantics otherwise unchanged.
  **py twin** (2026-11-30): `features/loader/v4/py/loader.py` — same v4 semantics,
  py entry forms + `app_root` injection (see "py loader" above).
- **v3** (2026-11-22) — named slots: `FEAT_<ID>_SLOT` row is the required toggle;
  `_MOUNT` demoted to optional path override (`true` = feature `defaultMount`);
  feature entries kind route (routes map + defaultMount) / kind middleware;
  `createFeatLoader()` + `feat.slot(name)` anchors; legacy `attach()` still supported.
- **v2** (2026-11-21, incl. v2.1 remote resolution 2026-11-22) — IDs may contain
  underscores (`_`→`-` dir mapping); not-vendored features fetched from `FEAT_URL`
  and imported via `data:` URL — loader.js is the only vendored file.
- **v1** (2026-11-20) — original: `FEAT_<ID>_MOUNT` = toggle+placement, `[A-Z0-9]+`
  IDs only, local vendored features only.
