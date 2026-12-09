/**
 * Shared simulator types, method direction registry, error helpers, and a
 * deterministic manual clock. Direction sets are pinned against
 * schemas/messages.schema.json by the simulator tests (78 methods).
 *
 * Interpretations locked for M1 (see docs/sdk/03-protocol.md §6.14):
 * - `meta.step_path` is the R-5 string grammar ("" = root), not an array.
 * - Error `code` values follow the frozen common.schema.json ErrorBody
 *   enum; JSON-RPC integer codes follow §6.8.2.
 * - `run.fail` deny terminal uses code `permission_denied` with
 *   `details.subcode="approval_denied"` (07 §14 / 05 App.C). The schema
 *   also lists a bare `approval_denied` code; the simulator follows the
 *   subcode form and documents the discrepancy.
 */

export interface ArpMeta {
  seq: number;
  run_id: string | null;
  attempt: number | null;
  step_path: string;
  trace: { traceparent: string; tracestate?: string };
  deadline: string | null;
  idempotency_key: string | null;
  labels: string[];
}

export interface ArpErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  retry_after_ms?: number;
  details?: Record<string, unknown>;
  cause?: ArpErrorBody;
  docs_url?: string;
}

export interface ArpMessage {
  jsonrpc: "2.0";
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: ArpErrorBody };
  meta: ArpMeta;
}

/** Deterministic manual clock (injected everywhere; no wall-clock sleeps). */
export class ManualClock {
  private ms: number;

  constructor(startIsoOrMs: string | number = "2026-12-09T12:00:00.000Z") {
    this.ms = typeof startIsoOrMs === "string" ? Date.parse(startIsoOrMs) : startIsoOrMs;
    if (!Number.isFinite(this.ms)) {
      throw new TypeError(`ManualClock: invalid start ${String(startIsoOrMs)}`);
    }
  }

  nowMs(): number {
    return this.ms;
  }

  nowIso(): string {
    return new Date(this.ms).toISOString();
  }

  now(): Date {
    return new Date(this.ms);
  }

  advance(ms: number): number {
    if (!Number.isInteger(ms) || ms < 0) {
      throw new RangeError(`ManualClock.advance: ms must be a non-negative integer, got ${String(ms)}`);
    }
    this.ms += ms;
    return this.ms;
  }
}

export function rpcCodeFor(arpCode: string): number {
  switch (arpCode) {
    case "invalid_argument":
      return -32602;
    case "unsupported":
      return -32601;
    case "protocol_error":
      return -32600;
    default:
      return -32000;
  }
}

export function makeErrorBody(
  code: string,
  message: string,
  opts: { retryable?: boolean; subcode?: string; details?: Record<string, unknown>; retryAfterMs?: number } = {},
): ArpErrorBody {
  const details: Record<string, unknown> = { ...(opts.details ?? {}) };
  if (opts.subcode !== undefined) details["subcode"] = opts.subcode;
  const body: ArpErrorBody = {
    code,
    message,
    retryable: opts.retryable ?? false,
  };
  if (opts.retryAfterMs !== undefined) body.retry_after_ms = opts.retryAfterMs;
  if (Object.keys(details).length > 0) body.details = details;
  return body;
}

export function errorMessage(
  id: string,
  body: ArpErrorBody,
  meta: ArpMeta,
): ArpMessage {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: rpcCodeFor(body.code), message: body.message, data: body },
    meta,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function deepFreeze(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
}

