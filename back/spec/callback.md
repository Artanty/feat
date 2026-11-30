# callback — feature spec (SDD contract)

When to use: a backend must nudge another system whenever one of its own endpoints
succeeds — e.g. stat@back bumping a tik state-hash entry after every `/add-event`, so
SSE listeners can react. Instead of hard-coding the outbound call (and the cross-project
knowledge) into the host, `callback` mounts on an env-named trigger path and fires an
env-authored outbound request after each successful response. The host code knows only
the loader slot; the trigger and the callback are DATA (env rows).

Spec-driven rule: **this file is the contract**. The tests (`back/test/callback.test.mjs`)
pin it; an implementation in any language/framework passes when it satisfies both.
Framework variants are NAMESPACES of one version (`js-node` today), not separate versions.

## Concepts

- **Trigger** — one host endpoint (`FEAT_CALLBACK_ENDPOINT`, e.g. `/add-event`). The
  feature mounts a middleware on it and fires after the response finishes.
- **Callback** — one outbound request, defined entirely by env rows, structure lifted
  from `req` (`_TARGET`/`_METHOD`/`_HEADERS`/`_BODY`/`_TIMEOUT_S`).

## Mount

`app.use(<FEAT_CALLBACK_ENDPOINT>, mw)` — registered via the standard backend-feature
entry `attach(app, settings)` (legacy-attach form of `back/spec/backend-slots.md`), so it
works on loader v3 (no host anchors needed) and v4 alike. Mount BEFORE the host's own
route for that path (stat: `mountBackendFeatures(app)` precedes route definitions).

The middleware never ends the response and never alters it — `next()` immediately; the
outbound request fires on `res` `finish`, **only when the trigger response status is 2xx**
(4xx/5xx = nothing happened worth reporting). Fire-and-forget: never awaited, never
throws — failures are logged (`[feat-callback] …`) and forgotten. The trigger response
latency is unaffected.

## Environments (read at attach/fire time; loader passes them as lowercased settings)

| env | effect |
|---|---|
| `FEAT_CALLBACK_SLOT` | loader toggle — presence enables the feature (value free-form for attach-kind features) |
| `FEAT_CALLBACK_ENDPOINT` | trigger path to mount, e.g. `/add-event`. **Required**; missing → attach throws (loader logs + skips, feature dormant). |
| `FEAT_CALLBACK_TARGET` | absolute http(s) URL of the outbound request. **Required**; missing/invalid → misconfigured (validated at attach; per-fire rebuild logs and skips). |
| `FEAT_CALLBACK_METHOD` | get/post/put/patch/delete, default `post` |
| `FEAT_CALLBACK_HEADERS` | JSON object of outbound headers — where secrets go. Placeholders allowed. |
| `FEAT_CALLBACK_BODY` | JSON object (re-serialized after substitution) or string (substituted verbatim; non-JSON forwarded verbatim). **Absent → default body `{{$now}}`** (a bare JSON string of the current time — the v1 state-hash). |
| `FEAT_CALLBACK_TIMEOUT_S` | outbound budget seconds, default `5` |

## Placeholders

- **Env references** — `${UPPER_SNAKE_NAME}` in TARGET/HEADERS/BODY resolves against the
  process env FIRST (same as `req`; a shared value lives in one row, e.g.
  `FEAT_CALLBACK_TARGET = ${TIK_URL}/updateEventsState`). A reference to an unset env →
  misconfigured error naming the env.
- **`{{$now}}`** — replaced by the current time as a string (ISO-8601), evaluated at FIRE
  time (fresh per trigger, never at attach). This is the v1 state-hash payload.
- Any other `{{name}}` placeholder → misconfigured error naming it (v1 has no caller
  params; catches typos early).
- Substitution is values-only: the callback cannot add headers or structure the template
  doesn't have.

## Error semantics

| condition | behavior |
|---|---|
| no `FEAT_CALLBACK_ENDPOINT` at attach | attach throws (loader: logged + skipped → dormant) |
| missing/invalid TARGET, bad JSON HEADERS/BODY, bad METHOD/TIMEOUT_S at attach | attach throws (same) |
| same misconfig appearing only at fire time (env mutated live) | logged, skipped |
| outbound connect/timeout/TLS failure | logged, skipped — the trigger response is already sent |
| trigger response non-2xx | no outbound request at all |

## Outbound request

- Headers: recipe `_HEADERS` only, plus `content-type: application/json` when a body is
  sent and the recipe didn't set one. Hop-by-hop headers (`connection`, `content-length`,
  `transfer-encoding`, `host`, `accept-encoding`) are never sent.
- The outbound response is DISCARDED (status logged only). The callback reports "something
  changed" — it does not relay data.

## Consumer contract (js-node)

Consumers carry no copy when the loader can fetch remotely (`FEAT_URL` set); vendoring
`callback.js` (+ `callback.d.ts`) pins a version. One integration form:

```js
// via the backend-slots loader (project knows only the slot):
// env rows FEAT_CALLBACK_SLOT=… + FEAT_CALLBACK_* → loader calls attach(app, settings)
export function attach(app, settings = {}) → attachCallback(app, settings)
// settings keys are the FEAT_CALLBACK_* rows lowercased by the loader:
// { slot, endpoint, target, method, headers, body, timeout_s, mount? }
```

Direct use (the project knows the feature) passes the same settings object to
`attachCallback(app, settings)`; `opts.env` / `opts.fetchImpl` are injectable for tests.

Express 4 compatible; `app.use(path, mw)` requires the host to register routes AFTER
mounting features (stat does).
