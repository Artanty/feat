# auth

Browser half of the platform's separated auth: a login web component + http-gate
recovery provider talking to a standalone au@back. Server half: a vendored middleware
that validates au tokens from save-temp files pushed at login time (no per-request
call to au). Contract: [spec/auth.md](../spec/auth.md).

## Quick use (web)

```html
<script src="https://feat.twc1.net/bus/v2/js-web/"></script>
<script src="https://feat.twc1.net/http-gate/v4/js-web/"></script>
<script src="https://feat.twc1.net/auth/v1/js-web/"></script>
<auth-login au-back-url="https://au.example"></auth-login>
<script>
  window.FEAT_GATE_CONFIG = {
    rules: [
      { on: 'ERROR', trigger: 401, recovery: { event: 'auth.refresh' } },
      { on: 'ERROR', trigger: 503 },
      { on: 'NETWORK' },
    ],
    recovery: { event: 'wake-up' },   // global default (503/NETWORK here)
  };
</script>
```

401s park in the gate, `auth.refresh` refreshes (or re-opens login), requests replay.

## Quick use (back, Express-shaped)

```
FEAT_AUTH_SLOT=pre-auth
FEAT_AUTH_STORAGE_DIR=storage
```

`attach(app, settings)` mounts the Bearer-validating middleware (sets
`x-user-handler` from the save-temp file) plus `/save-temp/save` + `/save-temp/check`
(the endpoints au@back `/token-share/share` pushes to). Consumers sync via the
backend-slots loader; nothing else changes.

## Env rows

| row | required | meaning |
|---|---|---|
| `FEAT_AUTH_SLOT` | yes | anchor/attach toggle — absent = dormant |
| `FEAT_AUTH_STORAGE_DIR` | no | save-temp root (default `storage`) |
| `FEAT_AUTH_ENDPOINT` | no | ingest route base (default `/save-temp`) |
| `FEAT_AUTH_PUBLIC_PATHS` | no | comma list of paths the middleware skips |

## v2 — `<auth-user>` + `auth.signout`

Contract: spec/auth.md ("v2" section). Everything v1 is verbatim; the same bundle gains:

- `<auth-user>` — signed-in display chrome for the host's header (`auth-display` slot).
  No attributes needed; renders nothing signed out; `signout="off"` = name only.
- Bus serve `auth.signout` (served by both elements, first-handler-wins): clears the
  localStorage session, fires `auth-signed-out`, resolves `{signedOut: true}`.

Auth gating (the consumer pattern v2 exists for): boot bus + auth slots alone, gate the
app on `auth.session`, start project requests only after sign-in — recipe in
docs/feature-slots.md ("Auth gating recipe").

```html
<script src="https://feat.twc1.net/auth/v2/js-web/"></script>
<auth-login au-back-url="https://au.example"></auth-login>
<auth-user></auth-user>
```
