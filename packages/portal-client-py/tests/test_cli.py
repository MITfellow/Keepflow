"""agentstore CLI tests: verbs, exit codes, token hygiene (stub servers)."""

import io
import json
import socket
import sys
import tempfile
import threading
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_sdk.cli import main  # noqa: E402

TOKEN = "ask_live_TESTSECRET_cli"
ORG = "11111111-2222-3333-4444-555555555555"


class StubHandler(BaseHTTPRequestHandler):
    paired = False
    last_pair_headers = None
    last_pair_body = None

    def log_message(self, *a):  # silence
        pass

    def _send(self, status, obj):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/v1/health":
            self._send(200, {"status": "ok", "service": "local-core", "version": "0.1.0", "uptimeMs": 42000})
        elif self.path == "/v1/status":
            self._send(
                200,
                {
                    "paired": StubHandler.paired,
                    "cloudBaseUrl": "http://127.0.0.1:8080",
                    "cloudReachable": True,
                    "localAgents": 2,
                },
            )
        elif self.path == "/readyz":
            self._send(200, {"status": "ok"})
        else:
            self._send(404, {"code": "not_found", "message": "nope"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if self.path == "/v1/pair":
            StubHandler.last_pair_headers = dict(self.headers)
            StubHandler.last_pair_body = json.loads(raw.decode("utf-8") or "{}")
            if self.headers.get("x-agentstore-core") != "1":
                self._send(403, {"code": "core_header_required", "message": "missing header"})
                return
            StubHandler.paired = True
            self._send(200, {"paired": True, "cloudBaseUrl": "http://127.0.0.1:8080"})
        else:
            self._send(404, {"code": "not_found", "message": "nope"})


def closed_port_url():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return "http://127.0.0.1:{}".format(port)


class StubClient:
    last = None

    def __init__(self, base_url, token):
        self.base_url = base_url
        self.token = token
        self.calls = []
        StubClient.last = self

    def list_releases(self, org_id):
        self.calls.append(("list_releases", org_id))
        return {"items": [{"id": "r1", "slug": "demo", "version": "1.0.0", "state": "submitted"}]}

    def list_eval_suites(self, org_id):
        self.calls.append(("list_eval_suites", org_id))
        return {"items": [{"slug": "core-tasks-v1"}]}

    def list_agents(self, org_id):
        self.calls.append(("list_agents", org_id))
        return {"items": [{"slug": "demo", "name": "Demo Agent"}]}

    def get_agent(self, org_id, slug):
        self.calls.append(("get_agent", org_id, slug))
        return {"slug": slug, "name": "Demo Agent", "version": "1.0.0", "state": "draft"}

    def package_agent(self, org_id, slug, envelope=None):
        self.calls.append(("package_agent", org_id, slug, envelope))
        return {"id": "rel-1", "status": "submitted"}

    def submit_release_manifest(self, org_id, manifest, envelope):
        self.calls.append(("submit_release_manifest", org_id, manifest, envelope))
        return {"id": "rel-2", "status": "stored"}

    def upload_and_complete(self, org_id, data, envelope, filename="agent.zip"):
        self.calls.append(("upload_and_complete", org_id, data[:2], envelope, filename))
        return {"id": "rel-3", "status": "stored"}

    def create_preview_token(self, org_id, slug, version=None, ttl_minutes=None):
        self.calls.append(("create_preview_token", org_id, slug, version, ttl_minutes))
        return {"token": "prev-token-1"}

    def run_eval_suite(self, org_id, slug, suite_id=None, suite_slug=None, version=None):
        self.calls.append(("run_eval_suite", org_id, slug, suite_id, suite_slug, version))
        return {"id": "ev-1", "status": "queued"}

    def create_playground_run(self, org_id, slug, task, mode="dry-run", version=None, confirm_live_test=False):
        self.calls.append(("create_playground_run", org_id, slug, task, mode, version, confirm_live_test))
        return {"id": "pg-1", "state": "recorded"}

    def list_playground_runs(self, org_id, slug):
        self.calls.append(("list_playground_runs", org_id, slug))
        return {"items": [{"id": "pg-1", "state": "recorded"}]}

    def get_playground_run(self, org_id, run_id):
        self.calls.append(("get_playground_run", org_id, run_id))
        return {"id": run_id, "state": "recorded"}

    def list_threads(self, limit=None, offset=None):
        self.calls.append(("list_threads", limit, offset))
        return {
            "items": [
                {
                    "id": "t1",
                    "title": "First thread",
                    "agentSlug": "demo",
                    "status": "active",
                    "messageCount": 2,
                }
            ]
        }

    def create_thread(self, title=None, agent_slug=None):
        self.calls.append(("create_thread", title, agent_slug))
        return {"id": "t-new", "title": title or "", "agentSlug": agent_slug, "status": "active"}

    def get_thread(self, thread_id):
        self.calls.append(("get_thread", thread_id))
        return {
            "id": thread_id,
            "title": "First thread",
            "messages": [
                {"id": "m1", "role": "user", "body": "hello there", "runId": None},
                {"id": "m2", "role": "assistant", "body": "x" * 250, "runId": "r1"},
            ],
        }

    def append_message(self, thread_id, role, body, run_id=None):
        self.calls.append(("append_message", thread_id, role, body, run_id))
        return {"id": "m-new", "role": role, "body": body, "runId": run_id}

    def list_devices(self):
        self.calls.append(("list_devices",))
        return {
            "items": [
                {
                    "deviceId": "d1",
                    "name": "Studio Mac",
                    "os": "macOS",
                    "arch": "arm64",
                    "status": "active",
                    "lastSeenAt": "2026-01-01T00:00:00Z",
                }
            ]
        }

    def revoke_device(self, device_id):
        self.calls.append(("revoke_device", device_id))
        return {"deviceId": device_id, "status": "revoked"}


def run(argv, env, factory=None):
    out, err = io.StringIO(), io.StringIO()
    code = main(argv, env=env, client_factory=factory or (lambda b, t: StubClient(b, t)), out=out, err=err)
    return code, out.getvalue(), err.getvalue()


class CliTestBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:{}".format(cls.port)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        StubHandler.paired = False
        StubHandler.last_pair_headers = None
        StubHandler.last_pair_body = None
        self.env = {
            "LOCAL_CORE_URL": self.base,
            "AGENTSTORE_API_URL": self.base,
            "AGENTSTORE_TOKEN": TOKEN,
        }


class TestVerbs(CliTestBase):
    def test_version(self):
        code, out, _ = run(["--version"], self.env)
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("agentstore-sdk "))

    def test_releases_list_human_and_json(self):
        code, out, _ = run(["releases", "list", "--org", ORG], self.env)
        self.assertEqual(code, 0)
        self.assertIn("demo 1.0.0 submitted", out)
        code, out, _ = run(["releases", "list", "--org", ORG, "--json"], self.env)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["items"][0]["slug"], "demo")

    def test_releases_missing_token_env_exit2(self):
        env = dict(self.env)
        del env["AGENTSTORE_TOKEN"]
        code, _, err = run(["releases", "list", "--org", ORG], env)
        self.assertEqual(code, 2)
        self.assertIn("AGENTSTORE_TOKEN", err)

    def test_evals_list(self):
        code, out, _ = run(["evals", "list", "--org", ORG], self.env)
        self.assertEqual(code, 0)
        self.assertIn("core-tasks-v1", out)

    def test_unknown_usage_exit2(self):
        code, _, err = run(["bogus"], self.env)
        self.assertEqual(code, 2)
        self.assertIn("Usage:", err)


