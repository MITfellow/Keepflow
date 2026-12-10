/**
 * Typed SDK errors (05 App.C freeze): one mapping from ARP wire codes
 * (03 §6.8) to AgentStoreError subclasses. Cross-language discrimination is
 * on ARP `code` + `details.subcode`, never on the exception class alone.
 */

export interface ArpErrorBodyLike {
  code: string;
  message: string;
  retryable?: boolean;
  retry_after_ms?: number;
  details?: Record<string, unknown>;
  cause?: ArpErrorBodyLike;
}

export interface AgentStoreErrorOptions {
  subcode?: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class AgentStoreError extends Error {
  readonly code: string;
  readonly subcode: string | undefined;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, message: string, opts: AgentStoreErrorOptions = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.subcode = opts.subcode ?? subcodeOf(opts.details);
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
    if (opts.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }

  /** Wire-shaped error body for run.fail / error.report reporting. */
  toWireBody(): ArpErrorBodyLike {
    const details: Record<string, unknown> = { ...(this.details ?? {}) };
    if (this.subcode !== undefined && details["subcode"] === undefined) {
      details["subcode"] = this.subcode;
    }
    const body: ArpErrorBodyLike = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (Object.keys(details).length > 0) body.details = details;
    return body;
  }
}

function subcodeOf(details: Record<string, unknown> | undefined): string | undefined {
  if (details === undefined) return undefined;
  const sub = details["subcode"];
  return typeof sub === "string" && sub !== "" ? sub : undefined;
}

export class InvalidArgumentError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("invalid_argument", message, opts);
  }
}

export class PermissionDeniedError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("permission_denied", message, opts);
  }
}

export class BudgetExceededError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("budget_exceeded", message, opts);
  }
}

export class DeadlineExceededError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("deadline_exceeded", message, opts);
  }
}

export class CancelledError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("cancelled", message, opts);
  }
}

export class UnavailableError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("unavailable", message, opts);
  }
}

export class ToolFailedError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("tool_failed", message, opts);
  }
}

export class ModelFailedError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("model_failed", message, opts);
  }
}

export class UnsupportedError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("unsupported", message, opts);
  }
}

export class QuotaExceededError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("quota_exceeded", message, opts);
  }
}

export class ProtocolError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("protocol_error", message, opts);
  }
}

/** CAS precondition failed (ARP `precondition_failed`, subcode `cas_conflict`). */
export class PreconditionFailedError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("precondition_failed", message, { subcode: "cas_conflict", ...opts });
    this.name = "PreconditionFailedError";
  }
}

/** 05 Appendix A name for the same condition (discriminate on code+subcode). */
export const MemoryCasConflictError = PreconditionFailedError;

/** Secret material attempted to flow to a non-credential sink (ADR-0014 §4). */
export class SecretExposureError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("taint_violation", message, { subcode: "secret_exposure", ...opts });
    this.name = "SecretExposureError";
  }
}

/** Structured output still invalid after bounded repair (05 §4.3). */
export class ModelOutputInvalidError extends ModelFailedError {
  readonly paths: string[];

  constructor(message: string, paths: string[], opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "model_output_invalid", ...opts });
    this.name = "ModelOutputInvalidError";
    this.paths = paths;
  }
}

/** Approval denied by the approver (M3 task; subcode `approval_denied`). */
export class ApprovalDeniedError extends PermissionDeniedError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "approval_denied", ...opts });
    this.name = "ApprovalDeniedError";
  }
}

/** Approval expired before a decision (subcode `approval_expired`). */
export class ApprovalExpiredError extends PermissionDeniedError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "approval_expired", ...opts });
    this.name = "ApprovalExpiredError";
  }
}

/** Approval wait timed out (or escalated) without a decision. */
export class ApprovalTimeoutError extends DeadlineExceededError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "approval_timeout", ...opts });
    this.name = "ApprovalTimeoutError";
  }
}

/** Structured input still invalid after the bounded re-prompt rounds. */
export class InputRejectedError extends InvalidArgumentError {
  readonly fieldErrors: Array<{ path: string; message: string }>;

