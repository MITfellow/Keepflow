"""Typed ARP error model (03 section 6.8 + 05 Appendix A/C).

One mapping, per the App.C freeze: the wire ARP code (03 section 6.8.3 /
generated ``common.schema.json`` ErrorBody enum) lives in ``.code``;
Appendix-A UPPER_SNAKE SDK codes are subcodes — ``.subcode`` carries the
lowercased form and ``.sdk_code`` the UPPER_SNAKE form. Cross-language
discrimination is on ARP code + subcode, never on class identity.
Unknown peer codes map to :class:`AgentStoreError` preserving the string.
"""

from __future__ import annotations

from typing import Any, ClassVar, Optional

__all__ = [
    "AgentStoreError",
    "ArpError",
    "InvalidArgumentError",
    "AgentValidationError",
    "UnsupportedError",
    "ProtocolError",
    "UnauthenticatedError",
    "PermissionDeniedError",
    "ApprovalDeniedError",
    "ApprovalExpiredError",
    "BudgetExceededError",
    "QuotaExceededError",
    "RateLimitedError",
    "ToolFailedError",
    "ModelFailedError",
    "ContentBlockedError",
    "TaintViolationError",
    "NotFoundError",
    "ConflictError",
    "PreconditionFailedError",
    "DeadlineExceededError",
    "CancelledArpError",
    "AgentCancelledError",
    "UnavailableError",
    "NondeterminismDetectedError",
    "NondeterminismError",
    "HistoryLimitExceededError",
    "HistoryGapError",
    "CheckpointInvalidError",
    "PayloadTooLargeError",
    "InternalError",
    "HeartbeatTimeoutError",
    "ShuttingDownError",
    "StepTimeoutError",
    "StepFailedError",
    "SagaCompensationFailedError",
    "SagaIncompleteError",
    "ToolNotDeclaredError",
    "IdempotencyKeyRequiredError",
    "ModelTierNotDeclaredError",
    "ModelOutputInvalidError",
    "ContextTooLargeError",
    "ApprovalTimeoutError",
    "InputRequestTimeoutError",
    "WaitTimeoutError",
    "MemoryCasConflictError",
    "ArtifactNotFoundError",
    "ArtifactRangeInvalidError",
    "SecretDeniedError",
    "SecretExposureError",
    "ChildAgentFailedError",
    "CheckpointTooLargeError",
    "PatchedMisuseError",
    "QueryHandlerFailedError",
    "NondeterministicCallError",
    "rpc_code_for",
    "error_body_from_wire",
    "error_from_wire",
    "ARP_CODE_TO_CLASS",
    "RUN_FAIL_CODES",
]

# Codes a run.fail params body may carry (generated messages schema enum).
RUN_FAIL_CODES: tuple[str, ...] = (
    "invalid_argument", "unsupported", "protocol_error", "unauthenticated",
    "permission_denied", "taint_violation", "not_found", "conflict",
    "precondition_failed", "rate_limited", "quota_exceeded",
    "payload_too_large", "deadline_exceeded", "cancelled",
    "heartbeat_timeout", "shutting_down", "unavailable", "budget_exceeded",
    "history_gap", "checkpoint_invalid", "internal",
)


def rpc_code_for(arp_code: str) -> int:
    """JSON-RPC integer code per 03 section 6.8.2."""
    if arp_code == "invalid_argument":
        return -32602
    if arp_code == "unsupported":
        return -32601
    if arp_code == "protocol_error":
        return -32600
    return -32000


