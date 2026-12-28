# auth — feature spec (SDD contract)

When to use: an app wants real login without owning auth code. The `auth` feature is
the browser half of the platform's separated-auth model — au@back (standalone, deployed
separately) issues tokens; this feature renders the login UI, keeps the session, and
acts as the http-gate's 401 recovery provider. The server half (`js-node`) is what a
product backend vendors to validate those tokens **locally** (save-temp files pushed by
au@back after login — zero requests to au per product request, the owner's requirement).

Spec-driven rule: **this file is the contract.** Tests (`back/test/auth.test.mjs`) pin
it; implementations in any language pass when they satisfy both.

## Identity

- Feature id: `auth`; element: `<auth-login>` (js-web); bus events `auth.session`,
  `auth.refresh` (js-web); backend mount: legacy `attach(app, settings)` (js-node).
- Auth backend: any au@back-shaped service. Consumers point the element at it via the
  `au-back-url` attribute (host bakes its `PRJ_AU_BACK_URL` env row into the attribute —
  attributes are build-time data, never runtime fetches).

## js-web — `<auth-login>`

Attributes:

- `au-back-url` (required) — base URL of au@back. Missing → the element renders
  nothing and fires `feat:error` (feature contract: silent-fail, never breaks the page).
- `auto-header` (optional) — comma list of URL prefixes (or `*`): wraps `window.fetch`
  ONCE to add `Authorization: Bearer <accessToken>` at SEND time for matching URLs.
  Send-time is the contract's point: http-gate replays a parked request with its
  ORIGINAL init — a header baked into init replays STALE even after a successful
  refresh (found live in the first E2E: refresh rotated the token, the replay still
  carried the corrupted one). The gate adapter resolves `root.fetch` dynamically, so
  the wrapper sits below the gate and every send/replay picks up the CURRENT token.
  Consumers must NOT set the Authorization header themselves on matched URLs — an
  explicit header in init is never overridden (and would go stale on replay).
  No stored token → pass-through; the wrapper never throws.

Endpoints used (au@back contract):

- `POST /provider/getProviders` → `{data: [{id, name}]}` (fetched lazily when the form
  first opens; failure falls back to the inner provider alone).
- `POST /auth-token/login` `{email, password, provider?}` → `{accessToken, refreshToken, user?|userName?}`.
  `provider` is OMITTED for the inner provider (au convention: no provider field =
  internal login). The provider `<select>` always lists **inner first and selected by
  default**; the inner row is `{id: 0, name: 'inner'}` (prepended locally, duplicates
  filtered — au@back may or may not already include it).
- `POST /auth-token/refresh` `{refreshToken}` → `{accessToken, refreshToken}` (v1 au
  addition; rotation — both stored values are replaced).

Session storage (localStorage, plain keys — platform convention):

- `accessToken`, `refreshToken`, `userName`.

Bus serves (featBus contract: resolve = success, reject = give up):

- `auth.session` → `{accessToken, userName}` or `null` when signed out. Never rejects.
- `auth.refresh` — the http-gate 401 recovery provider. Order: if a refreshToken
  exists, try `/auth-token/refresh`; on success update storage, fire `auth-refreshed`,
  resolve. If no refreshToken or the refresh failed: open the login form and resolve
  only on a successful login (concurrent requests join the same pending recovery —
  single-flight, like wake-up). Reject only on transport errors after both paths died.

Element events (bubbling CustomEvents, feature-name-prefixed, plain JSON detail):

- `feat:ready`, `feat:error` (feature contract lifecycle);
- `auth-signed-in` `{user, userName}`; `auth-signed-out`; `auth-refreshed` `{userName}`.

Bundle mechanics: one IIFE, no build step, shadow DOM UI, `customElements.define`
guarded against double definition, bounded 250ms poll (~20s) for `window.featBus`
(bundles load in any order), unserve on disconnect.

## js-node — consumer-side validation + save-temp ingest

Consumers (product backends, Express-shaped) vendor/mount via the backend-slots loader:

    FEAT_AUTH_SLOT=pre-auth            # toggle + anchor/legacy-attach mount
    FEAT_AUTH_STORAGE_DIR=storage      # optional; default 'storage' (relative to cwd)
    FEAT_AUTH_ENDPOINT=/save-temp      # optional; default '/save-temp'
    FEAT_AUTH_PUBLIC_PATHS=/healthz    # optional; comma list joined with the endpoint

`attach(app, settings)` registers:

1. **Validation middleware** on `app.use` — for every non-public path: read
   `Authorization: Bearer <token>`; origin folder from `x-web-host-url` (fallback
   `origin`) header, URI-encoded; look up `<storageDir>/<encodedOrigin>/<shortHash(token)>.json`;
   hit → set `x-user-handler` on the request from the file's `userHandler` and `next()`;
   miss → `401 {message: 'unauthorized'}` (JSON). OPTIONS and public paths pass through.
   In-memory cache keyed by filePath (invalidated on overwrite via /save).
2. **Routes** `POST <endpoint>/save` and `POST <endpoint>/check` — the au@back
   `/token-share/share` push contract:
   - `/save` `{path: encodeURIComponent(hostOrigin), fileName, data}` → write
     `<storageDir>/<sanitized(path)>/<sanitized(fileName)>` (mkdir -p, JSON), respond
     `{success: true, storagePath}`; 400 when path/fileName/data missing.
   - `/check` `{hostOrigin, data: {accessToken}}` → `{validationResult: boolean}` —
     true iff the file for that origin+token exists and its `accessToken` matches.

File-name hash (SHARED IDENTITY with au@back and doro@back): `shortHash(x)` =
`md5(x)` hex, first 16 chars. Path sanitization strips `..`, keeps `[\w\-.%]`,
collapses slashes (doro's `sanitizePath`).

Pure exports for tests/other consumers: `shortHash`, `tokenFilePath(storageDir, origin, token)`,
`createAuthMiddleware(opts)`, `createSaveTempHandlers(opts)`.

## v2 — `<auth-user>` display chrome + `auth.signout`

Everything in v1 is v2 VERBATIM (login element, endpoints, storage, `auth.session`/
`auth.refresh` serves, auto-header, events, bundle mechanics; js-node byte-identical —
published versions are never edited, so v2 is a new dir, not a patch). v2 adds:

- **Second js-web element `<auth-user>`** in the same bundle — the signed-in display
  chrome for the host's header. Reads the SAME localStorage session, no attributes
  required, renders NOTHING when signed out (the login element owns that screen).
  `signout` attribute: absent (default) shows a sign-out control; `"off"` = name only.
  Re-renders on the `auth-signed-in` / `auth-refreshed` / `auth-signed-out` events
  (bubbling from `<auth-login>` through document), so the name follows every session
  change; disconnect removes the listeners and the serve.
- **Bus serve `auth.signout`** — clears `accessToken`/`refreshToken`/`userName`, fires
  `auth-signed-out` on the serving element, resolves `{signedOut: true}`, never rejects.
  Served by BOTH elements (bus first-handler-wins): `<auth-login>` registers it in
  `bindBus` so the serve exists even in hosts that mount only the login; `<auth-user>`
  registers it as its own fallback for hosts that mount only the display.
- Version payloads: `feat:ready` now reports `version: 'v2'` (auth-user adds
  `element: 'auth-user'`).

Consumer pattern (the reason v2 exists): **auth gating** — the host boots its feat
slots (bus + auth) WITHOUT any project data, gates the whole app on `auth.session`
being non-null, and only after sign-in starts the product requests (backend wake,
boot aggregate, resources). Documented as a recipe in docs/feature-slots.md; the
signed-in name renders via `<auth-user>` in the host's header slot.

## Deliberate non-goals (v2)

- Token re-push to consumer backs after refresh (needs a live validating consumer;
  v3 — au refresh response will carry a `consumers` handshake).
- JWT signature verification (the platform validates by file presence by design).
- Logout propagation beyond localStorage (a py/Flask port of the js-node middleware
  for consumer backs is separate future work).
