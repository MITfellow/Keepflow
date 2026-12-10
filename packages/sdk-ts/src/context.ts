/**
 * Layer 1 agent context (05 App.C freeze + M3 durable primitives):
 * input/meta/abortSignal, deterministic now/random/uuid, step with replay
 * memoization, tools.call, model.generate/object (bounded repair),
 * status.set/log, query.register, durable timers (`sleep`/`sleepUntil`),
 * waits (`waitFor` source races, typed signals), approvals, structured
 * input forms, sagas, structured concurrency (`parallel`/`all`/`any`/
 * `race`/`scope`/`shield`), budgets, `continueAsNew`, `patched()` and
 * checkpoint mode. M4 adds wire-backed memory, artifacts, context
 * budgeting/compaction, S-UI builders/render, notify, and secret handles
 * (execution of secrets stays gateway-side). M5 adds wire-backed child
 * agents (`spawnChild`/`callAgent`), trigger registration, taint-label
 * propagation on every wire send path, raw-bytes artifact digests for
 * `$bytes_base64` forms (coordinator rule), and per-branch budget splits
 * in `parallel`. Metrics remain an honest `unsupported` stub — never faked.
 *
 * Replay model (04 §2.1/§3.4, 03 R-1/R-4): the host is the sole appender
 * of completion events. Live, the SDK records each completed command by
 * appending a `command.scheduled` history event carrying
 * {type, step_path, fingerprint, ordinal, result|error} (the host stores
 * it verbatim; only kind=command.scheduled is agent-appendable). On
 * replay (`run.resume` / redispatch with history), commands match the
 * recorded subsequence by fingerprint in order; a matched step returns
 * its recorded value WITHOUT executing the activity function. A
 * fingerprint mismatch throws NondeterminismError (04 §3.5).
 *
 * Pending waits (03 R-2): wire requests such as `timer.start`,
 * `signal.wait`, `approval.request` and `input.request` ACK with a
 * pending id; completion arrives as a Host→Agent notification. The SDK
 * registry in `handleNotification` suspends the orchestration promise
 * on the matching notification. Race groups share one `group_id`; the
 * host auto-cancels losers and the SDK also sends `wait.cancel` (and
 * `timer.cancel` for timer losers) for losers it still holds.
 *
 * Checkpoint mode (04 §2.2, documented divergence): when the effective
 * execution mode is `checkpoint`, per-step outcome memoization is
 * disabled (steps re-execute between checkpoints), EXT idempotency keys
 * are derived fresh per context instance/attempt (03 R-4), and
 * `ctx.checkpoint(state)` persists explicit boundaries instead.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { canonicalBytes, canonicalize, createDetRandom, fingerprintCommand, sha256Hex, type DetRandom } from "@agentstore/arp-spec";
import {
  AgentStoreError,
  ApprovalDeniedError,
  ApprovalExpiredError,
  ApprovalTimeoutError,
  BudgetExceededError,
  CancelledError,
  CheckpointTooLargeError,
  ChildAgentFailedError,
  ContinueAsNewSignal,
  InputRejectedError,
  InputTimeoutError,
  InvalidArgumentError,
  ModelFailedError,
  ModelOutputInvalidError,
  NondeterminismError,
  PermissionDeniedError,
  PreconditionFailedError,
  SagaIncompleteError,
  SecretExposureError,
  ScopeTimeoutError,
  ToolFailedError,
  UnsupportedError,
  WaitTimeoutError,
  agentErrorFromWire,
  type ArpErrorBodyLike,
} from "./errors.js";
import { VALID_LABELS, type ArpMessageOut, type ArpSession } from "./client.js";
import { assertNoSecret, brandValue, hasSecretBrandedData, isSecretHandle, SecretHandle, transformSecretHandles, valueLabels } from "./brands.js";
import { zodToJsonSchema } from "./zod-schema.js";
import {
  ALL_COMPONENT_FIELDS,
  COMPONENT_FIELDS,
  actionRow as uiActionRow,
  approvalCard as uiApprovalCard,
  artifactPreview as uiArtifactPreview,
  assertUiComponentShape,
  callout as uiCallout,
  chart as uiChart,
  citationList as uiCitationList,
  codeBlock as uiCodeBlock,
  codeDiff as uiCodeDiff,
  costSummary as uiCostSummary,
  dataTable as uiDataTable,
  inlineForm as uiInlineForm,
  keyValueList as uiKeyValueList,
  markdown as uiMarkdown,
  metricCard as uiMetricCard,
  progressBar as uiProgressBar,
  statusBadge as uiStatusBadge,
  stepTimeline as uiStepTimeline,
  type ArtifactPreviewInput,
  type CitationInput,
  type UiComponent,
  type UiScalar,
} from "./ui.js";

export { SecretHandle };

/** Minimal structural schema interface (Zod schemas satisfy it). */
export interface SchemaLike<I> {
  safeParse(data: unknown): { success: true; data: I } | { success: false; error: { issues: Array<{ path: Array<PropertyKey>; message: string }> } };
}

export type ModelTier = "fast" | "balanced" | "reasoning" | "fast-small" | "deep-reasoning";

/** App.C canonical tier mapping (aliases accepted at the SDK edge). */
export function canonicalTier(tier: ModelTier): string {
  switch (tier) {
    case "fast":
      return "fast-small";
    case "reasoning":
      return "deep-reasoning";
    default:
      return tier;
  }
}

export type ToolIdempotency = "idempotent" | "idempotent_with_key" | "non_idempotent";

export interface ToolRef<I, O> {
  readonly name: string;
  readonly input: SchemaLike<I>;
  readonly output: SchemaLike<O>;
  readonly idempotency: ToolIdempotency;
}

/** Bind a catalog tool by name with typed I/O (05 P-10). */
export function defineToolRef<I, O>(def: {
  name: string;
  input: SchemaLike<I>;
  output: SchemaLike<O>;
  idempotency: ToolIdempotency;
}): ToolRef<I, O> {
  if (def.name.trim() === "") {
    throw new InvalidArgumentError("defineToolRef requires a non-empty name");
  }
  return Object.freeze({ name: def.name, input: def.input, output: def.output, idempotency: def.idempotency });
}

export interface RunMetaLike {
  readonly runId: string;
  readonly agentId: string;
  readonly agentVersion: string;
  readonly source: string;
  readonly attempt: number;
  readonly chainId: string;
  readonly segmentSeq: number;
  readonly executionMode: string;
  readonly grantedScopes: readonly string[];
  /** Readable snapshot; `abortSignal` is the reactive form. */
  readonly cancelRequested: boolean;
}

export interface StepOptions {
  timeoutMs?: number;
  /** M2 honors maxAttempts only; retry delays land with durable timers (M3). */
  retry?: {
    maxAttempts?: number;
    initialIntervalMs?: number;
    maxIntervalMs?: number;
    backoffMultiplier?: number;
    jitter?: boolean;
    nonRetryableErrors?: string[];
    backoffMs?: number;
  };
  idempotentWithKey?: string;
}

export interface StepContext {
  readonly stepPath: string;
  readonly tools: { call<I, O>(ref: ToolRef<I, O>, input: I, opts?: ToolCallOptions): Promise<O> };
  readonly model: ModelLike;
}

export interface ToolCallOptions {
  idempotencyKey?: string;
  timeoutMs?: number;
}

export interface ModelMessageLike {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<{ type: "text" | "image_url"; text?: string; url?: string }>;
}

export interface UsageLike {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  [key: string]: unknown;
}

export interface ModelLike {
  /** `useContext: true` sends the current `ctx.context.messages()` window when no explicit messages/prompt are given (M4 integration point). */
  generate(args: { tier: ModelTier; prompt?: string; messages?: ModelMessageLike[]; timeoutMs?: number; useContext?: boolean }): Promise<{ text: string; usage?: UsageLike }>;
  object<O>(args: {
    tier: ModelTier;
    schema: SchemaLike<O>;
    prompt?: string;
    messages?: ModelMessageLike[];
    maxRepairAttempts?: number;
    timeoutMs?: number;
    useContext?: boolean;
  }): Promise<O>;
  stream(args: { tier: ModelTier; prompt?: string; messages?: ModelMessageLike[] }): AsyncIterable<unknown>;
  embed(args: { tier: ModelTier; input: string[] }): Promise<never>;
  rerank(args: { tier: ModelTier; query: string; documents: string[] }): Promise<never>;
  /** Recorded `model.count_tokens` wire call (P-16); returns the host token count. */
  countTokens(args: { tier: ModelTier; text?: string; messages?: ModelMessageLike[]; timeoutMs?: number }): Promise<number>;
}

export interface HistoryUsage {
  events: number;
  bytes: number;
  maxEvents: number;
  maxBytes: number;
  fraction: number;
}

type QueryHandler = (snapshot: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>;

/** A typed signal declaration (05 §5.3; `defineSignal(name, schema)` also accepts `{name, payload}`). */
export interface SignalRef<P = unknown> {
  readonly name: string;
  readonly payload?: SchemaLike<P>;
  readonly schema?: SchemaLike<P>;
}

/** Declare a durable signal type with a payload schema validated on delivery. */
export function defineSignal<P>(
  nameOrDef: string | { name: string; payload?: SchemaLike<P>; schema?: SchemaLike<P> },
  maybeSchema?: SchemaLike<P>,
): SignalRef<P> {
  if (typeof nameOrDef === "string") {
    if (nameOrDef.trim() === "" || maybeSchema === undefined) {
      throw new InvalidArgumentError("defineSignal(name, schema) requires a non-empty name and a schema");
    }
    return Object.freeze({ name: nameOrDef, payload: maybeSchema, schema: maybeSchema });
  }
  const schema = nameOrDef.payload ?? nameOrDef.schema;
  if (nameOrDef.name.trim() === "" || schema === undefined) {
    throw new InvalidArgumentError("defineSignal({name, payload}) requires a non-empty name and a payload schema");
  }
  return Object.freeze({ name: nameOrDef.name, payload: schema, schema });
}

export type ApprovalActionKind = "approve" | "deny" | "edit";

export interface ApprovalActionDef {
  id: string;
  label: string;
  kind: ApprovalActionKind;
  /** Zod schema for the edited value when `kind === "edit"` (sent as JSON Schema `edit_schema`). */
  editSchema?: SchemaLike<unknown>;
}

/** `reject`/`throw` throw ApprovalTimeoutError; `deny`/`return_timeout`/`return` resolve a timed_out sentinel; `escalate` throws with subcode approval_escalated. */
export type TimeoutPolicy = "reject" | "throw" | "deny" | "return_timeout" | "return" | "escalate";

export interface ApprovalRequestOptions {
  key?: string;
  title: string;
  description?: string;
  note?: string;
  prompt?: string;
  risk?: "low" | "medium" | "high";
  riskSummary?: string;
  affectedResources?: string[];
  scopes?: string[];
  preview: string;
  actions?: ApprovalActionDef[];
  timeoutMs?: number;
  /** Alias for timeoutMs (05 §5.1 spelling). */
  timeout?: number;
  onTimeout?: TimeoutPolicy;
  /** M3 default is `throw` (ApprovalDeniedError); `return` resolves `{decision:"denied"}` as data (05 §5.1). */
  onDenied?: "throw" | "return";
  approvalId?: string;
}

export interface ApprovalResult {
  decision: "approved" | "denied" | "edited" | "timed_out" | "escalated";
  approvalId?: string;
  actionId?: string;
  editedInput?: unknown;
  decidedBy?: string;
  decidedAtMs?: number;
  reason?: string;
}

export interface InputRequestOptions<T = unknown> {
  key?: string;
  title: string;
  description?: string;
  prompt?: string;
  /** Zod form schema; converted to JSON Schema on the wire and enforced SDK-side before resolving. */
  form: SchemaLike<T>;
  timeoutMs?: number;
  timeout?: number;
  onTimeout?: TimeoutPolicy;
  /** Re-prompt rounds after a host `input.rejected` (or SDK-side validation failure). Default 3. */
  maxValidationRounds?: number;
}

/** Dual-purpose `ctx.input` accessor (05 App.C): run input fields plus `request`. */
export interface InputRequestNamespace {
  request<T>(opts: InputRequestOptions<T>): Promise<T>;
}

/** A child handle usable as a wait source (produced by spawnChild in M5; ids/handles also accepted). */
export interface ChildHandleLike {
  readonly childRunId: string;
  readonly child_run_id?: string;
  readonly runId?: string;
}

export type WaitSource =
  | SignalRef<unknown>
  | { kind: "signal"; name: string; ref?: SignalRef<unknown> }
  | { kind: "approval"; approvalId?: string; id?: string; request?: ApprovalRequestOptions }
  | { kind: "input"; inputId?: string; id?: string; request?: InputRequestOptions<unknown> }
  | { kind: "child"; childRunId?: string; id?: string; handle?: ChildHandleLike | string }
  | { kind: "timeout"; ms: number }
  | { kind: "timer"; ms: number }
  | { kind: "trigger"; triggerId?: string; id?: string }
  | { signal: string | SignalRef<unknown> }
  | { approval: string | ApprovalRequestOptions }
  | { input: string | InputRequestOptions<unknown> }
  | { child: string | ChildHandleLike }
  | { timeout: number | { ms: number } }
  | { trigger: string };

export interface WaitResult {
  source_kind: "signal" | "approval" | "input" | "child" | "timeout" | "trigger";
  source_id: string;
  value: unknown;
}

export interface SleepOptions {
  /** At/below this the worker stays `running` (local await); above it the host parks the worker. Default 5000 (04 §5.2). */
  fastWaitThresholdMs?: number;
}

export interface BudgetSnapshotLike {
  currency: string;
  totalMinor: number;
  reservedMinor: number;
  spentMinor: number;
  remainingMinor: number;
  reservations: Array<{ reservationId: string; amountMinor: number; currency: string; purpose?: string }>;
  raw: Record<string, unknown>;
}

export interface BudgetReservation {
  readonly reservationId: string;
  readonly amountMinor: number;
  readonly label: string;
  settledMinor?: number;
  release(amountMinor?: number): Promise<BudgetSnapshotLike>;
}

export type BudgetWarningCallback = (snapshot: BudgetSnapshotLike, threshold?: unknown) => void;

export interface BudgetLike {
  reserve(amountMinor: number, label?: string): Promise<BudgetReservation>;
  reserve(opts: { amountMinor: number; label?: string; purpose?: string; currency?: string }): Promise<BudgetReservation>;
  release(reservation: string | BudgetReservation, amountMinor?: number): Promise<BudgetSnapshotLike>;
  query(): Promise<BudgetSnapshotLike>;
  split(opts: { amountMinor: number; recipient?: string; childRunId?: string; currency?: string }): Promise<{ transferId: string; amountMinor: number; recipient?: string; snapshot: BudgetSnapshotLike }>;
  split(amountMinor: number, recipient: string): Promise<{ transferId: string; amountMinor: number; recipient?: string; snapshot: BudgetSnapshotLike }>;
  readonly remaining: Promise<number>;
  onWarning(cb: BudgetWarningCallback): () => void;
}

// ------------------------------------------------------------ M5: children + triggers

/** Exact pinned agent reference (05 App.C freeze; wire `AgentRef`/`ChildPin` shape). */
export interface AgentRef {
  readonly agent_id: string;
  readonly agent_version: string;
  readonly content_digest: string;
}

/** CamelCase spelling accepted at the SDK edge, normalized to {@link AgentRef}. */
export interface AgentRefCamel {
  readonly agentId: string;
  readonly agentVersion?: string;
  readonly contentDigest?: string;
}

/**
 * Selector form for `callAgent`: resolves through a declared manifest pin
 * (`children[]`) — App.C froze ranges at publish/codegen time, so at runtime
 * the selector must match a declared pin or it throws `unpinned_agent_ref`.
 */
export interface AgentSelector {
  readonly agentId?: string;
  readonly agent_id?: string;
  readonly versionRange?: string;
  readonly version_range?: string;
  readonly agentVersion?: string;
  readonly agent_version?: string;
  readonly contentDigest?: string;
  readonly content_digest?: string;
}

export type AgentRefInput = AgentRef | AgentRefCamel | AgentSelector;

export interface ChildCallOptions<O = unknown> {
  /** Escrow cap in integer minor units (wire `budget_cap_minor`, host-escrowed atomically per 03 R-11). */
  budget?: number | { amountMinor: number; currency?: string };
  /** Alias of `budget` amount. */
  budgetMinor?: number;
  /** Alias of `budget` amount. */
  budgetCapMinor?: number;
  /** Requested attenuation scopes. The host intersects with the parent grant (06 §4) — never widens. */
  scopes?: readonly string[];
  /** Host-side child/wait timeout in ms (wire `timeout_ms`); also the RPC deadline for fused `agent.call`. */
  timeoutMs?: number;
  /** Alias of `timeoutMs`. */
  timeout?: number;
  /** Declared child output schema; validates and types the awaited output. Absent = `unknown` output. */
  outputSchema?: SchemaLike<O>;
  /** Alias of `outputSchema` (accepted at runtime). */
  output?: SchemaLike<O>;
}

export type SpawnChildOptions<O = unknown> = ChildCallOptions<O>;
export type CallAgentOptions<O = unknown> = ChildCallOptions<O>;

export interface ChildAwaitOptions {
  /** SDK-side wait timeout (raced `timeout` source); host child timeout is the spawn `timeoutMs`. */
  timeoutMs?: number;
}

/** Handle to a spawned child run (05 §2.15 shape plus `runId`/`agentRef`). */
export interface ChildHandle<O = unknown> extends ChildHandleLike {
  readonly childRunId: string;
  readonly child_run_id: string;
  readonly runId: string;
  readonly agentRef: AgentRef;
  /** Await via `run.await` (existing waitFor child-source integration). */
  await(opts?: ChildAwaitOptions): Promise<O>;
  /** Alias of `await()` (05 EX-27 spelling). */
  result(opts?: ChildAwaitOptions): Promise<O>;
  /** Request child cancellation (`child.cancel` wire). Resolves the granted flag. */
  cancel(reason?: string): Promise<boolean>;
}

export type TriggerSpecInput =
  | { kind: "schedule"; cron: string; timezone?: string }
  | { kind: "webhook"; path: string; url?: string }
  | { kind: "event"; name: string; filter?: Record<string, unknown> };

export interface TriggerOverlapPolicyObject {
  /** Host overlap mode name (runtime-host: allow|skip|queue|cancel_previous|debounce). */
  mode: string;
  maxDepth?: number;
  windowMs?: number;
  [key: string]: unknown;
}

export interface TriggerRegisterOptions {
  /** Passthrough routing key sent as wire `concurrency_key` (host-enforced). */
  concurrencyKey?: string;
  /**
   * Passthrough overlap policy (host-enforced): a mode string (sent as
   * `overlap_policy:{mode}` + flat `overlap_mode`) or a policy object passed
   * through verbatim as wire `overlap_policy`.
   */
  overlapPolicy?: string | TriggerOverlapPolicyObject;
}

/** A `trigger.fired` delivery to this run (host-spawned per-trigger runs use `ctx.meta`/`ctx.input` instead). */
export interface TriggerFiredEvent {
  triggerId: string;
  eventId?: string;
  firedAt?: string;
  payload: unknown;
}

export type TriggerHandler = (event: TriggerFiredEvent) => Promise<void> | void;

export interface TriggerRegisterResult {
  readonly triggerId: string;
  unregister(): Promise<boolean>;
}

/** Dual-purpose `ctx.trigger` (05 App.C style, like `signal`/`approval`): wait-source builder + `register`. */
export interface TriggerNamespace {
  (id: string): { kind: "trigger"; triggerId: string };
  register(spec: TriggerSpecInput, handler?: TriggerHandler, opts?: TriggerRegisterOptions): Promise<TriggerRegisterResult>;
  register(spec: TriggerSpecInput, opts?: TriggerRegisterOptions): Promise<TriggerRegisterResult>;
}

// ------------------------------------------------------------ M4: memory

export type MemoryNamespace = "run" | "session" | "user" | "agent" | "team";

/**
 * Discovery labels (Record, 05 §2.7) or security labels (string[], ARP
 * Labels enum). String entries that are valid security labels go to wire
 * `labels` + meta; other strings become discovery tags. `trusted` is
 * never agent-sent (host lineage is authoritative, ADR-0015).
 */
export type MemoryLabelsInput = Record<string, string> | readonly string[];

export interface MemoryPutOptions {
  ttlMs?: number;
  labels?: MemoryLabelsInput;
  tags?: readonly string[] | Record<string, string>;
  namespace?: MemoryNamespace;
  expectedVersion?: string;
  createOnly?: boolean;
}

export interface MemoryCasOptions {
  ttlMs?: number;
  labels?: MemoryLabelsInput;
  tags?: readonly string[] | Record<string, string>;
  namespace?: MemoryNamespace;
}

export interface MemoryGetOptions { namespace?: MemoryNamespace }
export interface MemoryDeleteOptions { namespace?: MemoryNamespace; expectedVersion?: string }
export interface MemoryExportOptions { namespace?: MemoryNamespace; format?: string; cursor?: string }
export interface MemoryListOptions {
  namespace?: MemoryNamespace;
  prefix?: string;
  limit?: number;
  cursor?: string;
}

export interface MemoryQueryOptions {
  namespace?: MemoryNamespace;
  prefix?: string;
  contains?: string;
  labels?: MemoryLabelsInput;
  limit?: number;
  cursor?: string;
}

export interface MemoryGetResult<T = unknown> {
  value: T;
  version: string;
  /** Alias of `version` (05 §2.7 etag spelling). */
  etag: string;
  key: string;
  namespace: MemoryNamespace;
  labels: string[];
  /** Stable provenance id (S-057): `memory:<namespace>/<key>`. */
  source: string;
}

export interface MemoryPutResult {
  key: string;
  namespace: MemoryNamespace;
  version: string;
  etag: string;
  labels: string[];
}

export interface MemoryListEntry {
  key: string;
  version: string;
  etag: string;
  namespace: MemoryNamespace;
  labels: string[];
  source: string;
}

export interface MemoryListResult {
  entries: MemoryListEntry[];
  /** Alias of `entries` (wire `items` spelling). */
  items: MemoryListEntry[];
  nextCursor?: string;
}

export interface MemoryQueryHit {
  key: string;
  value: unknown;
  version: string;
  etag: string;
  labels: string[];
  namespace: MemoryNamespace;
  /** Stable provenance id (S-057): `memory:<namespace>/<key>`. */
  source: string;
  score: number;
}

export interface MemoryQueryResult {
  hits: MemoryQueryHit[];
  /** Alias of `hits`. */
  entries: MemoryQueryHit[];
  /** Alias of `hits` (wire `items` spelling). */
  items: MemoryQueryHit[];
  nextCursor?: string;
}

export interface MemoryExportResult {
  exportId: string;
  /** User-namespace snapshot bundle (spilled artifact ref when the host provides one). */
  artifactRef?: ArtifactRef;
  artifact?: ArtifactRef;
}

export interface MemoryNamespaceHandle {
  get<T = unknown>(key: string, opts?: Omit<MemoryGetOptions, "namespace">): Promise<MemoryGetResult<T> | undefined>;
  put(key: string, value: unknown, opts?: Omit<MemoryPutOptions, "namespace">): Promise<MemoryPutResult>;
  /** Returns the new version string. Conflict throws PreconditionFailedError (subcode cas_conflict). */
  cas(key: string, expectedVersion: string, value: unknown, opts?: Omit<MemoryCasOptions, "namespace">): Promise<string>;
  delete(key: string, opts?: Omit<MemoryDeleteOptions, "namespace">): Promise<boolean>;
  list(opts?: Omit<MemoryListOptions, "namespace">): Promise<MemoryListResult>;
  query(opts?: Omit<MemoryQueryOptions, "namespace">): Promise<MemoryQueryResult>;
  export(opts?: { format?: string; cursor?: string }): Promise<MemoryExportResult>;
}

export interface MemoryLike {
  /** Flat form: namespace via opts (default `run`; `export` defaults to `user`). */
  get<T = unknown>(key: string, opts?: MemoryGetOptions): Promise<MemoryGetResult<T> | undefined>;
  put(key: string, value: unknown, opts?: MemoryPutOptions): Promise<MemoryPutResult>;
  cas(key: string, expectedVersion: string, value: unknown, opts?: MemoryCasOptions): Promise<string>;
  delete(key: string, opts?: MemoryDeleteOptions): Promise<boolean>;
  list(opts?: MemoryListOptions): Promise<MemoryListResult>;
  query(opts?: MemoryQueryOptions): Promise<MemoryQueryResult>;
  export(opts?: MemoryExportOptions): Promise<MemoryExportResult>;
  readonly run: MemoryNamespaceHandle;
  readonly session: MemoryNamespaceHandle;
  readonly user: MemoryNamespaceHandle;
  readonly agent: MemoryNamespaceHandle;
  readonly team: MemoryNamespaceHandle;
}

// ------------------------------------------------------------ M4: artifacts

/** Spillover artifact reference (common.schema ArtifactRef: exactly these keys). */
export interface ArtifactRef {
  $artifact: string;
  sha256: string;
  bytes: number;
}

export type ArtifactRefInput =
  | string
  | ArtifactRef
  | { $artifact: string; sha256?: string; bytes?: number }
  | { artifact_id: string; sha256?: string; bytes?: number }
  | { artifactId: string; sha256?: string; bytes?: number }
  | { id: string; sha256?: string; sizeBytes?: number };

export interface ArtifactsPutOptions {
  contentType?: string;
  /** Alias of contentType (wire `media_type`). */
  mediaType?: string;
  /** Expected SHA-256 of the raw bytes (validated SDK-side before send). */
  sha256?: string;
  filename?: string;
  labels?: MemoryLabelsInput;
}

export interface ArtifactRangeOptions {
  offset?: number;
  length?: number;
  range?: { offset: number; length: number } | { start: number; endExclusive?: number };
}

export interface ArtifactListItem extends ArtifactRef {
  mediaType?: string;
  createdAt?: string;
}

export interface ArtifactListResult {
  items: ArtifactListItem[];
  refs: ArtifactListItem[];
  nextCursor?: string;
}

export interface ArtifactsLike {
  put(data: Uint8Array | string | AsyncIterable<Uint8Array>, opts?: ArtifactsPutOptions): Promise<ArtifactRef>;
  /** Decoded bytes (see decode rules in context.ts), optionally ranged. */
  get(ref: ArtifactRefInput, opts?: ArtifactRangeOptions): Promise<Uint8Array>;
  getRange(ref: ArtifactRefInput, range: { offset: number; length: number } | { start: number; endExclusive: number }): Promise<Uint8Array>;
  /** Client-side chunked iteration over `get()` (host streaming-get is not in the schema). */
  getStream(ref: ArtifactRefInput, opts?: ArtifactRangeOptions): AsyncIterable<Uint8Array>;
  /** Raw JsonValue content (envelopes unwrapped to bytes; spillover JSON returned as-is). */
  materialize(ref: ArtifactRefInput): Promise<unknown>;
  /** Deep-walk a value replacing `$artifact` objects with their materialized content. */
  materializeValue(value: unknown): Promise<unknown>;
  list(opts?: { prefix?: string; limit?: number; cursor?: string }): Promise<ArtifactListResult>;
  delete(ref: ArtifactRefInput): Promise<boolean>;
  ref(idOrRef: string | ArtifactRefInput, opts?: { sha256?: string; bytes?: number }): Promise<ArtifactRef>;
}

// ------------------------------------------------------------ M4: context budgeter

export interface ContextSegmentInput {
  id?: string;
  role?: "system" | "user" | "assistant" | "tool";
  content: string | ModelMessageLike["content"] | (() => string | ModelMessageLike);
  pinned?: boolean;
}

export type ContextContentInput = string | ModelMessageLike | (() => string | ModelMessageLike);

export interface ContextSegment {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  pinned: boolean;
}

export type CompactPolicy = "sliding_window" | "summarize_older_turns" | "hierarchical_digest";

export interface CompactOptions {
  tier?: ModelTier;
  /** Evict oldest evictable segments until the window is at/under this many tokens. */
  maxTokens?: number;
  /** Alias of maxTokens. */
  targetTokens?: number;
  /** Default true. When false, pinned segments evict (after evictables) as a last resort. */
  preservePinned?: boolean;
  /** Default true: raw evicted turns are written as an artifact before replacement. */
  offloadToArtifact?: boolean;
  /** Always keep this many newest evictable segments. */
  keepRecent?: number;
}

export interface CompactResult {
  policy: CompactPolicy;
  beforeTokens: number;
  afterTokens: number;
  evictedIds: string[];
  summary?: string;
  artifactRef?: ArtifactRef;
}

export interface ContextTokensSegment { id: string; tokens: number }
export interface ContextTokensResult {
  totalTokens: number;
  segments: ContextTokensSegment[];
}

export interface ContextLike {
  add(entry: ContextSegmentInput | ModelMessageLike & { id?: string; pinned?: boolean }): Promise<void>;
  pin(id: string, content: ContextContentInput): Promise<void>;
  evictable(id: string, content: ContextContentInput): Promise<void>;
  /** Current window: pinned segments first (insertion order), then evictable (05 §6.3). */
  messages(): readonly ContextSegment[];
  remove(id: string): boolean;
  clear(): void;
  /** Per-segment token counts via recorded `model.count_tokens` calls. */
  tokens(tier?: ModelTier): Promise<ContextTokensResult>;
  compact(policy: CompactPolicy, opts?: CompactOptions): Promise<CompactResult>;
}

// ------------------------------------------------------------ M4: ui / notify / secrets

export interface UiPatchOp {
  op: "replace" | "add" | "remove";
  /** Single-segment JSON pointer (`/<field>`); nested paths are rejected (light validation). */
  path: string;
  value?: unknown;
}

export interface UiRenderOptions {
  renderId?: string;
  mode?: "replace" | "append";
}

export interface UiRenderResult { renderId?: string }

export interface UiLike {
  markdown(text: string, opts?: { id?: string }): UiComponent;
  codeBlock(code: string, opts?: { language?: string; id?: string }): UiComponent;
  codeDiff(diff: string, opts?: { language?: string; id?: string }): UiComponent;
  callout(text: string, opts?: { tone?: "info" | "success" | "warning" | "error"; id?: string }): UiComponent;
  citationList(items: CitationInput[], opts?: { id?: string }): UiComponent;
  metricCard(label: string, value: string | number, opts?: { unit?: string; id?: string }): UiComponent;
  dataTable(columns: string[], rows: Array<Array<UiScalar>>, opts?: { id?: string }): UiComponent;
  chart(chartType: "bar" | "line" | "pie", data: Record<string, unknown>, opts?: { title?: string; id?: string }): UiComponent;
  keyValueList(items: Array<{ key: string; value: UiScalar }> | Record<string, UiScalar>, opts?: { id?: string }): UiComponent;
  statusBadge(label: string, opts?: { tone?: "info" | "success" | "warning" | "error" | "neutral"; id?: string }): UiComponent;
  stepTimeline(steps: Array<{ label: string; status: "pending" | "running" | "completed" | "failed" | "cancelled"; detail?: string }>, opts?: { id?: string }): UiComponent;
  progressBar(value: number, opts?: { label?: string; id?: string }): UiComponent;
  artifactPreview(artifact: ArtifactPreviewInput, opts?: { mediaType?: string; name?: string; id?: string }): UiComponent;
  costSummary(amountMinor: number, currency: string, opts?: { label?: string; id?: string }): UiComponent;
  actionRow(actions: Array<{ id: string; label: string; style?: "primary" | "secondary" | "danger" }>, opts?: { id?: string }): UiComponent;
  approvalCard(approvalId: string, prompt: string, opts?: { scopes?: string[]; id?: string }): UiComponent;
  inlineForm(formId: string, fields: Array<{ name: string; label: string; type: "text" | "number" | "boolean" | "textarea"; required?: boolean }>, opts?: { id?: string }): UiComponent;
  render(component: UiComponent, opts?: UiRenderOptions): Promise<UiRenderResult>;
  render(components: readonly UiComponent[], opts?: UiRenderOptions): Promise<UiRenderResult>;
  patch(id: string, ops: readonly UiPatchOp[]): Promise<UiRenderResult>;
  remove(id: string): Promise<UiRenderResult>;
}

export interface NotifyUserOptions {
  title?: string;
  body?: string;
  severity?: "info" | "success" | "warning" | "error";
  /** Accepted for 05 §2.18 compat; the wire has no channel field (ignored). */
  channel?: string;
}

export interface NotifyResult { notificationId: string }

export interface SecretsLike {
  /**
   * Mint an opaque handle via `secret.get` (dedupe-exempt, never recorded;
   * re-mints per attempt, ADR-0014 §5). Throws permission_denied
   * (existence-hiding) when not granted. `required` is accepted for 05
   * compat and ignored — App.C has no existence oracle.
   */
  get(name: string, opts?: { purpose?: string; required?: boolean }): Promise<SecretHandle>;
}

export interface SagaHandle {
  readonly name: string;
  readonly registrationId?: string;
  clear(): void;
}

export type SagaCompensateFn = (result?: unknown) => Promise<void> | void;

export interface SagaLike {
  <T>(name: string, fn: () => Promise<T> | T, opts: { compensate: (result: T) => Promise<void> | void }): Promise<T>;
  add(name: string, compensate: SagaCompensateFn, opts?: { result?: unknown }): Promise<SagaHandle>;
  clear(): void;
  rollback(originalError?: unknown): Promise<void>;
}

export interface ScopeOptions {
  name?: string;
  timeoutMs?: number;
  budgetMinor?: number;
  budget?: number | { amountMinor: number; currency?: string };
}

export interface ScopeInfoLike {
  readonly name: string;
  readonly signal: AbortSignal;
}

export type ParallelOptions = {
  concurrency?: number;
  failFast?: boolean;
  budget?: number | { amountMinor: number; currency?: string; split?: "equal" | "declared" };
  budgetMinor?: number;
};

export type WaitTask<T> = (() => Promise<T> | T) | Promise<T> | T;

/** Full AgentContext surface (M3: durable primitives implemented; M4/M5 stubs throw honestly). */
export interface AgentContext<I> {
  readonly input: I & InputRequestNamespace;
  readonly meta: RunMetaLike;
  /** Effective signal for the current scope/shield/branch frame. */
  readonly abortSignal: AbortSignal;
  /** Latest loaded checkpoint payload in checkpoint mode (undefined on a fresh run). */
  readonly checkpointState: unknown;
  now(): number;
  random(): number;
  uuid(): string;
  step<T>(name: string, fn: (stepCtx: StepContext) => Promise<T> | T, opts?: StepOptions): Promise<T>;
  readonly tools: { call<I2, O2>(ref: ToolRef<I2, O2>, input: I2, opts?: ToolCallOptions): Promise<O2> };
  readonly model: ModelLike;
  readonly status: { set(args: { title: string; detail?: string; stepPath?: string }): void };
  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void;
  readonly query: { register(name: string, handler: QueryHandler): void };
  readonly history: { usage(): HistoryUsage; onWarning(cb: (params: Record<string, unknown>) => void): () => void };
  sleep(ms: number, opts?: SleepOptions): Promise<void>;
  sleepUntil(at: number | string, opts?: SleepOptions): Promise<void>;
  waitFor(source: WaitSource): Promise<WaitResult>;
  waitFor(sources: readonly WaitSource[]): Promise<WaitResult>;
  waitFor(...sources: WaitSource[]): Promise<WaitResult>;
  timeout(ms: number): { kind: "timeout"; ms: number };
  readonly trigger: TriggerNamespace;
  child(handle: ChildHandleLike | string): { kind: "child"; childRunId: string };
  inputSource(id: string): { kind: "input"; inputId: string };
  inputSource(opts: InputRequestOptions<unknown>): { kind: "input"; request: InputRequestOptions<unknown> };
  readonly saga: SagaLike;
  parallel<T>(tasks: readonly WaitTask<T>[], opts?: ParallelOptions): Promise<T[]>;
  parallel<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R> | R, opts?: ParallelOptions): Promise<R[]>;
  all<T>(tasks: readonly WaitTask<T>[], opts?: ParallelOptions): Promise<T[]>;
  all<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R> | R, opts?: ParallelOptions): Promise<R[]>;
  any<T>(tasks: readonly WaitTask<T>[], opts?: ParallelOptions): Promise<T>;
  any<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R> | R, opts?: ParallelOptions): Promise<R>;
  race<T>(tasks: readonly WaitTask<T>[], opts?: ParallelOptions): Promise<T>;
  race<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R> | R, opts?: ParallelOptions): Promise<R>;
  scope<T>(fn: (ctx: AgentContext<I>, info: ScopeInfoLike) => Promise<T> | T, opts?: ScopeOptions): Promise<T>;
  scope<T>(opts: ScopeOptions, fn: (ctx: AgentContext<I>, info: ScopeInfoLike) => Promise<T> | T): Promise<T>;
  shield<T>(fn: () => Promise<T> | T, opts?: { timeoutMs?: number }): Promise<T>;
  readonly budget: BudgetLike;
  readonly memory: MemoryLike;
  readonly artifacts: ArtifactsLike;
  readonly context: ContextLike;
  readonly ui: UiLike;
  readonly notify: {
    (opts: NotifyUserOptions): Promise<NotifyResult>;
    user(opts: NotifyUserOptions): Promise<NotifyResult>;
  };
  readonly approval: {
    (id: string): { kind: "approval"; approvalId: string };
    (opts: ApprovalRequestOptions): { kind: "approval"; request: ApprovalRequestOptions };
    request(opts: ApprovalRequestOptions): Promise<ApprovalResult>;
  };
  readonly signal: {
    <P>(ref: SignalRef<P>): { kind: "signal"; name: string; ref: SignalRef<P> };
    (name: string): { kind: "signal"; name: string };
    send<P>(ref: SignalRef<P> | string, payload: P): Promise<void>;
    waitFor<P>(ref: SignalRef<P>, opts?: { timeoutMs?: number }): Promise<P>;
  };
  /** Alias of `signal` kept from the M2 stub surface. */
  readonly signals: AgentContext<I>["signal"];
  spawnChild<O = unknown>(ref: AgentRef | AgentRefCamel, input: unknown, opts?: SpawnChildOptions<O>): Promise<ChildHandle<O>>;
  callAgent<O = unknown>(ref: AgentRefInput, input: unknown, opts?: CallAgentOptions<O>): Promise<O>;
  readonly secrets: SecretsLike;
  checkpoint(state: unknown): Promise<void>;
  continueAsNew(state: unknown, opts?: { carryMemory?: boolean; carryBudget?: boolean; carry?: { memory?: boolean; budget?: boolean } }): Promise<never>;
  patched(markerId: string): boolean;
  readonly metrics: { emit(...args: unknown[]): void };
  notifyUser(opts: NotifyUserOptions): Promise<NotifyResult>;
  requestInput<T>(opts: InputRequestOptions<T>): Promise<T>;
  inputRequest<T>(opts: InputRequestOptions<T>): Promise<T>;
  sendSignal(...args: unknown[]): Promise<never>;
}

