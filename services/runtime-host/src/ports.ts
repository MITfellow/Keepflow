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
  /** Gateway-declared output labels (host lineage takes the join with input labels). */
  labels?: string[];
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

// ---------------------------------------------------------------------- memory
// SDK M4 (04 §11 rows 4-5, 03 §6.5.3, S-053..S-060). The scope (namespace +
// scope_key) is ALWAYS derived host-side from the authenticated run_context;
// ports receive the derived scope and never accept an agent-supplied one.

export const MEMORY_NAMESPACES: readonly string[] = ["run", "session", "user", "agent", "team"];

export type MemoryNamespace = "run" | "session" | "user" | "agent" | "team";

export interface MemoryScopeRef {
  tenant: TenantRef;
  namespace: MemoryNamespace;
  /** Host-derived scope identity (see coordinator derivation). Never client-supplied. */
  scopeKey: string;
}

export interface MemoryEntry {
  tenantKind: string;
  tenantId: string;
  namespace: MemoryNamespace;
  scopeKey: string;
  key: string;
  /** JSON value (JsonValue). SQL JSON null is a stored value, distinct from absent. */
  value: unknown;
  labels: string[];
  /** Discovery labels (free-form key→value; predicates: label:<k> / labels.<k>). */
  memoryLabels: Record<string, string>;
  /** CAS token: decimal string of the BIGINT version column (wire form, schema-pinned). */
  version: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryListItem {
  key: string;
  version: string;
  labels: string[];
  memoryLabels: Record<string, string>;
  namespace: MemoryNamespace;
  scopeKey: string;
  expiresAt: string | null;
  updatedAt: string;
}

/** Pinned MemoryPredicate language (messages.schema.json, OPEN-08): recursive tree. */
export interface MemoryPredicate {
  op: "eq" | "prefix" | "contains" | "and" | "or" | "not";
  field?: string;
  value?: unknown;
  args?: MemoryPredicate[];
}

export interface MemoryPutInput {
  scope: MemoryScopeRef;
  key: string;
  value: unknown;
  labels?: string[];
  /** Discovery labels (wire memory_labels); replace wholesale on put. */
  memoryLabels?: Record<string, string>;
  /** Relative TTL; expiresAt = nowMs + ttlMs. ttlMs 0 expires immediately on read. */
  ttlMs?: number;
  /** Absolute ISO expiry; wins over ttlMs when both are given. */
  expiresAtIso?: string;
  expectedVersion?: string;
  createOnly?: boolean;
  nowMs?: number;
}

export interface MemoryCasInput {
  scope: MemoryScopeRef;
  key: string;
  expectedVersion: string;
  value: unknown;
  labels?: string[];
  memoryLabels?: Record<string, string>;
  ttlMs?: number;
  expiresAtIso?: string;
  nowMs?: number;
}

export interface MemoryReadOptions {
  nowMs?: number;
}

export interface MemoryDeleteOptions {
  nowMs?: number;
  expectedVersion?: string;
}

export interface MemoryListOptions {
  prefix?: string;
  limit?: number;
  /** Exclusive cursor: last key of the previous page (key-asc order). */
  cursor?: string;
  nowMs?: number;
}

export interface MemoryQueryOptions {
  /** Absent predicate matches every live entry in scope. */
  predicate?: MemoryPredicate;
  limit?: number;
  cursor?: string;
  nowMs?: number;
}

export interface MemoryListResult {
  items: MemoryListItem[];
  nextCursor?: string;
}

export interface MemoryQueryResult {
  items: MemoryEntry[];
  nextCursor?: string;
}

/** Discriminated get so the coordinator can audit expiry (S-058) vs plain absence. */
export type MemoryGetResult =
  | { status: "found"; entry: MemoryEntry }
  | { status: "not_found" }
  | { status: "expired" };

export interface MemoryStore {
  get(scope: MemoryScopeRef, key: string, opts?: MemoryReadOptions): Promise<MemoryGetResult>;
  /** Upsert; expectedVersion/createOnly violations throw HostError(precondition_failed). */
  put(input: MemoryPutInput): Promise<MemoryEntry>;
  /** Atomic CAS; any version mismatch (incl. missing/expired) throws HostError(precondition_failed). */
  cas(input: MemoryCasInput): Promise<MemoryEntry>;
  /** True when a live entry was deleted. Absent/expired = false. Expected-version mismatch throws precondition_failed. */
  delete(scope: MemoryScopeRef, key: string, opts?: MemoryDeleteOptions): Promise<boolean>;
  /** Metadata only (no values), key-ascending, cursor-paged. Expired entries are lazily deleted and excluded. */
  list(scope: MemoryScopeRef, opts?: MemoryListOptions): Promise<MemoryListResult>;
  /** Full entries matching the predicate, deterministic key-ascending order (M5 adds ranking). */
  query(scope: MemoryScopeRef, opts?: MemoryQueryOptions): Promise<MemoryQueryResult>;
}

// ------------------------------------------------------------------- artifacts

/** Spillover reference (03 §6.10.2): exactly these three keys on the wire. */
export interface ArtifactRefValue {
  $artifact: string;
  sha256: string;
  bytes: number;
}

export interface ArtifactMeta {
  tenantKind: string;
  tenantId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  /** UNTRUSTED metadata exactly as supplied by the writer (or null). Never trusted for routing/execution. */
  contentType: string | null;
  labels: string[];
  createdAt: string;
}

export type ArtifactChunkInput = Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export interface ArtifactPutInput {
  tenant: TenantRef;
  /** Bytes, byte chunks, or an async chunk stream (hashed incrementally while buffering). */
  data: ArtifactChunkInput;
  contentType?: string | null;
  labels?: string[];
  /** Client-claimed digest; mismatch against the computed sha256 -> HostError(invalid_argument). */
  expectedSha256?: string;
  /** Host-generated (randomUUID) when absent. Existing id with different content -> precondition_failed. */
  artifactId?: string;
  /** Hard cap; exceeding it aborts the put with HostError(payload_too_large) and stores nothing. */
  maxBytes?: number;
  nowMs?: number;
}

export interface ArtifactPutResult {
  artifactId: string;
  sha256: string;
  bytes: number;
  /** True when identical content already existed for this tenant (content-addressed dedupe, 04 §11 row 5). */
  deduplicated: boolean;
  contentType: string | null;
  labels: string[];
  createdAt: string;
}

export interface ArtifactGetOptions {
  /** Byte offset into the full content (default 0). Offset >= size yields an empty slice. */
  offset?: number;
  /** Requested slice length (default: to end). Clamped to the remaining bytes. */
  length?: number;
}

export interface ArtifactGetResult {
  meta: ArtifactMeta;
  /** The requested range slice (a copy; mutating it cannot corrupt the store). */
  data: Uint8Array;
  offset: number;
  length: number;
  sha256: string;
  /** Total content size in bytes (the `bytes` wire field). */
  bytes: number;
}

export interface ArtifactListOptions {
  prefix?: string;
  limit?: number;
  /** Exclusive cursor: last artifact_id of the previous page (artifact_id-ascending). */
  cursor?: string;
}

export interface ArtifactListResult {
  items: ArtifactMeta[];
  nextCursor?: string;
}

export interface ArtifactStore {
  /** Streaming-hash put with optional client-sha256 verification and size cap. Content-addressed dedupe per tenant. */
  put(input: ArtifactPutInput): Promise<ArtifactPutResult>;
  /** Range read with full-content integrity verification; null when absent (incl. cross-tenant, no existence leak). */
  get(tenant: TenantRef, artifactId: string, opts?: ArtifactGetOptions): Promise<ArtifactGetResult | null>;
  list(tenant: TenantRef, opts?: ArtifactListOptions): Promise<ArtifactListResult>;
  delete(tenant: TenantRef, artifactId: string): Promise<boolean>;
}

// --------------------------------------------------------------------- budget ledger (SDK M5)
// PG-backed run-budget ledger (migration 0004) with an in-memory parity
// implementation. Amounts are integer minor units of the account currency
// (S-067); this is the RUN budget ledger, not real-money movement (ADR-0009
// boundary: revenue settlement hooks out via RevenueLedger, never posted here).

export interface BudgetOpenInput {
  currency: string;
  /** Account total in minor units. */
  totalMinor: number;
}

export interface BudgetReserveInput {
  reservationId: string;
  amountMinor: number;
  currency?: string;
  purpose?: string;
  stepPath?: string;
  expiresAtIso?: string | null;
}

export interface BudgetSplitResult {
  parent: BudgetSnapshot;
  child: BudgetSnapshot;
  reservationId: string;
}

export interface BudgetLedger {
  /** Idempotent account creation; returns the existing account when already open. */
  open(key: RunKey, init: BudgetOpenInput): Promise<BudgetSnapshot>;
  /** Atomic reserve: succeeds only when reserved+spent+amount <= total, else HostError(budget_exceeded). */
  reserve(key: RunKey, input: BudgetReserveInput): Promise<BudgetSnapshot>;
  /** Settle a reservation: spent += actualMinor, reserved -= full reservation amount, remainder released (S-062). */
  settle(key: RunKey, reservationId: string, actualMinor: number): Promise<BudgetSnapshot>;
  /** Release a reservation (fully, or amountMinor partially when given). */
  release(key: RunKey, reservationId: string, amountMinor?: number): Promise<BudgetSnapshot>;
  /** Escrow split: parent reserved += amount; child account created with total = amount. */
  split(parentKey: RunKey, childKey: RunKey, amountMinor: number, opts?: { reservationId?: string; stepPath?: string }): Promise<BudgetSplitResult>;
  /** Direct spend with no reservation (atomic budget check). */
  spendDirect(key: RunKey, amountMinor: number): Promise<BudgetSnapshot>;
  snapshot(key: RunKey): Promise<BudgetSnapshot | null>;
  /** Release every open reservation (continueAsNew close, 04 §15.3). */
  releaseAll(key: RunKey): Promise<BudgetSnapshot>;
  /** Reset an account to a fresh total with reserved/spent zeroed (after releaseAll). */
  resetAccount(key: RunKey, init: BudgetOpenInput): Promise<BudgetSnapshot>;
  /** Copy an account's total+spent to a successor runId with reserved zeroed (carry.budget). */
  copyAccount(fromKey: RunKey, toKey: RunKey): Promise<BudgetSnapshot>;
  close?(): Promise<void>;
}

// --------------------------------------------------------------------- children / agent.call (SDK M5)

export interface ChildRunRequest {
  tenant: TenantRef;
  parentRunId: string;
  childRunId: string;
  rootRunId: string;
  /** 1-based spawn depth of this child (root = 0). */
  depth: number;
  agentId?: string;
  agentVersion?: string;
  input: unknown;
  /** Attenuated scopes (host-computed parent ∩ requested; never widened). */
  grantedScopes: string[];
  capabilities: string[];
  budgetCapMinor: number;
  currency: string;
  triggerId?: string;
  source: "spawn_child" | "agent.call" | "trigger";
}

export interface ChildRunResult {
  status: "completed" | "failed" | "cancelled";
  output?: unknown;
  error?: ArpErrorBody;
  costMinor?: number;
  budgetSnapshot?: BudgetSnapshot;
  labels?: string[];
}

/**
 * Child-session execution port (M5). Default: UnavailableChildRunner.
 * Tests inject a runner that serves a real sdk-ts agent over a fresh
 * child coordinator + transport pair (labelled in the test file).
 */
export interface ChildAgentRunner {
  run(req: ChildRunRequest): Promise<ChildRunResult>;
}

export interface ResolvedAgent {
  agentId: string;
  exactVersion?: string;
  digest?: string;
  composable: boolean;
  inputSchema?: unknown;
  labels?: string[];
  runner: ChildAgentRunner;
}

/** agent.call resolution port (S-070). Null = not found (existence-hiding). */
export interface AgentResolver {
  resolve(agentId: string, exactVersion?: string, digest?: string): Promise<ResolvedAgent | null>;
}

/**
 * Revenue attribution hook (S-072): emitted by the host on agent.call
 * settle; finance settles later. This port never moves money — the
 * production adapter to the apps/api billing ledger is coordinator M6+
 * work (documented, never faked here). Default: in-memory recorder.
 */
export interface RevenueSplitRecord {
  payerTenant: TenantRef;
  payerRunId: string;
  targetAgentId: string;
  targetVersion?: string;
  childRunId?: string;
  basis: string;
  amountMinor: number;
  currency: string;
  at: string;
}

export interface RevenueLedger {
  recordSplit(rec: RevenueSplitRecord): Promise<void>;
}

// --------------------------------------------------------------------- triggers (SDK M5)

export type TriggerKind = "schedule" | "webhook" | "event";

export interface OverlapPolicy {
  mode: "allow" | "skip" | "queue" | "cancel_previous" | "debounce";
  /** queue mode: max pending fires held per lane (default 1). */
  maxDepth?: number;
  /** debounce mode: coalescing window in ms (tick-driven). */
  windowMs?: number;
}

export interface TriggerRecord {
  triggerId: string;
  tenantKind: string;
  tenantId: string;
  ownerRunId: string;
  kind: TriggerKind;
  cron?: string;
  timezone?: string;
  path?: string;
  /** SHA-256 hash at rest (M-3); plaintext exists only in the register response. */
  webhookToken?: string | undefined;
  eventName?: string;
  concurrencyKey?: string | undefined;
  overlapPolicy: OverlapPolicy;
  input: unknown;
  enabled: boolean;
  lastFiredAt: string | null;
  createdAt: string;
}

export interface DeadLetterRecord {
  deadLetterId: string;
  tenantKind: string;
  tenantId: string;
  triggerId: string;
  payload: unknown;
  error: { code: string; message: string };
  createdAt: string;
}

export interface TriggerStore {
  put(rec: TriggerRecord): Promise<TriggerRecord>;
  get(tenant: TenantRef, triggerId: string): Promise<TriggerRecord | null>;
  delete(tenant: TenantRef, triggerId: string): Promise<boolean>;
  findByToken(tenant: TenantRef, token: string): Promise<TriggerRecord | null>;
  listByTenant(tenant: TenantRef): Promise<TriggerRecord[]>;
  touchFired(tenant: TenantRef, triggerId: string, atIso: string): Promise<void>;
  insertDeadLetter(rec: DeadLetterRecord): Promise<DeadLetterRecord>;
  listDeadLetters(tenant: TenantRef, limit?: number): Promise<DeadLetterRecord[]>;
  close?(): Promise<void>;
}
