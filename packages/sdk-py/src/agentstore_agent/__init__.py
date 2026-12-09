"""agentstore-agent: Python SDK for AgentStore agents (M3, stdlib-only).

Canonical entry points: :func:`define_agent`, :class:`AgentContext`,
:func:`serve`, plus the typed error model in :mod:`.errors`.
Distribution ``agentstore-agent`` / import ``agentstore_agent``
(requires Python >=3.11,<3.12; no third-party dependencies).
"""

from __future__ import annotations

from . import errors
from .agent import AgentDefinition, ToolRef, define_agent, define_tool, serve, serve_stdio
from .canonical import canonicalize, fingerprint_command
from .client import ArpClient, Client
from .context import (
    AgentContext,
    ApprovalRef,
    ApprovalResult,
    ChildHandle,
    ChildRef,
    ContinueAsNewSignal,
    RunMeta,
    SagaEntry,
    SignalDef,
    SignalRef,
    TimeoutSource,
    WaitResult,
    define_signal,
)
from .errors import (
    AgentStoreError,
    ApprovalDeniedError,
    ApprovalExpiredError,
    ApprovalTimeoutError,
    SagaIncompleteError,
    UnsupportedError,
    WaitTimeoutError,
)
from .prng import DetRandom, create_det_random
from .transport import (
    Endpoint,
    InMemoryTransport,
    MessageTransport,
    StreamTransport,
    in_memory_pair,
    stdio_transport,
)

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "errors",
    "define_agent",
    "define_tool",
    "AgentDefinition",
    "ToolRef",
    "AgentContext",
    "RunMeta",
    "define_signal",
    "SignalRef",
    "SignalDef",
    "TimeoutSource",
    "ApprovalRef",
    "ApprovalResult",
    "WaitResult",
    "ChildRef",
    "ChildHandle",
    "SagaEntry",
    "ContinueAsNewSignal",
    "AgentStoreError",
    "ApprovalDeniedError",
    "ApprovalExpiredError",
    "ApprovalTimeoutError",
    "SagaIncompleteError",
    "WaitTimeoutError",
    "UnsupportedError",
    "serve",
    "serve_stdio",
    "ArpClient",
    "Client",
    "Endpoint",
    "MessageTransport",
    "StreamTransport",
    "InMemoryTransport",
    "in_memory_pair",
    "stdio_transport",
    "canonicalize",
    "fingerprint_command",
    "DetRandom",
    "create_det_random",
]