  constructor(message: string, fieldErrors: Array<{ path: string; message: string }> = [], opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "input_rejected", ...opts });
    this.name = "InputRejectedError";
    this.fieldErrors = fieldErrors;
  }
}

/** Input-form wait timed out under a throw/reject `onTimeout` policy. */
export class InputTimeoutError extends DeadlineExceededError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "input_timeout", ...opts });
    this.name = "InputTimeoutError";
  }
}

/** A wait (signal/trigger/child) elapsed without a completion. */
export class WaitTimeoutError extends DeadlineExceededError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "wait_timeout", ...opts });
    this.name = "WaitTimeoutError";
  }
}

/** Scope timeoutMs elapsed; children observed cancellation. */
export class ScopeTimeoutError extends DeadlineExceededError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "scope_timeout", ...opts });
    this.name = "ScopeTimeoutError";
  }
}

/**
 * One or more saga compensations failed terminally (04 §15.4:
 * run fails with `details.subcode="saga_incomplete"`; the original
 * error remains primary when the SDK attaches this to it).
 */
export class SagaIncompleteError extends AgentStoreError {
  readonly failures: Array<{ name: string; message: string }>;

  constructor(message: string, failures: Array<{ name: string; message: string }> = [], opts: AgentStoreErrorOptions = {}) {
    super("internal", message, { subcode: "saga_incomplete", ...opts });
    this.name = "SagaIncompleteError";
    this.failures = failures;
  }
}

/** Child run failed without a typed error body (05 App.A `CHILD_FAILED` subcode). */
export class ChildAgentFailedError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("internal", message, { subcode: "child_failed", ...opts });
    this.name = "ChildAgentFailedError";
  }
}

/** Checkpoint state exceeds the configured checkpoint byte cap. */
export class CheckpointTooLargeError extends AgentStoreError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super("payload_too_large", message, { subcode: "checkpoint_too_large", ...opts });
    this.name = "CheckpointTooLargeError";
  }
}

/**
 * Internal terminal signal (not a run failure): `run.continue_as_new`
 * succeeded; the old segment must not resume orchestration. `serve`
 * intercepts this and ends the segment without run.complete/run.fail.
 */
export class ContinueAsNewSignal extends AgentStoreError {
  readonly newRunId: string;
  readonly state: unknown;

  constructor(newRunId: string, state: unknown, message = "run continued as new") {
    super("internal", message, { subcode: "continued_as_new" });
    this.name = "ContinueAsNewSignal";
    this.newRunId = newRunId;
    this.state = state;
  }
}

/** Alias kept for callers that phrase continueAsNew as an error type. */
export const ContinueAsNewError = ContinueAsNewSignal;

/** Replay fingerprint mismatch (04 §3.5). */
export class NondeterminismError extends AgentStoreError {
  readonly expected: string;
  readonly actual: string;
  readonly stepPath: string;
  readonly historyIndex: number;

  constructor(args: {
    expected: string;
    actual: string;
    stepPath: string;
    historyIndex: number;
    message?: string;
  }) {
    super(
      "nondeterminism_detected",
      args.message ??
        `replay mismatch at step_path "${args.stepPath}" (history index ${args.historyIndex}): expected ${args.expected}, actual ${args.actual}`,
      { subcode: "replay_mismatch" },
    );
    this.name = "NondeterminismError";
    this.expected = args.expected;
    this.actual = args.actual;
    this.stepPath = args.stepPath;
    this.historyIndex = args.historyIndex;
  }
}

const WIRE_CLASS_TABLE: Readonly<
  Record<string, new (message: string, opts?: AgentStoreErrorOptions) => AgentStoreError>
