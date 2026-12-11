"""agentstore CLI tests: verbs, exit codes, token hygiene (stub servers)."""

import io
import json
import socket
import sys
import threading
import unittest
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
    def __init__(self, base_url, token):
        self.base_url = base_url
        self.token = token

    def list_releases(self, org_id):
        assert org_id == ORG
        return {"items": [{"slug": "demo", "version": "1.0.0", "state": "submitted"}]}

    def list_eval_suites(self, org_id):
        assert org_id == ORG
        return {"items": [{"slug": "core-tasks-v1"}]}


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


if __name__ == "__main__":
    unittest.main()
