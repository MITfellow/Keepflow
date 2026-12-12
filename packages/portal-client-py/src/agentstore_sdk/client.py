"""Typed portal client for /dev/v1 (portal D7, ADR-0012).

This is the *portal client* (PyPI ``agentstore-sdk``, import
``agentstore_sdk``), not the agent-authoring SDK (``agentstore_agent``).

Stdlib only: the default transport uses ``urllib.request`` with a bounded
timeout. Send ``Authorization: Bearer <token>`` when a token is configured;
the token is never included in error messages (server details are redacted
before being surfaced). problem+json errors become :class:`PortalClientError`
with the server ``code`` preserved. Mutations carry an ``Idempotency-Key``.

Signing (Ed25519 envelope creation) stays with the caller — this client
carries the envelope the server expects: ``{"keyId": ..., "alg": "ed25519",
"sig": <base64>}``. OIDC token exchange is a separate backend slice.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
import uuid
from typing import Any, Callable, Dict, Optional, Tuple
from urllib.parse import urlencode

DEFAULT_PART_SIZE = 4 * 1024 * 1024
_DEFAULT_TIMEOUT_SECONDS = 30.0

# A transport maps (method, url, headers, body) -> (status, payload_dict_or_None).
# Inject a fake transport in tests; the default transport is urllib-based.
Transport = Callable[
    [str, str, Dict[str, str], Optional[bytes]],
    Tuple[int, Optional[Dict[str, Any]]],
]


class PortalClientError(Exception):
    """problem+json error with the server's stable code (token never included)."""

    def __init__(self, status: int, code: str, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail


_BEARER_RE = re.compile(r"\bBearer\s+\S+", re.IGNORECASE)
_ASK_LIVE_RE = re.compile(r"\bask_live_[A-Za-z0-9_-]+")


def redact_secret(text: str, secret: Optional[str] = None) -> str:
    """Strip the presented token (and Bearer / ask_live_ shapes) from display strings."""
    out = text
    if secret:
        out = out.replace(secret, "[REDACTED]")
    out = _BEARER_RE.sub("Bearer [REDACTED]", out)
    return _ASK_LIVE_RE.sub("[REDACTED]", out)


def _urllib_transport(timeout: float) -> Transport:
    def send(method: str, url: str, headers: Dict[str, str], body: Optional[bytes]) -> Tuple[int, Optional[Dict[str, Any]]]:
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read()
                status = response.status
        except urllib.error.HTTPError as err:
            raw = err.read()
            status = err.code
        payload: Optional[Dict[str, Any]] = None
        if raw:
            try:
                parsed = json.loads(raw.decode("utf-8"))
                if isinstance(parsed, dict):
                    payload = parsed
            except (ValueError, UnicodeDecodeError):
                payload = None
        return status, payload

    return send


def _fields_suffix(payload: Optional[Dict[str, Any]]) -> str:
    if not payload:
        return ""
    fields = payload.get("fields")
    if not isinstance(fields, list) or not fields:
        return ""
    parts = []
    for field in fields:
        if isinstance(field, dict):
            parts.append("{}: {}".format(field.get("path", "body"), field.get("message", "")))
    parts = [p for p in parts if len(p) > 2]
    return " ({})".format("; ".join(parts)) if parts else ""


class AgentStoreDevClient:
    """Client for the /dev/v1 portal API (releases, uploads, previews, evals)."""

    def __init__(
        self,
        base_url: str,
        token: Optional[str] = None,
        transport: Optional[Transport] = None,
        timeout: float = _DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        base = (base_url or "").strip().rstrip("/")
        if not base:
            raise PortalClientError(0, "invalid_argument", "base_url is required")
        self.base_url = base
        self._token = token if token else None
        self._transport: Transport = transport if transport is not None else _urllib_transport(timeout)

    # -- plumbing ---------------------------------------------------------

    def _org_path(self, org_id: str) -> str:
        return "/dev/v1/organizations/{}".format(_quote(org_id))

    def _request(
        self,
        method: str,
        path: str,
        json_body: Any = None,
        raw: Optional[bytes] = None,
        idempotency_key: bool = False,
    ) -> Optional[Dict[str, Any]]:
        headers: Dict[str, str] = {"Accept": "application/json"}
        if self._token:
            headers["Authorization"] = "Bearer {}".format(self._token)
        body: Optional[bytes] = None
        if json_body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(json_body).encode("utf-8")
        elif raw is not None:
            headers["Content-Type"] = "application/octet-stream"
            body = raw
        if idempotency_key:
            headers["Idempotency-Key"] = str(uuid.uuid4())
        try:
            status, payload = self._transport(method, "{}{}".format(self.base_url, path), headers, body)
        except PortalClientError:
            raise
        except Exception as err:  # network / transport failure (urllib URLError etc.)
            raise PortalClientError(
                0,
                "portal_unreachable",
                redact_secret(
                    "could not reach the portal API at {} ({})".format(self.base_url, err),
                    self._token,
                ),
            ) from err
        if status >= 400:
            payload = payload or {}
            nested = payload.get("error") if isinstance(payload.get("error"), dict) else {}
            code = payload.get("code") or nested.get("code") or "http_{}".format(status)
            detail = payload.get("detail") or nested.get("message") or "request failed with HTTP {}".format(status)
            raise PortalClientError(
                status,
                str(code),
                redact_secret("{}{}".format(detail, _fields_suffix(payload)), self._token),
            )
        return payload

    # -- releases ---------------------------------------------------------

    def list_releases(self, org_id: str) -> Dict[str, Any]:
        payload = self._request("GET", "{}/releases".format(self._org_path(org_id))) or {}
        items = payload.get("items")
        return {"items": items if isinstance(items, list) else []}

    def submit_release_manifest(
        self,
        org_id: str,
        manifest: Any,
        envelope: Dict[str, str],
    ) -> Dict[str, Any]:
        payload = self._request(
            "POST",
            "{}/releases".format(self._org_path(org_id)),
            json_body={"manifest": manifest, "envelope": envelope},
            idempotency_key=True,
        )
        return payload or {}

    # -- uploads ----------------------------------------------------------

    def create_upload_session(
        self,
        org_id: str,
        filename: str,
        total_size: int,
        part_size: Optional[int] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"filename": filename, "totalSize": total_size}
        if part_size is not None:
            body["partSize"] = part_size
        payload = self._request(
            "POST",
            "{}/uploads".format(self._org_path(org_id)),
            json_body=body,
            idempotency_key=True,
        ) or {}
        upload_id = payload.get("uploadId") or payload.get("id")
        if not isinstance(upload_id, str) or not upload_id:
            raise PortalClientError(
                0, "portal_unexpected_response", "upload session response did not include an upload id"
            )
        session = dict(payload)
        session["id"] = upload_id
        session["uploadId"] = upload_id
        server_part_size = payload.get("partSize")
        session["partSize"] = (
            server_part_size
            if isinstance(server_part_size, int) and server_part_size > 0
            else (part_size or DEFAULT_PART_SIZE)
        )
        return session

    def put_part(self, org_id: str, upload_id: str, part_number: int, data: bytes) -> Dict[str, Any]:
        payload = self._request(
            "PUT",
            "{}/uploads/{}/parts/{}".format(self._org_path(org_id), _quote(upload_id), part_number),
            raw=data,
        )
        return payload or {}

    def complete_upload(
        self,
        org_id: str,
        upload_id: str,
        envelope: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        payload = self._request(
            "POST",
            "{}/uploads/{}/complete".format(self._org_path(org_id), _quote(upload_id)),
            json_body={"envelope": envelope} if envelope is not None else {},
            idempotency_key=True,
        )
        return payload or {}

    def upload_and_complete(
        self,
        org_id: str,
        data: bytes,
        envelope: Dict[str, str],
        filename: str = "agent.zip",
        part_size: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Full chunked-upload helper: session → PUT parts (server partSize) → complete."""
        if not data:
            raise PortalClientError(0, "invalid_argument", "cannot upload an empty body")
        session = self.create_upload_session(org_id, filename, len(data), part_size or DEFAULT_PART_SIZE)
        effective_part_size = int(session["partSize"])
        upload_id = str(session["uploadId"])
        part_number = 0
        for offset in range(0, len(data), effective_part_size):
            part_number += 1
            self.put_part(org_id, upload_id, part_number, data[offset : offset + effective_part_size])
        return self.complete_upload(org_id, upload_id, envelope)

    # -- preview + evals ----------------------------------------------------

    def create_preview_token(
        self,
        org_id: str,
        slug: str,
        version: Optional[str] = None,
        ttl_minutes: Optional[int] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if version is not None:
            body["version"] = version
        if ttl_minutes is not None:
            body["ttlMinutes"] = ttl_minutes
        payload = self._request(
            "POST",
            "{}/agents/{}/preview-tokens".format(self._org_path(org_id), _quote(slug)),
            json_body=body,
            idempotency_key=True,
        )
        return payload or {}

    def list_eval_suites(self, org_id: str) -> Dict[str, Any]:
        payload = self._request("GET", "{}/eval-suites".format(self._org_path(org_id))) or {}
        items = payload.get("items")
        return {"items": items if isinstance(items, list) else []}

    def run_eval_suite(
        self,
        org_id: str,
        slug: str,
        suite_id: Optional[str] = None,
        suite_slug: Optional[str] = None,
        version: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if suite_id is not None:
            body["suiteId"] = suite_id
        if suite_slug is not None:
            body["suiteSlug"] = suite_slug
        if version is not None:
            body["version"] = version
        payload = self._request(
            "POST",
            "{}/agents/{}/eval-runs".format(self._org_path(org_id), _quote(slug)),
            json_body=body,
            idempotency_key=True,
        )
        return payload or {}

    # -- agents (draft listings, D2/D4) --------------------------------------

    def list_agents(self, org_id: str) -> Dict[str, Any]:
        payload = self._request("GET", "{}/agents".format(self._org_path(org_id))) or {}
        items = payload.get("items")
        return {"items": items if isinstance(items, list) else []}

    def get_agent(self, org_id: str, slug: str) -> Dict[str, Any]:
        payload = self._request(
            "GET", "{}/agents/{}".format(self._org_path(org_id), _quote(slug))
        )
        return payload or {}

    def package_agent(
        self, org_id: str, slug: str, envelope: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """Build a release candidate from the draft (D4 package endpoint)."""
        payload = self._request(
            "POST",
            "{}/agents/{}/package".format(self._org_path(org_id), _quote(slug)),
            json_body={"envelope": envelope} if envelope is not None else {},
            idempotency_key=True,
        )
        return payload or {}

    # -- playground runs (D4; dry-run recorded by default) -------------------

    def create_playground_run(
        self,
        org_id: str,
        slug: str,
        task: str,
        mode: str = "dry-run",
        version: Optional[str] = None,
        confirm_live_test: bool = False,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"task": task, "mode": mode}
        if version is not None:
            body["version"] = version
        if mode == "live-test":
            body["confirmLiveTest"] = bool(confirm_live_test)
        payload = self._request(
            "POST",
            "{}/agents/{}/playground-runs".format(self._org_path(org_id), _quote(slug)),
            json_body=body,
            idempotency_key=True,
        )
        return payload or {}

    def list_playground_runs(self, org_id: str, slug: str) -> Dict[str, Any]:
        payload = self._request(
            "GET", "{}/agents/{}/playground-runs".format(self._org_path(org_id), _quote(slug))
        ) or {}
        items = payload.get("items")
        return {"items": items if isinstance(items, list) else []}

    def get_playground_run(self, org_id: str, run_id: str) -> Dict[str, Any]:
        payload = self._request(
            "GET", "{}/playground-runs/{}".format(self._org_path(org_id), _quote(run_id))
        )
        return payload or {}

    # -- threads (cloud session threads, /v1) ------------------------------

    def list_threads(
        self, limit: Optional[int] = None, offset: Optional[int] = None
    ) -> Dict[str, Any]:
        params = []
        if limit is not None:
            params.append(("limit", limit))
        if offset is not None:
            params.append(("offset", offset))
        query = "?{}".format(urlencode(params)) if params else ""
        payload = self._request("GET", "/v1/threads{}".format(query)) or {}
        items = payload.get("items")
        return {"items": items if isinstance(items, list) else []}

    def create_thread(
        self, title: Optional[str] = None, agent_slug: Optional[str] = None
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if title is not None:
            body["title"] = title
        if agent_slug is not None:
            body["agentSlug"] = agent_slug
        payload = self._request("POST", "/v1/threads", json_body=body, idempotency_key=True)
        return payload or {}

    def get_thread(self, id: str) -> Dict[str, Any]:
        payload = self._request("GET", "/v1/threads/{}".format(_quote(id)))
        return payload or {}

    def append_message(
        self,
        thread_id: str,
        role: str,
        body: str,
        run_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload_body: Dict[str, Any] = {"role": role, "body": body}
        if run_id is not None:
            payload_body["runId"] = run_id
        payload = self._request(
            "POST",
            "/v1/threads/{}/messages".format(_quote(thread_id)),
            json_body=payload_body,
            idempotency_key=True,
        )
        return payload or {}

    # -- devices (/v1) ------------------------------------------------------

    def list_devices(self) -> Dict[str, Any]:
        payload = self._request("GET", "/v1/devices") or {}
        items = payload.get("devices")
        if not isinstance(items, list):
            items = payload.get("items")
        return {"items": items if isinstance(items, list) else []}

    def revoke_device(self, id: str) -> Dict[str, Any]:
        payload = self._request(
            "POST",
            "/v1/devices/{}/revoke".format(_quote(id)),
            json_body={},
            idempotency_key=True,
        )
        return payload or {}


def _quote(value: str) -> str:
    from urllib.parse import quote

    return quote(str(value), safe="")
