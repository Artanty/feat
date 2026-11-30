# loader (backend-slots)

Docs: `back/docs/backend-slots.md`; spec: `back/spec/backend-slots.md`;
code: `back/features/loader/v1..v4/js-node/`.

The ONE file pair consumers vendor (`features/loader.js` + d.ts); everything
else resolves remotely. Version history (decisions):

- v1 — initial backend-slots loader; id regex rejects underscores.
- v2 / v2.1 — underscore env-ID support (`-`↔`_` translation lives only here);
  REMOTE resolution: local-first `features/<id>/<id>.js`, else `FEAT_URL` →
  manifest → latest → fetch js-node main → import via data: URL; silent-fail
  per feature.
- v3 — named slots: `FEAT_<ID>_SLOT` required toggle (absent = dormant),
  `_MOUNT` optional path override; features export kind 'route'|'middleware';
  host anchors via `feat.slot('<name>')`.
- v4 (2026-11-26) — `FEAT_<ID>_VERSION` pin + pre-mount required-env
  validation via the shared catalog fetch; js-node ns hardcoded (platform
  rule). Paired with the catalog (feat.json per version + GET /catalog.json).
- **py twin** (2026-11-30, `v4/py/loader.py`) — same v4 semantics for
  Flask/wsgi consumers: vendored file is `features/loader.py`, sync
  `mount_backend_features(app)`; py feature entry = `KIND='route'` +
  `DEFAULT_MOUNT` + `register(app, settings)` (or legacy `attach`, or a static
  `ROUTES` map of Flask views); remote modules exec-imported (data-URL
  analog), URL `<FEAT_URL>/<id>/<vN>/py/<id>.py`; injects
  `settings['app_root']` — Passenger hosts don't chdir, consumer-file reads
  anchor there (live bug: seer@VH read requirements.txt from the wrong cwd and
  silently reported `packages: {}`). No middleware anchors in py v1. py3.6,
  stdlib-only. First consumer: seer@back. Tests:
  `back/test/test_backend_slots_v4_py.py`.

Naming rules and collision audit: `core/hard-rules.md`, know rules 3–4.
