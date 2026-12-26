(function () {
  'use strict';

  // featBus v2 — js-sw namespace (docs/bus.md): the bus for MV3 service workers.
  // Same envelopes, same public API as the js-web namespace — different transport:
  // no document exists in a worker, so envelopes ride the feat-bus-relay
  // chrome.runtime messages the extension shell already speaks. The bus IS the
  // relay here: install it in the service worker and it takes over the relay
  // role —
  //   - request envelopes for events this SW serves() are answered locally and
  //     NOT rebroadcast (no echo back to the pages, so no NO_HANDLER race with
  //     the requester's own bus);
  //   - everything else is rebroadcast with __relayed: true, preserving the v1
  //     relay semantics (pages exchange envelopes through the SW echo);
  //   - NO_HANDLER is silent in the SW: another context may serve the event.
  // contract: 2 pairs atomically with js-web v2 — a v1 page and a v2 worker
  // never cross-answer (each side drops the other's envelopes on the contract
  // field), so a cutover is all-or-nothing across a connected context set.
  // If a featBus with the same contract version already exists, this script is
  // a no-op — never define it twice.
  var CONTRACT = 2;
  var RELAY = 'feat-bus-relay';
  var LOG_LIMIT = 200;
  var DEFAULT_TIMEOUT_MS = 5000;

  if (self.featBus && self.featBus.contract === CONTRACT) return;

  var served = {};        // event -> [handler] — active responders (featBus.serve)
  var handlers = [];      // {pattern, fn} — passive listeners (featBus.on)
  var pending = {};       // reqId -> {resolve, reject, timer} — SW-originated requests
  var logBuffer = [];

  function uuid() {
    if (self.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function envelope(kind, from, to, event, payload, reqId) {
    return {
      id: uuid(),
      contract: CONTRACT,
      kind: kind,
      from: from,
      to: to,
      event: event,
      payload: payload,
      reqId: reqId || undefined,
      ts: Date.now(),
    };
  }

  function send(env) {
    // sendMessage never delivers back to the sender, so the SW never loops on
    // its own envelopes; pages filter with the __relayed flag before relaying
    // them further.
    chrome.runtime.sendMessage({ type: RELAY, context: 'sw', env: env }).catch(function () { /* nobody listening yet */ });
  }

  function matches(pattern, env) {
    if (pattern === '*') return true;
    if (pattern.indexOf('signal:') === 0) return env.kind === 'signal' && env.event === pattern.slice(7);
    if (pattern.indexOf('request:') === 0) return env.kind === 'request' && env.event === pattern.slice(8);
    if (pattern.indexOf('from:') === 0) return env.from === pattern.slice(5);
    return pattern === env.event; // bare event name = any kind
  }

  function dispatch(env) {
    logBuffer.push(env);
    if (logBuffer.length > LOG_LIMIT) logBuffer.shift();
    // Passive listeners always see every envelope; a listener must never break the bus.
    handlers.slice().forEach(function (h) {
      if (matches(h.pattern, env)) {
        try { h.fn(env); } catch (err) { /* ignore */ }
      }
    });
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.type !== RELAY || !msg.env) return;
    var env = msg.env;
    // cross-contract envelopes are ignored on purpose — v1 and v2 never mix
    if (!env || env.contract !== CONTRACT) { sendResponse({ ok: true, handled: false }); return; }

    // answer requests locally when this SW serves the event; no rebroadcast —
    // the requester's own bus must not see its request echoed back
    if (env.kind === 'request' && env.to !== '*') {
      var responders = served[env.event];
      if (responders && responders.length) {
        var handler = responders[0];
        Promise.resolve().then(function () {
          return handler(env.payload, env.from);
        }).then(function (result) {
          send(envelope('response', env.to, env.from, env.event, result, env.reqId));
        }, function (err) {
          send(envelope('error', env.to, env.from, env.event,
            { code: 'HANDLER_ERROR', message: String(err && err.message || err) }, env.reqId));
        });
        dispatch(env);
        sendResponse({ ok: true, handled: true });
        return;
      }
      // NO_HANDLER here is silent: another context may serve the event — fall
      // through to the relay.
    }

    // responses/errors to SW-originated requests resolve their promise
    if (env.kind !== 'request' && env.reqId && pending[env.reqId]) {
      var p = pending[env.reqId];
      delete pending[env.reqId];
      clearTimeout(p.timer);
      if (env.kind === 'response') p.resolve(env.payload);
      else p.reject(env.payload || { code: 'HANDLER_ERROR', message: 'unknown error' });
    }

    dispatch(env);

    // relay: rebroadcast so pages keep exchanging envelopes through the SW.
    // __relayed marks envelopes already relayed once — pages won't relay them
    // again (their outbound bridges skip __relayed), so this can't loop.
    // Responses/errors addressed TO this SW are not echoed: their promise is
    // resolved above, pages have no use for them.
    if (!env.__relayed && !(env.to === 'sw' && (env.kind === 'response' || env.kind === 'error'))) {
      send({ ...env, __relayed: true });
    }
    sendResponse({ ok: true, handled: false });
  });

  self.featBus = {
    contract: CONTRACT,

    signal: function (event, payload, opts) {
      var o = opts || {};
      var env = envelope('signal', o.from || 'sw', o.to || '*', event, payload);
      env.__relayed = true; // SW-originated: pages must not echo it back through the relay
      send(env);
      dispatch(env);
    },

    request: function (event, payload, opts) {
      var o = opts || {};
      var timeoutMs = o.timeoutMs || DEFAULT_TIMEOUT_MS;
      var reqId = uuid();
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          delete pending[reqId];
          reject({ code: 'TIMEOUT', message: 'no answer for ' + event + ' within ' + timeoutMs + 'ms' });
        }, timeoutMs);
        pending[reqId] = {
          resolve: resolve,
          reject: reject,
          timer: timer,
        };
        var env = envelope('request', o.from || 'sw', o.to, event, payload, reqId);
        if (!env.to) delete env.to; // answerable by any served context, like js-web
        send(env);
        dispatch(env);
      });
    },

    serve: function (event, handler) {
      (served[event] = served[event] || []).push(handler);
      return function () {
        var list = served[event] || [];
        var i = list.indexOf(handler);
        if (i !== -1) list.splice(i, 1);
      };
    },

    on: function (pattern, fn) {
      var h = { pattern: pattern, fn: fn };
      handlers.push(h);
      return function () {
        var i = handlers.indexOf(h);
        if (i !== -1) handlers.splice(i, 1);
      };
    },

    log: function () {
      return logBuffer.slice();
    },
  };
})();
