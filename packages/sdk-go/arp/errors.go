package arp

import (
	"errors"
	"fmt"

	arpspec "github.com/agentstore/sdk-go/arp-spec"
)

// ArpError is the typed wire error (03 §6.8). Discrimination is on Code
// (and Subcode), never on the Go type alone (05 App.C).
type ArpError struct {
	Code         string
	Subcode      string
	Message      string
	Retryable    bool
	RetryAfterMs int64
	Details      map[string]any
	Cause        *ArpError
}

func (e *ArpError) Error() string {
	if e == nil {
		return "<nil arp error>"
	}
	if e.Subcode != "" {
		return fmt.Sprintf("%s/%s: %s", e.Code, e.Subcode, e.Message)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// Is reports code equality so errors.Is(err, ErrToolFailed) works for any
// ArpError carrying that code (sentinels carry no subcode).
func (e *ArpError) Is(target error) bool {
	var t *ArpError
	if errors.As(target, &t) {
		return e.Code == t.Code
	}
	return false
}

func NewArpError(code, subcode, message string) *ArpError {
	return &ArpError{Code: code, Subcode: subcode, Message: message}
}

func NewError(code, message string) *ArpError {
	return &ArpError{Code: code, Message: message}
}

// Sentinels, one per ARP code in the minimal proof set.
var (
	ErrInvalidArgument  = &ArpError{Code: string(arpspec.ErrorBodyCodeInvalidArgument), Message: "invalid argument"}
	ErrPermissionDenied = &ArpError{Code: string(arpspec.ErrorBodyCodePermissionDenied), Message: "permission denied"}
	ErrBudgetExceeded   = &ArpError{Code: string(arpspec.ErrorBodyCodeBudgetExceeded), Message: "budget exceeded"}
	ErrDeadlineExceeded = &ArpError{Code: string(arpspec.ErrorBodyCodeDeadlineExceeded), Message: "deadline exceeded"}
	ErrCancelled        = &ArpError{Code: string(arpspec.ErrorBodyCodeCancelled), Message: "cancelled"}
	ErrUnavailable      = &ArpError{Code: string(arpspec.ErrorBodyCodeUnavailable), Message: "unavailable"}
	ErrToolFailed       = &ArpError{Code: string(arpspec.ErrorBodyCodeToolFailed), Message: "tool failed"}
	ErrModelFailed      = &ArpError{Code: string(arpspec.ErrorBodyCodeModelFailed), Message: "model failed"}
	ErrUnsupported      = &ArpError{Code: string(arpspec.ErrorBodyCodeUnsupported), Message: "unsupported"}
	ErrNondeterminism   = &ArpError{Code: string(arpspec.ErrorBodyCodeNondeterminismDetected), Message: "nondeterminism detected"}
	ErrProtocol         = &ArpError{Code: string(arpspec.ErrorBodyCodeProtocolError), Message: "protocol error"}
	ErrInternal         = &ArpError{Code: string(arpspec.ErrorBodyCodeInternal), Message: "internal error"}
	ErrConflict         = &ArpError{Code: string(arpspec.ErrorBodyCodeConflict), Message: "conflict"}
	ErrNotFound         = &ArpError{Code: string(arpspec.ErrorBodyCodeNotFound), Message: "not found"}
	ErrQuotaExceeded    = &ArpError{Code: string(arpspec.ErrorBodyCodeQuotaExceeded), Message: "quota exceeded"}
	ErrRateLimited      = &ArpError{Code: "rate_limited", Message: "rate limited"}
)

// WithSubcode returns a copy of e with subcode set.
func (e *ArpError) WithSubcode(subcode string) *ArpError {
	if e == nil {
		return nil
	}
	c := *e
	c.Subcode = subcode
	return &c
}

// Wrap returns a copy of e with message replaced (code/subcode preserved).
func (e *ArpError) Wrap(message string) *ArpError {
	if e == nil {
		return NewError("internal", message)
	}
	c := *e
	c.Message = message
	return &c
}

// ToWireBody renders the generated ErrorBody shape (common.go).
func (e *ArpError) ToWireBody() arpspec.ErrorBody {
	body := arpspec.ErrorBody{
		Code:         arpspec.ErrorBodyCode(e.Code),
		Message:      e.Message,
		Retryable:    e.Retryable,
		RetryAfterMs: e.RetryAfterMs,
	}
	if e.Subcode != "" {
		body.Details.Subcode = e.Subcode
	}
	if e.Cause != nil {
		c := e.Cause.ToWireBody()
		body.Cause = &c
	}
	return body
}

// WireData is the map form sent as error.data on the wire. Built as a map
// because the generated struct's non-pointer Details field would otherwise
// marshal an empty object unconditionally.
func (e *ArpError) WireData() map[string]any {
	m := map[string]any{
		"code":      e.Code,
		"message":   e.Message,
		"retryable": e.Retryable,
	}
	if e.Subcode != "" {
		m["details"] = map[string]any{"subcode": e.Subcode}
	} else if len(e.Details) > 0 {
		d := make(map[string]any, len(e.Details))
		for k, v := range e.Details {
			d[k] = v
		}
		if e.Subcode != "" {
			d["subcode"] = e.Subcode
		}
		m["details"] = d
	}
	if e.RetryAfterMs != 0 {
		m["retry_after_ms"] = e.RetryAfterMs
	}
	return m
}

// ArpErrorFromWireBody maps a parsed wire error body to *ArpError.
func ArpErrorFromWireBody(body arpspec.ErrorBody) *ArpError {
	e := &ArpError{
		Code:         string(body.Code),
		Message:      body.Message,
		Retryable:    body.Retryable,
		RetryAfterMs: body.RetryAfterMs,
	}
	if body.Details.Subcode != "" {
		e.Subcode = body.Details.Subcode
	}
	if body.Cause != nil {
		e.Cause = ArpErrorFromWireBody(*body.Cause)
	}
	return e
}

// AsArpError extracts an *ArpError from err, or nil.
func AsArpError(err error) *ArpError {
	var e *ArpError
	if errors.As(err, &e) {
		return e
	}
	return nil
}

func rpcCodeFor(code string) int64 {
	switch code {
	case string(arpspec.ErrorBodyCodeInvalidArgument):
		return -32602
	case string(arpspec.ErrorBodyCodeUnsupported):
		return -32601
	case string(arpspec.ErrorBodyCodeProtocolError):
		return -32600
	default:
		return -32000
	}
}
