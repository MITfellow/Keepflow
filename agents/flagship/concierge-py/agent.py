"""Flagship: Marketplace Concierge (Python, SDK M8 local scope).

Supervisor pattern over three declared specialists, each an EXACT pin
(agent_id + agent_version + content_digest; ranges are rejected at
the seam, App.C). Per-child budgets are attenuated locally in integer
minor units — ``min(requested, parent remaining)`` — before any
delegation, and scopes are requested per child (host-side
intersection stays the host's job once children exist).

Honest SDK reality (verified against the built Python SDK 0.1.0):
``ctx.call_agent`` / ``ctx.spawn_child`` raise ``UnsupportedError``
and ``ctx.budget`` is an unsupported stub in
``packages/sdk-py/src/agentstore_agent/context.py`` — there is
currently NO public Python surface that emits ``agent.call`` or
``budget.split`` wires. This flagship therefore implements the full
supervisor logic behind one delegation seam (:func:`delegate`):

- when ``ctx.call_agent`` works (future py M5), the seam calls it
  with the exact pin, attenuated ``budget_minor`` and scopes;
- on the built SDK it falls back to a durable *split recorder*:
  every delegation (pin, attenuated amount, scopes, status) is
  CAS-appended to keyed agent memory
  (``concierge:split-recorder``), and the result is labelled
  ``recorded_local_fallback`` — never silently presented as a
  completed child run or a settled revenue split (settlement is
  host/ledger-side by design, cookbook §7.4 step 6).

The three pins below carry PLACEHOLDER digests (well-formed hex64 so
shape validation passes). Real child versions must be published
first (Portal D2/D3) and these digests replaced at publish time —
see README.md. NOT published anywhere yet.
"""

from __future__ import annotations

import asyncio
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    from agentstore_agent import define_agent, serve, stdio_transport
    from agentstore_agent.context import AgentContext
    from agentstore_agent.errors import MemoryCasConflictError, UnsupportedError
except ImportError:  # run-from-source without install (sdk-py pattern)
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "packages" / "sdk-py" / "src"))
    from agentstore_agent import define_agent, serve, stdio_transport
    from agentstore_agent.context import AgentContext
    from agentstore_agent.errors import MemoryCasConflictError, UnsupportedError


# Placeholder digests: shape-valid hex64, replaced with real published
# child digests when Portal D2/D3 lands (publish blocker, README).
SPECIALISTS: dict[str, dict[str, Any]] = {
    "catalog": {
        "pin": {
            "agent_id": "com.example.catalog-searcher",
            "agent_version": "1.0.0",
            "content_digest": "a" * 64,
        },
        "budget_minor": 200,
        "scopes": ["web.search"],
    },
    "pricing": {
        "pin": {
            "agent_id": "com.example.pricing-analyst",
            "agent_version": "2.1.0",
            "content_digest": "b" * 64,
        },
        "budget_minor": 250,
        "scopes": ["pricing.read"],
    },
    "support": {
        "pin": {
            "agent_id": "com.example.support-writer",
            "agent_version": "1.4.0",
            "content_digest": "c" * 64,
        },
        "budget_minor": 300,
        "scopes": ["support.write"],
    },
}

RECORDER_KEY = "concierge:split-recorder"
ANSWER_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {"answer": {"type": "string", "minLength": 1}},
    "required": ["answer"],
}

_SEMVER = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?"
    r"(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$"
)


@dataclass
class ConciergeInput:
    request: str
    specialists: list[str] = field(default_factory=lambda: ["catalog", "pricing", "support"])
    budget_cap_minor: int = 800


@dataclass
class ConciergeOutput:
    answer: str
    delegations: list[dict[str, Any]]
    total_amount_minor: int


def validate_pin(pin: Any) -> dict[str, str]:
    """Exact-pin validation (App.C): all three fields, semver version,
    lowercase hex64 digest. Selector/range forms are rejected."""
    if not isinstance(pin, dict):
        raise ValueError("child pin must be an exact-pin object {agent_id, agent_version, content_digest}")
    agent_id = pin.get("agent_id")
    version = pin.get("agent_version")
    digest = pin.get("content_digest")
    if not isinstance(agent_id, str) or not agent_id:
        raise ValueError("child pin requires a non-empty agent_id")
    if not isinstance(version, str) or not _SEMVER.match(version):
        raise ValueError(f"child pin agent_version must be an exact semver, got {version!r}")
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("child pin content_digest must be 64 lowercase hex chars (exact pin; ranges rejected)")
    return {"agent_id": agent_id, "agent_version": version, "content_digest": digest}


def attenuate(requested_minor: int, remaining_minor: int) -> int:
    """Attenuated child budget: never above the request, never above
    what the parent has left. Integer minor units only."""
    if not isinstance(requested_minor, int) or isinstance(requested_minor, bool) or requested_minor <= 0:
        raise ValueError("requested child budget must be a positive integer (minor units)")
    amount = min(requested_minor, remaining_minor)
    if amount <= 0:
        raise ValueError("parent budget exhausted: no attenuated budget remains for delegation")
    return amount