class AgentStoreError(Exception):
    """Base class carrying the full ARP error envelope as typed fields."""

    code = "internal"
    sdk_code = "INTERNAL"
    retryable_default = False
    default_subcode: ClassVar[Optional[str]] = None

    def __init__(
        self,
        message: str = "",
        *,
        code: Optional[str] = None,
        subcode: Optional[str] = None,
        retryable: Optional[bool] = None,
        retry_after_ms: Optional[int] = None,
        details: Optional[dict[str, Any]] = None,
        cause: Optional["AgentStoreError"] = None,
        step_path: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> None:
        self.message = message or self.sdk_code
        if code is not None:
            self.code = code
        if subcode is None:
            subcode = type(self).default_subcode or (
                self.sdk_code.lower()
                if type(self).sdk_code != self.code.upper()
                else None
            )
        self.subcode = subcode
        self.retryable = self.retryable_default if retryable is None else retryable
        self.retry_after_ms = retry_after_ms
        self.details: dict[str, Any] = dict(details) if details else {}
        if self.subcode and "subcode" not in self.details:
            self.details["subcode"] = self.subcode
        self.cause = cause
        self.step_path = step_path
        self.namespace = namespace
        super().__init__(self.message)

    def __str__(self) -> str:
        return self.message

    def to_body(self) -> dict[str, Any]:
        """Wire ErrorBody dict (03 section 6.8.1); None fields omitted."""
        body: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.retry_after_ms is not None:
            body["retry_after_ms"] = self.retry_after_ms
        if self.details:
            body["details"] = dict(self.details)
        if self.cause is not None:
            body["cause"] = self.cause.to_body()
        return body


# Friendly alias (03 section 6.8.3 calls the base ArpError-equivalent).
ArpError = AgentStoreError


# ---------------------------------------------------------------------------
# One distinct class per ARP wire code (03 section 6.8.3 obligation).
# ---------------------------------------------------------------------------


class InvalidArgumentError(AgentStoreError):
    code = "invalid_argument"
    sdk_code = "INVALID_ARGUMENT"


class UnsupportedError(AgentStoreError):
    code = "unsupported"
    sdk_code = "UNSUPPORTED"


class ProtocolError(AgentStoreError):
    code = "protocol_error"
    sdk_code = "PROTOCOL_ERROR"


class UnauthenticatedError(AgentStoreError):
    code = "unauthenticated"
    sdk_code = "UNAUTHENTICATED"


class PermissionDeniedError(AgentStoreError):
    code = "permission_denied"
    sdk_code = "PERMISSION_DENIED"


class ApprovalDeniedError(AgentStoreError):
    code = "approval_denied"
    sdk_code = "APPROVAL_DENIED"


class ApprovalExpiredError(AgentStoreError):
    code = "approval_expired"
    sdk_code = "APPROVAL_EXPIRED"


class BudgetExceededError(AgentStoreError):
    code = "budget_exceeded"
    sdk_code = "BUDGET_EXCEEDED"


class QuotaExceededError(AgentStoreError):
    code = "quota_exceeded"
    sdk_code = "QUOTA_EXCEEDED"


class RateLimitedError(AgentStoreError):
    code = "rate_limited"
    sdk_code = "RATE_LIMITED"
    retryable_default = True


class ToolFailedError(AgentStoreError):
    code = "tool_failed"
    sdk_code = "TOOL_FAILED"


class ModelFailedError(AgentStoreError):
    code = "model_failed"
    sdk_code = "MODEL_FAILED"


class ContentBlockedError(AgentStoreError):
    code = "content_blocked"
    sdk_code = "CONTENT_BLOCKED"


class TaintViolationError(AgentStoreError):
    code = "taint_violation"
    sdk_code = "TAINT_VIOLATION"


class NotFoundError(AgentStoreError):
    code = "not_found"
    sdk_code = "NOT_FOUND"


class ConflictError(AgentStoreError):
    code = "conflict"
    sdk_code = "CONFLICT"


class PreconditionFailedError(AgentStoreError):
    code = "precondition_failed"
    sdk_code = "PRECONDITION_FAILED"


class DeadlineExceededError(AgentStoreError):
    code = "deadline_exceeded"
    sdk_code = "DEADLINE_EXCEEDED"


class CancelledArpError(AgentStoreError):
    code = "cancelled"
    sdk_code = "RUN_CANCELLED"


class UnavailableError(AgentStoreError):
    code = "unavailable"
    sdk_code = "UNAVAILABLE"
    retryable_default = True


class NondeterminismDetectedError(AgentStoreError):
    code = "nondeterminism_detected"
    sdk_code = "NONDETERMINISM_DETECTED"


class HistoryLimitExceededError(AgentStoreError):
    code = "history_limit_exceeded"
    sdk_code = "HISTORY_LIMIT_EXCEEDED"


class HistoryGapError(AgentStoreError):
    code = "history_gap"
    sdk_code = "HISTORY_GAP"


class CheckpointInvalidError(AgentStoreError):
    code = "checkpoint_invalid"
    sdk_code = "CHECKPOINT_INVALID"


class PayloadTooLargeError(AgentStoreError):
    code = "payload_too_large"
    sdk_code = "PAYLOAD_TOO_LARGE"


class InternalError(AgentStoreError):
    code = "internal"
    sdk_code = "INTERNAL"


class HeartbeatTimeoutError(AgentStoreError):
    code = "heartbeat_timeout"
    sdk_code = "HEARTBEAT_TIMEOUT"


class ShuttingDownError(AgentStoreError):
    code = "shutting_down"
    sdk_code = "SHUTTING_DOWN"
    retryable_default = True


# ---------------------------------------------------------------------------
# 05 Appendix A names (subcodes of the nearest ARP code, App.C freeze).
# ---------------------------------------------------------------------------


class AgentValidationError(InvalidArgumentError):
    sdk_code = "VALIDATION_ERROR"
    default_subcode = "validation_error"


class AgentCancelledError(CancelledArpError):
    sdk_code = "RUN_CANCELLED"
    default_subcode = "run_cancelled"


class NondeterminismError(NondeterminismDetectedError):
    sdk_code = "NONDETERMINISM_ERROR"


class NondeterministicCallError(NondeterminismDetectedError):
    sdk_code = "NONDETERMINISTIC_CALL"
    default_subcode = "nondeterministic_call"


class StepTimeoutError(DeadlineExceededError):
    sdk_code = "STEP_TIMEOUT"
    default_subcode = "step_timeout"


class StepFailedError(InternalError):
    sdk_code = "STEP_FAILED"
    default_subcode = "step_failed"


class SagaCompensationFailedError(InternalError):
    sdk_code = "SAGA_COMPENSATION_FAILED"
    default_subcode = "saga_compensation_failed"


class SagaIncompleteError(SagaCompensationFailedError):
    """Rollback did not complete: one or more compensations failed (04 §15.4).

    ARP code ``internal`` with ``details.subcode="saga_incomplete"``; the
    original failure remains primary (attached as ``__cause__`` by callers).
    """

    sdk_code = "SAGA_INCOMPLETE"
    default_subcode = "saga_incomplete"


class ToolNotDeclaredError(PermissionDeniedError):
    sdk_code = "TOOL_NOT_DECLARED"
    default_subcode = "tool_not_declared"


class IdempotencyKeyRequiredError(InvalidArgumentError):
    sdk_code = "IDEMPOTENCY_KEY_REQUIRED"
    default_subcode = "idempotency_key_required"


class ModelTierNotDeclaredError(PermissionDeniedError):
    sdk_code = "MODEL_TIER_NOT_DECLARED"
    default_subcode = "model_tier_not_declared"


class ModelOutputInvalidError(InvalidArgumentError):
    sdk_code = "MODEL_OUTPUT_INVALID"
    default_subcode = "model_output_invalid"


class ContextTooLargeError(QuotaExceededError):
    sdk_code = "CONTEXT_TOO_LARGE"
    default_subcode = "context_too_large"


class ApprovalTimeoutError(ApprovalExpiredError):
    sdk_code = "APPROVAL_TIMEOUT"
    default_subcode = "approval_timeout"


class InputRequestTimeoutError(DeadlineExceededError):
    sdk_code = "INPUT_REQUEST_TIMEOUT"
    default_subcode = "input_request_timeout"


class WaitTimeoutError(DeadlineExceededError):
    sdk_code = "WAIT_TIMEOUT"
    default_subcode = "wait_timeout"


class MemoryCasConflictError(PreconditionFailedError):
    sdk_code = "MEMORY_CAS_CONFLICT"
    default_subcode = "memory_cas_conflict"


class ArtifactNotFoundError(NotFoundError):
    sdk_code = "ARTIFACT_NOT_FOUND"
    default_subcode = "artifact_not_found"


class ArtifactRangeInvalidError(InvalidArgumentError):
    sdk_code = "ARTIFACT_RANGE_INVALID"
    default_subcode = "artifact_range_invalid"


class SecretDeniedError(PermissionDeniedError):
    sdk_code = "SECRET_DENIED"
    default_subcode = "secret_denied"


class SecretExposureError(TaintViolationError):
    """Secret material reached a non-credential surface (log/ui/model).

    ARP code ``taint_violation`` with ``details.subcode="secret_exposure"``
    (mirrors the TS SecretExposureError for cross-language parity).
    """

    sdk_code = "SECRET_EXPOSURE"
    default_subcode = "secret_exposure"


class ChildAgentFailedError(UnavailableError):
    sdk_code = "CHILD_FAILED"
    default_subcode = "child_failed"


class CheckpointTooLargeError(PayloadTooLargeError):
    sdk_code = "CHECKPOINT_TOO_LARGE"
    default_subcode = "checkpoint_too_large"


class PatchedMisuseError(ProtocolError):
    sdk_code = "PATCHED_MISUSE"
    default_subcode = "patched_misuse"


class QueryHandlerFailedError(InternalError):
    sdk_code = "QUERY_HANDLER_FAILED"
    default_subcode = "query_handler_failed"


ARP_CODE_TO_CLASS: dict[str, type[AgentStoreError]] = {
    "invalid_argument": InvalidArgumentError,
    "unsupported": UnsupportedError,
    "protocol_error": ProtocolError,
    "unauthenticated": UnauthenticatedError,
    "permission_denied": PermissionDeniedError,
    "approval_denied": ApprovalDeniedError,
    "approval_expired": ApprovalExpiredError,
    "budget_exceeded": BudgetExceededError,
    "quota_exceeded": QuotaExceededError,
    "rate_limited": RateLimitedError,
    "tool_failed": ToolFailedError,
    "model_failed": ModelFailedError,
    "content_blocked": ContentBlockedError,
    "taint_violation": TaintViolationError,
    "not_found": NotFoundError,
    "conflict": ConflictError,
    "precondition_failed": PreconditionFailedError,
    "deadline_exceeded": DeadlineExceededError,
    "cancelled": CancelledArpError,
    "unavailable": UnavailableError,
    "nondeterminism_detected": NondeterminismDetectedError,
    "history_limit_exceeded": HistoryLimitExceededError,
    "history_gap": HistoryGapError,
    "checkpoint_invalid": CheckpointInvalidError,
    "payload_too_large": PayloadTooLargeError,
    "internal": InternalError,
    "heartbeat_timeout": HeartbeatTimeoutError,
    "shutting_down": ShuttingDownError,
}


# App.A subcodes that refine a coarser ARP code (05 App.C freeze): the wire
# .code is preserved, but the class follows the subcode so callers can catch
# ApprovalTimeoutError / SagaIncompleteError / WaitTimeoutError directly.
_SUBCODE_TO_CLASS: dict[str, type[AgentStoreError]] = {
    "approval_timeout": ApprovalTimeoutError,
    "approval_denied": ApprovalDeniedError,
    "approval_expired": ApprovalExpiredError,
    "saga_incomplete": SagaIncompleteError,
    "saga_compensation_failed": SagaCompensationFailedError,
    "wait_timeout": WaitTimeoutError,
    "cas_conflict": MemoryCasConflictError,
    "memory_cas_conflict": MemoryCasConflictError,
    "secret_denied": SecretDeniedError,
    "secret_exposure": SecretExposureError,
    "artifact_not_found": ArtifactNotFoundError,
    "artifact_range_invalid": ArtifactRangeInvalidError,
}


def _body_from_wire_dict(data: dict[str, Any]) -> AgentStoreError:
    code = data.get("code")
    if not isinstance(code, str) or not code:
        code = "internal"
    message = data.get("message")
    if not isinstance(message, str) or not message:
        message = code
    details_raw = data.get("details")
    details: dict[str, Any] = dict(details_raw) if isinstance(details_raw, dict) else {}
    subcode_raw = details.get("subcode")
    subcode = subcode_raw if isinstance(subcode_raw, str) else None
    retryable_raw = data.get("retryable")
    retryable = retryable_raw if isinstance(retryable_raw, bool) else None
    retry_after_raw = data.get("retry_after_ms")
    retry_after = (
        retry_after_raw
        if isinstance(retry_after_raw, int) and not isinstance(retry_after_raw, bool)
        else None
    )
    cause_raw = data.get("cause")
    cause = _body_from_wire_dict(cause_raw) if isinstance(cause_raw, dict) else None
    cls = _SUBCODE_TO_CLASS.get(subcode or "", ARP_CODE_TO_CLASS.get(code, AgentStoreError))
    return cls(
        message,
        code=code,
        subcode=subcode,
        retryable=retryable,
        retry_after_ms=retry_after,
        details=details,
        cause=cause,
    )


def error_body_from_wire(error_obj: Any) -> AgentStoreError:
    """Map a JSON-RPC error object (or bare ErrorBody) to a typed error."""
    if isinstance(error_obj, AgentStoreError):
        return error_obj
    if isinstance(error_obj, dict):
        data = error_obj.get("data")
        if isinstance(data, dict):
            return _body_from_wire_dict(data)
        if "code" in error_obj:
            return _body_from_wire_dict(error_obj)
    return AgentStoreError("internal error", code="internal")


def error_from_wire(error_obj: Any) -> AgentStoreError:
    """Alias for error_body_from_wire (endpoint response mapping)."""
    return error_body_from_wire(error_obj)
