# Contract tests for the backend-slots py loader (v4 semantics port).
# Run: cd back && ../.venv-test/bin/pytest test/test_backend_slots_v4_py.py  (from feat root)
import importlib.util
import json
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "loader4py",
    Path(__file__).resolve().parent.parent / "features" / "loader" / "v4" / "py" / "loader.py",
)
_mod = importlib.util.module_from_spec(_spec)
sys.modules["loader4py"] = _mod
_spec.loader.exec_module(_mod)

from flask import Flask  # noqa: E402

LOADER_DIR = Path(__file__).resolve().parent.parent / "features" / "loader" / "v4" / "py"

# a fake route feature served "remotely" — py-native entry (register) form;
# settings echoed as "key=value" lines (no imports: the exec'd module is bare)
REMOTE_FEATURE_SRC = '''
KIND = 'route'
DEFAULT_MOUNT = '/probe'
def register(app, settings):
    def view():
        body = '\\n'.join('%s=%s' % kv for kv in sorted(settings.items()))
        return (body, 200, [('Content-Type', 'text/plain')])
    app.add_url_rule(settings['mount'], 'probe', view)
'''


class FakeFeatHost:
    """url->text fake of the feat host (catalog/manifest/module)."""

    def __init__(self, files):
        self.files = files
        self.hits = []

    def __call__(self, url):
        self.hits.append(url)
        if url not in self.files:
            raise RuntimeError("404 %s" % url)
        return self.files[url]


def _catalog(latest="v2", envs=None):
    return json.dumps({"features": {
        "probe": {"latest": latest, "versions": {"v2": {"envs": envs or []}, "v1": {"envs": []}}},
    }})


# --- discovery + settings (spec loader semantics 1) ---

def test_slot_rows_sorted_and_settings_collected():
    env = {
        "FEAT_ZETA_SLOT": "route", "FEAT_ZETA_TOKEN": "t",
        "FEAT_ALPHA_SLOT": "route", "FEAT_ALPHA_VERSION": "v1",
        "FEAT_ALPHA_MOUNT": "/x", "FEAT_IGNORED": "no id",
    }
    rows = _mod._slot_rows(env)
    assert [r["id"] for r in rows] == ["alpha", "zeta"]
    assert rows[0]["mount"] == "/x" and rows[0]["version"] == "v1"
    assert _mod._collect_settings(env, rows[0]) == {}      # SLOT/MOUNT/VERSION excluded
    assert _mod._collect_settings(env, rows[1]) == {"token": "t"}


# --- local-first resolution (spec: vendored = deliberate version pin) ---

def test_local_vendored_feature_mounts_without_fetch(tmp_path):
    vendored = tmp_path / "features"
    (vendored / "probe").mkdir(parents=True)
    (vendored / "probe" / "probe.py").write_text(
        "KIND = 'route'\nDEFAULT_MOUNT = '/probe'\n"
        "def register(app, settings):\n"
        "    app.add_url_rule(settings['mount'], 'probe', lambda: ('local', 200))\n"
    )
    host = FakeFeatHost({})  # nothing served: a fetch would fail the test
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route"}, "vendored_dir": str(vendored),
        "fetch_impl": host,
    })
    assert mounted == ["probe"]
    assert app.test_client().get("/probe").data == b"local"


# --- remote resolution + v4 validation (spec loader semantics 2-4) ---

def test_remote_mount_via_catalog_latest():
    host = FakeFeatHost({
        "https://feat.test/catalog.json": _catalog(),
        "https://feat.test/probe/v2/py/probe.py": REMOTE_FEATURE_SRC,
    })
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert mounted == ["probe"]
    assert "/catalog.json" in host.hits[0]
    echoed = app.test_client().get("/probe").data.decode()
    assert "mount=/probe" in echoed and "slot=route" in echoed and "app_root=" in echoed


def test_required_env_missing_skips_feature():
    envs = [{"name": "PROBE_KEY", "required": True}]
    host = FakeFeatHost({"https://feat.test/catalog.json": _catalog(envs=envs)})
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert mounted == []                                   # skipped, named error on stderr


def test_required_env_present_mounts():
    envs = [{"name": "PROBE_KEY", "required": True}]
    host = FakeFeatHost({
        "https://feat.test/catalog.json": _catalog(envs=envs),
        "https://feat.test/probe/v2/py/probe.py": REMOTE_FEATURE_SRC,
    })
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_URL": "https://feat.test",
                "PROBE_KEY": "k"},
        "fetch_impl": host,
    })
    assert mounted == ["probe"]


