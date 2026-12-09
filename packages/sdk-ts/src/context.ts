/**
 * Layer 1 agent context (05 App.C freeze + M3 durable primitives):
 * input/meta/abortSignal, deterministic now/random/uuid, step with replay
 * memoization, tools.call, model.generate/object (bounded repair),
 * status.set/log, query.register, durable timers (`sleep`/`sleepUntil`),
 * waits (`waitFor` source races, typed signals), approvals, structured
 * input forms, sagas, structured concurrency (`parallel`/`all`/`any`/
 * `race`/`scope`/`shield`), budgets, `continueAsNew`, `patched()` and
 * checkpoint mode. Memory/artifacts/children/secrets/metrics/notifyUser
 * remain honest `unsupported` stubs (M4/M5) — never faked.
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
import { randomBytes } from "node:crypto";
import { createDetRandom, fingerprintCommand, sha256Hex, type DetRandom } from "@agentstore/arp-spec";
import {
  AgentStoreError,
  ApprovalDeniedError,
  ApprovalExpiredError,
  ApprovalTimeoutError,
  BudgetExceededError,
  CancelledError,
  CheckpointTooLargeError,
  ContinueAsNewSignal,
  InputRejectedError,
  InputTimeoutError,
  InvalidArgumentError,
  ModelFailedError,
  ModelOutputInvalidError,
  NondeterminismError,
  PermissionDeniedError,
  SagaIncompleteError,
  ScopeTimeoutError,
  ToolFailedError,
  UnsupportedError,
  WaitTimeoutError,
  agentErrorFromWire,
} from "./errors.js";
import type { ArpMessageOut, ArpSession } from "./client.js";
import { zodToJsonSchema } from "./zod-schema.js";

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
  generate(args: { tier: ModelTier; prompt?: string; messages?: ModelMessageLike[]; timeoutMs?: number }): Promise<{ text: string; usage?: UsageLike }>;
  object<O>(args: {
    tier: ModelTier;
    schema: SchemaLike<O>;
    prompt?: string;
    messages?: ModelMessageLike[];
    maxRepairAttempts?: number;
    timeoutMs?: number;
  }): Promise<O>;
  stream(args: { tier: ModelTier; prompt?: string; messages?: ModelMessageLike[] }): AsyncIterable<unknown>;
  embed(args: { tier: ModelTier; input: string[] }): Promise<never>;
  rerank(args: { tier: ModelTier; query: string; documents: string[] }): Promise<never>;
  countTokens(args: { tier: ModelTier; text?: string }): Promise<never>;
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

/** A child handle usable as a wait source (produced by spawnChild in M4; ids/handles also accepted). */
export interface ChildHandleLike {
  readonly childRunId: string;
  readonly child_run_id?: string;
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
  trigger(id: string): { kind: "trigger"; triggerId: string };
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
  readonly memory: Record<string, never>;
  readonly artifacts: Record<string, never>;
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
  spawnChild(...args: unknown[]): Promise<never>;
  callAgent(...args: unknown[]): Promise<never>;
  readonly secrets: { get(...args: unknown[]): Promise<never> };
  checkpoint(state: unknown): Promise<void>;
  continueAsNew(state: unknown, opts?: { carryMemory?: boolean; carryBudget?: boolean; carry?: { memory?: boolean; budget?: boolean } }): Promise<never>;
  patched(markerId: string): boolean;
  readonly metrics: { emit(...args: unknown[]): void };
  notifyUser(...args: unknown[]): Promise<never>;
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

export interface AgentContextDeps {
  session: ArpSession;
  runContext: Record<string, unknown>;
  input: unknown;
  tiers?: readonly string[];
  tools?: readonly ToolRef<unknown, unknown>[];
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
  readonly approval: AgentContext<I>["approval"];
  readonly signal: AgentContext<I>["signal"];
  readonly signals: AgentContext<I>["signal"];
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
      countTokens: async () => {
        throw unsupportedNow("model.countTokens");
      },
    };
    this.status = {
      set(args: { title: string; detail?: string; stepPath?: string }): void {
        const params: Record<string, unknown> = { title: args.title, step_path: args.stepPath ?? self.currentPath() };
        if (args.detail !== undefined) params["detail"] = args.detail;
        void self.session.notify("status.set", params, { stepPath: params["step_path"] as string }).catch(() => undefined);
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
    const validatedInput = validateWithSchema(ref.input, input, `tool ${ref.name} input`);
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
    const target = { tool_id: ref.name, args: argsJson };
    const raw = await this.runRecordedCommand<unknown>("tool.call", stepPath, target, async () => {
      const res = await this.session.request<Record<string, unknown>>(
        "tool.call",
        { tool_id: ref.name, args: argsJson },
        {
          stepPath,
          idempotencyKey: wireKey,
          signal: this.abortSignal,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        },
      );
      if (res["streaming"] === true) {
        throw new ToolFailedError(`tool ${ref.name} returned a streaming result; streaming tools are not in SDK M2`, { subcode: "streaming_unsupported" });
      }
      return res["result"] ?? null;
    });
    try {
      return validateWithSchema(ref.output, raw, `tool ${ref.name} output`);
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
  ): Promise<{ text: string; usage?: UsageLike }> {
    const res = await this.runRecordedCommand<Record<string, unknown>>("model.generate", stepPath, target, async () => {
      const wire = await this.session.request<Record<string, unknown>>("model.generate", params, {
        stepPath,
        idempotencyKey: this.deriveKey("model.generate", stepPath),
        signal: this.abortSignal,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (wire["streaming"] === true) {
        throw new ModelFailedError("model.generate returned a streaming result; streaming is not in SDK M2", { subcode: "streaming_unsupported" });
      }
      return wire;
    });
    const out: { text: string; usage?: UsageLike } = { text: this.contentToText(res["content"]) };
    if (isRecord(res["usage"])) out.usage = res["usage"] as UsageLike;
    return out;
  }

  private async modelGenerate(args: { tier: ModelTier; prompt?: string; messages?: ModelMessageLike[]; timeoutMs?: number }): Promise<{ text: string; usage?: UsageLike }> {
    const model = this.checkTier(args.tier);
    const messages = this.toWireMessages(args.prompt, args.messages);
    const stepPath = this.currentPath();
    return this.wireModelGenerate(stepPath, { model, messages }, { model, messages }, args.timeoutMs);
  }

  private async modelObject<O>(args: {
    tier: ModelTier;
    schema: SchemaLike<O>;
    prompt?: string;
    messages?: ModelMessageLike[];
    maxRepairAttempts?: number;
    timeoutMs?: number;
  }): Promise<O> {
    const model = this.checkTier(args.tier);
    // Convert once (throws UnsupportedSchemaError on unsupported Zod kinds).
    const responseSchema = zodToJsonSchema(args.schema as unknown);
    const maxRepair = Math.max(0, args.maxRepairAttempts ?? 2);
    let lastIssues: Array<{ path: string; message: string }> = [];
    for (let attempt = 0; attempt <= maxRepair; attempt += 1) {
      const baseMessages = this.toWireMessages(args.prompt, args.messages);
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
      const { text } = await this.wireModelGenerate(stepPath, params, target, args.timeoutMs);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text) as unknown;
      } catch {
        lastIssues = [{ path: "", message: "model output is not valid JSON" }];
        continue;
      }
      const parsed = args.schema.safeParse(parsedJson);
      if (parsed.success) return parsed.data;
      lastIssues = formatIssues(parsed.error.issues);
    }
    throw new ModelOutputInvalidError(
      `structured model output invalid after ${maxRepair} repair attempt(s): ${lastIssues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ")}`,
      lastIssues.map((i) => i.path),
    );
  }

  // ------------------------------------------------------------ observability / query

  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void {
    const params: Record<string, unknown> = { level, message, step_path: this.currentPath() };
    if (fields !== undefined) params["fields"] = fields;
    void this.session.notify("log", params, { stepPath: this.currentPath() }).catch(() => undefined);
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
        if (id !== "") this.resolveByKey(`trigger:${id}`, params);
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

  trigger(id: string): { kind: "trigger"; triggerId: string } {
    return { kind: "trigger", triggerId: id };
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
          { signal_name: name, target: { kind: "self" }, payload: payloadJson },
          { stepPath, idempotencyKey: this.deriveKey("signal.send", stepPath), signal: this.effectiveSignal() },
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
        for (let i = 0; i < thunks.length; i += 1) {
          const bucket = buckets[i] as RecordedCommand[];
          this.queue = [...bucket];
          this.replayIndex = 0;
          let outcome: { index: number; ok: boolean; result?: unknown; error?: unknown; rank: number };
          try {
            const result = await this.invokeBranch(thunks[i] as () => Promise<unknown> | unknown, branchPaths[i] as string, parentFrame.abortSignal, null);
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

    // Optional budget split (one recorded budget.split, per-branch local shares).
    let parentTransferId: string | undefined;
    let branchBudgets: Array<BudgetFrameState | null> = branchPaths.map(() => null);
    const budgetAmount =
      typeof opts.budget === "number" ? opts.budget : opts.budget !== undefined && typeof opts.budget === "object" ? opts.budget.amountMinor : opts.budgetMinor;
    if (budgetAmount !== undefined) {
      if (!Number.isInteger(budgetAmount) || budgetAmount < 1) {
        throw new InvalidArgumentError("parallel budget amountMinor must be a positive integer", { subcode: "validation_failed" });
      }
      const currency = typeof opts.budget === "object" && opts.budget !== undefined ? (opts.budget.currency ?? this.budgetCurrency()) : this.budgetCurrency();
      const split = await this.budgetSplitInternal(budgetAmount, `parallel:${parentFrame.path}`, undefined, currency, parentFrame.path);
      parentTransferId = split.transferId;
      const base = Math.floor(budgetAmount / n);
      const remainder = budgetAmount - base * n;
      branchBudgets = branchPaths.map((_, i) => ({
        totalMinor: base + (i < remainder ? 1 : 0),
        remainingMinor: base + (i < remainder ? 1 : 0),
        currency,
        reservations: new Map<string, number>(),
      }));
    }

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
          if (kind === "any" || kind === "race") abortAll();
        },
        (error) => {
          outcomes.push({ index: i, ok: false, error, rank: this.completionSeq++ });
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
      if (parentTransferId !== undefined) {
        await this.budgetReleaseWireOnly(parentTransferId, undefined, parentFrame.path).catch(() => undefined);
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
      { stepPath, idempotencyKey: this.deriveKey("checkpoint.save", stepPath), signal: this.effectiveSignal() },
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

  // ------------------------------------------------------------ remaining stubs (M4–M5)

  get memory(): Record<string, never> {
    return memoryStub();
  }

  get artifacts(): Record<string, never> {
    return artifactsStub();
  }

  async spawnChild(): Promise<never> {
    throw unsupportedNow("spawnChild");
  }

  async callAgent(): Promise<never> {
    throw unsupportedNow("callAgent");
  }

  get secrets(): AgentContext<I>["secrets"] {
    return {
      get: async (): Promise<never> => {
        throw unsupportedNow("secrets.get");
      },
    };
  }

  get metrics(): AgentContext<I>["metrics"] {
    return {
      emit: (): void => {
        throw unsupportedNow("metrics.emit");
      },
    };
  }

  async notifyUser(): Promise<never> {
    throw unsupportedNow("notifyUser");
  }

  async sendSignal(): Promise<never> {
    throw unsupportedNow("sendSignal");
  }
}

function memoryNamespaceStub(): unknown {
  const fail = async (): Promise<never> => {
    throw unsupportedNow("memory.*");
  };
  return { get: fail, put: fail, cas: fail, delete: fail, list: fail, query: fail };
}

function memoryStub(): Record<string, never> {
  const ns = memoryNamespaceStub();
  return { run: ns, session: ns, user: ns, agent: ns, team: ns } as unknown as Record<string, never>;
}

function artifactsStub(): Record<string, never> {
  const fail = async (): Promise<never> => {
    throw unsupportedNow("artifacts.*");
  };
  return { put: fail, get: fail, getStream: fail, list: fail, delete: fail, ref: fail, getRange: fail } as unknown as Record<string, never>;
}

export { CancelledError };
