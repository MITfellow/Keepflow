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

/** Structured output still invalid after bounded repair (05 §4.3). */
export class ModelOutputInvalidError extends ModelFailedError {
  readonly paths: string[];

  constructor(message: string, paths: string[], opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "model_output_invalid", ...opts });
    this.name = "ModelOutputInvalidError";
    this.paths = paths;
  }
}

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
};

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