/** All 78 arp/1 methods (schema enum; pinned by test against the schema). */
export const ALL_METHODS: readonly string[] = [
  "initialize",
  "history.read", "history.append", "checkpoint.save", "checkpoint.load",
  "step.begin", "step.update", "step.end",
  "tool.call", "tool.cancel",
  "model.generate", "model.embed", "model.rerank", "model.count_tokens",
  "approval.request", "input.request", "ui.render", "notify.user",
  "memory.get", "memory.put", "memory.cas", "memory.delete", "memory.query",
  "memory.list", "memory.export",
  "artifact.put", "artifact.get", "artifact.list", "artifact.delete",
  "timer.start", "timer.cancel", "signal.wait", "signal.send",
  "run.spawn_child", "run.await", "agent.call",
  "budget.query", "budget.reserve", "budget.release", "budget.split",
  "secret.get", "trigger.register", "trigger.unregister",
  "run.complete", "run.fail", "run.continue_as_new",
  "wait.cancel", "child.cancel", "saga.register", "patch.marker",
  "initialized", "log", "metric", "span", "event.emit", "error.report",
  "heartbeat", "status.set",
  "run.start", "run.resume", "query.invoke", "ping", "shutdown.prepare",
  "timer.fired", "signal.deliver", "approval.resolved", "input.provided",
  "child.completed", "trigger.fired", "budget.warning", "pause", "cancel",
  "wait.cancelled", "history.warning",
  "stream.chunk", "stream.end", "stream.credit", "stream.cancel",
];

export const A2H_REQUESTS: readonly string[] = [
  "history.read", "history.append", "checkpoint.save", "checkpoint.load",
  "step.begin", "step.update", "step.end",
  "tool.call", "tool.cancel",
  "model.generate", "model.embed", "model.rerank", "model.count_tokens",
  "approval.request", "input.request", "ui.render", "notify.user",
  "memory.get", "memory.put", "memory.cas", "memory.delete", "memory.query",
  "memory.list", "memory.export",
  "artifact.put", "artifact.get", "artifact.list", "artifact.delete",
  "timer.start", "timer.cancel", "signal.wait", "signal.send",
  "run.spawn_child", "run.await", "agent.call",
  "budget.query", "budget.reserve", "budget.release", "budget.split",
  "secret.get", "trigger.register", "trigger.unregister",
  "run.complete", "run.fail", "run.continue_as_new",
  "wait.cancel", "child.cancel", "saga.register", "patch.marker",
];

export const A2H_NOTIFICATIONS: readonly string[] = [
  "initialized", "log", "metric", "span", "event.emit", "error.report",
  "heartbeat", "status.set",
];

export const H2A_REQUESTS: readonly string[] = [
  "run.start", "run.resume", "query.invoke", "ping", "shutdown.prepare",
];

export const H2A_NOTIFICATIONS: readonly string[] = [
  "timer.fired", "signal.deliver", "approval.resolved", "input.provided",
  "child.completed", "trigger.fired", "budget.warning", "pause", "cancel",
  "wait.cancelled", "history.warning",
];

export const STREAM_METHODS: readonly string[] = [
  "stream.chunk", "stream.end", "stream.credit", "stream.cancel",
];

export const CAPABILITY_REGISTRY: readonly string[] = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

export const VALID_LABELS: readonly string[] = ["secret", "tainted", "pii", "trusted"];

/** Methods requiring a non-null idempotency_key (DUR/EXT per §6.5 legend). */
export const IDEMPOTENCY_REQUIRED: ReadonlySet<string> = new Set([
  "history.append", "checkpoint.save",
  "step.begin", "step.end",
  "tool.call",
  "model.generate", "model.embed", "model.rerank",
  "approval.request", "input.request", "notify.user",
  "memory.put", "memory.cas", "memory.delete", "memory.export",
  "artifact.put", "artifact.delete",
  "timer.start", "timer.cancel", "signal.wait", "signal.send",
  "run.spawn_child", "run.await", "agent.call",
  "budget.reserve", "budget.release", "budget.split",
  "trigger.register", "trigger.unregister",
  "run.complete", "run.fail", "run.continue_as_new",
  "child.cancel", "saga.register", "patch.marker",
]);

/** 21-code run.fail set (schema run.fail.params enum). */
export const RUN_FAIL_CODES: readonly string[] = [
  "invalid_argument", "unsupported", "protocol_error", "unauthenticated",
  "permission_denied", "taint_violation", "not_found", "conflict",
  "precondition_failed", "rate_limited", "quota_exceeded",
  "payload_too_large", "deadline_exceeded", "cancelled",
  "heartbeat_timeout", "shutting_down", "unavailable", "budget_exceeded",
  "history_gap", "checkpoint_invalid", "internal",
];
