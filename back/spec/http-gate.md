# http-gate — feature spec (SDD contract)

When to use: an app's traffic hits a recoverable failure (a sleeping snapdeploy backend,
an expired auth token) and a FEATURE on the bus can fix the cause — then the app's
requests must pause and retry once the fix lands, without every caller knowing about it.
http-gate is that interceptor: on a config-matched failure it makes ONE bus request to a
declared **recovery provider**, parks failed requests, holds new ones before send, and
replays everything when the provider answers. Canonical providers: feat `wake-up` v2
(503 → wake the container), feat `auth` v1 (401 → refresh token / re-login) — the gate
knows neither by name.

## v4 — per-rule recovery (supersedes nothing; additive)

v3 (and earlier) declared ONE global `recovery` for all rules. v4 lets a RULE carry
its own recovery, so one gate covers different failures with different providers
(the live case: 503 → wake-up, 401 → auth.refresh):

    rules: [
      { on: 'ERROR', trigger: 401, recovery: { event: 'auth.refresh', timeoutMs: 60000 } },
      { on: 'ERROR', trigger: 503 },          // no recovery → the global one
      { on: 'NETWORK' },
    ],
    recovery: { event: 'wake-up', payload: { target: '…' } },

- `rules[].recovery` — same shape as the global `recovery` (`{event, payload?}`,
  plus `timeoutMs` which wins over the global `timeoutMs`). Absent → global.
- The gate is misconfigured (passthrough) only when NO recovery exists at all: the
  global becomes optional when at least one rule carries a `recovery` with an event
  (js-ext rules address theirs by `target` instead — both accepted).
- **Rule-scoped loop guard (v4 change to episode rule 5):** a replayed request that
  fails again with the SAME rule never retriggers; a replay that now matches a
  DIFFERENT rule chains into a fresh episode with that rule's recovery
  (wake 503 → replay → 401 → auth.refresh → replay). Single-flight per episode is
  unchanged; all other v2/v3 episode semantics are kept verbatim.


Spec-driven rule: **this file is the contract**. The tests (`back/test/http-gate.test.mjs`)
pin it; an implementation in any language/framework passes when it satisfies both. Framework
variants are NAMESPACES of one version (`js-web` today; `ng`/axios adapters later), not
separate versions — v2 of the gate logic is v2 in every namespace.

## Concepts

