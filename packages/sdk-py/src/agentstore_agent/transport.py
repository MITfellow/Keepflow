"""Transports, endpoint correlation, and stream credit receiving.

Layer 0 (03 section 6.14): length-prefixed asyncio StreamReader/Writer
transport, a stdio transport (os.read/os.write + reader thread, used by
subprocess agents), an in-memory duplex pair for tests, per-direction
``seq`` tracking (03 section 6.3.3), request/response correlation by
JSON-RPC ``id``, and minimal credit-based stream receiving (03
section 6.6). The :class:`Endpoint` owns the outgoing seq space shared
by requests, notifications and responses in the agent direction.
"""

from __future__ import annotations

import asyncio
import json
import os
import struct
import threading
from abc import ABC, abstractmethod
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncIterator, Optional, Union, cast

from .canonical import canonical_bytes
from .errors import (
    AgentStoreError,
    AgentValidationError,
    CancelledArpError,
    InternalError,
    InvalidArgumentError,
    ProtocolError,
    QuotaExceededError,
    error_from_wire,
    rpc_code_for,
)
from .framing import (
    DEFAULT_MAX_FRAME_BYTES,
    FrameDecoder,
    FrameTooLargeError,
    InvalidFrameError,
    TruncatedFrameError,
    encode_frame,
)

__all__ = [
    "MessageTransport",
    "StreamTransport",
    "LengthPrefixedTransport",
    "StdioTransport",
    "stdio_transport",
    "InMemoryTransport",
    "in_memory_pair",
    "StreamReceiver",
    "Endpoint",
    "ensure_endpoint",
    "VALID_LABELS",
    "DEFAULT_TRACEPARENT",
]

VALID_LABELS = frozenset({"secret", "tainted", "pii", "trusted"})
DEFAULT_TRACEPARENT = "00-00000000000000000000000000000001-0000000000000001-01"
_EOF: Any = object()


