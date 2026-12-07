# stat-event — feature spec (SDD contract)

When to use: a backend deployed by serf should confirm it actually BOOTED — stat's
deploy timeline ends at the slave workflow (`SLAVE_END` = files landed), not at
"the new runtime is serving". `stat-event` ('stat v2') fires one
`RUNTIME_START` ('runtime started') event to the stat backend during the
consumer's OWN init phase (the moment the backend boots), so the deploy run card
grows a terminal green row. The host code knows only the loader slot; where to
send is DATA (env rows) and who is reporting is the serf-injected deploy
identity — the feature carries no per-project knowledge.

Spec-driven rule: **this file is the contract**. The tests
(`back/test/stat-event.test.mjs`) pin it; an implementation in any
language/framework passes when it satisfies both. Framework variants are
NAMESPACES of one version (`js-node` today), not separate versions.

## Concepts

- **Boot report** — one outbound POST fired when the backend-slots loader mounts
  the feature (`attach(app, settings)` runs at host boot = the init phase). No
  routes, no middleware: the mount IS the trigger. Fired on EVERY boot — hosting
  sleep-wake restarts included; stat dedups for display (first `RUNTIME_START`
  per run card wins, activity dates ignore re-boots).
- **Identity** — read from the deploy envs serf writes into every deployed
  backend's `.env`: `PROJECT_ID` (+ `@github`), `NAMESPACE`, `TAG_VERSION`,
  `WORKFLOW_RUN_ID`, `COMMIT`. Those fields match the event to its deploy run
  card: stat groups cards by `(projectId, namespace, tag)`, and `workflowRunId`
  buckets it straight into the run.

## Mount

Standard backend-feature entry `attach(app, settings)` (legacy-attach form of
`back/spec/backend-slots.md`) — works on loader v3 and v4 alike. `kind: boot`
(the feature mounts nothing; the attach call itself is the boot hook). A boot
WITHOUT deploy identity is checked FIRST and skipped quietly (local dev is a
supported state, not an error): `PROJECT_ID` or `NAMESPACE` missing, or
`TAG_VERSION` missing/`0.0.0.0` → logged `[feat-stat-event] skip`, no request.
Misconfigured target/timeout (identity present) → attach THROWS (loader logs +
skips, feature dormant).

Fire-and-forget: the returned promise is never awaited by the loader, the event
never blocks or fails the host boot. One retry at 1s and one at 3s (covers a
cold stat instance waking during its own deploy's instance swap), then give up —
the boot report is telemetry, never deploy-critical.

## Environments (read at mount; loader passes them as lowercased settings)

| env | effect |
|---|---|
| `FEAT_STAT_EVENT_SLOT` | loader toggle — presence enables the feature (value free-form) |
| `FEAT_STAT_EVENT_TARGET` | absolute http(s) URL of the stat endpoint; `${ENV}` refs allowed. Default `${STAT_URL}/add-event`; unset target AND unset `STAT_URL` → attach throws (dormant) |
| `FEAT_STAT_EVENT_STAGE` | stage to report (default `RUNTIME_START`) |
| `FEAT_STAT_EVENT_TIMEOUT_S` | outbound budget seconds per attempt (default 10) |
| `STAT_URL` / `PROJECT_ID` / `NAMESPACE` / `TAG_VERSION` / `WORKFLOW_RUN_ID` / `COMMIT` | consumer-side rows serf injects into the deployed `.env` — identity, not feature config |

## Payload (POST body)

```json
{
  "projectId": "<PROJECT_ID>@github",
  "namespace": "<NAMESPACE>",
  "stage": "RUNTIME_START",
  "eventData": "<TAG_VERSION>",
  "workflowRunId": "<WORKFLOW_RUN_ID>",
  "commitMessage": "<COMMIT>"
}
```

`workflowRunId`/`commitMessage` are omitted when empty (stat stores NULL, not
empty strings). A missing `eventDate` is stamped server-side.

## stat-side semantics (for context; contract lives in the stat repo)

- `RUNTIME_START` lands in the latest master attempt's stages; the first
  occurrence per card wins the stage slot.
- Card `endDate` ignores `RUNTIME_START` events — sleep-wake re-boots never
  re-sort the runs list.
- Web status colors: run goes `live` (green) when `RUNTIME_START` is present;
  otherwise `done` (blue, slave end) / `master-done` (purple) — green only at
  the very end of the timeline.

## Tests

`back/test/stat-event.test.mjs` pins: request build (defaults, `${ENV}`
expansion, empty-field omission, misconfigurations), identity skip rules
(local dev guards), fire semantics (retry/backoff, never-throws, timeout abort),
and the attach contract (throws on misconfig, skips quietly on local identity,
fires exactly once per mount).