export interface HistoryEventLike {
  event_id: number;
  kind: string;
  step_path: string;
  payload?: unknown;
  recorded_at?: string;
  event_time?: string;
}

interface RecordedCommand {
  type: string;
  step_path: string;
  fingerprint: string;
  ordinal?: number | undefined;
  result?: unknown;
  value?: unknown;
  error?: { code: string; message: string; retryable?: boolean; details?: Record<string, unknown> } | undefined;
  randomDraws?: number | undefined;
  eventId: number;
  recordedAtMs: number | null;
}

export class StepFailedError extends AgentStoreError {
  constructor(message: string, opts: { cause?: unknown } = {}) {
    super("internal", message, { subcode: "step_failed", cause: opts.cause });
    this.name = "StepFailedError";
  }
}

function formatIssues(issues: Array<{ path: Array<PropertyKey>; message: string }>): Array<{ path: string; message: string }> {
  return issues.map((issue) => ({
    path: issue.path.map((seg) => String(seg)).join("."),
    message: issue.message,
  }));
}

/** Validate data against a schema or throw InvalidArgumentError with issue paths. */
export function validateWithSchema<I>(schema: SchemaLike<I>, data: unknown, what: string): I {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const issues = formatIssues(parsed.error.issues);
    throw new InvalidArgumentError(`${what} failed schema validation: ${issues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ")}`, {
      subcode: "validation_failed",
      details: { issues },
    });
  }
  return parsed.data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eventTimeMs(ev: HistoryEventLike): number | null {
  const raw = ev.event_time ?? ev.recorded_at;
  if (typeof raw !== "string") return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function unsupportedNow(primitive: string): UnsupportedError {
  return new UnsupportedError(`ctx.${primitive} is not yet available in the SDK (lands in M4–M5)`, {
    subcode: `unsupported:${primitive}`,
  });
}

// ------------------------------------------------------------ M5 helpers (pins, ranges, trigger specs)

function refField(value: Record<string, unknown>, snake: string, camel: string): string | undefined {
  const v = value[snake] ?? value[camel];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") {
    throw new InvalidArgumentError(`agent ref field "${snake}" must be a string`, { subcode: "validation_failed" });
  }
  return v;
}

/** Validate + normalize an exact agent pin (snake or camel spelling). Missing fields throw `unpinned_agent_ref`. */
export function normalizeExactAgentRef(value: unknown, what = "agent ref"): AgentRef {
  if (!isRecord(value)) {
    throw new InvalidArgumentError(`${what} must be an exact pin object {agent_id, agent_version, content_digest}`, {
      subcode: "unpinned_agent_ref",
    });
  }
  const agentId = refField(value, "agent_id", "agentId");
  const agentVersion = refField(value, "agent_version", "agentVersion");
  const digest = refField(value, "content_digest", "contentDigest");
  const missing: string[] = [];
  if (agentId === undefined) missing.push("agent_id");
  if (agentVersion === undefined) missing.push("agent_version");
  if (digest === undefined) missing.push("content_digest");
  if (missing.length > 0) {
    throw new InvalidArgumentError(`${what} is not an exact pin: missing ${missing.join(", ")}`, {
      subcode: "unpinned_agent_ref",
      details: { missing_fields: missing },
    });
  }
  if (!/^[a-f0-9]{64}$/.test(digest as string)) {
    throw new InvalidArgumentError(`${what} content_digest must be 64 lowercase hex chars`, {
      subcode: "validation_failed",
      details: { field: "content_digest" },
    });
  }
  return { agent_id: agentId as string, agent_version: agentVersion as string, content_digest: digest as string };
}

function tryNormalizeExactAgentRef(value: unknown): AgentRef | null {
  try {
    return normalizeExactAgentRef(value);
  } catch {
    return null;
  }
}

function parseVersionParts(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareVersionParts(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Minimal semver range check (exact, caret, tilde, comparators, wildcards/partials; no `||`).
 * Prerelease/build suffixes on the candidate version are ignored (documented limitation).
 */
export function satisfiesVersionRange(version: string, range: string): boolean {
  const v = parseVersionParts(version);
  if (v === null) return false;
  const r = range.trim();
  if (r === "" || r === "*" || r === "x" || r === "X") return true;
  const tokens = r.split(/\s+/).filter((t) => t !== "");
  if (tokens.length === 0 || tokens.some((t) => t === "||")) return false;
  for (const tok of tokens) {
    if (tok === "*" || tok === "x" || tok === "X") continue;
    const m = /^(>=|<=|>|<|=|!=|\^|~)?(.+)$/.exec(tok);
    if (m === null) return false;
    const op = m[1] ?? "=";
    const raw = m[2] as string;
    const rawParts = raw.split(".");
    const isWild = rawParts.some((p) => p === "x" || p === "X" || p === "*");
    if (isWild) {
      if (op !== "=") return false;
      for (let i = 0; i < rawParts.length; i += 1) {
        const p = rawParts[i] as string;
        if (p === "x" || p === "X" || p === "*") break;
        if (!/^\d+$/.test(p) || v[i] !== Number(p)) return false;
      }
      continue;
    }
    const nums: number[] = [];
    let bad = false;
    for (const p of rawParts) {
      if (!/^\d+$/.test(p)) bad = true;
      else nums.push(Number(p));
    }
    if (bad || nums.length === 0 || nums.length > 3) return false;
    while (nums.length < 3) nums.push(0);
    const target = nums as [number, number, number];
    if (op === "^") {
      if (compareVersionParts(v, target) < 0) return false;
      if (target[0] > 0) {
        if (v[0] !== target[0]) return false;
      } else if (target[1] > 0) {
        if (v[0] !== 0 || v[1] !== target[1]) return false;
      } else if (v[0] !== 0 || v[1] !== 0 || v[2] !== target[2]) {
        return false;
      }
      continue;
    }
    if (op === "~") {
      if (compareVersionParts(v, target) < 0) return false;
      if (v[0] !== target[0]) return false;
      if (rawParts.length >= 2 && v[1] !== target[1]) return false;
      continue;
    }
    if (op === "=" && rawParts.length < 3) {
      for (let i = 0; i < rawParts.length; i += 1) {
        if (v[i] !== target[i]) return false;
      }
      continue;
    }
    const cmp = compareVersionParts(v, target);
    const ok =
      op === ">=" ? cmp >= 0 : op === "<=" ? cmp <= 0 : op === ">" ? cmp > 0 : op === "<" ? cmp < 0 : op === "!=" ? cmp !== 0 : cmp === 0;
    if (!ok) return false;
  }
  return true;
}

function triggerSpecToWire(spec: TriggerSpecInput): Record<string, unknown> {
  if (!isRecord(spec)) {
    throw new InvalidArgumentError("trigger.register requires a spec object", { subcode: "validation_failed" });
  }
  const kind = spec["kind"];
  if (kind === "schedule") {
    const cron = spec["cron"];
    if (typeof cron !== "string" || cron === "") {
      throw new InvalidArgumentError('trigger spec {kind:"schedule"} requires a non-empty cron string', { subcode: "validation_failed" });
    }
    const timezone = spec["timezone"];
    if (timezone !== undefined && (typeof timezone !== "string" || timezone === "")) {
      throw new InvalidArgumentError("trigger schedule timezone must be a non-empty string", { subcode: "validation_failed" });
    }
    return { kind: "schedule", cron, ...(typeof timezone === "string" ? { timezone } : {}) };
  }
  if (kind === "webhook") {
    const p =
      typeof spec["url"] === "string" && spec["url"] !== "" ? (spec["url"] as string) : typeof spec["path"] === "string" ? (spec["path"] as string) : undefined;
    if (p === undefined || p === "") {
      throw new InvalidArgumentError('trigger spec {kind:"webhook"} requires a non-empty path (or url)', { subcode: "validation_failed" });
    }
    // Wire TriggerSpec pins `url`; SDK spec speaks `path`. Send both (loose wire):
    // schema-validating hosts read `url`, path-shaped hosts read `path`.
    return { kind: "webhook", url: p, path: p };
  }
  if (kind === "event") {
    const specRec = spec as unknown as Record<string, unknown>;
    const name =
      typeof specRec["name"] === "string" && specRec["name"] !== ""
        ? (specRec["name"] as string)
        : typeof specRec["event_name"] === "string"
          ? (specRec["event_name"] as string)
          : undefined;
    if (name === undefined || name === "") {
      throw new InvalidArgumentError('trigger spec {kind:"event"} requires a non-empty name', { subcode: "validation_failed" });
    }
    const filter = spec["filter"];
    if (filter !== undefined && !isRecord(filter)) {
      throw new InvalidArgumentError("trigger event filter must be a plain object", { subcode: "validation_failed" });
    }
    return { kind: "event", event_name: name, name, ...(filter !== undefined ? { filter } : {}) };
  }
  throw new InvalidArgumentError(`unknown trigger kind: ${String(kind)}`, { subcode: "validation_failed" });
}

function parallelBudgetShares(amountMinor: number, n: number): number[] {
  const base = Math.floor(amountMinor / n);
  const remainder = amountMinor - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < remainder ? 1 : 0));
}

/**
 * Declared-child source of truth: `defineAgent` children (deps) union any
 * host-supplied `run_context.children` pins. `undefined` means no SDK-layer
 * declaration (host gate is the only backstop); an explicit empty list means
 * no children are declared and every spawn/call is denied pre-wire.
 */
