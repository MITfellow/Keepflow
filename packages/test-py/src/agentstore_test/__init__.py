"""agentstore-test: Python test harness for AgentStore agents (SDK M6).

Mirrors @agentstore/test (TS) at honest-minimal scope: TestHarness over a
fake host, VirtualClock, scripted model/tool doubles, and
verify_crash_resilience. See README.md for the parity table.
"""

from __future__ import annotations

from .harness import (
    CrashCaseResult,
    CrashReport,
    CrashResilienceAssertionError,
    HarnessResult,
    TestHarness,
    failing_model,
    scripted_model,
    verify_crash_resilience,
)
from .host import CrashSignal, FakeHost, HostStore, ModelDouble, ToolDouble, VirtualClock

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "TestHarness",
    "HarnessResult",
    "VirtualClock",
    "FakeHost",
    "HostStore",
    "ModelDouble",
    "ToolDouble",
    "CrashSignal",
    "CrashCaseResult",
    "CrashReport",
    "CrashResilienceAssertionError",
    "scripted_model",
    "failing_model",
    "verify_crash_resilience",
]
