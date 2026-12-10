"""Marketplace Concierge flagship tests (M8): stdlib unittest, fakes.

Two labelled doubles:
- FakeHost: stateful fake transport for full runs through a real
  AgentContext. On the built py SDK (0.1.0) ``ctx.call_agent`` raises
  UnsupportedError, so full runs exercise the honest recorder
  fallback; assertions check recorder entries + attenuated amounts.
- StubCtx: a minimal ctx double used ONLY to unit-test the
  delegation seam's success branch (exact pin + attenuated budget
  forwarded to call_agent) for when py M5 lands the child surface.
  It is not used for full agent runs.
"""

from __future__ import annotations

import dataclasses
import json
import re
import sys
import unittest
from pathlib import Path
from typing import Any, Optional

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))  # flagship dir (agent.py)
sys.path.insert(0, str(HERE.parents[4] / "packages" / "sdk-py" / "src"))

from agentstore_agent import AgentContext  # noqa: E402
from agentstore_agent.errors import NotFoundError, PreconditionFailedError  # noqa: E402

from agent import SPECIALISTS, attenuate, concierge, delegate, validate_pin  # noqa: E402


class FakeHost:
    """Stateful fake host client for full runs (m4 style)."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self.store: dict[tuple[str, str], dict[str, Any]] = {}

    def calls_for(self, method: str) -> list[dict[str, Any]]:
        return [p for m, p in self.calls if m == method]

    async def request(self, method: str, params: Optional[dict[str, Any]] = None, **kwargs: Any) -> Any:
        params = dict(params or {})
        self.calls.append((method, params))
        if method.startswith("memory."):
            return self._memory(method, params)
        if method == "model.generate":
            if "response_schema" in params:
                return {"content": json.dumps({"answer": "Concierge answer for your request."}), "usage": {}}
            return {"content": "ok", "usage": {}}
        if method == "ui.render":
            return {"render_id": "render-1"}
        return {}

    def _memory(self, method: str, params: dict[str, Any]) -> Any:
        ns = str(params.get("namespace") or "run")
        key = str(params.get("key") or "")
        slot = (ns, key)
        if method == "memory.get":
            entry = self.store.get(slot)
            if entry is None:
                raise NotFoundError("not found")
            return {"key": key, "value": entry["value"], "version": str(entry["version"]), "labels": []}
        if method == "memory.put":
            entry = self.store.get(slot)
            version = (entry["version"] + 1) if entry else 1
            self.store[slot] = {"value": params.get("value"), "version": version}
            return {"key": key, "version": str(version)}
        if method == "memory.cas":
            entry = self.store.get(slot)
            if entry is None or str(params.get("expected_version")) != str(entry["version"]):
                raise PreconditionFailedError("cas conflict", details={"subcode": "cas_conflict"})
            entry["value"] = params.get("value")
            entry["version"] += 1
            return {"key": key, "version": str(entry["version"])}
        return {}

    async def notify(self, method: str, params: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        self.notifications.append((method, dict(params or {})))

    async def collect_stream(self, stream_id: str) -> list[Any]:
        return []


def make_ctx(host: FakeHost, input_data: dict[str, Any]) -> AgentContext:
    return AgentContext(
        host,
        definition=concierge,
        input_data=input_data,
        meta={
            "run_id": "run-concierge",
            "attempt": 1,
            "agent_id": "com.example.flagship-marketplace-concierge",
            "agent_version": "1.0.0",
            "execution_mode": "durable",
            "source": "developer_test",
            "chain_id": "run-concierge",
            "segment_seq": 0,
        },
    )


class StubCtx:
    """Seam-only double: records call_agent invocations."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def call_agent(self, pin: Any, payload: Any, **kwargs: Any) -> Any:
        self.calls.append({"pin": pin, "payload": payload, "kwargs": kwargs})
        return {"summary": "stub child result"}


class ConciergeRunTests(unittest.IsolatedAsyncioTestCase):
    async def test_full_run_records_three_attenuated_splits(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host, {"request": "Find a sturdy kettle under $40"})
        out = await concierge.run_with(ctx)

        self.assertEqual([d["agent_id"] for d in out.delegations], [
            "com.example.catalog-searcher",
            "com.example.pricing-analyst",
            "com.example.support-writer",
        ])
        self.assertEqual([d["amount_minor"] for d in out.delegations], [200, 250, 300])
        self.assertEqual(out.total_amount_minor, 750)
        # M5 py surface landed (call_agent wire-backed): delegations complete
        # via agent.call with attenuated budget_cap_minor + scopes on the wire.
        self.assertTrue(all(d["status"] == "completed" for d in out.delegations))
        agent_calls = host.calls_for("agent.call")
        self.assertEqual([c["budget_cap_minor"] for c in agent_calls], [200, 250, 300])
        self.assertEqual([c["scopes"] for c in agent_calls], [["web.search"], ["pricing.read"], ["support.write"]])

        renders = json.dumps(host.calls_for("ui.render"))
        self.assertIn("CostSummary", renders)
        self.assertIn("750", renders)

    async def test_budget_cap_attenuates_last_child(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host, {"request": "kettle", "budget_cap_minor": 500})
        out = await concierge.run_with(ctx)
        self.assertEqual([d["amount_minor"] for d in out.delegations], [200, 250, 50])
        self.assertEqual(out.total_amount_minor, 500)

    async def test_unknown_specialist_is_rejected(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host, {"request": "kettle", "specialists": ["nope"]})
        with self.assertRaises(ValueError):
            await concierge.run_with(ctx)


