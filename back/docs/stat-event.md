# stat-event

`features/stat-event/v1` (`js-node` namespace) — fire one 'runtime started'
(`RUNTIME_START`) event to a stat backend when the host BOOTS. Mounts via the
backend-slots loader (legacy-attach form): the attach call at boot IS the
trigger — no routes, no host code change. The event's identity comes from the
serf-injected deploy envs, so it lands on its own deploy run card in stat and
turns the timeline's terminal row green ('stat v2'). Contract:
[spec](../spec/stat-event.md); this page is the operator view: **which env rows
make it work**.

## Why

stat's deploy telemetry ends at the slave workflow — files landed, GitHub
Actions done. Whether the new runtime actually booted is invisible (a deploy
can go green while the service crash-loops on start). `stat-event` closes that
gap from inside the runtime itself, without the host project learning any stat
API: WHO is reporting is the serf deploy identity, WHERE to send is env rows.

## Env rows

| env | required | default | meaning |
|---|---|---|---|
| `FEAT_URL` | for remote load | — | feat host base URL; the loader fetches the feature from here at boot (nothing vendored) |
| `FEAT_STAT_EVENT_SLOT` | **yes (toggle)** | — | presence enables the feature; value free-form (e.g. `init`) — absent/empty = dormant |
| `FEAT_STAT_EVENT_TARGET` | no | `${STAT_URL}/add-event` | absolute http(s) URL of the stat endpoint; `${ENV}` refs allowed; unset target AND unset `STAT_URL` = misconfigured (dormant) |
| `FEAT_STAT_EVENT_STAGE` | no | `RUNTIME_START` | stage to report |
| `FEAT_STAT_EVENT_TIMEOUT_S` | no | `10` | outbound budget seconds per attempt (retries: +1s, +3s) |
| `STAT_URL`, `PROJECT_ID`, `NAMESPACE`, `TAG_VERSION`, `WORKFLOW_RUN_ID`, `COMMIT` | serf-injected | — | deploy identity rows in the deployed `.env` — NOT feature config; stat matches the event to its run card by `(projectId, namespace, tag)` |

### Local boots are skipped

A boot without deploy identity (`PROJECT_ID`/`NAMESPACE` missing or
`TAG_VERSION` empty/`0.0.0.0`) logs `[feat-stat-event] skip` and does nothing —
local dev servers never pollute stat with junk cards.

## Behavior

- fires on EVERY boot (hosting sleep-wake restarts included); stat shows the
  first per run card and ignores re-boots for sorting
- fire-and-forget, never blocks or fails the host boot; 2 retries (1s/3s
  backoff) then gives up — the report is telemetry, never deploy-critical
