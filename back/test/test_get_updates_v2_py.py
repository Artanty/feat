# Contract tests for get-updates v2 — py namespace port of the js-node v2 contract.
# Run: cd back && ../.venv-test/bin/pytest test/test_get_updates_v2_py.py  (from feat root)
import importlib.util
import json
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "get_updates2py",
    Path(__file__).resolve().parent.parent / "features" / "get-updates" / "v2" / "py" / "get-updates.py",
)
_mod = importlib.util.module_from_spec(_spec)
sys.modules["get_updates2py"] = _mod
_spec.loader.exec_module(_mod)

from flask import Flask  # noqa: E402


@pytest.fixture()
def app_root(tmp_path):
    """A consumer app dir: requirements.txt + pyproject.toml present."""
    (tmp_path / "requirements.txt").write_text(
        "# comment line\nflask>=2.0\npymysql>=1.0\npython-dotenv>=0.20\nbare-dep\n"
    )
    (tmp_path / "pyproject.toml").write_text('[tool.poetry]\nversion = "0.1.7"\n')
    return tmp_path


# --- field sources (spec: first non-empty wins; empty env values count as unset) ---

def test_collect_info_sources(app_root):
    env = {
        "TAG_VERSION": "1.0.31.1.0.37", "COMMIT": "fix thing -d;", "COMMIT_ID": "",
        "PROJECT_ID": "seer", "SLAVE_REPO": "rusted-key", "NAMESPACE": "back",
        "FEAT_GET_UPDATES_SLOT": "route", "FEAT_REQ_SLOT": "route",
    }
    info = _mod.collect_info({"env": env, "cwd": str(app_root)})
    assert info["version"] == "1.0.31.1.0.37"          # TAG_VERSION wins over pyproject
    assert info["commit_id"] is None                    # empty row = unset
    assert info["commit_message"] == "fix thing -d;"
    assert info["framework"] == "flask@>=2.0"           # py priority list from requirements
    assert info["packages"] == {"flask": ">=2.0", "pymysql": ">=1.0",
                                "python-dotenv": ">=0.20", "bare-dep": "*"}
    assert info["features"] == ["get-updates", "req"]   # SLOT rows, _ -> -, sorted
    assert info["envs"] == {k: True for k in env if k != "COMMIT_ID"}  # empties excluded


def test_version_falls_back_to_pyproject(app_root):
    info = _mod.collect_info({"env": {}, "cwd": str(app_root)})
    assert info["version"] == "0.1.7"


def test_missing_files_never_throw(tmp_path):
    info = _mod.collect_info({"env": {}, "cwd": str(tmp_path / "nope")})
    assert info["packages"] == {}
    assert info["framework"] == "unknown"
    assert info["version"] is None


def test_features_env_override():
    env = {"FEAT_GET_UPDATES_SLOT": "route",
           "FEAT_GET_UPDATES_FEATURES": " a , b ,, "}
    info = _mod.collect_info({"env": env, "cwd": "/"})
    assert info["features"] == ["a", "b"]


# --- register(): loader entry, Flask-shaped ---

def _settings(app_root, mount=None):
    s = {"slot": "route", "app_root": str(app_root)}
    if mount:
        s["mount"] = mount
    return s


def test_register_serves_canonical_mount(app_root):
    app = Flask(__name__)
    _mod.register(app, _settings(app_root))
    res = app.test_client().get("/get-updates")
    assert res.status_code == 200
    assert res.headers["Access-Control-Allow-Origin"] == "*"
    body = json.loads(res.data)
    assert body["packages"]["flask"] == ">=2.0"         # anchored via app_root


def test_register_mount_override(app_root):
    app = Flask(__name__)
    _mod.register(app, _settings(app_root, mount="/info"))
    assert app.test_client().get("/get-updates").status_code == 404
    assert app.test_client().get("/info").status_code == 200


def test_register_anchors_on_app_root_not_cwd(app_root, monkeypatch):
    # THE live bug (seer@VH 2026-11-30): Passenger does not chdir into the slot —
    # a cwd-anchored read found no requirements.txt. app_root must win.
    monkeypatch.chdir("/")
    app = Flask(__name__)
    _mod.register(app, _settings(app_root))
    body = json.loads(app.test_client().get("/get-updates").data)
    assert body["packages"] != {} and body["framework"].startswith("flask@")