class SeamUnitTests(unittest.IsolatedAsyncioTestCase):
    async def test_delegate_completed_branch_forwards_exact_pin_and_attenuated_budget(self) -> None:
        stub = StubCtx()
        result = await delegate(
            stub,  # type: ignore[arg-type]  # seam double, unit test only
            "pricing",
            SPECIALISTS["pricing"]["pin"],
            {"request": "kettle"},
            requested_minor=250,
            scopes=["pricing.read"],
            remaining_minor=120,
        )
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["amount_minor"], 120)  # min(250 requested, 120 remaining)
        self.assertEqual(len(stub.calls), 1)
        call = stub.calls[0]
        self.assertEqual(call["pin"], SPECIALISTS["pricing"]["pin"])
        self.assertEqual(call["kwargs"]["budget_minor"], 120)
        self.assertEqual(call["kwargs"]["scopes"], ["pricing.read"])

    def test_validate_pin_rejects_ranges_and_bad_digests(self) -> None:
        good = SPECIALISTS["catalog"]["pin"]
        self.assertEqual(validate_pin(good), good)
        with self.assertRaises(ValueError):
            validate_pin({"agent_id": "com.example.x", "agent_version": "^1.0.0", "content_digest": "a" * 64})
        with self.assertRaises(ValueError):
            validate_pin({"agent_id": "com.example.x", "agent_version": "1.0.0"})
        with self.assertRaises(ValueError):
            validate_pin({"agent_id": "com.example.x", "agent_version": "1.0.0", "content_digest": "ZZZ"})

    def test_attenuate_units(self) -> None:
        self.assertEqual(attenuate(300, 800), 300)
        self.assertEqual(attenuate(300, 50), 50)
        with self.assertRaises(ValueError):
            attenuate(300, 0)
        with self.assertRaises(ValueError):
            attenuate(0, 800)


_SEMVER = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$")


def _parse_eval_suite(text: str) -> dict[str, Any]:
    suite_name = ""
    cases: list[dict[str, Any]] = []
    current: Optional[dict[str, Any]] = None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("name:") and not suite_name:
            suite_name = json.loads(line[5:].strip()) if line[5:].strip().startswith('"') else line[5:].strip()
        elif line.startswith("- name:"):
            current = {"name": json.loads(line[7:].strip())}
            cases.append(current)
        elif current is not None and line.startswith("input:"):
            current["input"] = json.loads(line[6:].strip())
        elif current is not None and line.startswith("expectOutputContains:"):
            current["expect"] = json.loads(line[21:].strip())
    return {"name": suite_name, "cases": cases}


class ManifestAndEvalTests(unittest.IsolatedAsyncioTestCase):
    async def test_manifest_children_are_the_three_exact_pins(self) -> None:
        manifest = json.loads((HERE.parents[1] / "manifest.example.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["arp_version"], "arp/1")
        self.assertEqual(manifest["execution_mode"], "durable-agent")
        expected = [spec["pin"] for spec in SPECIALISTS.values()]
        self.assertEqual(manifest["children"], expected)
        for child in manifest["children"]:
            self.assertEqual(set(child), {"agent_id", "agent_version", "content_digest"})
            self.assertTrue(_SEMVER.match(child["agent_version"]))
            self.assertTrue(re.fullmatch(r"[a-f0-9]{64}", child["content_digest"]))
        self.assertEqual(manifest["ui_capabilities"][0]["components"], ["CostSummary"])

    async def test_eval_suite_passes_via_harness_fakes(self) -> None:
        text = (HERE.parents[1] / "eval.yaml").read_text(encoding="utf-8")
        suite = _parse_eval_suite(text)
        self.assertEqual(suite["name"], "concierge-py")
        self.assertGreaterEqual(len(suite["cases"]), 3)
        for case in suite["cases"]:
            host = FakeHost()
            ctx = make_ctx(host, case["input"])
            out = await concierge.run_with(ctx)
            haystack = json.dumps(dataclasses.asdict(out))
            self.assertIn(case["expect"], haystack, case["name"])


if __name__ == "__main__":
    unittest.main()
