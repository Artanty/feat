# feature-slots skeleton — the slot map (web + back)

Visual map of every known feature slot and its residents. **Maintained by hand:**
whenever a feature is added/renamed or a slot is introduced, update this file (it is the
one-glance answer to "what slots exist and what fills them"). Naming/semantics history
lives in `know/entries/feature-slots.md`; loader contract in `backend-slots.md`.

## The skeleton

```
WEB APP (browser)                              BACKEND (server)
──────────────────────                         ─────────────────────────────────────────────
boot                                           boot
┌────────────────────────────────┐             import { mountBackendFeatures } from
│ app-init                       │               './features/loader.js'   ← only vendored file
│   wake-up  <wake-server>       │             await mountBackendFeatures(app)
└────────────────────────────────┘                        │
                                               WHO  ← env: FEAT_<ID>_SLOT=<name> (toggle;
HTTP layer                                                      absent = dormant)
┌────────────────────────────────┐             WHAT ← feat host (FEAT_URL): loader fetches
│ backend-request (on error)     │                        the feature at boot (latest)
│   http-gate  window.featGate   │                        │
│   wake-up (manual mode)        │                        ▼
│   auth (401 → auth.refresh)    │
└────────────────────────────────┘    ┌───────────────────────┬───────────────────────┐
                                      │ route slot (built-in) │ host anchors (any name)│
chrome                                 │  path = defaultMount  │  placed by host code:  │
┌────────────────────────────────┐    │                       │  app.use(feat.slot(x))│
│ app-version                    │    │  get-updates v2  ─────┼─ GET /get-updates      │
│   version-display <deploy-info>│    │  req v1 (legacy) ─────┼─ GET|POST /req/:name   │
├────────────────────────────────┤    │                       │  (middleware features  │
│ project-header                 │    │                       │   run sorted-id; none  │
├────────────────────────────────┤    │                       │   pre-auth anchor for  │
│ run-retrigger                  │    │                       │                        │
│   redeploy v3 (thru transport) │    │                       │                        │
└────────────────────────────────┘    │                       │                        │
bus (feat feature `bus`, js-web):     └───────────────────────┴───────────────────────┘
attrs in · events out · request/reply  pre-loader: thru (py blueprint, registered
                                       directly by the host — GET|POST /thru?target=…)
```

Both sides are FEATURE SLOTS, split by environment: **web feature slots** (filled in a
browser app) and **back feature slots** (filled in a server). Below, sections and labels
use the `web-`/`back-` wording; slot IDs stay as deployed (a future uniform
`web-*`/`back-*` ID scheme is a separate migration).

## web feature slots (web)

| slot | placement / activation | residents |
|---|---|---|
| `app-init` | on boot, before API traffic | wake-up (`<wake-server>`) |
| `app-version` | persistent chrome (header/footer) | version-display (`<deploy-info>`) |
| `project-header` | opened project's header | redeploy v1 (`<redeploy-button>`) |
| `run-retrigger` | deploy-run detail header; re-runs that project's last deploy (thru-routed when the src backend sleeps) | redeploy v3 (`<redeploy-button>` with `thru` attr, click-time attrs) |
| `backend-request` | error-activated in the HTTP layer | http-gate (`window.featGate`; v4 per-rule recovery), wake-up manual, auth (`auth.refresh` 401-recovery provider) |
| `auth` | login/session chrome; the element + its bus serves live for the gate | auth v2 (`<auth-login>`, au-back-url attr → PRJ_AU_BACK_URL; v1 = same login element) |
| `auth-display` | persistent chrome (header): signed-in name + sign-out | auth v2 (`<auth-user>`; renders nothing signed-out; `signout="off"` = name only) |

Host wrappers: plst `FeatureSlot.tsx` (config from `/api/features`), safe
`feature-slot.component.ts` (local-constant config). Attrs are build-time strings;
runtime data goes over the bus.

## Auth gating recipe (web consumers)

