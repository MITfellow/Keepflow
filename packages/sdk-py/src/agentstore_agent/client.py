"""ARP client: handshake, request/notify, stream consumption.

Handshake (03 section 6.4): ``initialize`` request -> result ->
``initialized`` notification. The result's ``selected_version`` must be
``arp/1``; ``limits.max_frame_bytes`` (when present) updates the
transport bound; ``run_context`` binds run_id/attempt for all later
meta. No other message is sent before ``initialized``.
"""

from __future__ import annotations

import platform
import sys
from typing import Any, AsyncIterator, Optional, Union

from .errors import ProtocolError, UnsupportedError
from .transport import Endpoint, MessageTransport, StreamReceiver, ensure_endpoint

__all__ = ["ArpClient", "Client", "__version__"]

__version__ = "0.1.0"

DEFAULT_REQUESTED_CAPABILITIES: tuple[str, ...] = (
    "durable_replay",
    "streaming_model",
    "streaming_tool",
)


class ArpClient:
    """Agent-side ARP client over an Endpoint (or a raw transport)."""

    def __init__(self, endpoint_or_transport: Union[Endpoint, MessageTransport, Any]) -> None:
        self.endpoint: Endpoint = ensure_endpoint(endpoint_or_transport)
        self.selected_version: Optional[str] = None
        self.granted_capabilities: list[str] = []
        self.limits: dict[str, Any] = {}
        self.run_context: dict[str, Any] = {}
        self._initialized = False

    @property
    def transport(self) -> MessageTransport:
        return self.endpoint.transport

    async def handshake(
        self,
        *,
        requested_capabilities: Optional[Any] = None,
        sdk_name: str = "agentstore-agent",
        sdk_version: str = __version__,
        language: str = "python",
        runtime_version: Optional[str] = None,
        last_acked_peer_seq: Optional[int] = None,
    ) -> dict[str, Any]:
        """Run initialize -> result -> initialized; returns the result dict."""
        if self._initialized:
            raise ProtocolError("handshake already completed on this client")
        params: dict[str, Any] = {
            "supported_versions": ["arp/1"],
            "sdk": {
                "name": sdk_name,
                "version": sdk_version,
                "language": language,
                "runtime_version": runtime_version
                or f"python {platform.python_version()} ({sys.implementation.name})",
            },
            "requested_capabilities": list(
                DEFAULT_REQUESTED_CAPABILITIES
                if requested_capabilities is None
                else requested_capabilities
            ),
        }
        if last_acked_peer_seq is not None:
            params["last_acked_peer_seq"] = last_acked_peer_seq
        result = await self.endpoint.request("initialize", params)
        if not isinstance(result, dict):
            raise ProtocolError("initialize result is not an object")
        selected = result.get("selected_version")
        if selected != "arp/1":
            raise UnsupportedError(
                f"no common arp version: host selected {selected!r}",
                details={"supported_versions": ["arp/1"]},
            )
        self.selected_version = selected
        granted = result.get("granted_capabilities")
        self.granted_capabilities = list(granted) if isinstance(granted, list) else []
        limits = result.get("limits")
        self.limits = dict(limits) if isinstance(limits, dict) else {}
        max_frame = self.limits.get("max_frame_bytes")
        if isinstance(max_frame, int) and not isinstance(max_frame, bool) and max_frame > 0:
            self.transport.set_max_frame_bytes(max_frame)
        run_context = result.get("run_context")
        self.run_context = dict(run_context) if isinstance(run_context, dict) else {}
        run_id = self.run_context.get("run_id")
        attempt = self.run_context.get("attempt")
        self.endpoint.bind(
            run_id if isinstance(run_id, str) else None,
            attempt if isinstance(attempt, int) and not isinstance(attempt, bool) else None,
        )
        await self.endpoint.notify("initialized", {})
        self._initialized = True
        return result

    async def request(
        self,
        method: str,
        params: Optional[dict[str, Any]] = None,
        *,
        idempotency_key: Optional[str] = None,
        step_path: str = "",
        labels: Any = (),
        deadline: Any = None,
        timeout: Optional[float] = None,
    ) -> Any:
        """Agent->host request; raises the typed ARP error on error responses."""
        return await self.endpoint.request(
            method,
            params,
            idempotency_key=idempotency_key,
            step_path=step_path,
            labels=labels,
            deadline=deadline,
            timeout=timeout,
        )

    async def notify(
        self,
        method: str,
        params: Optional[dict[str, Any]] = None,
        *,
        step_path: str = "",
        labels: Any = (),
    ) -> None:
        await self.endpoint.notify(method, params, step_path=step_path, labels=labels)

    def consume_stream(
        self,
        stream_id: str,
        *,
        initial_chunks: int = 16,
        initial_bytes: int = 65536,
    ) -> StreamReceiver:
        """Register (or fetch) a stream receiver for an accepted stream.

        Register before chunks arrive when possible; chunks that race
        ahead are buffered by the endpoint and replayed on registration.
        """
        return self.endpoint.register_stream(
            stream_id, initial_chunks=initial_chunks, initial_bytes=initial_bytes
        )

    async def collect_stream(
        self,
        stream_id: str,
        *,
        initial_chunks: int = 16,
        initial_bytes: int = 65536,
    ) -> list[Any]:
        receiver = self.consume_stream(
            stream_id, initial_chunks=initial_chunks, initial_bytes=initial_bytes
        )
        return await receiver.collect()


# Short alias.
Client = ArpClient
