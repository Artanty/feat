# openapi — feature spec (SDD contract)

When to use: a project wants its HTTP API described as OpenAPI WITHOUT maintaining a
separate artifact that drifts from the code. The feature mounts into a host backend and
serves a spec GENERATED AT REQUEST TIME from the host's live route table — every route
that exists appears, routes that don't exist cannot. Consumers: noy@web imports the spec
as a request collection; humans read it as always-current docs.

Spec-driven rule: **this file is the contract**. The tests pin it; an implementation in
any language/framework passes when it satisfies both. Framework variants are NAMESPACES
of one version (`py` for Flask hosts, `js-node` for Express hosts), not separate versions.

## Concepts

- **Runtime generation** — the spec is built from the host's registered routes on every
  request (Flask `app.url_map`, Express `app._router.stack`). No build step, no artifact
  to forget; boot-time routes and hot-added routes both appear.
- **Documentation source** — per-language convention:
  - `py`: the view function's docstring. First line = `summary`, the rest =
    `description`. Optional directives (own lines, anywhere in the docstring):
    - `openapi-body: <one-line JSON example>` → `requestBody` content example
    - `openapi-response <code>: <one-line JSON example>` → `responses[code]` example
  - `js-node`: functions have no docstrings, so the handler carries metadata:
    `handler.openapi = { summary, description?, body?, responses? }` where `body` is a
    JSON-serializable example and `responses` is `{ "<code>": <json-example> }`.
    Absent metadata → auto-summary `"METHOD /path"` (counted as UNdocumented).
- **Undocumented routes are included, never hidden** — a spec that hides thin routes
  lies by omission; `/openapi/validate` reports them instead.

## Routes

Both mounted at the feature's `defaultMount` (`/`, so `/openapi.json` and
`/openapi/validate` at host root; a `FEAT_OPENAPI_MOUNT` override moves them under a
prefix).

### `GET /openapi.json`

OpenAPI 3.0.3 document:
- `info.title` = host-app identity (`py`: Flask import name; `js-node`: package name or
  `"express-app"`), `info.version` = host version when discoverable, else `"0"`.
- `paths` = one entry per (path, method) of the host route table, HEAD/OPTIONS/static
  excluded. Path variables (`/<id>` → `/{id}`) become path `parameters` (string, required).
- Each operation: `summary`, `description`, optional `requestBody`
  (`application/json` example), optional `responses` examples. Undocumented operations
  carry the auto-summary.
- `servers: []` — the consumer supplies the base URL (noy@web substitutes `{{base_url}}`).

### `GET /openapi/validate`

`200 {"request": "completed", "total": <int>, "documented": <int>, "undocumented": [{"method", "path"}]}`
— the "does this backend have proper api data" check. `documented` counts operations
with a non-auto summary (py docstring first line / js-node `openapi.summary`).

## Environments (read at mount time by the loader)

| env | effect |
|---|---|
| `FEAT_OPENAPI_SLOT` | toggle: set (e.g. `route`) = the feature mounts; unset = the endpoints do not exist |
| `FEAT_OPENAPI_VERSION` | loader version pin (default `latest`) |
| `FEAT_OPENAPI_MOUNT` | mount path override (default `/`) |

No secrets — the spec describes auth schemes at most, never tokens.

## Error semantics

The endpoints cannot 5xx on route-table quirks (every route contributes at least an
auto-summary). Unmounted feature = plain host 404 (same doctrine as thru).

## Consumer contract

noy@web import: fetch `{base}/openapi.json`, then `{base}/openapi/validate`; import
proceeds even with undocumented routes, but the UI surfaces `documented/total` so thin
specs are visible. `servers: []` means the consumer always prefixes its own base URL.

## Versions

- v1 (2026-12-05): py + js-node namespaces. Runtime spec generation from route table +
  docstring/metadata conventions, `/openapi/validate`, `servers: []`.
- v2 (2026-12-07): `openapi-auth` directive (py docstring
  `openapi-auth: <Header-Name>: <template>`; js-node `handler.openapi.auth =
  {header, template}`) → operation extension `"x-noy-auth": {header, template}`.
  Consumers (noy@web) pre-create the header row `Header-Name: <template>` on
  import/sync. Templates only — **secrets never enter the spec** (it is served
  unauthenticated); values resolve from consumer env vars (`{{var}}`).
