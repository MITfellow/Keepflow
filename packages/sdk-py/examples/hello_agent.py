"""Rung-1 summarizer agent over stdio (coordinator M2 cross-language gate).

Wire contract a conforming host must satisfy (see examples/README.md):
  1. Read one length-prefixed frame: ``initialize`` request (params:
     supported_versions=["arp/1"], sdk={name:"agentstore-agent",
     version:"0.1.0", language:"python", ...},
     requested_capabilities includes "durable_replay").
  2. Reply with the initialize result: selected_version="arp/1",
     granted_capabilities, limits (max_frame_bytes honoured), and a
     full run_context (run_id/attempt/agent_id/agent_version/source/
     execution_mode="durable"/replay_info/...).
  3. Read the ``initialized`` notification, then send ``run.start``
     with params {run_id, attempt, input: {"text": <str>}} (extra
     tolerant fields such as "started_at" (RFC3339) anchor ctx.now()).
  4. Answer the agent's ``tool.call`` request: params
     {tool_id: "text.summarize", args: {"text": <str>}} with result
     {"result": {"summary": <str>}}. The request meta carries a
     derived idempotency_key (sha256 fingerprint hex).
  5. Read ``run.complete`` with params {"output": {"summary": <str>}}
     (or ``run.fail`` on error) and ack with result {}.

Stdout is the wire: this process writes ONLY framed ARP bytes to
stdout. Any diagnostics go to stderr.
"""

from __future__ import annotations

import asyncio
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:
    from agentstore_agent import define_agent, define_tool, serve, stdio_transport
except ImportError:  # run-from-source without install (see README)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
    from agentstore_agent import define_agent, define_tool, serve, stdio_transport


@dataclass
class SummarizeInput:
    text: str


@dataclass
class SummarizeToolOutput:
    summary: str


@dataclass
class SummarizerOutput:
    summary: str


SummarizeTool = define_tool(
    name="text.summarize",
    input=SummarizeInput,
    output=SummarizeToolOutput,
    idempotency="idempotent",
)


@define_agent(
    id="com.example.summarizer",
    version="1.0.0",
    input=SummarizeInput,
    output=SummarizerOutput,
    tiers=["fast"],
    tools=[SummarizeTool],
)
async def summarizer(ctx: Any) -> SummarizerOutput:
    result = await ctx.step(
        "summarize",
        lambda: ctx.tools.call(
            SummarizeTool, {"text": ctx.input.text}
        ),
    )
    summary = result["summary"] if isinstance(result, dict) else result.summary
    return SummarizerOutput(summary=summary)


async def _main() -> None:
    await serve(summarizer, stdio_transport())


if __name__ == "__main__":
    asyncio.run(_main())