> = {
  invalid_argument: InvalidArgumentError,
  permission_denied: PermissionDeniedError,
  budget_exceeded: BudgetExceededError,
  deadline_exceeded: DeadlineExceededError,
  cancelled: CancelledError,
  unavailable: UnavailableError,
  tool_failed: ToolFailedError,
  model_failed: ModelFailedError,
  unsupported: UnsupportedError,
  quota_exceeded: QuotaExceededError,
  protocol_error: ProtocolError,
  precondition_failed: PreconditionFailedError,
};

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Map a wire error body to the typed SDK error for its ARP code. */
export function agentErrorFromWire(body: ArpErrorBodyLike): AgentStoreError {
  const opts: AgentStoreErrorOptions = { retryable: body.retryable ?? false };
  if (body.details !== undefined) opts.details = body.details;
  const subcode = subcodeOf(body.details);
  if (subcode !== undefined) opts.subcode = subcode;
  if (body.code === "nondeterminism_detected") {
    const d: Record<string, unknown> = body.details ?? {};
    return new NondeterminismError({
      expected: typeof d["expected"] === "string" ? d["expected"] : "unknown",
      actual: typeof d["actual"] === "string" ? d["actual"] : "unknown",
      stepPath: typeof d["step_path"] === "string" ? d["step_path"] : "",
      historyIndex: typeof d["history_index"] === "number" ? d["history_index"] : -1,
      message: body.message,
    });
  }
  // M3 subcode-carrying classes: class survives a replay round-trip
  // (recorded errors replay through agentErrorFromWire).
  if (body.code === "permission_denied" && subcode === "approval_denied") {
    return new ApprovalDeniedError(body.message, opts);
  }
  if (body.code === "permission_denied" && subcode === "approval_expired") {
    return new ApprovalExpiredError(body.message, opts);
  }
  if (body.code === "deadline_exceeded" && (subcode === "approval_timeout" || subcode === "approval_escalated")) {
    return new ApprovalTimeoutError(body.message, opts);
  }
  if (body.code === "invalid_argument" && subcode === "input_rejected") {
    const raw = body.details?.["field_errors"];
    const fieldErrors = Array.isArray(raw)
      ? raw.filter(isRecordLike).map((e) => ({
          path: typeof e["path"] === "string" ? e["path"] : "",
          message: typeof e["message"] === "string" ? e["message"] : "invalid input",
        }))
      : [];
    return new InputRejectedError(body.message, fieldErrors, opts);
  }
  if (body.code === "deadline_exceeded" && (subcode === "input_timeout" || subcode === "input_escalated")) {
    return new InputTimeoutError(body.message, opts);
  }
  if (body.code === "deadline_exceeded" && subcode === "wait_timeout") {
    return new WaitTimeoutError(body.message, opts);
  }
  if (body.code === "deadline_exceeded" && subcode === "scope_timeout") {
    return new ScopeTimeoutError(body.message, opts);
  }
  if (body.code === "internal" && subcode === "saga_incomplete") {
    const raw = body.details?.["failures"];
    const failures = Array.isArray(raw)
      ? raw.filter(isRecordLike).map((e) => ({
          name: typeof e["name"] === "string" ? e["name"] : "unknown",
          message: typeof e["message"] === "string" ? e["message"] : "compensation failed",
        }))
      : [];
    return new SagaIncompleteError(body.message, failures, opts);
  }
  if (body.code === "payload_too_large" && subcode === "checkpoint_too_large") {
    return new CheckpointTooLargeError(body.message, opts);
  }
  if (subcode === "child_failed") {
    return new ChildAgentFailedError(body.message, opts);
  }
  if (body.code === "taint_violation" && subcode === "secret_exposure") {
    return new SecretExposureError(body.message, opts);
  }
  const Ctor = WIRE_CLASS_TABLE[body.code];
  if (Ctor !== undefined) return new Ctor(body.message, opts);
  // Unknown peer code: preserved verbatim with the generic type (03 §6.3.4(5)).
  return new AgentStoreError(body.code, body.message, opts);
}

/** The closed 21-code run.fail set (M1 schema); used to map terminal reports. */
export const RUN_FAIL_CODES: readonly string[] = [
  "invalid_argument", "unsupported", "protocol_error", "unauthenticated",
  "permission_denied", "taint_violation", "not_found", "conflict",
  "precondition_failed", "rate_limited", "quota_exceeded",
  "payload_too_large", "deadline_exceeded", "cancelled",
  "heartbeat_timeout", "shutting_down", "unavailable", "budget_exceeded",
  "history_gap", "checkpoint_invalid", "internal",
];

export function runFailCodeFor(err: AgentStoreError): string {
  return RUN_FAIL_CODES.includes(err.code) ? err.code : "internal";
}
