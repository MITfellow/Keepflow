"""AgentStoreDevClient tests with a fake transport: paths, headers,
chunked upload sequence, problem+json mapping, token redaction."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_sdk import AgentStoreDevClient, PortalClientError, redact_secret  # noqa: E402

TOKEN = "ask_live_TESTSECRET_pyclient"
ORG = "11111111-2222-3333-4444-555555555555"
BASE = "http://portal.test/api"
ENVELOPE = {"keyId": "abc123", "alg": "ed25519", "sig": "AAAA"}


class FakeTransport:
    def __init__(self, handler):
        self.calls = []
        self._handler = handler

    def __call__(self, method, url, headers, body):
        call = {"method": method, "url": url, "headers": dict(headers), "body": body}
        self.calls.append(call)
        return self._handler(call)


def make_client(transport, token=TOKEN):
    return AgentStoreDevClient(BASE + "/", token=token, transport=transport)


class TestRequestShape(unittest.TestCase):
    def test_list_releases(self):
        transport = FakeTransport(
            lambda call: (200, {"items": [{"id": "r1", "slug": "demo", "version": "1.0.0", "state": "submitted"}]})
        )
        client = make_client(transport)
        result = client.list_releases(ORG)
        self.assertEqual(len(result["items"]), 1)
        self.assertEqual(result["items"][0]["slug"], "demo")
        call = transport.calls[0]
        self.assertEqual(call["method"], "GET")
        self.assertEqual(call["url"], "{}/dev/v1/organizations/{}/releases".format(BASE, ORG))
        self.assertEqual(call["headers"]["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(call["headers"]["Accept"], "application/json")

    def test_submit_release_manifest(self):
        transport = FakeTransport(lambda call: (201, {"status": "stored", "id": "r1"}))
        client = make_client(transport)
        client.submit_release_manifest(ORG, {"slug": "demo"}, ENVELOPE)
        call = transport.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], "{}/dev/v1/organizations/{}/releases".format(BASE, ORG))
        self.assertEqual(json.loads(call["body"] or b"{}"), {"manifest": {"slug": "demo"}, "envelope": ENVELOPE})
        self.assertEqual(call["headers"]["Content-Type"], "application/json")
        self.assertTrue(call["headers"]["Idempotency-Key"])
        self.assertNotIn(TOKEN, (call["body"] or b"").decode("utf-8"))

    def test_upload_and_complete_sequence(self):
        def handler(call):
            if call["method"] == "POST" and call["url"].endswith("/uploads"):
                return 201, {"id": "up-9", "uploadId": "up-9", "partSize": 5, "status": "open"}
            if call["method"] == "PUT":
                return 200, {"partNumber": 1, "sha256": "x", "size": len(call["body"] or b"")}
            if call["method"] == "POST" and call["url"].endswith("/complete"):
                return 201, {"status": "stored", "id": "r1"}
            return 404, {"code": "not_found", "detail": "Not found."}

        transport = FakeTransport(handler)
        client = make_client(transport)
        result = client.upload_and_complete(ORG, b"0123456789ABC", ENVELOPE, filename="agent.zip")
        self.assertEqual(result["status"], "stored")
        self.assertEqual([c["method"] for c in transport.calls], ["POST", "PUT", "PUT", "PUT", "POST"])
        self.assertEqual(
            json.loads(transport.calls[0]["body"] or b"{}"),
            {"filename": "agent.zip", "totalSize": 13, "partSize": 4 * 1024 * 1024},
        )
        self.assertIn("/uploads/up-9/parts/1", transport.calls[1]["url"])
        self.assertIn("/uploads/up-9/parts/3", transport.calls[3]["url"])
        self.assertEqual(len(transport.calls[1]["body"] or b""), 5)
        self.assertEqual(len(transport.calls[3]["body"] or b""), 3)
        self.assertEqual(transport.calls[1]["headers"]["Content-Type"], "application/octet-stream")
        self.assertIn("/uploads/up-9/complete", transport.calls[4]["url"])
        self.assertEqual(json.loads(transport.calls[4]["body"] or b"{}"), {"envelope": ENVELOPE})
        for call in transport.calls:
            self.assertEqual(call["headers"]["Authorization"], "Bearer " + TOKEN)

    def test_preview_and_evals_paths(self):
        def handler(call):
            if "/preview-tokens" in call["url"]:
                return 201, {"id": "p1", "token": "tok", "expiresAt": "t"}
            if call["url"].endswith("/eval-suites"):
                return 200, {"items": [{"id": "s1", "slug": "core"}]}
            if "/eval-runs" in call["url"]:
                return 201, {"runId": "e1"}
            return 404, {"code": "not_found", "detail": "Not found."}

        transport = FakeTransport(handler)
        client = make_client(transport)
        preview = client.create_preview_token(ORG, "demo-agent", version="1.0.0", ttl_minutes=10)
        self.assertEqual(preview["token"], "tok")
        self.assertEqual(
            transport.calls[0]["url"],
            "{}/dev/v1/organizations/{}/agents/demo-agent/preview-tokens".format(BASE, ORG),
        )
        self.assertEqual(json.loads(transport.calls[0]["body"] or b"{}"), {"version": "1.0.0", "ttlMinutes": 10})

        suites = client.list_eval_suites(ORG)
        self.assertEqual(len(suites["items"]), 1)
        self.assertEqual(transport.calls[1]["method"], "GET")
        self.assertTrue(transport.calls[1]["url"].endswith("/eval-suites"))

        client.run_eval_suite(ORG, "demo-agent", suite_slug="core")
        self.assertEqual(transport.calls[2]["method"], "POST")
        self.assertTrue(transport.calls[2]["url"].endswith("/agents/demo-agent/eval-runs"))
        self.assertEqual(json.loads(transport.calls[2]["body"] or b"{}"), {"suiteSlug": "core"})


class TestErrorsAndRedaction(unittest.TestCase):
    def test_problem_json_mapping_redacts_echoed_token(self):
        transport = FakeTransport(
            lambda call: (404, {"code": "not_found", "detail": "Organization not found (token {}).".format(TOKEN)})
        )
        client = make_client(transport)
        with self.assertRaises(PortalClientError) as ctx:
            client.list_releases(ORG)
        err = ctx.exception
        self.assertEqual(err.status, 404)
        self.assertEqual(err.code, "not_found")
        self.assertIn("Organization not found", str(err))
        self.assertNotIn(TOKEN, str(err))
        self.assertIn("[REDACTED]", str(err))

    def test_no_authorization_header_without_token(self):
        transport = FakeTransport(lambda call: (200, {"items": []}))
        client = AgentStoreDevClient(BASE, transport=transport)
        client.list_releases(ORG)
        self.assertNotIn("Authorization", transport.calls[0]["headers"])
        self.assertNotIn(TOKEN, redact_secret("Bearer {} and {}".format(TOKEN, TOKEN)))

    def test_transport_failure_is_portal_unreachable_without_token(self):
        def boom(method, url, headers, body):
            raise OSError("ECONNREFUSED")

        client = AgentStoreDevClient(BASE, token=TOKEN, transport=boom)
        with self.assertRaises(PortalClientError) as ctx:
            client.list_releases(ORG)
        self.assertEqual(ctx.exception.code, "portal_unreachable")
        self.assertNotIn(TOKEN, str(ctx.exception))


class TestNewMethods(unittest.TestCase):
    def test_list_and_get_agent_paths(self):
        transport = FakeTransport(lambda call: (200, {"items": [{"slug": "demo"}]}))
        client = make_client(transport)
        client.list_agents(ORG)
        self.assertEqual(transport.calls[0]["url"], "{}/dev/v1/organizations/{}/agents".format(BASE, ORG))
        transport2 = FakeTransport(lambda call: (200, {"slug": "demo"}))
        make_client(transport2).get_agent(ORG, "demo")
        self.assertEqual(
            transport2.calls[0]["url"],
            "{}/dev/v1/organizations/{}/agents/demo".format(BASE, ORG),
        )

    def test_package_agent_body_and_idempotency(self):
        transport = FakeTransport(lambda call: (201, {"id": "rel-1"}))
        make_client(transport).package_agent(ORG, "demo", ENVELOPE)
        call = transport.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertTrue(call["url"].endswith("/agents/demo/package"))
        self.assertIn("Idempotency-Key", call["headers"])
        self.assertEqual(json.loads(call["body"].decode("utf-8")), {"envelope": ENVELOPE})
        transport2 = FakeTransport(lambda call: (201, {"id": "rel-1"}))
        make_client(transport2).package_agent(ORG, "demo")
        self.assertEqual(json.loads(transport2.calls[0]["body"].decode("utf-8")), {})

    def test_playground_run_bodies(self):
        transport = FakeTransport(lambda call: (201, {"id": "pg-1"}))
        make_client(transport).create_playground_run(ORG, "demo", "do a thing")
        body = json.loads(transport.calls[0]["body"].decode("utf-8"))
        self.assertEqual(body, {"task": "do a thing", "mode": "dry-run"})
        transport2 = FakeTransport(lambda call: (201, {"id": "pg-2"}))
        make_client(transport2).create_playground_run(
            ORG, "demo", "live please", mode="live-test", version="2.0.0", confirm_live_test=True
        )
        body2 = json.loads(transport2.calls[0]["body"].decode("utf-8"))
        self.assertEqual(body2["confirmLiveTest"], True)
        self.assertEqual(body2["version"], "2.0.0")
        self.assertTrue(transport2.calls[0]["url"].endswith("/agents/demo/playground-runs"))

    def test_playground_list_and_get_paths(self):
        transport = FakeTransport(lambda call: (200, {"items": []}))
        make_client(transport).list_playground_runs(ORG, "demo")
        self.assertTrue(transport.calls[0]["url"].endswith("/agents/demo/playground-runs"))
        transport2 = FakeTransport(lambda call: (200, {"id": "pg-1"}))
        make_client(transport2).get_playground_run(ORG, "pg-1")
        self.assertTrue(transport2.calls[0]["url"].endswith("/playground-runs/pg-1"))


class TestThreadsAndDevices(unittest.TestCase):
    def test_list_threads_paths_and_items(self):
        transport = FakeTransport(lambda call: (200, {"items": [{"id": "t1"}], "total": 1}))
        client = make_client(transport)
        result = client.list_threads()
        self.assertEqual(result, {"items": [{"id": "t1"}]})
        call = transport.calls[0]
        self.assertEqual(call["method"], "GET")
        self.assertEqual(call["url"], "{}/v1/threads".format(BASE))
        self.assertEqual(call["headers"]["Authorization"], "Bearer " + TOKEN)

        transport2 = FakeTransport(lambda call: (200, {"items": [], "total": 0}))
        make_client(transport2).list_threads(limit=5, offset=10)
        self.assertEqual(transport2.calls[0]["url"], "{}/v1/threads?limit=5&offset=10".format(BASE))

        transport3 = FakeTransport(lambda call: (200, {"items": [], "total": 0}))
        make_client(transport3).list_threads(limit=3)
        self.assertEqual(transport3.calls[0]["url"], "{}/v1/threads?limit=3".format(BASE))

    def test_create_and_get_thread(self):
        transport = FakeTransport(lambda call: (201, {"id": "t1", "title": "Hi"}))
        client = make_client(transport)
        result = client.create_thread(title="Hi", agent_slug="demo")
        self.assertEqual(result["id"], "t1")
        call = transport.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], "{}/v1/threads".format(BASE))
        self.assertEqual(json.loads(call["body"].decode("utf-8")), {"title": "Hi", "agentSlug": "demo"})
        self.assertTrue(call["headers"]["Idempotency-Key"])

        transport2 = FakeTransport(lambda call: (201, {"id": "t2", "title": ""}))
        make_client(transport2).create_thread()
        self.assertEqual(json.loads(transport2.calls[0]["body"].decode("utf-8")), {})

        transport3 = FakeTransport(lambda call: (200, {"id": "a/b", "messages": []}))
        make_client(transport3).get_thread("a/b")
        self.assertEqual(transport3.calls[0]["url"], "{}/v1/threads/a%2Fb".format(BASE))

    def test_append_message_bodies(self):
        transport = FakeTransport(lambda call: (201, {"id": "m1", "role": "user", "runId": "r1"}))
        client = make_client(transport)
        result = client.append_message("t1", "user", "hello", run_id="r1")
        self.assertEqual(result["id"], "m1")
        call = transport.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], "{}/v1/threads/t1/messages".format(BASE))
        self.assertEqual(
            json.loads(call["body"].decode("utf-8")), {"role": "user", "body": "hello", "runId": "r1"}
        )

        transport2 = FakeTransport(lambda call: (201, {"id": "m2"}))
        make_client(transport2).append_message("t1", "assistant", "hi there")
        self.assertEqual(
            json.loads(transport2.calls[0]["body"].decode("utf-8")),
            {"role": "assistant", "body": "hi there"},
        )

    def test_list_and_revoke_devices(self):
        transport = FakeTransport(
            lambda call: (200, {"devices": [{"deviceId": "d1", "name": "Mac"}], "total": 1})
        )
        client = make_client(transport)
        result = client.list_devices()
        self.assertEqual(result["items"][0]["deviceId"], "d1")
        self.assertEqual(transport.calls[0]["method"], "GET")
        self.assertEqual(transport.calls[0]["url"], "{}/v1/devices".format(BASE))

        transport2 = FakeTransport(lambda call: (200, {"deviceId": "d1", "status": "revoked"}))
        result2 = make_client(transport2).revoke_device("d1")
        self.assertEqual(result2["status"], "revoked")
        call2 = transport2.calls[0]
        self.assertEqual(call2["method"], "POST")
        self.assertEqual(call2["url"], "{}/v1/devices/d1/revoke".format(BASE))
        self.assertEqual(json.loads(call2["body"].decode("utf-8")), {})
        self.assertTrue(call2["headers"]["Idempotency-Key"])


if __name__ == "__main__":
    unittest.main()