class TestLocal(CliTestBase):
    def test_status_running_human_and_json(self):
        code, out, _ = run(["local", "status"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("Local Core: running (v0.1.0 uptime 42s)", out)
        self.assertIn("Paired: no", out)
        code, out, _ = run(["local", "status", "--json"], self.env)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["core"], "running")

    def test_status_not_running_exit3(self):
        env = dict(self.env, LOCAL_CORE_URL=closed_port_url())
        code, out, _ = run(["local", "status"], env)
        self.assertEqual(code, 3)
        self.assertIn("not running", out)
        code, out, _ = run(["local", "status", "--json"], env)
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(out), {"core": "not_running"})

    def test_pair_success_token_never_printed(self):
        code, out, err = run(["local", "pair", "--token-env", "AGENTSTORE_TOKEN"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("Paired with http://127.0.0.1:8080", out)
        self.assertNotIn(TOKEN, out + err)
        self.assertEqual(StubHandler.last_pair_body["token"], TOKEN)
        self.assertEqual(StubHandler.last_pair_headers.get("X-Agentstore-Core"), "1")

    def test_pair_missing_env_exit2(self):
        code, _, err = run(["local", "pair", "--token-env", "NOPE_VAR"], self.env)
        self.assertEqual(code, 2)
        self.assertIn("NOPE_VAR", err)

    def test_pair_core_down_exit3(self):
        env = dict(self.env, LOCAL_CORE_URL=closed_port_url())
        code, _, err = run(["local", "pair", "--token-env", "AGENTSTORE_TOKEN"], env)
        self.assertEqual(code, 3)
        self.assertIn("not running", err)


class TestDoctor(CliTestBase):
    def test_doctor_all_ok_strict(self):
        code, out, _ = run(["doctor", "--strict", "--json"], self.env)
        self.assertEqual(code, 0)
        payload = json.loads(out)
        self.assertTrue(payload["ok"])
        names = {c["name"]: c["status"] for c in payload["checks"]}
        self.assertEqual(names["cloud-api"], "ok")
        self.assertEqual(names["local-core"], "ok")

    def test_doctor_api_down_exit1(self):
        env = dict(self.env, AGENTSTORE_API_URL=closed_port_url())
        code, _, _ = run(["doctor"], env)
        self.assertEqual(code, 1)

    def test_doctor_core_absent_warn_unless_strict(self):
        env = dict(self.env, LOCAL_CORE_URL=closed_port_url())
        code, out, _ = run(["doctor"], env)
        self.assertEqual(code, 0)
        self.assertIn("warn  local-core", out)
        code, _, _ = run(["doctor", "--strict"], env)
        self.assertEqual(code, 1)


class TestFullVerbs(CliTestBase):
    def _write_json(self, dirpath, name, obj):
        path = Path(dirpath) / name
        path.write_text(json.dumps(obj), encoding="utf-8")
        return str(path)

    def test_validate_ok_bad_and_missing(self):
        with tempfile.TemporaryDirectory() as td:
            good = self._write_json(td, "agent.json", {"slug": "demo", "name": "Demo", "version": "1.0.0"})
            code, out, _ = run(["validate", good], self.env)
            self.assertEqual(code, 0)
            self.assertIn("local check only", out)
            bad = Path(td) / "bad.json"
            bad.write_text("{nope", encoding="utf-8")
            code, _, err = run(["validate", str(bad)], self.env)
            self.assertEqual(code, 1)
            code, _, _ = run(["validate", str(Path(td) / "missing.json")], self.env)
            self.assertEqual(code, 1)

    def test_pack_dir_adds_agent_json(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "myagent"
            root.mkdir()
            (root / "manifest.json").write_text('{"slug":"demo"}', encoding="utf-8")
            (root / "main.py").write_text("print('hi')\n", encoding="utf-8")
            out_zip = str(Path(td) / "out.zip")
            code, out, _ = run(["pack", str(root), "--out", out_zip], self.env)
            self.assertEqual(code, 0)
            self.assertIn("entries", out)
            with zipfile.ZipFile(out_zip) as zf:
                names = zf.namelist()
            self.assertIn("agent.json", names)
            self.assertIn("main.py", names)

    def test_submit_zip_requires_envelope_and_uploads(self):
        with tempfile.TemporaryDirectory() as td:
            zpath = Path(td) / "agent.zip"
            with zipfile.ZipFile(zpath, "w") as zf:
                zf.writestr("agent.json", "{}")
            env_path = self._write_json(td, "env.json", {"keyId": "k1", "alg": "ed25519", "sig": "AAAA"})
            code, _, err = run(["submit", str(zpath), "--org", ORG], self.env)
            self.assertEqual(code, 2)
            code, out, _ = run(["submit", str(zpath), "--org", ORG, "--envelope", env_path], self.env)
            self.assertEqual(code, 0)
            self.assertIn("id=rel-3", out)
            call = StubClient.last.calls[-1]
            self.assertEqual(call[0], "upload_and_complete")
            self.assertEqual(call[2], b"PK")
            self.assertEqual(call[4], "agent.zip")

    def test_status_filters_by_slug(self):
        code, out, _ = run(["status", "demo", "--org", ORG], self.env)
        self.assertEqual(code, 0)
        self.assertIn("demo 1.0.0 submitted", out)
        code, out, _ = run(["status", "other", "--org", ORG], self.env)
        self.assertEqual(code, 0)
        self.assertIn("No releases.", out)

    def test_preview_link_prints_token_and_url(self):
        code, out, _ = run(["preview-link", "demo", "--org", ORG, "--ttl", "10"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("prev-token-1", out)
        self.assertIn("/dev/v1/preview/prev-token-1", out)
        self.assertEqual(StubClient.last.calls[-1][4], 10)
        code, _, _ = run(["preview-link", "demo", "--org", ORG, "--ttl", "abc"], self.env)
        self.assertEqual(code, 2)

    def test_test_verb_dry_run_and_live_gate(self):
        code, out, _ = run(["test", "demo", "--org", ORG], self.env)
        self.assertEqual(code, 0)
        self.assertIn("id=pg-1", out)
        self.assertEqual(StubClient.last.calls[-1][4], "dry-run")
        code, _, err = run(["test", "demo", "--org", ORG, "--mode", "live-test"], self.env)
        self.assertEqual(code, 2)
        self.assertIn("--confirm-live-test", err)
        # refused locally: no additional playground call was made
        self.assertEqual([c[0] for c in StubClient.last.calls].count("create_playground_run"), 1)
        code, _, _ = run(
            ["test", "demo", "--org", ORG, "--mode", "live-test", "--confirm-live-test"], self.env
        )
        self.assertEqual(code, 0)
        self.assertEqual(StubClient.last.calls[-1][4], "live-test")
        self.assertTrue(StubClient.last.calls[-1][6])

    def test_agents_list_get_package(self):
        code, out, _ = run(["agents", "list", "--org", ORG], self.env)
        self.assertEqual(code, 0)
        self.assertIn("demo Demo Agent", out)
        code, out, _ = run(["agents", "get", "--org", ORG, "--slug", "demo"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("slug: demo", out)
        code, out, _ = run(["agents", "package", "--org", ORG, "--slug", "demo"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("id=rel-1", out)

    def test_releases_submit_manifest_and_envelope(self):
        with tempfile.TemporaryDirectory() as td:
            mpath = self._write_json(td, "manifest.json", {"slug": "demo", "version": "1.0.0"})
            epath = self._write_json(td, "env.json", {"keyId": "k1", "alg": "ed25519", "sig": "AAAA"})
            code, out, _ = run(
                ["releases", "submit", "--org", ORG, "--manifest", mpath, "--envelope", epath], self.env
            )
            self.assertEqual(code, 0)
            self.assertIn("id=rel-2", out)

    def test_evals_run(self):
        code, out, _ = run(["evals", "run", "--org", ORG, "--slug", "demo", "--suite-slug", "core-tasks-v1"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("id=ev-1", out)
        self.assertEqual(StubClient.last.calls[-1][4], "core-tasks-v1")
        code, _, _ = run(
            ["evals", "run", "--org", ORG, "--slug", "demo", "--suite-id", "x", "--suite-slug", "y"], self.env
        )
        self.assertEqual(code, 2)

    def test_playground_list_and_get(self):
        code, out, _ = run(["playground", "list", "--org", ORG, "--slug", "demo"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("pg-1 recorded", out)
        code, out, _ = run(["playground", "get", "--org", ORG, "--run-id", "pg-1"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("id=pg-1", out)

    def test_api_url_and_token_env_overrides(self):
        env = dict(self.env)
        env["ALT_TOKEN"] = "alt-secret-token"
        del env["AGENTSTORE_TOKEN"]
        code, _, err = run(["releases", "list", "--org", ORG, "--api-url", "http://x.test/api"], env)
        self.assertEqual(code, 2)
        self.assertIn("AGENTSTORE_TOKEN", err)
        code, _, _ = run(
            ["releases", "list", "--org", ORG, "--api-url", "http://x.test/api", "--token-env", "ALT_TOKEN"],
            env,
        )
        self.assertEqual(code, 0)
        self.assertEqual(StubClient.last.base_url, "http://x.test/api")
        self.assertEqual(StubClient.last.token, "alt-secret-token")


class TestThreadsDevices(CliTestBase):
    def test_threads_list_human_and_json(self):
        code, out, _ = run(["threads", "list"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("t1 First thread", out)
        self.assertEqual(StubClient.last.calls[-1], ("list_threads", None, None))
        code, out, _ = run(["threads", "list", "--limit", "5", "--offset", "10", "--json"], self.env)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["items"][0]["id"], "t1")
        self.assertEqual(StubClient.last.calls[-1], ("list_threads", 5, 10))
        code, _, err = run(["threads", "list", "--limit", "abc"], self.env)
        self.assertEqual(code, 2)
        self.assertIn("--limit", err)

    def test_threads_list_missing_token_exit2(self):
        env = dict(self.env)
        del env["AGENTSTORE_TOKEN"]
        code, _, err = run(["threads", "list"], env)
        self.assertEqual(code, 2)
        self.assertIn("AGENTSTORE_TOKEN", err)

    def test_threads_create_prints_id_and_title(self):
        code, out, _ = run(["threads", "create", "--title", "My thread", "--agent-slug", "demo"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("t-new", out)
        self.assertIn("My thread", out)
        self.assertEqual(StubClient.last.calls[-1], ("create_thread", "My thread", "demo"))
        code, out, _ = run(["threads", "create", "--title", "Json thread", "--json"], self.env)
        self.assertEqual(code, 0)
        payload = json.loads(out)
        self.assertEqual(payload["id"], "t-new")
        self.assertEqual(payload["title"], "Json thread")
        self.assertEqual(StubClient.last.calls[-1], ("create_thread", "Json thread", None))

    def test_threads_show_lines_truncated_and_json(self):
        code, out, _ = run(["threads", "show", "t1"], self.env)
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertEqual(lines[0], "user: hello there")
        self.assertEqual(lines[1], "assistant: " + "x" * 200)
        self.assertEqual(StubClient.last.calls[-1], ("get_thread", "t1"))
        code, out, _ = run(["threads", "show", "t1", "--json"], self.env)
        self.assertEqual(code, 0)
        payload = json.loads(out)
        self.assertEqual(payload["id"], "t1")
        self.assertEqual(len(payload["messages"]), 2)
        code, _, _ = run(["threads", "show"], self.env)
        self.assertEqual(code, 2)

    def test_threads_append(self):
        code, out, _ = run(
            ["threads", "append", "t1", "--role", "user", "--body", "hello thread", "--run-id", "r9"],
            self.env,
        )
        self.assertEqual(code, 0)
        self.assertIn("id=m-new", out)
        self.assertEqual(StubClient.last.calls[-1], ("append_message", "t1", "user", "hello thread", "r9"))
        code, out, _ = run(
            ["threads", "append", "t1", "--role", "assistant", "--body", "hi", "--json"], self.env
        )
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["role"], "assistant")
        self.assertEqual(StubClient.last.calls[-1], ("append_message", "t1", "assistant", "hi", None))
        code, _, err = run(["threads", "append", "t1", "--role", "bogus", "--body", "hi"], self.env)
        self.assertEqual(code, 2)
        self.assertIn("--role", err)
        code, _, _ = run(["threads", "append", "t1", "--role", "user"], self.env)
        self.assertEqual(code, 2)
        code, _, _ = run(["threads", "append", "--role", "user", "--body", "hi"], self.env)
        self.assertEqual(code, 2)

    def test_devices_list_and_revoke(self):
        code, out, _ = run(["devices", "list"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("Studio Mac macOS/arm64 active 2026-01-01T00:00:00Z", out)
        code, out, _ = run(["devices", "list", "--json"], self.env)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["items"][0]["deviceId"], "d1")
        code, out, _ = run(["devices", "revoke", "d1"], self.env)
        self.assertEqual(code, 0)
        self.assertIn("d1 revoked", out)
        self.assertEqual(StubClient.last.calls[-1], ("revoke_device", "d1"))
        code, out, _ = run(["devices", "revoke", "d1", "--json"], self.env)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"deviceId": "d1", "status": "revoked"})
        code, _, _ = run(["devices", "revoke"], self.env)
        self.assertEqual(code, 2)

    def test_devices_missing_token_exit2(self):
        env = dict(self.env)
        del env["AGENTSTORE_TOKEN"]
        code, _, err = run(["devices", "list"], env)
        self.assertEqual(code, 2)
        self.assertIn("AGENTSTORE_TOKEN", err)


if __name__ == "__main__":
    unittest.main()
