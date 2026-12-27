(function (root) {
  'use strict';

  // feat http-gate v3 — single-flight bus-recovery interceptor with proactive preflight.
  // Spec: spec/http-gate.md (the contract; tests back/test/http-gate-v3.test.mjs pin it).
  //
  // v2 recap: on a config-matched failure the gate makes ONE bus request to a declared
  // recovery provider (featBus.request(recovery.event, recovery.payload)), parks failed
  // requests, holds new ones before send, and replays everything when the provider
  // resolves. The gate is payload-agnostic: resolve = resume, reject = give up. It knows
  // nothing about waking — wake-up v2 is just one provider. While an episode runs the
  // gate emits global-loading-start / global-loading-end signals (feat global-loading
  // shows a blocking backdrop) — inject deps.signal to override, omit it to stay silent.
  //
  // v3 adds the optional preflight: instead of letting the app's whole boot burst hit a
  // possibly-sleeping backend and reacting to the first failure, the FIRST gated request
  // triggers ONE cheap probe (config: preflight {url, timeoutMs}); concurrent requests
  // are held; a probe that matches a rule starts the recovery episode BEFORE any product
  // request was ever sent. Found live on plist.twc1.net: ~9 boot GETs all timed out
  // against the sleeping container before the reactive episode could park the rest, and
  // the wake POST only left after the damage. A probe that passes releases the held
  // requests immediately; a NON-matching probe failure (awake-but-broken backend)
  // releases them untouched to report their own real errors.
  //
  // Two layers in one file (single script tag for js-web consumers, same file evals in
  // node for tests / vending by future ng/axios namespaces):
  //   - createGate(config, deps)     pure core: no DOM, no fetch, no bus — deps injected
  //   - window.featGate              browser adapter: fetch drop-in + optional autoPatch
  //
  // Browser use:  window.FEAT_GATE_CONFIG = {rules:[…], recovery:{event, payload},
  //               timeoutMs, preflight?: {url, timeoutMs}}
  //               <script src="/http-gate/v3/js-web/"></script>
  //               fetch → featGate.request(url, init)   (or autoPatch: true to wrap fetch)
  var CONTRACT = 3;
  if (root.featGate) return; // whichever version loads first wins — never wrap twice

  function compilePattern(p) {
    var clean = String(p).replace(/^\/|\/$/g, '');
    try { return new RegExp(clean); } catch (e) { return null; }
  }

  function createGate(config, deps) {
    var cfg = config || {};
    var rules = Array.isArray(cfg.rules) ? cfg.rules.slice() : [];
    var rec = cfg.recovery || {};
    // misconfigured gate = pure passthrough — a feature must never break the host page
    if (!rules.length || !rec.event ||
        typeof deps.request !== 'function' || typeof deps.recover !== 'function') {
      return {
        request: function (url, init) { return deps.request(url, init); },
        state: function () { return 'idle'; },
      };
    }

    // v3 preflight: optional, must name a url; anything else = no probe (exact v2)
    var pre = cfg.preflight && typeof cfg.preflight.url === 'string' ? cfg.preflight : null;
    var probed = !pre;   // requests are held until the probe settles (once per gate)
    var probing = false;

    var state = 'idle';
    var pending = null;   // set only while a recovery episode runs
    var parked = [];      // failed requests awaiting retry after resume
    var held = [];        // requests held before send while recovering (or probing)

    function signal(name) {
      if (typeof deps.signal === 'function') {
        try { deps.signal(name); } catch (e) { /* a UI hint must never break recovery */ }
      }
    }

    function urlMatches(rule, url) {
      if (!rule.url_pattern) return true;
      var re = compilePattern(rule.url_pattern);
      return re ? re.test(url) : url.indexOf(String(rule.url_pattern)) !== -1;
    }

    function matches(url, status) {
      // status === undefined means the transport REJECTED (network error)
      return rules.some(function (r) {
        if (!r || !urlMatches(r, url)) return false;
        if (r.on === 'NETWORK') return status === undefined;
        if (r.on === 'ERROR') return status !== undefined && Number(r.trigger) === Number(status);
        return false;
      });
    }

    function beginEpisode() {
      state = 'recovering';
      signal('global-loading-start');
      pending = Promise.resolve(deps.recover()).then(function () {
        finishEpisode(true); // resolve = resume; the payload is the provider's business
      }, function () {
        finishEpisode(false); // reject/NO_HANDLER/timeout: fail the episode, never the pipeline
      });
    }

    function finishEpisode(resumed) {
      var p = parked, h = held;
      parked = []; held = []; pending = null;
      state = resumed ? 'resumed' : 'failed';
      signal('global-loading-end');
      p.forEach(function (item) {
        if (resumed) send(item.url, item.init, item.res, item.rej, true); // retry ONCE
        // parked requests settle with their ORIGINAL outcome — response or error
        else if ('response' in item) item.res(item.response);
        else item.rej(item.error);
      });
      h.forEach(function (item) {
        if (resumed) send(item.url, item.init, item.res, item.rej, false);
        else {
          var e = new Error('feat http-gate: recovery failed; request was never sent');
          e.code = 'FEAT_GATE_RECOVERY_FAILED';
          item.rej(e);
        }
      });
    }

    function flushHeld() {
      // probe passed (or non-matching probe failure): release held requests untouched,
      // in original order — each will see (and report) its own real outcome
      var h = held.splice(0);
      state = 'idle';
      h.forEach(function (item) { send(item.url, item.init, item.res, item.rej, false); });
    }

    function startProbe() {
      probing = true;
      state = 'probing';
      var done = false;
      // status === undefined means the transport REJECTED (incl. a probe timeout)
      var settle = function (status, response) {
        if (done) return; // the core-race fallback may settle twice (late real response)
        done = true;
        clear(); // disarm the race timer — no dangling wakeups after a settled probe
        probing = false;
        probed = true;
        if (status !== undefined && response && response.ok) { flushHeld(); return; }
        if (matches(pre.url, status)) { beginEpisode(); return; } // asleep: wake FIRST
        flushHeld(); // awake-but-broken (non-matching): let requests see real errors
      };
      var p = (typeof deps.probe === 'function')
        ? deps.probe(pre.url, pre.timeoutMs)
        : deps.request(pre.url, { method: 'GET' });
      var ms = Number(pre.timeoutMs);
      var timer = null;
      if (typeof deps.probe !== 'function' && ms > 0) {
        // no abortable probe dep: race a timer — the un-aborted request dangles
        // (adapters SHOULD supply deps.probe with an AbortController; spec/http-gate.md)
        p = Promise.race([p, new Promise(function (_, rej) {
          timer = setTimeout(function () { rej(new Error('feat http-gate: preflight timeout')); }, ms);
        })]);
      }
      var clear = function () { if (timer) clearTimeout(timer); };
      p.then(function (response) {
        settle(response && response.status, response);
      }, function () {
        settle(undefined, null);
      });
    }

    function send(url, init, res, rej, retried) {
      deps.request(url, init).then(function (response) {
        if (response && response.ok) return res(response);
        var status = response && response.status;
        if (pending) { // an episode is already running: join it, never start a second
          parked.push({ url: url, init: init, res: res, rej: rej, response: response });
          return;
        }
        if (!retried && matches(url, status)) { // fresh failure matches a rule: new episode
          parked.push({ url: url, init: init, res: res, rej: rej, response: response });
          beginEpisode();
          return;
        }
        res(response); // retried failure (loop guard) or non-matching: pass through
      }, function (err) {
        // transport rejection: a NETWORK rule makes it recoverable (v2 — the sleeping
        // snapdeploy does not answer CORS preflights, so preflighted API calls die as
        // network errors long before any 503 could be read)
        if (pending) {
          parked.push({ url: url, init: init, res: res, rej: rej, error: err });
          return;
        }
        if (!retried && matches(url, undefined)) {
          parked.push({ url: url, init: init, res: res, rej: rej, error: err });
          beginEpisode();
          return;
        }
        rej(err); // network errors with no NETWORK rule: pass through (v1 behavior)
      });
    }

    return {
      request: function (url, init) {
        return new Promise(function (res, rej) {
          if (pending) { // hold BEFORE send — don't feed the broken backend
            held.push({ url: url, init: init, res: res, rej: rej });
            return;
          }
          if (!probed) { // v3: hold the boot burst until the probe settles
            held.push({ url: url, init: init, res: res, rej: rej });
            if (!probing) startProbe();
            return;
          }
          send(url, init, res, rej, false);
        });
      },
      state: function () { return state; },
    };
  }

  var api = { contract: CONTRACT, createGate: createGate };

  // ---- browser adapter ------------------------------------------------------------------
  if (typeof document !== 'undefined') {
    var conf = root.FEAT_GATE_CONFIG || {};
    var instance = null;
    var origFetch = null;

    function gate() {
      if (!instance) {
        instance = createGate(conf, {
          request: function (url, init) { return root.fetch(url, init); },
          // v3: abortable preflight probe — the sleeping edge can also HANG a request,
          // and a hung probe must not stall the boot for the whole recovery budget
          probe: conf.preflight ? function (url, timeoutMs) {
            var ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
            var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timer = ctrl && ms ? setTimeout(function () { ctrl.abort(); }, ms) : 0;
            var clear = function () { if (timer) clearTimeout(timer); };
            return root.fetch(url, { method: 'GET', signal: ctrl ? ctrl.signal : undefined }).then(
              function (r) { clear(); return r; },
              function (e) { clear(); throw e; }
            );
          } : undefined,
          recover: function () {
            var r = conf.recovery || {};
            var timeoutMs = conf.timeoutMs || 200000; // bus default is 5s — a recovery runs minutes
            return root.featBus.request(r.event, r.payload || {}, { timeoutMs: timeoutMs });
          },
          signal: function (name) { root.featBus.signal(name); },
        });
      }
      return instance;
    }

    api.request = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      return gate().request(url, init);
    };

    if (conf.autoPatch && typeof root.fetch === 'function') {
      origFetch = root.fetch;
      root.fetch = function (input, init) { return api.request(input, init); };
      api.restore = function () { root.fetch = origFetch; };
    }
  }

  root.featGate = api;
})(typeof window !== 'undefined' ? window : globalThis);
