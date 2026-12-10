"""Contract tests for the stat-event feature — py flavor (back/spec/stat-event.md).

Run: python3 -m unittest back/test/test_stat_event_py.py   (from the feat repo root)
"""
import importlib.util
import json
import os
import unittest

_MOD_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "features",
    "stat-event",
    "v1",
    "py",
    "stat-event.py",
)
_SPEC = importlib.util.spec_from_file_location("feat_stat_event", _MOD_PATH)
stat_event = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(stat_event)

DEPLOY_ENV = {
    "PROJECT_ID": "noy",
    "NAMESPACE": "back",
    "TAG_VERSION": "1.0.36.1.0.44",
    "WORKFLOW_RUN_ID": "1234567890",
    "COMMIT": "runtime started via feat",
    "STAT_URL": "https://stat-3lmc.onrender.com",
}

FAST_OPTS = {"retries": 2, "backoff_s": (0, 0)}


def ok_post(calls):
    def _post(url, body_bytes, headers, timeout_s):
        calls.append({"url": url, "body": body_bytes, "headers": headers, "timeout_s": timeout_s})
        return 201
    return _post


class TestStatEventPy(unittest.TestCase):
    # ---- build_stat_event_request ----

    def test_build_defaults(self):
        out = stat_event.build_stat_event_request({}, DEPLOY_ENV)
        self.assertEqual(out["url"], "https://stat-3lmc.onrender.com/add-event")
        self.assertEqual(out["stage"], "RUNTIME_START")
        self.assertEqual(out["payload"], {
            "projectId": "noy@github",
            "namespace": "back",
            "stage": "RUNTIME_START",
            "eventData": "1.0.36.1.0.44",
            "workflowRunId": "1234567890",
            "commitMessage": "runtime started via feat",
        })
        self.assertEqual(out["timeout_s"], 10)

    def test_build_explicit_settings(self):
        out = stat_event.build_stat_event_request(
            {"target": "https://stat.example/add-event", "stage": "BOOT", "timeout_s": "3"},
            DEPLOY_ENV,
        )
        self.assertEqual(out["url"], "https://stat.example/add-event")
        self.assertEqual(out["payload"]["stage"], "BOOT")
        self.assertEqual(out["timeout_s"], 3)

    def test_build_omits_empty_optional_fields(self):
        env = dict(DEPLOY_ENV, WORKFLOW_RUN_ID=" ", COMMIT="")
        out = stat_event.build_stat_event_request({}, env)
        self.assertNotIn("workflowRunId", out["payload"])
        self.assertNotIn("commitMessage", out["payload"])

    def test_build_misconfigurations(self):
        with self.assertRaisesRegex(ValueError, "STAT_URL"):
            stat_event.build_stat_event_request({}, dict(DEPLOY_ENV, STAT_URL=""))
        with self.assertRaisesRegex(ValueError, "http"):
            stat_event.build_stat_event_request({"target": "file:///etc/passwd"}, DEPLOY_ENV)
        with self.assertRaisesRegex(ValueError, "timeout"):
            stat_event.build_stat_event_request({"target": "https://x.dev/", "timeout_s": "x"}, DEPLOY_ENV)

    # ---- identity_skip_reason ----

    def test_skip_deployed_returns_none(self):
        self.assertIsNone(stat_event.identity_skip_reason(DEPLOY_ENV))

    def test_skip_local_boots(self):
        self.assertRegex(stat_event.identity_skip_reason({}), "PROJECT_ID")
        self.assertRegex(stat_event.identity_skip_reason({"PROJECT_ID": "noy"}), "NAMESPACE")
        self.assertRegex(stat_event.identity_skip_reason(dict(DEPLOY_ENV, TAG_VERSION="0.0.0.0")), "local boot")

    # ---- fire_stat_event ----

    def test_fire_posts_json_and_returns_true_on_2xx(self):
        calls = []
        req = stat_event.build_stat_event_request({}, DEPLOY_ENV)
        ok = stat_event.fire_stat_event(req, dict(FAST_OPTS, post_impl=ok_post(calls)))
        self.assertTrue(ok)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["headers"]["content-type"], "application/json")
        self.assertEqual(json.loads(calls[0]["body"].decode("utf-8"))["projectId"], "noy@github")

    def test_fire_retries_transient_failure(self):
        attempts = [0]

        def flaky(_url, _body, _headers, _timeout):
            attempts[0] += 1
            if attempts[0] == 1:
                raise ConnectionRefusedError("cold stat")
            return 201

        req = stat_event.build_stat_event_request({}, DEPLOY_ENV)
        ok = stat_event.fire_stat_event(req, dict(FAST_OPTS, post_impl=flaky))
        self.assertTrue(ok)
        self.assertEqual(attempts[0], 2)

    def test_fire_gives_up_never_raises(self):
        attempts = [0]

        def down(_url, _body, _headers, _timeout):
            attempts[0] += 1
            raise RuntimeError("down")

        req = stat_event.build_stat_event_request({}, DEPLOY_ENV)
        ok = stat_event.fire_stat_event(req, dict(FAST_OPTS, post_impl=down))
        self.assertFalse(ok)
        self.assertEqual(attempts[0], 3)

    # ---- attach_stat_event ----

    def test_attach_fires_once_async_on_daemon_thread(self):
        calls = []
        t = stat_event.attach_stat_event(object(), {}, dict(FAST_OPTS, env=DEPLOY_ENV, post_impl=ok_post(calls)))
        self.assertIsNotNone(t)
        self.assertTrue(t.daemon)
        t.join(timeout=2)
        self.assertEqual(len(calls), 1)

    def test_attach_local_identity_skips_quietly(self):
        calls = []
        res = stat_event.attach_stat_event(
            object(),
            {},
            dict(FAST_OPTS, env=dict(DEPLOY_ENV, TAG_VERSION="0.0.0.0"), post_impl=ok_post(calls)),
        )
        self.assertIsNone(res)
        self.assertEqual(len(calls), 0)

    def test_attach_misconfigured_raises_synchronously(self):
        with self.assertRaisesRegex(ValueError, "STAT_URL"):
            stat_event.attach_stat_event(
                object(),
                {},
                {"env": dict(DEPLOY_ENV, STAT_URL=""), "post_impl": ok_post([])},
            )

    def test_attach_via_loader_settings_shape(self):
        calls = []
        loader_settings = {
            "slot": "init",
            "target": "https://stat.example/add-event",
            "stage": "RUNTIME_START",
            "timeout_s": "2",
        }
        t = stat_event.attach_stat_event(
            object(),
            loader_settings,
            dict(FAST_OPTS, env=DEPLOY_ENV, post_impl=ok_post(calls)),
        )
        t.join(timeout=2)
        self.assertEqual(calls[0]["url"], "https://stat.example/add-event")
        self.assertEqual(json.loads(calls[0]["body"].decode("utf-8"))["namespace"], "back")


if __name__ == "__main__":
    unittest.main()
