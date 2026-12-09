/**
 * Runtime-host ports and shared ARP value types (SDK M2 skeleton).
 *
 * Everything platform-side lives behind these ports (02 §7 integration map):
 * history append/read, kernel policy, tool gateway, model gateway, sandbox.
 * Production adapters that need apps/api wiring live in adapters.ts; the
 * defaults there deny/unavailable by default. Nothing in this file imports
 * the arp-spec simulator — semantics are ported, not shared by reference.
 */

// ---------------------------------------------------------------------- types

export type TenantKind = "workspace" | "organization" | "local";

export interface TenantRef {
  tenantKind: TenantKind;
  tenantId: string;
}

export interface RunKey extends TenantRef {
  runId: string;
}

export interface ArpMeta {
  seq: number;
  run_id: string | null;
  attempt: number | null;
  /** R-5 wire form: string grammar, "" = root. Array form is invalid_argument. */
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

// ---------------------------------------------------------------- registries
// Ported from the M1 simulator direction registry (03 §6.5, 78 methods).

export const CAPABILITY_REGISTRY: readonly string[] = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

export const VALID_LABELS: readonly string[] = ["secret", "tainted", "pii", "trusted"];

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

/** Methods requiring a non-null idempotency_key (DUR/EXT per 03 §6.5 legend). */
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

/** Closed run.fail code set (03 §6.8.3). */
export const RUN_FAIL_CODES: readonly string[] = [
  "invalid_argument", "unsupported", "protocol_error", "unauthenticated",
  "permission_denied", "taint_violation", "not_found", "conflict",
  "precondition_failed", "rate_limited", "quota_exceeded",
  "payload_too_large", "deadline_exceeded", "cancelled",
  "heartbeat_timeout", "shutting_down", "unavailable", "budget_exceeded",
  "history_gap", "checkpoint_invalid", "internal",
];

// --------------------------------------------------------------------- errors

export class HostError extends Error {
  readonly body: ArpErrorBody;

  constructor(body: ArpErrorBody) {
    super(body.message);
    this.name = "HostError";
    this.body = body;
  }
}

/** Optimistic-concurrency failure from a HistoryStore append. */
export class HistoryConflictError extends Error {
  readonly code = "conflict" as const;
  readonly expectedLastSeq: number;
  readonly actualLastSeq: number;

  constructor(expectedLastSeq: number, actualLastSeq: number) {
    super(
      `history append conflict: expected last seq ${expectedLastSeq}, actual last seq ${actualLastSeq}`,
    );
    this.name = "HistoryConflictError";
    this.expectedLastSeq = expectedLastSeq;
    this.actualLastSeq = actualLastSeq;
  }
}

/** Typed sandbox-unavailable failure (honest M2 state for the sandbox port). */
export class SandboxUnavailableError extends Error {
  readonly code = "sandbox_unavailable" as const;
  readonly subcode = "not_configured" as const;

  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/** Failure carrier for ToolGateway implementations; the coordinator maps it to an ARP error body. */
export class ToolGatewayError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly subcode?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    opts: { retryable?: boolean; subcode?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "ToolGatewayError";
    this.code = code;
    this.retryable = opts.retryable ?? false;
    if (opts.subcode !== undefined) this.subcode = opts.subcode;
    if (opts.details !== undefined) this.details = opts.details;
  }
}

/** Failure carrier for ModelGateway implementations. */
export class ModelGatewayError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly subcode?: string;

  constructor(code: string, message: string, opts: { retryable?: boolean; subcode?: string } = {}) {
    super(message);
    this.name = "ModelGatewayError";
    this.code = code;
    this.retryable = opts.retryable ?? false;
    if (opts.subcode !== undefined) this.subcode = opts.subcode;
  }
}

// --------------------------------------------------------------------- helpers

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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
  const body: ArpErrorBody = { code, message, retryable: opts.retryable ?? false };
  if (opts.retryAfterMs !== undefined) body.retry_after_ms = opts.retryAfterMs;
  if (Object.keys(details).length > 0) body.details = details;
  return body;
}

