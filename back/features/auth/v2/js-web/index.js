(function () {
  'use strict';

  // <auth-login> v2 — login UI + session + http-gate 401 recovery provider (js-web).
  // Contract: spec/auth.md. Talks to a standalone au@back (au-back-url attribute —
  // build-time data; hosts bake their PRJ_AU_BACK_URL row into it).
  //   - provider <select>: inner first + selected by default (au convention: inner =
  //     login WITHOUT the provider field); externals from POST /provider/getProviders.
  //   - POST /auth-token/login {email, password, provider?}; POST /auth-token/refresh
  //     {refreshToken}. Tokens live in localStorage: accessToken, refreshToken, userName.
  //   - featBus.serve('auth.session') -> {accessToken, userName} | null.
  //   - featBus.serve('auth.refresh') — the http-gate recovery provider (bus contract:
  //     resolve = resume, reject = give up): refresh if possible, else open the login
  //     form and resolve on successful login. Single-flight (waiters join).
  //   - featBus.serve('auth.signout') (v2) — clears the session, fires auth-signed-out.
  //     Served here so the serve exists even in hosts that mount only <auth-login>.
  //   - auto-header attr (comma list of URL prefixes, or '*'): wraps window.fetch ONCE
  //     to add Authorization: Bearer <accessToken> at SEND time for matching URLs.
  //     Send-time is the point: http-gate replays park/recover episodes with the
  //     ORIGINAL init — a header baked into init replays stale even after a successful
  //     refresh. The gate adapter reads root.fetch dynamically, so the wrapper sits
  //     BELOW the gate and every replay gets the CURRENT token. An explicit
  //     Authorization header in init is never overridden.
  // Missing au-back-url -> render nothing + feat:error (a feature never breaks the page).
  //
  // v2 adds <auth-user> (same bundle): the signed-in name + a sign-out control for the
  // host's header — pure display chrome, no login form. Reads the SAME localStorage
  // session, re-renders on the auth-* element events, and serves auth.signout itself so
  // hosts that mount only the display element still get a working sign-out.

  var LS_ACCESS = 'accessToken';
  var LS_REFRESH = 'refreshToken';
  var LS_USER = 'userName';

  function esc(value) {
    return String(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fire(el, name, detail) {
    el.dispatchEvent(new CustomEvent(name, { detail: detail || {}, bubbles: true }));
  }

  function api(base, path, body) {
    return fetch(String(base).replace(/\/+$/, '') + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  // localStorage is the session's single storage — both elements read these keys.
  function readSession() {
    var accessToken = localStorage.getItem(LS_ACCESS);
    if (!accessToken) return null;
    return { accessToken: accessToken, userName: localStorage.getItem(LS_USER) || '' };
  }

  function clearSessionStorage() {
    localStorage.removeItem(LS_ACCESS);
    localStorage.removeItem(LS_REFRESH);
    localStorage.removeItem(LS_USER);
  }

  class AuthLogin extends HTMLElement {
    static get observedAttributes() { return ['au-back-url', 'auto-header']; }

    connectedCallback() {
      this.__providers = null;
      this.__waiters = [];           // pending auth.refresh recoveries (single-flight)
      this.__recoveryInFlight = false;
      this.__busTimer = null;
      this.serveBus();
      this.installAutoHeader();
      this.render();
      fire(this, 'feat:ready', { feature: 'auth', version: 'v2' });
    }

    disconnectedCallback() {
      if (this.__busTimer) { clearInterval(this.__busTimer); this.__busTimer = null; }
      if (this.__unserveSession) this.__unserveSession();
      if (this.__unserveRefresh) this.__unserveRefresh();
      if (this.__unserveSignout) this.__unserveSignout();
    }

    attributeChangedCallback(name, oldV, newV) {
      if (oldV === newV || !this.shadowRoot) return;
      if (name === 'au-back-url') {
        this.__providers = null;    // providers belong to the previous back
        this.render();
      } else if (name === 'auto-header' && window.__authAutoHeader) {
        window.__authAutoHeader(newV);
      }
    }

    // ---- bus (any-order loading, bounded poll — wake-up v2 pattern) ----------------

    serveBus() {
      var self = this;
      if (window.featBus && window.featBus.serve) return this.bindBus();
      var tries = 0;
      this.__busTimer = setInterval(function () {
        tries += 1;
        if (window.featBus && window.featBus.serve) {
          clearInterval(self.__busTimer);
          self.__busTimer = null;
          self.bindBus();
        } else if (tries > 80) { // ~20s
          clearInterval(self.__busTimer);
          self.__busTimer = null;
        }
      }, 250);
    }

    bindBus() {
      var self = this;
      this.__unserveSession = window.featBus.serve('auth.session', function () {
        return self.session();
      });
      this.__unserveRefresh = window.featBus.serve('auth.refresh', function () {
        return self.recover();
      });
      this.__unserveSignout = window.featBus.serve('auth.signout', function () {
        self.logout();
        return { signedOut: true };
      });
    }

    // ---- auto-header (send-time Bearer injection, below the gate) -------------------

    installAutoHeader() {
      var raw = (this.getAttribute('auto-header') || '').trim();
      if (!raw || !window.fetch) return;
      if (window.__authAutoHeader) { window.__authAutoHeader(raw); return; } // already wrapped
      var prefixes = raw.split(',').map(function (s) { return s.trim().replace(/\/+$/, ''); })
        .filter(Boolean);
      var orig = window.fetch;
      window.__authAutoHeader = function (update) {
        if (update) {
          prefixes = update.split(',').map(function (s) { return s.trim().replace(/\/+$/, ''); })
            .filter(Boolean);
        }
      };
      window.fetch = function (input, init) {
        try {
          var url = typeof input === 'string' ? input : (input && input.url) || String(input);
          var matches = prefixes.indexOf('*') !== -1 ||
            prefixes.some(function (p) { return url.indexOf(p) === 0; });
          var hasAuth = init && init.headers && String(init.headers['Authorization'] || init.headers['authorization'] || '') !== '';
          var token = localStorage.getItem(LS_ACCESS);
          if (matches && !hasAuth && token) {
            init = Object.assign({}, init || {});
            init.headers = Object.assign({}, init.headers || {});
            init.headers['Authorization'] = 'Bearer ' + token;
          }
        } catch (e) { /* the wrapper must never break the transport */ }
        return orig.call(this, input, init);
      };
    }

    // ---- session storage ----------------------------------------------------------

    session() {
      return readSession();
    }

    storeSession(data) {
      localStorage.setItem(LS_ACCESS, data.accessToken);
      if (data.refreshToken) localStorage.setItem(LS_REFRESH, data.refreshToken);
      localStorage.setItem(LS_USER, String(data.userName || (data.user && data.user.username) || ''));
    }

    clearSession() {
      clearSessionStorage();
    }

    // ---- providers -----------------------------------------------------------------

    loadProviders() {
      var self = this;
      if (this.__providers) return Promise.resolve(this.__providers);
      return api(this.getAttribute('au-back-url'), '/provider/getProviders').then(function (r) {
        var rows = (r.ok && r.data && Array.isArray(r.data.data)) ? r.data.data.slice() : [];
        // inner first, default; filter a server-side duplicate of id 0
        self.__providers = [{ id: 0, name: 'inner' }].concat(
          rows.filter(function (p) { return p && Number(p.id) !== 0; })
        );
        return self.__providers;
      }, function () { // au unreachable: inner-only login still works
        self.__providers = [{ id: 0, name: 'inner' }];
        return self.__providers;
      });
    }

    // ---- login / refresh -----------------------------------------------------------

    login(email, password, providerId) {
      var self = this;
      var body = { email: email, password: password };
      if (providerId !== 0 && providerId !== '' && providerId !== undefined && providerId !== null) {
        body.provider = providerId;
      }
      return api(this.getAttribute('au-back-url'), '/auth-token/login', body).then(function (r) {
        if (!r.ok || !r.data || !r.data.accessToken) {
          throw new Error((r.data && r.data.message) || ('login failed (HTTP ' + r.status + ')'));
        }
        self.storeSession(r.data);
        self.render();
        fire(self, 'auth-signed-in', { userName: localStorage.getItem(LS_USER), user: r.data.user || null });
        return self.session();
      });
    }

    refreshToken() {
      var self = this;
      var token = localStorage.getItem(LS_REFRESH);
      if (!token) return Promise.reject(new Error('auth: no refreshToken stored'));
      return api(this.getAttribute('au-back-url'), '/auth-token/refresh', { refreshToken: token })
        .then(function (r) {
          if (!r.ok || !r.data || !r.data.accessToken) {
            throw new Error((r.data && r.data.message) || 'refresh failed');
          }
          var userName = localStorage.getItem(LS_USER); // refresh response carries tokens only
          self.storeSession({ accessToken: r.data.accessToken, refreshToken: r.data.refreshToken, userName: userName });
          self.render();
          fire(self, 'auth-refreshed', { userName: userName });
          return self.session();
        });
    }

    logout() {
      this.clearSession();
      this.render();
      fire(this, 'auth-signed-out', {});
    }

    // ---- recovery (http-gate provider) — single-flight, waiters join ----------------

    recover() {
      var self = this;
      if (this.__recoveryInFlight) {
        return new Promise(function (resolve, reject) {
          self.__waiters.push({ resolve: resolve, reject: reject });
        });
      }
      this.__recoveryInFlight = true;
      return this.refreshToken().then(function (session) {
        self.settleRecovery(session);
        return session;
      }, function () {
        // refresh impossible/failed: the user must log in again — open the form and
        // resolve the recovery when login succeeds (resolve = resume per bus contract)
        self.openForm();
        return new Promise(function (resolve, reject) {
          self.__waiters.push({ resolve: resolve, reject: reject });
        });
      });
    }

    settleRecovery(session) {
      this.__recoveryInFlight = false;
      (this.__waiters || []).forEach(function (w) { w.resolve(session); });
      this.__waiters = [];
    }

    // ---- ui ------------------------------------------------------------------------

    openForm() {
      if (!this.shadowRoot) return;
      this.__open = true;
      this.render();
      var email = this.shadowRoot.querySelector('.email');
      if (email) email.focus();
    }

    onSubmit(ev) {
      ev.preventDefault();
      var self = this;
      var email = this.shadowRoot.querySelector('.email').value.trim();
      var password = this.shadowRoot.querySelector('.password').value;
      var providerId = Number(this.shadowRoot.querySelector('.provider').value);
      if (!email || !password) { this.setStatus('email and password required'); return; }
      this.setStatus('signing in…');
      this.loadProviders().then(function (providers) {
        var known = providers.some(function (p) { return Number(p.id) === providerId; });
        return self.login(email, password, known ? providerId : 0);
      }).then(function (session) {
        self.__open = false;
        self.setStatus('');
        self.render();
        // a successful login also settles any pending gate recovery
        if (self.__recoveryInFlight) self.settleRecovery(session);
      }, function (err) {
        self.setStatus(err && err.message ? err.message : 'login failed');
      });
    }

    setStatus(text) {
      var el = this.shadowRoot && this.shadowRoot.querySelector('.status');
      if (el) el.textContent = text || '';
    }

    render() {
      var self = this;
      if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
      var base = (this.getAttribute('au-back-url') || '').trim();
      if (!base) {
        this.shadowRoot.innerHTML = '';
        fire(this, 'feat:error', { feature: 'auth', error: 'missing au-back-url attribute' });
        return;
      }

      var session = this.session();
      if (session && !this.__open) {
        this.shadowRoot.innerHTML =
          '<style>' + this.styles() + '</style>' +
          '<span class="badge"><span class="dot on"></span>' + esc(session.userName || 'signed in') +
          ' <button class="out" type="button">sign out</button></span>';
        this.shadowRoot.querySelector('.out').addEventListener('click', function () { self.logout(); });
        return;
      }

      this.shadowRoot.innerHTML =
        '<style>' + this.styles() + '</style>' +
        '<form class="panel">' +
        '  <select class="provider"></select>' +
        '  <input class="email" type="text" autocomplete="username" placeholder="email">' +
        '  <input class="password" type="password" autocomplete="current-password" placeholder="password">' +
        '  <button type="submit">sign in</button>' +
        '  <span class="status"></span>' +
        '</form>';

      var select = this.shadowRoot.querySelector('.provider');
      this.loadProviders().then(function (providers) {
        select.innerHTML = providers.map(function (p) {
          return '<option value="' + esc(p.id) + '"' + (Number(p.id) === 0 ? ' selected' : '') + '>' +
            esc(p.name) + '</option>';
        }).join('');
      });
      this.shadowRoot.querySelector('form').addEventListener('submit', function (e) { self.onSubmit(e); });
    }

    styles() {
      return ':host { font: 12px/1.4 ui-monospace, Menlo, Consolas, monospace; }' +
        '.badge { display: inline-flex; align-items: center; gap: 6px; background: rgba(30,30,30,.82);' +
        '  color: #eee; border-radius: 6px; padding: 3px 8px; }' +
        '.dot { width: 6px; height: 6px; border-radius: 50%; background: #4caf50; }' +
        '.out { all: unset; cursor: pointer; color: #e0533d; }' +
        '.panel { display: flex; flex-direction: column; gap: 6px; width: 200px;' +
        '  background: rgba(30,30,30,.92); color: #eee; border-radius: 8px; padding: 10px; }' +
        'input, select, button { font: inherit; padding: 4px 6px; border-radius: 4px;' +
        '  border: 1px solid #555; background: #1c1c1c; color: #eee; }' +
        'button[type=submit] { cursor: pointer; background: #2e5d32; border-color: #4caf50; }' +
        '.status { color: #e2b93b; min-height: 1em; }';
    }
  }

  // <auth-user> v2 — the signed-in display chrome: user name + sign-out control for the
  // host's header. No login form, no au-back-url needed — it renders whatever the login
  // element stored and follows the auth-* element events. Renders NOTHING when signed out
  // (the host's gate switches to the login screen). signout attr:
  //   absent/on (default) — show the sign-out button; "off" — name only.
  class AuthUser extends HTMLElement {
    static get observedAttributes() { return ['signout']; }

    connectedCallback() {
      this.__busTimer = null;
      this.__docUnsubs = [];
      var self = this;
      // auth-* events bubble from <auth-login> through document — follow the session
      ['auth-signed-in', 'auth-refreshed', 'auth-signed-out'].forEach(function (name) {
        function on() { self.render(); }
        document.addEventListener(name, on);
        self.__docUnsubs.push(function () { document.removeEventListener(name, on); });
      });
      this.serveBus();
      this.render();
      fire(this, 'feat:ready', { feature: 'auth', version: 'v2', element: 'auth-user' });
    }

    disconnectedCallback() {
      if (this.__busTimer) { clearInterval(this.__busTimer); this.__busTimer = null; }
      if (this.__unserveSignout) this.__unserveSignout();
      (this.__docUnsubs || []).forEach(function (un) { un(); });
      this.__docUnsubs = [];
    }

    attributeChangedCallback(name, oldV, newV) {
      if (oldV === newV || !this.shadowRoot) return;
      this.render();
    }

    serveBus() {
      var self = this;
      if (window.featBus && window.featBus.serve) return this.bindBus();
      var tries = 0;
      this.__busTimer = setInterval(function () {
        tries += 1;
        if (window.featBus && window.featBus.serve) {
          clearInterval(self.__busTimer);
          self.__busTimer = null;
          self.bindBus();
        } else if (tries > 80) { // ~20s
          clearInterval(self.__busTimer);
          self.__busTimer = null;
        }
      }, 250);
    }

    bindBus() {
      var self = this;
      // The login element usually serves auth.signout first (first handler wins); this
      // serve is the fallback for hosts that mount ONLY the display element.
      this.__unserveSignout = window.featBus.serve('auth.signout', function () {
        self.signout();
        return { signedOut: true };
      });
    }

    signout() {
      clearSessionStorage();
      this.render();
      fire(this, 'auth-signed-out', {});
    }

    render() {
      if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
      var session = readSession();
      if (!session) {
        this.shadowRoot.innerHTML = ''; // signed out: the login element owns the screen
        return;
      }
      var self = this;
      var hideOut = (this.getAttribute('signout') || '').trim() === 'off';
      this.shadowRoot.innerHTML =
        '<style>' + this.styles() + '</style>' +
        '<span class="badge"><span class="dot on"></span>' + esc(session.userName || 'signed in') +
        (hideOut ? '' : ' <button class="out" type="button">sign out</button>') + '</span>';
      if (!hideOut) {
        this.shadowRoot.querySelector('.out').addEventListener('click', function () { self.signout(); });
      }
    }

    styles() {
      return ':host { font: 12px/1.4 ui-monospace, Menlo, Consolas, monospace; }' +
        '.badge { display: inline-flex; align-items: center; gap: 6px; background: rgba(30,30,30,.82);' +
        '  color: #eee; border-radius: 6px; padding: 3px 8px; }' +
        '.dot { width: 6px; height: 6px; border-radius: 50%; background: #4caf50; }' +
        '.out { all: unset; cursor: pointer; color: #e0533d; }';
    }
  }

  if (!customElements.get('auth-login')) customElements.define('auth-login', AuthLogin);
  if (!customElements.get('auth-user')) customElements.define('auth-user', AuthUser);
})();
