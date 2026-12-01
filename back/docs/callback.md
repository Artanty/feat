# callback

`features/callback/v1` (`js-node` namespace) — fire an outbound request whenever one of
the host's own endpoints succeeds. Mounts via the backend-slots loader (legacy-attach
form); the host's code never changes — the trigger path AND the outbound request are
pure env config. Contract: [spec](../spec/callback.md); this page is the operator view:
**which env rows make it work**.

## Why

A backend often must nudge another system after each successful request on an endpoint —
e.g. stat@back bumps a tik state-hash entry after every `/add-event`, so stat@web's SSE
listener knows to refetch. Hard-coding that call would put cross-project knowledge
(secrets, tik's API shape) into the host repo; `callback` keeps the host dumb: the
feature wraps the endpoint and the env rows describe what to call.

## Env rows

| env | required | default | meaning |
|---|---|---|---|
| `FEAT_URL` | for remote load | — | feat host base URL; the loader fetches the feature from here at boot (nothing vendored) |
| `FEAT_CALLBACK_SLOT` | **yes (toggle)** | — | presence enables the feature; value is free-form (e.g. `callback`) — absent/empty = dormant |
| `FEAT_CALLBACK_ENDPOINT` | **yes** | — | trigger path to mount, e.g. `/add-event`; the callback fires after each **2xx** response on it |
| `FEAT_CALLBACK_TARGET` | **yes** | — | absolute http(s) URL of the outbound request; `${ENV}` refs allowed |
| `FEAT_CALLBACK_METHOD` | no | `post` | get/post/put/patch/delete |
| `FEAT_CALLBACK_HEADERS` | no | — | JSON object of outbound headers — **where secrets go**; `${ENV}` refs allowed |
| `FEAT_CALLBACK_BODY` | no | `"{{$now}}"` | JSON object or string template; `${ENV}` refs + `{{$now}}`; absent = a bare JSON string of the current time (the v1 state-hash) |
| `FEAT_CALLBACK_TIMEOUT_S` | no | `5` | outbound budget, seconds |

### Placeholders

- `${UPPER_SNAKE}` — resolved against the process env BEFORE the rest (shared values
  live in one row, e.g. `FEAT_CALLBACK_TARGET=${TIK_URL}/updateEventsState`); a
  reference to an unset env → the feature refuses to mount (loader logs + skips).
- `{{$now}}` — replaced at FIRE time with the current time as an ISO string (fresh per
  trigger, never cached at attach). Any other `{{name}}` → refuses to mount.

## Semantics

- Fires on `res` `finish` with a **2xx status only** (4xx/5xx = nothing happened worth
  reporting). Fire-and-forget: never awaited, never throws — failures are logged as
  `[feat-callback] …` and forgotten; the trigger response's latency is unaffected.
- The outbound response is discarded (status logged only).
- Misconfiguration (missing endpoint/target, bad JSON, bad method/timeout) throws at
  ATTACH → the loader logs + skips → the feature stays dormant, host boot continues.

## Reference config (the stat → tik state-hash chain)

```
FEAT_URL=https://feat.twc1.net
TIK_URL=https://<tik-host>/tik
FEAT_CALLBACK_SLOT=callback
FEAT_CALLBACK_ENDPOINT=/add-event
FEAT_CALLBACK_TARGET=${TIK_URL}/updateEventsState
FEAT_CALLBACK_METHOD=post
FEAT_CALLBACK_HEADERS={"Content-Type":"application/json","Authorization":"Bearer <TIK_TOKEN>","x-web-host-url":"https://stat.twc1.net"}
FEAT_CALLBACK_BODY={"projectId":"stat@back","data":[{"id":"statehash","cur":"{{$now}}","tikAction":"upsert"}]}
FEAT_CALLBACK_TIMEOUT_S=5
```

Every successful `/add-event` then POSTs a fresh `cur` time string into tik's
`stat__statehash` pool entry (no `len`/`stt`, so tik's tick loop never advances it) —
tik broadcasts the pool config to its SSE listeners once a second, and stat@web's
listener refetches the runs view on every hash diff.

tik auth note: the `Authorization` Bearer + `x-web-host-url` pair above must match a
token file provisioned in tik storage (via tik's open `POST /save-temp/save`). The
storage path is keyed by the URL-ENCODED host origin — pass the encoded form
(`https%3A%2F%2Fstat.twc1.net`) as the save `path`, or tik's `authenticate()` won't
find the file.

## Consumer contract

No vendoring needed: with `FEAT_URL` set the loader fetches the module remotely at boot
(manifest latest → `js-node/callback.js`). Hosts that must pin a copy vendor
`callback.js` + `callback.d.ts` and keep the same env rows. The only host requirement:
`mountBackendFeatures(app)` (or any feature mounting) must run BEFORE the host registers
the trigger path's own route — the middleware wraps whatever responds on that path.

Loader compatibility: legacy `attach(app, settings)` — works on backend-slots loaders
v3 (stat) and v4 (tik) unchanged.
