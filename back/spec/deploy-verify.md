# deploy-verify — feature spec (SDD contract)

When to use: a WEB deployed by serf lands its files (`SLAVE_END`) but nothing
confirms the prod URL actually serves the new build — CDNs and hosting panels
lag, and a "successful" deploy can still answer with the previous version for
minutes. `deploy-verify` fills stat's `route` slot with one endpoint,
`POST /deploy-verify`, that a slave workflow calls as its LAST step: it hands
over the deploy identity + the prod URL, and the feature polls
`<url>/version.json` until it serves the deployed `TAG_VERSION` — then fires
the terminal `RUNTIME_START` event carrying the prod URL in `runUrl`, so the
stat deploy run card grows its green "deploy live" row WITH a link to the live
web.

Spec-driven rule: **this file is the contract**. The tests
(`back/test/deploy-verify.test.mjs`) pin it; an implementation in any
language/framework passes when it satisfies both.

## Concepts

- **Verify job** — one poll loop per (projectId, namespace, tagVersion). Every
  10s (default) GET `<url>/version.json?_=<now>` (cache-buster — version.json
  must never be served stale by a CDN); parse `tag_version`; match against the
  deployed tag → job done. Give up after 5 min (default). Jobs live in an
  in-memory registry inside the host process (stat@back is long-lived; a host
  restart simply drops pending jobs — the next deploy re-triggers).
- **version.json** — a static file the SLAVE workflow writes into the built
  `dist/` right before deploying (`{"tag_version": "<TAG_VERSION>"}`). No web
  app code is involved; any framework gets verified for free.
- **Terminal event** — on match: `POST {target}` with
  `{stage: "RUNTIME_START", eventData: <tag>, runUrl: <prod url>}` — reuses
  stat's existing "backend booted — deploy live" presentation (green terminal
  row), the `runUrl` adds the live-web link. On timeout: same stage with
  `isError: true` and an `error` describing the last seen version.

## Mount

`kind: 'route'`, `defaultMount: '/deploy-verify'` (backend-slots loader v4:
`FEAT_DEPLOY_VERIFY_SLOT=route`; optional `FEAT_DEPLOY_VERIFY_MOUNT=<path|true>`).
One route: `POST /` — Express-shaped `(req, res)` handler, no dependencies.

Responses:

| case | status | body |
|---|---|---|
| job started | 202 | `{jobId, status: "polling"}` |
| same project+tag already polling | 202 | `{jobId, status: "already-polling"}` (no second loop) |
| same project+tag already finished | 200 | `{jobId, status: <verified\|timeout>}` (no re-run) |
| invalid body / misconfigured target | 400 / 500 | `{error}` |

Invalid body: missing/blank `projectId`, `namespace`, `tagVersion` or `url`,
or `url` not http(s). `workflowRunId` is optional (omitted from the event when
empty — stat stores NULL, not empty string).

The poll loop never throws into the host: a failing target POST is retried
(1s/3s backoff, like stat-event) then logged and forgotten — telemetry, never
deploy-critical. The route responds BEFORE the first poll (the loop is
fire-and-forget); a job can take up to the timeout to resolve.

## Environments (read from the host process env)

| env | effect |
|---|---|
| `FEAT_DEPLOY_VERIFY_SLOT` | loader toggle — presence enables the feature |
| `FEAT_DEPLOY_VERIFY_TARGET` | stat endpoint for the terminal event; `${ENV}` refs allowed. Default `${STAT_URL}/add-event`; unset AND unset `STAT_URL` → route answers 500 (misconfigured). **v2:** a leading-`/` relative value (e.g. `/add-event`) resolves against the host's own `PORT` (`http://localhost:<PORT>/add-event`) — the feature's natural home is the stat backend itself |
| `FEAT_DEPLOY_VERIFY_INTERVAL_MS` | poll interval (default 10000, min 1000) |
| `FEAT_DEPLOY_VERIFY_TIMEOUT_MS` | total poll budget (default 300000, min interval) |
| `FEAT_DEPLOY_VERIFY_FETCH_TIMEOUT_S` | per-request budget seconds (default 10) |
| `STAT_URL` | consumer-side row the default target expands |

## Trigger payload (POST body, sent by the serf slave workflow)

```json
{
  "projectId": "<PROJECT_ID>@github",
  "namespace": "web",
  "tagVersion": "<TAG_VERSION>",
  "url": "https://<prod web url>",
  "workflowRunId": "<WORKFLOW_RUN_ID>"
}
```

## Tests

`back/test/deploy-verify.test.mjs` pins: request validation (required fields,
http(s) url), config build (defaults, `${ENV}` expansion, misconfigurations),
poll semantics (match/old-version/absent-file, cache-buster, interval/timeout
bounds, injectable clock+fetch), dedupe (polling/finished), and the terminal
event payloads for both verified and timeout outcomes (retries, never-throws).