export function errorMessage(id: string, body: ArpErrorBody, meta: ArpMeta): ArpMessage {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: rpcCodeFor(body.code), message: body.message, data: body },
    meta,
  };
}

// --------------------------------------------------------------------- history

export interface HistoryEventDraft {
  kind: string;
  step_path: string;
  payload?: unknown;
  command_fingerprint?: string;
  labels?: string[];
  recorded_at?: string;
}

export interface StoredHistoryEvent {
  /** Per-run monotonic sequence, 0-based and contiguous. */
  event_id: number;
  kind: string;
  step_path: string;
  payload?: unknown;
  command_fingerprint?: string;
  labels: string[];
  recorded_at: string;
  /** Canonical byte length of the stored event excluding this field (arp-spec canonicalBytes). */
  bytes: number;
  chain_id: string;
  segment_seq: number;
}

export interface SegmentRecord {
  tenantKind: TenantKind;
  tenantId: string;
  runId: string;
  chainId: string;
  segmentSeq: number;
  predecessorRunId: string | null;
  createdAt: string;
}

export interface HistoryAppendOptions {
  /** Optimistic concurrency: append only if the partition's last seq equals this (-1 = empty). */
  expectedLastSeq?: number;
  chainId?: string;
  segmentSeq?: number;
  nowIso?: string;
}

export interface HistoryAppendResult {
  seqs: number[];
  lastSeq: number;
}

export interface HistoryReadResult {
  events: StoredHistoryEvent[];
  hasMore: boolean;
  nextAfterSeq?: number;
  historyEventCount: number;
}

/**
 * Atomic continueAsNew segment close (04 §8.2 / 03 R-6): append the close
 * event to the predecessor segment AND register the successor segment
 * (optionally seeding its E[0] successor-header event) as one unit. A
 * PostgreSQL store runs this in a single transaction under the
 * predecessor run's advisory lock; the in-memory store performs the
 * synchronous pair. Either both effects exist or neither does.
 */
export interface SegmentCloseInput {
  closeEvent: HistoryEventDraft;
  successorRunKey: RunKey;
  successor: {
    chainId: string;
    segmentSeq: number;
    predecessorRunId: string | null;
    createdAt?: string;
  };
  /** Successor E[0] header draft; appended at seq 0 (successor partition must be empty). */
  successorHeader?: HistoryEventDraft;
  /** Optimistic concurrency on the predecessor partition (-1 = empty). */
  expectedLastSeq?: number;
  /** Segment seq recorded on the close event. */
  predecessorSegmentSeq?: number;
}

export interface SegmentCloseResult {
  closeSeq: number;
  segment: SegmentRecord;
  successorHeaderSeq?: number;
}

/**
 * Durable append-only history, partitioned by (tenant_kind, tenant_id, run_id).
 * A PostgreSQL adapter against the coordinator's history tables replaces the
 * in-memory implementation without changing this surface (02 §9 P2).
 */
export interface HistoryStore {
  append(
    runKey: RunKey,
    events: HistoryEventDraft[],
    opts?: HistoryAppendOptions,
  ): Promise<HistoryAppendResult>;
  read(runKey: RunKey, afterSeq: number, limit: number): Promise<HistoryReadResult>;
  lastSeq(runKey: RunKey): Promise<number>;
  byteTotal(runKey: RunKey): Promise<number>;
  createSegment(
    runKey: RunKey,
    input: { chainId: string; segmentSeq: number; predecessorRunId: string | null; createdAt?: string },
  ): Promise<SegmentRecord>;
  listSegments(tenant: TenantRef, chainId: string): Promise<SegmentRecord[]>;
  /** All events across a continueAsNew chain, segment order then event order. */
  readChain(tenant: TenantRef, chainId: string): Promise<StoredHistoryEvent[]>;
  /**
   * Atomic segment close (see SegmentCloseInput). OPTIONAL on the port so
   * minimal stores keep working: coordinators fall back to the sequential
   * append+createSegment pair when absent. Both shipped stores implement it.
   */
  closeSegmentAndCreateSuccessor?(
    runKey: RunKey,
    input: SegmentCloseInput,
  ): Promise<SegmentCloseResult>;
}