Gate-before-data: when the auth feature is active (a baked `auth` bootstrap row AND the
host's `PRJ_AU_BACK_URL` row non-empty), the host holds ALL project requests until the
user is signed in. The pattern (first consumer: plst@web 2026-12-28; tot p@web proved
the UX with its own login):

1. Boot only the pre-backend slots — `app-infra` (bus, global-loading), `auth`
   (`<auth-login>`) and **`app-version`** (`<deploy-info>` — the version badge is a
   BASIC pre-auth element: the user should see WHAT they are about to log into).
   These load from the feat host, never the project backend: no wake, no boot
   aggregate, no `/api/features` — the request storm a sleeping snapdeploy
   container would otherwise eat starts only AFTER auth. `app-version` needs a
   BAKED bootstrap row for this (the config fetch is banned pre-auth) — pin it to
   the same version the backend's features config serves, so the badge is
   identical on both screens. Slots mounted on the gate screen must skip the
   config fetch entirely (plst: `FeatureSlot bootstrapOnly` — otherwise the
   config hook smuggles the product boot in through the gate screen, found live
   in the plst HAR 2026-12-28).
2. Gate on the bus: `featBus.request('auth.session')` non-null = signed in. While
   null, render the auth card alone (a spinner while featBus/the feat host warms).
3. On sign-in, mount the real app subtree — the regular boot (wake episode, one boot
   aggregate, resources) runs for the first time with a live token. Follow
   `auth-signed-in` / `auth-refreshed` / `auth-signed-out` (the login element fires
   them; they bubble through document) to switch back to the card on sign-out.
4. The signed-in name lives in the `auth-display` slot (`<auth-user>`) — one element,
   same bundle, other hosts drop it in their header verbatim.
5. Auth INACTIVE (missing row, dev/local) → render the app at once; the gate must be
   a no-op passthrough, never a lockout.


## back feature slots (back, loader v3)

| slot | what it is | residents |
|---|---|---|
| `route` (built-in) | HTTP endpoints; path = feature `defaultMount` (`_MOUNT` optional override) | get-updates v2 (`GET /get-updates`), deploy-verify v1 (`POST /deploy-verify`, stat-side deploy verifier), req v1 legacy (`GET|POST /req/:name`) |
| host-named anchors (e.g. `pre-auth`) | host places `feat.slot(name)` in its middleware chain; middleware features fill it, sorted-id order | auth v1 (legacy attach: Bearer validation from save-temp files + /save-temp ingest) |
| self-mounting (legacy attach) | feature registers itself via `app.use(<FEAT_<ID>_ENDPOINT>, mw)` — wraps any host path, no host anchors needed | callback v1 (fires an outbound request after each 2xx response on the trigger path) |
| `backend-thru` (pre-loader) | direct-registered Flask blueprint | thru (py) `GET|POST /thru` |

Config rows: `FEAT_URL`, `FEAT_<ID>_SLOT=<name>`, optional `FEAT_<ID>_MOUNT=<path|true>`,
`FEAT_<ID>_<SETTING>`.

**py consumers (2026-11-30):** vendor `features/loader.py` (the py twin,
`features/loader/v4/py/loader.py` — v4 semantics, py3.6/stdlib-only) and call
`mount_backend_features(app)` at boot. Route slot + legacy attach only (no
middleware anchors in py v1); py feature entry = `KIND='route'` +
`DEFAULT_MOUNT` + `register(app, settings)` (settings include the
loader-injected `app_root` — Passenger hosts don't chdir; consumer-file reads
anchor there, not on cwd). First py consumer: seer@back (get-updates v2 py).

## Consumers today

| project | web feature slots used | back feature slots filled |
|---|---|---|
| plst | reference FeatureSlot host (wake-up, http-gate, version-display; js-ext vendors too) | — |
| stat | app-init, app-version, backend-request, run-retrigger | route: req, get-updates, deploy-verify; self-mounting: callback (env-config rows) |
| safe | project-header (redeploy) | route: req (`/api/req`, TOTP-gated call site) |
| chat | — | via thru transport (THRU_URL) |

## Maintenance

Adding a feature or slot → update the diagram + the table above, bump the entry in this
repo's DECISIONS.md. Rule of thumb: the diagram shows *slots*; per-feature docs
(`docs/<feature>.md`) stay the detail source.
