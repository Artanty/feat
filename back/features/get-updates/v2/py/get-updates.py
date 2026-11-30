"""get-updates feature — /get-updates runtime info endpoint (py, v2 contract).

Contract: back/spec/get-updates.md (py namespace section). Filled into a host's
`route` slot by the backend-slots py loader (FEAT_GET_UPDATES_SLOT=route; optional
FEAT_GET_UPDATES_MOUNT=<path|true> override — `true` or absent = defaultMount
'/get-updates'). Fetched from the feat host at boot — consumers carry no copy.

py entry (differs from js-node's routes map — the feature registers itself on the
Flask app, so the loader can hand it settings incl. the app_root anchor):

    KIND = 'route'
    DEFAULT_MOUNT = '/get-updates'
    register(app, settings)   # settings: mount, slot, app_root + FEAT_<ID>_<SETTING> rows

GET /get-updates reports deploy identity (env rows TAG_VERSION/COMMIT_ID/COMMIT/
PROJECT_ID/SLAVE_REPO/NAMESPACE), framework + package versions (consumer's
requirements.txt, ranges verbatim), mounted feat features (FEAT_*_SLOT rows) and
which envs are set (presence map — VALUES are never reported, secret-safe).

app_root anchoring: file reads anchor to settings['app_root'] (the loader's own
location — the consumer app root), NOT os.getcwd(): Passenger/wsgi hosts do not
chdir into the slot, and a cwd-anchored read silently returned {} (found live on
seer@VH 2026-11-30). os.getcwd() remains the fallback for direct (loader-less) use.

py3.6-compatible (Timeweb VH host python) and dependency-free: stdlib only, the
response is a Flask-shaped (body, status, headers) tuple — no flask import.
"""
import json
import os
import re

KIND = 'route'
DEFAULT_MOUNT = '/get-updates'

SLOT_RE = re.compile(r'^FEAT_([A-Z0-9]+(?:_[A-Z0-9]+)*)_SLOT$')
# py framework priority (js-node reports nest/express/... — the py analog)
FRAMEWORK_PRIORITY = [
    ('flask', 'flask'),
    ('django', 'django'),
    ('fastapi', 'fastapi'),
    ('tornado', 'tornado'),
    ('bottle', 'bottle'),
]

# endpoint name namespaced so a host's own view at the same path never collides
_ENDPOINT = 'feat_get_updates'


def _read_env(env, name):
    """First non-empty row; empty/absent counts as unset (spec)."""
    raw = (env.get(name) or '').strip()
    return raw or None


def env_presence(env):
    """{KEY: True} for every set env var — values never leave the process."""
    out = {}
    for key, value in env.items():
        if isinstance(value, str) and value.strip() != '':
            out[key] = True
    return out


def mounted_features(env):
    """Filled feat slots from FEAT_<ID>_SLOT rows (the loader's discovery rule:
    ID lowercased, underscores -> hyphens — GET_UPDATES fills with get-updates)."""
    ids = set()
    for key, value in env.items():
        m = SLOT_RE.match(key)
        if m and isinstance(value, str) and value.strip() != '':
            ids.add(m.group(1).lower().replace('_', '-'))
    return sorted(ids)


def read_packages(cwd):
    """Deps of <cwd>/requirements.txt — py analog of package.json packages
    (values = declared ranges verbatim, '*' when bare). {} on any fault."""
    try:
        with open(os.path.join(cwd, 'requirements.txt')) as fh:
            text = fh.read()
    except (OSError, IOError):
        return {}
    out = {}
    for line in text.splitlines():
        line = line.split('#')[0].strip()
        if not line:
            continue
        m = re.match(r'^([A-Za-z0-9_.\[\]-]+)\s*(.*)$', line)
        if m:
            out[m.group(1)] = m.group(2).strip() or '*'
    return out


def _pyproject_version(cwd):
    """version field of <cwd>/pyproject.toml — py analog of package.json version."""
    try:
        with open(os.path.join(cwd, 'pyproject.toml')) as fh:
            text = fh.read()
    except (OSError, IOError):
        return None
    m = re.search(r'^version\s*=\s*"([^"]+)"', text, re.M)
    return m.group(1) if m else None


def detect_framework(packages):
    for dep, name in FRAMEWORK_PRIORITY:
        if dep in packages:
            return '%s@%s' % (name, packages[dep])
    return 'unknown'


def collect_info(opts):
    """Build the response object. Pure read — never throws.

    opts: {'env': dict (default os.environ), 'cwd': str (default os.getcwd())}.
    """
    env = opts.get('env') or os.environ
    cwd = opts.get('cwd') or os.getcwd()

    packages = read_packages(cwd)
    version = _read_env(env, 'TAG_VERSION') or _pyproject_version(cwd)

    features_env = _read_env(env, 'FEAT_GET_UPDATES_FEATURES')
    if features_env:
        features = [s.strip() for s in features_env.split(',') if s.strip()]
    else:
        features = mounted_features(env)

    return {
        'version': version,
        'framework': detect_framework(packages),
        'commit_id': _read_env(env, 'COMMIT_ID'),
        'commit_message': _read_env(env, 'COMMIT'),
        'project_id': _read_env(env, 'PROJECT_ID'),
        'slave_repo': _read_env(env, 'SLAVE_REPO'),
        'namespace': _read_env(env, 'NAMESPACE'),
        'packages': packages,
        'features': features,
        'envs': env_presence(env),
    }


def register(app, settings):
    """Loader entry: mount GET <mount> on the Flask app.

    settings carry 'mount' (loader-resolved path) and 'app_root' (the consumer
    app root — file anchor for hosts that do not chdir, e.g. Passenger).
    """
    settings = settings or {}
    mount = (settings.get('mount') or DEFAULT_MOUNT).strip() or DEFAULT_MOUNT
    app_root = settings.get('app_root')

    def view():
        body = json.dumps(collect_info({'env': os.environ, 'cwd': app_root or os.getcwd()}))
        return (body, 200, [('Content-Type', 'application/json'),
                           ('Access-Control-Allow-Origin', '*')])

    app.add_url_rule(mount, _ENDPOINT, view, methods=['GET'])