// --------------------------------------------------------------------- kernel

export type KernelOutcome = "allow" | "deny" | "needs_approval";
export type KernelRisk = "low" | "medium" | "high";

export interface KernelEvaluateRequest {
  tenant: TenantRef;
  runId: string;
  attempt: number;
  stepPath: string;
  scope: string;
  resourcePattern: string;
  risk: KernelRisk;
  costMinor?: number;
  /** Untrusted text for injection scanning (kernel-side). Never trusted for authz. */
  untrustedText?: string;
  toolId?: string;
  /** apps/api runs.id when the run exists in the platform DB (adapter approval creation). */
  dbRunId?: string;
}

export interface KernelDecision {
  outcome: KernelOutcome;
  code: string;
  reasons: string[];
  matchedGrantId?: string;
  approvalId?: string;
}

/** Sole policy authority port (02 §7 link 1). Implementations fail closed. */
export interface KernelPolicy {
  evaluate(req: KernelEvaluateRequest): Promise<KernelDecision>;
}

// ----------------------------------------------------------------- tool gateway

export interface ToolCallRequest {
  tenant: TenantRef;
  runId: string;
  attempt: number;
  stepPath: string;
  toolId: string;
  /** Args after coordinator-side $secret_ref substitution (server-side only). */
  args: unknown;
  idempotencyKey: string | null;
  reservationId?: string;
  scope?: string;
  resourcePattern?: string;
  risk?: KernelRisk;
  action?: string;
  agentSlug?: string;
  labels: string[];
}

export interface ToolCallResult {
  result: unknown;
  labels?: string[];
  costMinor?: number;
  provider?: string;
  usage?: Record<string, unknown>;
}

export interface ToolGateway {
  call(req: ToolCallRequest): Promise<ToolCallResult>;
}

// ---------------------------------------------------------------- model gateway

export interface ModelGenerateRequest {
  tenant: TenantRef;
  runId: string;
  attempt: number;
  stepPath: string;
  model?: string;
  /** ARP-canonical messages (never a vendor wire format, 03 §6.1.2). */
  messages?: unknown;
  prompt?: string;
  maxOutputTokens?: number;
  idempotencyKey: string | null;
  reservationId?: string;
  labels: string[];
}

export interface ModelGenerateResult {
  content: string;
  modelRef?: string;
  /** Honest labelling: e.g. "deterministic-echo" for test/dev echo gateways. */
  providerKind?: string;
  costMinor?: number;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
}

/** M2: non-streaming generate only. Streaming variants are a later milestone. */
export interface ModelGateway {
  generate(req: ModelGenerateRequest): Promise<ModelGenerateResult>;
}

// --------------------------------------------------------------------- sandbox

export interface SandboxFile {
  path: string;
  content: string;
}

export interface SandboxRunRequest {
  tenant: TenantRef;
  runId: string;
  attempt: number;
  agentId: string;
  agentVersion: string;
  entrypointPath?: string;
  files?: SandboxFile[];
  input?: unknown;
  wallSeconds?: number;
}

export interface SandboxRunResult {
  status: "completed" | "failed" | "timeout";
  stdout: string;
  stderr: string;
  outputText: string;
  durationMs: number;
  truncated: boolean;
}

/**
 * Sandbox execution port (02 §4.3). M2 ships only UnavailableSandboxRunner;
 * the WSL2 adapter over apps/api `runInWslSandbox` is coordinator/M3 work
 * behind this same port (02 §9.4 sandbox seam).
 */
export interface SandboxRunner {
  run(req: SandboxRunRequest): Promise<SandboxRunResult>;
}

// ---------------------------------------------------------------------- budget

export interface BudgetReservation {
  reservation_id: string;
  amount_minor: number;
  currency: string;
  purpose?: string;
}

export interface BudgetSnapshot {
  currency: string;
  total_minor: number;
  reserved_minor: number;
  spent_minor: number;
  reservations: BudgetReservation[];
}
