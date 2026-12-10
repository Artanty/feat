# deploy-verify

`features/deploy-verify/v1` (`js-node` namespace) — post-deploy prod-URL
verifier for WEB deploys. Mounts into the stat backend's `route` slot
(`FEAT_DEPLOY_VERIFY_SLOT=route`): one endpoint, `POST /deploy-verify`, that a
serf slave workflow calls as its LAST step with the deploy identity + prod
URL. The feature polls `<url>/version.json` (cache-busted) every 10s for up to
5 min; when the deployed `TAG_VERSION` shows up it fires the terminal
`RUNTIME_START` event with `runUrl` = the prod URL — stat's timeline grows its
green "deploy live" row WITH a link to the live web. Contract:
[spec](../spec/deploy-verify.md); this page is the operator view.

## Why

`SLAVE_END` means files landed — not that the prod URL serves the new build
(hosting panels and CDNs lag). `deploy-verify` closes the gap from the deploy
pipeline side: the slave writes `dist/version.json` (`{"tag_version": …}`, no
web-app code) and asks the verifier to watch it, so "deploy live" in stat
means *verified live at the prod URL*, not *workflow exited 0*.

## Env rows

| env | required | default | meaning |
|---|---|---|---|
| `FEAT_URL` | for remote load | — | feat host base URL; the loader fetches the feature from here at boot |
| `FEAT_DEPLOY_VERIFY_SLOT` | **yes (toggle)** | — | presence enables the feature; value `route` |
| `FEAT_DEPLOY_VERIFY_TARGET` | no | `${STAT_URL}/add-event` | stat endpoint for the terminal event; `${ENV}` refs allowed; unset target AND unset `STAT_URL` = misconfigured (route answers 500). **v2:** a leading-`/` relative value (e.g. `/add-event`) means "my own endpoint" — resolved against the host's `PORT` |
| `FEAT_DEPLOY_VERIFY_INTERVAL_MS` | no | `10000` | poll interval (clamped to >=1000) |
| `FEAT_DEPLOY_VERIFY_TIMEOUT_MS` | no | `300000` | total poll budget |
| `FEAT_DEPLOY_VERIFY_FETCH_TIMEOUT_S` | no | `10` | per-request budget seconds |
| `STAT_URL` | for the default target | — | stat backend base URL (the host IS stat — point it at itself, or set an explicit `_TARGET`) |

## Trigger (POST /deploy-verify body, sent by the serf slave workflow)

```json
{
  "projectId": "<PROJECT_ID>@github",
  "namespace": "web",
  "tagVersion": "<TAG_VERSION>",
  "url": "https://<prod web url>",
  "workflowRunId": "<WORKFLOW_RUN_ID>"
}
```

Responses: `202 {jobId, status: "polling"}`; a re-trigger for the same
`(projectId, namespace, tagVersion)` while polling → `202 {jobId,
status: "already-polling"}` (no second loop); after completion → `200
{jobId, status: "verified"|"timeout"}` (never re-runs — the deploy that
finished it already reported). Invalid body → `400 {error}`.

## Behavior

- one poll loop per `(projectId, namespace, tagVersion)`; registry is
  in-memory — a host restart drops pending jobs (the next deploy re-triggers)
- match → `RUNTIME_START` with `eventData` = tag, `runUrl` = prod URL;
  timeout → same stage with `isError: true` and an `error` naming last-seen
  vs expected version
- the terminal event POST retries twice (1s/3s backoff) then gives up —
  telemetry, never deploy-critical; the route always responds before the
  first poll