function resolveDeclaredChildren(depsChildren: readonly AgentRef[] | undefined, rc: Record<string, unknown>): readonly AgentRef[] | undefined {
  const out: AgentRef[] = [];
  const seen = new Set<string>();
  let anySource = false;
  const add = (ref: AgentRef): void => {
    const k = `${ref.agent_id}@${ref.agent_version}#${ref.content_digest}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(ref);
    }
  };
  if (depsChildren !== undefined) {
    anySource = true;
    for (const c of depsChildren) {
      const n = tryNormalizeExactAgentRef(c);
      if (n !== null) add(n);
    }
  }
  if (isRecord(rc) && "children" in rc) {
    anySource = true;
    const arr = rc["children"];
    if (Array.isArray(arr)) {
      for (const e of arr) {
        const n = tryNormalizeExactAgentRef(e);
        if (n !== null) add(n);
      }
    }
  }
  return anySource ? Object.freeze(out) : undefined;
}

export interface AgentContextDeps {
  session: ArpSession;
  runContext: Record<string, unknown>;
  input: unknown;
  tiers?: readonly string[];
  tools?: readonly ToolRef<unknown, unknown>[];
  /** Declared exact child pins (manifest `children[]`, from `defineAgent`). */
  children?: readonly AgentRef[];
  grantedCapabilities: string[];
  limits: Record<string, unknown>;
  abortController: AbortController;
  historyEvents: HistoryEventLike[];
  anchorSeedMs: number | null;
  /** Definition-level mode override (`durable`|`checkpoint`); wins over run_context. */
  executionMode?: string;
  /** checkpoint.load payload on resume in checkpoint mode. */
  checkpointState?: unknown;
  onBudgetWarning?: BudgetWarningCallback;
}

interface BudgetFrameState {
  totalMinor: number;
  remainingMinor: number;
  transferId?: string;
  currency: string;
  reservations: Map<string, number>;
}

interface ScopeState {
  id: string;
  name: string;
  controller: AbortController;
  tasks: Set<Promise<unknown>>;
  taskFailures: Array<{ seq: number; error: unknown }>;
  timedOut: boolean;
}

interface ExecFrame {
  path: string;
  draws: { count: number };
  abortSignal: AbortSignal;
  parent: ExecFrame | null;
  stepDepth: number;
  scopeDepth: number;
  branchDepth: number;
  shieldDepth: number;
  shielded: boolean;
  scopeState: ScopeState | null;
  budgetFrame: BudgetFrameState | null;
}

interface PendingWaiter {
  keys: string[];
  kind: string;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface SagaEntry {
  name: string;
  compensate: SagaCompensateFn;
  result: unknown;
  registeringPath: string;
  scopeId: string | null;
  registrationId?: string;
  status: "pending" | "compensated" | "failed";
}

interface CompactRecord {
  beforeTokens: number;
  afterTokens: number;
  evictedIds: string[];
  summary?: string;
  summaryId?: string;
  summaryLabels?: string[];
  artifactRef?: ArtifactRef | null;
}

interface ArtifactRawInternal {
  content: unknown;
  sha256?: string;
  bytes?: number;
  media_type?: string;
  labels: string[];
}

export class AgentContextImpl<I> implements AgentContext<I> {
  readonly input: I & InputRequestNamespace;
  readonly meta: RunMetaLike;
  readonly tools: AgentContext<I>["tools"];
  readonly model: ModelLike;
  readonly status: AgentContext<I>["status"];
  readonly history: AgentContext<I>["history"];
  readonly query: AgentContext<I>["query"];
  readonly saga: SagaLike;
  readonly budget: BudgetLike;
  readonly memory: MemoryLike;
  readonly artifacts: ArtifactsLike;
  readonly context: ContextLike;
  readonly ui: UiLike;
  readonly notify: AgentContext<I>["notify"];
  readonly secrets: SecretsLike;
  readonly approval: AgentContext<I>["approval"];
  readonly signal: AgentContext<I>["signal"];
  readonly signals: AgentContext<I>["signal"];
  readonly trigger: TriggerNamespace;
  /** Loaded checkpoint payload (checkpoint mode resume); undefined for fresh runs. */
  checkpointState: unknown;

  /** Effective abort signal of the current execution frame (scope/branch/shield/step). */
  get abortSignal(): AbortSignal {
    return this.currentFrame().abortSignal;
  }

  private readonly session: ArpSession;
  private readonly runId: string;
  private readonly chainId: string;
  private readonly segmentSeq: number;
  private detRandom: DetRandom;
  private readonly abortController: AbortController;
  private readonly recordingEnabled: boolean;
  private readonly historyReadable: boolean;
  private readonly checkpointMode: boolean;
  private readonly instanceNonce: string;
  private readonly declaredTiers: readonly string[] | undefined;
  private readonly declaredTools: readonly ToolRef<unknown, unknown>[] | undefined;
  private readonly declaredChildren: readonly AgentRef[] | undefined;
  private readonly triggerHandlers = new Map<string, TriggerHandler>();
  private readonly triggerSeenEvents = new Set<string>();
  private readonly limits: Record<string, unknown>;
  private readonly deployedPatches: ReadonlySet<string>;
  private readonly recordedPatches = new Map<string, boolean>();
  private readonly pendingPatchRecords: Promise<unknown>[] = [];
  private readonly als = new AsyncLocalStorage<ExecFrame>();
  private readonly rootFrame: ExecFrame;
  private readonly waiters = new Map<string, PendingWaiter[]>();
  private readonly earlyNotifications = new Map<string, Record<string, unknown>[]>();
  private readonly signalBuffer: Array<{ name: string; params: Record<string, unknown> }> = [];
  private readonly sagaStack: SagaEntry[] = [];
  sagaIncomplete = false;
  sagaFailures: Array<{ name: string; message: string }> = [];
  private readonly budgetWarningCallbacks = new Set<BudgetWarningCallback>();
  private readonly historyWarningCallbacks = new Set<(params: Record<string, unknown>) => void>();
  private lastBudgetSnapshot: BudgetSnapshotLike | null = null;
  private readonly contextSegments: Array<{ id: string; role: ContextSegment["role"]; content: string; pinned: boolean; summary?: boolean; labels: string[] }> = [];
  private contextSegCounter = 0;
  private readonly renderedComponents = new Map<string, UiComponent>();
  private renderedOrder: string[] = [];
  private readonly parallelCounters = new Map<string, number>();
  private readonly scopeCounters = new Map<string, number>();
  private readonly approvalCallCounts = new Map<string, number>();
  private readonly inputCallCounts = new Map<string, number>();
  private completionSeq = 0;
  continueAsNewMarker: Record<string, unknown> | null = null;
  private lastCheckpointState: unknown;

  private queue: RecordedCommand[] = [];
  private replayIndex = 0;
  private ordinalCounters = new Map<string, number>();
  /** timer_ids already fired in recorded history (F2: crash after fire, before SDK awaited). Keyed by timer_id — NOT step_path (repeated sleeps share a path). */
  private firedTimerIds = new Set<string>();
  private anchorMs: number | null;
  private lastKnownEventId = -1;
  private historyEventCount = 0;
  private historyBytes = 0;
  private readonly queryHandlers = new Map<string, QueryHandler>();
  private anchorRefreshInFlight: Promise<void> | null = null;

  constructor(deps: AgentContextDeps) {
    this.session = deps.session;
    this.abortController = deps.abortController;
    this.rootFrame = {
      path: "",
      draws: { count: 0 },
      abortSignal: deps.abortController.signal,
      parent: null,
      stepDepth: 0,
      scopeDepth: 0,
      branchDepth: 0,
      shieldDepth: 0,
      shielded: false,
      scopeState: null,
      budgetFrame: null,
    };
    this.limits = deps.limits;
    this.declaredTiers = deps.tiers;
    this.declaredTools = deps.tools;
    this.declaredChildren = resolveDeclaredChildren(deps.children, deps.runContext);
    this.instanceNonce = randomBytes(8).toString("hex");
    if (deps.onBudgetWarning !== undefined) this.budgetWarningCallbacks.add(deps.onBudgetWarning);
    this.checkpointState = deps.checkpointState;
    this.lastCheckpointState = deps.checkpointState;

    const rc = deps.runContext;
    this.runId = typeof rc["run_id"] === "string" ? rc["run_id"] : (deps.session.runId ?? "");
    const agentId = typeof rc["agent_id"] === "string" ? rc["agent_id"] : "";
    const agentVersion = typeof rc["agent_version"] === "string" ? rc["agent_version"] : "";
    const source = typeof rc["source"] === "string" ? rc["source"] : "developer_test";
    const attempt = typeof rc["attempt"] === "number" ? rc["attempt"] : (deps.session.attempt ?? 1);
    this.chainId = typeof rc["chain_id"] === "string" ? rc["chain_id"] : this.runId;
    this.segmentSeq = typeof rc["segment_seq"] === "number" ? rc["segment_seq"] : 0;
    const rcMode = typeof rc["execution_mode"] === "string" ? rc["execution_mode"] : "durable";
    const executionMode = deps.executionMode !== undefined && deps.executionMode !== "" ? deps.executionMode : rcMode === "replay" ? "durable" : rcMode;
    this.checkpointMode = executionMode === "checkpoint";
    const grantedScopes = Array.isArray(rc["granted_scopes"]) ? (rc["granted_scopes"] as string[]) : [];
    const patchedRaw = Array.isArray(rc["patched_set"]) ? rc["patched_set"] : Array.isArray(rc["patchedSet"]) ? rc["patchedSet"] : [];
    this.deployedPatches = new Set(patchedRaw.filter((x): x is string => typeof x === "string"));
    const controller = this.abortController;
    this.meta = {
      runId: this.runId,
      agentId,
      agentVersion,
      source,
      attempt,
      chainId: this.chainId,
      segmentSeq: this.segmentSeq,
      executionMode,
      grantedScopes,
      get cancelRequested(): boolean {
        return controller.signal.aborted;
      },
    };

    this.recordingEnabled = deps.grantedCapabilities.includes("durable_replay") && executionMode === "durable";
    this.historyReadable = deps.grantedCapabilities.includes("durable_replay");
    this.detRandom = createDetRandom(this.runId === "" ? "unknown-run" : this.runId);
    if (isRecord(rc["budget_snapshot"])) {
      this.lastBudgetSnapshot = this.normalizeBudgetSnapshot(rc["budget_snapshot"]);
    }

    this.anchorMs = deps.anchorSeedMs;
    this.buildReplayQueue(deps.historyEvents);

    const self = this;
    this.tools = {
      async call<I2, O2>(ref: ToolRef<I2, O2>, input: I2, opts?: ToolCallOptions): Promise<O2> {
        return self.callTool(ref, input, opts);
      },
    };
    this.model = {
      generate: (args) => self.modelGenerate(args),
      object: (args) => self.modelObject(args),
      stream: () => {
        throw unsupportedNow("model.stream");
      },
      embed: async () => {
        throw unsupportedNow("model.embed");
      },
      rerank: async () => {
        throw unsupportedNow("model.rerank");
      },
      countTokens: (args) => self.modelCountTokens(args),
    };
    this.status = {
      set(args: { title: string; detail?: string; stepPath?: string }): void {
        assertNoSecret([args.title, args.detail ?? ""], "status.set");
        const params: Record<string, unknown> = { title: args.title, step_path: args.stepPath ?? self.currentPath() };
        if (args.detail !== undefined) params["detail"] = args.detail;
        void self
          .session.notify("status.set", params, { stepPath: params["step_path"] as string, labels: self.advisoryLabelsOf([args.title, args.detail ?? ""]) })
          .catch(() => undefined);
      },
    };
    this.history = {
      usage: (): HistoryUsage => self.historyUsage(),
      onWarning(cb: (params: Record<string, unknown>) => void): () => void {
        self.historyWarningCallbacks.add(cb);
        return () => {
          self.historyWarningCallbacks.delete(cb);
        };
      },
    };
    this.query = {
      register(name: string, handler: QueryHandler): void {
        self.queryHandlers.set(name, handler);
      },
    };

    // Dual-purpose input accessor (05 App.C): attach `request` non-enumerably
    // so the validated input stays plain JSON data for output/spread.
    const inputObj = deps.input as I;
    if ((typeof inputObj === "object" && inputObj !== null) || typeof inputObj === "function") {
      const target = inputObj as unknown as Record<string, unknown>;
      if (!("request" in target)) {
        Object.defineProperty(target, "request", {
          value: <T>(opts: InputRequestOptions<T>): Promise<T> => self.inputRequestImpl(opts),
          enumerable: false,
          writable: true,
          configurable: true,
        });
      }
    }
    this.input = inputObj as I & InputRequestNamespace;

    this.saga = Object.assign(
      <T>(name: string, fn: () => Promise<T> | T, opts: { compensate: (result: T) => Promise<void> | void }): Promise<T> =>
        self.sagaRun(name, fn, opts),
      {
        add: (name: string, compensate: SagaCompensateFn, aopts?: { result?: unknown }): Promise<SagaHandle> =>
          self.sagaAdd(name, compensate, aopts),
        clear: (): void => self.sagaClear(),
        rollback: (originalError?: unknown): Promise<void> => self.rollbackSagas(originalError),
      },
    );

    this.budget = {
      reserve: ((a: unknown, b?: unknown) => self.budgetReserve(a, b)) as BudgetLike["reserve"],
      release: (reservation: string | BudgetReservation, amountMinor?: number): Promise<BudgetSnapshotLike> =>
        self.budgetRelease(reservation, amountMinor),
      query: (): Promise<BudgetSnapshotLike> => self.budgetQuery(),
      split: ((a: unknown, b?: unknown) => self.budgetSplitPublic(a, b)) as BudgetLike["split"],
      get remaining(): Promise<number> {
        return self.budgetQuery().then((s) => s.remainingMinor);
      },
      onWarning(cb: BudgetWarningCallback): () => void {
        self.budgetWarningCallbacks.add(cb);
        return () => {
          self.budgetWarningCallbacks.delete(cb);
        };
      },
    };

    const approvalHelpers = {
      request: (opts: ApprovalRequestOptions): Promise<ApprovalResult> => self.approvalRequest(opts),
    };
    this.approval = Object.assign(
      ((arg: string | ApprovalRequestOptions) =>
        typeof arg === "string" ? { kind: "approval" as const, approvalId: arg } : { kind: "approval" as const, request: arg }) as AgentContext<I>["approval"],
      approvalHelpers,
    ) as AgentContext<I>["approval"];

    const signalNamespace: AgentContext<I>["signal"] = Object.assign(
      ((arg: string | SignalRef<unknown>) =>
        typeof arg === "string"
          ? { kind: "signal" as const, name: arg }
          : { kind: "signal" as const, name: arg.name, ref: arg }) as AgentContext<I>["signal"],
      {
        send: async <P>(ref: SignalRef<P> | string, payload: P): Promise<void> => self.signalSend(ref, payload),
        waitFor: async <P>(ref: SignalRef<P>, opts?: { timeoutMs?: number }): Promise<P> => self.signalWaitFor(ref, opts),
      },
    ) as AgentContext<I>["signal"];
    this.signal = signalNamespace;
    this.signals = signalNamespace;

    const triggerNamespace: TriggerNamespace = Object.assign(
      ((id: string) => ({ kind: "trigger" as const, triggerId: id })) as TriggerNamespace,
      {
        register: (spec: TriggerSpecInput, handlerOrOpts?: TriggerHandler | TriggerRegisterOptions, ropts?: TriggerRegisterOptions) =>
          self.triggerRegister(spec, handlerOrOpts, ropts),
      },
    ) as TriggerNamespace;
    this.trigger = triggerNamespace;

    this.memory = self.buildMemoryLike();
    this.artifacts = self.buildArtifactsLike();
    this.context = {
      add: (entry) => self.contextAdd(entry),
      pin: (id, content) => self.contextPin(id, content, true),
      evictable: (id, content) => self.contextPin(id, content, false),
      messages: () => self.contextMessages(),
      remove: (id) => self.contextRemove(id),
      clear: () => {
        self.contextSegments.length = 0;
      },
      tokens: (tier) => self.contextTokens(tier),
      compact: (policy, opts) => self.contextCompact(policy, opts),
    };
    this.ui = self.buildUiLike();
    this.notify = Object.assign(
      (opts: NotifyUserOptions): Promise<NotifyResult> => self.notifyUserImpl(opts),
      { user: (opts: NotifyUserOptions): Promise<NotifyResult> => self.notifyUserImpl(opts) },
    ) as AgentContext<I>["notify"];
    this.secrets = {
      get: (name, opts) => self.secretGetImpl(name, opts),
    };
  }

  // ------------------------------------------------------------ frames

  private currentFrame(): ExecFrame {
    return this.als.getStore() ?? this.rootFrame;
  }

  private nearestScopeFrame(): ExecFrame {
    let frame: ExecFrame | null = this.currentFrame();
    while (frame !== null) {
      if (frame.scopeState !== null) return frame;
      frame = frame.parent;
    }
    return this.rootFrame;
  }

  private effectiveSignal(): AbortSignal {
    return this.abortSignal;
  }

  // ------------------------------------------------------------ determinism

  now(): number {
    if (this.anchorMs === null) {
      throw new InvalidArgumentError(
        "ctx.now() is unanchored: host provided no run-start time and no history event has been consumed yet",
        { subcode: "now_unanchored" },
      );
    }
    return this.anchorMs;
  }

  random(): number {
    this.noteDraw();
    return this.detRandom.nextFloat();
  }

  uuid(): string {
    this.noteDraw();
    return this.detRandom.nextUuid();
  }

  private noteDraw(): void {
    this.currentFrame().draws.count += 1;
  }

  private consumeDraws(count: number): void {
    for (let i = 0; i < count; i += 1) this.detRandom.nextFloat();
  }

  // ------------------------------------------------------------ internal state

  private currentPath(): string {
    return this.currentFrame().path;
  }

  private nextOrdinal(stepPath: string, opFamily: string): number {
    const key = `${stepPath}\u0000${opFamily}`;
    const next = this.ordinalCounters.get(key) ?? 0;
    this.ordinalCounters.set(key, next + 1);
    return next;
  }

  private bumpOrdinal(stepPath: string, opFamily: string, ordinal: number): void {
    const key = `${stepPath}\u0000${opFamily}`;
    const current = this.ordinalCounters.get(key) ?? 0;
    if (ordinal + 1 > current) this.ordinalCounters.set(key, ordinal + 1);
  }

  private peekOrdinal(stepPath: string, opFamily: string): number {
    return this.ordinalCounters.get(`${stepPath}\u0000${opFamily}`) ?? 0;
  }

  /** R-4 default derivation: H(chain_id | segment_seq | step_path | op_family | ordinal).
   * Checkpoint mode (03 R-4): keys are derived fresh per context instance/attempt. */
  private deriveKey(opFamily: string, stepPath: string): string {
    const ordinal = this.nextOrdinal(stepPath, opFamily);
    if (this.checkpointMode) {
      return sha256Hex(
        Buffer.from(
          [this.chainId, String(this.segmentSeq), `attempt-${this.meta.attempt}`, this.instanceNonce, stepPath, opFamily, String(ordinal)].join("|"),
          "utf8",
        ),
      );
    }
    return sha256Hex(
      Buffer.from([this.chainId, String(this.segmentSeq), stepPath, opFamily, String(ordinal)].join("|"), "utf8"),
    );
  }

  private deriveCallerKey(opFamily: string, stepPath: string, callerKey: string): string {
    return sha256Hex(
      Buffer.from([this.chainId, String(this.segmentSeq), stepPath, opFamily, `caller:${callerKey}`].join("|"), "utf8"),
    );
  }

  private buildReplayQueue(events: HistoryEventLike[]): void {
    for (const ev of events) {
      this.noteHistoryEvent(ev);
      if (ev.kind !== "command.scheduled") continue;
      if (!isRecord(ev.payload)) continue;
      const payload = ev.payload as Record<string, unknown>;
      const type = payload["type"];
      const fingerprint = payload["fingerprint"];
      if (typeof type !== "string" || typeof fingerprint !== "string") continue;
      // F1: every recorded command cost one history.append in the prior
      // attempt. Seed that op's ordinal counter past the recorded prefix
      // so the first live record at this path cannot reuse ordinal 0
      // (coordinator dedupe conflict).
      const appendPath = typeof payload["step_path"] === "string" ? payload["step_path"] : ev.step_path;
      const appendKey = `${appendPath}\\u0000history.append`;
      this.ordinalCounters.set(appendKey, (this.ordinalCounters.get(appendKey) ?? 0) + 1);
      this.queue.push({
        type,
        step_path: typeof payload["step_path"] === "string" ? payload["step_path"] : ev.step_path,
        fingerprint,
        ...(typeof payload["ordinal"] === "number" ? { ordinal: payload["ordinal"] } : {}),
        ...("result" in payload ? { result: payload["result"] } : {}),
        ...("value" in payload ? { value: payload["value"] } : {}),
        ...("error" in payload && isRecord(payload["error"]) ? { error: payload["error"] as RecordedCommand["error"] } : {}),
        ...(typeof payload["randomDraws"] === "number" ? { randomDraws: payload["randomDraws"] } : {}),
        eventId: ev.event_id,
        recordedAtMs: eventTimeMs(ev),
      });
    }
    // Patched outcomes recorded by the host (`patch.marker.completed`) or by
    // earlier SDK `patch.marker` command records replay verbatim (04 §9.3).
    for (const ev of events) {
      if (ev.kind === "patch.marker.completed" && isRecord(ev.payload) && typeof ev.payload["patch_id"] === "string") {
        this.recordedPatches.set(ev.payload["patch_id"], true);
      }
      if (ev.kind === "patch.marker" && isRecord(ev.payload) && typeof ev.payload["patch_id"] === "string") {
        this.recordedPatches.set(ev.payload["patch_id"], true);
      }
    }
    for (const entry of this.queue) {
      if (entry.type === "patch.marker" && isRecord(entry.result) && typeof entry.result["patch_id"] === "string") {
        this.recordedPatches.set(entry.result["patch_id"], entry.result["patched"] === true);
      }
    }
    if (this.anchorMs === null && events.length > 0) {
      const first = events[0];
      if (first !== undefined) this.anchorMs = eventTimeMs(first);
    }
  }

  private noteHistoryEvent(ev: HistoryEventLike): void {
    this.historyEventCount += 1;
    if (ev.kind === "timer.fired.completed" && isRecord(ev.payload) && typeof ev.payload["timer_id"] === "string") {
      this.firedTimerIds.add(ev.payload["timer_id"]);
    }
    if (ev.event_id > this.lastKnownEventId) this.lastKnownEventId = ev.event_id;
    try {
      this.historyBytes += Buffer.byteLength(JSON.stringify(ev), "utf8");
    } catch {
      // Non-serializable history payloads are host data; ignore for usage accounting.
    }
  }

  private advanceAnchorFrom(entry: RecordedCommand): void {
    if (entry.recordedAtMs !== null) {
      this.anchorMs = this.anchorMs === null ? entry.recordedAtMs : Math.max(this.anchorMs, entry.recordedAtMs);
    }
  }

  private consumeQueueEntry(entry: RecordedCommand): void {
    this.replayIndex += 1;
    this.advanceAnchorFrom(entry);
    if (entry.ordinal !== undefined) {
      this.bumpOrdinal(entry.step_path, entry.type, entry.ordinal);
    } else {
      // No explicit ordinal recorded (M2-era entries): advance the per-(path,op)
      // counter by consumption count so post-replay live keys do not collide
      // with keys already used in the recorded prefix.
      const key = `${entry.step_path}\u0000${entry.type}`;
      this.ordinalCounters.set(key, (this.ordinalCounters.get(key) ?? 0) + 1);
    }
    // Composite commands bump their inner wire-op counters once so a later
    // live inner call at this path cannot reuse a recorded-prefix key.
    if (entry.type === "waitFor" || entry.type === "approval.request" || entry.type === "input.request") {
      for (const op of ["timer.start", "signal.wait", "approval.request", "input.request", "run.await"]) {
        const key = `${entry.step_path}\u0000${op}`;
        this.ordinalCounters.set(key, (this.ordinalCounters.get(key) ?? 0) + 1);
      }
    }
    // M4 composites: inner plain wires (counting/summarize/offload, stream
    // discovery) executed inside the recorded live fn must not reuse
    // ordinal 0 for a later live call at this path after replay.
    if (entry.type === "context.compact") {
      for (const op of ["model.count_tokens", "model.generate", "artifact.put", "artifact.list"]) {
        const key = `${entry.step_path}\u0000${op}`;
        this.ordinalCounters.set(key, (this.ordinalCounters.get(key) ?? 0) + 1);
      }
    }
    if (entry.type === "artifact.put") {
      const key = `${entry.step_path}\u0000artifact.list`;
      this.ordinalCounters.set(key, (this.ordinalCounters.get(key) ?? 0) + 1);
    }
  }

  private describeEntry(entry: RecordedCommand): string {
    return `${entry.type}@${entry.step_path}#ev${entry.eventId}`;
  }

  private fingerprintFor(type: string, stepPath: string, target: unknown): string {
    return fingerprintCommand({ type, step_path: stepPath, target });
  }

  /** Append a command.scheduled record (live only; no-op when recording unavailable). */
  private async recordCommand(payload: Record<string, unknown>): Promise<void> {
    if (!this.recordingEnabled) return;
    const stepPath = typeof payload["step_path"] === "string" ? payload["step_path"] : this.currentPath();
    // F1-proof keying: a recorded command's append is keyed by its own
    // fingerprint, so replaying the same append dedupes cleanly and a
    // different command at the same path can never collide (ordinal
    // seeding alone proved insufficient under crash overshoot).
    const fp = typeof payload["fingerprint"] === "string" ? payload["fingerprint"] : null;
    const phase = "result" in payload || "error" in payload ? "end" : "scheduled";
    const ord = typeof payload["ordinal"] === "number" ? payload["ordinal"] : null;
    const idempotencyKey =
      fp !== null && ord !== null
        ? sha256Hex(
            Buffer.from(
              [this.chainId, String(this.segmentSeq), "history.append", fp, phase, String(ord)].join("|"),
              "utf8",
            ),
          )
        : fp !== null
          ? sha256Hex(
              Buffer.from([this.chainId, String(this.segmentSeq), "history.append", fp, phase].join("|"), "utf8"),
            )
          : this.deriveKey("history.append", stepPath);
    await this.session.request(
      "history.append",
      { events: [{ kind: "command.scheduled", step_path: stepPath, payload }] },
      { stepPath, idempotencyKey, signal: this.abortSignal },
    );
  }

  /** Refresh the now-anchor + history counters from events appended since last seen. */
  async refreshAnchor(): Promise<void> {
    if (!this.historyReadable) return;
    if (this.anchorRefreshInFlight !== null) {
      await this.anchorRefreshInFlight;
      return;
    }
    const run = (async (): Promise<void> => {
      for (;;) {
        const page = await this.session.request<Record<string, unknown>>(
          "history.read",
          { after_event_seq: this.lastKnownEventId, limit: 100 },
          { signal: this.abortSignal },
        );
        const events = (Array.isArray(page["events"]) ? page["events"] : []) as HistoryEventLike[];
        for (const ev of events) {
          this.noteHistoryEvent(ev);
          const t = eventTimeMs(ev);
          if (t !== null) this.anchorMs = this.anchorMs === null ? t : Math.max(this.anchorMs, t);
        }
        if (page["has_more"] !== true || events.length === 0) break;
      }
    })();
    this.anchorRefreshInFlight = run;
    try {
      await run;
    } catch {
      // Anchor refresh is best-effort: recorded anchors stay authoritative.
    } finally {
      this.anchorRefreshInFlight = null;
    }
  }

  historyUsage(): HistoryUsage {
    const maxEvents = typeof this.limits["max_history_events"] === "number" ? (this.limits["max_history_events"] as number) : 0;
    const maxBytes = typeof this.limits["max_history_bytes"] === "number" ? (this.limits["max_history_bytes"] as number) : 0;
    const fraction = Math.max(
      maxEvents > 0 ? this.historyEventCount / maxEvents : 0,
      maxBytes > 0 ? this.historyBytes / maxBytes : 0,
    );
    return { events: this.historyEventCount, bytes: this.historyBytes, maxEvents, maxBytes, fraction };
  }

  /** True when every recorded command has been consumed (live frontier reached). */
  get atLiveFrontier(): boolean {
    return this.replayIndex >= this.queue.length;
  }

  /** Throw NondeterminismError if recorded commands remain unconsumed (04 §3.5). */
  assertFullyConsumed(): void {
    if (this.replayIndex < this.queue.length) {
      const head = this.queue[this.replayIndex];
      if (head !== undefined) {
        throw new NondeterminismError({
          expected: this.describeEntry(head),
          actual: "absent (run ended with unconsumed recorded commands)",
          stepPath: head.step_path,
          historyIndex: head.eventId,
        });
      }
    }
  }

  private async runRecordedCommand<T>(
    type: string,
    stepPath: string,
    target: unknown,
    live: () => Promise<T>,
    recordOpts?: { ordinal?: number },
  ): Promise<T> {
    const fingerprint = this.fingerprintFor(type, stepPath, target);
    if (!this.checkpointMode && this.replayIndex < this.queue.length) {
      const head = this.queue[this.replayIndex] as RecordedCommand;
      if (head.type !== type || head.fingerprint !== fingerprint) {
        throw new NondeterminismError({
          expected: this.describeEntry(head),
          actual: `${type}@${stepPath} fp=${fingerprint.slice(0, 12)}…`,
          stepPath,
          historyIndex: head.eventId,
        });
      }
      this.consumeQueueEntry(head);
      if (head.error !== undefined) {
        throw agentErrorFromWire(head.error);
      }
      return head.result as T;
    }
    // Live frontier.
    try {
      const result = await live();
      await this.recordCommand({
        type,
        step_path: stepPath,
        fingerprint,
        ...(recordOpts?.ordinal !== undefined ? { ordinal: recordOpts.ordinal } : {}),
        result,
      });
      // Advance the (path,type) ordinal past this invocation so repeated
      // peek-based commands (budget.query wire omits deriveKey) cannot
      // reuse ordinal 0 for a different result.
      if (recordOpts?.ordinal !== undefined) this.bumpOrdinal(stepPath, type, recordOpts.ordinal);
      await this.refreshAnchor();
      return result;
    } catch (err) {
      const agentErr = err instanceof AgentStoreError ? err : new AgentStoreError("internal", err instanceof Error ? err.message : String(err), { cause: err });
      await this.recordCommand({
        type,
        step_path: stepPath,
        fingerprint,
        ...(recordOpts?.ordinal !== undefined ? { ordinal: recordOpts.ordinal } : {}),
        error: agentErr.toWireBody(),
      }).catch(() => undefined);
      if (recordOpts?.ordinal !== undefined) this.bumpOrdinal(stepPath, type, recordOpts.ordinal);
      throw agentErr;
    }
  }

  // ------------------------------------------------------------ step

  async step<T>(name: string, fn: (stepCtx: StepContext) => Promise<T> | T, opts: StepOptions = {}): Promise<T> {
    if (name.trim() === "") {
      throw new InvalidArgumentError("step name must be non-empty");
    }
    const parentPath = this.currentPath();
    const beginTarget = { name, parent_step_path: parentPath };
    const beginFingerprint = this.fingerprintFor("step.begin", parentPath, beginTarget);

    // Replay path: consume begin + nested entries + matching end without running fn.
    // Checkpoint mode disables per-step memoization entirely (04 §2.2).
    if (!this.checkpointMode && this.replayIndex < this.queue.length) {
      const head = this.queue[this.replayIndex] as RecordedCommand;
      if (head.type !== "step.begin" || head.fingerprint !== beginFingerprint) {
        throw new NondeterminismError({
          expected: this.describeEntry(head),
          actual: `step.begin@${parentPath} fp=${beginFingerprint.slice(0, 12)}…`,
          stepPath: parentPath,
          historyIndex: head.eventId,
        });
      }
      const beginResult = head.result as { step_id: string; step_path: string } | undefined;
      if (beginResult === undefined || typeof beginResult.step_id !== "string" || typeof beginResult.step_path !== "string") {
        throw new NondeterminismError({
          expected: this.describeEntry(head),
          actual: "step.begin with unreadable recorded result",
          stepPath: parentPath,
          historyIndex: head.eventId,
        });
      }
      const stepPath = beginResult.step_path;
      this.consumeQueueEntry(head);
      // Scan to the matching step.end (depth-tracked), consuming nested entries.
      let depth = 0;
      let endEntry: RecordedCommand | null = null;
      while (this.replayIndex < this.queue.length) {
        const entry = this.queue[this.replayIndex] as RecordedCommand;
        this.consumeQueueEntry(entry);
        if (entry.type === "step.begin") depth += 1;
        else if (entry.type === "step.end") {
          if (depth === 0 && entry.step_path === stepPath) {
            endEntry = entry;
            break;
          }
          depth -= 1;
        }
      }
      if (endEntry !== null) {
        this.consumeDraws(endEntry.randomDraws ?? 0);
        if (endEntry.error !== undefined) throw agentErrorFromWire(endEntry.error);
        return endEntry.value as T;
      }
      // Partial step (crash mid-activity): frontier is inside the step.
      // Execute fn live under the recorded identity, then live step.end.
      return this.executeStepLive(name, fn, opts, beginResult, true);
    }

    // Live path.
    const beginResult = await this.runRecordedCommand<{ step_id: string; step_path: string }>(
      "step.begin",
      parentPath,
      beginTarget,
      async () => {
        const res = await this.session.request<Record<string, unknown>>(
          "step.begin",
          { name, parent_step_path: parentPath },
          { stepPath: parentPath, idempotencyKey: this.deriveKey("step.begin", parentPath), signal: this.abortSignal },
        );
        return { step_id: String(res["step_id"] ?? ""), step_path: String(res["step_path"] ?? "") };
      },
    );
    return this.executeStepLive(name, fn, opts, beginResult, false);
  }

  private async executeStepLive<T>(
    name: string,
    fn: (stepCtx: StepContext) => Promise<T> | T,
    opts: StepOptions,
    beginResult: { step_id: string; step_path: string },
    alreadyRecordedBegin: boolean,
  ): Promise<T> {
    const stepPath = beginResult.step_path;
    const stepCtx: StepContext = { stepPath, tools: this.tools, model: this.model };
    const maxAttempts = Math.max(1, opts.retry?.maxAttempts ?? 1);
    const nonRetryable = new Set(opts.retry?.nonRetryableErrors ?? []);
    const parentFrame = this.currentFrame();
    const stepFrame: ExecFrame = {
      ...parentFrame,
      path: stepPath,
      draws: { count: 0 },
      parent: parentFrame,
      stepDepth: parentFrame.stepDepth + 1,
    };
    let result: T | undefined;
    const failureRef: { current: AgentStoreError | null } = { current: null };
    try {
      await this.als.run(stepFrame, async () => {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            result = await fn(stepCtx);
            failureRef.current = null;
            break;
          } catch (err) {
            const agentErr = err instanceof AgentStoreError ? err : new StepFailedError(`step "${name}" failed`, { cause: err });
            failureRef.current = agentErr;
            const code = agentErr.code;
            if (attempt >= maxAttempts || nonRetryable.has(code) || !agentErr.retryable) {
              if (attempt < maxAttempts && agentErr.retryable && !nonRetryable.has(code)) {
                continue;
              }
              break;
            }
            // Retryable and attempts remain: re-execute fn (M2: no durable delay).
          }
        }
      });
    } finally {
      const failure = failureRef.current;
      const draws = stepFrame.draws.count;
      const outcome = failure !== null ? "failed" : "completed";
      const endTarget = { outcome };
      const endFingerprint = this.fingerprintFor("step.end", stepPath, endTarget);
      const endParams: Record<string, unknown> = { step_id: beginResult.step_id, outcome };
      if (failure === null) {
        try {
          endParams["result_summary"] = JSON.stringify(result ?? null).slice(0, 256);
        } catch {
          // Non-serializable results omit the summary (recorded value still appended below).
        }
      } else {
        endParams["error"] = failure.toWireBody();
      }
      const endPayload: Record<string, unknown> = {
        type: "step.end",
        step_path: stepPath,
        fingerprint: endFingerprint,
        randomDraws: draws,
      };
      if (failure !== null) endPayload["error"] = failure.toWireBody();
      else endPayload["value"] = result ?? null;
      try {
        await this.session.request("step.end", endParams, {
          stepPath,
          idempotencyKey: this.deriveKey("step.end", stepPath),
          signal: this.abortSignal,
        });
        await this.recordCommand(endPayload);
        await this.refreshAnchor();
      } catch (endErr) {
        if (failure === null) {
          throw endErr instanceof AgentStoreError
            ? endErr
            : new AgentStoreError("internal", `step.end failed for "${name}"`, { cause: endErr });
        }
        // Original failure takes precedence; end-of-step bookkeeping loss is secondary.
      }
      void alreadyRecordedBegin;
    }
    if (failureRef.current !== null) throw failureRef.current;
    return result as T;
  }

  // ------------------------------------------------------------ tools

  private async callTool<I2, O2>(ref: ToolRef<I2, O2>, input: I2, opts: ToolCallOptions = {}): Promise<O2> {
    const stepPath = this.currentPath();
    if (this.declaredTools !== undefined && this.declaredTools.length > 0) {
      const declared = this.declaredTools.some((t) => t.name === ref.name);
      if (!declared) {
        throw new PermissionDeniedError(`tool ${ref.name} is not declared by this agent`, { subcode: "tool_not_declared" });
      }
    }
    // Plain secret-branded data (e.g. a host result stamped ["secret"]) is
    // never a credential slot: only SecretHandles / $secret_ref objects may
    // carry secret material into a tool call (ADR-0014/0015, M5 taint audit).
    if (hasSecretBrandedData(input)) {
      throw new SecretExposureError(
        `secret-labelled data must not be sent to tool ${ref.name} as a plain argument; secret handles are only valid in declared credential slots`,
        { subcode: "secret_exposure", details: { sink: "tool.call", tool_id: ref.name } },
      );
    }
    // SecretHandles serialize to {$secret_ref} for declared credential
    // slots (ADR-0014); the host gateway enforces slot allowlists. The
    // transformed shape is what the declared input schema validates.
    const transformedInput = transformSecretHandles(input);
    const validatedInput = validateWithSchema(ref.input, transformedInput, `tool ${ref.name} input`);
    const advisoryLabels = this.advisoryLabelsOf(input);
    let wireKey: string;
    if (ref.idempotency === "idempotent_with_key") {
      if (opts.idempotencyKey === undefined || opts.idempotencyKey === "") {
        throw new InvalidArgumentError(`tool ${ref.name} requires an idempotencyKey`, { subcode: "idempotency_key_required" });
      }
      wireKey = sha256Hex(
        Buffer.from([this.runId, stepPath, "tool.call", ref.name, opts.idempotencyKey].join("|"), "utf8"),
      );
    } else {
      wireKey = this.deriveKey("tool.call", stepPath);
    }
    const argsJson = JSON.parse(JSON.stringify(validatedInput)) as unknown;
    // Fingerprint redacts $secret_ref handle ids: handles re-mint per attempt
    // (ADR-0014 §5, dedupe-exempt), so the id is volatile per-attempt data
    // (§3.4) and must not break replay matching. The live wire still carries
    // the real handle id for gateway slot resolution.
    const target = { tool_id: ref.name, args: this.redactSecretRefs(argsJson) };
    const raw = await this.runRecordedCommand<unknown>("tool.call", stepPath, target, async () => {
      const res = await this.session.request<Record<string, unknown>>(
        "tool.call",
        { tool_id: ref.name, args: argsJson, ...(advisoryLabels.length > 0 ? { labels: advisoryLabels } : {}) },
        {
          stepPath,
          idempotencyKey: wireKey,
          signal: this.abortSignal,
          labels: advisoryLabels,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        },
      );
      if (res["streaming"] === true) {
        throw new ToolFailedError(`tool ${ref.name} returned a streaming result; streaming tools are not in SDK M4`, { subcode: "streaming_unsupported" });
      }
      const resultLabels = Array.isArray(res["labels"]) ? (res["labels"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
      return { __raw: res["result"] ?? null, __labels: resultLabels };
    });
    try {
      const unwrapped =
        isRecord(raw) && "__raw" in raw && Array.isArray(raw["__labels"]) && Object.keys(raw).length === 2
          ? raw
          : { __raw: raw, __labels: [] as string[] };
      const validated = validateWithSchema(ref.output, unwrapped["__raw"], `tool ${ref.name} output`);
      const outLabels = Array.isArray(unwrapped["__labels"]) ? (unwrapped["__labels"] as string[]) : [];
      return brandValue(validated, outLabels);
    } catch (err) {
      if (err instanceof InvalidArgumentError) {
        throw new ToolFailedError(err.message, { subcode: "tool_output_invalid", cause: err });
      }
      throw err;
    }
  }

  // ------------------------------------------------------------ model

  private checkTier(tier: ModelTier): string {
    const canonical = canonicalTier(tier);
    if (this.declaredTiers !== undefined && this.declaredTiers.length > 0) {
      const allowed = this.declaredTiers.map((t) => canonicalTier(t as ModelTier));
      if (!allowed.includes(canonical)) {
        throw new PermissionDeniedError(`model tier "${tier}" is not declared by this agent`, { subcode: "model_tier_not_declared" });
      }
    }
    return canonical;
  }

  private toWireMessages(prompt: string | undefined, messages: ModelMessageLike[] | undefined): Array<Record<string, unknown>> {
    if (messages !== undefined && messages.length > 0) {
      return messages.map((m) => ({ role: m.role, content: m.content }));
    }
    return [{ role: "user", content: prompt ?? "" }];
  }

  private contentToText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (isRecord(part) && typeof part["text"] === "string" ? (part["text"] as string) : ""))
        .join("");
    }
    return content === null || content === undefined ? "" : String(content);
  }

  private async wireModelGenerate(
    stepPath: string,
    params: Record<string, unknown>,
    target: unknown,
    timeoutMs?: number,
    labels: string[] = [],
  ): Promise<{ text: string; usage?: UsageLike; labels: string[] }> {
    const wireParams = labels.length > 0 ? { ...params, labels } : params;
    const res = await this.runRecordedCommand<Record<string, unknown>>("model.generate", stepPath, target, async () => {
      const wire = await this.session.request<Record<string, unknown>>("model.generate", wireParams, {
        stepPath,
        idempotencyKey: this.deriveKey("model.generate", stepPath),
        signal: this.abortSignal,
        labels,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (wire["streaming"] === true) {
        throw new ModelFailedError("model.generate returned a streaming result; streaming is not in SDK M2", { subcode: "streaming_unsupported" });
      }
      // Recorded wrapper carries host response labels across replay (tool.call pattern).
      return { __raw: wire, __labels: this.strArray(wire["labels"]) };
    });
    const unwrapped =
      isRecord(res) && "__raw" in res && Array.isArray(res["__labels"]) && Object.keys(res).length === 2
        ? res
        : { __raw: res, __labels: [] as string[] };
    const wire = isRecord(unwrapped["__raw"]) ? (unwrapped["__raw"] as Record<string, unknown>) : {};
    const out: { text: string; usage?: UsageLike } = { text: this.contentToText(wire["content"]) };
    if (isRecord(wire["usage"])) out.usage = wire["usage"] as UsageLike;
    const respLabels = Array.isArray(unwrapped["__labels"])
      ? (unwrapped["__labels"] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    return { ...out, labels: respLabels };
  }

  /** Union of labels captured on context segments (already advisory-filtered at add time). */
  private segmentLabelsUnion(): string[] {
    const out = new Set<string>();
    for (const seg of this.contextSegments) {
      for (const l of seg.labels) out.add(l);
    }
    return [...out];
  }

  private effectiveModelMessages(args: { prompt?: string; messages?: ModelMessageLike[]; useContext?: boolean }): Array<Record<string, unknown>> {
    if (args.messages !== undefined && args.messages.length > 0) return this.toWireMessages(undefined, args.messages);
    if (args.prompt !== undefined) return this.toWireMessages(args.prompt, undefined);
    if (args.useContext === true && this.contextSegments.length > 0) {
      return this.contextMessages().map((s) => ({ role: s.role, content: s.content }));
    }
    return this.toWireMessages(args.prompt, args.messages);
  }

  private modelInputLabels(args: { prompt?: string; messages?: ModelMessageLike[]; useContext?: boolean }, messages: Array<Record<string, unknown>>): string[] {
    const labels = new Set<string>(this.advisoryLabelsOf(args.messages ?? args.prompt ?? ""));
    if (args.useContext === true && args.messages === undefined && args.prompt === undefined) {
      for (const l of this.segmentLabelsUnion()) labels.add(l);
    }
    for (const l of this.advisoryLabelsOf(messages)) labels.add(l);
    return [...labels];
  }

  private async modelGenerate(args: { tier: ModelTier; prompt?: string; messages?: ModelMessageLike[]; timeoutMs?: number; useContext?: boolean }): Promise<{ text: string; usage?: UsageLike }> {
    assertNoSecret(args.messages ?? args.prompt ?? "", "model.generate");
    const model = this.checkTier(args.tier);
    const messages = this.effectiveModelMessages(args);
    assertNoSecret(messages, "model.generate");
    const labels = this.modelInputLabels(args, messages);
    const stepPath = this.currentPath();
    const { text, usage, labels: respLabels } = await this.wireModelGenerate(stepPath, { model, messages }, { model, messages }, args.timeoutMs, labels);
    const out: { text: string; usage?: UsageLike } = usage !== undefined ? { text, usage } : { text };
    // Output inherits the join: input brands ∪ host response labels (never downgraded).
    return brandValue(out, [...new Set([...labels, ...respLabels])]);
  }

  private async modelCountTokens(args: { tier: ModelTier; text?: string; messages?: ModelMessageLike[]; timeoutMs?: number; labels?: string[] }): Promise<number> {
    assertNoSecret(args.messages ?? args.text ?? "", "model.count_tokens");
    const model = this.checkTier(args.tier);
    const hasText = typeof args.text === "string";
    const hasMessages = args.messages !== undefined && args.messages.length > 0;
    if (!hasText && !hasMessages) {
      throw new InvalidArgumentError("model.countTokens requires text or messages", { subcode: "validation_failed" });
    }
    const input: unknown = hasMessages ? this.toWireMessages(undefined, args.messages) : (args.text as string);
    const labels = [
      ...new Set([
        ...this.advisoryLabelsOf(args.messages ?? args.text ?? ""),
        ...this.advisoryLabelsOf(input),
        ...(args.labels ?? []),
      ]),
    ].filter((l) => VALID_LABELS.includes(l) && l !== "trusted" && l !== "secret");
    assertNoSecret(input, "model.count_tokens");
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "model.count_tokens");
    return this.runRecordedCommand<number>(
      "model.count_tokens",
      stepPath,
      { model, input },
      async () => this.countTokensPlainWire(model, input, stepPath, args.timeoutMs, labels),
      { ordinal },
    );
  }

  /** Plain (unrecorded) count wire — used inside composite recorded commands (compact). */
  private async countTokensPlainWire(model: string, input: unknown, stepPath: string, timeoutMs?: number, labels: string[] = []): Promise<number> {
    const res = await this.session.request<Record<string, unknown>>(
      "model.count_tokens",
      { model, input, ...(labels.length > 0 ? { labels } : {}) },
      {
        stepPath,
        idempotencyKey: this.deriveKey("model.count_tokens", stepPath),
        signal: this.abortSignal,
        labels,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    );
    const tokens = res["tokens"];
    if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 0) {
      throw new AgentStoreError("protocol_error", "model.count_tokens response carried no valid tokens count", { subcode: "missing_tokens" });
    }
    return tokens;
  }

  private async modelObject<O>(args: {
    tier: ModelTier;
    schema: SchemaLike<O>;
    prompt?: string;
    messages?: ModelMessageLike[];
    maxRepairAttempts?: number;
    timeoutMs?: number;
    useContext?: boolean;
  }): Promise<O> {
    assertNoSecret(args.messages ?? args.prompt ?? "", "model.object");
    const model = this.checkTier(args.tier);
    const baseLabelSet = new Set<string>(this.advisoryLabelsOf(args.messages ?? args.prompt ?? ""));
    if (args.useContext === true && args.messages === undefined && args.prompt === undefined) {
      for (const l of this.segmentLabelsUnion()) baseLabelSet.add(l);
    }
    const labels = [...baseLabelSet];
    // Convert once (throws UnsupportedSchemaError on unsupported Zod kinds).
    const responseSchema = zodToJsonSchema(args.schema as unknown);
    const maxRepair = Math.max(0, args.maxRepairAttempts ?? 2);
    let lastIssues: Array<{ path: string; message: string }> = [];
    for (let attempt = 0; attempt <= maxRepair; attempt += 1) {
      const baseMessages = this.effectiveModelMessages(args);
      const messages =
        attempt === 0
          ? baseMessages
          : [
              ...baseMessages,
              {
                role: "user" as const,
                content:
                  `Previous output failed validation:\n${lastIssues.map((i) => `- ${i.path || "<root>"}: ${i.message}`).join("\n")}\n` +
                  "Return only JSON matching the schema.",
              },
            ];
      const stepPath = this.currentPath();
      const params: Record<string, unknown> = { model, messages, response_schema: responseSchema };
      const target = { model, messages, response_schema: responseSchema };
      const attemptLabels = [...new Set([...labels, ...this.advisoryLabelsOf(messages)])];
      const { text, labels: respLabels } = await this.wireModelGenerate(stepPath, params, target, args.timeoutMs, attemptLabels);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text) as unknown;
      } catch {
        lastIssues = [{ path: "", message: "model output is not valid JSON" }];
        continue;
      }
      const parsed = args.schema.safeParse(parsedJson);
      if (parsed.success) return brandValue(parsed.data, [...new Set([...attemptLabels, ...respLabels])]);
      lastIssues = formatIssues(parsed.error.issues);
    }
    throw new ModelOutputInvalidError(
      `structured model output invalid after ${maxRepair} repair attempt(s): ${lastIssues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ")}`,
      lastIssues.map((i) => i.path),
    );
  }

  // ------------------------------------------------------------ observability / query

  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void {
    assertNoSecret(message, "log");
    if (fields !== undefined) assertNoSecret(fields, "log");
    const params: Record<string, unknown> = { level, message, step_path: this.currentPath() };
    if (fields !== undefined) params["fields"] = fields;
    void this.session
      .notify("log", params, { stepPath: this.currentPath(), labels: this.advisoryLabelsOf([message, fields ?? {}]) })
      .catch(() => undefined);
  }

  /** Invoke a registered query handler with a frozen minimal snapshot (M2 stub). */
  async invokeQuery(name: string, payload: unknown): Promise<unknown> {
    void payload;
    const handler = this.queryHandlers.get(name);
    if (handler === undefined) {
      throw new UnsupportedError(`unknown query handler: ${name}`, { subcode: "unknown_query" });
    }
    const snapshot: Record<string, unknown> = {
      status: "running",
      run_id: this.runId,
      attempt: this.meta.attempt,
      step_path: this.currentPath(),
    };
    Object.freeze(snapshot);
    return handler(snapshot);
  }

  hasQueryHandler(name: string): boolean {
    return this.queryHandlers.has(name);
  }

  get cancelled(): boolean {
    return this.abortSignal.aborted;
  }

  // ------------------------------------------------------------ notifications / pending waits (03 R-2)

  private registerWaiter(
    keys: string[],
    kind: string,
    signal?: AbortSignal,
  ): { promise: Promise<Record<string, unknown>>; waiter: PendingWaiter; cancelLocal: () => void } {
    let resolveFn: (v: Record<string, unknown>) => void = () => undefined;
    let rejectFn: (e: unknown) => void = () => undefined;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    promise.catch(() => undefined);
    const waiter: PendingWaiter = {
      keys: [...new Set(keys)],
      kind,
      settled: false,
      resolve: (v) => resolveFn(v as Record<string, unknown>),
      reject: (e) => rejectFn(e),
      cleanup: () => undefined,
    };
    const onAbort = (): void => {
      this.failWaiter(waiter, new CancelledError(`${kind} cancelled`));
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        queueMicrotask(onAbort);
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
    }
    for (const key of waiter.keys) {
      const list = this.waiters.get(key) ?? [];
      list.push(waiter);
      this.waiters.set(key, list);
      const buffered = this.earlyNotifications.get(key);
      if (buffered !== undefined && buffered.length > 0) {
        const params = buffered.shift() as Record<string, unknown>;
        this.settleWaiter(waiter, params);
        break;
      }
    }
    return {
      promise,
      waiter,
      cancelLocal: () => this.failWaiter(waiter, new CancelledError(`${kind} cancelled locally`)),
    };
  }

  private removeWaiter(waiter: PendingWaiter): void {
    waiter.cleanup();
    for (const key of waiter.keys) {
      const list = this.waiters.get(key);
      if (list !== undefined) {
        const next = list.filter((w) => w !== waiter);
        if (next.length === 0) this.waiters.delete(key);
        else this.waiters.set(key, next);
      }
    }
  }

  private settleWaiter(waiter: PendingWaiter, params: Record<string, unknown>): void {
    if (waiter.settled) return;
    waiter.settled = true;
    this.removeWaiter(waiter);
    waiter.resolve(params);
  }

  private failWaiter(waiter: PendingWaiter, err: unknown): void {
    if (waiter.settled) return;
    waiter.settled = true;
    this.removeWaiter(waiter);
    waiter.reject(err);
  }

  private resolveByKey(key: string, params: Record<string, unknown>, bufferIfNone = true): boolean {
    const list = this.waiters.get(key);
    const waiter = list?.find((w) => !w.settled);
    if (waiter !== undefined) {
      this.settleWaiter(waiter, params);
      return true;
    }
    if (bufferIfNone) {
      const buffered = this.earlyNotifications.get(key) ?? [];
      buffered.push(params);
      this.earlyNotifications.set(key, buffered);
    }
    return false;
  }

  private failByKey(key: string, err: unknown): boolean {
    const waiter = this.waiters.get(key)?.find((w) => !w.settled);
    if (waiter !== undefined) {
      this.failWaiter(waiter, err);
      return true;
    }
    return false;
  }

  /** Route a Host→Agent notification to pending waits / observers. Called by serve(). */
  handleNotification(msg: ArpMessageOut): void {
    const method = msg.method ?? "";
    const params = isRecord(msg.params) ? msg.params : {};
    switch (method) {
      case "cancel": {
        this.abortController.abort();
        return;
      }
      case "timer.fired": {
        const firedAt = typeof params["fired_at"] === "string" ? Date.parse(params["fired_at"]) : Number.NaN;
        if (Number.isFinite(firedAt)) {
          this.anchorMs = this.anchorMs === null ? firedAt : Math.max(this.anchorMs, firedAt);
        }
        const timerId = typeof params["timer_id"] === "string" ? params["timer_id"] : "";
        if (timerId !== "" && !this.resolveByKey(`timer:${timerId}`, params)) {
          this.resolveByKey(`wait:${timerId}`, params);
        }
        return;
      }
      case "signal.deliver": {
        const name = typeof params["signal_name"] === "string" ? params["signal_name"] : "";
        if (name !== "" && !this.resolveByKey(`signal:${name}`, params, false)) {
          this.signalBuffer.push({ name, params });
        }
        return;
      }
      case "approval.resolved": {
        const id = typeof params["approval_id"] === "string" ? params["approval_id"] : "";
        if (id !== "") this.resolveByKey(`approval:${id}`, params);
        return;
      }
      case "input.provided": {
        const id = typeof params["input_id"] === "string" ? params["input_id"] : "";
        if (id !== "") this.resolveByKey(`input:${id}`, params);
        return;
      }
      case "input.rejected": {
        const id = typeof params["input_id"] === "string" ? params["input_id"] : "";
        if (id !== "") this.resolveByKey(`input:${id}`, { ...params, __input_rejected: true });
        return;
      }
      case "child.completed": {
        const id = typeof params["child_run_id"] === "string" ? params["child_run_id"] : "";
        if (id !== "") this.resolveByKey(`child:${id}`, params);
        return;
      }
      case "trigger.fired": {
        const id = typeof params["trigger_id"] === "string" ? params["trigger_id"] : typeof params["id"] === "string" ? params["id"] : "";
        if (id !== "") {
          this.resolveByKey(`trigger:${id}`, params);
          this.dispatchTriggerHandler(params, id);
        }
        return;
      }
      case "wait.cancelled": {
        const waitId = typeof params["wait_id"] === "string" ? params["wait_id"] : "";
        if (waitId !== "") {
          this.failByKey(`wait:${waitId}`, new CancelledError("wait cancelled by host", { subcode: "wait_cancelled" }));
        }
        return;
      }
      case "budget.warning": {
        const snapshot = this.normalizeBudgetSnapshot(params["budget_snapshot"]);
        this.lastBudgetSnapshot = snapshot;
        for (const cb of this.budgetWarningCallbacks) {
          try {
            cb(snapshot, params["threshold"]);
          } catch {
            // Observer faults never fail the run.
          }
        }
        return;
      }
      case "history.warning": {
        for (const cb of this.historyWarningCallbacks) {
          try {
            cb(params);
          } catch {
            // Observer faults never fail the run.
          }
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * In-run trigger handler dispatch (M5 minimal): a handler registered in
   * THIS run via `trigger.register(spec, handler)` fires for `trigger.fired`
   * deliveries to this run, deduped by `event_id`. Canonical trigger flow is
   * host-spawned separate runs per trigger; handler registration does not
   * persist across runs (documented host assumption).
   */
  private dispatchTriggerHandler(params: Record<string, unknown>, triggerId: string): void {
    const handler = this.triggerHandlers.get(triggerId);
    if (handler === undefined) return;
    const eventId = typeof params["event_id"] === "string" && params["event_id"] !== "" ? (params["event_id"] as string) : undefined;
    if (eventId !== undefined) {
      const key = `${triggerId}:${eventId}`;
      if (this.triggerSeenEvents.has(key)) return;
      if (this.triggerSeenEvents.size >= 10000) this.triggerSeenEvents.clear();
      this.triggerSeenEvents.add(key);
    }
    const firedAt = typeof params["fired_at"] === "string" ? (params["fired_at"] as string) : undefined;
    const event: TriggerFiredEvent = {
      triggerId,
      ...(eventId !== undefined ? { eventId } : {}),
      ...(firedAt !== undefined ? { firedAt } : {}),
      payload: params["payload"] ?? null,
    };
    void Promise.resolve()
      .then(() => handler(event))
      .catch((err: unknown) => {
        try {
          this.log("error", "trigger handler failed", {
            trigger_id: triggerId,
            message: err instanceof Error ? err.message : String(err),
          });
        } catch {
          // Handler failure reporting must never crash the notification path.
        }
      });
  }

  /** Flush fire-and-forget records (patched markers) before terminal messages. */
  async flushPendingRecords(): Promise<void> {
    const pending = this.pendingPatchRecords.splice(0);
    if (pending.length > 0) await Promise.allSettled(pending);
  }

  // ------------------------------------------------------------ small helpers

  private firstString(...values: unknown[]): string | undefined {
    for (const v of values) {
      if (typeof v === "string" && v !== "") return v;
    }
    return undefined;
  }

  private jsonCloneChecked(value: unknown, what: string): unknown {
    try {
      return JSON.parse(JSON.stringify(value ?? null)) as unknown;
    } catch {
      throw new InvalidArgumentError(`${what} is not JSON-serializable`, { subcode: "validation_failed" });
    }
  }

  private normalizeTimeoutPolicy(policy: TimeoutPolicy | undefined, fallback: TimeoutPolicy): TimeoutPolicy {
    return policy ?? fallback;
  }

  private timeoutMsOf(opts: { timeoutMs?: number; timeout?: number }): number | undefined {
    const ms = opts.timeoutMs ?? opts.timeout;
    if (ms !== undefined && (!Number.isInteger(ms) || ms < 0)) {
      throw new InvalidArgumentError("timeoutMs must be a non-negative integer", { subcode: "validation_failed" });
    }
    return ms;
  }

  private async cancelWaitWire(waitId: string | undefined, timerId: string | undefined, stepPath: string): Promise<void> {
    const ops: Promise<unknown>[] = [];
    if (waitId !== undefined && waitId !== "" && waitId !== timerId) {
      ops.push(
        this.session.request("wait.cancel", { wait_id: waitId }, { stepPath, idempotencyKey: this.deriveKey("wait.cancel", stepPath) }).catch(() => undefined),
      );
    }
    if (timerId !== undefined && timerId !== "") {
      ops.push(
        this.session.request("timer.cancel", { timer_id: timerId }, { stepPath, idempotencyKey: this.deriveKey("timer.cancel", stepPath) }).catch(() => undefined),
      );
      if (waitId !== undefined && waitId !== "" && waitId === timerId) {
        // Timer waits share wait_id === timer_id in the simulator (03 R-2
        // group waits for timers are cancelled through the timer itself).
      }
    } else if (waitId !== undefined && waitId !== "" && waitId === timerId) {
      ops.push(
        this.session.request("wait.cancel", { wait_id: waitId }, { stepPath, idempotencyKey: this.deriveKey("wait.cancel", stepPath) }).catch(() => undefined),
      );
    }
    await Promise.allSettled(ops);
  }

  private async cancelTimer(timerId: string, stepPath: string): Promise<void> {
    if (timerId === "") return;
    await this.session
      .request("timer.cancel", { timer_id: timerId }, { stepPath, idempotencyKey: this.deriveKey("timer.cancel", stepPath) })
      .catch(() => undefined);
  }

  private async issueTimer(
    ms: number,
    groupId: string | undefined,
    stepPath: string,
  ): Promise<{ timerId: string; promise: Promise<Record<string, unknown>>; wakeAt?: string | undefined }> {
    const signal = this.effectiveSignal();
    const params: Record<string, unknown> = { delay_ms: ms };
    if (groupId !== undefined) params["group_id"] = groupId;
    const res = await this.session.request<Record<string, unknown>>("timer.start", params, {
      stepPath,
      idempotencyKey: this.deriveKey("timer.start", stepPath),
      signal,
    });
    const timerId = typeof res["timer_id"] === "string" ? res["timer_id"] : "";
    if (timerId === "") {
      throw new AgentStoreError("protocol_error", "timer.start response carried no timer_id", { subcode: "missing_timer_id" });
    }
    const reg = this.registerWaiter([`timer:${timerId}`, `wait:${timerId}`], "timer.start", signal);
    const wakeAt = this.firstString(res["wake_at"], res["scheduled_for"]);
    // F2: timer fired while this attempt was detached (crash between
    // host fire and SDK record). The notification will never re-fire;
    // resolve from recorded history instead of hanging.
    if (this.firedTimerIds.has(timerId)) {
      this.settleWaiter(reg.waiter, { timer_id: timerId, fired_at: wakeAt ?? null, replayed_from_history: true });
    }
    return { timerId, promise: reg.promise, wakeAt };
  }

  // ------------------------------------------------------------ timers (04 §5, 03 R-18)

  async sleep(ms: number, opts: SleepOptions = {}): Promise<void> {
    if (!Number.isInteger(ms) || ms < 0) {
      throw new InvalidArgumentError("sleep(ms) requires a non-negative integer millisecond duration", {
        subcode: "validation_failed",
      });
    }
    if (ms === 0) return; // emits no timer (04 §5.1)
    await this.sleepInternal(ms, opts);
  }

  async sleepUntil(at: number | string, opts: SleepOptions = {}): Promise<void> {
    const targetMs = typeof at === "number" ? at : Date.parse(at);
    if (!Number.isFinite(targetMs)) {
      throw new InvalidArgumentError("sleepUntil(at) requires an epoch-ms number or ISO-8601 instant", {
        subcode: "validation_failed",
      });
    }
    const delay = Math.ceil(targetMs - this.now());
    if (delay <= 0) return; // already past: no timer (04 §5.1)
    await this.sleepInternal(delay, opts);
  }

  private async sleepInternal(ms: number, opts: SleepOptions): Promise<Record<string, unknown>> {
    const threshold =
      opts.fastWaitThresholdMs ??
      (typeof this.limits["fast_wait_threshold_ms"] === "number" ? (this.limits["fast_wait_threshold_ms"] as number) : 5000);
    const fastWait = ms <= threshold;
    void fastWait; // host-park vs local-await is host-side state; SDK awaits timer.fired either way.
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "timer.start");
    return this.runRecordedCommand<Record<string, unknown>>(
      "timer.start",
      stepPath,
      { delay_ms: ms },
      async () => {
        const issued = await this.issueTimer(ms, undefined, stepPath);
        try {
          const fired = await issued.promise;
          return {
            timer_id: issued.timerId,
            wake_at: issued.wakeAt ?? null,
            fired_at: typeof fired["fired_at"] === "string" ? fired["fired_at"] : null,
            fast_wait: fastWait,
          };
        } catch (err) {
          await this.cancelTimer(issued.timerId, stepPath);
          throw err;
        }
      },
      { ordinal },
    );
  }

  // ------------------------------------------------------------ waits (04 §6, 03 R-2)

  timeout(ms: number): { kind: "timeout"; ms: number } {
    if (!Number.isInteger(ms) || ms < 0) {
      throw new InvalidArgumentError("ctx.timeout(ms) requires a non-negative integer", { subcode: "validation_failed" });
    }
    return { kind: "timeout", ms };
  }

  child(handle: ChildHandleLike | string): { kind: "child"; childRunId: string } {
    return { kind: "child", childRunId: this.childIdOf(handle) };
  }

  inputSource(id: string): { kind: "input"; inputId: string };
  inputSource(opts: InputRequestOptions<unknown>): { kind: "input"; request: InputRequestOptions<unknown> };
  inputSource(arg: string | InputRequestOptions<unknown>): { kind: "input"; inputId: string } | { kind: "input"; request: InputRequestOptions<unknown> } {
    return typeof arg === "string" ? { kind: "input", inputId: arg } : { kind: "input", request: arg };
  }

  private childIdOf(handle: unknown): string {
    if (typeof handle === "string" && handle !== "") return handle;
    if (isRecord(handle)) {
      for (const k of ["childRunId", "child_run_id", "runId", "run_id", "id"]) {
        if (typeof handle[k] === "string") return handle[k] as string;
      }
    }
    throw new InvalidArgumentError("child wait source requires a child run id or handle", { subcode: "validation_failed" });
  }

  private normalizeWaitSources(args: unknown[]): Array<Record<string, unknown>> {
    const flat: unknown[] = [];
    for (const arg of args) {
      if (Array.isArray(arg)) flat.push(...arg);
      else flat.push(arg);
    }
    const out: Array<Record<string, unknown>> = [];
    for (const item of flat) {
      if (typeof item === "string") {
        out.push({ kind: "signal", name: item });
        continue;
      }
      if (!isRecord(item)) {
        throw new InvalidArgumentError("unsupported waitFor source shape", { subcode: "validation_failed" });
      }
      const kind = typeof item["kind"] === "string" ? (item["kind"] as string) : undefined;
      if (kind !== undefined) {
        out.push({ ...item, kind });
        continue;
      }
      if (typeof item["name"] === "string" && ("payload" in item || "schema" in item)) {
        out.push({ kind: "signal", name: item["name"], ref: item });
        continue;
      }
      let matched = false;
      for (const k of ["signal", "approval", "input", "child", "timeout", "trigger", "timer"] as const) {
        if (k in item) {
          out.push({ kind: k, [k]: item[k] });
          matched = true;
          break;
        }
      }
      if (!matched) {
        throw new InvalidArgumentError("unsupported waitFor source shape", { subcode: "validation_failed" });
      }
    }
    return out;
  }

  private waitSourceDescriptor(src: Record<string, unknown>): Record<string, unknown> {
    const kind = String(src["kind"] ?? "");
    switch (kind) {
      case "signal": {
        const ref = isRecord(src["ref"]) ? src["ref"] : undefined;
        const name = typeof src["name"] === "string" ? src["name"] : typeof src["signal"] === "string" ? src["signal"] : ref !== undefined && typeof ref["name"] === "string" ? ref["name"] : "";
        return { kind: "signal", name };
      }
      case "approval": {
        const req = isRecord(src["request"]) ? src["request"] : isRecord(src["approval"]) ? src["approval"] : undefined;
        const id = typeof src["approvalId"] === "string" ? src["approvalId"] : typeof src["id"] === "string" ? src["id"] : typeof src["approval"] === "string" ? src["approval"] : undefined;
        return { kind: "approval", ...(id !== undefined ? { approval_id: id } : {}), ...(req !== undefined ? { request: this.approvalDescriptor(req) } : {}) };
      }
      case "input": {
        const req = isRecord(src["request"]) ? src["request"] : isRecord(src["input"]) ? src["input"] : undefined;
        const id = typeof src["inputId"] === "string" ? src["inputId"] : typeof src["id"] === "string" ? src["id"] : typeof src["input"] === "string" ? src["input"] : undefined;
        return { kind: "input", ...(id !== undefined ? { input_id: id } : {}), ...(req !== undefined ? { title: String(req["title"] ?? ""), key: String(req["key"] ?? "") } : {}) };
      }
      case "child": {
        const id = this.childIdOf(src["handle"] ?? src["child"] ?? src["childRunId"] ?? src["child_run_id"] ?? src["id"]);
        return { kind: "child", child_run_id: id };
      }
      case "timeout":
      case "timer": {
        const raw = src["timeout"] ?? src["ms"];
        const ms = typeof raw === "number" ? raw : isRecord(raw) && typeof raw["ms"] === "number" ? (raw["ms"] as number) : Number.NaN;
        return { kind: "timeout", ms };
      }
      case "trigger": {
        const id = typeof src["triggerId"] === "string" ? src["triggerId"] : typeof src["id"] === "string" ? src["id"] : typeof src["trigger"] === "string" ? src["trigger"] : "";
        return { kind: "trigger", trigger_id: id };
      }
      default:
        throw new InvalidArgumentError(`unknown wait source kind: ${kind}`, { subcode: "validation_failed" });
    }
  }

  private async issueWaitSource(
    src: Record<string, unknown>,
    groupId: string | undefined,
    stepPath: string,
  ): Promise<{ result: Promise<WaitResult>; waitId?: string | undefined; timerId?: string | undefined; cancelLocal: () => void }> {
    const desc = this.waitSourceDescriptor(src);
    const kind = String(desc["kind"]);
    const signal = this.effectiveSignal();
    const wireGroup = groupId !== undefined ? { group_id: groupId } : {};
    const noCancel = (): void => undefined;

    if (kind === "signal") {
      const name = String(desc["name"] ?? "");
      if (name === "") throw new InvalidArgumentError("signal wait source requires a signal name", { subcode: "validation_failed" });
      const refRaw = isRecord(src["ref"]) ? src["ref"] : isRecord(src["signal"]) ? src["signal"] : undefined;
      const schema = refRaw !== undefined ? (refRaw["payload"] ?? refRaw["schema"]) as SchemaLike<unknown> | undefined : undefined;
      const ack = await this.session.request<Record<string, unknown>>(
        "signal.wait",
        { signal_name: name, ...wireGroup },
        { stepPath, idempotencyKey: this.deriveKey("signal.wait", stepPath), signal },
      );
      const waitId = typeof ack["wait_id"] === "string" ? ack["wait_id"] : undefined;
      const finish = (payload: unknown): WaitResult => ({
        source_kind: "signal",
        source_id: name,
        value: schema !== undefined ? validateWithSchema(schema, payload, `signal ${name} payload`) : payload,
      });
      if (ack["status"] === "delivered" || "payload" in ack) {
        return { result: Promise.resolve(finish(ack["payload"] ?? null)), waitId, cancelLocal: noCancel };
      }
      const keys = [`signal:${name}`, ...(waitId !== undefined ? [`wait:${waitId}`] : [])];
      const reg = this.registerWaiter(keys, "signal.wait", signal);
      const bufferedIdx = this.signalBuffer.findIndex((b) => b.name === name);
      if (bufferedIdx >= 0) {
        const buffered = this.signalBuffer.splice(bufferedIdx, 1)[0] as { name: string; params: Record<string, unknown> };
        this.settleWaiter(reg.waiter, buffered.params);
      }
      return {
        result: reg.promise.then((params) => finish(params["payload"] ?? null)),
        waitId,
        cancelLocal: reg.cancelLocal,
      };
    }

    if (kind === "timeout") {
      const ms = desc["ms"] as number;
      if (!Number.isInteger(ms) || ms < 0) throw new InvalidArgumentError("timeout wait source requires a non-negative integer ms", { subcode: "validation_failed" });
      const issued = await this.issueTimer(ms, groupId, stepPath);
      return {
        result: issued.promise.then((fired) => ({
          source_kind: "timeout" as const,
          source_id: issued.timerId,
          value: {
            timer_id: issued.timerId,
            fired_at: typeof fired["fired_at"] === "string" ? fired["fired_at"] : null,
            wake_at: issued.wakeAt ?? (typeof fired["wake_at"] === "string" ? fired["wake_at"] : null),
          },
        })),
        timerId: issued.timerId,
        cancelLocal: noCancel,
      };
    }

    if (kind === "approval") {
      const reqRaw = isRecord(src["request"]) ? src["request"] : isRecord(src["approval"]) ? src["approval"] : undefined;
      if (reqRaw !== undefined) {
        const opts = reqRaw as unknown as ApprovalRequestOptions;
        const issued = await this.issueApproval(opts, this.stableApprovalKey(opts, stepPath), undefined, groupId, stepPath);
        return {
          result: issued.promise.then((outcome) =>
            outcome.kind === "timeout"
              ? { source_kind: "approval" as const, source_id: issued.approvalId, value: { decision: "timed_out" } }
              : { source_kind: "approval" as const, source_id: issued.approvalId, value: outcome.params },
          ),
          waitId: issued.waitId,
          timerId: issued.timerId,
          cancelLocal: noCancel,
        };
      }
      const id = String(desc["approval_id"] ?? "");
      if (id === "") throw new InvalidArgumentError("approval wait source requires an approval id or request options", { subcode: "validation_failed" });
      const reg = this.registerWaiter([`approval:${id}`], "approval.request", signal);
      return {
        result: reg.promise.then((params) => ({ source_kind: "approval" as const, source_id: id, value: params })),
        cancelLocal: reg.cancelLocal,
      };
    }

    if (kind === "input") {
      const reqRaw = isRecord(src["request"]) ? src["request"] : isRecord(src["input"]) ? src["input"] : undefined;
      if (reqRaw !== undefined) {
        const opts = reqRaw as unknown as InputRequestOptions<unknown>;
        const issued = await this.issueInputRound(opts, this.stableInputKey(opts, stepPath), this.timeoutMsOf(opts), [], undefined, 0, undefined, stepPath);
        return {
          result: issued.promise.then((outcome) => {
            if (outcome.kind === "timeout") return { source_kind: "input" as const, source_id: issued.inputId, value: { decision: "timed_out" } };
            if (outcome.kind === "rejected") return { source_kind: "input" as const, source_id: issued.inputId, value: { decision: "rejected", field_errors: outcome.fieldErrors } };
            return { source_kind: "input" as const, source_id: issued.inputId, value: outcome.value };
          }),
          waitId: issued.waitId,
          timerId: issued.timerId,
          cancelLocal: noCancel,
        };
      }
      const id = String(desc["input_id"] ?? "");
      if (id === "") throw new InvalidArgumentError("input wait source requires an input id or request options", { subcode: "validation_failed" });
      const reg = this.registerWaiter([`input:${id}`], "input.request", signal);
      return {
        result: reg.promise.then((params) => ({ source_kind: "input" as const, source_id: id, value: params["value"] ?? null })),
        cancelLocal: reg.cancelLocal,
      };
    }

    if (kind === "child") {
      const childRunId = String(desc["child_run_id"] ?? "");
      const ack = await this.session.request<Record<string, unknown>>(
        "run.await",
        { child_run_id: childRunId, ...wireGroup },
        { stepPath, idempotencyKey: this.deriveKey("run.await", stepPath), signal },
      );
      const waitId = typeof ack["wait_id"] === "string" ? ack["wait_id"] : undefined;
      const status = typeof ack["status"] === "string" ? ack["status"] : "";
      if (status === "completed" || status === "failed" || status === "cancelled") {
        return {
          result: Promise.resolve({
            source_kind: "child" as const,
            source_id: childRunId,
            value: { child_run_id: childRunId, status, outcome: ack["outcome"] ?? ack["output"] ?? null, ...(ack["error"] !== undefined ? { error: ack["error"] } : {}) },
          }),
          waitId,
          cancelLocal: noCancel,
        };
      }
      const reg = this.registerWaiter([`child:${childRunId}`, ...(waitId !== undefined ? [`wait:${waitId}`] : [])], "run.await", signal);
      return {
        result: reg.promise.then((params) => ({ source_kind: "child" as const, source_id: childRunId, value: params })),
        waitId,
        cancelLocal: reg.cancelLocal,
      };
    }

    if (kind === "trigger") {
      const id = String(desc["trigger_id"] ?? "");
      if (id === "") throw new InvalidArgumentError("trigger wait source requires a trigger id", { subcode: "validation_failed" });
      const reg = this.registerWaiter([`trigger:${id}`], "trigger.fired", signal);
      return {
        result: reg.promise.then((params) => ({ source_kind: "trigger" as const, source_id: id, value: params })),
        cancelLocal: reg.cancelLocal,
      };
    }

    throw new InvalidArgumentError(`unknown wait source kind: ${kind}`, { subcode: "validation_failed" });
  }

  async waitFor(...args: unknown[]): Promise<WaitResult> {
    const sources = this.normalizeWaitSources(args);
    if (sources.length === 0) {
      throw new InvalidArgumentError("waitFor requires at least one source", { subcode: "validation_failed" });
    }
    const descriptors = sources.map((s) => this.waitSourceDescriptor(s));
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "waitFor");
    return this.runRecordedCommand<WaitResult>(
      "waitFor",
      stepPath,
      descriptors,
      async () => {
        const groupId = descriptors.length > 1 ? this.deriveKey("wait.group", stepPath) : undefined;
        const handles: Array<{ result: Promise<WaitResult>; waitId?: string | undefined; timerId?: string | undefined; cancelLocal: () => void }> = [];
        for (const src of sources) {
          handles.push(await this.issueWaitSource(src, groupId, stepPath));
        }
        const wrapped = handles.map((h) => h.result.then((v) => ({ handle: h, value: v })));
        const cancelHandle = async (h: (typeof handles)[number]): Promise<void> => {
          h.cancelLocal();
          const wid = h.waitId;
          const tid = h.timerId;
          if (wid !== undefined || tid !== undefined) {
            await this.cancelWaitWire(wid, tid, stepPath);
          }
        };
        let winner: { handle: (typeof handles)[number]; value: WaitResult };
        try {
          winner = await Promise.race(wrapped);
        } catch (err) {
          await Promise.allSettled(handles.map(cancelHandle));
          throw err;
        }
        for (const h of handles) {
          if (h !== winner.handle) {
            await cancelHandle(h);
          }
        }
        return winner.value;
      },
      { ordinal },
    );
  }

  // ------------------------------------------------------------ signals (05 §5.3)

  private async signalSend<P>(ref: SignalRef<P> | string, payload: P): Promise<void> {
    const name = typeof ref === "string" ? ref : ref.name;
    const schema = typeof ref === "string" ? undefined : (ref.payload ?? ref.schema);
    assertNoSecret(payload, "signal.send");
    // Deep-scan the ORIGINAL payload: brands are lost by validation/clone below.
    const labels = this.advisoryLabelsOf(payload);
    const validated = schema !== undefined ? validateWithSchema(schema, payload, `signal ${name} payload`) : payload;
    const stepPath = this.currentPath();
    const payloadJson = this.jsonCloneChecked(validated, `signal ${name} payload`);
    const ordinal = this.peekOrdinal(stepPath, "signal.send");
    await this.runRecordedCommand<Record<string, unknown>>(
      "signal.send",
      stepPath,
      { signal_name: name, payload: payloadJson },
      async () => {
        const res = await this.session.request<Record<string, unknown>>(
          "signal.send",
          { signal_name: name, target: { kind: "self" }, payload: payloadJson, ...(labels.length > 0 ? { labels } : {}) },
          { stepPath, idempotencyKey: this.deriveKey("signal.send", stepPath), signal: this.effectiveSignal(), labels },
        );
        return res;
      },
      { ordinal },
    );
  }

  private async signalWaitFor<P>(ref: SignalRef<P>, opts?: { timeoutMs?: number }): Promise<P> {
    const sources: WaitSource[] = [ref as SignalRef<unknown>];
    if (opts?.timeoutMs !== undefined) sources.push({ kind: "timeout", ms: opts.timeoutMs });
    const result = await this.waitFor(sources);
    if (result.source_kind !== "signal") {
      throw new WaitTimeoutError(`signal ${ref.name} did not arrive before the wait timeout`, {
        subcode: "wait_timeout",
        details: { signal_name: ref.name },
      });
    }
    return result.value as P;
  }

  // ------------------------------------------------------------ approvals (05 §5.1, 03 R-2)

  private stableApprovalKey(opts: ApprovalRequestOptions, stepPath: string): string {
    const n = this.approvalCallCounts.get(stepPath) ?? 0;
    this.approvalCallCounts.set(stepPath, n + 1);
    return opts.key ?? `approval:${stepPath}:${n}`;
  }

  private stableInputKey<T>(opts: InputRequestOptions<T>, stepPath: string): string {
    const n = this.inputCallCounts.get(stepPath) ?? 0;
    this.inputCallCounts.set(stepPath, n + 1);
    return opts.key ?? `input:${stepPath}:${n}`;
  }

  private approvalActionsWire(actions: ApprovalActionDef[] | undefined): Array<Record<string, unknown>> | undefined {
    if (actions === undefined) return undefined;
    return actions.map((a) => {
      const out: Record<string, unknown> = { id: a.id, label: a.label, kind: a.kind };
      if (a.editSchema !== undefined) {
        const editSchema = zodToJsonSchema(a.editSchema as unknown);
        out["edit_schema"] = editSchema;
      }
      return out;
    });
  }

  private approvalDescriptor(req: Record<string, unknown>): Record<string, unknown> {
    const actions = Array.isArray(req["actions"])
      ? (req["actions"] as Array<Record<string, unknown>>).map((a) => ({
          id: String(a["id"] ?? ""),
          label: String(a["label"] ?? ""),
          kind: String(a["kind"] ?? ""),
          ...(a["editSchema"] !== undefined ? { edit_schema: zodToJsonSchema(a["editSchema"]) } : {}),
          ...(isRecord(a["edit_schema"]) ? { edit_schema: a["edit_schema"] } : {}),
        }))
      : [];
    return {
      title: String(req["title"] ?? ""),
      preview: String(req["preview"] ?? ""),
      risk: String(req["risk"] ?? ""),
      key: String(req["key"] ?? ""),
      actions,
    };
  }

  private async issueApproval(
    opts: ApprovalRequestOptions,
    stableKey: string,
    timeoutOverride: number | undefined,
    groupId: string | undefined,
    stepPath: string,
  ): Promise<{
    approvalId: string;
    waitId?: string | undefined;
    timerId?: string | undefined;
    promise: Promise<{ kind: "notification"; params: Record<string, unknown> } | { kind: "timeout" }>;
  }> {
    const timeoutMs = timeoutOverride ?? this.timeoutMsOf(opts);
    const policy = this.normalizeTimeoutPolicy(opts.onTimeout, "throw");
    const effectiveGroup = groupId ?? (timeoutMs !== undefined ? this.deriveKey("wait.group", stepPath) : undefined);
    const preview = opts.preview;
    const params: Record<string, unknown> = {
      prompt: opts.prompt ?? opts.title,
      title: opts.title,
    };
    if (opts.description !== undefined) params["description"] = opts.description;
    params["note"] = opts.note ?? opts.description ?? null;
    params["preview"] = preview;
    params["preview_sha256"] = sha256Hex(Buffer.from(preview, "utf8"));
    if (opts.risk !== undefined) params["risk"] = opts.risk;
    params["risk_summary"] = opts.riskSummary ?? opts.risk ?? null;
    if (opts.affectedResources !== undefined) params["affected_resources"] = [...opts.affectedResources];
    if (opts.scopes !== undefined) params["scopes"] = [...opts.scopes];
    const actionsWire = this.approvalActionsWire(opts.actions);
    if (actionsWire !== undefined) params["actions"] = actionsWire;
    if (opts.approvalId !== undefined) params["approval_id"] = opts.approvalId;
    params["key"] = stableKey;
    params["approval_key"] = stableKey;
    if (timeoutMs !== undefined) params["timeout_ms"] = timeoutMs;
    params["on_timeout"] = policy;
    if (effectiveGroup !== undefined) params["group_id"] = effectiveGroup;

    const wireKey = opts.key !== undefined ? this.deriveCallerKey("approval.request", stepPath, opts.key) : this.deriveKey("approval.request", stepPath);
    const signal = this.effectiveSignal();
    const ack = await this.session.request<Record<string, unknown>>("approval.request", params, {
      stepPath,
      idempotencyKey: wireKey,
      signal,
    });
    const approvalId = typeof ack["approval_id"] === "string" ? ack["approval_id"] : (opts.approvalId ?? "");
    const waitId = typeof ack["wait_id"] === "string" ? ack["wait_id"] : undefined;
    if (typeof ack["decision"] === "string") {
      return {
        approvalId,
        waitId,
        promise: Promise.resolve({ kind: "notification" as const, params: { approval_id: approvalId, ...ack } }),
      };
    }
    const reg = this.registerWaiter(
      [`approval:${approvalId}`, ...(waitId !== undefined ? [`wait:${waitId}`] : [])],
      "approval.request",
      signal,
    );
    let timer: { timerId: string; promise: Promise<Record<string, unknown>> } | undefined;
    if (timeoutMs !== undefined) {
      timer = await this.issueTimer(timeoutMs, effectiveGroup, stepPath);
    }
    const promise = (async (): Promise<{ kind: "notification"; params: Record<string, unknown> } | { kind: "timeout" }> => {
      if (timer === undefined) {
        const params2 = await reg.promise;
        return { kind: "notification", params: params2 };
      }
      const raced = await Promise.race([
        reg.promise.then((p) => ({ winner: "approval" as const, params: p })),
        timer.promise.then((p) => ({ winner: "timer" as const, params: p })),
      ]);
      if (raced.winner === "timer") {
        await this.cancelWaitWire(waitId, undefined, stepPath);
        return { kind: "timeout" };
      }
      await this.cancelWaitWire(timer.timerId, timer.timerId, stepPath);
      return { kind: "notification", params: raced.params };
    })();
    return { approvalId, waitId, timerId: timer?.timerId, promise };
  }

  private mapApprovalOutcome(params: Record<string, unknown>, opts: ApprovalRequestOptions): ApprovalResult {
    const decision = typeof params["decision"] === "string" ? (params["decision"] as string) : "approved";
    const approvalId = typeof params["approval_id"] === "string" ? (params["approval_id"] as string) : undefined;
    const decidedAtMs =
      typeof params["decided_at_ms"] === "number"
        ? (params["decided_at_ms"] as number)
        : typeof params["decidedAtMs"] === "number"
          ? (params["decidedAtMs"] as number)
          : typeof params["decided_at"] === "string" && Number.isFinite(Date.parse(params["decided_at"]))
            ? Date.parse(params["decided_at"] as string)
            : undefined;
    const base: ApprovalResult = {
      decision: "approved",
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(typeof params["action_id"] === "string" ? { actionId: params["action_id"] as string } : typeof params["actionId"] === "string" ? { actionId: params["actionId"] as string } : {}),
      ...(typeof params["decided_by"] === "string" ? { decidedBy: params["decided_by"] as string } : {}),
      ...(decidedAtMs !== undefined ? { decidedAtMs } : {}),
      ...(typeof params["reason"] === "string" ? { reason: params["reason"] as string } : {}),
    };
    if (decision === "approved") return { ...base, decision: "approved" };
    if (decision === "edited") {
      const editedInput = params["edited_input"] ?? params["editedInput"] ?? params["value"] ?? null;
      const editAction = opts.actions?.find((a) => a.kind === "edit");
      const validated =
        editAction?.editSchema !== undefined
          ? validateWithSchema(editAction.editSchema, editedInput, "approval edited input")
          : editedInput;
      return { ...base, decision: "edited", editedInput: validated };
    }
    if (decision === "denied") {
      if (opts.onDenied === "return") return { ...base, decision: "denied" };
      throw new ApprovalDeniedError("approval was denied", {
        subcode: "approval_denied",
        details: { approval_id: approvalId ?? null, ...(typeof params["reason"] === "string" ? { reason: params["reason"] } : {}) },
      });
    }
    if (decision === "expired") {
      throw new ApprovalExpiredError("approval expired before a decision", {
        subcode: "approval_expired",
        details: { approval_id: approvalId ?? null },
      });
    }
    return { ...base, decision: "approved" };
  }

  private approvalTimeoutOutcome(policy: TimeoutPolicy, opts: ApprovalRequestOptions): ApprovalResult {
    if (policy === "deny" || policy === "return_timeout" || policy === "return") {
      return { decision: "timed_out" };
    }
    if (policy === "escalate") {
      throw new ApprovalTimeoutError("approval timed out and was escalated", {
        subcode: "approval_escalated",
        details: { key: opts.key ?? null },
      });
    }
    throw new ApprovalTimeoutError("approval request timed out", {
      subcode: "approval_timeout",
      details: { key: opts.key ?? null },
    });
  }

  async approvalRequest(opts: ApprovalRequestOptions): Promise<ApprovalResult> {
    if (typeof opts.title !== "string" || opts.title === "" || typeof opts.preview !== "string" || opts.preview === "") {
      throw new InvalidArgumentError("approval.request requires a non-empty title and preview", { subcode: "validation_failed" });
    }
    const stepPath = this.currentPath();
    const stableKey = this.stableApprovalKey(opts, stepPath);
    const timeoutMs = this.timeoutMsOf(opts);
    const policy = this.normalizeTimeoutPolicy(opts.onTimeout, "throw");
    const target: Record<string, unknown> = {
      key: stableKey,
      title: opts.title,
      description: opts.description ?? null,
      note: opts.note ?? null,
      preview: opts.preview,
      preview_sha256: sha256Hex(Buffer.from(opts.preview, "utf8")),
      risk: opts.risk ?? null,
      affected_resources: opts.affectedResources ?? null,
      actions: this.approvalActionsWire(opts.actions) ?? null,
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
      on_timeout: policy,
    };
    const ordinal = this.peekOrdinal(stepPath, "approval.request");
    return this.runRecordedCommand<ApprovalResult>(
      "approval.request",
      stepPath,
      target,
      async () => {
        const issued = await this.issueApproval(opts, stableKey, timeoutMs, undefined, stepPath);
        const outcome = await issued.promise;
        if (outcome.kind === "timeout") return this.approvalTimeoutOutcome(policy, opts);
        return this.mapApprovalOutcome(outcome.params, opts);
      },
      { ordinal },
    );
  }

  // ------------------------------------------------------------ structured input (05 §5.2)

  private normalizeFieldErrors(params: Record<string, unknown>): Array<{ path: string; message: string }> {
    const raw = params["field_errors"] ?? params["validation_errors"] ?? params["errors"] ?? params["issues"];
    if (!Array.isArray(raw)) return [{ path: "", message: "input was rejected" }];
    return raw.map((e) => {
      if (isRecord(e)) {
        return {
          path: typeof e["path"] === "string" ? e["path"] : typeof e["field"] === "string" ? e["field"] : "",
          message: typeof e["message"] === "string" ? e["message"] : typeof e["error"] === "string" ? e["error"] : "invalid input",
        };
      }
      return { path: "", message: String(e) };
    });
  }

  private async issueInputRound<T>(
    opts: InputRequestOptions<T>,
    stableKey: string,
    timeoutMs: number | undefined,
    fieldErrors: Array<{ path: string; message: string }>,
    previousValue: unknown,
    round: number,
    groupId: string | undefined,
    stepPath: string,
  ): Promise<{
    inputId: string;
    waitId?: string | undefined;
    timerId?: string | undefined;
    promise: Promise<
      | { kind: "provided"; value: unknown }
      | { kind: "timeout" }
      | { kind: "rejected"; fieldErrors: Array<{ path: string; message: string }>; value?: unknown }
    >;
  }> {
    const formJson = zodToJsonSchema(opts.form as unknown);
    const effectiveGroup = groupId ?? (timeoutMs !== undefined ? this.deriveKey("wait.group", stepPath) : undefined);
    const params: Record<string, unknown> = {
      prompt: opts.prompt ?? opts.title,
      title: opts.title,
    };
    if (opts.description !== undefined) params["description"] = opts.description;
    params["input_schema"] = formJson;
    params["form_schema"] = formJson;
    params["key"] = stableKey;
    params["input_key"] = stableKey;
    if (timeoutMs !== undefined) params["timeout_ms"] = timeoutMs;
    params["on_timeout"] = this.normalizeTimeoutPolicy(opts.onTimeout, "throw");
    if (effectiveGroup !== undefined) params["group_id"] = effectiveGroup;
    if (fieldErrors.length > 0) {
      params["validation_errors"] = fieldErrors;
      params["field_errors"] = fieldErrors;
    }
    if (previousValue !== undefined) params["previous_value"] = this.jsonCloneChecked(previousValue, "previous input value");

    const wireKey =
      opts.key !== undefined
        ? this.deriveCallerKey("input.request", stepPath, `${opts.key}:round:${round}`)
        : this.deriveKey("input.request", stepPath);
    const signal = this.effectiveSignal();
    const ack = await this.session.request<Record<string, unknown>>("input.request", params, {
      stepPath,
      idempotencyKey: wireKey,
      signal,
    });
    const inputId = typeof ack["input_id"] === "string" ? ack["input_id"] : "";
    const waitId = typeof ack["wait_id"] === "string" ? ack["wait_id"] : inputId === "" ? undefined : inputId;
    if (typeof ack["decision"] === "string" && ack["decision"] === "rejected") {
      return {
        inputId,
        waitId,
        promise: Promise.resolve({ kind: "rejected" as const, fieldErrors: this.normalizeFieldErrors(ack) }),
      };
    }
    if (ack["status"] === "provided" || "value" in ack) {
      return { inputId, waitId, promise: Promise.resolve({ kind: "provided" as const, value: ack["value"] ?? null }) };
    }
    const reg = this.registerWaiter(
      [`input:${inputId}`, ...(waitId !== undefined ? [`wait:${waitId}`] : [])],
      "input.request",
      signal,
    );
    let timer: { timerId: string; promise: Promise<Record<string, unknown>> } | undefined;
    if (timeoutMs !== undefined) {
      timer = await this.issueTimer(timeoutMs, effectiveGroup, stepPath);
    }
    const promise = (async (): Promise<
      | { kind: "provided"; value: unknown }
      | { kind: "timeout" }
      | { kind: "rejected"; fieldErrors: Array<{ path: string; message: string }>; value?: unknown }
    > => {
      const classify = (p: Record<string, unknown>) => {
        if (p["__input_rejected"] === true || p["decision"] === "rejected") {
          return {
            kind: "rejected" as const,
            fieldErrors: this.normalizeFieldErrors(p),
            ...(p["value"] !== undefined ? { value: p["value"] } : {}),
          };
        }
        return { kind: "provided" as const, value: p["value"] ?? null };
      };
      if (timer === undefined) return classify(await reg.promise);
      const raced = await Promise.race([
        reg.promise.then((p) => ({ winner: "input" as const, params: p })),
        timer.promise.then((p) => ({ winner: "timer" as const, params: p })),
      ]);
      if (raced.winner === "timer") {
        await this.cancelWaitWire(waitId, undefined, stepPath);
        return { kind: "timeout" };
      }
      await this.cancelWaitWire(timer.timerId, timer.timerId, stepPath);
      return classify(raced.params);
    })();
    return { inputId, waitId, timerId: timer?.timerId, promise };
  }

  private async inputRequestImpl<T>(opts: InputRequestOptions<T>): Promise<T> {
    if (typeof opts.title !== "string" || opts.title === "" || opts.form === undefined) {
      throw new InvalidArgumentError("input.request requires a non-empty title and a form schema", { subcode: "validation_failed" });
    }
    const formJson = zodToJsonSchema(opts.form as unknown);
    const stepPath = this.currentPath();
    const stableKey = this.stableInputKey(opts, stepPath);
    const timeoutMs = this.timeoutMsOf(opts);
    const policy = this.normalizeTimeoutPolicy(opts.onTimeout, "throw");
    const maxRounds = opts.maxValidationRounds ?? 3;
    if (!Number.isInteger(maxRounds) || maxRounds < 0) {
      throw new InvalidArgumentError("maxValidationRounds must be a non-negative integer", { subcode: "validation_failed" });
    }
    const target: Record<string, unknown> = {
      key: stableKey,
      title: opts.title,
      description: opts.description ?? null,
      form_schema: formJson,
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
      on_timeout: policy,
    };
    const ordinal = this.peekOrdinal(stepPath, "input.request");
    return this.runRecordedCommand<T>(
      "input.request",
      stepPath,
      target,
      async () => {
        let fieldErrors: Array<{ path: string; message: string }> = [];
        let previousValue: unknown;
        for (let round = 0; ; round += 1) {
          const issued = await this.issueInputRound(opts, stableKey, timeoutMs, fieldErrors, previousValue, round, undefined, stepPath);
          const outcome = await issued.promise;
          if (outcome.kind === "timeout") {
            if (policy === "deny" || policy === "return_timeout" || policy === "return") {
              return undefined as T;
            }
            if (policy === "escalate") {
              throw new InputTimeoutError("input form timed out and was escalated", { subcode: "input_escalated", details: { key: stableKey } });
            }
            throw new InputTimeoutError("input form timed out", { subcode: "input_timeout", details: { key: stableKey } });
          }
          if (outcome.kind === "rejected") {
            fieldErrors = outcome.fieldErrors;
            previousValue = outcome.value;
            if (round >= maxRounds) {
              throw new InputRejectedError(
                `input rejected after ${maxRounds} re-prompt round(s): ${fieldErrors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ")}`,
                fieldErrors,
                { subcode: "input_rejected", details: { field_errors: fieldErrors, key: stableKey } },
              );
            }
            continue;
          }
          const parsed = opts.form.safeParse(outcome.value);
          if (parsed.success) return parsed.data;
          fieldErrors = formatIssues(parsed.error.issues);
          previousValue = outcome.value;
          if (round >= maxRounds) {
            throw new InputRejectedError(
              `input failed form validation after ${maxRounds} re-prompt round(s): ${fieldErrors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ")}`,
              fieldErrors,
              { subcode: "input_rejected", details: { field_errors: fieldErrors, key: stableKey } },
            );
          }
        }
      },
      { ordinal },
    );
  }

  async requestInput<T>(opts: InputRequestOptions<T>): Promise<T> {
    return this.inputRequestImpl(opts);
  }

  async inputRequest<T>(opts: InputRequestOptions<T>): Promise<T> {
    return this.inputRequestImpl(opts);
  }

  // ------------------------------------------------------------ sagas (04 §4.5, §15.4)

  private async sagaAdd(name: string, compensate: SagaCompensateFn, opts?: { result?: unknown }): Promise<SagaHandle> {
    if (name.trim() === "" || typeof compensate !== "function") {
      throw new InvalidArgumentError("saga.add requires a non-empty name and a compensation function", { subcode: "validation_failed" });
    }
    const stepPath = this.currentPath();
    const target = { name, step_path: stepPath };
    const ordinal = this.peekOrdinal(stepPath, "saga.register");
    const registration = await this.runRecordedCommand<Record<string, unknown>>(
      "saga.register",
      stepPath,
      target,
      async () => {
        const res = await this.session.request<Record<string, unknown>>(
          "saga.register",
          { name, step_path: stepPath },
          { stepPath, idempotencyKey: this.deriveKey("saga.register", stepPath), signal: this.effectiveSignal() },
        );
        return res;
      },
      { ordinal },
    );
    const scopeFrame = this.nearestScopeFrame();
    const entry: SagaEntry = {
      name,
      compensate,
      result: opts?.result,
      registeringPath: stepPath,
      scopeId: scopeFrame.scopeState?.id ?? null,
      ...(typeof registration["registration_id"] === "string" ? { registrationId: registration["registration_id"] as string } : {}),
      status: "pending",
    };
    this.sagaStack.push(entry);
    const handle: SagaHandle = {
      name,
      ...(entry.registrationId !== undefined ? { registrationId: entry.registrationId } : {}),
      clear: (): void => {
        const idx = this.sagaStack.indexOf(entry);
        if (idx >= 0 && entry.status === "pending") {
          this.sagaStack.splice(idx, 1);
          entry.status = "compensated";
        }
      },
    };
    return handle;
  }

  private sagaClear(): void {
    for (let i = this.sagaStack.length - 1; i >= 0; i -= 1) {
      const entry = this.sagaStack[i] as SagaEntry;
      if (entry.status === "pending") {
        entry.status = "compensated";
        this.sagaStack.splice(i, 1);
      }
    }
  }

  private async runCompensation(entry: SagaEntry): Promise<void> {
    const controller = new AbortController();
    const frame: ExecFrame = {
      ...this.rootFrame,
      path: entry.registeringPath,
      draws: { count: 0 },
      abortSignal: controller.signal,
      parent: this.rootFrame,
      shielded: true,
      shieldDepth: this.rootFrame.shieldDepth + 1,
      scopeState: null,
      budgetFrame: null,
    };
    await this.als.run(frame, async () => {
      await this.step(`~${entry.name}`, async () => {
        await entry.compensate(entry.result);
      });
    });
  }

  private async executeCompensations(
    entries: SagaEntry[],
  ): Promise<Array<{ name: string; message: string }>> {
    const failures: Array<{ name: string; message: string }> = [];
    for (const entry of entries) {
      if (entry.status !== "pending") continue;
      entry.status = "failed";
      try {
        await this.runCompensation(entry);
        entry.status = "compensated";
      } catch (err) {
        entry.status = "failed";
        failures.push({ name: entry.name, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return failures;
  }

  private pendingSagaEntries(scopeId?: string | null): SagaEntry[] {
    return this.sagaStack.filter(
      (e) => e.status === "pending" && (scopeId === undefined || e.scopeId === scopeId),
    );
  }

  /** Execute pending compensations LIFO (shielded). With an original error, records saga-incomplete state instead of throwing. */
  async rollbackSagas(originalError?: unknown, scopeId?: string | null): Promise<void> {
    const entries = this.pendingSagaEntries(scopeId).reverse();
    if (entries.length === 0) return;
    const failures = await this.executeCompensations(entries);
    if (failures.length > 0) {
      this.sagaIncomplete = true;
      this.sagaFailures.push(...failures);
      if (originalError !== undefined && typeof originalError === "object" && originalError !== null) {
        (originalError as { sagaFailures?: Array<{ name: string; message: string }> }).sagaFailures = [
          ...(((originalError as { sagaFailures?: Array<{ name: string; message: string }> }).sagaFailures ?? [])),
          ...failures,
        ];
      } else if (originalError === undefined) {
        throw new SagaIncompleteError(
          `saga rollback incomplete: compensation(s) failed: ${failures.map((f) => f.name).join(", ")}`,
          failures,
          { subcode: "saga_incomplete", details: { failures } },
        );
      }
    }
  }

  private async sagaRun<T>(
    name: string,
    fn: () => Promise<T> | T,
    opts: { compensate: (result: T) => Promise<void> | void },
  ): Promise<T> {
    let result: T;
    try {
      result = await fn();
    } catch (err) {
      await this.rollbackSagas(err);
      throw err;
    }
    await this.sagaAdd(name, async (r) => {
      await opts.compensate(r as T);
    }, { result });
    return result;
  }

  // ------------------------------------------------------------ structured concurrency (04 §7)

  private resolveParallelArgs(args: unknown[]): { thunks: Array<() => Promise<unknown> | unknown>; opts: ParallelOptions } {
    const toThunk = (v: unknown): (() => Promise<unknown> | unknown) =>
      typeof v === "function" ? (v as () => Promise<unknown> | unknown) : () => v as Promise<unknown> | unknown;
    if (args.length === 1 && Array.isArray(args[0])) {
      return { thunks: (args[0] as unknown[]).map(toThunk), opts: {} };
    }
    if (args.length === 2 && Array.isArray(args[0]) && typeof args[1] === "function") {
      const items = args[0] as unknown[];
      const fn = args[1] as (item: unknown, index: number) => Promise<unknown> | unknown;
      return { thunks: items.map((item, i) => () => fn(item, i)), opts: {} };
    }
    if (args.length === 2 && Array.isArray(args[0]) && isRecord(args[1])) {
      return { thunks: (args[0] as unknown[]).map(toThunk), opts: args[1] as ParallelOptions };
    }
    if (args.length === 3 && Array.isArray(args[0]) && typeof args[1] === "function" && isRecord(args[2])) {
      const items = args[0] as unknown[];
      const fn = args[1] as (item: unknown, index: number) => Promise<unknown> | unknown;
      return { thunks: items.map((item, i) => () => fn(item, i)), opts: args[2] as ParallelOptions };
    }
    throw new InvalidArgumentError("parallel/all/any/race requires (tasks, opts?), (items, fn, opts?)", {
      subcode: "validation_failed",
    });
  }

  private async invokeBranch(
    thunk: () => Promise<unknown> | unknown,
    branchPath: string,
    signal: AbortSignal,
    budgetFrame: BudgetFrameState | null,
  ): Promise<unknown> {
    const parent = this.currentFrame();
    const frame: ExecFrame = {
      ...parent,
      path: branchPath,
      draws: { count: 0 },
      abortSignal: signal,
      parent,
      branchDepth: parent.branchDepth + 1,
      budgetFrame: budgetFrame ?? parent.budgetFrame,
    };
    return this.als.run(frame, async () => thunk());
  }

  private applyCombinator(
    kind: "all" | "any" | "race",
    outcomes: Array<{ index: number; ok: boolean; result?: unknown; error?: unknown; rank: number }>,
  ): unknown {
    if (outcomes.length === 0) {
      if (kind === "all") return [];
      throw new InvalidArgumentError(`${kind} requires at least one branch`, { subcode: "validation_failed" });
    }
    if (kind === "all") {
      const failures = outcomes.filter((o) => !o.ok).sort((a, b) => a.rank - b.rank);
      if (failures.length > 0) throw failures[0]?.error;
      return outcomes.slice().sort((a, b) => a.index - b.index).map((o) => o.result);
    }
    if (kind === "any") {
      const successes = outcomes.filter((o) => o.ok).sort((a, b) => a.rank - b.rank);
      if (successes.length > 0) return successes[0]?.result;
      const failures = outcomes.slice().sort((a, b) => a.rank - b.rank);
      throw failures[0]?.error;
    }
    const winner = outcomes.slice().sort((a, b) => a.rank - b.rank)[0] as { ok: boolean; result?: unknown; error?: unknown };
    if (winner.ok) return winner.result;
    throw winner.error;
  }

  private async runParallelFamily(kind: "all" | "any" | "race", args: unknown[]): Promise<unknown> {
    const exec = this.runParallelFamilyInner(kind, args);
    const scopeFrame = this.nearestScopeFrame();
    const scopeState = scopeFrame.scopeState;
    if (scopeState !== null) {
      scopeState.tasks.add(exec);
      void exec.then(
        () => {
          scopeState.tasks.delete(exec);
        },
        (err) => {
          scopeState.taskFailures.push({ seq: this.completionSeq++, error: err });
          scopeState.tasks.delete(exec);
        },
      );
    }
    return exec;
  }

  private parallelBudgetOf(opts: ParallelOptions): { amountMinor: number; currency: string } | undefined {
    const amount =
      typeof opts.budget === "number" ? opts.budget : opts.budget !== undefined && typeof opts.budget === "object" ? opts.budget.amountMinor : opts.budgetMinor;
    if (amount === undefined) return undefined;
    if (!Number.isInteger(amount) || amount < 1) {
      throw new InvalidArgumentError("parallel budget amountMinor must be a positive integer", { subcode: "validation_failed" });
    }
    const currency =
      typeof opts.budget === "object" && opts.budget !== undefined ? (opts.budget.currency ?? this.budgetCurrency()) : this.budgetCurrency();
    return { amountMinor: amount, currency };
  }

  private async runParallelFamilyInner(kind: "all" | "any" | "race", args: unknown[]): Promise<unknown> {
    const { thunks, opts } = this.resolveParallelArgs(args);
    const parentFrame = this.currentFrame();
    const parentPath = parentFrame.path;
    const k = this.parallelCounters.get(parentPath) ?? 0;
    this.parallelCounters.set(parentPath, k + 1);
    const branchPaths = thunks.map((_, i) => (parentPath === "" ? `$${i}#${k}` : `${parentPath}/$${i}#${k}`));

    // Replay: partition remaining recorded entries by branch path prefix and
    // execute branches sequentially in index order (recorded outcomes are
    // delivered without re-executing activities; completion rank comes
    // from host event ids, i.e. history order — 04 §7 R4/R5).
    if (!this.checkpointMode && this.replayIndex < this.queue.length && thunks.length > 0) {
      const remaining = this.queue.slice(this.replayIndex);
      const buckets: RecordedCommand[][] = branchPaths.map(() => []);
      const rest: RecordedCommand[] = [];
      let found = false;
      for (const entry of remaining) {
        const bi = branchPaths.findIndex((bp) => entry.step_path === bp || entry.step_path.startsWith(`${bp}/`));
        if (bi >= 0) {
          (buckets[bi] as RecordedCommand[]).push(entry);
          found = true;
        } else {
          rest.push(entry);
        }
      }
      if (found) {
        const savedQueue = this.queue;
        const savedIndex = this.replayIndex;
        const outcomes: Array<{ index: number; ok: boolean; result?: unknown; error?: unknown; rank: number }> = [];
        const replayBudget = thunks.length > 0 ? this.parallelBudgetOf(opts) : undefined;
        const replayShares = replayBudget !== undefined ? parallelBudgetShares(replayBudget.amountMinor, thunks.length) : undefined;
        for (let i = 0; i < thunks.length; i += 1) {
          const bucket = buckets[i] as RecordedCommand[];
          this.queue = [...bucket];
          this.replayIndex = 0;
          let branchFrame: BudgetFrameState | null = null;
          if (replayBudget !== undefined && replayShares !== undefined) {
            // Per-branch split recorded at the branch path: consume it from this
            // branch's bucket before replaying the branch body (live frontier
            // splits execute for branches with no recorded split yet).
            const share = replayShares[i] as number;
            const split = await this.budgetSplitInternal(share, `parallel:${branchPaths[i]}`, undefined, replayBudget.currency, branchPaths[i] as string);
            branchFrame = {
              totalMinor: share,
              remainingMinor: share,
              currency: replayBudget.currency,
              reservations: new Map<string, number>(),
              ...(split.transferId !== "" ? { transferId: split.transferId } : {}),
            };
          }
          let outcome: { index: number; ok: boolean; result?: unknown; error?: unknown; rank: number };
          try {
            const result = await this.invokeBranch(thunks[i] as () => Promise<unknown> | unknown, branchPaths[i] as string, parentFrame.abortSignal, branchFrame);
            outcome = { index: i, ok: true, result, rank: 0 };
          } catch (err) {
            outcome = { index: i, ok: false, error: err, rank: 0 };
          }
          const consumedAll = this.replayIndex >= bucket.length;
          if (!consumedAll && outcome.ok) {
            const head = bucket[this.replayIndex] as RecordedCommand;
            outcome = {
              index: i,
              ok: false,
              rank: 0,
              error: new NondeterminismError({
                expected: this.describeEntry(head),
                actual: "absent (branch ended with unconsumed recorded commands)",
                stepPath: head.step_path,
                historyIndex: head.eventId,
              }),
            };
          }
          outcome.rank =
            bucket.length > 0 && consumedAll
              ? (bucket[bucket.length - 1] as RecordedCommand).eventId
              : 1_000_000_000 + this.completionSeq++;
          outcomes.push(outcome);
        }
        this.queue = [...savedQueue.slice(0, savedIndex), ...rest];
        this.replayIndex = savedIndex;
        return this.applyCombinator(kind, outcomes);
      }
    }

    return this.runBranchesLive(kind, thunks, branchPaths, opts, parentFrame);
  }

  private async runBranchesLive(
    kind: "all" | "any" | "race",
    thunks: Array<() => Promise<unknown> | unknown>,
    branchPaths: string[],
    opts: ParallelOptions,
    parentFrame: ExecFrame,
  ): Promise<unknown> {
    const n = thunks.length;
    if (n === 0) return this.applyCombinator(kind, []);
    const concurrency = opts.concurrency ?? n;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new InvalidArgumentError("parallel concurrency must be a positive integer", { subcode: "validation_failed" });
    }
    const failFast = opts.failFast ?? true;

    // Per-branch budget slices (M5): one recorded `budget.split` wire per
    // branch (host escrow for that slice), recorded at the branch path so
    // replay partitioning consumes each split with its branch. Each slice is
    // settled (released) when its branch completes; unreleased slices are
    // swept in the finally below.
    let branchBudgets: Array<BudgetFrameState | null> = branchPaths.map(() => null);
    const branchTransfers: string[] = branchPaths.map(() => "");
    const budgetInfo = this.parallelBudgetOf(opts);
    if (budgetInfo !== undefined) {
      const shares = parallelBudgetShares(budgetInfo.amountMinor, n);
      for (let i = 0; i < n; i += 1) {
        const share = shares[i] as number;
        const split = await this.budgetSplitInternal(share, `parallel:${branchPaths[i]}`, undefined, budgetInfo.currency, branchPaths[i] as string);
        branchTransfers[i] = split.transferId;
        branchBudgets[i] = {
          totalMinor: share,
          remainingMinor: share,
          currency: budgetInfo.currency,
          reservations: new Map<string, number>(),
          ...(split.transferId !== "" ? { transferId: split.transferId } : {}),
        };
      }
    }
    const releasedTransfers = new Set<number>();
    const releasePromises: Promise<void>[] = [];
    const settleBranchTransfer = (i: number): void => {
      const tid = branchTransfers[i] as string;
      if (tid === "" || releasedTransfers.has(i)) return;
      releasedTransfers.add(i);
      releasePromises.push(
        this.budgetReleaseWireOnly(tid, undefined, branchPaths[i] as string).then(
          () => undefined,
          () => undefined,
        ),
      );
    };

    const controllers = thunks.map(() => new AbortController());
    const parentSignal = parentFrame.abortSignal;
    const unlink: Array<() => void> = [];
    controllers.forEach((controller) => {
      if (parentSignal.aborted) controller.abort();
      else {
        const onAbort = (): void => controller.abort();
        parentSignal.addEventListener("abort", onAbort, { once: true });
        unlink.push(() => parentSignal.removeEventListener("abort", onAbort));
      }
    });

    const outcomes: Array<{ index: number; ok: boolean; result?: unknown; error?: unknown; rank: number }> = [];
    const running = new Set<Promise<void>>();
    let nextIndex = 0;
    let abortTriggered = false;
    const abortAll = (): void => {
      if (abortTriggered) return;
      abortTriggered = true;
      for (const c of controllers) c.abort();
    };

    const startBranch = (i: number): void => {
      const promise = this.invokeBranch(
        thunks[i] as () => Promise<unknown> | unknown,
        branchPaths[i] as string,
        (controllers[i] as AbortController).signal,
        branchBudgets[i] ?? null,
      );
      const tracked: Promise<void> = promise.then(
        (result) => {
          outcomes.push({ index: i, ok: true, result, rank: this.completionSeq++ });
          settleBranchTransfer(i);
          if (kind === "any" || kind === "race") abortAll();
        },
        (error) => {
          outcomes.push({ index: i, ok: false, error, rank: this.completionSeq++ });
          settleBranchTransfer(i);
          if (kind === "race") abortAll();
          else if (kind === "all" && failFast) abortAll();
        },
      );
      running.add(tracked);
      void tracked.then(() => {
        running.delete(tracked);
      });
    };

    try {
      while (nextIndex < n || running.size > 0) {
        while (nextIndex < n && running.size < Math.min(concurrency, n)) {
          startBranch(nextIndex);
          nextIndex += 1;
        }
        if (running.size > 0) {
          await Promise.race([...running]);
        }
      }
    } finally {
      for (const fn of unlink) fn();
      await Promise.allSettled(releasePromises);
      for (let i = 0; i < n; i += 1) {
        const tid = branchTransfers[i] as string;
        if (tid !== "" && !releasedTransfers.has(i)) {
          releasedTransfers.add(i);
          await this.budgetReleaseWireOnly(tid, undefined, branchPaths[i] as string).catch(() => undefined);
        }
      }
    }
    return this.applyCombinator(kind, outcomes);
  }

  async parallel<T>(...args: unknown[]): Promise<T[]> {
    return (await this.runParallelFamily("all", args)) as T[];
  }

  async all<T>(...args: unknown[]): Promise<T[]> {
    return (await this.runParallelFamily("all", args)) as T[];
  }

  async any<T>(...args: unknown[]): Promise<T> {
    return (await this.runParallelFamily("any", args)) as T;
  }

  async race<T>(...args: unknown[]): Promise<T> {
    return (await this.runParallelFamily("race", args)) as T;
  }

  async scope<T>(...args: unknown[]): Promise<T> {
    let opts: ScopeOptions = {};
    let fn: ((ctx: AgentContextImpl<I>, info: ScopeInfoLike) => Promise<unknown> | unknown) | undefined;
    if (typeof args[0] === "function") {
      fn = args[0] as typeof fn;
      opts = isRecord(args[1]) ? (args[1] as ScopeOptions) : {};
    } else if (isRecord(args[0]) && typeof args[1] === "function") {
      opts = args[0] as ScopeOptions;
      fn = args[1] as typeof fn;
    }
    if (fn === undefined) {
      throw new InvalidArgumentError("scope requires a body function", { subcode: "validation_failed" });
    }
    const parentFrame = this.currentFrame();
    const controller = new AbortController();
    const scopeOrdinal = this.scopeCounters.get(parentFrame.path) ?? 0;
    this.scopeCounters.set(parentFrame.path, scopeOrdinal + 1);
    const scopeName = opts.name ?? "scope";
    const scopePath = parentFrame.path === "" ? `${scopeName}#${scopeOrdinal}` : `${parentFrame.path}/${scopeName}#${scopeOrdinal}`;
    const state: ScopeState = {
      id: scopePath,
      name: scopeName,
      controller,
      tasks: new Set<Promise<unknown>>(),
      taskFailures: [],
      timedOut: false,
    };
    const parentSignal = parentFrame.abortSignal;
    const onParentAbort = (): void => controller.abort();
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs !== undefined) {
      if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 0) {
        throw new InvalidArgumentError("scope timeoutMs must be a non-negative integer", { subcode: "validation_failed" });
      }
      timeoutTimer = setTimeout(() => {
        state.timedOut = true;
        controller.abort();
      }, opts.timeoutMs);
      timeoutTimer.unref?.();
    }

    let budgetFrameState: BudgetFrameState | null = null;
    const budgetAmount =
      typeof opts.budget === "number"
        ? opts.budget
        : opts.budget !== undefined && typeof opts.budget === "object"
          ? opts.budget.amountMinor
          : opts.budgetMinor;
    if (budgetAmount !== undefined) {
      if (!Number.isInteger(budgetAmount) || budgetAmount < 1) {
        throw new InvalidArgumentError("scope budget amountMinor must be a positive integer", { subcode: "validation_failed" });
      }
      const currency = typeof opts.budget === "object" && opts.budget !== undefined ? (opts.budget.currency ?? this.budgetCurrency()) : this.budgetCurrency();
      const split = await this.budgetSplitInternal(budgetAmount, `scope:${state.id}`, undefined, currency, parentFrame.path);
      void parentFrame;
      budgetFrameState = {
        totalMinor: budgetAmount,
        remainingMinor: budgetAmount,
        currency,
        reservations: new Map<string, number>(),
        ...(split.transferId !== "" ? { transferId: split.transferId } : {}),
      };
    }

    const frame: ExecFrame = {
      ...parentFrame,
      path: scopePath,
      abortSignal: controller.signal,
      parent: parentFrame,
      scopeDepth: parentFrame.scopeDepth + 1,
      scopeState: state,
      budgetFrame: budgetFrameState ?? parentFrame.budgetFrame,
    };

    let result: T | undefined;
    let bodyError: unknown;
    let hasBodyError = false;
    try {
      result = (await this.als.run(frame, async () => fn(this, { name: scopeName, signal: controller.signal }))) as T;
    } catch (err) {
      hasBodyError = true;
      bodyError = err;
      controller.abort();
    }

    if (hasBodyError) controller.abort();
    const pendingTasks = [...state.tasks];
    if (pendingTasks.length > 0) await Promise.allSettled(pendingTasks);

    let chosenError: unknown;
    let hasChosen = false;
    if (hasBodyError) {
      chosenError = bodyError;
      hasChosen = true;
    } else if (state.taskFailures.length > 0) {
      const earliest = state.taskFailures.slice().sort((a, b) => a.seq - b.seq)[0] as { seq: number; error: unknown };
      chosenError = earliest.error;
      hasChosen = true;
    } else if (state.timedOut) {
      chosenError = new ScopeTimeoutError(`scope "${scopeName}" timed out`, { subcode: "scope_timeout" });
      hasChosen = true;
    }

    if (hasChosen) {
      await this.rollbackSagas(chosenError, state.id).catch(() => undefined);
    }
    await this.cleanupScopeBudget(budgetFrameState, parentFrame.path);
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    parentSignal.removeEventListener("abort", onParentAbort);

    if (hasChosen) {
      if (state.timedOut && chosenError instanceof CancelledError) {
        throw new ScopeTimeoutError(`scope "${scopeName}" timed out`, { subcode: "scope_timeout", cause: chosenError });
      }
      throw chosenError;
    }
    return result as T;
  }

  async shield<T>(fn: () => Promise<T> | T, opts?: { timeoutMs?: number }): Promise<T> {
    if (typeof fn !== "function") {
      throw new InvalidArgumentError("shield requires a function", { subcode: "validation_failed" });
    }
    const parentFrame = this.currentFrame();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts?.timeoutMs !== undefined) {
      if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 0) {
        throw new InvalidArgumentError("shield timeoutMs must be a non-negative integer", { subcode: "validation_failed" });
      }
      timer = setTimeout(() => controller.abort(), opts.timeoutMs);
      timer.unref?.();
    }
    const frame: ExecFrame = {
      ...parentFrame,
      abortSignal: controller.signal,
      parent: parentFrame,
      shielded: true,
      shieldDepth: parentFrame.shieldDepth + 1,
    };
    try {
      return await this.als.run(frame, async () => fn());
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------ budgets (03 R-11)

  private budgetCurrency(): string {
    const fromCtx = this.runContextBudgetCurrency();
    return fromCtx ?? "USD";
  }

  private runContextBudgetCurrency(): string | undefined {
    // Currency is read from the last host snapshot when available; the
    // handshake snapshot is captured in lastBudgetSnapshot by serve-time
    // budget.query calls, else USD (arp/1 normative, 05 App.C).
    return this.lastBudgetSnapshot?.currency;
  }

  private normalizeBudgetSnapshot(raw: unknown): BudgetSnapshotLike {
    const snap = isRecord(raw) ? raw : {};
    const reservationsRaw = Array.isArray(snap["reservations"]) ? (snap["reservations"] as unknown[]) : [];
    const reservations = reservationsRaw.filter(isRecord).map((r) => ({
      reservationId: typeof r["reservation_id"] === "string" ? (r["reservation_id"] as string) : typeof r["reservationId"] === "string" ? (r["reservationId"] as string) : "",
      amountMinor: typeof r["amount_minor"] === "number" ? (r["amount_minor"] as number) : typeof r["amountMinor"] === "number" ? (r["amountMinor"] as number) : 0,
      currency: typeof r["currency"] === "string" ? (r["currency"] as string) : this.budgetCurrency(),
      ...(typeof r["purpose"] === "string" ? { purpose: r["purpose"] as string } : {}),
    }));
    const totalMinor = typeof snap["total_minor"] === "number" ? (snap["total_minor"] as number) : typeof snap["totalMinor"] === "number" ? (snap["totalMinor"] as number) : 0;
    const reservedMinor = typeof snap["reserved_minor"] === "number" ? (snap["reserved_minor"] as number) : typeof snap["reservedMinor"] === "number" ? (snap["reservedMinor"] as number) : 0;
    const spentMinor = typeof snap["spent_minor"] === "number" ? (snap["spent_minor"] as number) : typeof snap["spentMinor"] === "number" ? (snap["spentMinor"] as number) : 0;
    const remainingMinor =
      typeof snap["remaining_minor"] === "number"
        ? (snap["remaining_minor"] as number)
        : typeof snap["remainingMinor"] === "number"
          ? (snap["remainingMinor"] as number)
          : totalMinor - reservedMinor - spentMinor;
    return {
      currency: typeof snap["currency"] === "string" ? (snap["currency"] as string) : this.budgetCurrency(),
      totalMinor,
      reservedMinor,
      spentMinor,
      remainingMinor,
      reservations,
      raw: snap,
    };
  }

  private budgetFrameForCurrent(): BudgetFrameState | null {
    let frame: ExecFrame | null = this.currentFrame();
    while (frame !== null) {
      if (frame.budgetFrame !== null) return frame.budgetFrame;
      frame = frame.parent;
    }
    return null;
  }

  private scopeAdjustedSnapshot(snap: BudgetSnapshotLike): BudgetSnapshotLike {
    const frame = this.budgetFrameForCurrent();
    // Only scope-owned frames (created by scope/parallel split) carry a
    // meaningful local total; inherited frames share the same state object,
    // so adjusting by the innermost frame present is correct either way.
    if (frame === null || frame.totalMinor === 0) return snap;
    // Detect root-level (no scope frame at all): budgetFrame is null there.
    let cursor: ExecFrame | null = this.currentFrame();
    let inScopeOrBranch = false;
    while (cursor !== null) {
      if (cursor.scopeState !== null || cursor.branchDepth > 0) {
        inScopeOrBranch = true;
        break;
      }
      cursor = cursor.parent;
    }
    if (!inScopeOrBranch) return snap;
    return {
      ...snap,
      totalMinor: frame.totalMinor,
      reservedMinor: frame.totalMinor - frame.remainingMinor,
      spentMinor: 0,
      remainingMinor: frame.remainingMinor,
    };
  }

  private async budgetQuery(): Promise<BudgetSnapshotLike> {
    const stepPath = this.currentPath();
    const scopeState = this.nearestScopeFrame().scopeState;
    const ordinal = this.peekOrdinal(stepPath, "budget.query");
    const raw = await this.runRecordedCommand<Record<string, unknown>>(
      "budget.query",
      stepPath,
      { scope: scopeState?.id ?? "run" },
      async () => {
        const res = await this.session.request<Record<string, unknown>>("budget.query", {}, { stepPath, signal: this.effectiveSignal() });
        return res;
      },
      { ordinal },
    );
    const snap = this.normalizeBudgetSnapshot(raw["budget_snapshot"] ?? raw);
    this.lastBudgetSnapshot = snap;
    return this.scopeAdjustedSnapshot(snap);
  }

  private readonly reservationAmounts = new Map<string, number>();

  private async budgetReserve(a: unknown, b?: unknown): Promise<BudgetReservation> {
    let amountMinor: number;
    let label = "";
    let currency: string | undefined;
    if (typeof a === "number") {
      amountMinor = a;
      label = typeof b === "string" ? b : "";
    } else if (isRecord(a)) {
      amountMinor = typeof a["amountMinor"] === "number" ? (a["amountMinor"] as number) : Number.NaN;
      label = typeof a["label"] === "string" ? (a["label"] as string) : typeof a["purpose"] === "string" ? (a["purpose"] as string) : "";
      currency = typeof a["currency"] === "string" ? (a["currency"] as string) : undefined;
    } else {
      amountMinor = Number.NaN;
    }
    if (!Number.isInteger(amountMinor) || amountMinor < 1) {
      throw new InvalidArgumentError("budget.reserve requires a positive integer amountMinor", { subcode: "validation_failed" });
    }
    const cur = currency ?? this.budgetCurrency();
    const frame = this.budgetFrameForCurrent();
    // Scope-frame check only when an enclosing scope/branch owns the frame.
    let cursor: ExecFrame | null = this.currentFrame();
    let scoped = false;
    while (cursor !== null) {
      if (cursor.scopeState !== null || cursor.branchDepth > 0) {
        scoped = true;
        break;
      }
      cursor = cursor.parent;
    }
    if (scoped && frame !== null && frame.remainingMinor < amountMinor) {
      throw new BudgetExceededError(`budget reserve of ${amountMinor} exceeds the scope remaining budget ${frame.remainingMinor}`, {
        subcode: "budget_exceeded",
        details: { amount_minor: amountMinor, remaining_minor: frame.remainingMinor },
      });
    }
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "budget.reserve");
    const raw = await this.runRecordedCommand<Record<string, unknown>>(
      "budget.reserve",
      stepPath,
      { amount_minor: amountMinor, currency: cur, purpose: label },
      async () => {
        const res = await this.session.request<Record<string, unknown>>(
          "budget.reserve",
          { amount_minor: amountMinor, currency: cur, purpose: label },
          { stepPath, idempotencyKey: this.deriveKey("budget.reserve", stepPath), signal: this.effectiveSignal() },
        );
        return res;
      },
      { ordinal },
    );
    const reservationId = typeof raw["reservation_id"] === "string" ? (raw["reservation_id"] as string) : "";
    if (reservationId === "") {
      throw new AgentStoreError("protocol_error", "budget.reserve response carried no reservation_id", { subcode: "missing_reservation_id" });
    }
    this.reservationAmounts.set(reservationId, amountMinor);
    if (frame !== null && scoped) {
      frame.remainingMinor -= amountMinor;
      frame.reservations.set(reservationId, amountMinor);
    }
    const snap = this.normalizeBudgetSnapshot(raw["budget_snapshot"] ?? raw);
    this.lastBudgetSnapshot = snap;
    const self = this;
    const reservation: BudgetReservation = {
      reservationId,
      amountMinor,
      label,
      release: async (amt?: number): Promise<BudgetSnapshotLike> => self.budgetRelease(reservationId, amt),
    };
    return reservation;
  }

  private async budgetReleaseWireOnly(
    reservationId: string,
    amountMinor: number | undefined,
    stepPath: string,
  ): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { reservation_id: reservationId };
    if (amountMinor !== undefined) params["amount_minor"] = amountMinor;
    return this.session.request<Record<string, unknown>>("budget.release", params, {
      stepPath,
      idempotencyKey: this.deriveKey("budget.release", stepPath),
    });
  }

  private async budgetRelease(
    reservation: string | BudgetReservation,
    amountMinor?: number,
  ): Promise<BudgetSnapshotLike> {
    const reservationId = typeof reservation === "string" ? reservation : reservation.reservationId;
    const tracked = this.reservationAmounts.get(reservationId) ?? (typeof reservation === "object" ? reservation.amountMinor : undefined);
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "budget.release");
    const raw = await this.runRecordedCommand<Record<string, unknown>>(
      "budget.release",
      stepPath,
      { reservation_id: reservationId, ...(amountMinor !== undefined ? { amount_minor: amountMinor } : {}) },
      async () => {
        const params: Record<string, unknown> = { reservation_id: reservationId };
        if (amountMinor !== undefined) params["amount_minor"] = amountMinor;
        const res = await this.session.request<Record<string, unknown>>("budget.release", params, {
          stepPath,
          idempotencyKey: this.deriveKey("budget.release", stepPath),
          signal: this.effectiveSignal(),
        });
        return res;
      },
      { ordinal },
    );
    const released = amountMinor ?? tracked ?? 0;
    if (tracked !== undefined) {
      const remaining = tracked - released;
      if (remaining <= 0) this.reservationAmounts.delete(reservationId);
      else this.reservationAmounts.set(reservationId, remaining);
    }
    const frame = this.budgetFrameForCurrent();
    if (frame !== null && frame.reservations.has(reservationId)) {
      const held = frame.reservations.get(reservationId) as number;
      const giveBack = Math.min(released || held, held);
      frame.remainingMinor += giveBack;
      if (giveBack >= held) frame.reservations.delete(reservationId);
      else frame.reservations.set(reservationId, held - giveBack);
    }
    const snap = this.normalizeBudgetSnapshot(raw["budget_snapshot"] ?? raw);
    this.lastBudgetSnapshot = snap;
    return this.scopeAdjustedSnapshot(snap);
  }

  private async budgetSplitInternal(
    amountMinor: number,
    recipient: string | undefined,
    childRunId: string | undefined,
    currency: string,
    stepPath: string,
  ): Promise<{ transferId: string; raw: Record<string, unknown> }> {
    const ordinal = this.peekOrdinal(stepPath, "budget.split");
    const target: Record<string, unknown> = { amount_minor: amountMinor, currency };
    if (recipient !== undefined) target["recipient"] = recipient;
    if (childRunId !== undefined) target["child_run_id"] = childRunId;
    const raw = await this.runRecordedCommand<Record<string, unknown>>(
      "budget.split",
      stepPath,
      target,
      async () => {
        const params: Record<string, unknown> = { amount_minor: amountMinor, currency };
        if (childRunId !== undefined) params["child_run_id"] = childRunId;
        else if (recipient !== undefined) params["recipient"] = recipient;
        const res = await this.session.request<Record<string, unknown>>("budget.split", params, {
          stepPath,
          idempotencyKey: this.deriveKey("budget.split", stepPath),
          signal: this.effectiveSignal(),
        });
        return res;
      },
      { ordinal },
    );
    const transferId = typeof raw["transfer_id"] === "string" ? (raw["transfer_id"] as string) : "";
    const snapRaw = isRecord(raw["budget_snapshot"]) ? (raw["budget_snapshot"] as Record<string, unknown>) : raw;
    this.lastBudgetSnapshot = this.normalizeBudgetSnapshot(snapRaw);
    return { transferId, raw };
  }

  private async budgetSplitPublic(
    a: unknown,
    b?: unknown,
  ): Promise<{ transferId: string; amountMinor: number; recipient?: string; snapshot: BudgetSnapshotLike }> {
    let amountMinor: number;
    let recipient: string | undefined;
    let childRunId: string | undefined;
    let currency: string | undefined;
    if (typeof a === "number") {
      amountMinor = a;
      recipient = typeof b === "string" ? b : undefined;
    } else if (isRecord(a)) {
      amountMinor = typeof a["amountMinor"] === "number" ? (a["amountMinor"] as number) : Number.NaN;
      recipient = typeof a["recipient"] === "string" ? (a["recipient"] as string) : undefined;
      childRunId = typeof a["childRunId"] === "string" ? (a["childRunId"] as string) : typeof a["child_run_id"] === "string" ? (a["child_run_id"] as string) : undefined;
      currency = typeof a["currency"] === "string" ? (a["currency"] as string) : undefined;
    } else {
      amountMinor = Number.NaN;
    }
    if (!Number.isInteger(amountMinor) || amountMinor < 1 || (recipient === undefined && childRunId === undefined)) {
      throw new InvalidArgumentError("budget.split requires a positive integer amountMinor and a recipient or childRunId", {
        subcode: "validation_failed",
      });
    }
    const split = await this.budgetSplitInternal(amountMinor, recipient, childRunId, currency ?? this.budgetCurrency(), this.currentPath());
    return {
      transferId: split.transferId,
      amountMinor,
      ...(recipient !== undefined ? { recipient } : {}),
      snapshot: this.normalizeBudgetSnapshot(split.raw["budget_snapshot"] ?? split.raw),
    };
  }

  private async cleanupScopeBudget(frame: BudgetFrameState | null, stepPath: string): Promise<void> {
    if (frame === null) return;
    for (const reservationId of [...frame.reservations.keys()]) {
      await this.budgetReleaseWireOnly(reservationId, undefined, stepPath).catch(() => undefined);
      this.reservationAmounts.delete(reservationId);
    }
    frame.reservations.clear();
    if (frame.transferId !== undefined && frame.transferId !== "") {
      await this.budgetReleaseWireOnly(frame.transferId, undefined, stepPath).catch(() => undefined);
      this.reservationAmounts.delete(frame.transferId);
    }
  }

  // ------------------------------------------------------------ checkpoint / continueAsNew / patched (04 §2.2, §8, §9.3)

  async checkpoint(state: unknown): Promise<void> {
    if (!this.checkpointMode) {
      throw new PermissionDeniedError("ctx.checkpoint is legal only in checkpoint execution mode", {
        subcode: "wrong_execution_mode",
      });
    }
    assertNoSecret(state, "checkpoint.save");
    const labels = this.advisoryLabelsOf(state);
    const payload = this.jsonCloneChecked(state ?? null, "checkpoint state");
    const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    const capCandidate =
      typeof this.limits["max_checkpoint_bytes"] === "number"
        ? (this.limits["max_checkpoint_bytes"] as number)
        : typeof this.limits["max_inline_payload_bytes"] === "number"
          ? (this.limits["max_inline_payload_bytes"] as number)
          : undefined;
    if (capCandidate !== undefined && bytes > capCandidate) {
      throw new CheckpointTooLargeError(`checkpoint state of ${bytes} bytes exceeds the ${capCandidate} byte cap`, {
        subcode: "checkpoint_too_large",
        details: { bytes, max_bytes: capCandidate },
      });
    }
    const stepPath = this.currentPath();
    await this.session.request(
      "checkpoint.save",
      { payload, format_version: "1" },
      { stepPath, idempotencyKey: this.deriveKey("checkpoint.save", stepPath), signal: this.effectiveSignal(), labels },
    );
    this.lastCheckpointState = payload;
    this.checkpointState = payload;
  }

  private resetReplayCaches(successorRunId?: string): void {
    this.queue = [];
    this.replayIndex = 0;
    this.ordinalCounters.clear();
    this.parallelCounters.clear();
    this.scopeCounters.clear();
    this.approvalCallCounts.clear();
    this.inputCallCounts.clear();
    this.detRandom = createDetRandom(successorRunId !== undefined && successorRunId !== "" ? successorRunId : this.runId === "" ? "unknown-run" : this.runId);
  }

  async continueAsNew(
    state: unknown,
    opts: { carryMemory?: boolean; carryBudget?: boolean; carry?: { memory?: boolean; budget?: boolean } } = {},
  ): Promise<never> {
    const frame = this.currentFrame();
    if (frame.stepDepth > 0 || frame.scopeDepth > 0 || frame.branchDepth > 0 || frame.shieldDepth > 0) {
      throw new InvalidArgumentError(
        "ctx.continueAsNew is callable only at a command boundary (no in-flight step, scope, branch or shield)",
        { subcode: "continue_as_new_not_at_boundary" },
      );
    }
    const carryMemory = opts.carryMemory ?? opts.carry?.memory ?? true;
    const carryBudget = opts.carryBudget ?? opts.carry?.budget ?? true;
    const stateJson = this.jsonCloneChecked(state ?? null, "continueAsNew state");
    const stepPath = "";
    const target = { state: stateJson, carry: { memory: carryMemory, budget: carryBudget } };
    const fingerprint = this.fingerprintFor("run.continue_as_new", stepPath, target);

    if (!this.checkpointMode && this.replayIndex < this.queue.length) {
      const head = this.queue[this.replayIndex] as RecordedCommand;
      if (head.type === "run.continue_as_new" && head.fingerprint === fingerprint) {
        this.consumeQueueEntry(head);
        const newRunId = isRecord(head.result) && typeof head.result["new_run_id"] === "string" ? (head.result["new_run_id"] as string) : "";
        this.continueAsNewMarker = { type: "run.continue_as_new", new_run_id: newRunId, carry: { memory: carryMemory, budget: carryBudget } };
        this.resetReplayCaches(newRunId);
        throw new ContinueAsNewSignal(newRunId, stateJson);
      }
      throw new NondeterminismError({
        expected: this.describeEntry(head),
        actual: `run.continue_as_new@${stepPath} fp=${fingerprint.slice(0, 12)}…`,
        stepPath,
        historyIndex: head.eventId,
      });
    }

    const res = await this.session.request<Record<string, unknown>>(
      "run.continue_as_new",
      { state: stateJson, carry: { memory: carryMemory, budget: carryBudget } },
      { stepPath, idempotencyKey: this.deriveKey("run.continue_as_new", stepPath), signal: this.effectiveSignal() },
    );
    const newRunId = this.firstString(res["new_run_id"], res["newRunId"], res["successor_run_id"]) ?? "";
    this.continueAsNewMarker = { type: "run.continue_as_new", new_run_id: newRunId, carry: { memory: carryMemory, budget: carryBudget } };
    // Best-effort SDK marker record. The host's own `run.continued_as_new`
    // history event (appended atomically with the successor creation,
    // 04 §8.2) is authoritative; a post-terminal host may reject this
    // append, which must not mask the successful segment close.
    await this.recordCommand({
      type: "run.continue_as_new",
      step_path: stepPath,
      fingerprint,
      result: { new_run_id: newRunId, state: stateJson, carry: { memory: carryMemory, budget: carryBudget } },
    }).catch(() => undefined);
    this.resetReplayCaches(newRunId);
    throw new ContinueAsNewSignal(newRunId, stateJson);
  }

  patched(markerId: string): boolean {
    if (typeof markerId !== "string" || markerId.trim() === "") {
      throw new InvalidArgumentError("patched(markerId) requires a non-empty marker id", { subcode: "validation_failed" });
    }
    const stepPath = this.currentPath();
    const fingerprint = this.fingerprintFor("patch.marker", stepPath, { patch_id: markerId });

    if (!this.checkpointMode && this.replayIndex < this.queue.length) {
      const head = this.queue[this.replayIndex] as RecordedCommand;
      if (head.type === "patch.marker" && head.fingerprint === fingerprint) {
        this.consumeQueueEntry(head);
        const value = isRecord(head.result) ? head.result["patched"] === true : (this.recordedPatches.get(markerId) ?? false);
        this.recordedPatches.set(markerId, value);
        return value;
      }
    }
    const recorded = this.recordedPatches.get(markerId);
    if (recorded !== undefined) return recorded;

    const deployed = this.deployedPatches.has(markerId);
    this.recordedPatches.set(markerId, deployed);
    if (deployed) {
      const markerRequest = this.session
        .request("patch.marker", { patch_id: markerId }, {
          stepPath,
          idempotencyKey: this.deriveKey("patch.marker", stepPath),
          signal: this.effectiveSignal(),
        })
        .catch(() => undefined);
      const record = this.recordCommand({
        type: "patch.marker",
        step_path: stepPath,
        fingerprint,
        result: { patch_id: markerId, patched: true },
      }).catch(() => undefined);
      this.pendingPatchRecords.push(markerRequest, record);
    } else {
      const record = this.recordCommand({
        type: "patch.marker",
        step_path: stepPath,
        fingerprint,
        result: { patch_id: markerId, patched: false },
      }).catch(() => undefined);
      this.pendingPatchRecords.push(record);
    }
    return deployed;
  }

  // ------------------------------------------------------------ remaining stubs (M5)

  // ------------------------------------------------------------ M4 helpers (labels/brands)

  /** Advisory wire labels: branded labels minus `trusted` (host-only) and `secret` (never advisory). */
  private advisoryLabelsOf(value: unknown): string[] {
    return valueLabels(value).filter((l) => VALID_LABELS.includes(l) && l !== "trusted" && l !== "secret");
  }

  private redactSecretRefs(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((v) => this.redactSecretRefs(v));
    if (isRecord(value)) {
      if (typeof value["$secret_ref"] === "string" && Object.keys(value).length === 1) return { $secret_ref: "<redacted>" };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.redactSecretRefs(v);
      return out;
    }
    return value;
  }

  private normalizeLabelsInput(
    labels: MemoryLabelsInput | undefined,
    tags: readonly string[] | Record<string, string> | undefined,
  ): { security: string[]; discovery: Record<string, string>; tagsArr?: string[] } {
    const security = new Set<string>();
    const discovery: Record<string, string> = {};
    let tagsArr: string[] | undefined;
    const addDiscovery = (record: Record<string, unknown>): void => {
      for (const [k, v] of Object.entries(record)) {
        if (typeof v !== "string") {
          throw new InvalidArgumentError(`labels/tags entry "${k}" must have a string value`, { subcode: "validation_failed" });
        }
        discovery[k] = v;
      }
    };
    if (Array.isArray(labels)) {
      for (const entry of labels) {
        if (typeof entry !== "string" || entry === "") throw new InvalidArgumentError("labels entries must be non-empty strings", { subcode: "validation_failed" });
        if ((VALID_LABELS as readonly string[]).includes(entry) && entry !== "trusted") security.add(entry);
        else if (entry !== "trusted") {
          (tagsArr ??= []).push(entry);
          discovery[`tag:${entry}`] = "true";
        }
      }
    } else if (labels !== undefined) {
      addDiscovery(labels as Record<string, unknown>);
    }
    if (Array.isArray(tags)) {
      tagsArr = [...(tagsArr ?? []), ...tags];
      for (const t of tags) {
        if (typeof t !== "string" || t === "") throw new InvalidArgumentError("tags entries must be non-empty strings", { subcode: "validation_failed" });
        discovery[`tag:${t}`] = "true";
      }
    } else if (tags !== undefined) {
      addDiscovery(tags as Record<string, unknown>);
    }
    return { security: [...security], discovery, ...(tagsArr !== undefined ? { tagsArr } : {}) };
  }

  private jsonCloneCheckedStrict(value: unknown, what: string): unknown {
    try {
      return JSON.parse(canonicalize(value)) as unknown;
    } catch {
      throw new InvalidArgumentError(`${what} is not JSON-serializable`, { subcode: "validation_failed" });
    }
  }

  private strArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  }

  private validateMemoryNamespace(ns: string): MemoryNamespace {
    if (!["run", "session", "user", "agent", "team"].includes(ns)) {
      throw new InvalidArgumentError(`unknown memory namespace: ${ns}`, { subcode: "validation_failed" });
    }
    return ns as MemoryNamespace;
  }

  private validateMemoryKey(key: unknown): string {
    if (typeof key !== "string" || key === "") {
      throw new InvalidArgumentError("memory key must be a non-empty string", { subcode: "validation_failed" });
    }
    return key;
  }

  private validateTtl(ttlMs: number | undefined): number | undefined {
    if (ttlMs !== undefined && (!Number.isInteger(ttlMs) || ttlMs < 0)) {
      throw new InvalidArgumentError("ttlMs must be a non-negative integer", { subcode: "validation_failed" });
    }
    return ttlMs;
  }

  // ------------------------------------------------------------ M4 memory (04 §11 row 4, 05 §6)

  private buildMemoryLike(): MemoryLike {
    const handle = (ns: MemoryNamespace): MemoryNamespaceHandle => ({
      get: (key, opts) => this.memoryGet(ns, key),
      put: (key, value, opts) => this.memoryPut(ns, key, value, opts),
      cas: (key, expected, value, opts) => this.memoryCas(ns, key, expected, value, opts),
      delete: (key, opts) => this.memoryDelete(ns, key, opts),
      list: (opts) => this.memoryList(ns, opts),
      query: (opts) => this.memoryQuery(ns, opts),
      export: (opts) => this.memoryExport(ns, opts),
    });
    const flat: MemoryLike = Object.assign(handle("run"), {
      run: handle("run"),
      session: handle("session"),
      user: handle("user"),
      agent: handle("agent"),
      team: handle("team"),
      get: (key: string, opts?: MemoryGetOptions) => this.memoryGet(opts?.namespace ?? "run", key),
      put: (key: string, value: unknown, opts?: MemoryPutOptions) => this.memoryPut(opts?.namespace ?? "run", key, value, opts),
      cas: (key: string, expected: string, value: unknown, opts?: MemoryCasOptions) => this.memoryCas(opts?.namespace ?? "run", key, expected, value, opts),
      delete: (key: string, opts?: MemoryDeleteOptions) => this.memoryDelete(opts?.namespace ?? "run", key, opts),
      list: (opts?: MemoryListOptions) => this.memoryList(opts?.namespace ?? "run", opts),
      query: (opts?: MemoryQueryOptions) => this.memoryQuery(opts?.namespace ?? "run", opts),
      export: (opts?: MemoryExportOptions) => this.memoryExport(opts?.namespace ?? "user", opts),
    }) as MemoryLike;
    return flat;
  }

  private async memoryGet<T>(ns: MemoryNamespace, keyRaw: string): Promise<MemoryGetResult<T> | undefined> {
    const namespace = this.validateMemoryNamespace(ns);
    const key = this.validateMemoryKey(keyRaw);
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.get");
    const internal = await this.runRecordedCommand<{ found: boolean; key: string; value?: unknown; version?: string; labels: string[] }>(
      "memory.get",
      stepPath,
      { key, namespace },
      async () => {
        try {
          const res = await this.session.request<Record<string, unknown>>(
            "memory.get",
            { key, namespace },
            { stepPath, idempotencyKey: this.deriveKey("memory.get", stepPath), signal: this.abortSignal },
          );
          return {
            found: true,
            key,
            value: res["value"] ?? null,
            version: typeof res["version"] === "string" ? res["version"] : "",
            labels: this.strArray(res["labels"]),
          };
        } catch (err) {
          if (err instanceof AgentStoreError && err.code === "not_found") return { found: false, key, labels: [] };
          throw err;
        }
      },
      { ordinal },
    );
    if (!internal.found) return undefined;
    const labels = internal.labels ?? [];
    const version = internal.version ?? "";
    return {
      value: brandValue(internal.value, labels) as T,
      version,
      etag: version,
      key,
      namespace,
      labels,
      source: `memory:${namespace}/${key}`,
    };
  }

  private memoryWriteParams(
    ns: MemoryNamespace,
    key: string,
    valueClone: unknown,
    opts: MemoryPutOptions | MemoryCasOptions,
    brandedLabels: string[] = [],
  ): { params: Record<string, unknown>; security: string[] } {
    const norm = this.normalizeLabelsInput(opts.labels, opts.tags);
    // Union only (never downgrade): explicit opts labels ∪ brands deep-scanned
    // from the ORIGINAL value (the clone above has already lost WeakMap brands).
    const security = [...new Set([...norm.security, ...brandedLabels, ...this.advisoryLabelsOf(valueClone)])];
    const params: Record<string, unknown> = { key, value: valueClone, namespace: ns };
    const ttlMs = this.validateTtl(opts.ttlMs);
    if (ttlMs !== undefined) params["ttl_ms"] = ttlMs;
    if (security.length > 0) params["labels"] = security;
    if (Object.keys(norm.discovery).length > 0) params["memory_labels"] = norm.discovery;
    if (norm.tagsArr !== undefined && norm.tagsArr.length > 0) params["tags"] = norm.tagsArr;
    return { params, security };
  }

  private async memoryPut(nsRaw: MemoryNamespace, keyRaw: string, value: unknown, opts: MemoryPutOptions = {}): Promise<MemoryPutResult> {
    const namespace = this.validateMemoryNamespace(nsRaw);
    const key = this.validateMemoryKey(keyRaw);
    assertNoSecret(value, "memory.put");
    const brandedLabels = this.advisoryLabelsOf(value);
    const clone = this.jsonCloneCheckedStrict(value, "memory value");
    const { params, security } = this.memoryWriteParams(namespace, key, clone, opts, brandedLabels);
    if (opts.expectedVersion !== undefined) params["expected_version"] = opts.expectedVersion;
    if (opts.createOnly === true) params["create_only"] = true;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.put");
    const res = await this.runRecordedCommand<{ key: string; version: string }>("memory.put", stepPath, params, async () => {
      const wire = await this.session.request<Record<string, unknown>>("memory.put", params, {
        stepPath,
        idempotencyKey: this.deriveKey("memory.put", stepPath),
        signal: this.abortSignal,
        labels: security,
      });
      return { key, version: typeof wire["version"] === "string" ? wire["version"] : "" };
    }, { ordinal });
    return { key, namespace, version: res.version, etag: res.version, labels: security };
  }

  private async memoryCas(nsRaw: MemoryNamespace, keyRaw: string, expectedVersion: unknown, value: unknown, opts: MemoryCasOptions = {}): Promise<string> {
    const namespace = this.validateMemoryNamespace(nsRaw);
    const key = this.validateMemoryKey(keyRaw);
    if (typeof expectedVersion !== "string" || expectedVersion === "") {
      throw new InvalidArgumentError("memory.cas requires a non-empty expectedVersion string", { subcode: "validation_failed" });
    }
    assertNoSecret(value, "memory.cas");
    const brandedLabels = this.advisoryLabelsOf(value);
    const clone = this.jsonCloneCheckedStrict(value, "memory value");
    const { params, security } = this.memoryWriteParams(namespace, key, clone, opts, brandedLabels);
    params["expected_version"] = expectedVersion;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.cas");
    const version = await this.runRecordedCommand<string>("memory.cas", stepPath, params, async () => {
      try {
        const wire = await this.session.request<Record<string, unknown>>("memory.cas", params, {
          stepPath,
          idempotencyKey: this.deriveKey("memory.cas", stepPath),
          signal: this.abortSignal,
          labels: security,
        });
        if (typeof wire["version"] !== "string" || wire["version"] === "") {
          throw new AgentStoreError("protocol_error", "memory.cas response carried no version", { subcode: "missing_version" });
        }
        return wire["version"] as string;
      } catch (err) {
        if (err instanceof AgentStoreError && (err.code === "precondition_failed" || err.code === "conflict")) {
          throw new PreconditionFailedError(`memory.cas conflict for ${namespace}/${key}`, {
            subcode: "cas_conflict",
            details: { key, namespace, expected_version: expectedVersion },
            cause: err,
          });
        }
        throw err;
      }
    }, { ordinal });
    return version;
  }

  private async memoryDelete(nsRaw: MemoryNamespace, keyRaw: string, opts: MemoryDeleteOptions = {}): Promise<boolean> {
    const namespace = this.validateMemoryNamespace(nsRaw);
    const key = this.validateMemoryKey(keyRaw);
    const params: Record<string, unknown> = { key, namespace };
    if (opts.expectedVersion !== undefined) params["expected_version"] = opts.expectedVersion;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.delete");
    const res = await this.runRecordedCommand<{ deleted: boolean }>("memory.delete", stepPath, params, async () => {
      const wire = await this.session.request<Record<string, unknown>>("memory.delete", params, {
        stepPath,
        idempotencyKey: this.deriveKey("memory.delete", stepPath),
        signal: this.abortSignal,
      });
      return { deleted: wire["deleted"] === true };
    }, { ordinal });
    return res.deleted;
  }

  private async memoryList(nsRaw: MemoryNamespace, opts: MemoryListOptions = {}): Promise<MemoryListResult> {
    const namespace = this.validateMemoryNamespace(nsRaw);
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 1000)) {
      throw new InvalidArgumentError("memory.list limit must be an integer in [1,1000]", { subcode: "validation_failed" });
    }
    const params: Record<string, unknown> = { namespace };
    if (opts.prefix !== undefined) params["prefix"] = opts.prefix;
    if (opts.limit !== undefined) params["limit"] = opts.limit;
    if (opts.cursor !== undefined) params["cursor"] = opts.cursor;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.list");
    const raw = await this.runRecordedCommand<{ items: Array<Record<string, unknown>>; next_cursor?: string }>(
      "memory.list",
      stepPath,
      params,
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("memory.list", params, {
          stepPath,
          idempotencyKey: this.deriveKey("memory.list", stepPath),
          signal: this.abortSignal,
        });
        return {
          items: Array.isArray(wire["items"]) ? (wire["items"] as Array<Record<string, unknown>>) : [],
          ...(typeof wire["next_cursor"] === "string" ? { next_cursor: wire["next_cursor"] } : {}),
        };
      },
      { ordinal },
    );
    let entries: MemoryListEntry[] = raw.items
      .filter((item) => typeof item["key"] === "string")
      .map((item) => {
        const k = item["key"] as string;
        const version = typeof item["version"] === "string" ? item["version"] : "";
        return {
          key: k,
          version,
          etag: version,
          namespace,
          labels: this.strArray(item["labels"]),
          source: typeof item["source"] === "string" ? (item["source"] as string) : `memory:${namespace}/${k}`,
        };
      });
    if (opts.prefix !== undefined) entries = entries.filter((e) => e.key.startsWith(opts.prefix as string));
    if (opts.limit !== undefined) entries = entries.slice(0, opts.limit);
    return { entries, items: entries, ...(raw.next_cursor !== undefined ? { nextCursor: raw.next_cursor } : {}) };
  }

  private buildMemoryPredicate(opts: MemoryQueryOptions): Record<string, unknown> {
    const clauses: Array<Record<string, unknown>> = [];
    if (opts.contains !== undefined) clauses.push({ op: "contains", field: "", value: opts.contains });
    if (opts.prefix !== undefined) clauses.push({ op: "prefix", field: "key", value: opts.prefix });
    const norm = this.normalizeLabelsInput(opts.labels, undefined);
    for (const [k, v] of Object.entries(norm.discovery)) {
      if (!k.startsWith("tag:")) clauses.push({ op: "eq", field: `label:${k}`, value: v });
    }
    if (clauses.length === 0) {
      // Permissive all-match within the pinned predicate language: NOT(value == sentinel).
      return { op: "not", args: [{ op: "eq", field: "", value: "\u0000agentstore-query-all" }] };
    }
    return clauses.length === 1 ? (clauses[0] as Record<string, unknown>) : { op: "and", args: clauses };
  }

  private async memoryQuery(nsRaw: MemoryNamespace, opts: MemoryQueryOptions = {}): Promise<MemoryQueryResult> {
    const namespace = this.validateMemoryNamespace(nsRaw);
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 1000)) {
      throw new InvalidArgumentError("memory.query limit must be an integer in [1,1000]", { subcode: "validation_failed" });
    }
    const norm = this.normalizeLabelsInput(opts.labels, undefined);
    const predicate = this.buildMemoryPredicate(opts);
    const params: Record<string, unknown> = { predicate, namespace };
    if (opts.limit !== undefined) params["limit"] = opts.limit;
    if (opts.cursor !== undefined) params["cursor"] = opts.cursor;
    if (norm.security.length > 0) params["labels"] = norm.security;
    if (Object.keys(norm.discovery).length > 0) params["memory_labels"] = norm.discovery;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.query");
    const raw = await this.runRecordedCommand<{ items: Array<Record<string, unknown>>; next_cursor?: string }>(
      "memory.query",
      stepPath,
      params,
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("memory.query", params, {
          stepPath,
          idempotencyKey: this.deriveKey("memory.query", stepPath),
          signal: this.abortSignal,
          labels: norm.security,
        });
        return {
          items: Array.isArray(wire["items"]) ? (wire["items"] as Array<Record<string, unknown>>) : [],
          ...(typeof wire["next_cursor"] === "string" ? { next_cursor: wire["next_cursor"] } : {}),
        };
      },
      { ordinal },
    );
    const serialize = (v: unknown): string => {
      if (typeof v === "string") return v;
      try {
        return canonicalize(v);
      } catch {
        return "";
      }
    };
    const hits: MemoryQueryHit[] = [];
    for (const item of raw.items) {
      if (typeof item["key"] !== "string") continue;
      const k = item["key"] as string;
      const value = item["value"] ?? null;
      const labels = this.strArray(item["labels"]);
      const hasLabelInfo = Array.isArray(item["labels"]) || isRecord(item["memory_labels"]);
      const itemDiscovery: Record<string, string> = isRecord(item["memory_labels"])
        ? (Object.fromEntries(Object.entries(item["memory_labels"] as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>)
        : {};
      const serialized = serialize(value);
      if (opts.prefix !== undefined && !k.startsWith(opts.prefix)) continue;
      if (opts.contains !== undefined && !serialized.includes(opts.contains)) continue;
      let labelScore = 0;
      if (hasLabelInfo) {
        if (!norm.security.every((l) => labels.includes(l))) continue;
        labelScore += norm.security.filter((l) => labels.includes(l)).length;
        let discoveryOk = true;
        for (const [dk, dv] of Object.entries(norm.discovery)) {
          if (itemDiscovery[dk] === dv) labelScore += 1;
          else if (!dk.startsWith("tag:")) discoveryOk = false;
        }
        if (!discoveryOk) continue;
      }
      const score =
        (opts.prefix !== undefined && k.startsWith(opts.prefix) ? 2 : 0) +
        (opts.contains !== undefined && serialized.includes(opts.contains) ? 1 : 0) +
        labelScore;
      const version = typeof item["version"] === "string" ? item["version"] : "";
      hits.push({
        key: k,
        value: brandValue(value, labels),
        version,
        etag: version,
        labels,
        namespace,
        source: typeof item["source"] === "string" ? (item["source"] as string) : `memory:${namespace}/${k}`,
        score,
      });
    }
    hits.sort((a, b) => (b.score - a.score) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const limited = opts.limit !== undefined ? hits.slice(0, opts.limit) : hits;
    return { hits: limited, entries: limited, items: limited, ...(raw.next_cursor !== undefined ? { nextCursor: raw.next_cursor } : {}) };
  }

  private async memoryExport(nsRaw: MemoryNamespace, opts: MemoryExportOptions = {}): Promise<MemoryExportResult> {
    const namespace = this.validateMemoryNamespace(nsRaw);
    const params: Record<string, unknown> = { namespace };
    if (opts.format !== undefined) params["format"] = opts.format;
    if (opts.cursor !== undefined) params["cursor"] = opts.cursor;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "memory.export");
    const raw = await this.runRecordedCommand<{ export_id: string; artifact?: ArtifactRef }>("memory.export", stepPath, params, async () => {
      const wire = await this.session.request<Record<string, unknown>>("memory.export", params, {
        stepPath,
        idempotencyKey: this.deriveKey("memory.export", stepPath),
        signal: this.abortSignal,
      });
      const out: { export_id: string; artifact?: ArtifactRef } = {
        export_id: typeof wire["export_id"] === "string" ? (wire["export_id"] as string) : "",
      };
      const art = wire["artifact"];
      if (isRecord(art) && typeof art["$artifact"] === "string") {
        out.artifact = {
          $artifact: art["$artifact"] as string,
          sha256: typeof art["sha256"] === "string" ? art["sha256"] : "",
          bytes: typeof art["bytes"] === "number" ? art["bytes"] : 0,
        };
      }
      return out;
    }, { ordinal });
    return {
      exportId: raw.export_id,
      ...(raw.artifact !== undefined ? { artifactRef: raw.artifact, artifact: raw.artifact } : {}),
    };
  }

  // ------------------------------------------------------------ M4 artifacts (schema-faithful)
  //
  // artifact.put content is a JsonValue (messages.schema): strings ride as
  // plain JSON strings; Uint8Array rides as {"$bytes_base64": "..."} (a
  // JsonValue envelope — the schema has no binary field). Streamed puts use
  // the schema's stream:true producer flow with the same per-chunk envelope;
  // the host assembles content = [envelopes...].
  //
  // Digest rule (coordinator decision, M5): the host digests RAW bytes for
  // $bytes_base64 envelope forms (single envelope or assembled chunk array:
  // sha256/bytes over the decoded bytes), and canonicalBytes(content) for
  // string/JSON content. Receivers verify against that rule.
  // TRANSITIONAL: `artifactDigestPairs` also accepts the legacy pre-M5
  // canonical-envelope pair so receipts from hosts that have not landed the
  // raw rule yet still verify; remove the legacy pair once all hosts digest
  // raw (integrity is still checked either way — both pairs hash the content).
  // Range reads: artifact.get.params has no range field, so the full content
  // is fetched (recorded) and sliced locally; offset/length are also sent as
  // tolerated extension params for future server-side ranging.

  private buildArtifactsLike(): ArtifactsLike {
    return {
      put: (data, opts) => this.artifactsPut(data, opts),
      get: (ref, opts) => this.artifactsGet(ref, opts),
      getRange: (ref, range) => this.artifactsGetRange(ref, range),
      getStream: (ref, opts) => this.artifactsGetStream(ref, opts),
      materialize: (ref) => this.artifactsMaterialize(ref),
      materializeValue: (value) => this.artifactsMaterializeValue(value),
      list: (opts) => this.artifactsList(opts),
      delete: (ref) => this.artifactsDelete(ref),
      ref: (input, opts) => this.artifactsRef(input, opts),
    };
  }

  private normalizeArtifactRef(input: unknown, what = "artifact ref"): { id: string; sha256?: string; bytes?: number } {
    let id: unknown;
    let sha256: unknown;
    let bytes: unknown;
    if (typeof input === "string") {
      id = input;
    } else if (isRecord(input)) {
      if (typeof input["$artifact"] === "string") id = input["$artifact"];
      else if (typeof input["artifact_id"] === "string") id = input["artifact_id"];
      else if (typeof input["artifactId"] === "string") id = input["artifactId"];
      else if (typeof input["id"] === "string") id = input["id"];
      sha256 = input["sha256"];
      bytes = typeof input["bytes"] === "number" ? input["bytes"] : typeof input["sizeBytes"] === "number" ? input["sizeBytes"] : undefined;
    }
    if (typeof id !== "string" || id === "") {
      throw new InvalidArgumentError(`${what} requires a non-empty artifact id`, { subcode: "validation_failed" });
    }
    if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))) {
      throw new InvalidArgumentError(`${what} sha256 must be 64 lowercase hex chars`, { subcode: "validation_failed" });
    }
    if (bytes !== undefined && (!Number.isInteger(bytes) || (bytes as number) < 0)) {
      throw new InvalidArgumentError(`${what} bytes must be a non-negative integer`, { subcode: "validation_failed" });
    }
    return {
      id,
      ...(typeof sha256 === "string" ? { sha256 } : {}),
      ...(typeof bytes === "number" ? { bytes } : {}),
    };
  }

  private exactArtifactRef(id: string, sha256: string, bytes: number): ArtifactRef {
    return { $artifact: id, sha256, bytes };
  }

  private checkRefDigest(ref: { sha256?: string; bytes?: number }, sha256: string, bytes: number): void {
    if ((ref.sha256 !== undefined && ref.sha256 !== sha256) || (ref.bytes !== undefined && ref.bytes !== bytes)) {
      throw new AgentStoreError("protocol_error", "artifact content digest/bytes mismatch against ref", {
        subcode: "artifact_sha_mismatch",
        details: { expected_sha256: ref.sha256 ?? null, actual_sha256: sha256 },
      });
    }
  }

  /** Digest pairs (primary host rule first) a receiver must accept for this content. */
  private artifactDigestPairs(content: unknown): Array<{ sha256: string; bytes: number }> {
    const canonical = { sha256: sha256Hex(canonicalBytes(content)), bytes: canonicalBytes(content).length };
    const isEnv = (v: unknown): boolean => isRecord(v) && Object.keys(v).length === 1 && typeof v["$bytes_base64"] === "string";
    const isEnvArray = Array.isArray(content) && content.every((el) => isEnv(el));
    if (isEnv(content) || isEnvArray) {
      const raw: Uint8Array =
        Array.isArray(content) && content.length === 0 ? new Uint8Array(0) : this.decodeArtifactContent(content);
      const rawPair = { sha256: sha256Hex(raw), bytes: raw.length };
      return rawPair.sha256 === canonical.sha256 && rawPair.bytes === canonical.bytes ? [rawPair] : [rawPair, canonical];
    }
    return [canonical];
  }

  private async artifactPutPlainWire(
    content: unknown,
    mediaType: string,
    filename: string | undefined,
    security: string[],
    discovery: Record<string, string>,
    stepPath: string,
  ): Promise<ArtifactRef> {
    const params: Record<string, unknown> = { content, media_type: mediaType };
    if (filename !== undefined) params["filename"] = filename;
    if (security.length > 0) params["labels"] = security;
    if (Object.keys(discovery).length > 0) params["memory_labels"] = discovery;
    const res = await this.session.request<Record<string, unknown>>("artifact.put", params, {
      stepPath,
      idempotencyKey: this.deriveKey("artifact.put", stepPath),
      signal: this.abortSignal,
      labels: security,
    });
    if (res["streaming"] === true) {
      throw new AgentStoreError("protocol_error", "artifact.put returned streaming for a single-shot put", { subcode: "unexpected_streaming" });
    }
    const artifactId = res["artifact_id"];
    const sha = res["sha256"];
    const bytes = res["bytes"];
    if (typeof artifactId !== "string" || artifactId === "" || typeof sha !== "string" || typeof bytes !== "number") {
      throw new AgentStoreError("protocol_error", "artifact.put response carried no artifact identity", { subcode: "missing_artifact_id" });
    }
    const pairs = this.artifactDigestPairs(content);
    if (!pairs.some((p) => p.sha256 === sha && p.bytes === bytes)) {
      const primary = pairs[0] as { sha256: string; bytes: number };
      throw new AgentStoreError("protocol_error", "artifact.put response digest mismatch", {
        subcode: "artifact_sha_mismatch",
        details: { expected_sha256: primary.sha256, actual_sha256: sha },
      });
    }
    return this.exactArtifactRef(artifactId, sha, bytes);
  }

  private async artifactsPut(data: Uint8Array | string | AsyncIterable<Uint8Array>, opts: ArtifactsPutOptions = {}): Promise<ArtifactRef> {
    const mediaType = opts.contentType ?? opts.mediaType ?? "application/octet-stream";
    if (typeof mediaType !== "string" || mediaType === "") {
      throw new InvalidArgumentError("artifacts.put contentType must be a non-empty string", { subcode: "validation_failed" });
    }
    if (opts.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(opts.sha256)) {
      throw new InvalidArgumentError("artifacts.put sha256 must be 64 lowercase hex chars", { subcode: "validation_failed" });
    }
    assertNoSecret(data, "artifacts.put");
    const norm = this.normalizeLabelsInput(opts.labels, undefined);
    if (norm.security.includes("secret")) {
      throw new SecretExposureError("secret-labelled content must not be put as an artifact (R-14)", { subcode: "secret_exposure", details: { sink: "artifacts.put" } });
    }
    // Union only: explicit opts labels ∪ brands deep-scanned from the data itself.
    const security = [...new Set([...norm.security.filter((l) => l !== "trusted" && l !== "secret"), ...this.advisoryLabelsOf(data)])];
    const stepPath = this.currentPath();

    const isAsyncIterable =
      typeof data === "object" && data !== null && !(data instanceof Uint8Array) && Symbol.asyncIterator in (data as unknown as Record<symbol, unknown>);

    if (isAsyncIterable) {
      const ordinal = this.peekOrdinal(stepPath, "artifact.put");
      return this.runRecordedCommand<ArtifactRef>(
        "artifact.put",
        stepPath,
        { stream: true, media_type: mediaType, filename: opts.filename ?? null },
        async () => {
          // Collect first (single-use generator): validate chunks, brands and
          // the RAW-bytes digest BEFORE any wire is sent, so a sha256 mismatch
          // or secret-branded chunk fails pre-wire. Envelopes are retained for
          // sending (same buffering the pre-M5 codeload already did).
          const envelopes: Array<{ $bytes_base64: string }> = [];
          const rawHash = createHash("sha256");
          let rawBytesTotal = 0;
          const chunkSecurity = new Set<string>(security);
          for await (const chunk of data as AsyncIterable<Uint8Array>) {
            if (!(chunk instanceof Uint8Array)) {
              throw new InvalidArgumentError("artifacts.put stream chunks must be Uint8Array", { subcode: "validation_failed" });
            }
            assertNoSecret(chunk, "artifacts.put");
            for (const l of this.advisoryLabelsOf(chunk)) chunkSecurity.add(l);
            rawHash.update(chunk);
            rawBytesTotal += chunk.length;
            envelopes.push({ $bytes_base64: Buffer.from(chunk).toString("base64") });
          }
          const rawSha = rawHash.digest("hex");
          if (opts.sha256 !== undefined && rawSha !== opts.sha256) {
            throw new InvalidArgumentError("artifacts.put sha256 does not match the streamed bytes", { subcode: "artifact_sha_mismatch" });
          }
          const streamSecurity = [...chunkSecurity];
          const credits = { chunks: 1024, bytes: 16 * 1024 * 1024 };
          const params: Record<string, unknown> = { stream: true, media_type: mediaType, initial_stream_credits: credits };
          if (opts.filename !== undefined) params["filename"] = opts.filename;
          if (streamSecurity.length > 0) params["labels"] = streamSecurity;
          if (Object.keys(norm.discovery).length > 0) params["memory_labels"] = norm.discovery;
          const ack = await this.session.request<Record<string, unknown>>("artifact.put", params, {
            stepPath,
            idempotencyKey: this.deriveKey("artifact.put", stepPath),
            signal: this.abortSignal,
            labels: streamSecurity,
          });
          const streamId = ack["stream_id"];
          if (ack["streaming"] !== true || typeof streamId !== "string" || streamId === "") {
            throw new AgentStoreError("protocol_error", "streaming artifact.put was not accepted with a stream_id", { subcode: "stream_not_accepted" });
          }
          // Schema StreamingAccepted carries no credits; if a host returns
          // granted credits as tolerated extra fields, prefer them over the request.
          const grantedRaw = isRecord(ack["initial_stream_credits"]) ? ack["initial_stream_credits"] : isRecord(ack["credits"]) ? ack["credits"] : undefined;
          const granted =
            grantedRaw !== undefined && typeof grantedRaw["chunks"] === "number" && typeof grantedRaw["bytes"] === "number"
              ? { chunks: grantedRaw["chunks"] as number, bytes: grantedRaw["bytes"] as number }
              : credits;
          this.session.registerProducer(streamId, granted);
          try {
            for (const env of envelopes) {
              await this.session.sendStreamChunk(streamId, env);
            }
            await this.session.endProducerStream(streamId, "completed");
          } catch (err) {
            await this.session.endProducerStream(streamId, "failed").catch(() => undefined);
            throw err;
          }
          // The schema gives a streaming put no completion response carrying the
          // artifact id; discover it by digest (ordered transport: stream.end
          // precedes list). Primary rule: RAW concatenated bytes; legacy
          // canonical-envelope digest accepted during the host transition.
          const canonicalSha = sha256Hex(canonicalBytes(envelopes));
          const canonicalBytesLen = canonicalBytes(envelopes).length;
          const list = await this.session.request<Record<string, unknown>>(
            "artifact.list",
            { limit: 1000 },
            { stepPath, idempotencyKey: this.deriveKey("artifact.list", stepPath), signal: this.abortSignal },
          );
          const items = Array.isArray(list["items"]) ? (list["items"] as Array<Record<string, unknown>>) : [];
          const found =
            items.find((item) => item["sha256"] === rawSha && typeof item["artifact_id"] === "string") ??
            items.find((item) => item["sha256"] === canonicalSha && typeof item["artifact_id"] === "string");
          if (found === undefined) {
            throw new AgentStoreError(
              "protocol_error",
              "streaming artifact.put completed but its artifact id could not be discovered by digest (host assumption: artifact.list exposes sha256 per item)",
              { subcode: "artifact_stream_discovery_failed", details: { expected_sha256: rawSha } },
            );
          }
          const foundId = found["artifact_id"] as string;
          const foundSha = typeof found["sha256"] === "string" ? (found["sha256"] as string) : rawSha;
          const foundBytes = typeof found["bytes"] === "number" ? (found["bytes"] as number) : foundSha === rawSha ? rawBytesTotal : canonicalBytesLen;
          return this.exactArtifactRef(foundId, foundSha, foundBytes);
        },
        { ordinal },
      );
    }

    let content: unknown;
    if (typeof data === "string") {
      // String/JSON content keeps the canonicalBytes digest per schema (host rule).
      if (opts.sha256 !== undefined && sha256Hex(canonicalBytes(data)) !== opts.sha256) {
        throw new InvalidArgumentError("artifacts.put sha256 does not match the canonical string content", { subcode: "artifact_sha_mismatch" });
      }
      content = data;
    } else if (data instanceof Uint8Array) {
      // $bytes_base64 envelope form digests the RAW decoded bytes (host rule).
      if (opts.sha256 !== undefined && sha256Hex(data) !== opts.sha256) {
        throw new InvalidArgumentError("artifacts.put sha256 does not match the bytes", { subcode: "artifact_sha_mismatch" });
      }
      content = { $bytes_base64: Buffer.from(data).toString("base64") };
    } else {
      throw new InvalidArgumentError("artifacts.put data must be Uint8Array, string, or AsyncIterable<Uint8Array>", { subcode: "validation_failed" });
    }
    const params: Record<string, unknown> = { content, media_type: mediaType };
    if (opts.filename !== undefined) params["filename"] = opts.filename;
    if (security.length > 0) params["labels"] = security;
    if (Object.keys(norm.discovery).length > 0) params["memory_labels"] = norm.discovery;
    const ordinal = this.peekOrdinal(stepPath, "artifact.put");
    return this.runRecordedCommand<ArtifactRef>("artifact.put", stepPath, params, async () =>
      this.artifactPutPlainWire(content, mediaType, opts.filename, security, norm.discovery, stepPath), { ordinal });
  }

  private resolveArtifactRange(opts?: ArtifactRangeOptions): { offset: number; length?: number } | undefined {
    if (opts === undefined) return undefined;
    let offset = opts.offset ?? 0;
    let length = opts.length;
    if (opts.range !== undefined) {
      if ("start" in opts.range) {
        offset = opts.range.start;
        length = opts.range.endExclusive !== undefined ? opts.range.endExclusive - opts.range.start : undefined;
      } else {
        offset = opts.range.offset;
        length = opts.range.length;
      }
    }
    if (!Number.isInteger(offset) || offset < 0 || (length !== undefined && (!Number.isInteger(length) || length < 0))) {
      throw new InvalidArgumentError("artifact range offset/length must be non-negative integers", { subcode: "artifact_range_invalid" });
    }
    return { offset, ...(length !== undefined ? { length } : {}) };
  }

  private async artifactGetRaw(refInput: ArtifactRefInput, range?: { offset: number; length?: number }): Promise<ArtifactRawInternal> {
    const ref = this.normalizeArtifactRef(refInput);
    const stepPath = this.currentPath();
    const target: Record<string, unknown> = { artifact_id: ref.id };
    if (range !== undefined) {
      target["offset"] = range.offset;
      target["length"] = range.length ?? null;
    }
    const ordinal = this.peekOrdinal(stepPath, "artifact.get");
    return this.runRecordedCommand<ArtifactRawInternal>("artifact.get", stepPath, target, async () => {
      const params: Record<string, unknown> = { artifact_id: ref.id };
      if (range !== undefined) {
        params["offset"] = range.offset;
        if (range.length !== undefined) params["length"] = range.length;
      }
      const res = await this.session.request<Record<string, unknown>>("artifact.get", params, {
        stepPath,
        idempotencyKey: this.deriveKey("artifact.get", stepPath),
        signal: this.abortSignal,
      });
      const content = res["content"] ?? null;
      const sha = typeof res["sha256"] === "string" ? res["sha256"] : undefined;
      const bytes = typeof res["bytes"] === "number" ? res["bytes"] : undefined;
      // Receiver MUST verify sha256/bytes against content (schema): raw-bytes
      // rule for $bytes_base64 forms, canonicalBytes for string/JSON content
      // (legacy canonical-envelope pair accepted during host transition).
      const pairs = this.artifactDigestPairs(content);
      const primary = pairs[0] as { sha256: string; bytes: number };
      if (sha !== undefined) {
        if (!pairs.some((p) => p.sha256 === sha && (bytes === undefined || p.bytes === bytes))) {
          throw new AgentStoreError("protocol_error", "artifact content sha256 mismatch", { subcode: "artifact_sha_mismatch", details: { expected_sha256: sha, actual_sha256: primary.sha256 } });
        }
      } else if (bytes !== undefined && !pairs.some((p) => p.bytes === bytes)) {
        throw new AgentStoreError("protocol_error", "artifact content byte-length mismatch", { subcode: "artifact_sha_mismatch", details: { expected_bytes: bytes, actual_bytes: primary.bytes } });
      }
      this.checkRefDigest(ref, sha ?? primary.sha256, bytes ?? primary.bytes);
      return {
        content,
        ...(sha !== undefined ? { sha256: sha } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(typeof res["media_type"] === "string" ? { media_type: res["media_type"] as string } : {}),
        labels: this.strArray(res["labels"]),
      };
    }, { ordinal });
  }

  private decodeArtifactContent(content: unknown): Uint8Array {
    if (isRecord(content) && Object.keys(content).length === 1 && typeof content["$bytes_base64"] === "string") {
      return new Uint8Array(Buffer.from(content["$bytes_base64"] as string, "base64"));
    }
    if (
      Array.isArray(content) && content.length > 0 &&
      content.every((el) => isRecord(el) && Object.keys(el).length === 1 && typeof el["$bytes_base64"] === "string")
    ) {
      return new Uint8Array(Buffer.concat(content.map((el) => Buffer.from((el as { $bytes_base64: string }).$bytes_base64, "base64"))));
    }
    if (typeof content === "string") return new Uint8Array(Buffer.from(content, "utf8"));
    return new Uint8Array(canonicalBytes(content));
  }

  private unwrapArtifactContent(content: unknown): unknown {
    if (isRecord(content) && Object.keys(content).length === 1 && typeof content["$bytes_base64"] === "string") {
      return this.decodeArtifactContent(content);
    }
    if (
      Array.isArray(content) && content.length > 0 &&
      content.every((el) => isRecord(el) && Object.keys(el).length === 1 && typeof el["$bytes_base64"] === "string")
    ) {
      return this.decodeArtifactContent(content);
    }
    return content;
  }

  private applyArtifactRange(bytes: Uint8Array, range: { offset: number; length?: number } | undefined): Uint8Array {
    if (range === undefined) return bytes;
    if (range.offset > bytes.length) {
      throw new InvalidArgumentError(`artifact range offset ${range.offset} exceeds artifact length ${bytes.length}`, { subcode: "artifact_range_invalid" });
    }
    const end = range.length !== undefined ? Math.min(bytes.length, range.offset + range.length) : bytes.length;
    return bytes.slice(range.offset, end);
  }

  private async artifactsGet(ref: ArtifactRefInput, opts?: ArtifactRangeOptions): Promise<Uint8Array> {
    const range = this.resolveArtifactRange(opts);
    const raw = await this.artifactGetRaw(ref, range);
    return this.applyArtifactRange(this.decodeArtifactContent(raw.content), range);
  }

  private async artifactsGetRange(ref: ArtifactRefInput, range: { offset: number; length: number } | { start: number; endExclusive: number }): Promise<Uint8Array> {
    if ("start" in range) {
      if (!(range.endExclusive > range.start)) {
        throw new InvalidArgumentError("artifact range endExclusive must exceed start", { subcode: "artifact_range_invalid" });
      }
      return this.artifactsGet(ref, { range: { start: range.start, endExclusive: range.endExclusive } });
    }
    return this.artifactsGet(ref, { range });
  }

  private async *artifactsGetStream(ref: ArtifactRefInput, opts?: ArtifactRangeOptions): AsyncIterable<Uint8Array> {
    const bytes = await this.artifactsGet(ref, opts);
    const CHUNK = 65536;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      yield bytes.slice(i, i + CHUNK);
    }
  }

  private async artifactsMaterialize(ref: ArtifactRefInput): Promise<unknown> {
    const raw = await this.artifactGetRaw(ref, undefined);
    return this.unwrapArtifactContent(raw.content);
  }

  private isArtifactRefShape(value: unknown): boolean {
    if (!isRecord(value) || typeof value["$artifact"] !== "string") return false;
    return Object.keys(value).every((k) => k === "$artifact" || k === "sha256" || k === "bytes");
  }

  private async artifactsMaterializeValue(value: unknown): Promise<unknown> {
    const seen = new Set<object>();
    const walk = async (v: unknown, depth: number): Promise<unknown> => {
      if (depth > 32) throw new InvalidArgumentError("materializeValue exceeded max depth 32", { subcode: "validation_failed" });
      if (this.isArtifactRefShape(v)) return this.artifactsMaterialize(v as ArtifactRef);
      if (typeof v !== "object" || v === null) return v;
      if (seen.has(v)) throw new InvalidArgumentError("materializeValue encountered a cyclic value", { subcode: "validation_failed" });
      seen.add(v);
      try {
        if (Array.isArray(v)) {
          const out: unknown[] = [];
          for (const item of v) out.push(await walk(item, depth + 1));
          return out;
        }
        const out: Record<string, unknown> = {};
        for (const [k, item] of Object.entries(v as Record<string, unknown>)) out[k] = await walk(item, depth + 1);
        return out;
      } finally {
        seen.delete(v);
      }
    };
    return walk(value, 0);
  }

  private async artifactsList(opts: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<ArtifactListResult> {
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 1000)) {
      throw new InvalidArgumentError("artifact.list limit must be an integer in [1,1000]", { subcode: "validation_failed" });
    }
    const params: Record<string, unknown> = {};
    if (opts.prefix !== undefined) params["prefix"] = opts.prefix;
    if (opts.limit !== undefined) params["limit"] = opts.limit;
    if (opts.cursor !== undefined) params["cursor"] = opts.cursor;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "artifact.list");
    const raw = await this.runRecordedCommand<{ items: Array<Record<string, unknown>>; next_cursor?: string }>(
      "artifact.list",
      stepPath,
      params,
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("artifact.list", params, {
          stepPath,
          idempotencyKey: this.deriveKey("artifact.list", stepPath),
          signal: this.abortSignal,
        });
        return {
          items: Array.isArray(wire["items"]) ? (wire["items"] as Array<Record<string, unknown>>) : [],
          ...(typeof wire["next_cursor"] === "string" ? { next_cursor: wire["next_cursor"] } : {}),
        };
      },
      { ordinal },
    );
    let items: ArtifactListItem[] = raw.items
      .filter((item) => typeof item["artifact_id"] === "string")
      .map((item) => ({
        $artifact: item["artifact_id"] as string,
        sha256: typeof item["sha256"] === "string" ? item["sha256"] : "",
        bytes: typeof item["bytes"] === "number" ? item["bytes"] : 0,
        ...(typeof item["media_type"] === "string" ? { mediaType: item["media_type"] as string } : {}),
        ...(typeof item["created_at"] === "string" ? { createdAt: item["created_at"] as string } : {}),
      }));
    if (opts.prefix !== undefined) items = items.filter((i) => i.$artifact.startsWith(opts.prefix as string));
    if (opts.limit !== undefined) items = items.slice(0, opts.limit);
    return { items, refs: items, ...(raw.next_cursor !== undefined ? { nextCursor: raw.next_cursor } : {}) };
  }

  private async artifactsDelete(refInput: ArtifactRefInput): Promise<boolean> {
    const ref = this.normalizeArtifactRef(refInput);
    const params = { artifact_id: ref.id };
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "artifact.delete");
    const res = await this.runRecordedCommand<{ deleted: boolean }>("artifact.delete", stepPath, params, async () => {
      const wire = await this.session.request<Record<string, unknown>>("artifact.delete", params, {
        stepPath,
        idempotencyKey: this.deriveKey("artifact.delete", stepPath),
        signal: this.abortSignal,
      });
      return { deleted: wire["deleted"] === true };
    }, { ordinal });
    return res.deleted;
  }

  private async artifactsRef(input: string | ArtifactRefInput, opts?: { sha256?: string; bytes?: number }): Promise<ArtifactRef> {
    const norm = this.normalizeArtifactRef(input);
    const sha256 = opts?.sha256 ?? norm.sha256;
    const bytes = opts?.bytes ?? norm.bytes;
    if (opts !== undefined && (typeof opts.sha256 !== "string" || typeof opts.bytes !== "number")) {
      throw new InvalidArgumentError("artifacts.ref opts require both sha256 and bytes when supplied", { subcode: "validation_failed" });
    }
    if (sha256 !== undefined && bytes !== undefined) return this.exactArtifactRef(norm.id, sha256, bytes);
    const list = await this.artifactsList({ limit: 1000 });
    const found = [...list.items].reverse().find((i) => i.$artifact === norm.id);
    if (found === undefined) {
      throw new AgentStoreError("not_found", `artifact ${norm.id} not found`, { subcode: "artifact_not_found", details: { artifact_id: norm.id } });
    }
    return this.exactArtifactRef(found.$artifact, found.sha256, found.bytes);
  }

  // ------------------------------------------------------------ M5 children (05 §2.15/App.C, 03 R-11)

  private assertDeclaredChild(pin: AgentRef, what: string): void {
    if (this.declaredChildren === undefined) return;
    const found = this.declaredChildren.some(
      (c) => c.agent_id === pin.agent_id && c.agent_version === pin.agent_version && c.content_digest === pin.content_digest,
    );
    if (!found) {
      throw new PermissionDeniedError(`${what}: agent ${pin.agent_id}@${pin.agent_version} is not declared in children[]`, {
        subcode: "child_not_declared",
        details: { agent_id: pin.agent_id, agent_version: pin.agent_version },
      });
    }
  }

  private resolveCallAgentRef(arg: AgentRefInput): AgentRef {
    if (!isRecord(arg)) {
      throw new InvalidArgumentError("callAgent requires an exact AgentRef pin or an {agentId, versionRange?} selector", {
        subcode: "unpinned_agent_ref",
      });
    }
    if (refField(arg, "content_digest", "contentDigest") !== undefined) {
      const pin = normalizeExactAgentRef(arg, "callAgent ref");
      this.assertDeclaredChild(pin, "callAgent");
      return pin;
    }
    const agentId = refField(arg, "agent_id", "agentId");
    if (agentId === undefined) {
      throw new InvalidArgumentError("callAgent selector requires agentId (and a declared manifest pin to resolve it)", {
        subcode: "unpinned_agent_ref",
      });
    }
    const versionRange = refField(arg, "version_range", "versionRange");
    const exactVersion = refField(arg, "agent_version", "agentVersion");
    if (this.declaredChildren === undefined) {
      throw new InvalidArgumentError(`callAgent cannot resolve unpinned agent ${agentId}: no manifest children pin is declared`, {
        subcode: "unpinned_agent_ref",
        details: { agent_id: agentId },
      });
    }
    let candidates = this.declaredChildren.filter((c) => c.agent_id === agentId);
    if (exactVersion !== undefined) candidates = candidates.filter((c) => c.agent_version === exactVersion);
    if (versionRange !== undefined) candidates = candidates.filter((c) => satisfiesVersionRange(c.agent_version, versionRange));
    const distinct = new Map<string, AgentRef>();
    for (const c of candidates) distinct.set(`${c.agent_version}#${c.content_digest}`, c);
    const uniq = [...distinct.values()];
    if (uniq.length === 0) {
      throw new InvalidArgumentError(
        `callAgent has no declared pin for agent ${agentId}${versionRange !== undefined ? ` matching range ${versionRange}` : ""}`,
        {
          subcode: "unpinned_agent_ref",
          details: { agent_id: agentId, ...(versionRange !== undefined ? { version_range: versionRange } : {}) },
        },
      );
    }
    if (uniq.length > 1) {
      throw new InvalidArgumentError(`callAgent selector for ${agentId} is ambiguous across declared pins; pass an exact AgentRef`, {
        subcode: "unpinned_agent_ref",
        details: { agent_id: agentId, candidates: uniq.map((c) => c.agent_version) },
      });
    }
    return uniq[0] as AgentRef;
  }

  private normalizeChildCallOpts<O>(opts: ChildCallOptions<O> | undefined, what: string): { budgetCapMinor?: number; scopes?: string[]; timeoutMs?: number; outputSchema?: SchemaLike<O> } {
    if (opts === undefined) return {};
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new InvalidArgumentError(`${what} opts must be an object`, { subcode: "validation_failed" });
    }
    let budgetCapMinor: number | undefined;
    const rawBudget: unknown = opts.budget;
    let amount: number | undefined;
    if (typeof rawBudget === "number") {
      amount = rawBudget;
    } else if (isRecord(rawBudget)) {
      const am = rawBudget["amountMinor"];
      if (typeof am !== "number") {
        throw new InvalidArgumentError(`${what} budget object requires a numeric amountMinor`, { subcode: "validation_failed" });
      }
      amount = am;
    } else {
      amount = opts.budgetMinor ?? opts.budgetCapMinor;
    }
    if (amount !== undefined) {
      if (!Number.isInteger(amount) || amount < 0) {
        throw new InvalidArgumentError(`${what} budget amountMinor must be a non-negative integer`, { subcode: "validation_failed" });
      }
      budgetCapMinor = amount;
    }
    let scopes: string[] | undefined;
    if (opts.scopes !== undefined) {
      if (!Array.isArray(opts.scopes) || opts.scopes.some((s) => typeof s !== "string" || s === "")) {
        throw new InvalidArgumentError(`${what} scopes must be an array of non-empty strings`, { subcode: "validation_failed" });
      }
      scopes = [...opts.scopes];
    }
    const timeoutMs = this.timeoutMsOf(opts);
    const outputSchema = (opts.outputSchema ?? opts.output) as SchemaLike<O> | undefined;
    return {
      ...(budgetCapMinor !== undefined ? { budgetCapMinor } : {}),
      ...(scopes !== undefined ? { scopes } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
    };
  }

  async spawnChild<O = unknown>(ref: AgentRef | AgentRefCamel, input: unknown, opts?: SpawnChildOptions<O>): Promise<ChildHandle<O>> {
    const pin = normalizeExactAgentRef(ref, "spawnChild ref");
    this.assertDeclaredChild(pin, "spawnChild");
    assertNoSecret(input, "run.spawn_child");
    const labels = this.advisoryLabelsOf(input);
    const norm = this.normalizeChildCallOpts(opts, "spawnChild");
    const inputJson = this.jsonCloneChecked(input, "spawnChild input");
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "run.spawn_child");
    const target: Record<string, unknown> = {
      agent_ref: pin,
      input: inputJson,
      ...(norm.budgetCapMinor !== undefined ? { budget_cap_minor: norm.budgetCapMinor } : {}),
      ...(norm.scopes !== undefined ? { scopes: norm.scopes } : {}),
      ...(norm.timeoutMs !== undefined ? { timeout_ms: norm.timeoutMs } : {}),
    };
    const res = await this.runRecordedCommand<{ child_run_id: string }>(
      "run.spawn_child",
      stepPath,
      target,
      async () => {
        // Flat agent fields alongside nested agent_ref: schema hosts read the
        // pin object; the runtime-host runner reads flat agent_id/agent_version.
        const params: Record<string, unknown> = {
          ...target,
          agent_id: pin.agent_id,
          agent_version: pin.agent_version,
          content_digest: pin.content_digest,
          ...(labels.length > 0 ? { labels } : {}),
        };
        const wire = await this.session.request<Record<string, unknown>>("run.spawn_child", params, {
          stepPath,
          idempotencyKey: this.deriveKey("run.spawn_child", stepPath),
          signal: this.effectiveSignal(),
          labels,
        });
        const childRunId = typeof wire["child_run_id"] === "string" ? (wire["child_run_id"] as string) : "";
        if (childRunId === "") {
          throw new AgentStoreError("protocol_error", "run.spawn_child response carried no child_run_id", { subcode: "missing_child_run_id" });
        }
        return { child_run_id: childRunId };
      },
      { ordinal },
    );
    return new ChildHandleImpl<O>(this as unknown as AgentContextImpl<unknown>, pin, res.child_run_id, norm.outputSchema);
  }

  async callAgent<O = unknown>(ref: AgentRefInput, input: unknown, opts?: CallAgentOptions<O>): Promise<O> {
    const pin = this.resolveCallAgentRef(ref);
    assertNoSecret(input, "agent.call");
    const inputLabels = this.advisoryLabelsOf(input);
    const norm = this.normalizeChildCallOpts(opts, "callAgent");
    const inputJson = this.jsonCloneChecked(input, "callAgent input");
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "agent.call");
    const target: Record<string, unknown> = {
      agent_ref: pin,
      input: inputJson,
      ...(norm.budgetCapMinor !== undefined ? { budget_cap_minor: norm.budgetCapMinor } : {}),
      ...(norm.scopes !== undefined ? { scopes: norm.scopes } : {}),
      ...(norm.timeoutMs !== undefined ? { timeout_ms: norm.timeoutMs } : {}),
    };
    const raw = await this.runRecordedCommand<Record<string, unknown>>(
      "agent.call",
      stepPath,
      target,
      async () => {
        // Flat fields alongside nested agent_ref (runtime-host resolver reads
        // agent_id / exact_version|version / digest|content_digest).
        const params: Record<string, unknown> = {
          ...target,
          agent_id: pin.agent_id,
          agent_version: pin.agent_version,
          exact_version: pin.agent_version,
          content_digest: pin.content_digest,
          digest: pin.content_digest,
          ...(inputLabels.length > 0 ? { labels: inputLabels } : {}),
        };
        const wire = await this.session.request<Record<string, unknown>>("agent.call", params, {
          stepPath,
          idempotencyKey: this.deriveKey("agent.call", stepPath),
          signal: this.effectiveSignal(),
          labels: inputLabels,
          ...(norm.timeoutMs !== undefined ? { timeoutMs: norm.timeoutMs } : {}),
        });
        return wire;
      },
      { ordinal },
    );
    const outputRaw = raw["output"] ?? null;
    const validated = norm.outputSchema !== undefined ? validateWithSchema(norm.outputSchema, outputRaw, `agent.call ${pin.agent_id} output`) : outputRaw;
    const respLabels = this.strArray(raw["labels"]);
    // Join semantics: callee output inherits input brands ∪ host response labels.
    return brandValue(validated, [...new Set([...inputLabels, ...respLabels])]) as O;
  }

  private childOutcomeOf(value: unknown, childRunId: string): { status: string; output: unknown; errorBody: Record<string, unknown> | undefined; labels: string[] } {
    void childRunId;
    if (!isRecord(value)) return { status: "completed", output: value ?? null, errorBody: undefined, labels: [] };
    const labels = this.strArray(value["labels"]);
    const errorBody = isRecord(value["error"]) && typeof value["error"]["code"] === "string" ? (value["error"] as Record<string, unknown>) : undefined;
    const statusRaw = value["status"];
    if (typeof statusRaw === "string" && ["completed", "failed", "cancelled", "pending"].includes(statusRaw)) {
      const output = "outcome" in value ? value["outcome"] : "output" in value ? value["output"] : null;
      return { status: statusRaw, output: output ?? null, errorBody, labels };
    }
    const outcomeRaw = value["outcome"];
    if (typeof outcomeRaw === "string" && ["completed", "failed", "cancelled"].includes(outcomeRaw)) {
      const output = "output" in value ? value["output"] : "result" in value ? value["result"] : null;
      return { status: outcomeRaw, output: output ?? null, errorBody, labels };
    }
    // Unknown shape: treat the whole value as the child output (documented leniency).
    return { status: "completed", output: value, errorBody, labels };
  }

  /** Backing implementation for `ChildHandle.await()` (public on the impl class, not on the interface). */
  async awaitChild<O>(childRunId: string, outputSchema: SchemaLike<O> | undefined, opts?: ChildAwaitOptions): Promise<O> {
    if (typeof childRunId !== "string" || childRunId === "") {
      throw new InvalidArgumentError("child await requires a child run id", { subcode: "validation_failed" });
    }
    const timeoutMs = opts?.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0)) {
      throw new InvalidArgumentError("child await timeoutMs must be a non-negative integer", { subcode: "validation_failed" });
    }
    const sources: WaitSource[] = [{ kind: "child", childRunId }];
    if (timeoutMs !== undefined) sources.push({ kind: "timeout", ms: timeoutMs });
    const result = await this.waitFor(sources);
    if (result.source_kind === "timeout") {
      throw new WaitTimeoutError(`child ${childRunId} did not finish before the wait timeout`, {
        subcode: "wait_timeout",
        details: { child_run_id: childRunId },
      });
    }
    if (result.source_kind !== "child") {
      throw new AgentStoreError("protocol_error", `child wait resolved as ${result.source_kind}`, { subcode: "unexpected_wait_source" });
    }
    const outcome = this.childOutcomeOf(result.value, childRunId);
    if (outcome.status === "cancelled") {
      if (outcome.errorBody !== undefined) throw agentErrorFromWire(outcome.errorBody as unknown as ArpErrorBodyLike);
      throw new CancelledError(`child run ${childRunId} was cancelled`, { subcode: "child_cancelled", details: { child_run_id: childRunId } });
    }
    if (outcome.status !== "completed") {
      if (outcome.errorBody !== undefined) throw agentErrorFromWire(outcome.errorBody as unknown as ArpErrorBodyLike);
      throw new ChildAgentFailedError(`child run ${childRunId} failed`, { details: { child_run_id: childRunId } });
    }
    const validated = outputSchema !== undefined ? validateWithSchema(outputSchema, outcome.output, `child ${childRunId} output`) : outcome.output;
    return brandValue(validated, outcome.labels) as O;
  }

  /** Backing implementation for `ChildHandle.cancel()` (public on the impl class, not on the interface). */
  async cancelChild(childRunId: string, reason?: string): Promise<boolean> {
    if (typeof childRunId !== "string" || childRunId === "") {
      throw new InvalidArgumentError("child.cancel requires a child run id", { subcode: "validation_failed" });
    }
    if (reason !== undefined && typeof reason !== "string") {
      throw new InvalidArgumentError("child.cancel reason must be a string", { subcode: "validation_failed" });
    }
    const effectiveReason = reason !== undefined && reason !== "" ? reason : undefined;
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "child.cancel");
    const target: Record<string, unknown> = { child_run_id: childRunId, ...(effectiveReason !== undefined ? { reason: effectiveReason } : {}) };
    const res = await this.runRecordedCommand<{ cancelled: boolean }>(
      "child.cancel",
      stepPath,
      target,
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("child.cancel", { ...target }, {
          stepPath,
          idempotencyKey: this.deriveKey("child.cancel", stepPath),
          signal: this.effectiveSignal(),
        });
        return { cancelled: wire["cancelled"] === true };
      },
      { ordinal },
    );
    return res.cancelled;
  }

  // ------------------------------------------------------------ M5 triggers (03 trigger.register/unregister)

  async triggerRegister(
    specArg: TriggerSpecInput,
    handlerOrOpts?: TriggerHandler | TriggerRegisterOptions,
    optsArg?: TriggerRegisterOptions,
  ): Promise<TriggerRegisterResult> {
    assertNoSecret(specArg, "trigger.register");
    const specWire = triggerSpecToWire(specArg);
    let handler: TriggerHandler | undefined;
    let opts: TriggerRegisterOptions | undefined;
    if (typeof handlerOrOpts === "function") {
      handler = handlerOrOpts;
      opts = optsArg;
    } else if (isRecord(handlerOrOpts)) {
      opts = handlerOrOpts;
    } else {
      opts = optsArg;
    }
    const specAny = specArg as unknown as Record<string, unknown>;
    const concurrencyKey =
      opts?.concurrencyKey ??
      (typeof specAny["concurrencyKey"] === "string" ? (specAny["concurrencyKey"] as string) : undefined) ??
      (typeof specAny["concurrency_key"] === "string" ? (specAny["concurrency_key"] as string) : undefined);
    const overlapRaw: unknown =
      opts?.overlapPolicy ?? specAny["overlapPolicy"] ?? specAny["overlap_policy"] ?? specAny["overlap_mode"];
    if (concurrencyKey !== undefined && concurrencyKey === "") {
      throw new InvalidArgumentError("trigger register concurrencyKey must be a non-empty string", { subcode: "validation_failed" });
    }
    // Wire overlap form: object `{mode, maxDepth?, windowMs?}` (runtime-host)
    // plus flat `overlap_mode` string; a bare string opts value means mode.
    let overlapWire: Record<string, unknown> | undefined;
    let overlapMode: string | undefined;
    if (typeof overlapRaw === "string") {
      if (overlapRaw === "") {
        throw new InvalidArgumentError("trigger register overlapPolicy must be a non-empty string", { subcode: "validation_failed" });
      }
      overlapMode = overlapRaw;
      overlapWire = { mode: overlapRaw };
    } else if (isRecord(overlapRaw)) {
      const mode = overlapRaw["mode"];
      if (typeof mode !== "string" || mode === "") {
        throw new InvalidArgumentError("trigger register overlapPolicy object requires a non-empty mode string", { subcode: "validation_failed" });
      }
      for (const k of ["maxDepth", "max_depth", "windowMs", "window_ms"] as const) {
        const v = overlapRaw[k];
        if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
          throw new InvalidArgumentError(`trigger register overlapPolicy.${k} must be a non-negative integer`, { subcode: "validation_failed" });
        }
      }
      overlapMode = mode;
      overlapWire = { ...overlapRaw };
    } else if (overlapRaw !== undefined) {
      throw new InvalidArgumentError("trigger register overlapPolicy must be a string or a policy object", { subcode: "validation_failed" });
    }
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "trigger.register");
    // Params carry BOTH the schema form (`trigger_spec`) and flattened spec
    // fields (runtime-host buildTriggerRecord reads params.kind/cron/path/...).
    const target: Record<string, unknown> = {
      trigger_spec: specWire,
      ...specWire,
      ...(concurrencyKey !== undefined ? { concurrency_key: concurrencyKey } : {}),
      ...(overlapWire !== undefined ? { overlap_policy: overlapWire } : {}),
      ...(overlapMode !== undefined ? { overlap_mode: overlapMode } : {}),
    };
    const res = await this.runRecordedCommand<{ trigger_id: string }>(
      "trigger.register",
      stepPath,
      target,
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("trigger.register", { ...target }, {
          stepPath,
          idempotencyKey: this.deriveKey("trigger.register", stepPath),
          signal: this.effectiveSignal(),
        });
        const triggerId = typeof wire["trigger_id"] === "string" ? (wire["trigger_id"] as string) : "";
        if (triggerId === "") {
          throw new AgentStoreError("protocol_error", "trigger.register response carried no trigger_id", { subcode: "missing_trigger_id" });
        }
        return { trigger_id: triggerId };
      },
      { ordinal },
    );
    if (handler !== undefined) this.triggerHandlers.set(res.trigger_id, handler);
    const self = this;
    const triggerId = res.trigger_id;
    const result: TriggerRegisterResult = {
      triggerId,
      unregister: (): Promise<boolean> => self.triggerUnregister(triggerId),
    };
    return result;
  }

  async triggerUnregister(triggerId: string): Promise<boolean> {
    if (typeof triggerId !== "string" || triggerId === "") {
      throw new InvalidArgumentError("trigger.unregister requires a trigger id", { subcode: "validation_failed" });
    }
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "trigger.unregister");
    const res = await this.runRecordedCommand<{ unregistered: boolean }>(
      "trigger.unregister",
      stepPath,
      { trigger_id: triggerId },
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("trigger.unregister", { trigger_id: triggerId }, {
          stepPath,
          idempotencyKey: this.deriveKey("trigger.unregister", stepPath),
          signal: this.effectiveSignal(),
        });
        // Simulator schema result is {unregistered}; runtime-host returns {deleted}.
        return { unregistered: wire["unregistered"] === true || wire["deleted"] === true };
      },
      { ordinal },
    );
    this.triggerHandlers.delete(triggerId);
    return res.unregistered;
  }

  // ------------------------------------------------------------ M4 context budgeter (05 §6.3)

  private defaultContextTier(): ModelTier {
    return (this.declaredTiers !== undefined && this.declaredTiers.length > 0 ? (this.declaredTiers[0] as ModelTier) : "balanced");
  }

  private resolveContextContent(content: ContextContentInput, defaultRole: ContextSegment["role"]): { role: ContextSegment["role"]; text: string } {
    if (typeof content === "function") {
      return this.resolveContextContent((content as () => string | ModelMessageLike)(), defaultRole);
    }
    if (typeof content === "string") return { role: defaultRole, text: content };
    if (isRecord(content)) {
      const roleRaw = content["role"];
      const role = roleRaw === "system" || roleRaw === "user" || roleRaw === "assistant" || roleRaw === "tool" ? roleRaw : defaultRole;
      const raw = (content as ModelMessageLike).content;
      if (typeof raw === "string") return { role, text: raw };
      if (Array.isArray(raw)) {
        return { role, text: raw.map((p) => (isRecord(p) && typeof p["text"] === "string" ? (p["text"] as string) : "")).join("") };
      }
    }
    throw new InvalidArgumentError("context segment content must be a string, a model message, or a provider function returning one", { subcode: "validation_failed" });
  }

  private upsertContextSegment(seg: { id: string; role: ContextSegment["role"]; content: string; pinned: boolean; summary?: boolean; labels?: string[] }): void {
    const entry = { ...seg, labels: seg.labels ?? [] };
    const idx = this.contextSegments.findIndex((s) => s.id === seg.id);
    if (idx >= 0) this.contextSegments[idx] = entry;
    else this.contextSegments.push(entry);
  }

  /** Capture brands from raw segment content BEFORE it collapses to a text string. */
  private segmentRawAndLabels(content: ContextContentInput, sink: string): { raw: string | ModelMessageLike; labels: string[] } {
    const raw: unknown = typeof content === "function" ? (content as () => unknown)() : content;
    assertNoSecret(raw, sink);
    return { raw: raw as string | ModelMessageLike, labels: this.advisoryLabelsOf(raw) };
  }

  private async contextAdd(entry: ContextSegmentInput | (ModelMessageLike & { id?: string; pinned?: boolean })): Promise<void> {
    if (!isRecord(entry) || !("content" in entry)) {
      throw new InvalidArgumentError("context.add requires an entry with content", { subcode: "validation_failed" });
    }
    const e = entry as ContextSegmentInput & { role?: ContextSegment["role"] };
    const id = typeof e.id === "string" && e.id !== "" ? e.id : `seg:${this.contextSegCounter++}`;
    const { raw, labels } = this.segmentRawAndLabels(e.content as ContextContentInput, "context.add");
    const resolved = this.resolveContextContent(raw, e.role ?? "user");
    this.upsertContextSegment({
      id,
      role: resolved.role,
      content: resolved.text,
      pinned: e.pinned === true,
      labels,
    });
  }

  private async contextPin(id: string, content: ContextContentInput, pinned: boolean): Promise<void> {
    if (typeof id !== "string" || id === "") throw new InvalidArgumentError("context segment id must be a non-empty string", { subcode: "validation_failed" });
    const { raw, labels } = this.segmentRawAndLabels(content, "context.pin");
    const resolved = this.resolveContextContent(raw, pinned ? "system" : "user");
    this.upsertContextSegment({ id, role: resolved.role, content: resolved.text, pinned, labels });
  }

  private contextMessages(): readonly ContextSegment[] {
    const pinned = this.contextSegments.filter((s) => s.pinned);
    const evictable = this.contextSegments.filter((s) => !s.pinned);
    return [...pinned, ...evictable].map((s) => ({ id: s.id, role: s.role, content: s.content, pinned: s.pinned }));
  }

  private contextRemove(id: string): boolean {
    const idx = this.contextSegments.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    this.contextSegments.splice(idx, 1);
    return true;
  }

  private async contextTokens(tier?: ModelTier): Promise<ContextTokensResult> {
    const effectiveTier = tier ?? this.defaultContextTier();
    this.checkTier(effectiveTier);
    const segments: ContextTokensSegment[] = [];
    let total = 0;
    for (const seg of this.contextSegments) {
      const tokens = await this.modelCountTokens({ tier: effectiveTier, text: seg.content, labels: seg.labels });
      segments.push({ id: seg.id, tokens });
      total += tokens;
    }
    return { totalTokens: total, segments };
  }

  private compactSummaryId(policy: CompactPolicy, evictedIds: string[]): string {
    return `compact:${sha256Hex(canonicalBytes({ policy, evicted_ids: evictedIds })).slice(0, 12)}`;
  }

  private async contextCompact(policy: CompactPolicy, opts: CompactOptions = {}): Promise<CompactResult> {
    if (!["sliding_window", "summarize_older_turns", "hierarchical_digest"].includes(policy)) {
      throw new InvalidArgumentError(`unknown compact policy: ${String(policy)}`, { subcode: "validation_failed" });
    }
    const model = this.checkTier(opts.tier ?? this.defaultContextTier());
    const limitMax = typeof this.limits["max_context_tokens"] === "number" ? (this.limits["max_context_tokens"] as number) : undefined;
    const maxTokens = opts.maxTokens ?? opts.targetTokens ?? limitMax;
    if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
      throw new InvalidArgumentError("compact maxTokens must be a positive integer", { subcode: "validation_failed" });
    }
    if (opts.keepRecent !== undefined && (!Number.isInteger(opts.keepRecent) || opts.keepRecent < 0)) {
      throw new InvalidArgumentError("compact keepRecent must be a non-negative integer", { subcode: "validation_failed" });
    }
    const preservePinned = opts.preservePinned ?? true;
    const offload = opts.offloadToArtifact ?? true;
    const snapshot = this.contextSegments.map((s) => ({ ...s }));
    const target = {
      policy,
      tier: model,
      max_tokens: maxTokens ?? null,
      preserve_pinned: preservePinned,
      offload_to_artifact: offload,
      keep_recent: opts.keepRecent ?? null,
      segments: snapshot.map((s) => ({ id: s.id, role: s.role, pinned: s.pinned, summary: s.summary === true, content: s.content })),
    };
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "context.compact");
    const record = await this.runRecordedCommand<CompactRecord>("context.compact", stepPath, target, async () =>
      this.compactLive(snapshot, { policy, model, maxTokens, preservePinned, offload, keepRecent: opts.keepRecent }, stepPath), { ordinal });
    // Apply the window transformation locally (live and replay alike): the
    // recorded result carries evicted ids + summary so replay rebuilds the
    // exact post-compact window without re-running model/artifact wires.
    for (const id of record.evictedIds) this.contextRemove(id);
    if (record.summary !== undefined && record.summaryId !== undefined) {
      this.upsertContextSegment({ id: record.summaryId, role: "system", content: record.summary, pinned: true, summary: true, labels: record.summaryLabels ?? [] });
    }
    return {
      policy,
      beforeTokens: record.beforeTokens,
      afterTokens: record.afterTokens,
      evictedIds: record.evictedIds,
      ...(record.summary !== undefined ? { summary: record.summary } : {}),
      ...(record.artifactRef !== undefined && record.artifactRef !== null ? { artifactRef: record.artifactRef } : {}),
    };
  }

  private async compactLive(
    snapshot: Array<{ id: string; role: ContextSegment["role"]; content: string; pinned: boolean; summary?: boolean; labels: string[] }>,
    plan: { policy: CompactPolicy; model: string; maxTokens?: number | undefined; preservePinned: boolean; offload: boolean; keepRecent?: number | undefined },
    stepPath: string,
  ): Promise<CompactRecord> {
    const tokenById = new Map<string, number>();
    let beforeTokens = 0;
    for (const seg of snapshot) {
      const tokens = await this.countTokensPlainWire(plan.model, seg.content, stepPath, undefined, seg.labels);
      tokenById.set(seg.id, tokens);
      beforeTokens += tokens;
    }
    const pinnedTotal = snapshot.filter((s) => s.pinned).reduce((acc, s) => acc + (tokenById.get(s.id) ?? 0), 0);
    if (plan.preservePinned && plan.maxTokens !== undefined && pinnedTotal > plan.maxTokens) {
      throw new InvalidArgumentError(`pinned context segments alone (${pinnedTotal} tokens) exceed the compact target (${plan.maxTokens})`, {
        subcode: "context_too_large",
        details: { pinned_tokens: pinnedTotal, max_tokens: plan.maxTokens },
      });
    }
    const evictableSegs = snapshot.filter((s) => !s.pinned);
    const summarySegs = snapshot.filter((s) => s.summary === true);
    const pinnedPlain = snapshot.filter((s) => s.pinned && s.summary !== true);
    let ordered: typeof snapshot;
    if (plan.policy === "hierarchical_digest") {
      ordered = [...summarySegs, ...evictableSegs, ...(plan.preservePinned ? [] : pinnedPlain)];
    } else {
      ordered = [...evictableSegs, ...(plan.preservePinned ? [] : pinnedPlain)];
    }
    if (plan.keepRecent !== undefined && plan.keepRecent > 0) {
      const protectedIds = new Set(evictableSegs.slice(-plan.keepRecent).map((s) => s.id));
      ordered = ordered.filter((s) => !protectedIds.has(s.id));
    }
    let evict: typeof snapshot;
    if (ordered.length === 0) {
      return { beforeTokens, afterTokens: beforeTokens, evictedIds: [] };
    }
    if (plan.maxTokens !== undefined) {
      evict = [];
      let current = beforeTokens;
      for (const seg of ordered) {
        if (current <= plan.maxTokens) break;
        evict.push(seg);
        current -= tokenById.get(seg.id) ?? 0;
      }
    } else {
      const count = plan.keepRecent !== undefined ? Math.max(0, ordered.length) : Math.ceil(ordered.length / 2);
      evict = ordered.slice(0, count);
    }
    if (evict.length === 0) {
      return { beforeTokens, afterTokens: beforeTokens, evictedIds: [] };
    }
    const evictedIds = evict.map((s) => s.id);
    const evictedTokens = evict.reduce((acc, s) => acc + (tokenById.get(s.id) ?? 0), 0);
    // Compaction outputs inherit the join of evicted labels (06 T-25: no downgrade).
    const evictedLabels = [...new Set(evict.flatMap((s) => s.labels))];
    let artifactRef: ArtifactRef | null = null;
    if (plan.offload) {
      const rawTurns = canonicalize(evict.map((s) => ({ id: s.id, role: s.role, content: s.content, pinned: s.pinned })));
      artifactRef = await this.artifactPutPlainWire(rawTurns, "application/json", undefined, evictedLabels, {}, stepPath);
    }
    const offloadNote = artifactRef !== null ? ` offloaded to artifact ${artifactRef.$artifact}` : "";
    let summary: string;
    let summaryLabels = [...evictedLabels];
    if (plan.policy === "sliding_window") {
      summary = `[compacted ${evict.length} turn(s)${offloadNote}]`;
    } else {
      const instruction =
        plan.policy === "hierarchical_digest"
          ? "Combine the following earlier turns and prior digests into one hierarchical digest. Preserve facts, decisions, ids and open items. Plain text only."
          : "Summarize the following earlier turns concisely. Preserve facts, decisions, ids and open items. Plain text only.";
      const messages = [
        { role: "system", content: instruction },
        { role: "user", content: evict.map((s) => `${s.id} (${s.role}): ${s.content}`).join("\n") },
      ];
      const res = await this.session.request<Record<string, unknown>>(
        "model.generate",
        { model: plan.model, messages, ...(evictedLabels.length > 0 ? { labels: evictedLabels } : {}) },
        {
          stepPath,
          idempotencyKey: this.deriveKey("model.generate", stepPath),
          signal: this.abortSignal,
          labels: evictedLabels,
        },
      );
      if (res["streaming"] === true) {
        throw new ModelFailedError("compaction summarization returned a streaming result", { subcode: "streaming_unsupported" });
      }
      summaryLabels = [...new Set([...evictedLabels, ...this.strArray(res["labels"])])];
      summary = this.contentToText(res["content"]);
      if (summary.trim() === "") {
        throw new ModelFailedError("compaction summarization returned an empty summary", { subcode: "compact_summary_empty" });
      }
      if (artifactRef !== null) summary += `\n[raw turns offloaded to artifact ${artifactRef.$artifact} sha256:${artifactRef.sha256}]`;
    }
    const summaryTokens = await this.countTokensPlainWire(plan.model, summary, stepPath, undefined, summaryLabels);
    return {
      beforeTokens,
      afterTokens: beforeTokens - evictedTokens + summaryTokens,
      evictedIds,
      summary,
      summaryId: this.compactSummaryId(plan.policy, evictedIds),
      summaryLabels,
      artifactRef,
    };
  }

  // ------------------------------------------------------------ M4 ui (ephemeral display, NOT recorded)

  private buildUiLike(): UiLike {
    return {
      markdown: (text, opts) => uiMarkdown(text, opts),
      codeBlock: (code, opts) => uiCodeBlock(code, opts),
      codeDiff: (diff, opts) => uiCodeDiff(diff, opts),
      callout: (text, opts) => uiCallout(text, opts),
      citationList: (items, opts) => uiCitationList(items, opts),
      metricCard: (label, value, opts) => uiMetricCard(label, value, opts),
      dataTable: (columns, rows, opts) => uiDataTable(columns, rows, opts),
      chart: (kind, data, opts) => uiChart(kind, data, opts),
      keyValueList: (items, opts) => uiKeyValueList(items, opts),
      statusBadge: (label, opts) => uiStatusBadge(label, opts),
      stepTimeline: (steps, opts) => uiStepTimeline(steps, opts),
      progressBar: (value, opts) => uiProgressBar(value, opts),
      artifactPreview: (artifact, opts) => uiArtifactPreview(artifact, opts),
      costSummary: (amountMinor, currency, opts) => uiCostSummary(amountMinor, currency, opts),
      actionRow: (actions, opts) => uiActionRow(actions, opts),
      approvalCard: (approvalId, prompt, opts) => uiApprovalCard(approvalId, prompt, opts),
      inlineForm: (formId, fields, opts) => uiInlineForm(formId, fields, opts),
      render: (component, opts) => this.uiRender(component, opts),
      patch: (id, ops) => this.uiPatch(id, ops),
      remove: (id) => this.uiRemove(id),
    };
  }

  private trackRendered(components: readonly UiComponent[], mode: "replace" | "append"): void {
    if (mode === "replace") {
      this.renderedComponents.clear();
      this.renderedOrder = [];
    }
    for (const c of components) {
      if (typeof c.id === "string" && c.id !== "") {
        if (!this.renderedComponents.has(c.id)) this.renderedOrder.push(c.id);
        this.renderedComponents.set(c.id, c);
      }
    }
  }

  private async uiRender(input: UiComponent | readonly UiComponent[], opts: UiRenderOptions = {}): Promise<UiRenderResult> {
    const list = (Array.isArray(input) ? [...input] : [input]) as UiComponent[];
    if (list.length === 0) throw new InvalidArgumentError("ui.render requires at least one component", { subcode: "validation_failed" });
    for (const c of list) {
      assertNoSecret(c, "ui.render");
      assertUiComponentShape(c);
    }
    const mode = opts.mode ?? "replace";
    const ops = list.map((component, i) =>
      i === 0 && mode === "replace" ? { op: "replace", component } : { op: "append", component });
    const params: Record<string, unknown> = { ops, step_path: this.currentPath() };
    if (opts.renderId !== undefined) params["render_id"] = opts.renderId;
    const res = await this.session.request<Record<string, unknown>>("ui.render", params, {
      stepPath: this.currentPath(),
      labels: this.advisoryLabelsOf(list),
    });
    this.trackRendered(list, mode);
    return { ...(typeof res["render_id"] === "string" ? { renderId: res["render_id"] as string } : {}) };
  }

  private async uiPatch(id: string, ops: readonly UiPatchOp[]): Promise<UiRenderResult> {
    if (typeof id !== "string" || id === "") throw new InvalidArgumentError("ui.patch requires a non-empty component id", { subcode: "validation_failed" });
    if (!Array.isArray(ops) || ops.length === 0) throw new InvalidArgumentError("ui.patch requires at least one op", { subcode: "validation_failed" });
    const known = this.renderedComponents.get(id);
    const allowed = known !== undefined ? COMPONENT_FIELDS[known.type] : ALL_COMPONENT_FIELDS;
    const patch: Record<string, unknown> = {};
    const removedFields = new Set<string>();
    for (const opItem of ops) {
      if (!isRecord(opItem) || !["replace", "add", "remove"].includes(opItem["op"] as string)) {
        throw new InvalidArgumentError('ui.patch ops must be {op:"replace"|"add"|"remove", path, value?}', { subcode: "validation_failed" });
      }
      const path = opItem["path"];
      const match = typeof path === "string" ? /^\/([A-Za-z_][A-Za-z0-9_]*)$/.exec(path) : null;
      if (match === null) throw new InvalidArgumentError(`ui.patch path must be a single-segment pointer like "/text", got ${JSON.stringify(path)}`, { subcode: "validation_failed" });
      const field = match[1] as string;
      if (field === "type" || field === "id") throw new InvalidArgumentError(`ui.patch must not change "${field}"`, { subcode: "validation_failed" });
      if (!allowed.includes(field)) {
        throw new InvalidArgumentError(`ui.patch field "${field}" is not a known field${known !== undefined ? ` for component type ${known.type}` : ""}`, { subcode: "validation_failed" });
      }
      if (opItem["op"] === "remove") {
        patch[field] = null;
        removedFields.add(field);
      } else {
        if (!("value" in opItem)) throw new InvalidArgumentError(`ui.patch op for "${field}" requires a value`, { subcode: "validation_failed" });
        assertNoSecret(opItem["value"], "ui.patch");
        patch[field] = this.jsonCloneCheckedStrict(opItem["value"], "ui.patch value");
        removedFields.delete(field);
      }
    }
    assertNoSecret(patch, "ui.patch");
    const params: Record<string, unknown> = { ops: [{ op: "update", id, patch }], step_path: this.currentPath() };
    const res = await this.session.request<Record<string, unknown>>("ui.render", params, {
      stepPath: this.currentPath(),
      labels: this.advisoryLabelsOf(ops),
    });
    if (known !== undefined) {
      const merged: Record<string, unknown> = { ...(known as Record<string, unknown>) };
      for (const [k, v] of Object.entries(patch)) {
        if (removedFields.has(k)) delete merged[k];
        else merged[k] = v;
      }
      this.renderedComponents.set(id, merged as unknown as UiComponent);
    }
    return { ...(typeof res["render_id"] === "string" ? { renderId: res["render_id"] as string } : {}) };
  }

  private async uiRemove(id: string): Promise<UiRenderResult> {
    if (typeof id !== "string" || id === "") throw new InvalidArgumentError("ui.remove requires a non-empty component id", { subcode: "validation_failed" });
    if (!this.renderedComponents.has(id)) {
      throw new InvalidArgumentError(`ui.remove: unknown component id "${id}" (must have been rendered by this run)`, { subcode: "validation_failed" });
    }
    const removedComponent = this.renderedComponents.get(id);
    this.renderedComponents.delete(id);
    this.renderedOrder = this.renderedOrder.filter((x) => x !== id);
    const remaining = this.renderedOrder.map((x) => this.renderedComponents.get(x) as UiComponent);
    let ops: Array<Record<string, unknown>>;
    if (remaining.length > 0) {
      ops = remaining.map((component, i) => (i === 0 ? { op: "replace", component } : { op: "append", component }));
    } else {
      // agent-ui RenderOp has no remove variant; the update patch object is
      // additionalProperties-tolerant, so __removed is the extension marker.
      // Tracked components without ids are not represented in this tree.
      ops = [{ op: "update", id, patch: { __removed: true } }];
    }
    const params: Record<string, unknown> = { ops, step_path: this.currentPath() };
    const res = await this.session.request<Record<string, unknown>>("ui.render", params, {
      stepPath: this.currentPath(),
      labels: this.advisoryLabelsOf(removedComponent ?? {}),
    });
    return { ...(typeof res["render_id"] === "string" ? { renderId: res["render_id"] as string } : {}) };
  }

  // ------------------------------------------------------------ M4 notify + secrets

  private async notifyUserImpl(opts: NotifyUserOptions): Promise<NotifyResult> {
    assertNoSecret(opts, "notify.user");
    const title = typeof opts?.title === "string" ? opts.title : undefined;
    const body = typeof opts?.body === "string" ? opts.body : undefined;
    if ((title !== undefined && opts.title !== title) || (body !== undefined && opts.body !== body)) {
      throw new InvalidArgumentError("notify.user title/body must be strings", { subcode: "validation_failed" });
    }
    if ((title === undefined || title === "") && (body === undefined || body === "")) {
      throw new InvalidArgumentError("notify.user requires a non-empty title or body", { subcode: "validation_failed" });
    }
    const severity = opts.severity ?? "info";
    if (!["info", "success", "warning", "error"].includes(severity)) {
      throw new InvalidArgumentError(`notify.user severity must be info|success|warning|error, got ${String(severity)}`, { subcode: "validation_failed" });
    }
    const message = title !== undefined && title !== "" && body !== undefined && body !== "" ? `${title}\n${body}` : ((title ?? body) as string);
    const labels = this.advisoryLabelsOf(opts);
    const stepPath = this.currentPath();
    const ordinal = this.peekOrdinal(stepPath, "notify.user");
    const res = await this.runRecordedCommand<{ notification_id: string }>(
      "notify.user",
      stepPath,
      { message, severity },
      async () => {
        const wire = await this.session.request<Record<string, unknown>>("notify.user", { message, severity }, {
          stepPath,
          idempotencyKey: this.deriveKey("notify.user", stepPath),
          signal: this.abortSignal,
          labels,
        });
        return { notification_id: typeof wire["notification_id"] === "string" ? (wire["notification_id"] as string) : "" };
      },
      { ordinal },
    );
    return { notificationId: res.notification_id };
  }

  private async secretGetImpl(name: unknown, opts?: { purpose?: string; required?: boolean }): Promise<SecretHandle> {
    void opts?.required; // App.C: no existence oracle; host denies uniformly.
    if (typeof name !== "string" || name.trim() === "") {
      throw new InvalidArgumentError("secrets.get requires a non-empty secret name", { subcode: "validation_failed" });
    }
    const params: Record<string, unknown> = { secret_name: name };
    if (typeof opts?.purpose === "string" && opts.purpose !== "") params["purpose"] = opts.purpose;
    // Dedupe-exempt (R-4/R-14): never recorded, re-minted per attempt.
    const res = await this.session.request<Record<string, unknown>>("secret.get", params, { signal: this.abortSignal });
    const handleId = res["handle_id"];
    if (typeof handleId !== "string" || handleId === "") {
      throw new AgentStoreError("protocol_error", "secret.get response carried no handle_id", { subcode: "missing_handle_id" });
    }
    return new SecretHandle(handleId, name);
  }

  get metrics(): AgentContext<I>["metrics"] {
    return {
      emit: (): void => {
        throw unsupportedNow("metrics.emit");
      },
    };
  }

  async notifyUser(opts: NotifyUserOptions): Promise<NotifyResult> {
    return this.notifyUserImpl(opts);
  }

  async sendSignal(): Promise<never> {
    throw unsupportedNow("sendSignal");
  }
}

class ChildHandleImpl<O = unknown> implements ChildHandle<O> {
  readonly childRunId: string;
  readonly child_run_id: string;
  readonly runId: string;
  readonly agentRef: AgentRef;

  constructor(
    private readonly ctx: AgentContextImpl<unknown>,
    agentRef: AgentRef,
    childRunId: string,
    private readonly outputSchema: SchemaLike<O> | undefined,
  ) {
    this.agentRef = agentRef;
    this.childRunId = childRunId;
    this.child_run_id = childRunId;
    this.runId = childRunId;
  }

  async await(opts?: ChildAwaitOptions): Promise<O> {
    return this.ctx.awaitChild<O>(this.childRunId, this.outputSchema, opts);
  }

  async result(opts?: ChildAwaitOptions): Promise<O> {
    return this.await(opts);
  }

  async cancel(reason?: string): Promise<boolean> {
    return this.ctx.cancelChild(this.childRunId, reason);
  }
}

export { CancelledError };
