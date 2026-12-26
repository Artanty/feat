# bus

`window.featBus` (pages) / `self.featBus` (service workers) — the reference
implementation of the feature contract's messaging half: envelope routing,
request/reply with correlation ids, timeouts, error codes, log buffer.

## How it works

Stateless helper, no shared instance between bundles, no load order: whichever
copy loads first defines `featBus`; later copies of the same contract version are
no-ops. The transport is namespace-specific:

- **js-web** — CustomEvents on `document` (event `feat-bus`, `detail` = the envelope).
- **js-sw** (v2+) — in an MV3 service worker there is no `document`, so envelopes
  ride the extension shell's `feat-bus-relay` `chrome.runtime` messages. The bus
  takes over the relay role: requests for events the SW `serve()`s are answered
  locally and NOT rebroadcast (no echo back to the pages, so no NO_HANDLER race
  with the requester's own bus); everything else is rebroadcast with
  `__relayed: true`, preserving the plain-relay semantics. NO_HANDLER is silent
  in the SW — another context may serve the event.

Full spec: [feature-contract](/docs/feature-contract).

## Environments

js-web (pages), js-sw (MV3 service workers, v2+).

## Inputs (API)

```js
featBus.signal(event, payload, {from, to})               // broadcast a signal
featBus.request(to, event, payload, {timeoutMs = 5000, from})  // → Promise<payload>
featBus.serve(event, (payload, from) => result)          // answer requests; returns unsubscribe
featBus.on(pattern, handler)                             // "*", "signal:<event>", "request:<event>", "from:<address>"
featBus.log()                                            // last 200 envelopes
```

## Outputs & triggers

Envelopes: kinds signal / request / response / error; requests are routed to the
first `serve()` handler for the event; no handler → `error` `{code:
"NO_HANDLER"}` (pages only — the SW relay stays silent); handler throw →
`HANDLER_ERROR`; no answer in time → Promise rejects `{code: "TIMEOUT"}`.
Passive `on()` listeners see everything. v2 pages: a NO_HANDLER from the local
page is not terminal — the request may still be answered by a relayed context
(e.g. a service worker), so it is parked and only rejects with NO_HANDLER if
nothing answers within the timeout window.

## Lifecycle slot

Background/`app-init` (load early; features that need request/reply depend on it —
though features must degrade silently when it is absent, per contract).

## Consumers

| project | language | notes |
|---|---|---|
| plst | js-web (React web) | planned: load in app-init slot alongside wake-up |
| ext (web-host + web-ext) | js-web + js-sw (v2) | sidepanel iframe host page (js-web v2) + service worker (js-sw v2); cutover is atomic per contract |

## Versions

- **v1** (2026-11-13) — contract 1: envelope + kinds + reqId correlation, serve/on API,
  NO_HANDLER/TIMEOUT/HANDLER_ERROR, 200-entry log ring buffer. js-web only.
- **v2** (2026-12-26) — contract 2: same envelopes and API as v1; adds the js-sw
  namespace (service-worker transport over the feat-bus-relay, with the SW acting
  as the relay + local request answering). contract: 2 makes v1/v2 pairing
  atomic — a v1 page and a v2 worker never cross-answer. Pages park a local
  NO_HANDLER and keep waiting (cross-context serving) — a NO_HANDLER now
  rejects at the timeout, not immediately.