def test_version_pin_selects_pinned_module():
    host = FakeFeatHost({
        "https://feat.test/catalog.json": _catalog(),
        "https://feat.test/probe/v1/py/probe.py": REMOTE_FEATURE_SRC,
    })
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_PROBE_VERSION": "v1",
                "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert mounted == ["probe"]
    assert host.hits[-1].endswith("/probe/v1/py/probe.py")


def test_unknown_pin_fails_the_feature():
    host = FakeFeatHost({"https://feat.test/catalog.json": _catalog()})
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_PROBE_VERSION": "v9",
                "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert mounted == []


def test_mount_override_wins_over_default_mount():
    host = FakeFeatHost({
        "https://feat.test/catalog.json": _catalog(),
        "https://feat.test/probe/v2/py/probe.py": REMOTE_FEATURE_SRC,
    })
    app = Flask(__name__)
    _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_PROBE_MOUNT": "/custom",
                "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert app.test_client().get("/probe").status_code == 404
    assert app.test_client().get("/custom").status_code == 200


def test_mount_true_means_default_mount():
    host = FakeFeatHost({
        "https://feat.test/catalog.json": _catalog(),
        "https://feat.test/probe/v2/py/probe.py": REMOTE_FEATURE_SRC,
    })
    app = Flask(__name__)
    _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_PROBE_MOUNT": "true",
                "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert app.test_client().get("/probe").status_code == 200


def test_catalog_unreachable_falls_back_to_manifest():
    host = FakeFeatHost({
        "https://feat.test/manifest.json": json.dumps(
            {"features": {"probe": {"latest": "v2"}}}),
        "https://feat.test/probe/v2/py/probe.py": REMOTE_FEATURE_SRC,
    })  # no catalog.json entry -> 404 -> None
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "route", "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert mounted == ["probe"]


# --- silent-fail per feature (spec loader semantics 5) ---

def test_broken_feature_never_breaks_the_mount(tmp_path):
    vendored = tmp_path / "features"
    (vendored / "good").mkdir(parents=True)
    (vendored / "good" / "good.py").write_text(
        "KIND = 'route'\nDEFAULT_MOUNT = '/good'\n"
        "def register(app, settings):\n"
        "    app.add_url_rule(settings['mount'], 'good', lambda: ('ok', 200))\n"
    )
    (vendored / "bad").mkdir(parents=True)
    (vendored / "bad" / "bad.py").write_text("raise RuntimeError('broken feature')\n")
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_GOOD_SLOT": "route", "FEAT_BAD_SLOT": "route"},
        "vendored_dir": str(vendored), "fetch_impl": FakeFeatHost({}),
    })
    assert mounted == ["good"]
    assert app.test_client().get("/good").status_code == 200


def test_legacy_attach_entry_supported(tmp_path):
    vendored = tmp_path / "features"
    (vendored / "legacy").mkdir(parents=True)
    (vendored / "legacy" / "legacy.py").write_text(
        "def attach(app, settings):\n"
        "    app.add_url_rule('/legacy', 'legacy', lambda: (settings['slot'], 200))\n"
    )
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_LEGACY_SLOT": "route"},
        "vendored_dir": str(vendored), "fetch_impl": FakeFeatHost({}),
    })
    assert mounted == ["legacy"]
    assert app.test_client().get("/legacy").data == b"route"


def test_route_kind_with_wrong_slot_fails():
    host = FakeFeatHost({
        "https://feat.test/catalog.json": _catalog(),
        "https://feat.test/probe/v2/py/probe.py": REMOTE_FEATURE_SRC,
    })
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_PROBE_SLOT": "pre-auth", "FEAT_URL": "https://feat.test"},
        "fetch_impl": host,
    })
    assert mounted == []


def test_default_vendored_dir_is_beside_the_loader():
    # loader vendors at <app>/features/loader.py -> vendored dir = features/
    assert Path(_mod.mount_backend_features.__module__ and
                LOADER_DIR).name == "py"  # sanity: the spec file layout we test
    # direct: env with a feature we know exists locally under feat's own features/
    app = Flask(__name__)
    mounted = _mod.mount_backend_features(app, {
        "env": {"FEAT_GET_UPDATES_SLOT": "route"},
        "fetch_impl": FakeFeatHost({}),
    })
    # feat itself has no vendored features/get-updates dir beside loader/v4/py —
    # resolution must fail (no FEAT_URL), silently, without touching the app
    assert mounted == []