async def _append_split_recorder(ctx: AgentContext, entry: dict[str, Any]) -> None:
    """Bounded CAS append to the split recorder (agent memory)."""
    for _ in range(3):
        existing = await ctx.memory.agent.get(RECORDER_KEY)
        entries: list[Any] = []
        if existing is not None and isinstance(existing.value, dict):
            stored = existing.value.get("splits")
            if isinstance(stored, list):
                entries = list(stored)
        entries.append(entry)
        value: dict[str, Any] = {"splits": entries}
        if existing is None:
            await ctx.memory.agent.put(RECORDER_KEY, value)
            return
        try:
            await ctx.memory.agent.cas(RECORDER_KEY, existing.etag, value)
            return
        except MemoryCasConflictError:
            continue
    raise RuntimeError("split recorder CAS retries exhausted")


async def delegate(
    ctx: AgentContext,
    role: str,
    pin: dict[str, str],
    payload: dict[str, Any],
    requested_minor: int,
    scopes: list[str],
    remaining_minor: int,
) -> dict[str, Any]:
    """One attenuated delegation behind the py child-call seam.

    Validates the exact pin, attenuates the budget, then either calls
    the child (future py M5 surface) or records the split locally
    with an explicit ``recorded_local_fallback`` status.
    """
    validated = validate_pin(pin)
    amount = attenuate(requested_minor, remaining_minor)
    base: dict[str, Any] = {
        "role": role,
        "agent_id": validated["agent_id"],
        "agent_version": validated["agent_version"],
        "amount_minor": amount,
        "scopes": list(scopes),
    }
    call_agent = getattr(ctx, "call_agent", None)
    if callable(call_agent):
        try:
            output = await call_agent(dict(validated), dict(payload), budget_minor=amount, scopes=list(scopes))
            result: dict[str, Any] = {**base, "status": "completed"}
            result["output"] = output if isinstance(output, (dict, list, str, int)) else str(output)
            return result
        except UnsupportedError:
            pass  # built py SDK stub: fall through to the recorder
    entry: dict[str, Any] = {**base, "status": "recorded_local_fallback", "reason": "py_child_surface_unavailable"}
    await _append_split_recorder(ctx, entry)
    ctx.status.set({
        "title": f"Concierge delegation recorded: {validated['agent_id']}",
        "detail": f"amount_minor={amount} scopes={','.join(scopes)} (child surface unavailable in built py SDK)",
    })
    return entry


@define_agent(  # type: ignore[untyped-decorator]  # SDK define_agent is untyped in 0.1.0
    id="com.example.flagship-marketplace-concierge",
    version="1.0.0",
    input=ConciergeInput,
    output=ConciergeOutput,
    tiers=["balanced"],
    tools=[],
)
async def concierge(ctx: AgentContext) -> ConciergeOutput:
    inp = ctx.input
    if not isinstance(inp, ConciergeInput):
        raise TypeError("concierge requires ConciergeInput (dataclass conversion by the SDK)")
    if inp.budget_cap_minor <= 0:
        raise ValueError("budget_cap_minor must be positive (integer minor units)")

    ctx.status.set({"title": "Marketplace concierge", "detail": inp.request[:120]})
    remaining = inp.budget_cap_minor
    delegations: list[dict[str, Any]] = []
    for role in inp.specialists:
        spec = SPECIALISTS.get(role)
        if spec is None:
            raise ValueError(f"unknown specialist role {role!r} (declared: {sorted(SPECIALISTS)})")
        entry = await delegate(
            ctx,
            role,
            spec["pin"],
            {"request": inp.request, "role": role},
            int(spec["budget_minor"]),
            list(spec["scopes"]),
            remaining,
        )
        remaining -= int(entry["amount_minor"])
        delegations.append(entry)

    total = sum(int(d["amount_minor"]) for d in delegations)
    prompt = (
        "Answer the shopper using these specialist results. "
        f"Request: {inp.request}\nSpecialists:\n"
        + "\n".join(
            f"- {d['role']} ({d['agent_id']}@{d['agent_version']}, status={d['status']}, "
            f"amount_minor={d['amount_minor']})"
            for d in delegations
        )
    )
    answer_obj = await ctx.step(
        "synthesize",
        lambda: ctx.model.object(tier="balanced", schema=ANSWER_SCHEMA, prompt=prompt),
    )
    answer = str(answer_obj["answer"]) if isinstance(answer_obj, dict) else str(getattr(answer_obj, "answer", ""))

    await ctx.ui.render(
        ctx.ui.cost_summary(total, "USD", label="Specialist escrow (recorded splits; settlement is host-side)")
    )
    return ConciergeOutput(answer=answer, delegations=delegations, total_amount_minor=total)


async def _main() -> None:
    await serve(concierge, stdio_transport())


if __name__ == "__main__":
    asyncio.run(_main())