def _format_rfc3339(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _deadline_str(deadline: Any) -> Optional[str]:
    if deadline is None:
        return None
    if isinstance(deadline, str):
        if not deadline:
            raise AgentValidationError("deadline string must be non-empty")
        return deadline
    if isinstance(deadline, datetime):
        return _format_rfc3339(deadline)
    if isinstance(deadline, timedelta):
        return _format_rfc3339(datetime.now(timezone.utc) + deadline)
    if isinstance(deadline, (int, float)) and not isinstance(deadline, bool):
        # Epoch milliseconds.
        return _format_rfc3339(datetime.fromtimestamp(deadline / 1000, tz=timezone.utc))
    raise AgentValidationError(f"unsupported deadline type {type(deadline).__name__}")


class MessageTransport(ABC):
    """De-framed ARP message transport (one JSON object per message)."""

    def __init__(self, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> None:
        self.max_frame_bytes = max_frame_bytes

    def set_max_frame_bytes(self, value: int) -> None:
        self.max_frame_bytes = value

    @abstractmethod
    async def recv_message(self) -> Optional[dict[str, Any]]:
        """Next message, or None on clean EOF at a frame boundary."""

    @abstractmethod
    async def send_message(self, message: dict[str, Any]) -> None:
        """Send one framed message."""

    async def close(self) -> None:
        """Close the transport (idempotent)."""


class StreamTransport(MessageTransport):
    """Length-prefixed transport over asyncio StreamReader/StreamWriter."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        *,
        max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES,
    ) -> None:
        super().__init__(max_frame_bytes)
        self.reader = reader
        self.writer = writer
        self._closed = False

    async def recv_message(self) -> Optional[dict[str, Any]]:
        try:
            header = await self.reader.readexactly(4)
        except asyncio.IncompleteReadError as exc:
            if not exc.partial:
                return None
            raise TruncatedFrameError("truncated frame header at EOF") from exc
        (length,) = struct.unpack(">I", header)
        if length == 0:
            raise InvalidFrameError("zero-length frame rejected")
        if length > self.max_frame_bytes:
            # Must not read/allocate the claimed body (03 section 6.2.1(4)).
            await self.close()
            raise FrameTooLargeError(
                f"frame length {length} exceeds max_frame_bytes {self.max_frame_bytes}"
            )
        try:
            body = await self.reader.readexactly(length)
        except asyncio.IncompleteReadError as exc:
            raise TruncatedFrameError("truncated frame body at EOF") from exc
        try:
            text = body.decode("utf-8", "strict")
        except UnicodeDecodeError as exc:
            raise InvalidFrameError("frame body is not valid UTF-8") from exc
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            raise InvalidFrameError("frame body is not valid JSON") from exc
        if not isinstance(parsed, dict):
            raise InvalidFrameError("frame body is not a JSON object")
        return parsed

    async def send_message(self, message: dict[str, Any]) -> None:
        if self._closed:
            raise ProtocolError("transport is closed")
        self.writer.write(encode_frame(message, self.max_frame_bytes))
        await self.writer.drain()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.writer.close()
        except Exception:
            pass
        try:
            await self.writer.wait_closed()
        except Exception:
            pass


# Descriptive alias.
LengthPrefixedTransport = StreamTransport


class StdioTransport(MessageTransport):
    """Length-prefixed transport over process stdin/stdout (fd 0/1).

    A daemon reader thread pushes raw chunks into an asyncio queue;
    writes go through ``run_in_executor`` + ``os.write`` so the event
    loop never blocks on a full pipe. Agent processes must keep stdout
    exclusively for wire bytes (diagnostics belong on stderr).
    """

    def __init__(
        self,
        *,
        read_fd: int = 0,
        write_fd: int = 1,
        max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES,
    ) -> None:
        super().__init__(max_frame_bytes)
        self._read_fd = read_fd
        self._write_fd = write_fd
        self._decoder = FrameDecoder(max_frame_bytes)
        self._queue: asyncio.Queue[Any] = asyncio.Queue()
        self._pending: list[dict[str, Any]] = []
        self._thread: Optional[threading.Thread] = None
        self._write_lock = threading.Lock()
        self._closed = False
        self._eof = False
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    def set_max_frame_bytes(self, value: int) -> None:
        super().set_max_frame_bytes(value)
        self._decoder.max_frame_bytes = value

    def _read_exactly_loop(self) -> None:
        loop = self._loop
        assert loop is not None
        try:
            while not self._closed:
                chunk = os.read(self._read_fd, 65536)
                if not chunk:
                    loop.call_soon_threadsafe(self._queue.put_nowait, _EOF)
                    return
                loop.call_soon_threadsafe(self._queue.put_nowait, chunk)
        except BaseException as exc:  # surfaced via recv_message
            try:
                loop.call_soon_threadsafe(self._queue.put_nowait, exc)
            except RuntimeError:
                pass

    def _ensure_thread(self) -> None:
        if self._thread is None:
            self._loop = asyncio.get_running_loop()
            self._thread = threading.Thread(
                target=self._read_exactly_loop, daemon=True, name="arp-stdio-reader"
            )
            self._thread.start()

    async def recv_message(self) -> Optional[dict[str, Any]]:
        if self._pending:
            return self._pending.pop(0)
        if self._eof:
            return None
        self._ensure_thread()
        while True:
            item = await self._queue.get()
            if item is _EOF:
                self._eof = True
                self._decoder.finish()  # raises TruncatedFrameError if partial
                return None
            if isinstance(item, BaseException):
                raise item if isinstance(item, Exception) else ProtocolError(str(item))
            decoded = self._decoder.push(item)
            for value in decoded:
                if not isinstance(value, dict):
                    raise InvalidFrameError("frame body is not a JSON object")
                self._pending.append(value)
            if self._pending:
                return self._pending.pop(0)

    def _write_all(self, data: bytes) -> None:
        with self._write_lock:
            view = memoryview(data)
            while view:
                written = os.write(self._write_fd, view)
                view = view[written:]

    async def send_message(self, message: dict[str, Any]) -> None:
        if self._closed:
            raise ProtocolError("transport is closed")
        data = encode_frame(message, self.max_frame_bytes)
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, self._write_all, data)

    async def close(self) -> None:
        self._closed = True


def stdio_transport(*, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> StdioTransport:
    """Create the process stdio transport (fd 0/1)."""
    return StdioTransport(max_frame_bytes=max_frame_bytes)


class InMemoryTransport(MessageTransport):
    """Queue-backed in-memory duplex transport for tests."""

    def __init__(
        self,
        incoming: "asyncio.Queue[Any]",
        outgoing: "asyncio.Queue[Any]",
        *,
        max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES,
    ) -> None:
        super().__init__(max_frame_bytes)
        self._incoming = incoming
        self._outgoing = outgoing
        self._decoder = FrameDecoder(max_frame_bytes)
        self._pending: list[dict[str, Any]] = []
        self._closed = False
        self._eof = False

    def set_max_frame_bytes(self, value: int) -> None:
        super().set_max_frame_bytes(value)
        self._decoder.max_frame_bytes = value

    async def inject_bytes(self, data: bytes) -> None:
        """Test hook: push raw wire bytes as if read from the peer."""
        await self._incoming.put(bytes(data))

    async def recv_message(self) -> Optional[dict[str, Any]]:
        if self._pending:
            return self._pending.pop(0)
        if self._eof:
            return None
        while True:
            item = await self._incoming.get()
            if item is _EOF:
                self._eof = True
                self._decoder.finish()
                return None
            if isinstance(item, BaseException):
                raise item
            decoded = self._decoder.push(item)
            for value in decoded:
                if not isinstance(value, dict):
                    raise InvalidFrameError("frame body is not a JSON object")
                self._pending.append(value)
            if self._pending:
                return self._pending.pop(0)

    async def send_message(self, message: dict[str, Any]) -> None:
        if self._closed:
            raise ProtocolError("transport is closed")
        await self._outgoing.put(encode_frame(message, self.max_frame_bytes))

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        await self._outgoing.put(_EOF)


def in_memory_pair(
    *, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES
) -> tuple[InMemoryTransport, InMemoryTransport]:
    """Create a connected (agent_side, host_side) in-memory transport pair."""
    queue_a: asyncio.Queue[Any] = asyncio.Queue()
    queue_b: asyncio.Queue[Any] = asyncio.Queue()
    agent_side = InMemoryTransport(queue_a, queue_b, max_frame_bytes=max_frame_bytes)
    host_side = InMemoryTransport(queue_b, queue_a, max_frame_bytes=max_frame_bytes)
    return agent_side, host_side


class StreamReceiver:
    """Consumer-side credit bookkeeping for one incoming stream (03 6.6).

    Credits are finite and enforced: a chunk arriving with no chunk
    credits, or whose canonical byte cost exceeds byte credits, or with
    a non-contiguous ``chunk_seq``, terminates the stream (a
    ``stream.cancel`` is sent and the waiter sees a typed error).
    Iterating replenishes one chunk's credits per consumed chunk;
    :meth:`collect` consumes buffered chunks without replenishment.
    Chunks arriving before registration are buffered by the endpoint
    as orphans and replayed here in arrival order.
    """

    def __init__(
        self,
        endpoint: "Endpoint",
        stream_id: str,
        *,
        initial_chunks: int,
        initial_bytes: int,
    ) -> None:
        self._endpoint = endpoint
        self.stream_id = stream_id
        self._chunks_left = initial_chunks
        self._bytes_left = initial_bytes
        self._expected_seq = 0
        self._data: list[Any] = []
        self._queue: asyncio.Queue[Any] = asyncio.Queue()
        self._done = asyncio.Event()
        self._error: Optional[AgentStoreError] = None
        self._orphan_end: Optional[dict[str, Any]] = None

    @property
    def done(self) -> bool:
        return self._done.is_set()

    @property
    def error(self) -> Optional[AgentStoreError]:
        return self._error

    def _fail(self, error: AgentStoreError, cancel_reason: str) -> None:
        if self._done.is_set():
            return
        self._error = error
        self._done.set()
        self._queue.put_nowait(_EOF)
        self._endpoint._schedule(
            self._endpoint.notify(
                "stream.cancel",
                {"stream_id": self.stream_id, "reason": cancel_reason},
            )
        )

    def feed_chunk(self, params: dict[str, Any]) -> None:
        if self._done.is_set():
            return
        chunk_seq = params.get("chunk_seq")
        data = params.get("data")
        if not isinstance(chunk_seq, int) or isinstance(chunk_seq, bool) or chunk_seq != self._expected_seq:
            self._fail(
                ProtocolError(
                    f"stream {self.stream_id}: chunk_seq {chunk_seq!r} "
                    f"!= expected {self._expected_seq}",
                    details={"subcode": "stream_seq_gap"},
                ),
                "protocol_error",
            )
            return
        try:
            cost = len(canonical_bytes(data))
        except TypeError:
            cost = len(json.dumps(data, ensure_ascii=False).encode("utf-8"))
        if self._chunks_left < 1 or cost > self._bytes_left:
            self._fail(
                QuotaExceededError(
                    f"stream {self.stream_id}: chunk exceeds granted credits"
                ),
                "quota_exceeded",
            )
            return
        self._chunks_left -= 1
        self._bytes_left -= cost
        self._expected_seq += 1
        self._data.append(data)
        self._queue.put_nowait((data, cost))

    def feed_end(self, params: dict[str, Any]) -> None:
        if self._done.is_set():
            return
        reason = params.get("reason", "completed")
        if reason == "completed":
            self._done.set()
        elif reason == "cancelled":
            self._error = CancelledArpError(f"stream {self.stream_id} cancelled")
            self._done.set()
        elif reason == "quota_exceeded":
            self._error = QuotaExceededError(f"stream {self.stream_id} quota exceeded")
            self._done.set()
        else:
            self._error = InternalError(f"stream {self.stream_id} failed")
            self._done.set()
        self._queue.put_nowait(_EOF)

    def feed_cancel(self, params: dict[str, Any]) -> None:
        if self._done.is_set():
            return
        self._error = CancelledArpError(f"stream {self.stream_id} cancelled by peer")
        self._done.set()
        self._queue.put_nowait(_EOF)

    async def collect(self) -> list[Any]:
        """Wait for stream.end and return all chunk data (no replenishment)."""
        await self._done.wait()
        if self._error is not None:
            raise self._error
        return list(self._data)

    async def __aiter__(self) -> AsyncIterator[Any]:
        ended = False
        try:
            while True:
                item = await self._queue.get()
                if item is _EOF:
                    ended = True
                    break
                data, cost = item
                yield data
                # Consumer ready for more: replenish this chunk's credits.
                self._chunks_left += 1
                self._bytes_left += cost
                if not self._done.is_set():
                    await self._endpoint.notify(
                        "stream.credit",
                        {
                            "stream_id": self.stream_id,
                            "chunk_credits": 1,
                            "byte_credits": cost,
                        },
                    )
            if self._error is not None:
                raise self._error
        finally:
            if not ended and not self._done.is_set():
                self._endpoint._schedule(
                    self._endpoint.notify(
                        "stream.cancel",
                        {"stream_id": self.stream_id, "reason": "cancelled"},
                    )
                )


class _CallableTransport(MessageTransport):
    """Adapter for foreign objects exposing send/recv message callables."""

    def __init__(self, obj: Any, *, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> None:
        super().__init__(max_frame_bytes)
        self._obj = obj
        self._decoder = FrameDecoder(max_frame_bytes)
        self._pending: list[dict[str, Any]] = []

    def set_max_frame_bytes(self, value: int) -> None:
        super().set_max_frame_bytes(value)
        self._decoder.max_frame_bytes = value

    async def recv_message(self) -> Optional[dict[str, Any]]:
        if self._pending:
            return self._pending.pop(0)
        result = self._obj.recv()
        if asyncio.iscoroutine(result):
            result = await result
        if result is None:
            return None
        if isinstance(result, dict):
            return result
        if isinstance(result, (bytes, bytearray)):
            decoded = self._decoder.push(bytes(result))
            for value in decoded:
                self._pending.append(value)
            return self._pending.pop(0) if self._pending else await self.recv_message()
        raise ProtocolError(f"unsupported recv() result type {type(result).__name__}")

    async def send_message(self, message: dict[str, Any]) -> None:
        send = getattr(self._obj, "send_message", None) or getattr(self._obj, "send", None)
        if send is None:
            raise ProtocolError("transport object has no send method")
        result = send(message)
        if asyncio.iscoroutine(result):
            await result

    async def close(self) -> None:
        close = getattr(self._obj, "close", None)
        if close is not None:
            result = close()
            if asyncio.iscoroutine(result):
                await result


class Endpoint:
    """One ARP endpoint: seq spaces, correlation, inbox, streams.

    The reader task dispatches responses to pending request futures,
    stream messages to receivers, and everything else to the inbox
    consumed by the serve loop. Outgoing seq is allocated here for
    requests, notifications and responses alike (single agent->host
    direction space, 03 section 6.3.3).
    """

    def __init__(self, transport: MessageTransport) -> None:
        self.transport = transport
        self.run_id: Optional[str] = None
        self.attempt: Optional[int] = None
        self.duplicate_count = 0
        self.unknown_response_count = 0
        self._out_seq = 0
        self._last_in_seq = 0
        self._next_request_id = 0
        self._pending: dict[Any, "asyncio.Future[Any]"] = {}
        self._inbox: asyncio.Queue[Any] = asyncio.Queue()
        self._reader_task: Optional[asyncio.Task[None]] = None
        self._fatal: Optional[AgentStoreError] = None
        self._streams: dict[str, StreamReceiver] = {}
        self._orphan_chunks: dict[str, list[Any]] = {}
        self._background: set[asyncio.Task[Any]] = set()

    # -- session binding -------------------------------------------------
    def bind(self, run_id: Optional[str], attempt: Optional[int]) -> None:
        if run_id is not None:
            self.run_id = run_id
        if attempt is not None:
            self.attempt = attempt

    @property
    def last_received_seq(self) -> int:
        return self._last_in_seq

    def _next_seq(self) -> int:
        self._out_seq += 1
        return self._out_seq

    def _schedule(self, coro: Any) -> None:
        try:
            task = asyncio.ensure_future(coro)
        except RuntimeError:
            coro.close()
            return
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    # -- meta ------------------------------------------------------------
    def _meta(
        self,
        *,
        step_path: str = "",
        idempotency_key: Optional[str] = None,
        labels: Any = (),
        deadline: Any = None,
        echo_meta: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        label_list = list(labels) if labels is not None else []
        for label in label_list:
            if label not in VALID_LABELS:
                raise AgentValidationError(
                    f"invalid label {label!r}; allowed: secret|tainted|pii|trusted",
                    details={"subcode": "invalid_label"},
                )
        if echo_meta is not None:
            trace = echo_meta.get("trace") or {"traceparent": DEFAULT_TRACEPARENT}
            return {
                "seq": self._next_seq(),
                "run_id": self.run_id,
                "attempt": self.attempt,
                "step_path": echo_meta.get("step_path", "") or "",
                "trace": trace,
                "deadline": echo_meta.get("deadline"),
                "idempotency_key": echo_meta.get("idempotency_key"),
                "labels": list(echo_meta.get("labels") or []),
            }
        return {
            "seq": self._next_seq(),
            "run_id": self.run_id,
            "attempt": self.attempt,
            "step_path": step_path or "",
            "trace": {"traceparent": DEFAULT_TRACEPARENT},
            "deadline": _deadline_str(deadline),
            "idempotency_key": idempotency_key,
            "labels": label_list,
        }

    # -- lifecycle -------------------------------------------------------
    async def start(self) -> None:
        if self._reader_task is None:
            self._reader_task = asyncio.ensure_future(self._reader_loop())

    async def close(self) -> None:
        if self._reader_task is not None and not self._reader_task.done():
            self._reader_task.cancel()
            try:
                await self._reader_task
            except (asyncio.CancelledError, Exception):
                pass
            self._reader_task = None
        self._fail_all(ProtocolError("endpoint closed"))
        try:
            await self.transport.close()
        except Exception:
            pass

    def _fail_all(self, error: AgentStoreError) -> None:
        if self._fatal is None:
            self._fatal = error
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_exception(error)
        self._pending.clear()

    # -- sending ---------------------------------------------------------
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
        await self.start()
        if self._fatal is not None:
            raise self._fatal
        self._next_request_id += 1
        request_id = f"req-{self._next_request_id}"
        message: dict[str, Any] = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": dict(params) if params else {},
            "meta": self._meta(
                step_path=step_path,
                idempotency_key=idempotency_key,
                labels=labels,
                deadline=deadline,
            ),
        }
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[request_id] = fut
        try:
            await self.transport.send_message(message)
        except BaseException:
            self._pending.pop(request_id, None)
            raise
        try:
            if timeout is not None:
                return await asyncio.wait_for(asyncio.shield(fut), timeout)
            return await fut
        except asyncio.TimeoutError:
            self._pending.pop(request_id, None)
            raise

    async def notify(
        self,
        method: str,
        params: Optional[dict[str, Any]] = None,
        *,
        step_path: str = "",
        labels: Any = (),
    ) -> None:
        await self.start()
        message: dict[str, Any] = {
            "jsonrpc": "2.0",
            "method": method,
            "params": dict(params) if params else {},
            "meta": self._meta(step_path=step_path, labels=labels),
        }
        await self.transport.send_message(message)

    async def respond(
        self,
        request_message: dict[str, Any],
        *,
        result: Optional[dict[str, Any]] = None,
        error: Optional[AgentStoreError] = None,
    ) -> None:
        await self.start()
        request_id = request_message.get("id")
        echo = request_message.get("meta") if isinstance(request_message.get("meta"), dict) else None
        message: dict[str, Any] = {
            "jsonrpc": "2.0",
            "id": request_id,
            "meta": self._meta(echo_meta=echo),
        }
        if error is not None:
            body = error.to_body()
            message["error"] = {
                "code": rpc_code_for(error.code),
                "message": error.message,
                "data": body,
            }
        else:
            message["result"] = dict(result) if result else {}
        await self.transport.send_message(message)

    async def next_inbound(self) -> Optional[dict[str, Any]]:
        """Next host request/notification; None on clean EOF; raises fatal."""
        await self.start()
        item = await self._inbox.get()
        if item is None:
            return None
        if isinstance(item, BaseException):
            raise item
        return cast(dict[str, Any], item)

    # -- streams ---------------------------------------------------------
    def register_stream(
        self,
        stream_id: str,
        *,
        initial_chunks: int = 16,
        initial_bytes: int = 65536,
    ) -> StreamReceiver:
        receiver = self._streams.get(stream_id)
        if receiver is not None:
            return receiver
        receiver = StreamReceiver(
            self,
            stream_id,
            initial_chunks=initial_chunks,
            initial_bytes=initial_bytes,
        )
        self._streams[stream_id] = receiver
        for orphan in self._orphan_chunks.pop(stream_id, []):
            kind, params = orphan
            if kind == "chunk":
                receiver.feed_chunk(params)
            elif kind == "end":
                receiver.feed_end(params)
            elif kind == "cancel":
                receiver.feed_cancel(params)
        return receiver

    def _route_stream(self, method: str, params: dict[str, Any]) -> None:
        stream_id = params.get("stream_id")
        if not isinstance(stream_id, str) or not stream_id:
            return
        receiver = self._streams.get(stream_id)
        if receiver is None:
            buffered = self._orphan_chunks.setdefault(stream_id, [])
            if len(buffered) < 4096:
                kind = {"stream.chunk": "chunk", "stream.end": "end", "stream.cancel": "cancel"}.get(method, "chunk")
                buffered.append((kind, params))
            return
        if method == "stream.chunk":
            receiver.feed_chunk(params)
        elif method == "stream.end":
            receiver.feed_end(params)
        elif method == "stream.cancel":
            receiver.feed_cancel(params)

    # -- reader loop -----------------------------------------------------
    async def _reader_loop(self) -> None:
        try:
            while True:
                try:
                    message = await self.transport.recv_message()
                except asyncio.CancelledError:
                    raise
                except AgentStoreError as exc:
                    self._fatal_exc(exc)
                    return
                except Exception as exc:  # transport-level failure
                    self._fatal_exc(
                        ProtocolError(f"transport receive failed: {type(exc).__name__}")
                    )
                    return
                if message is None:
                    self._fatal_exc_eof()
                    return
                if not self._dispatch(message):
                    return
        except asyncio.CancelledError:
            raise

    def _fatal_exc(self, error: AgentStoreError) -> None:
        self._fail_all(error)
        self._inbox.put_nowait(error)

    def _fatal_exc_eof(self) -> None:
        error = ProtocolError("transport closed (EOF)")
        self._fail_all(error)
        self._inbox.put_nowait(None)

    def _dispatch(self, message: Any) -> bool:
        """Return False when the reader loop must stop (fatal)."""
        if not isinstance(message, dict):
            self._fatal_exc(ProtocolError("message is not a JSON object"))
            return False
        meta = message.get("meta")
        if not isinstance(meta, dict):
            self._fatal_exc(
                ProtocolError(
                    "message missing meta object",
                    details={"subcode": "missing_meta:meta"},
                )
            )
            return False
        seq = meta.get("seq")
        if not isinstance(seq, int) or isinstance(seq, bool) or seq < 1:
            self._fatal_exc(
                ProtocolError(
                    "message meta.seq missing or invalid",
                    details={"subcode": "missing_meta:seq"},
                )
            )
            return False
        if seq <= self._last_in_seq:
            self.duplicate_count += 1
            return True
        if seq != self._last_in_seq + 1:
            self._fatal_exc(
                ProtocolError(
                    f"seq gap: expected {self._last_in_seq + 1}, got {seq}",
                    details={"subcode": "seq_gap"},
                )
            )
            return False
        self._last_in_seq = seq

        method = message.get("method")
        if method is None and "id" in message:
            fut = self._pending.pop(message.get("id"), None)
            if fut is None:
                self.unknown_response_count += 1
                return True
            if fut.done():
                return True
            error_obj = message.get("error")
            if error_obj is not None:
                fut.set_exception(error_from_wire(error_obj))
                return True
            result = message.get("result")
            if result is None:
                result = {}
            if not isinstance(result, dict):
                fut.set_exception(ProtocolError("response result is not an object"))
                return True
            fut.set_result(result)
            return True

        if isinstance(method, str) and method.startswith("stream."):
            params = message.get("params")
            self._route_stream(method, params if isinstance(params, dict) else {})
            return True

        self._inbox.put_nowait(message)
        return True


def ensure_endpoint(
    transport: Union[MessageTransport, Endpoint, Any],
    *,
    max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES,
) -> Endpoint:
    """Normalize a transport-like value into an Endpoint.

    Accepts an Endpoint, a MessageTransport, an ``(reader, writer)``
    asyncio stream pair, an object with ``reader``/``writer``
    attributes, or an object with async ``send``/``recv`` (or
    ``send_message``/``recv_message``) callables.
    """
    if isinstance(transport, Endpoint):
        return transport
    if isinstance(transport, (tuple, list)) and len(transport) == 2:
        reader, writer = transport
        return Endpoint(StreamTransport(reader, writer, max_frame_bytes=max_frame_bytes))
    if isinstance(transport, MessageTransport):
        return Endpoint(transport)
    reader = getattr(transport, "reader", None)
    writer = getattr(transport, "writer", None)
    if reader is not None and writer is not None:
        return Endpoint(StreamTransport(reader, writer, max_frame_bytes=max_frame_bytes))
    if hasattr(transport, "recv") or hasattr(transport, "recv_message"):
        return Endpoint(_CallableTransport(transport, max_frame_bytes=max_frame_bytes))
    raise TypeError(
        "unsupported transport: expected Endpoint, MessageTransport, "
        "(StreamReader, StreamWriter) pair, or send/recv object"
    )
