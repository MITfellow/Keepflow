package agentstore

import (
	"context"
	"errors"

	"github.com/agentstore/sdk-go/arp"
	arpspec "github.com/agentstore/sdk-go/arp-spec"
)

// ArpError is the typed SDK error (05 App.C: discriminate on ARP code +
// details.subcode, never on the Go type alone). Alias of arp.ArpError.
type ArpError = arp.ArpError

// ErrorCode is the generated wire error-code type.
type ErrorCode = arpspec.ErrorBodyCode

const (
	CodeInvalidArgument  = arpspec.ErrorBodyCodeInvalidArgument
	CodePermissionDenied = arpspec.ErrorBodyCodePermissionDenied
	CodeBudgetExceeded   = arpspec.ErrorBodyCodeBudgetExceeded
	CodeDeadlineExceeded = arpspec.ErrorBodyCodeDeadlineExceeded
	CodeCancelled        = arpspec.ErrorBodyCodeCancelled
	CodeUnavailable      = arpspec.ErrorBodyCodeUnavailable
	CodeToolFailed       = arpspec.ErrorBodyCodeToolFailed
	CodeModelFailed      = arpspec.ErrorBodyCodeModelFailed
	CodeUnsupported      = arpspec.ErrorBodyCodeUnsupported
	CodeNondeterminism   = arpspec.ErrorBodyCodeNondeterminismDetected
)

// Sentinels per ARP code (errors.Is matches by code).
var (
	ErrInvalidArgument  = arp.ErrInvalidArgument
	ErrPermissionDenied = arp.ErrPermissionDenied
	ErrBudgetExceeded   = arp.ErrBudgetExceeded
	ErrDeadlineExceeded = arp.ErrDeadlineExceeded
	ErrCancelled        = arp.ErrCancelled
	ErrUnavailable      = arp.ErrUnavailable
	ErrToolFailed       = arp.ErrToolFailed
	ErrModelFailed      = arp.ErrModelFailed
	ErrUnsupported      = arp.ErrUnsupported
	ErrNondeterminism   = arp.ErrNondeterminism
	ErrProtocol         = arp.ErrProtocol
	ErrInternal         = arp.ErrInternal
	ErrConflict         = arp.ErrConflict
	ErrNotFound         = arp.ErrNotFound
	ErrQuotaExceeded    = arp.ErrQuotaExceeded
)

// NewArpError builds a typed error.
func NewArpError(code, subcode, message string) *ArpError {
	return arp.NewArpError(code, subcode, message)
}

// AsArpError extracts a *ArpError from err, or nil.
func AsArpError(err error) *ArpError { return arp.AsArpError(err) }

// runFailCodes is the closed run.fail code set (M1 schema; mirrors the TS
// RUN_FAIL_CODES list). Codes outside it roll up to "internal".
var runFailCodes = map[string]bool{
	"invalid_argument": true, "unsupported": true, "protocol_error": true, "unauthenticated": true,
	"permission_denied": true, "taint_violation": true, "not_found": true, "conflict": true,
	"precondition_failed": true, "rate_limited": true, "quota_exceeded": true,
	"payload_too_large": true, "deadline_exceeded": true, "cancelled": true,
	"heartbeat_timeout": true, "shutting_down": true, "unavailable": true, "budget_exceeded": true,
	"history_gap": true, "checkpoint_invalid": true, "internal": true,
}

// RunFailCodeFor maps a Go error to a run.fail code (minimal set): typed
// ARP codes in the closed set pass through, context errors map 1:1, and
// everything else (including tool_failed/model_failed subcodes, which are
// payload codes host-side) rolls up to "internal" per the TS SDK rule.
func RunFailCodeFor(err error) string {
	if err == nil {
		return "internal"
	}
	if errors.Is(err, context.Canceled) {
		return "cancelled"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "deadline_exceeded"
	}
	if ae := arp.AsArpError(err); ae != nil {
		if runFailCodes[ae.Code] {
			return ae.Code
		}
		return "internal"
	}
	return "internal"
}

func unsupportedError(primitive string) *ArpError {
	return &ArpError{
		Code:    "unsupported",
		Subcode: "unsupported:" + primitive,
		Message: primitive + " is not available in the Go proof SDK (M2; planned for M3+)",
	}
}
