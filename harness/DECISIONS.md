# DECISIONS — feat (live session log)

## 2026-11-30 — py backend-slots loader + get-updates py namespace (seer consumer)

Plan: seer@back carried a hand-vendored `get_updates.py` (rules.md #4 violation);
migrate it to config-driven mounting. feat had no py loader — build the py twin of
loader v4 + a py namespace of get-updates v2, then rewire seer.

Result:
- `features/loader/v4/py/loader.py` — py3.6/stdlib-only port of v4 semantics
  (SLOT toggle rows, VERSION pin, catalog required-env validation, local-first
  resolution, exec-import of remote modules, silent-fail per feature). py entry
  forms: `register(app, settings)` (py-native — Flask has no express handler
  map), static `ROUTES` map, legacy `attach`. Loader injects
  `settings['app_root']` (Passenger doesn't chdir — found live on seer@VH:
  cwd-anchored requirements.txt read returned `{}`, framework `flask@unknown`).
- `features/get-updates/v2/py/get-updates.py` — py field sources
  (requirements.txt packages, pyproject.toml version fallback, py framework
  priority); additive py namespace on v2 (js-node files untouched — a v3
  without js-node would strand js consumers on a latest that 404s).
- Tests: `test_backend_slots_v4_py.py` (15), `test_get_updates_v2_py.py` (6);
  suites green (py 103, node 167). Specs updated (backend-slots.md py section,
  get-updates.md py API), docs/feature-slots.md + harness/features/loader.md.
- seer@back rewired separately (see seer harness). NOT committed here.


Plan → result, newest first. Distill old sessions into `harness/features/`
and `harness/core/` when this grows. Pre-harness history (2026-11-03 →
2026-11-21, ~1170 lines) lives in the root `DECISIONS-archive.md` — never
delete it.

## 2026-11-27 — harness v2 conversion + queued wake-and-fallback task

- Converted to the layered knowledge base (know harness-v2 checklist,
  reference ../tabs ../flow): `core/` (architecture, hard-rules),
  `features/` (loader, thru, req, wake-up, http-gate, redeploy, bus,
  get-updates, version-display, global-loading, vendored-utilities),
  `incidents/` (6 distilled from the archives), `tasks/`, INDEX, this log.
  Root `DECISIONS.md` deleted (content distilled); `DECISIONS-archive.md`
  kept as history. `AGENTS.md` replaced with the know-rules delegation
  block. NOT committed (reorg commit pending owner).
- Queued `tasks/wake-and-fallback-feature.md` (owner request): expose noy's
  /wake-and-call through feat — options recorded there (req recipe vs
  wake-up v5 vs one unified strategies feature).

## 2026-11-26 — catalog + loader v4 (latest thread, distilled)

- Catalog (feat.json per version + GET /catalog.json), loader v4
  (`FEAT_<ID>_VERSION` pin + pre-mount required-env validation; js-node ns
  hardcoded), tik@back get-updates consumer. Node 152/152, py 5/5; e2e on
  :5477/:3202. Phase 2 spec (safe feat tab, project_feats link table,
  red-line env validation, migrate safe off loader v1) still queued in the
  SDD specs. NOT committed at the time; see git for the shipped state.
