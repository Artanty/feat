(function (root) {
  'use strict';

  // feat http-gate v4 — single-flight bus-recovery interceptor, per-rule recovery.
  // Spec: spec/http-gate.md (the contract; tests back/test/http-gate-v4.test.mjs pin it).
  //
  // v3 recap: on a config-matched failure the gate makes ONE bus request to a recovery
  // provider, parks failed requests, holds new ones before send, and replays everything
  // when the provider resolves (resolve = resume, reject = give up — payload-agnostic).
  // Optional preflight: the FIRST gated request triggers ONE cheap probe
  // (preflight {url, timeoutMs}); a probe matching a rule starts the episode BEFORE any
  // product request was sent; a passing probe releases held requests; a non-matching
  // probe failure releases them untouched.
  //
  // v4 adds PER-RULE recovery: a rule may carry its own `recovery {event, payload,
  // timeoutMs}` overriding the global one — one gate now covers different failures with
  // different providers (the live case: 503 → wake-up, 401 → auth.refresh). Rules
  // without a `recovery` keep using the global config. Episode semantics are unchanged
  // and single-flight per EPISODE. The loop guard is RULE-SCOPED in v4: a replayed
  // request that fails with the SAME rule never retriggers, but one that now matches
  // a DIFFERENT rule chains into a fresh episode with that rule's recovery
  // (wake 503 → replay → 401 → auth.refresh) — failures compose instead of colliding.
  //
  // Two layers in one file (single script tag for js-web consumers, same file evals in
  // node for tests / vending by future ng/axios namespaces):
  //   - createGate(config, deps)     pure core: no DOM, no fetch, no bus — deps injected
  //   - window.featGate              browser adapter: fetch drop-in + optional autoPatch
  //
  // Browser use:  window.FEAT_GATE_CONFIG = {rules:[…], recovery:{event, payload},
  //               timeoutMs, preflight?: {url, timeoutMs}}
  //               <script src="/http-gate/v4/js-web/"></script>
  //               fetch → featGate.request(url, init)   (or autoPatch: true to wrap fetch)
  var CONTRACT = 4;
  if (root.featGate) return; // whichever version loads first wins — never wrap twice

  function compilePattern(p) {
    var clean = String(p).replace(/^\/|\/$/, '');
    try { return new RegExp(clean); } catch (e) { return null; }
  }

  function createGate(config, deps) {
    var cfg = config || {};
    var rules = Array.isArray(cfg.rules) ? cfg.rules.slice() : [];
    var rec = cfg.recovery || {};
    // misconfigured gate = pure passthrough — a feature must never break the host page.
    // v4: the global recovery is optional when at least one rule carries its own.
    var hasRuleRecovery = rules.some(function (r) { return r && r.recovery && r.recovery.event; });
    if (!rules.length || (!hasRuleRecovery && !rec.event) ||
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

    // v4: return the matched RULE (its .recovery decides the episode), null on no match
    function matchRule(url, status) {
      var found = null;
      rules.some(function (r) {
        if (!r || !urlMatches(r, url)) return false;
        var hit = r.on === 'NETWORK' ? status === undefined
          : (r.on === 'ERROR' && status !== undefined && Number(r.trigger) === Number(status));
        if (hit) { found = r; return true; }
        return false;
      });
      return found;
    }

    function beginEpisode(rule) {
      state = 'recovering';
      signal('global-loading-start');
      var recovery = (rule && rule.recovery) || cfg.recovery || {};
      pending = Promise.resolve(deps.recover(recovery)).then(function () {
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
        if (resumed) send(item.url, item.init, item.res, item.rej, true, item.rule); // retry ONCE
        // parked requests settle with their ORIGINAL outcome — response or error
        else if ('response' in item) item.res(item.response);
        else item.rej(item.error);
      });
      h.forEach(function (item) {
        if (resumed) send(item.url, item.init, item.res, item.rej, false, null);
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
        var rule = matchRule(pre.url, status);
        if (rule) { beginEpisode(rule); return; } // asleep: wake FIRST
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

    function send(url, init, res, rej, retried, parkedRule) {
      deps.request(url, init).then(function (response) {
        if (response && response.ok) return res(response);
        var status = response && response.status;
        if (pending) { // an episode is already running: join it, never start a second
          parked.push({ url: url, init: init, res: res, rej: rej, response: response, rule: parkedRule });
          return;
        }
        // loop guard: a replayed request may start a new episode ONLY when it now
        // matches a DIFFERENT rule (wake → replay → 401 chains to auth.refresh);
        // same-rule failures never retrigger (v2/v3 keep)
        var rule = matchRule(url, status);
        var allowed = !retried || (rule && rule !== parkedRule);
        if (rule && allowed) {
          parked.push({ url: url, init: init, res: res, rej: rej, response: response, rule: rule });
          beginEpisode(rule);
          return;
        }
        res(response); // retried failure (loop guard) or non-matching: pass through
      }, function (err) {
        // transport rejection: a NETWORK rule makes it recoverable (v2 — the sleeping
        // snapdeploy does not answer CORS preflights, so preflighted API calls die as
        // network errors long before any 503 could be read)
        if (pending) {
          parked.push({ url: url, init: init, res: res, rej: rej, error: err, rule: parkedRule });
          return;
        }
        var rule = matchRule(url, undefined);
        var allowed = !retried || (rule && rule !== parkedRule);
        if (rule && allowed) {
          parked.push({ url: url, init: init, res: res, rej: rej, error: err, rule: rule });
          beginEpisode(rule);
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
          // v4: the core passes the matched rule's recovery (or null → the global one);
          // per-rule timeoutMs wins over the global timeoutMs over the 200000 default
          recover: function (recovery) {
            var r = recovery || conf.recovery || {};
            var timeoutMs = r.timeoutMs || conf.timeoutMs || 200000; // bus default is 5s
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