- **Gate** — one instance per app, wrapping the app's HTTP pipeline.
- **Rule** — config row deciding which failures are recoverable (data, not code —
  prior art: host's `InterceptorConfig`).
- **Recovery provider** — any feature serving a bus event; resolve = cause fixed,
  reject = give up. The gate is payload-agnostic.

## Config

    {
      rules:    [{ on: 'ERROR', trigger: 503, url_pattern: 'api/' }],
      recovery: { event: 'wake-up', payload: { target: '…' } },
      timeoutMs: 200000,       // recovery budget; MUST exceed the provider's own timeout
      preflight: { url: 'https://back/healthz', timeoutMs: 8000 }   // v3, optional
    }

- `rules[].on` — `'ERROR'` (a readable HTTP failure status) or `'NETWORK'` (v2: the
  transport REJECTED — fetch TypeError). NETWORK exists because a sleeping backend may
  not answer CORS preflights: preflighted cross-origin calls then die as network errors
  (status 0) before any status could be read — found live on plist.twc1.net, where a
  simple GET got a readable 503 while `x-user-id`-preflighted calls on the same backend
  were opaque. Consumers usually declare both rules.
- `rules[].trigger` — HTTP status number, ERROR rules only. The recoverable signal is
  DATA (snapdeploy = 503, expired auth = 401), not hardcoded — a consumer's config decides.
- `rules[].url_pattern` — optional regex the request URL must match; missing = all URLs.
- `recovery.event` / `.payload` — bus event of the provider and its payload
  (`featBus.request(recovery.event, recovery.payload)` — requests are addressed by
  EVENT name, the bus routes to the first serve() handler).
- `recovery.payload` — passed through VERBATIM; the gate never inspects or alters it.
- `timeoutMs` — the bus request timeout; the bus default is only 5000ms, a recovery can
  run minutes (a wake ~3 min), so this MUST cover the provider's budget.
- `preflight` (v3, optional) — a cheap probe request fired BEFORE the app's first product
  request, so a sleeping backend is woken proactively instead of fed a doomed request
  burst. See **Versions** below for semantics.

## Loading signals

While an episode runs the gate signals `global-loading-start` (on begin) and
`global-loading-end` (on finish, resume OR fail) via an injected `deps.signal(name)`
(the js-web adapter wires it to `featBus.signal`). The signals are a UI HINT: feature
`global-loading` renders a blocking backdrop on them; without it the gate still works.
`deps.signal` is optional and may throw freely — recovery is never endangered by UI.

## Episode semantics (single-flight) — the heart of the contract

1. **One recovery per episode.** The FIRST matching failure starts ONE bus request and
   stores the pending promise. Concurrent matching failures park on that same promise —
   they never start a second.
2. **Hold before send.** Requests issued while an episode is in flight are NOT sent;
   they are queued (they would only pile failures onto the broken backend).
3. **Resolve → resume.** When the bus request RESOLVES, parked and held requests are
   re-sent once, in original order (parked first, then held). The gate does not inspect
   the resolved payload.
4. **Reject → fail the episode.** On reject, NO_HANDLER, or timeout: parked requests
   settle with their ORIGINAL outcome (the response for ERROR-parked, the transport
   error for NETWORK-parked); held requests reject with
   `{code: 'FEAT_GATE_RECOVERY_FAILED'}` (they were never sent, so they have no own failure).
5. **No loops.** A replayed request that fails again does NOT retrigger the recovery
   (it settles with its response). A fresh matching failure after a completed episode
   may start a NEW episode (the cause came back — e.g. the backend slept again).
6. **Pass-through.** Everything else (non-matching failures, all successes, network
   errors) behaves exactly like the unwrapped pipeline; the gate never alters responses.

## Core API (framework-agnostic, `featGate.createGate` in index.js)

    createGate(config, deps) -> gate
    deps: { request(url, init) -> Promise<Response>,          // the REAL transport
            recover() -> Promise<any>,                        // typically featBus.request
            signal?(name) }                                   // UI hints (loading), optional
    gate.request(url, init) -> Promise<Response>              // the gated entry point

- Pure JS state machine: idle → recovering → (resumed|failed); no DOM, no fetch, no bus —
  the js-web adapter (same file, browser-only block) injects fetch/featBus and exposes
  `window.featGate.request`; a future ng/axios namespace vendors the same file and calls
  `featGate.createGate` with its own deps (the file evals in node: root falls back to
  globalThis, the adapter block skips without a document).
- `gate.request` is the only public call; `gate.state()` ('idle'|'recovering'|'resumed'|'failed')
  exists for tests/diagnostics.
- Misconfigured gate (no rules / missing recovery address / missing deps) = pure
  passthrough — a feature must never break the hosting page.

## Consumer contract (adapter responsibilities)

The ONLY host-specific part is the pipeline hook. An adapter must:

- route every app request through `gate.request` (js-web: pass `featGate.request` instead
  of fetch, or set `autoPatch: true` to wrap `window.fetch`; ng: an HttpInterceptor; axios:
  an adapter/interceptor calling the same core),
- feed config as build-time data (global `window.FEAT_GATE_CONFIG` or init arg — never a
  runtime fetch, per the feature contract),
- pick a recovery provider that honors resolve=resume / reject=give-up (wake-up v2 does:
  it resolves on awake, rejects on timeout).

## Versions

- **v3** (2026-12-27) — proactive `preflight`. Found live on plist.twc1.net: the
  reactive design let the app's whole boot burst (~9 GETs) hit a sleeping snapdeploy
  container — every one `ERR_TIMED_OUT` — before the FIRST failure could park the rest,
  and only then did the wake POST leave. v3 makes first contact ONE cheap probe:

  - **Lazy and once.** The probe starts on the app's FIRST gated request, once per gate
    instance — pages that never call the API never probe. That first request and any
    concurrent ones are HELD (the existing hold-before-send queue) until the probe
    settles; nothing is sent to a possibly-sleeping backend on blind trust.
  - **Judged by the same rules.** The probe goes through the same transport and is
    evaluated by the same `rules`:
    `response.ok` → probe passes, held requests release in original order, state `idle`;
    a matching failure (readable rule status, or transport rejection) → the episode
    starts with the probe as its first failure — ONE recovery before any product
    request was ever sent, then held requests replay once (episode semantics unchanged);
    a NON-matching failure (e.g. 500 against a 503-rule) → the backend is awake but
    broken — held requests release untouched and each reports its own real failure.
    `url_pattern` applies to the probe URL like any other: a probe that can never match
    can only pass or pass-through, never recover.
  - **Probe timeout.** Adapters SHOULD inject `deps.probe(url, timeoutMs)` backed by an
    AbortController (js-web does). Without one the core races the plain transport
    against `timeoutMs` — a timeout is treated as a transport rejection, and the
    un-aborted request is left to dangle. `timeoutMs` missing or <= 0 → no timeout.
  - **Silent probe.** The probe emits no loading signals; an episode begun by the probe
    signals exactly like any v2 episode (the probe is fast — a sleeping snapdeploy
    answers a simple GET with a readable 503 in ~50ms, so a backdrop flash would only
    flicker).
  - `gate.state()` may additionally report `'probing'`.
  - Misconfigured preflight (no `url` string) → no probe: v3 behaves exactly like v2.
- **v2** — the NETWORK rule: a transport rejection (fetch TypeError) can be declared
  recoverable, because a sleeping backend may not answer CORS preflights — preflighted
  calls then die as network errors before any status could be read.
- **v1** — ERROR rules only, bus recovery, single-flight episodes.

Edit HERE, re-publish to `features/`; never edit a published version dir in place.
