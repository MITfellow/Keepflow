/**
 * ExecutionCoordinator — host side of one ARP run session (SDK M2 skeleton).
 *
 * Semantics are ported from the M1 simulator host (packages/arp-spec
 * simulator/host.ts), evolved into a port-driven skeleton:
 *  - handshake with capability intersection + run_context (03 §6.4, R-6/R-10)
 *  - seq tracking, duplicate drop with stored dedupe responses, gap = close
 *  - dedupe per R-4: (run_id, op_family, idempotency_key), single-flight,
 *    retryable errors not stored, secret.get exempt
 *  - direction enforcement R-8 (known H2A method from agent => denied + close)
 *  - history ownership R-1: host appends completions before acking; agent
 *    history.append may only carry command.scheduled events
 *  - tool.call -> KernelPolicy port -> ToolGateway port, with server-side
 *    $secret_ref substitution into declared credential slots only
 *  - model.generate -> ModelGateway port (non-streaming only in M2)
 *  - in-memory budget ledger (reserve/settle/release/split + spawn escrow),
 *    secret handle registry, timer/wait registries (tick()-driven; M3 adds
 *    the durable TimerStore port — PG timers survive restart)
 *  - run lifecycle transitions per 04 §15.1 (assertTransition) plus §15.2
 *    pending-wait state derivation (sleeping/waiting_signal/waiting_input)
 *  - cross-run signal routing via an injected SignalHub (M3): same-tenant
 *    peer delivery persisted in the target run's history, cross-tenant
 *    answers not_found
 *
 * Scope honesty: checkpoint/streaming/agent.call methods are
 * capability-gated, then answered `unsupported` (not_in_m2_skeleton)
 * rather than faked; memory/artifact methods are implemented since M4
 * behind the MemoryStore/ArtifactStore ports (host-derived scopes,
 * strict capability gating). The PostgreSQL history adapter (M3) makes each
 * append — and the continueAsNew close — one transaction under a per-run
 * advisory lock; the append+dedupe-record pair is still sequenced across
 * the (process-local) dedupe store and history, not one cross-store
 * transaction, so a crash between them replays per the idempotency matrix
 * (R-1 honesty note in 03 §6.14).
 *
 * One coordinator owns one run segment. Session death (transport close /
 * crash) is fenceAttempt(): the durable-ish in-memory state (history via
 * the HistoryStore port, dedupe, budget, timers, waits, secret handles)
 * survives, seq spaces reset, and the next initialize is attempt+1 with a
 * run.resume carrying the history count. The ScriptedAgent in tests plays
 * the agent side across attempts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { canonicalBytes, fingerprintCommand, sha256Hex } from "@agentstore/arp-spec/canonical";

import {
  DenyByDefaultKernelPolicy,
  InMemoryRevenueRecorder,
  UnavailableChildRunner,
  UnavailableModelGateway,
  UnavailableSandboxRunner,
  UnavailableToolGateway,
} from "./adapters.js";
import { InMemoryBudgetLedger } from "./budget.js";
import { InMemoryTriggerStore, cronMatches, parseCron, validateTimezone, type ParsedCron } from "./triggers.js";
import {
  A2H_NOTIFICATIONS,
  A2H_REQUESTS,
  CAPABILITY_REGISTRY,
  H2A_NOTIFICATIONS,
  H2A_REQUESTS,
  HistoryConflictError,
  HostError,
  IDEMPOTENCY_REQUIRED,
  MEMORY_NAMESPACES,
  ModelGatewayError,
  RUN_FAIL_CODES,
  STREAM_METHODS,
  ToolGatewayError,
  VALID_LABELS,
  asRecord,
  deepClone,
  errorMessage,
  isRecord,
  makeErrorBody,
  type ArpErrorBody,
  type ArpMessage,
  type ArpMeta,
  type AgentResolver,
  type ArtifactRefValue,
  type ArtifactStore,
  type BudgetLedger,
  type BudgetReservation,
  type BudgetSnapshot,
  type ChildAgentRunner,
  type DeadLetterRecord,
  type HistoryStore,
  type KernelDecision,
  type KernelPolicy,
  type KernelRisk,
  type MemoryNamespace,
  type MemoryPredicate,
  type MemoryScopeRef,
  type MemoryStore,
  type ModelGateway,
  type OverlapPolicy,
  type RevenueLedger,
  type RunKey,
  type SandboxRunner,
  type TenantKind,
  type TenantRef,
  type ToolGateway,
  type TriggerRecord,
  type TriggerStore,
} from "./ports.js";
import { InMemoryArtifactStore, InMemoryMemoryStore, validateMemoryPredicate } from "./memory-artifacts.js";
import { InMemoryTimerStore, type TimerStore } from "./timers.js";

export type ExecutionMode = "durable" | "checkpoint";

// ------------------------------------------------------------------ run states
// 04 §15.1 transition table (Checkpoint 1 reconciliation, normative).

export type RunState =
  | "queued" | "starting" | "running" | "sleeping" | "waiting_signal"
  | "waiting_input" | "paused" | "cancelling" | "completing"
  | "continued_as_new" | "completed" | "failed" | "cancelled" | "timed_out";

export const RUN_STATE_TRANSITIONS: Record<RunState, readonly RunState[]> = {
  queued: ["starting", "cancelled", "timed_out"],
  starting: ["running", "failed", "cancelled", "timed_out"],
  running: [
    "sleeping", "waiting_signal", "waiting_input", "paused", "cancelling",
    "completing", "continued_as_new", "failed", "timed_out",
  ],
  sleeping: ["starting", "paused", "cancelling", "timed_out"],
  waiting_signal: ["starting", "paused", "cancelling", "timed_out"],
  waiting_input: ["starting", "paused", "cancelling", "timed_out"],
  paused: ["starting", "cancelling", "cancelled"],
  cancelling: ["cancelled", "failed", "timed_out", "paused"],
  completing: ["completed", "failed"],
  continued_as_new: [],
  completed: [],
  failed: [],
  cancelled: [],
  timed_out: [],
};

export const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set([
  "continued_as_new", "completed", "failed", "cancelled", "timed_out",
]);

/** Throws HostError(conflict/illegal_run_transition) unless from->to is in the §15.1 table. */
export function assertTransition(from: RunState, to: RunState): void {
  if (!RUN_STATE_TRANSITIONS[from].includes(to)) {
    throw new HostError(
      makeErrorBody("conflict", `illegal run state transition ${from} -> ${to}`, {
        subcode: "illegal_run_transition",
        details: { from, to },
      }),
    );
  }
}

// ------------------------------------------------------------------------ clock

/** Deterministic manual clock; injected everywhere, no wall-clock sleeps. */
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

  advance(ms: number): number {
    if (!Number.isInteger(ms) || ms < 0) {
      throw new RangeError(`ManualClock.advance: ms must be a non-negative integer, got ${String(ms)}`);
    }
    this.ms += ms;
    return this.ms;
  }

  /** Set the clock to an absolute epoch ms (monotonic: never backwards). */
  setNowMs(ms: number): number {
    if (!Number.isFinite(ms) || ms < this.ms) {
      throw new RangeError(`ManualClock.setNowMs: ms must be finite and >= current time (${this.ms}), got ${String(ms)}`);
    }
    this.ms = ms;
    return this.ms;
  }
}

// ---------------------------------------------------------------------- config

export interface HostLimits {
  max_frame_bytes: number;
  max_history_events: number;
  max_history_bytes: number;
  max_inline_payload_bytes: number;
  /** Hard cap for a single stored artifact / memory value (M4). Default 16 MiB (dev-scale BYTEA/JSONB). */
  max_artifact_bytes: number;
  max_concurrent_commands: number;
  /** Cumulative stream credits per stream_id before quota_exceeded termination (M5, A4). */
  max_stream_credits: number;
  rate_limits: Record<string, unknown>;
}

const DEFAULT_LIMITS: HostLimits = {
  max_frame_bytes: 1048576,
  max_history_events: 100000,
  max_history_bytes: 268435456,
  max_inline_payload_bytes: 262144,
  max_artifact_bytes: 16777216,
  max_concurrent_commands: 8,
  max_stream_credits: 100000,
  rate_limits: {},
};

/** Host-side tool declaration used for slot/cost policy. Values are server-side only. */
export interface ToolConfig {
  credentialSlots?: string[];
  allowsSecret?: boolean;
  costMinor?: number;
  /** Host-declared mutating tool (taint gate input; never agent-claimed). */
  mutating?: boolean;
  /** Host-declared tool risk (taint gate input; overrides scope-suffix derivation). */
  risk?: KernelRisk;
}

export interface CoordinatorConfig {
  tenantKind: TenantKind;
  tenantId: string;
  runId: string;
  attempt?: number;
  agentId?: string;
  agentVersion?: string;
  source?: string;
  executionMode?: ExecutionMode;
  supportedVersions?: string[];
  manifestCapabilities?: string[];
  tenantCapabilities?: string[];
  hostCapabilities?: string[];
  grantedScopes?: string[];
  budget?: { currency?: string; totalMinor?: number };
  limits?: Partial<HostLimits>;
  /** Server-side granted secrets (name -> value). Values never leave the host. */
  secrets?: { granted?: Record<string, string> };
  /**
   * Secret substitution point: resolve a minted handle's secret NAME to its
   * value server-side (future vault-backed adapter). Default: the granted
   * map above. The coordinator substitutes values into tool args before the
   * ToolGateway call; handles, never values, appear on the wire.
   */
  resolveSecretValue?: (secretName: string, handleId: string) => string | undefined;
  tools?: Record<string, ToolConfig>;
  modelAllowsSecret?: boolean;
  modelAllowsTainted?: boolean;
  /**
   * Taint gate policy (M5, 06 §5.4): tainted/pii-labelled args reaching a
   * high-risk or mutating tool. Default "approval" (park waiting_input,
   * proceed only on approval); "deny" fails taint_violation; "allow"
   * proceeds (recorded in history).
   */
  taintPolicy?: { highRiskTainted?: "approval" | "deny" | "allow" };
  /**
   * Manifest-declared data practices for model context (ADR-0015): when
   * non-empty, pii/tainted-labelled model inputs are permitted (recorded);
   * when absent/empty they fail taint_violation. Secret labels always fail.
   */
  manifestDataPractices?: string[];
  /** Spawn-depth bound for run.spawn_child / agent.call (M5). Default 8. */
  maxChildDepth?: number;
  /** This run's own spawn depth (0 = root; children are depth+1). Host-set. */
  childDepth?: number;
  startInput?: unknown;
  chainId?: string;
  segmentSeq?: number;
  predecessorRunId?: string | null;
  parentRunId?: string | null;
  rootRunId?: string;
  /**
   * Host-bound end-user identity for the `user` memory namespace (M4).
   * Exposed read-only as run_context.user_id; absent = user namespace is
   * unavailable to this run (typed user_context_missing, never a shared
   * anonymous scope).
   */
  userId?: string;
  /**
   * Host-bound session identity for the `session` memory namespace (M4).
   * Exposed as run_context.session_id; absent = session scope falls back
   * to this run's root_run_id.
   */
  sessionId?: string;
  patchedSet?: string[];
  contentDigest?: string;
  signatureKeyId?: string;
  locale?: string;
  timezone?: string;
  dryRun?: boolean;
  /**
   * Fast-wait threshold (04 §5.2): a sole pending timeout wait whose
   * remaining time exceeds this parks the run in `sleeping` (worker
   * released); at/below it the run stays `running` (fast-wait).
   * Default 5000ms (04 §15.1 table).
   */
  fastWaitThresholdMs?: number;
}

export type AuditRecord = Record<string, unknown> & {
  at: string;
  run_id: string;
  attempt: number;
  action: string;
};

export interface CoordinatorDeps {
  history: HistoryStore;
  /**
   * Durable timer store. Default: InMemoryTimerStore (non-durable).
   * Inject PgTimerStore for restart-surviving timers (M3).
   */
  timers?: TimerStore;
  /**
   * Memory store (M4). Default: InMemoryMemoryStore (non-durable,
   * per-coordinator). Inject a SHARED store (PgMemoryStore in production)
   * across coordinators for cross-run user/agent/team/session scopes to
   * actually share — each coordinator with its own default store would
   * silently not share. Scope derivation is host-side either way.
   */
  memoryStore?: MemoryStore;
  /**
   * Artifact store (M4). Default: InMemoryArtifactStore (non-durable).
   * Inject PgArtifactStore for durable artifacts; spillover results are
   * stored here and fetched back via artifact.get.
   */
  artifactStore?: ArtifactStore;
  /**
   * Cross-run signal routing hub. When supplied, this coordinator
   * registers itself so `signal.send` can reach same-tenant peer runs
   * (child/parent/run targets); cross-tenant targets answer not_found.
   */
  signalHub?: SignalHub;
  /** Default: UnavailableToolGateway. Kernel is enforced before any call. */
  toolGateway?: ToolGateway;
  /** Default: UnavailableModelGateway (never fakes completions). */
  modelGateway?: ModelGateway;
  /**
   * Budget ledger port (M5). Default: InMemoryBudgetLedger scoped to this
   * coordinator's run config. Inject ONE shared ledger (PgBudgetLedger in
   * production) across parent/child coordinators so escrows and child
   * accounts reconcile in one place.
   */
  budgetLedger?: BudgetLedger;
  /** Child-session runner port (M5). Default: UnavailableChildRunner. */
  childRunner?: ChildAgentRunner;
  /** agent.call resolution port (M5). Default: none (agent.call unavailable). */
  agentResolver?: AgentResolver;
  /**
   * Revenue-split hook sink (M5, S-072). Default: InMemoryRevenueRecorder
   * (records hook calls only, never moves money). Production settlement
   * is an apps/api billing adapter at coordinator M6+.
   */
  revenueLedger?: RevenueLedger;
  /** Trigger store (M5). Default: InMemoryTriggerStore. Inject PgTriggerStore for durability. */
  triggerStore?: TriggerStore;
  /** Default: DenyByDefaultKernelPolicy. Inject KernelPolicyAdapter(db) for apps/api policy. */
  kernelPolicy?: KernelPolicy;
  /** Reserved for the M3 sandbox pool; the coordinator session flow never executes agents. */
  sandboxRunner?: SandboxRunner;
  clock?: ManualClock;
  idGen?: () => string;
  audit?: (rec: AuditRecord) => void;
}

export interface ChildRecord {
  child_run_id: string;
  parent_run_id: string;
  root_run_id: string;
  status: "running" | "completed" | "failed" | "cancelled";
  input: unknown;
  budget_snapshot: BudgetSnapshot;
  escrow_reservation_id: string | null;
  output?: unknown;
  error?: ArpErrorBody;
  inbox: unknown[];
  /** 1-based spawn depth (M5 attenuation/depth bound). */
  depth: number;
  /** Attenuated scopes granted to the child (parent ∩ requested). */
  granted_scopes: string[];
  capabilities: string[];
}

interface TriggerLane {
  activeTokens: Set<string>;
  cancelledTokens: Set<string>;
  queue: Array<{ rec: TriggerRecord; payload: unknown }>;
  debounce?: { rec: TriggerRecord; payload: unknown; fireAtMs: number } | undefined;
}

interface WaitRec {
  wait_id: string;
  kind: string;
  group_id?: string;
  status: "pending" | "resolved" | "cancelled";
  approval_id?: string;
  input_id?: string;
  signal_name?: string;
  child_run_id?: string;
  timer_id?: string;
  step_path: string;
  /** Clock ms when the wait registered (waiting_reason.since). */
  sinceMs: number;
}

interface TimerRec {
  timer_id: string;
  scheduledForMs: number;
  group_id?: string;
  wait_id: string;
  status: "pending" | "fired" | "cancelled";
  step_path: string;
  creationSeq: number;
  /** timer.start {park:true}: explicit park (sleeping regardless of threshold). */
  park?: boolean;
}

export interface WaitingReason {
  kind: "signal" | "approval" | "input" | "child" | "timeout" | "trigger";
  source_id: string;
  since: string;
  deadline: string | null;
  step_path: string;
}

/**
 * Cross-run signal hub (M3): coordinators register by (tenant, run_id) so
 * a run's `signal.send` can deliver into a same-tenant peer's inbox —
 * persisted as signal.delivered events in the TARGET run's history.
 * Lookup is tenant-exact; a run id that exists only under another tenant
 * is indistinguishable from missing (not_found, no cross-tenant leak).
 */
export interface SignalHub {
  register(coordinator: ExecutionCoordinator): void;
  unregister(coordinator: ExecutionCoordinator): void;
  lookup(tenant: TenantRef, runId: string): ExecutionCoordinator | null;
}

export class InMemorySignalHub implements SignalHub {
  private readonly byKey = new Map<string, ExecutionCoordinator>();

  private key(tenant: TenantRef, runId: string): string {
    return `${tenant.tenantKind}\\u0000${tenant.tenantId}\\u0000${runId}`;
  }

  register(coordinator: ExecutionCoordinator): void {
    this.byKey.set(this.key(coordinator.tenantRef, coordinator.currentRunId), coordinator);
  }

  unregister(coordinator: ExecutionCoordinator): void {
    this.byKey.delete(this.key(coordinator.tenantRef, coordinator.currentRunId));
  }

  lookup(tenant: TenantRef, runId: string): ExecutionCoordinator | null {
    return this.byKey.get(this.key(tenant, runId)) ?? null;
  }
}

let coordinatorInstanceCounter = 0;

const CAPABILITY_FOR: Record<string, string> = {
  "history.read": "durable_replay",
  "history.append": "durable_replay",
  "checkpoint.save": "checkpoint",
  "checkpoint.load": "checkpoint",
  "approval.request": "ui",
  "input.request": "ui",
  "ui.render": "ui",
  "notify.user": "ui",
  "memory.get": "memory", "memory.put": "memory", "memory.cas": "memory",
  "memory.delete": "memory", "memory.query": "memory", "memory.list": "memory",
  "memory.export": "memory",
  "artifact.put": "artifacts", "artifact.get": "artifacts",
  "artifact.list": "artifacts", "artifact.delete": "artifacts",
  "run.spawn_child": "children", "run.await": "children", "child.cancel": "children",
  "agent.call": "a2a",
  "trigger.register": "triggers", "trigger.unregister": "triggers",
};

/** R-14: secret-labelled payloads are rejected at these sinks. */
const SECRET_SINK_METHODS: ReadonlySet<string> = new Set([
  "history.append", "checkpoint.save", "memory.put", "memory.cas", "artifact.put", "signal.send", "run.spawn_child", "agent.call",
]);

function fail(
  code: string,
  message: string,
  opts: { retryable?: boolean; subcode?: string; details?: Record<string, unknown> } = {},
): never {
  throw new HostError(makeErrorBody(code, message, opts));
}

// ----------------------------------------------------------------------- dedupe

type DedupeOutcome =
  | { kind: "result"; value: Record<string, unknown> }
  | { kind: "error"; error: ArpErrorBody };

interface DedupeEntry {
  paramsHash: string;
  state: "inflight" | "terminal";
  outcome: DedupeOutcome | null;
  promise: Promise<DedupeOutcome> | null;
}

/** (run, op_family, key) dedupe store (R-4): single-flight, retryable errors not stored. */
class DedupeStore {
  private readonly map = new Map<string, DedupeEntry>();

  peek(scope: string): DedupeEntry | undefined {
    return this.map.get(scope);
  }

  async execute(
    scope: string,
    paramsHash: string,
    fn: () => Promise<Record<string, unknown>>,
    isRetryableError: (e: ArpErrorBody) => boolean,
  ): Promise<{ outcome: DedupeOutcome; replayed: boolean; conflict: boolean }> {
    const existing = this.map.get(scope);
    if (existing !== undefined) {
      if (existing.paramsHash !== paramsHash) {
        return {
          outcome: {
            kind: "error",
            error: makeErrorBody("conflict", "idempotency key reused with different parameters", {
              subcode: "idempotency_conflict",
            }),
          },
          replayed: false,
          conflict: true,
        };
      }
      if (existing.state === "terminal" && existing.outcome !== null) {
        return { outcome: existing.outcome, replayed: true, conflict: false };
      }
      if (existing.promise !== null) {
        const outcome = await existing.promise;
        return { outcome, replayed: true, conflict: false };
      }
    }
    const entry: DedupeEntry = { paramsHash, state: "inflight", outcome: null, promise: null };
    const promise: Promise<DedupeOutcome> = (async (): Promise<DedupeOutcome> => {
      try {
        const value = await fn();
        const outcome: DedupeOutcome = { kind: "result", value };
        entry.state = "terminal";
        entry.outcome = outcome;
        return outcome;
      } catch (err) {
        if (err instanceof HostError) {
          if (isRetryableError(err.body)) {
            if (this.map.get(scope) === entry) this.map.delete(scope);
          } else {
            entry.state = "terminal";
            entry.outcome = { kind: "error", error: err.body };
          }
          return { kind: "error", error: err.body };
        }
        const body = makeErrorBody("internal", "internal host error");
        if (this.map.get(scope) === entry) this.map.delete(scope);
        return { kind: "error", error: body };
      }
    })();
    entry.promise = promise;
    this.map.set(scope, entry);
    const outcome = await promise;
    return { outcome, replayed: false, conflict: false };
  }

  aliasRun(oldRunId: string, newRunId: string): void {
    // MOVE semantics (F5): successor replaces predecessor — old keys
    // are deleted, never copied-and-kept (copying made chains quadratic).
    const prefix = `${oldRunId}\u0000`;
    const entries: Array<[string, string, DedupeEntry]> = [];
    for (const [key, entry] of this.map.entries()) {
      if (key.startsWith(prefix)) {
        entries.push([key, `${newRunId}\u0000${key.slice(oldRunId.length + 1)}`, entry]);
      }
    }
    for (const [oldKey] of entries) this.map.delete(oldKey);
    for (const [, newKey, entry] of entries) this.map.set(newKey, entry);
  }
}

// ----------------------------------------------------------------- coordinator

type SessionState = "preinit" | "await_initialized" | "ready" | "closed" | "awaiting_successor";

export class ExecutionCoordinator {
  readonly config: CoordinatorConfig;
  readonly clock: ManualClock;
  readonly limits: HostLimits;
  /** Sandbox port wiring point (M3 pool). The M2 session flow never calls it. */
  readonly sandboxRunner: SandboxRunner;
  readonly auditLog: AuditRecord[] = [];
  readonly children = new Map<string, ChildRecord>();
  grantedCapabilities: string[] = [];
  runContext: Record<string, unknown> | null = null;
  lastAgentResponse: ArpMessage | null = null;
  readonly agentResponsesById = new Map<string, ArpMessage>();
  sagaIncomplete = false;
  readonly patchedMarkers: string[];

  private readonly depsHistory: HistoryStore;
  private readonly timerStore: TimerStore;
  private readonly memoryStore: MemoryStore;
  private readonly artifactStore: ArtifactStore;
  private readonly signalHub?: SignalHub;
  readonly fastWaitThresholdMs: number;
  private readonly instanceSeq = ++coordinatorInstanceCounter;
  private manualPark = false;
  private bufferedSignalsRestored = false;
  private readonly toolGateway: ToolGateway;
  private readonly modelGateway: ModelGateway;
  private readonly kernelPolicy: KernelPolicy;
  private readonly budgetLedger: BudgetLedger;
  private readonly childRunner: ChildAgentRunner;
  /** True only when a runner was explicitly injected (M5 compat: default spawn keeps M4 record-only semantics). */
  private readonly childRunnerInjected: boolean;
  private readonly agentResolver?: AgentResolver;
  private readonly revenueLedger: RevenueLedger;
  private readonly triggerStore: TriggerStore;
  private ledgerReady: Promise<BudgetSnapshot> | null = null;
  /** Host-side canary values: granted secrets + substituted slot values (never sent into the sandbox). */
  private readonly canaryValues = new Set<string>();
  /** value fingerprint (sha256 of canonical string) -> lineage label set. Bounded LRU, 10k entries. */
  private readonly lineage = new Map<string, string[]>();
  /** Raw labelled strings by fingerprint (H-1 containment matching), bounded with lineage. */
  private readonly lineageValues = new Map<string, string>();
  private readonly streamCredits = new Map<string, number>();
  private readonly terminatedStreams = new Set<string>();
  private readonly triggerLanes = new Map<string, TriggerLane>();
  private readonly triggerIdleWaiters: Array<() => void> = [];
  private readonly pendingTaintApprovals = new Map<
    string,
    { resolve: (approved: boolean) => void; toolId: string; stepPath: string; argsHash: string }
  >();
  private readonly idGen: () => string;
  private readonly auditSink?: (rec: AuditRecord) => void;
  private readonly dedupe = new DedupeStore();

  private sessionState: SessionState = "preinit";
  private _runState: RunState = "queued";
  private terminated = false;
  private outSeq = 0;
  private sessionEpoch = 0;
  private readonly seqByEpoch = new Map<number, number>();
  private readonly epochAls = new AsyncLocalStorage<number>();
  private handleChain: Promise<void> = Promise.resolve();
  private appendChain: Promise<void> = Promise.resolve();
  private lastReceivedSeq = 0;
  private runId: string;
  private attempt: number;
  private chainId: string;
  private segmentSeq: number;
  private predecessorRunId: string | null;
  private successorRunId: string | null = null;
  private readonly executionMode: ExecutionMode;
  private budget: BudgetSnapshot;
  private readonly initialBudgetTotal: number;
  private readonly currency: string;
  private lastSeqCache: number | null = null;
  private timerCreationSeq = 0;
  private readonly timers = new Map<string, TimerRec>();
  private readonly waits = new Map<string, WaitRec>();
  private readonly approvals = new Map<string, { status: string; decision?: string; scopes?: string[]; wait_id: string }>();
  private readonly inputs = new Map<string, { status: string; wait_id: string }>();
  private readonly bufferedSignals: Array<{ signal_id: string; signal_name: string; payload: unknown; labels: string[] }> = [];
  private readonly steps = new Map<string, { step_id: string; step_path: string; outcome?: string }>();
  private readonly stepCounters = new Map<string, number>();
  private readonly sagas = new Map<string, { name: string; step_path: string }>();
  private readonly splits = new Map<string, number>();
  /** handle_id -> secret_name. Values stay server-side behind the gateway seam. */
  private readonly validHandles = new Map<string, string>();
  private cancelPending = false;
  private readonly outboundQueue: ArpMessage[] = [];

  constructor(config: CoordinatorConfig, deps: CoordinatorDeps) {
    this.config = config;
    this.clock = deps.clock ?? new ManualClock();
    this.depsHistory = deps.history;
    this.timerStore = deps.timers ?? new InMemoryTimerStore();
    this.memoryStore = deps.memoryStore ?? new InMemoryMemoryStore();
    this.artifactStore = deps.artifactStore ?? new InMemoryArtifactStore();
    if (deps.signalHub !== undefined) this.signalHub = deps.signalHub;
    const fastWait = config.fastWaitThresholdMs ?? 5000;
    if (!Number.isInteger(fastWait) || fastWait < 0) {
      throw new RangeError(`CoordinatorConfig.fastWaitThresholdMs must be a non-negative integer, got ${String(fastWait)}`);
    }
    this.fastWaitThresholdMs = fastWait;
    this.toolGateway = deps.toolGateway ?? new UnavailableToolGateway();
    this.modelGateway = deps.modelGateway ?? new UnavailableModelGateway();
    this.kernelPolicy = deps.kernelPolicy ?? new DenyByDefaultKernelPolicy();
    this.budgetLedger = deps.budgetLedger ?? new InMemoryBudgetLedger();
    this.childRunnerInjected = deps.childRunner !== undefined;
    this.childRunner = deps.childRunner ?? new UnavailableChildRunner();
    if (deps.agentResolver !== undefined) this.agentResolver = deps.agentResolver;
    this.revenueLedger = deps.revenueLedger ?? new InMemoryRevenueRecorder();
    this.triggerStore = deps.triggerStore ?? new InMemoryTriggerStore();
    for (const v of Object.values(config.secrets?.granted ?? {})) {
      if (v.length > 0) this.canaryValues.add(v);
    }
    this.sandboxRunner = deps.sandboxRunner ?? new UnavailableSandboxRunner();
    this.idGen = deps.idGen ?? (() => randomUUID());
    if (deps.audit !== undefined) this.auditSink = deps.audit;
    this.limits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
    this.runId = config.runId;
    this.attempt = config.attempt ?? 1;
    this.chainId = config.chainId ?? config.runId;
    this.segmentSeq = config.segmentSeq ?? 0;
    this.predecessorRunId = config.predecessorRunId ?? null;
    this.executionMode = config.executionMode ?? "durable";
    this.patchedMarkers = [...(config.patchedSet ?? [])];
    this.currency = config.budget?.currency ?? "USD";
    this.initialBudgetTotal = config.budget?.totalMinor ?? 100000;
    this.budget = {
      currency: this.currency,
      total_minor: this.initialBudgetTotal,
      reserved_minor: 0,
      spent_minor: 0,
      reservations: [],
    };
    this.signalHub?.register(this);
  }

  get tenantRef(): TenantRef {
    return { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId };
  }

  /** Lease owner identity for durable timer claims (process-unique, no idGen consumption). */
  private timerOwnerId(): string {
    return `coord:${this.config.tenantKind}:${this.config.tenantId}:${this.runId}:a${this.attempt}:s${this.segmentSeq}:#${this.instanceSeq}`;
  }

  /** Queue host-originated outbound messages (peer deliveries) for the transport loop to flush. */
  queueOutboundMessages(msgs: ArpMessage[]): void {
    this.outboundQueue.push(...this.scrubMessages(msgs));
  }

  /** Drain queued outbound messages (peer signal/timer deliveries awaiting a transport flush). */
  takeOutboundMessages(): ArpMessage[] {
    return this.drainOutbound();
  }

  /** Same-tenant peer coordinator for a run id, via the signal hub (null when unrouted). */
  peerCoordinator(runId: string): ExecutionCoordinator | null {
    return this.signalHub?.lookup(this.tenantRef, runId) ?? null;
  }

  /** Explicit park: run enters sleeping (worker released) until unpark() or wake. */
  park(): void {
    this.manualPark = true;
    this.deriveRunStateFromPendingWaits();
    this.auditHost("run_parked");
  }

  /** Release an explicit park; state re-derives from pending waits. */
  unpark(): void {
    this.manualPark = false;
    this.deriveRunStateFromPendingWaits();
    this.auditHost("run_unparked");
  }

  /**
   * Structured waiting_reason (04 §6.4/§15.2): the highest-precedence
   * pending wait (approval/input > signal/trigger > child > timeout;
   * ties broken by lowest step_path), or null when nothing is pending.
   */
  waitingReason(): WaitingReason | null {
    const pending = [...this.waits.values()].filter((w) => w.status === "pending");
    if (pending.length === 0) return null;
    const rank = (kind: string): number =>
      kind === "approval" || kind === "input" ? 0 : kind === "signal" || kind === "trigger" ? 1 : kind === "run.await" ? 2 : 3;
    pending.sort((a, b) => rank(a.kind) - rank(b.kind) || (a.step_path < b.step_path ? -1 : a.step_path > b.step_path ? 1 : 0));
    const w = pending[0] as WaitRec;
    const kindMap: Record<string, WaitingReason["kind"]> = {
      approval: "approval",
      input: "input",
      signal: "signal",
      trigger: "trigger",
      "run.await": "child",
      timer: "timeout",
    };
    const timer = w.timer_id !== undefined ? this.timers.get(w.timer_id) : undefined;
    return {
      kind: kindMap[w.kind] ?? "timeout",
      source_id: w.approval_id ?? w.input_id ?? w.signal_name ?? w.child_run_id ?? w.timer_id ?? w.wait_id,
      since: new Date(w.sinceMs).toISOString(),
      deadline: timer !== undefined ? new Date(timer.scheduledForMs).toISOString() : null,
      step_path: w.step_path,
    };
  }

  /**
   * Run-state derivation from pending waits (04 §15.1/§15.2, wins over
   * §6.4 for child waits): explicit park -> sleeping; any approval/input
   * -> waiting_input; else any signal/trigger/child -> waiting_signal;
   * else a sole timeout wait beyond the fast-wait threshold (or an
   * explicitly parked timer) -> sleeping; otherwise running (fast-wait).
   * An overdue-but-unfired sole timer keeps a sleeping run sleeping —
   * the wake transition happens when the timer actually fires, not when
   * the clock merely passes scheduled_for during a re-derivation.
   * Moves between blocked states go sleeping/waiting -> starting ->
   * running (-> target), the only legal §15.1 path. No-op outside
   * running/sleeping/waiting_* (queued/starting/paused/terminal runs
   * derive when they next enter running).
   */
  private deriveRunStateFromPendingWaits(): void {
    const current = this._runState;
    if (current !== "running" && current !== "sleeping" && current !== "waiting_signal" && current !== "waiting_input") {
      return;
    }
    const pending = [...this.waits.values()].filter((w) => w.status === "pending");
    let desired: RunState;
    if (this.manualPark) {
      desired = "sleeping";
    } else if (pending.length === 0) {
      desired = "running";
    } else if (pending.some((w) => w.kind === "approval" || w.kind === "input")) {
      desired = "waiting_input";
    } else if (pending.some((w) => w.kind === "signal" || w.kind === "trigger" || w.kind === "run.await")) {
      desired = "waiting_signal";
    } else if (pending.length === 1 && (pending[0] as WaitRec).kind === "timer") {
      const w = pending[0] as WaitRec;
      const timer = w.timer_id !== undefined ? this.timers.get(w.timer_id) : undefined;
      const remainingMs = timer !== undefined ? timer.scheduledForMs - this.clock.nowMs() : 0;
      desired =
        timer?.park === true || remainingMs > this.fastWaitThresholdMs || (current === "sleeping" && timer !== undefined && timer.status === "pending")
          ? "sleeping"
          : "running";
    } else {
      desired = "running";
    }
    if (desired === current) return;
    if (current === "sleeping" || current === "waiting_signal" || current === "waiting_input") {
      assertTransition(current, "starting");
      this._runState = "starting";
      assertTransition("starting", "running");
      this._runState = "running";
    }
    if (desired === "running") return;
    assertTransition("running", desired);
    this._runState = desired;
  }

  get sessionClosed(): boolean {
    return this.sessionState === "closed";
  }

  get closed(): boolean {
    return this.sessionState === "closed";
  }

  get ready(): boolean {
    return this.sessionState === "ready";
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  get runState(): RunState {
    return this._runState;
  }

  get currentRunId(): string {
    return this.runId;
  }

  get currentAttempt(): number {
    return this.attempt;
  }

  get currentSegmentSeq(): number {
    return this.segmentSeq;
  }

  get successorRunIdValue(): string | null {
    return this.successorRunId;
  }

  get runKey(): RunKey {
    return { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId, runId: this.runId };
  }

  budgetSnapshot(): BudgetSnapshot {
    return deepClone(this.budget);
  }

  pendingTimerIds(): string[] {
    return [...this.timers.values()].filter((t) => t.status === "pending").map((t) => t.timer_id);
  }

  childRecord(childRunId: string): ChildRecord | undefined {
    const rec = this.children.get(childRunId);
    return rec === undefined ? undefined : deepClone(rec);
  }

  async historyKinds(): Promise<string[]> {
    const page = await this.depsHistory.read(this.runKey, -1, Number.MAX_SAFE_INTEGER);
    return page.events.map((e) => e.kind);
  }

  /** Delegate to the sandbox port (M3 pool wiring). Never invoked by the session flow in M2. */
  async runInSandbox(input: Parameters<SandboxRunner["run"]>[0]): Promise<Awaited<ReturnType<SandboxRunner["run"]>>> {
    return this.sandboxRunner.run(input);
  }

  // ---------------------------------------------------------------- meta/msgs

  private nextOutSeq(): number {
    // Epoch-scoped minting (F3): handlers capture their session epoch via
    // AsyncLocalStorage; a straggler from a fenced epoch mints into its
    // own discarded counter and its outputs are suppressed upstream, so
    // the successor session's seq space always starts cleanly at 1.
    const epoch = this.epochAls.getStore() ?? this.sessionEpoch;
    const next = (this.seqByEpoch.get(epoch) ?? 0) + 1;
    this.seqByEpoch.set(epoch, next);
    this.outSeq = next;
    return next;
  }

  private boundMeta(stepPath: string, idem: string | null, labels: string[], deadline: string | null = null): ArpMeta {
    return {
      seq: this.nextOutSeq(),
      run_id: this.runId,
      attempt: this.attempt,
      step_path: stepPath,
      trace: { traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" },
      deadline,
      idempotency_key: idem,
      labels: [...labels],
    };
  }

  private preMeta(stepPath: string): ArpMeta {
    return {
      seq: this.nextOutSeq(),
      run_id: null,
      attempt: null,
      step_path: stepPath,
      trace: { traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" },
      deadline: null,
      idempotency_key: null,
      labels: [],
    };
  }

  private respMeta(req: ArpMessage, labels: string[] = []): ArpMeta {
    const reqMeta = req.meta;
    return this.boundMeta(
      typeof reqMeta?.step_path === "string" ? reqMeta.step_path : "",
      typeof reqMeta?.idempotency_key === "string" ? reqMeta.idempotency_key : null,
      labels.length > 0 ? labels : Array.isArray(reqMeta?.labels) ? [...reqMeta.labels] : [],
      typeof reqMeta?.deadline === "string" ? reqMeta.deadline : null,
    );
  }

  private okResponse(req: ArpMessage, result: Record<string, unknown>, labels: string[] = []): ArpMessage {
    return { jsonrpc: "2.0", id: String(req.id ?? ""), result, meta: this.respMeta(req, labels) };
  }

  private errResponse(req: ArpMessage, body: ArpErrorBody): ArpMessage {
    return errorMessage(String(req.id ?? ""), body, this.respMeta(req));
  }

  buildNotification(method: string, params: Record<string, unknown>, opts: { labels?: string[]; step_path?: string } = {}): ArpMessage {
    return {
      jsonrpc: "2.0",
      method,
      params: this.scrubValue(deepClone(params)) as Record<string, unknown>,
      meta: this.boundMeta(opts.step_path ?? "", null, opts.labels ?? []),
    };
  }

  buildRequest(method: string, params: Record<string, unknown>, opts: { labels?: string[]; step_path?: string } = {}): ArpMessage {
    return {
      jsonrpc: "2.0",
      id: `host-req-${this.outSeq + 1}`,
      method,
      params: this.scrubValue(deepClone(params)) as Record<string, unknown>,
      meta: this.boundMeta(opts.step_path ?? "", null, opts.labels ?? []),
    };
  }

  handleResponse(msg: ArpMessage): void {
    this.lastAgentResponse = msg;
    if (typeof msg.id === "string") this.agentResponsesById.set(msg.id, msg);
    const seq = msg.meta?.seq;
    if (typeof seq === "number" && seq > this.lastReceivedSeq) {
      this.lastReceivedSeq = seq;
    }
  }

  private requireReadyForOutbound(): void {
    if (this.sessionState !== "ready") {
      fail("protocol_error", "host must not send before initialized is received", { subcode: "pre_initialized_send" });
    }
  }

  startRun(input: unknown): ArpMessage {
    this.requireReadyForOutbound();
    return this.buildRequest("run.start", { run_id: this.runId, attempt: this.attempt, input, step_path: "" });
  }

  async resumeRun(): Promise<ArpMessage> {
    this.requireReadyForOutbound();
    const count = (await this.ensureLastSeq()) + 1;
    return this.buildRequest("run.resume", {
      run_id: this.runId,
      attempt: this.attempt,
      replay_info: { is_replay: true, history_event_count: count, resume_seq: 1 },
    });
  }

  pingAgent(): ArpMessage {
    this.requireReadyForOutbound();
    return this.buildRequest("ping", {});
  }

  queryAgent(queryName: string, payload: unknown): ArpMessage {
    this.requireReadyForOutbound();
    return this.buildRequest("query.invoke", { query_name: queryName, payload });
  }

  shutdownPrepare(reason: string, graceDeadlineIso: string): ArpMessage {
    this.requireReadyForOutbound();
    return this.buildRequest("shutdown.prepare", { reason, grace_deadline: graceDeadlineIso });
  }

  cancelRun(params: { grace_deadline: string; force_kill_deadline?: string; reason?: string }): ArpMessage {
    this.requireReadyForOutbound();
    this.cancelPending = true;
    if (this.sagas.size > 0) this.sagaIncomplete = true;
    const p: Record<string, unknown> = { grace_deadline: params.grace_deadline };
    if (params.force_kill_deadline !== undefined) p["force_kill_deadline"] = params.force_kill_deadline;
    if (params.reason !== undefined) p["reason"] = params.reason;
    return this.buildNotification("cancel", p);
  }

  /** R-7: SIGKILL at force-kill leaves run paused with saga incomplete. */
  forceKill(): void {
    if (this.cancelPending && !this.terminated) {
      if (this._runState === "running") {
        assertTransition("running", "paused");
        this._runState = "paused";
      }
      this.sagaIncomplete = this.sagas.size > 0;
    }
  }

  private async buildStartOrResume(): Promise<ArpMessage> {
    const count = (await this.ensureLastSeq()) + 1;
    if (this.attempt > 1 || count > 0) {
      return this.buildRequest("run.resume", {
        run_id: this.runId,
        attempt: this.attempt,
        replay_info: { is_replay: true, history_event_count: count, resume_seq: 1 },
      });
    }
    return this.buildRequest("run.start", {
      run_id: this.runId,
      attempt: this.attempt,
      input: this.config.startInput ?? null,
      step_path: "",
    });
  }

  // ------------------------------------------------------------------ audit/history

  private auditHost(action: string, extra: Record<string, unknown> = {}): void {
    const rec: AuditRecord = {
      at: this.clock.nowIso(),
      run_id: this.runId,
      attempt: this.attempt,
      action,
      ...extra,
    };
    this.auditLog.push(rec);
    this.auditSink?.(rec);
  }

  private fingerprintFor(method: string, stepPath: string, params: unknown): string {
    try {
      return fingerprintCommand({ type: method, step_path: stepPath, target: params });
    } catch {
      return sha256Hex(Buffer.from(method, "utf8"));
    }
  }

  private async ensureLastSeq(): Promise<number> {
    this.lastSeqCache ??= await this.depsHistory.lastSeq(this.runKey);
    return this.lastSeqCache;
  }

  /**
   * Host-side history append (R-1). Quota admission first (count exact;
   * bytes via the store's canonical accounting), then a fenced append
   * carrying expectedLastSeq. Returns the assigned event_id.
   */
  private appendHistory(
    kind: string,
    stepPath: string,
    payload: unknown,
    labels: string[],
    fingerprint?: string,
  ): Promise<number> {
    const prev = this.appendChain;
    let release: () => void = () => undefined;
    this.appendChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev
      .then(() => this.appendHistoryInner(kind, stepPath, payload, labels, fingerprint))
      .finally(() => release());
  }

  private async appendHistoryInner(
    kind: string,
    stepPath: string,
    payload: unknown,
    labels: string[],
    fingerprint?: string,
  ): Promise<number> {
    const lastSeq = await this.ensureLastSeq();
    if (lastSeq + 2 > this.limits.max_history_events) {
      fail("quota_exceeded", "history event bound exceeded", { subcode: "history_limit" });
    }
    const recordedAt = this.clock.nowIso();
    try {
      const estimate = canonicalBytes({
        event_id: lastSeq + 1,
        kind,
        step_path: stepPath,
        payload,
        labels: [...labels],
        recorded_at: recordedAt,
        chain_id: this.chainId,
        segment_seq: this.segmentSeq,
      }).length;
      const currentBytes = await this.depsHistory.byteTotal(this.runKey);
      if (currentBytes + estimate > this.limits.max_history_bytes) {
        fail("quota_exceeded", "history byte bound exceeded", { subcode: "history_limit" });
      }
    } catch (err) {
      if (err instanceof HostError) throw err;
      fail("internal", "history payload is not canonical JSON data");
    }
    const result = await this.depsHistory.append(
      this.runKey,
      [
        {
          kind,
          step_path: stepPath,
          payload,
          ...(fingerprint !== undefined ? { command_fingerprint: fingerprint } : {}),
          labels: [...labels],
          recorded_at: recordedAt,
        },
      ],
      { expectedLastSeq: lastSeq, chainId: this.chainId, segmentSeq: this.segmentSeq, nowIso: recordedAt },
    );
    this.lastSeqCache = result.lastSeq;
    const seq = result.seqs[0];
    if (seq === undefined) fail("internal", "history append returned no sequence");
    return seq;
  }

  // ------------------------------------------------------------------ session entry

  async handleMessage(msg: ArpMessage): Promise<ArpMessage[]> {
    // Concurrent handlers (parallel branches must interleave), but each
    // handler is bound to its session epoch: outputs produced after a
    // fence (epoch change) are suppressed, and seq minting inside the
    // handler scopes to the captured epoch (F3). History appends are
    // separately serialized in appendHistory (F4).
    const epoch = this.sessionEpoch;
    const out = await this.epochAls.run(epoch, () => this.handleMessageInner(msg));
    // Central outbound canary filter (M5): every agent-visible frame is
    // scrubbed here, on top of the build*/queue scrubbing points.
    return epoch === this.sessionEpoch ? this.scrubMessages(out) : [];
  }

  private async handleMessageInner(msg: ArpMessage): Promise<ArpMessage[]> {
    if (this.sessionState === "closed") {
      if (msg.method !== undefined && msg.id !== undefined) {
        return [this.errResponse(msg, makeErrorBody("protocol_error", "session is closed"))];
      }
      return [];
    }
    if (msg.method === undefined) {
      this.handleResponse(msg);
      return [];
    }
    const method = msg.method;
    const meta = msg.meta as ArpMeta | undefined;
    if (meta === undefined || typeof meta !== "object" || meta === null || !Number.isInteger(meta.seq) || meta.seq < 1) {
      const field = meta === undefined || typeof meta !== "object" || meta === null ? "meta" : "seq";
      const body = makeErrorBody("protocol_error", `missing or invalid meta field: ${field}`, {
        subcode: `missing_meta:${field}`,
      });
      this.closeSession();
      if (msg.id !== undefined) return [errorMessage(String(msg.id), body, this.preMeta(""))];
      return [];
    }
    const labels: string[] = Array.isArray(meta.labels) ? meta.labels : [];
    for (const lab of labels) {
      if (!VALID_LABELS.includes(lab)) {
        if (msg.id !== undefined) {
          return [this.errResponse(msg, makeErrorBody("invalid_argument", `unknown security label: ${lab}`))];
        }
        return [];
      }
    }
    if (meta.step_path !== undefined && typeof meta.step_path !== "string") {
      if (msg.id !== undefined) {
        return [this.errResponse(msg, makeErrorBody("invalid_argument", "meta.step_path must be a string (R-5)"))];
      }
      return [];
    }
    // Successor segment: a fresh agent seq space restarts at 1 while the
    // predecessor session's lastReceivedSeq may be higher — reset BEFORE
    // seq dedupe/gap checks or the successor's initialize is dropped as a
    // duplicate (mirrors the simulator host's fenced-state handling).
    if (method === "initialize" && this.sessionState === "awaiting_successor") {
      this.resetSession();
    }
    const seq: number = meta.seq;
    if (seq <= this.lastReceivedSeq) {
      if (msg.id !== undefined && typeof meta.idempotency_key === "string") {
        const entry = this.dedupe.peek(`${this.runId}\\u0000${method}\\u0000${meta.idempotency_key}`);
        if (entry?.outcome?.kind === "result") {
          return [this.okResponse(msg, deepClone(entry.outcome.value))];
        }
        if (entry?.outcome?.kind === "error") {
          return [this.errResponse(msg, deepClone(entry.outcome.error))];
        }
      }
      return [];
    }
    if (seq > this.lastReceivedSeq + 1) {
      const body = makeErrorBody("protocol_error", `sequence gap: expected ${this.lastReceivedSeq + 1}, received ${seq}`, {
        subcode: "seq_gap",
      });
      this.closeSession();
      if (msg.id !== undefined) return [this.errResponse(msg, body)];
      return [];
    }
    this.lastReceivedSeq = seq;

    const isRequest = msg.id !== undefined;
    // Direction enforcement (R-8): known H2A method from agent => denied + close.
    if (H2A_REQUESTS.includes(method) || H2A_NOTIFICATIONS.includes(method)) {
      const body = makeErrorBody("permission_denied", `method ${method} is host-to-agent only`, {
        subcode: "wrong_direction",
      });
      this.auditHost("wrong_direction", { method, code: "permission_denied" });
      this.closeSession();
      if (isRequest) return [this.errResponse(msg, body)];
      return [];
    }
    if (STREAM_METHODS.includes(method)) {
      // M5: stream.credit carries a hard quota (A4). Producer over-credit
      // terminates THAT stream (quota_exceeded); the session/coordinator
      // stays alive for the next run. Other stream methods keep the honest
      // M2 unsupported answer.
      if (method === "stream.credit") {
        const cParams = asRecord(msg.params);
        const streamId = typeof cParams["stream_id"] === "string" ? (cParams["stream_id"] as string) : "";
        const creditsRaw = cParams["credits"] ?? cParams["amount"] ?? cParams["credit"];
        if (streamId === "" || typeof creditsRaw !== "number" || !Number.isInteger(creditsRaw) || creditsRaw < 0) {
          if (isRequest) {
            return [this.errResponse(msg, makeErrorBody("invalid_argument", "stream.credit requires stream_id and non-negative integer credits"))];
          }
          return [];
        }
        const cumulative = (this.streamCredits.get(streamId) ?? 0) + creditsRaw;
        this.streamCredits.set(streamId, cumulative);
        if (this.terminatedStreams.has(streamId) || cumulative > this.limits.max_stream_credits) {
          this.terminatedStreams.add(streamId);
          this.auditHost("stream_credit_exceeded", { stream_id: streamId, credits: cumulative });
          if (isRequest) {
            return [
              this.errResponse(
                msg,
                makeErrorBody("quota_exceeded", "stream credit quota exceeded; stream terminated", {
                  subcode: "stream_credit_exceeded",
                  details: { stream_id: streamId },
                }),
              ),
            ];
          }
          return [];
        }
        if (isRequest) return [this.okResponse(msg, { stream_id: streamId, credits_granted: cumulative })];
        return [];
      }
      if (this.terminatedStreams.has(typeof asRecord(msg.params)["stream_id"] === "string" ? (asRecord(msg.params)["stream_id"] as string) : "")) {
        if (isRequest) {
          return [
            this.errResponse(
              msg,
              makeErrorBody("quota_exceeded", "stream was terminated for credit quota violation", {
                subcode: "stream_credit_exceeded",
              }),
            ),
          ];
        }
        return [];
      }
      if (isRequest) {
        return [
          this.errResponse(
            msg,
            makeErrorBody("unsupported", "streaming methods are not implemented in the M2 runtime-host skeleton", {
              subcode: "not_in_m2_skeleton",
            }),
          ),
        ];
      }
      return [];
    }
    const known = method === "initialize" || A2H_REQUESTS.includes(method) || A2H_NOTIFICATIONS.includes(method);
    if (!known) {
      if (isRequest) {
        return [this.errResponse(msg, makeErrorBody("unsupported", `unknown method: ${method}`))];
      }
      return [];
    }
    if (method === "initialize") {
      if (this.sessionState === "awaiting_successor") {
        this.resetSession();
      }
      if (this.sessionState !== "preinit") {
        const body = makeErrorBody("protocol_error", "initialize already completed for this session", {
          subcode: "duplicate_initialize",
        });
        this.closeSession();
        return [this.errResponse(msg, body)];
      }
      return [await this.handleInitialize(msg)];
    }
    if (method === "initialized") {
      if (this.sessionState === "await_initialized") {
        this.sessionState = "ready";
        this.auditHost("initialized");
        const kickoff = await this.buildStartOrResume();
        return [kickoff, ...this.drainOutbound()];
      }
      const body = makeErrorBody("protocol_error", "initialized received out of sequence", {
        subcode: "unexpected_initialized",
      });
      this.closeSession();
      if (isRequest) return [this.errResponse(msg, body)];
      return [];
    }
    if (this.sessionState !== "ready") {
      if (this.terminated && this.sessionState === "awaiting_successor") {
        const body = makeErrorBody("conflict", "run has continued as new; old session is terminal", {
          subcode: "post_terminal",
        });
        if (isRequest) return [this.errResponse(msg, body)];
        return [];
      }
      const body = makeErrorBody("protocol_error", "message received before initialized", {
        subcode: "pre_initialized",
      });
      this.auditHost("pre_initialized_violation", { method });
      this.closeSession();
      if (isRequest) return [this.errResponse(msg, body)];
      return [];
    }
    if (meta.run_id !== null && meta.run_id !== undefined && meta.run_id !== this.runId) {
      const body = makeErrorBody("protocol_error", "run_id does not match session binding", {
        subcode: "run_id_mismatch",
      });
      this.closeSession();
      if (isRequest) return [this.errResponse(msg, body)];
      return [];
    }
    if (!isRequest) {
      this.handleAgentNotification(msg);
      return [];
    }
    const resp = await this.handleRequest(msg);
    return [resp, ...this.drainOutbound()];
  }

  private drainOutbound(): ArpMessage[] {
    const out = this.outboundQueue.splice(0, this.outboundQueue.length);
    return out;
  }

  private closeSession(): void {
    this.sessionState = "closed";
  }

  /** Reset seq spaces/state for a fresh connection (successor segment). */
  resetSession(): void {
    this.sessionState = "preinit";
    this.terminated = false;
    this.outSeq = 0;
    this.sessionEpoch += 1;
    this.lastReceivedSeq = 0;
    this.grantedCapabilities = [];
    this.cancelPending = false;
    this._runState = "queued";
    this.streamCredits.clear();
    this.terminatedStreams.clear();
  }

  /**
   * Fence the current attempt (transport close / crash): attempt+1, seq
   * spaces reset, run pauses if it was driving. Durable coordinator state
   * (history, dedupe, budget, timers, waits, handles) survives the fence.
   */
  fenceAttempt(): void {
    if (this.terminated || this.sessionState === "closed") return;
    if (
      this._runState === "running" ||
      this._runState === "sleeping" ||
      this._runState === "waiting_signal" ||
      this._runState === "waiting_input"
    ) {
      assertTransition(this._runState, "paused");
      this._runState = "paused";
    }
    this.attempt += 1;
    this.sessionState = "preinit";
    this.outSeq = 0;
    this.sessionEpoch += 1;
    this.lastReceivedSeq = 0;
    this.grantedCapabilities = [];
    this.cancelPending = false;
    this.streamCredits.clear();
    this.terminatedStreams.clear();
  }

  /** Transport-close hook: same fencing semantics as a crash. */
  closeTransport(): void {
    if (this.terminated) {
      this.closeSession();
      return;
    }
    this.fenceAttempt();
  }

  private async handleInitialize(msg: ArpMessage): Promise<ArpMessage> {
    const params = asRecord(msg.params);
    const supported = Array.isArray(params["supported_versions"]) ? (params["supported_versions"] as unknown[]) : [];
    const sdk = asRecord(params["sdk"]);
    if (supported.length === 0 || typeof sdk["name"] !== "string" || typeof sdk["version"] !== "string" || typeof sdk["language"] !== "string") {
      return this.errResponse(
        msg,
        makeErrorBody("invalid_argument", "initialize: supported_versions, sdk.name/version/language are required"),
      );
    }
    const requested = Array.isArray(params["requested_capabilities"])
      ? (params["requested_capabilities"] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const hostSupported = this.config.supportedVersions ?? ["arp/1"];
    const agentVersions = supported.filter((x): x is string => typeof x === "string");
    const common = agentVersions.filter((v) => hostSupported.includes(v));
    if (common.length === 0) {
      const body = makeErrorBody("unsupported", "no common arp version", {
        subcode: "version_mismatch",
        details: { supported_versions: [...hostSupported] },
      });
      const resp = errorMessage(
        String(msg.id ?? ""),
        body,
        this.preMeta(typeof msg.meta.step_path === "string" ? msg.meta.step_path : ""),
      );
      this.closeSession();
      return resp;
    }
    const selected = common.sort((a, b) => {
      const na = Number.parseInt(a.slice(4), 10);
      const nb = Number.parseInt(b.slice(4), 10);
      return nb - na;
    })[0] ?? "arp/1";
    const manifest = this.config.manifestCapabilities ?? [...CAPABILITY_REGISTRY];
    const tenant = this.config.tenantCapabilities ?? [...CAPABILITY_REGISTRY];
    const hostCaps = this.config.hostCapabilities ?? [...CAPABILITY_REGISTRY];
    this.grantedCapabilities = CAPABILITY_REGISTRY.filter(
      (c) => requested.includes(c) && manifest.includes(c) && tenant.includes(c) && hostCaps.includes(c),
    );
    const historyCount = (await this.ensureLastSeq()) + 1;
    const isReplay = this.attempt > 1 || historyCount > 0;
    try {
      await this.ensureLedger();
    } catch {
      this.auditHost("budget_ledger_open_failed", { stage: "initialize" });
    }
    const runContext: Record<string, unknown> = {
      run_id: this.runId,
      attempt: this.attempt,
      agent_id: this.config.agentId ?? "com.example.agent",
      agent_version: this.config.agentVersion ?? "1.0.0",
      source: this.config.source ?? "developer_test",
      dry_run: this.config.dryRun ?? false,
      locale: this.config.locale ?? "en-US",
      timezone: this.config.timezone ?? "UTC",
      granted_scopes: [...(this.config.grantedScopes ?? [])],
      budget_snapshot: this.budgetSnapshot(),
      parent_run_id: this.config.parentRunId ?? null,
      root_run_id: this.config.rootRunId ?? this.runId,
      // M4 host-bound memory scope identities (read-only session truth).
      user_id: this.config.userId ?? null,
      session_id: this.config.sessionId ?? null,
      trigger_event: null,
      execution_mode: this.executionMode,
      replay_info: { is_replay: isReplay, history_event_count: historyCount, resume_seq: 1 },
      chain_id: this.chainId,
      segment_seq: this.segmentSeq,
      predecessor_run_id: this.predecessorRunId,
      patched_set: [...this.patchedMarkers],
      content_digest:
        this.config.contentDigest ??
        sha256Hex(canonicalBytes({ agent_id: this.config.agentId ?? "com.example.agent", agent_version: this.config.agentVersion ?? "1.0.0" })),
      signature_key_id: this.config.signatureKeyId ?? "unconfigured",
    };
    this.runContext = runContext;
    this.sessionState = "await_initialized";
    this.transitionOnInitialize();
    // M3 restore: buffered signal inbox from history + pending durable
    // timers from the timer store (restart survival). Failures degrade
    // to local state with an audit record rather than wedging handshake.
    try {
      await this.restoreBufferedSignalsFromHistory();
      await this.loadPendingTimers();
      this.deriveRunStateFromPendingWaits();
    } catch {
      this.auditHost("restore_failed", { stage: "initialize" });
    }
    return this.okResponse(msg, {
      selected_version: selected,
      granted_capabilities: [...this.grantedCapabilities],
      limits: deepClone(this.limits),
      run_context: deepClone(runContext),
    });
  }

  private transitionOnInitialize(): void {
    if (this._runState === "running") return;
    if (this._runState !== "starting") {
      assertTransition(this._runState, "starting");
      this._runState = "starting";
    }
    assertTransition("starting", "running");
    this._runState = "running";
  }

  private handleAgentNotification(msg: ArpMessage): void {
    const method = msg.method ?? "";
    this.auditHost(`notification:${method}`);
  }

  // ------------------------------------------------------------------ requests

  private async handleRequest(msg: ArpMessage): Promise<ArpMessage> {
    const method = msg.method ?? "";
    const meta = msg.meta;
    const params = asRecord(msg.params);
    const labels: string[] = Array.isArray(meta.labels) ? [...meta.labels] : [];
    let cap: string | undefined = CAPABILITY_FOR[method];
    if (method === "model.generate" && params["stream"] === true) cap = "streaming_model";
    if (method === "tool.call" && params["stream"] === true) cap = "streaming_tool";
    if (cap !== undefined && !this.grantedCapabilities.includes(cap)) {
      this.auditHost("permission_denied", { method, capability: cap, code: "permission_denied" });
      return this.errResponse(
        msg,
        makeErrorBody("permission_denied", `capability ${cap} was not granted for this run`, {
          subcode: "capability_not_granted",
          details: { capability: cap },
        }),
      );
    }
    if ((method === "history.read" || method === "history.append") && this.executionMode !== "durable") {
      return this.errResponse(
        msg,
        makeErrorBody("permission_denied", "history APIs require durable execution mode", {
          subcode: "wrong_execution_mode",
        }),
      );
    }
    if ((method === "checkpoint.save" || method === "checkpoint.load") && this.executionMode !== "checkpoint") {
      return this.errResponse(
        msg,
        makeErrorBody("permission_denied", "checkpoint APIs require checkpoint execution mode", {
          subcode: "wrong_execution_mode",
        }),
      );
    }
    const idem: string | null = typeof meta.idempotency_key === "string" ? meta.idempotency_key : null;
    if (IDEMPOTENCY_REQUIRED.has(method) && (idem === null || idem === "")) {
      return this.errResponse(
        msg,
        makeErrorBody("invalid_argument", `${method} requires a non-empty idempotency_key`, {
          subcode: "missing_idempotency_key",
        }),
      );
    }
    // secret.get is dedupe-exempt (R-4/R-14): never stored, never replayed.
    if (method === "secret.get") {
      try {
        this.checkTaint(method, params, labels);
        const result = this.dispatchSecret(params);
        return this.okResponse(msg, result, ["secret"]);
      } catch (err) {
        if (err instanceof HostError) return this.errResponse(msg, err.body);
        throw err;
      }
    }
    const runFn = async (): Promise<Record<string, unknown>> => {
      if (this.terminated) {
        fail("conflict", "run is already terminated", { subcode: "post_terminal" });
      }
      const deadline = typeof meta.deadline === "string" ? Date.parse(meta.deadline) : Number.NaN;
      if (Number.isFinite(deadline) && deadline < this.clock.nowMs()) {
        fail("deadline_exceeded", "request deadline has passed", { retryable: true, subcode: "deadline_passed" });
      }
      this.checkTaint(method, params, labels);
      return this.dispatch(method, params, msg, labels);
    };
    if (idem === null || idem === "") {
      try {
        const result = await runFn();
        return this.okResponse(msg, result);
      } catch (err) {
        if (err instanceof HostError) return this.errResponse(msg, err.body);
        return this.errResponse(msg, makeErrorBody("internal", "internal host error"));
      }
    }
    const scope = `${this.runId}\\u0000${method}\\u0000${idem}`;
    let paramsHash: string;
    try {
      paramsHash = sha256Hex(canonicalBytes(params));
    } catch {
      paramsHash = sha256Hex(Buffer.from(method, "utf8"));
    }
    const { outcome, conflict } = await this.dedupe.execute(scope, paramsHash, runFn, (e) => e.retryable === true);
    if (conflict) {
      return this.errResponse(
        msg,
        makeErrorBody("conflict", "idempotency key reused with different parameters", {
          subcode: "idempotency_conflict",
        }),
      );
    }
    if (outcome.kind === "result") return this.okResponse(msg, deepClone(outcome.value));
    return this.errResponse(msg, deepClone(outcome.error));
  }

  private checkTaint(method: string, params: Record<string, unknown>, metaLabels: string[]): void {
    const paramLabels = Array.isArray(params["labels"])
      ? (params["labels"] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const labels = new Set<string>([...metaLabels, ...paramLabels]);
    if (labels.has("trusted")) {
      this.auditHost("taint_violation", { method, reason: "agent_minted_trusted" });
      fail("taint_violation", "only the host may mint the trusted label", { subcode: "agent_minted_trusted" });
    }
    // Canary scan: granted secret values must never appear as payload values.
    const granted = this.config.secrets?.granted ?? {};
    let canonicalParams = "";
    try {
      canonicalParams = canonicalBytes(params).toString("utf8");
    } catch {
      canonicalParams = "";
    }
    for (const value of Object.values(granted)) {
      if (value.length > 0 && canonicalParams.includes(value)) {
        this.auditHost("taint_violation", { method, reason: "secret_value_in_payload" });
        fail("taint_violation", "secret material must not be sent as a payload value", {
          subcode: "secret_in_payload",
        });
      }
    }
    if (labels.has("secret")) {
      if (SECRET_SINK_METHODS.has(method)) {
        this.auditHost("taint_violation", { method, reason: "secret_labelled_sink" });
        fail("taint_violation", "secret-labelled payloads are rejected for this operation", {
          subcode: "secret_labelled_sink",
        });
      }
      if (method.startsWith("model.") && this.config.modelAllowsSecret !== true) {
        this.auditHost("taint_violation", { method, reason: "secret_to_model" });
        fail("taint_violation", "secret-labelled content must not be sent to a model", {
          subcode: "secret_to_model",
        });
      }
      if (method === "tool.call") {
        const toolId = typeof params["tool_id"] === "string" ? params["tool_id"] : "";
        const tool = this.config.tools?.[toolId];
        if (tool?.allowsSecret !== true) {
          this.auditHost("taint_violation", { method, reason: "secret_to_tool" });
          fail("taint_violation", "secret-labelled content must not be sent to this tool", {
            subcode: "secret_to_tool",
          });
        }
      }
    }
    if (labels.has("tainted") && method.startsWith("model.") && this.config.modelAllowsTainted === false) {
      this.auditHost("taint_violation", { method, reason: "tainted_to_model" });
      fail("taint_violation", "tainted content is not permitted for this model", { subcode: "tainted_to_model" });
    }
    if (method === "history.append") {
      const events = Array.isArray(params["events"]) ? params["events"] : [];
      for (const ev of events) {
        const rec = asRecord(ev);
        const evLabels = Array.isArray(rec["labels"]) ? (rec["labels"] as unknown[]) : [];
        if (evLabels.includes("secret")) {
          this.auditHost("taint_violation", { method, reason: "secret_in_history_event" });
          fail("taint_violation", "secret-labelled history events are rejected", {
            subcode: "secret_labelled_sink",
          });
        }
      }
    }
  }

  private dispatchSecret(params: Record<string, unknown>): Record<string, unknown> {
    const name = typeof params["secret_name"] === "string" ? params["secret_name"] : "";
    if (name === "") {
      this.auditHost("secret_get", { result: "deny", reason: "missing_name" });
      fail("invalid_argument", "secret.get requires secret_name");
    }
    const granted = this.config.secrets?.granted ?? {};
    const resolverKnows = this.config.resolveSecretValue !== undefined;
    const isGranted = Object.prototype.hasOwnProperty.call(granted, name) || resolverKnows;
    if (!isGranted) {
      // Existence-hiding: unknown and ungranted are indistinguishable.
      this.auditHost("secret_get", { result: "deny" });
      fail("permission_denied", "secret is not available for this run", { subcode: "secret_not_granted" });
    }
    if (resolverKnows && !Object.prototype.hasOwnProperty.call(granted, name)) {
      // With a vault resolver the name is only proven grantable when the
      // resolver can resolve it; resolution failure stays existence-hiding.
      const probe = this.config.resolveSecretValue?.(name, "");
      if (probe === undefined) {
        this.auditHost("secret_get", { result: "deny" });
        fail("permission_denied", "secret is not available for this run", { subcode: "secret_not_granted" });
      }
    }
    const handleId = this.idGen();
    this.validHandles.set(handleId, name);
    this.auditHost("secret_get", { result: "allow" });
    // R-14: handles only, never values. Substitution happens host-side.
    return { handle_id: handleId, labels: ["secret"] };
  }

  private resolveSecretValue(handleId: string): string | undefined {
    const name = this.validHandles.get(handleId);
    if (name === undefined) return undefined;
    if (this.config.resolveSecretValue !== undefined) {
      return this.config.resolveSecretValue(name, handleId);
    }
    return this.config.secrets?.granted?.[name];
  }

  private grantedSecretValues(): string[] {
    return Object.values(this.config.secrets?.granted ?? {}).filter((v) => v.length > 0);
  }

  /** Register a substituted secret value as a run canary (host-side only, 06 §6.1). */
  private registerCanary(value: string | undefined): void {
    if (value !== undefined && value.length > 0) this.canaryValues.add(value);
  }

  /**
   * Canary scrubbing (M5, 06 §6): replace every known canary value and
   * structural secret pattern (sk-…, JWT eyJ…, Bearer …) with
   * [REDACTED:secret]. Known values are replaced longest-first.
   */
  private scrubString(input: string): string {
    let out = input;
    const canaries = [...this.canaryValues].sort((a, b) => b.length - a.length);
    for (const c of canaries) {
      if (c.length > 0 && out.includes(c)) out = out.split(c).join("[REDACTED:secret]");
    }
    out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED:secret]");
    out = out.replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[REDACTED:secret]");
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "[REDACTED:secret]");
    return out;
  }

  private scrubValue(value: unknown): unknown {
    if (typeof value === "string") return this.scrubString(value);
    if (Array.isArray(value)) return value.map((v) => this.scrubValue(v));
    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[this.scrubString(k)] = this.scrubValue(v);
      return out;
    }
    return value;
  }

  /** Central outbound filter: scrub params/result/error of every agent-visible frame. */
  private scrubMessage(msg: ArpMessage): ArpMessage {
    const out: ArpMessage = { ...msg };
    if (msg.params !== undefined) out.params = this.scrubValue(deepClone(msg.params)) as Record<string, unknown>;
    if (msg.result !== undefined) out.result = this.scrubValue(deepClone(msg.result)) as Record<string, unknown>;
    if (msg.error !== undefined) {
      out.error = {
        code: msg.error.code,
        message: this.scrubString(msg.error.message),
        data: this.scrubValue(deepClone(msg.error.data)) as ArpErrorBody,
      };
    }
    return out;
  }

  private scrubMessages(msgs: ArpMessage[]): ArpMessage[] {
    return msgs.map((m) => this.scrubMessage(m));
  }

  private redactSecretValues(value: unknown): unknown {
    // M5: canary + structural scrubbing supersedes the M2 granted-values-only pass.
    return this.scrubValue(value);
  }

  // ------------------------------------------------------------ taint lineage (M5)

  /** Lattice join normalisation (06 §5.1): pii ⊔ tainted promotes to secret. */
  private joinLabels(labels: Iterable<string>): Set<string> {
    const out = new Set<string>(labels);
    if (out.has("pii") && out.has("tainted")) out.add("secret");
    return out;
  }

  private fingerprintOfString(value: string): string {
    return sha256Hex(canonicalBytes(value));
  }

  /** Record lineage fingerprints for every string leaf >= 8 chars (bounded LRU 10k). */
  private recordLineage(value: unknown, labels: string[]): void {
    if (labels.length === 0) return;
    const joined = [...this.joinLabels(labels)];
    const visit = (v: unknown): void => {
      if (typeof v === "string") {
        if (v.length >= 8) {
          const fp = this.fingerprintOfString(v);
          this.lineage.delete(fp);
          this.lineage.set(fp, joined);
          this.lineageValues.set(fp, v.slice(0, 4096));
          // H-1: also fingerprint base64/hex encodings so an agent that
          // re-encodes a labelled value still matches exactly.
          for (const enc of [Buffer.from(v, "utf8").toString("base64"), Buffer.from(v, "utf8").toString("hex")]) {
            const efp = this.fingerprintOfString(enc);
            this.lineage.delete(efp);
            this.lineage.set(efp, joined);
          }
          while (this.lineage.size > 10000) {
            const oldest = this.lineage.keys().next().value as string;
            this.lineage.delete(oldest);
            this.lineageValues.delete(oldest);
          }
        }
        return;
      }
      if (Array.isArray(v)) {
        for (const item of v) visit(item);
      } else if (isRecord(v)) {
        for (const item of Object.values(v)) visit(item);
      }
    };
    visit(value);
  }

  /**
   * Lineage labels for a value (H-1): exact fingerprint hits (including
   * base64/hex encodings recorded at write time) PLUS containment matches
   * in either direction for strings ≥8 chars (interpolation, embedding,
   * chunking evasion attempts). Bounded by the LRU lineage store.
   */
  private lineageLabelsFor(value: unknown): Set<string> {
    const out = new Set<string>();
    const visit = (v: unknown): void => {
      if (typeof v === "string") {
        if (v.length >= 8) {
          const hit = this.lineage.get(this.fingerprintOfString(v));
          if (hit !== undefined) for (const l of hit) out.add(l);
          for (const [fp, labelled] of this.lineageValues) {
            if (labelled.length >= 8 && (v.includes(labelled) || labelled.includes(v))) {
              const hit2 = this.lineage.get(fp);
              if (hit2 !== undefined) for (const l of hit2) out.add(l);
            }
          }
        }
        return;
      }
      if (Array.isArray(v)) {
        for (const item of v) visit(item);
      } else if (isRecord(v)) {
        for (const item of Object.values(v)) visit(item);
      }
    };
    visit(value);
    return out;
  }

  private hasSecretRef(value: unknown): boolean {
    if (Array.isArray(value)) return value.some((v) => this.hasSecretRef(v));
    if (isRecord(value)) {
      if (typeof value["$secret_ref"] === "string") return true;
      return Object.values(value).some((v) => this.hasSecretRef(v));
    }
    return false;
  }

  /**
   * Validate $secret_ref slots (declared credential slots only, GT-15) and
   * substitute resolved values server-side. The substituted args go only to
   * the ToolGateway port; neither handles' values nor substituted args are
   * written to history or returned to the agent.
   */
  private substituteSecretRefs(toolId: string, args: unknown): unknown {
    const tool = this.config.tools?.[toolId] ?? {};
    const slots = tool.credentialSlots ?? [];
    const refs: Array<{ slot: string; handle: string }> = [];
    const collect = (value: unknown, topKey: string): void => {
      if (Array.isArray(value)) {
        for (const item of value) collect(item, topKey);
      } else if (isRecord(value)) {
        if (typeof value["$secret_ref"] === "string") {
          refs.push({ slot: topKey, handle: value["$secret_ref"] });
          return;
        }
        for (const [k, v] of Object.entries(value)) collect(v, topKey === "" ? k : topKey);
      }
    };
    collect(args, "");
    for (const ref of refs) {
      if (!slots.includes(ref.slot)) {
        this.auditHost("taint_violation", { method: "tool.call", tool_id: toolId, reason: "secret_ref_outside_slot" });
        fail("taint_violation", "secret references are only allowed in declared credential slots", {
          subcode: "secret_ref_outside_slot",
        });
      }
      if (!this.validHandles.has(ref.handle)) {
        fail("permission_denied", "secret handle is not valid for this run", { subcode: "secret_handle_unknown" });
      }
    }
    if (refs.length === 0) return args;
    const replace = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(replace);
      if (isRecord(value)) {
        if (typeof value["$secret_ref"] === "string" && Object.keys(value).length === 1) {
          const resolved = this.resolveSecretValue(value["$secret_ref"]);
          if (resolved === undefined) {
            fail("permission_denied", "secret handle is not valid for this run", {
              subcode: "secret_handle_unknown",
            });
          }
          this.registerCanary(resolved);
          return resolved;
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = replace(v);
        return out;
      }
      return value;
    };
    return replace(deepClone(args));
  }

  // ---------------------------------------------------------------- kernel/budget helpers

  private async evaluateKernel(req: Parameters<KernelPolicy["evaluate"]>[0]): Promise<KernelDecision> {
    try {
      return await this.kernelPolicy.evaluate(req);
    } catch {
      this.auditHost("kernel_evaluation_failed");
      return {
        outcome: "deny",
        code: "policy_unavailable",
        reasons: ["kernel evaluation failed; denying by default"],
      };
    }
  }

  private assertKernelAllows(decision: KernelDecision, method: string): void {
    if (decision.outcome === "allow") return;
    if (decision.outcome === "needs_approval") {
      this.auditHost("permission_denied", { method, code: "permission_denied", subcode: "approval_required" });
      fail("permission_denied", "kernel requires human approval for this effect", {
        subcode: "approval_required",
        details: { kernel_code: decision.code },
      });
    }
    this.auditHost("permission_denied", { method, code: "permission_denied", subcode: "kernel_denied" });
    fail("permission_denied", decision.reasons.join(" ") || "kernel denied this effect", {
      subcode: "kernel_denied",
      details: { kernel_code: decision.code },
    });
  }

  private availableMinor(): number {
    return this.budget.total_minor - this.budget.reserved_minor - this.budget.spent_minor;
  }

  /** Open (idempotently) this run's ledger account; the sync cache mirrors it afterwards. */
  private ensureLedger(): Promise<BudgetSnapshot> {
    this.ledgerReady ??= (async (): Promise<BudgetSnapshot> => {
      const snap = await this.budgetLedger.open(this.runKey, {
        currency: this.currency,
        totalMinor: this.initialBudgetTotal,
      });
      this.budget = snap;
      return snap;
    })();
    return this.ledgerReady;
  }

  private async callBudget<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HostError) throw err;
      return fail("unavailable", `budget ledger failed during ${op}`, { retryable: true, subcode: "budget_store_failed" });
    }
  }

  /** Refresh the sync snapshot cache from the ledger (authoritative). */
  private async refreshBudgetCache(): Promise<BudgetSnapshot> {
    await this.ensureLedger();
    const snap = await this.callBudget("snapshot", () => this.budgetLedger.snapshot(this.runKey));
    if (snap !== null) this.budget = snap;
    return this.budget;
  }

  private async chargeCostAsync(costMinor: number, params: Record<string, unknown>): Promise<void> {
    if (costMinor <= 0) return;
    await this.refreshBudgetCache();
    const resId = typeof params["reservation_id"] === "string" ? params["reservation_id"] : undefined;
    if (resId !== undefined) {
      this.budget = await this.callBudget("settle", () => this.budgetLedger.settle(this.runKey, resId, costMinor));
      return;
    }
    const candidate = [...this.budget.reservations].reverse().find((r) => r.amount_minor >= costMinor);
    if (candidate !== undefined) {
      this.budget = await this.callBudget("settle", () =>
        this.budgetLedger.settle(this.runKey, candidate.reservation_id, costMinor),
      );
      return;
    }
    this.budget = await this.callBudget("spendDirect", () => this.budgetLedger.spendDirect(this.runKey, costMinor));
  }

  /** Pre-flight budget check against a known configured cost (before any effect). */
  private async assertAffordableAsync(configuredCost: number, params: Record<string, unknown>): Promise<void> {
    if (configuredCost <= 0) return;
    await this.refreshBudgetCache();
    const resId = typeof params["reservation_id"] === "string" ? params["reservation_id"] : undefined;
    if (resId !== undefined) {
      const rec = this.budget.reservations.find((r) => r.reservation_id === resId);
      if (rec === undefined) fail("not_found", "unknown reservation_id");
      if (configuredCost > rec.amount_minor) {
        fail("budget_exceeded", "reservation amount is insufficient for this spend", {
          subcode: "budget_exceeded",
        });
      }
      return;
    }
    const covering = this.budget.reservations.some((r) => r.amount_minor >= configuredCost);
    if (!covering && configuredCost > this.availableMinor()) {
      fail("budget_exceeded", "spend exceeds available budget", { subcode: "budget_exceeded" });
    }
  }

  // ---------------------------------------------------------- memory/artifacts (M4)

  private runContextString(field: string): string | null {
    const value = this.runContext?.[field];
    return typeof value === "string" && value !== "" ? value : null;
  }

  private memoryAgentId(): string {
    return this.runContextString("agent_id") ?? this.config.agentId ?? "com.example.agent";
  }

  /**
   * Host-side memory scope derivation (04 §11 / S-053). The agent chooses
   * only the namespace NAME (`run|session|user|agent|team`, default `run`);
   * the scope_key is derived here from server-bound run_context facts.
   * Client-sent `scope_key`/`scope`/`user_id`/`session_id`/`tenant_id`
   * fields are deliberately never read.
   *  - run:     this segment chain's chain_id (survives continueAsNew)
   *  - session: config.sessionId, else this run tree's root_run_id
   *  - user:    (agent_id, userId) — requires a host-bound userId, else typed failure
   *  - agent:   (tenant_kind, tenant_id, agent_id) — shared by all runs of this agent in this tenant
   *  - team:    this run tree's root_run_id (parent chain root; parent/child share)
   */
  private deriveMemoryScope(params: Record<string, unknown>, defaultNamespace: MemoryNamespace = "run"): MemoryScopeRef {
    const raw = params["namespace"];
    let ns: string = defaultNamespace;
    if (raw !== undefined) {
      if (typeof raw !== "string") fail("invalid_argument", "memory namespace must be a string", { subcode: "invalid_namespace" });
      ns = raw;
    }
    if (!MEMORY_NAMESPACES.includes(ns)) {
      fail("invalid_argument", `unknown memory namespace: ${ns}`, { subcode: "invalid_namespace", details: { namespace: ns } });
    }
    const namespace = ns as MemoryNamespace;
    const enc = (s: string): string => encodeURIComponent(s);
    const agentId = this.memoryAgentId();
    let scopeKey: string;
    switch (namespace) {
      case "run":
        scopeKey = this.chainId;
        break;
      case "session":
        scopeKey = this.config.sessionId ?? this.runContextString("session_id") ?? this.runContextString("root_run_id") ?? this.config.rootRunId ?? this.chainId;
        break;
      case "user": {
        const userId = this.config.userId ?? this.runContextString("user_id");
        if (userId === null) {
          fail("invalid_argument", "user memory namespace requires a host-bound user_id in run_context", {
            subcode: "user_context_missing",
            details: { namespace },
          });
        }
        scopeKey = `${enc(agentId)}:${enc(userId)}`;
        break;
      }
      case "agent":
        scopeKey = [this.config.tenantKind, this.config.tenantId, agentId].map(enc).join(":");
        break;
      case "team":
        scopeKey = this.runContextString("root_run_id") ?? this.config.rootRunId ?? this.chainId;
        break;
    }
    return { tenant: this.tenantRef, namespace, scopeKey };
  }

  /** Union of meta labels and params.labels for a write (validated against the closed set). */
  private unionWriteLabels(params: Record<string, unknown>, metaLabels: string[]): string[] {
    const out: string[] = [];
    const add = (lab: unknown): void => {
      if (typeof lab !== "string" || !VALID_LABELS.includes(lab)) {
        fail("invalid_argument", `unknown security label: ${String(lab)}`, { subcode: "invalid_labels" });
      }
      if (!out.includes(lab)) out.push(lab);
    };
    for (const lab of metaLabels) add(lab);
    const paramLabels = params["labels"];
    if (paramLabels !== undefined) {
      if (!Array.isArray(paramLabels)) fail("invalid_argument", "labels must be an array", { subcode: "invalid_labels" });
      for (const lab of paramLabels) add(lab);
    }
    return out;
  }

  /** Discovery labels (wire memory_labels): string→string record, validated by the store. */
  private memoryLabelsParam(params: Record<string, unknown>): Record<string, string> | undefined {
    const raw = params["memory_labels"];
    if (raw === undefined) return undefined;
    if (!isRecord(raw)) fail("invalid_argument", "memory_labels must be an object", { subcode: "invalid_memory_labels" });
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v !== "string") {
        fail("invalid_argument", "memory_labels values must be strings", { subcode: "invalid_memory_labels" });
      }
      out[k] = v;
    }
    return out;
  }

  private async callMemoryStore<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HostError) throw err;
      fail("unavailable", `memory store failed during ${op}`, { retryable: true, subcode: "memory_store_failed" });
    }
  }

  private async callArtifactStore<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HostError) throw err;
      fail("unavailable", `artifact store failed during ${op}`, { retryable: true, subcode: "artifact_store_failed" });
    }
  }

  /** Store oversize bytes as an artifact and record the spillover event (03 §6.10.2). */
  private async spillBytes(data: Uint8Array, labels: string[], stepPath: string, source: string): Promise<ArtifactRefValue> {
    const stored = await this.callArtifactStore("spillover put", () =>
      this.artifactStore.put({
        tenant: this.tenantRef,
        data: Buffer.from(data),
        contentType: source.startsWith("model.") ? "text/plain; charset=utf-8" : "application/json",
        labels: [...labels],
        maxBytes: this.limits.max_artifact_bytes,
        nowMs: this.clock.nowMs(),
      }),
    );
    const ref: ArtifactRefValue = { $artifact: stored.artifactId, sha256: stored.sha256, bytes: stored.bytes };
    await this.appendHistory(
      "artifact.spillover.completed",
      stepPath,
      { source, artifact_id: stored.artifactId, sha256: stored.sha256, bytes: stored.bytes },
      labels,
      this.fingerprintFor("artifact.spillover", stepPath, { source, artifact_id: stored.artifactId }),
    );
    this.auditHost("artifact_spillover", { source, artifact_id: stored.artifactId, bytes: stored.bytes });
    return ref;
  }

  /**
   * Spillover (03 §6.10.2): a result payload whose canonical size exceeds
   * max_inline_payload_bytes is stored as an artifact and replaced in the
   * agent-visible result by exactly `{$artifact, sha256, bytes}`. Values
   * that are not canonical JSON are returned unchanged (callers' existing
   * handling applies); oversize-but-unstorable values fail typed.
   */
  private async spillIfOversize(value: unknown, labels: string[], stepPath: string, source: string): Promise<unknown> {
    let bytes: Buffer;
    try {
      bytes = canonicalBytes(value);
    } catch {
      return value;
    }
    if (bytes.length <= this.limits.max_inline_payload_bytes) return value;
    return this.spillBytes(bytes, labels, stepPath, source);
  }

  /** Memory values are capped at max_artifact_bytes (oversize reads still spill, §6.10.2). */
  private assertMemoryValueWithinCap(value: unknown): void {
    let bytes: number;
    try {
      bytes = canonicalBytes(value).length;
    } catch {
      return; // the store's JSON validation produces the typed invalid_argument
    }
    if (bytes > this.limits.max_artifact_bytes) {
      fail("payload_too_large", `memory value exceeds size cap of ${this.limits.max_artifact_bytes} bytes`, {
        subcode: "memory_entry_too_large",
        details: { max_bytes: this.limits.max_artifact_bytes, bytes },
      });
    }
  }

  private requireMemoryKey(params: Record<string, unknown>): string {
    const key = params["key"];
    if (typeof key !== "string" || key === "") fail("invalid_argument", "memory key must be a non-empty string", { subcode: "invalid_key" });
    return key;
  }

  private optionalStringParam(params: Record<string, unknown>, field: string): string | undefined {
    const value = params[field];
    if (value === undefined) return undefined;
    if (typeof value !== "string") fail("invalid_argument", `${field} must be a string`, { subcode: "invalid_argument" });
    return value;
  }

  private memoryExpiryParams(params: Record<string, unknown>): { ttlMs?: number; expiresAtIso?: string } {
    const out: { ttlMs?: number; expiresAtIso?: string } = {};
    const ttl = params["ttl_ms"];
    if (ttl !== undefined) {
      if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 0) {
        fail("invalid_argument", "ttl_ms must be a non-negative integer", { subcode: "invalid_ttl" });
      }
      out.ttlMs = ttl;
    }
    const exp = this.optionalStringParam(params, "expires_at");
    if (exp !== undefined) out.expiresAtIso = exp;
    return out;
  }

  /**
   * Build the effective query predicate: the pinned MemoryPredicate tree
   * when supplied, AND-combined with the simple metadata filters
   * (prefix/contains on key, label(s) equality) when also supplied.
   */
  private buildMemoryPredicate(params: Record<string, unknown>): MemoryPredicate | undefined {
    const parts: MemoryPredicate[] = [];
    if (params["predicate"] !== undefined) {
      const predicate = params["predicate"] as MemoryPredicate;
      validateMemoryPredicate(predicate);
      parts.push(predicate);
    }
    const prefix = this.optionalStringParam(params, "prefix") ?? this.optionalStringParam(params, "key_prefix");
    if (prefix !== undefined) parts.push({ op: "prefix", field: "key", value: prefix });
    const contains =
      this.optionalStringParam(params, "contains") ?? this.optionalStringParam(params, "text") ?? this.optionalStringParam(params, "contains_text");
    if (contains !== undefined) parts.push({ op: "contains", field: "key", value: contains });
    const label = this.optionalStringParam(params, "label");
    if (label !== undefined) parts.push({ op: "eq", field: "labels", value: label });
    const labelsParam = params["labels"];
    if (labelsParam !== undefined) {
      if (!Array.isArray(labelsParam)) fail("invalid_argument", "labels filter must be an array of strings", { subcode: "invalid_predicate" });
      for (const lab of labelsParam) {
        if (typeof lab !== "string") fail("invalid_argument", "labels filter must be an array of strings", { subcode: "invalid_predicate" });
        parts.push({ op: "eq", field: "labels", value: lab });
      }
    }
    if (parts.length === 0) return undefined;
    if (parts.length === 1) return parts[0] as MemoryPredicate;
    return { op: "and", args: parts };
  }

  /**
   * M-2: labels carried by `$artifact` refs found anywhere in a value,
   * resolved through the artifact store (bounded walk; unknown refs
   * contribute nothing — existence is not leaked).
   */
  private async artifactLabelsForValue(value: unknown): Promise<Set<string>> {
    const ids = new Set<string>();
    let nodes = 0;
    const visit = (v: unknown): void => {
      nodes += 1;
      if (nodes > 512) return;
      if (Array.isArray(v)) {
        for (const item of v) visit(item);
      } else if (isRecord(v)) {
        const ref = v["$artifact"];
        if (typeof ref === "string" && ref !== "" && ids.size < 16) ids.add(ref);
        for (const item of Object.values(v)) visit(item);
      }
    };
    visit(value);
    const out = new Set<string>();
    for (const id of ids) {
      const got = await this.callArtifactStore("get reference labels", () =>
        this.artifactStore.get(this.tenantRef, id, { offset: 0, length: 0 }),
      );
      if (got !== null) for (const l of got.meta.labels) out.add(l);
    }
    return out;
  }

  /** Decode an artifact.put body: base64 field, base64 chunks, string, JSON value, or an existing $artifact ref. */
  private async artifactBytesFromPutParams(params: Record<string, unknown>): Promise<{ bytes: Uint8Array; sourceLabels: string[] }> {
    const decodeBase64 = (field: string, raw: string): Buffer => {
      if (!/^[A-Za-z0-9+/=_-]+$/.test(raw)) fail("invalid_argument", `${field} must be base64`, { subcode: "invalid_encoding" });
      return Buffer.from(raw, "base64");
    };
    const b64 = params["content_base64"] ?? params["data_base64"] ?? params["data"];
    if (typeof b64 === "string") return { bytes: decodeBase64("content_base64", b64), sourceLabels: [] };
    if (b64 !== undefined && typeof b64 !== "string") fail("invalid_argument", "content_base64 must be a string", { subcode: "invalid_encoding" });
    const chunks = params["chunks"];
    if (chunks !== undefined) {
      if (!Array.isArray(chunks)) fail("invalid_argument", "chunks must be an array of base64 strings", { subcode: "invalid_encoding" });
      const buffers: Buffer[] = [];
      for (const chunk of chunks) {
        if (typeof chunk !== "string") fail("invalid_argument", "chunks must be an array of base64 strings", { subcode: "invalid_encoding" });
        buffers.push(decodeBase64("chunks", chunk));
      }
      return { bytes: Buffer.concat(buffers), sourceLabels: [] };
    }
    // M5 raw-bytes rule: {"$bytes_base64": "..."} (as content or top-level)
    // digests the DECODED raw bytes, never the envelope's canonical form.
    const envelopeB64 =
      (typeof params["$bytes_base64"] === "string" ? (params["$bytes_base64"] as string) : undefined) ??
      (isRecord(params["content"]) && typeof params["content"]["$bytes_base64"] === "string"
        ? (params["content"]["$bytes_base64"] as string)
        : undefined);
    if (envelopeB64 !== undefined) return { bytes: decodeBase64("$bytes_base64", envelopeB64), sourceLabels: [] };
    const content = params["content"];
    if (content === undefined) {
      fail("invalid_argument", "artifact.put requires content (inline value, base64 string, content_base64, or chunks)", { subcode: "missing_content" });
    }
    if (isRecord(content) && typeof content["$artifact"] === "string") {
      const artifactId = content["$artifact"];
      const refSha = content["sha256"];
      const refBytes = content["bytes"];
      if (refSha !== undefined && typeof refSha !== "string") fail("invalid_argument", "artifact reference sha256 must be a string", { subcode: "invalid_artifact_ref" });
      if (refBytes !== undefined && (typeof refBytes !== "number" || !Number.isInteger(refBytes) || refBytes < 0)) {
        fail("invalid_argument", "artifact reference bytes must be a non-negative integer", { subcode: "invalid_artifact_ref" });
      }
      const got = await this.callArtifactStore("get reference", () => this.artifactStore.get(this.tenantRef, artifactId));
      if (got === null) fail("not_found", "artifact not found", { subcode: "artifact_not_found", details: { artifact_id: artifactId } });
      if (refSha !== undefined && refSha !== got.sha256) {
        fail("invalid_argument", "artifact reference sha256 mismatch", { subcode: "artifact_ref_mismatch", details: { artifact_id: artifactId } });
      }
      if (refBytes !== undefined && refBytes !== got.bytes) {
        fail("invalid_argument", "artifact reference bytes mismatch", { subcode: "artifact_ref_mismatch", details: { artifact_id: artifactId } });
      }
      // M-2: a ref-copy inherits the source artifact's labels.
      return { bytes: got.data, sourceLabels: [...got.meta.labels] };
    }
    if (typeof content === "string") return { bytes: Buffer.from(content, "utf8"), sourceLabels: [] };
    try {
      return { bytes: canonicalBytes(content), sourceLabels: [] };
    } catch {
      fail("invalid_argument", "artifact content must be a JSON value or base64", { subcode: "invalid_content" });
    }
  }

  // ------------------------------------------------------------------ dispatch

  private async dispatch(method: string, params: Record<string, unknown>, msg: ArpMessage, labels: string[]): Promise<Record<string, unknown>> {
    const stepPath = typeof msg.meta.step_path === "string" ? msg.meta.step_path : "";
    switch (method) {
      case "history.read": {
        const after = typeof params["after_event_seq"] === "number" ? params["after_event_seq"] : -1;
        const limit = typeof params["limit"] === "number" ? Math.min(params["limit"] as number, 1000) : 100;
        const filterPath = typeof params["step_path"] === "string" ? params["step_path"] : undefined;
        // Filtering is applied before paging (store reads are unfiltered).
        const wide = await this.depsHistory.read(this.runKey, after, Number.MAX_SAFE_INTEGER);
        let events = wide.events;
        if (filterPath !== undefined) events = events.filter((e) => e.step_path === filterPath);
        const page = events.slice(0, limit);
        const last = page[page.length - 1];
        return {
          events: deepClone(page),
          ...(last !== undefined ? { next_after_event_seq: last.event_id } : {}),
          has_more: events.length > page.length,
          history_event_count: wide.historyEventCount,
        };
      }
      case "history.append": {
        const events = Array.isArray(params["events"]) ? params["events"] : [];
        if (events.length === 0) fail("invalid_argument", "history.append requires at least one event");
        // R-1 allowlist: agents may only append command.scheduled commits.
        for (const ev of events) {
          const rec = asRecord(ev);
          const kind = rec["kind"];
          if (kind !== "command.scheduled") {
            this.auditHost("history_forgery", { attempted_kind: typeof kind === "string" ? kind : "?" });
            fail("permission_denied", "agents may only append command.scheduled history events", {
              subcode: "history_forgery",
            });
          }
          // M5/A1: a forged step_path (event claims a step other than the
          // frame's own step) is a protocol-level forgery — deny + close.
          // Kind forgery keeps the session (existing M2 test (f) contract).
          const evPath = rec["step_path"];
          if (typeof evPath === "string" && evPath !== "" && evPath !== stepPath) {
            this.auditHost("history_forgery", { attempted_kind: "command.scheduled", reason: "step_path_mismatch" });
            this.closeSession();
            fail("permission_denied", "history.append event step_path does not match the frame step_path", {
              subcode: "history_forgery",
            });
          }
        }
        const drafts = events.map((ev) => {
          const rec = asRecord(ev);
          const evPath = typeof rec["step_path"] === "string" ? rec["step_path"] : stepPath;
          const payload = rec["payload"] ?? null;
          return {
            kind: "command.scheduled",
            step_path: evPath,
            payload,
            command_fingerprint: this.fingerprintFor("history.append", evPath, payload),
            labels: [...labels],
          };
        });
        const lastSeq = await this.ensureLastSeq();
        let result: Awaited<ReturnType<HistoryStore["append"]>>;
        try {
          result = await this.depsHistory.append(this.runKey, drafts, {
            expectedLastSeq: lastSeq,
            chainId: this.chainId,
            segmentSeq: this.segmentSeq,
            nowIso: this.clock.nowIso(),
          });
        } catch (err) {
          if (err instanceof Error && err.name === "HistoryConflictError") {
            fail("conflict", "history append conflicted with a concurrent append", { subcode: "history_conflict" });
          }
          throw err;
        }
        this.lastSeqCache = result.lastSeq;
        return { event_seqs: [...result.seqs] };
      }
      case "step.begin": {
        const name = typeof params["name"] === "string" ? params["name"] : "";
        if (name === "") fail("invalid_argument", "step.begin requires name");
        const parent = typeof params["parent_step_path"] === "string" ? params["parent_step_path"] : stepPath;
        const counterKey = `${parent}\\u0000${name}`;
        const counter = this.stepCounters.get(counterKey) ?? 0;
        this.stepCounters.set(counterKey, counter + 1);
        const childPath = parent === "" ? `${name}#${counter}` : `${parent}/${name}#${counter}`;
        const stepId = typeof params["step_id"] === "string" ? params["step_id"] : this.idGen();
        this.steps.set(stepId, { step_id: stepId, step_path: childPath });
        await this.appendHistory("step.begin.completed", childPath, { name }, labels, this.fingerprintFor(method, stepPath, params));
        return { step_id: stepId, step_path: childPath };
      }
      case "step.update": {
        const stepId = typeof params["step_id"] === "string" ? params["step_id"] : "";
        if (!this.steps.has(stepId)) fail("not_found", "unknown step_id");
        return {};
      }
      case "step.end": {
        const stepId = typeof params["step_id"] === "string" ? params["step_id"] : "";
        const outcome = typeof params["outcome"] === "string" ? params["outcome"] : "";
        const rec = this.steps.get(stepId);
        if (rec === undefined) fail("not_found", "unknown step_id");
        if (rec.outcome !== undefined && rec.outcome !== outcome) {
          fail("conflict", "step already ended with a different outcome", { subcode: "step_already_ended" });
        }
        rec.outcome = outcome;
        await this.appendHistory("step.end.completed", rec.step_path, { outcome }, labels, this.fingerprintFor(method, stepPath, params));
        return {};
      }
      case "tool.call":
        return this.dispatchToolCall(params, msg, labels);
      case "tool.cancel":
        // In-flight cancellation tracking is not part of the M2 skeleton.
        return { cancelled: false };
      case "model.generate":
        return this.dispatchModelGenerate(params, msg, labels);
      case "approval.request": {
        const prompt = typeof params["prompt"] === "string" ? params["prompt"] : "";
        if (prompt === "") fail("invalid_argument", "approval.request requires prompt");
        const approvalId = typeof params["approval_id"] === "string" ? params["approval_id"] : this.idGen();
        const waitId = typeof params["wait_id"] === "string" ? params["wait_id"] : this.idGen();
        const groupId = typeof params["group_id"] === "string" ? params["group_id"] : undefined;
        this.approvals.set(approvalId, {
          status: "pending",
          scopes: Array.isArray(params["scopes"]) ? (params["scopes"] as string[]) : [],
          wait_id: waitId,
        });
        this.registerWait(waitId, "approval", stepPath, groupId, { approval_id: approvalId });
        this.deriveRunStateFromPendingWaits();
        await this.appendHistory("approval.request.completed", stepPath, { approval_id: approvalId }, labels, this.fingerprintFor(method, stepPath, params));
        return { approval_id: approvalId, status: "pending", wait_id: waitId };
      }
      case "input.request": {
        const inputId = typeof params["input_id"] === "string" ? params["input_id"] : this.idGen();
        const groupId = typeof params["group_id"] === "string" ? params["group_id"] : undefined;
        this.inputs.set(inputId, { status: "pending", wait_id: inputId });
        this.registerWait(inputId, "input", stepPath, groupId, { input_id: inputId });
        this.deriveRunStateFromPendingWaits();
        await this.appendHistory("input.request.completed", stepPath, { input_id: inputId }, labels, this.fingerprintFor(method, stepPath, params));
        return { input_id: inputId, status: "pending" };
      }
      case "timer.start": {
        const delay = params["delay_ms"];
        if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0) {
          fail("invalid_argument", "timer.start requires integer delay_ms >= 0 (R-18: delay_ms is authoritative; wake_at is advisory only)");
        }
        const timerId = typeof params["timer_id"] === "string" ? params["timer_id"] : this.idGen();
        const groupId = typeof params["group_id"] === "string" ? params["group_id"] : undefined;
        const scheduledForMs = this.clock.nowMs() + (delay as number);
        const creationSeq = (this.timerCreationSeq += 1);
        // Durable registration FIRST (M3): if the store cannot persist,
        // the command fails retryably and no local-only timer is armed.
        let stored: Awaited<ReturnType<TimerStore["register"]>>;
        try {
          stored = await this.timerStore.register({
            tenantKind: this.config.tenantKind,
            tenantId: this.config.tenantId,
            runId: this.runId,
            chainId: this.chainId,
            segmentSeq: this.segmentSeq,
            timerId,
            waitId: timerId,
            stepPath,
            groupId: groupId ?? null,
            scheduledForMs,
            creationSeq,
          });
        } catch {
          fail("unavailable", "durable timer registration failed", { retryable: true, subcode: "timer_store_failed" });
        }
        const rec: TimerRec = {
          timer_id: timerId,
          scheduledForMs: Date.parse(stored.scheduledFor),
          ...(groupId !== undefined ? { group_id: groupId } : {}),
          wait_id: timerId,
          status: "pending",
          step_path: stepPath,
          creationSeq: stored.creationSeq,
          ...(params["park"] === true ? { park: true } : {}),
        };
        this.timers.set(timerId, rec);
        this.registerWait(timerId, "timer", stepPath, groupId, { timer_id: timerId });
        const scheduledFor = new Date(rec.scheduledForMs).toISOString();
        await this.appendHistory(
          "timer.start.completed",
          stepPath,
          { timer_id: timerId, delay_ms: delay, scheduled_for: scheduledFor },
          labels,
          this.fingerprintFor(method, stepPath, params),
        );
        this.deriveRunStateFromPendingWaits();
        return { timer_id: timerId, wake_at: scheduledFor, scheduled_for: scheduledFor };
      }
      case "timer.cancel": {
        const timerId = typeof params["timer_id"] === "string" ? params["timer_id"] : "";
        await this.loadPendingTimers();
        const rec = this.timers.get(timerId);
        if (rec === undefined || rec.status !== "pending") return { cancelled: false };
        try {
          await this.timerStore.cancel(this.runKey, timerId);
        } catch {
          fail("unavailable", "durable timer cancellation failed", { retryable: true, subcode: "timer_store_failed" });
        }
        rec.status = "cancelled";
        const w = this.waits.get(rec.wait_id);
        if (w !== undefined) w.status = "cancelled";
        this.deriveRunStateFromPendingWaits();
        await this.appendHistory("timer.cancel.completed", stepPath, { timer_id: timerId }, labels, this.fingerprintFor(method, stepPath, params));
        return { cancelled: true };
      }
      case "signal.wait": {
        const signalName = typeof params["signal_name"] === "string" ? params["signal_name"] : "";
        if (signalName === "") fail("invalid_argument", "signal.wait requires signal_name");
        const waitId = typeof params["wait_id"] === "string" ? params["wait_id"] : this.idGen();
        const groupId = typeof params["group_id"] === "string" ? params["group_id"] : undefined;
        // Inbox persisted in history (M3): a fresh coordinator over the
        // same store rebuilds buffered signals from signal.delivered
        // events before deciding pending vs buffered (§6.3 FIFO).
        await this.restoreBufferedSignalsFromHistory();
        const idx = this.bufferedSignals.findIndex((s) => s.signal_name === signalName);
        if (idx >= 0) {
          const buffered = this.bufferedSignals[idx] as (typeof this.bufferedSignals)[number];
          this.bufferedSignals.splice(idx, 1);
          const rec = this.registerWait(waitId, "signal", stepPath, groupId, { signal_name: signalName });
          rec.status = "resolved";
          this.deriveRunStateFromPendingWaits();
          await this.appendHistory(
            "signal.delivered.completed",
            stepPath,
            { signal_id: buffered.signal_id, signal_name: signalName, buffered_consumed: true, payload: deepClone(buffered.payload) },
            labels,
            this.fingerprintFor(method, stepPath, params),
          );
          return { wait_id: waitId, status: "resolved", signal_id: buffered.signal_id, payload: deepClone(buffered.payload) };
        }
        this.registerWait(waitId, "signal", stepPath, groupId, { signal_name: signalName });
        this.deriveRunStateFromPendingWaits();
        await this.appendHistory("signal.wait.completed", stepPath, { wait_id: waitId, signal_name: signalName }, labels, this.fingerprintFor(method, stepPath, params));
        return { wait_id: waitId, status: "pending" };
      }
      case "signal.send":
        return this.routeSignalSend(params, labels, stepPath);
      case "run.spawn_child":
        return this.dispatchSpawnChild(params, labels, stepPath);
      case "run.await": {
        const childId = typeof params["child_run_id"] === "string" ? params["child_run_id"] : "";
        const rec = this.children.get(childId);
        if (rec === undefined) fail("not_found", "unknown child run for this parent");
        if (rec.status !== "running") {
          const out: Record<string, unknown> = { child_run_id: childId, status: rec.status };
          if (rec.output !== undefined) out["outcome"] = deepClone(rec.output);
          return out;
        }
        const waitId = typeof params["wait_id"] === "string" ? params["wait_id"] : this.idGen();
        const groupId = typeof params["group_id"] === "string" ? params["group_id"] : undefined;
        this.registerWait(waitId, "run.await", stepPath, groupId, { child_run_id: childId });
        this.deriveRunStateFromPendingWaits();
        await this.appendHistory("run.await.completed", stepPath, { child_run_id: childId, wait_id: waitId }, labels, this.fingerprintFor(method, stepPath, params));
        return { child_run_id: childId, status: "pending", wait_id: waitId };
      }
      case "budget.query": {
        const snap = await this.refreshBudgetCache();
        return { budget_snapshot: deepClone(snap) };
      }
      case "budget.reserve": {
        const amount = params["amount_minor"];
        if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1) {
          fail("invalid_argument", "budget.reserve requires positive integer amount_minor");
        }
        if (typeof params["currency"] === "string" && params["currency"] !== this.currency) {
          fail("invalid_argument", "budget currency mismatch", { subcode: "currency_mismatch" });
        }
        await this.ensureLedger();
        const reservationId = this.idGen();
        const purpose = typeof params["purpose"] === "string" ? params["purpose"] : undefined;
        this.budget = await this.callBudget("reserve", () =>
          this.budgetLedger.reserve(this.runKey, {
            reservationId,
            amountMinor: amount as number,
            currency: this.currency,
            ...(purpose !== undefined ? { purpose } : {}),
            stepPath,
          }),
        );
        await this.appendHistory("budget.reserve.completed", stepPath, { reservation_id: reservationId, amount_minor: amount }, labels, this.fingerprintFor(method, stepPath, params));
        return { reservation_id: reservationId, budget_snapshot: this.budgetSnapshot() };
      }
      case "budget.release": {
        const resId = typeof params["reservation_id"] === "string" ? params["reservation_id"] : "";
        let wanted: number | undefined;
        if (params["amount_minor"] !== undefined) {
          const w = params["amount_minor"];
          if (typeof w !== "number" || !Number.isInteger(w) || w < 1) {
            fail("invalid_argument", "budget.release amount_minor must be a positive integer");
          }
          wanted = w as number;
        }
        await this.ensureLedger();
        const before = this.budget.reservations.find((r) => r.reservation_id === resId);
        this.budget = await this.callBudget("release", () => this.budgetLedger.release(this.runKey, resId, wanted));
        const amount = before !== undefined ? before.amount_minor - (this.budget.reservations.find((r) => r.reservation_id === resId)?.amount_minor ?? 0) : wanted ?? 0;
        await this.appendHistory("budget.release.completed", stepPath, { reservation_id: resId, amount_minor: amount }, labels, this.fingerprintFor(method, stepPath, params));
        return { budget_snapshot: this.budgetSnapshot() };
      }
      case "budget.split": {
        const amount = params["amount_minor"];
        const recipient =
          typeof params["recipient"] === "string"
            ? params["recipient"]
            : typeof params["child_run_id"] === "string"
              ? params["child_run_id"]
              : "";
        if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || recipient === "") {
          fail("invalid_argument", "budget.split requires amount_minor and exactly one recipient/child_run_id");
        }
        await this.ensureLedger();
        const transferId = this.idGen();
        if (typeof params["child_run_id"] === "string") {
          const split = await this.callBudget("split", () =>
            this.budgetLedger.split(
              this.runKey,
              { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId, runId: params["child_run_id"] as string },
              amount as number,
              { reservationId: transferId, stepPath },
            ),
          );
          this.budget = split.parent;
          this.splits.set(recipient, (this.splits.get(recipient) ?? 0) + (amount as number));
          await this.appendHistory("budget.split.completed", stepPath, { transfer_id: transferId, amount_minor: amount }, labels, this.fingerprintFor(method, stepPath, params));
          return { transfer_id: transferId, budget_snapshot: this.budgetSnapshot(), child_budget_snapshot: deepClone(split.child) };
        }
        this.budget = await this.callBudget("reserve", () =>
          this.budgetLedger.reserve(this.runKey, {
            reservationId: transferId,
            amountMinor: amount as number,
            currency: this.currency,
            purpose: `split:${recipient}`,
            stepPath,
          }),
        );
        this.splits.set(recipient, (this.splits.get(recipient) ?? 0) + (amount as number));
        await this.appendHistory("budget.split.completed", stepPath, { transfer_id: transferId, amount_minor: amount }, labels, this.fingerprintFor(method, stepPath, params));
        return { transfer_id: transferId, budget_snapshot: this.budgetSnapshot() };
      }
      case "wait.cancel": {
        const waitId = typeof params["wait_id"] === "string" ? params["wait_id"] : "";
        const rec = this.waits.get(waitId);
        if (rec === undefined || rec.status !== "pending") return { cancelled: false };
        await this.cancelWaitInternal(rec, false);
        await this.appendHistory("wait.cancel.completed", stepPath, { wait_id: waitId }, labels, this.fingerprintFor(method, stepPath, params));
        return { cancelled: true };
      }
      case "child.cancel": {
        const childId = typeof params["child_run_id"] === "string" ? params["child_run_id"] : "";
        const rec = this.children.get(childId);
        if (rec === undefined) fail("not_found", "child run not found for this parent");
        if (rec.status !== "running") return { cancelled: false };
        await this.completeChildInternal(childId, "cancelled", undefined, makeErrorBody("cancelled", "child cancelled by parent"));
        await this.appendHistory("child.cancel.completed", stepPath, { child_run_id: childId }, labels, this.fingerprintFor(method, stepPath, params));
        return { cancelled: true };
      }
      case "saga.register": {
        const name = typeof params["name"] === "string" ? params["name"] : "";
        const sp = typeof params["step_path"] === "string" ? params["step_path"] : stepPath;
        if (name === "") fail("invalid_argument", "saga.register requires name and step_path");
        const registrationId = this.idGen();
        this.sagas.set(registrationId, { name, step_path: sp });
        await this.appendHistory("saga.register.completed", stepPath, { registration_id: registrationId, name }, labels, this.fingerprintFor(method, stepPath, params));
        return { registration_id: registrationId };
      }
      case "patch.marker": {
        const patchId = typeof params["patch_id"] === "string" ? params["patch_id"] : "";
        if (patchId === "") fail("invalid_argument", "patch.marker requires patch_id");
        this.patchedMarkers.push(patchId);
        await this.appendHistory("patch.marker.completed", stepPath, { patch_id: patchId }, labels, this.fingerprintFor(method, stepPath, params));
        return { patch_id: patchId };
      }
      case "run.complete": {
        assertTransition(this._runState, "completing");
        this._runState = "completing";
        await this.appendHistory(
          "run.completed",
          stepPath,
          { output_summary: typeof params["output_summary"] === "string" ? params["output_summary"] : null },
          labels,
          this.fingerprintFor(method, stepPath, params),
        );
        assertTransition("completing", "completed");
        this._runState = "completed";
        this.terminated = true;
        this.sagaIncomplete = false;
        this.auditHost("run_complete");
        return {};
      }
      case "run.fail": {
        const code = typeof params["code"] === "string" ? params["code"] : "";
        if (!RUN_FAIL_CODES.includes(code)) {
          fail("invalid_argument", `run.fail code ${code} is outside the closed set; host records internal`);
        }
        const message = typeof params["message"] === "string" ? params["message"] : "";
        if (message === "") fail("invalid_argument", "run.fail requires message");
        assertTransition(this._runState, "failed");
        await this.appendHistory("run.failed", stepPath, { code, message }, labels, this.fingerprintFor(method, stepPath, params));
        this._runState = "failed";
        this.terminated = true;
        if (code === "cancelled") this.sagaIncomplete = false;
        this.auditHost("run_fail", { code });
        return {};
      }
      case "run.continue_as_new":
        return this.dispatchContinueAsNew(params, labels, stepPath);
      case "memory.get": {
        const scope = this.deriveMemoryScope(params);
        const key = this.requireMemoryKey(params);
        const got = await this.callMemoryStore("get", () => this.memoryStore.get(scope, key, { nowMs: this.clock.nowMs() }));
        if (got.status === "expired") {
          // S-058: expiry is auditable — record it (key/namespace only, no value) before answering.
          await this.appendHistory("memory.expired", stepPath, { key, namespace: scope.namespace }, labels, this.fingerprintFor(method, stepPath, { key, namespace: scope.namespace }));
          this.auditHost("memory_expired", { key, namespace: scope.namespace });
          fail("not_found", "memory entry not found", { subcode: "memory_not_found", details: { key, namespace: scope.namespace } });
        }
        if (got.status === "not_found") {
          fail("not_found", "memory entry not found", { subcode: "memory_not_found", details: { key, namespace: scope.namespace } });
        }
        const entry = got.entry;
        this.recordLineage(entry.value, entry.labels);
        const visibleValue = await this.spillIfOversize(entry.value, entry.labels, stepPath, "memory.get");
        await this.appendHistory("memory.get.completed", stepPath, { key, namespace: scope.namespace, version: entry.version, labels: [...entry.labels] }, labels, this.fingerprintFor(method, stepPath, params));
        const out: Record<string, unknown> = {
          key,
          value: visibleValue,
          version: entry.version,
          labels: [...entry.labels],
          namespace: scope.namespace,
          expires_at: entry.expiresAt,
        };
        if (visibleValue !== entry.value) out["value_artifact"] = visibleValue;
        return out;
      }
      case "memory.put": {
        const scope = this.deriveMemoryScope(params);
        const key = this.requireMemoryKey(params);
        if (!("value" in params)) fail("invalid_argument", "memory.put requires value");
        this.assertMemoryValueWithinCap(params["value"]);
        const writeLabels = this.unionWriteLabels(params, labels);
        const memoryLabels = this.memoryLabelsParam(params);
        const expectedVersion = this.optionalStringParam(params, "expected_version");
        let createOnly = false;
        if (params["create_only"] !== undefined) {
          if (typeof params["create_only"] !== "boolean") fail("invalid_argument", "create_only must be a boolean");
          createOnly = params["create_only"];
        }
        const expiry = this.memoryExpiryParams(params);
        const entry = await this.callMemoryStore("put", () =>
          this.memoryStore.put({
            scope,
            key,
            value: params["value"],
            labels: writeLabels,
            ...(memoryLabels !== undefined ? { memoryLabels } : {}),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            ...(createOnly ? { createOnly: true } : {}),
            ...expiry,
            nowMs: this.clock.nowMs(),
          }),
        );
        await this.appendHistory("memory.put.completed", stepPath, { key, namespace: scope.namespace, version: entry.version, labels: [...entry.labels], expires_at: entry.expiresAt }, labels, this.fingerprintFor(method, stepPath, params));
        return { key, version: entry.version, namespace: scope.namespace };
      }
      case "memory.cas": {
        const scope = this.deriveMemoryScope(params);
        const key = this.requireMemoryKey(params);
        if (!("value" in params)) fail("invalid_argument", "memory.cas requires value");
        this.assertMemoryValueWithinCap(params["value"]);
        const expectedVersion = params["expected_version"];
        if (typeof expectedVersion !== "string" || expectedVersion === "") {
          fail("invalid_argument", "memory.cas requires expected_version", { subcode: "missing_expected_version" });
        }
        const writeLabels = this.unionWriteLabels(params, labels);
        const memoryLabels = this.memoryLabelsParam(params);
        const expiry = this.memoryExpiryParams(params);
        const entry = await this.callMemoryStore("cas", () =>
          this.memoryStore.cas({
            scope,
            key,
            expectedVersion,
            value: params["value"],
            labels: writeLabels,
            ...(memoryLabels !== undefined ? { memoryLabels } : {}),
            ...expiry,
            nowMs: this.clock.nowMs(),
          }),
        );
        await this.appendHistory("memory.cas.completed", stepPath, { key, namespace: scope.namespace, version: entry.version, labels: [...entry.labels], expires_at: entry.expiresAt }, labels, this.fingerprintFor(method, stepPath, params));
        return { key, version: entry.version, namespace: scope.namespace };
      }
      case "memory.delete": {
        const scope = this.deriveMemoryScope(params);
        const key = this.requireMemoryKey(params);
        const expectedVersion = this.optionalStringParam(params, "expected_version");
        const deleted = await this.callMemoryStore("delete", () =>
          this.memoryStore.delete(scope, key, {
            nowMs: this.clock.nowMs(),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          }),
        );
        await this.appendHistory("memory.delete.completed", stepPath, { key, namespace: scope.namespace, deleted }, labels, this.fingerprintFor(method, stepPath, params));
        this.auditHost("memory_delete", { key, namespace: scope.namespace, deleted });
        return { deleted };
      }
      case "memory.list": {
        const scope = this.deriveMemoryScope(params);
        const prefix = this.optionalStringParam(params, "prefix");
        const cursor = this.optionalStringParam(params, "cursor");
        const limitRaw = params["limit"];
        if (limitRaw !== undefined && typeof limitRaw !== "number") fail("invalid_argument", "limit must be an integer");
        const listed = await this.callMemoryStore("list", () =>
          this.memoryStore.list(scope, {
            ...(prefix !== undefined ? { prefix } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
            nowMs: this.clock.nowMs(),
          }),
        );
        await this.appendHistory("memory.list.completed", stepPath, { namespace: scope.namespace, count: listed.items.length, keys: listed.items.map((i) => i.key) }, labels, this.fingerprintFor(method, stepPath, params));
        const out: Record<string, unknown> = {
          items: listed.items.map((i) => ({
            key: i.key,
            version: i.version,
            labels: [...i.labels],
            namespace: i.namespace,
            expires_at: i.expiresAt,
          })),
        };
        if (listed.nextCursor !== undefined) out["next_cursor"] = listed.nextCursor;
        return out;
      }
      case "memory.query": {
        const scope = this.deriveMemoryScope(params);
        const predicate = this.buildMemoryPredicate(params);
        const cursor = this.optionalStringParam(params, "cursor");
        const limitRaw = params["limit"];
        if (limitRaw !== undefined && typeof limitRaw !== "number") fail("invalid_argument", "limit must be an integer");
        const queried = await this.callMemoryStore("query", () =>
          this.memoryStore.query(scope, {
            ...(predicate !== undefined ? { predicate } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
            nowMs: this.clock.nowMs(),
          }),
        );
        const items: Array<Record<string, unknown>> = [];
        for (const entry of queried.items) {
          this.recordLineage(entry.value, entry.labels);
          const visibleValue = await this.spillIfOversize(entry.value, entry.labels, stepPath, "memory.query");
          items.push({
            key: entry.key,
            value: visibleValue,
            version: entry.version,
            labels: [...entry.labels],
            namespace: entry.namespace,
            expires_at: entry.expiresAt,
          });
        }
        // Deterministic snapshot recorded for replay (S-056): result keys+labels in order, never values.
        await this.appendHistory(
          "memory.query.completed",
          stepPath,
          {
            namespace: scope.namespace,
            count: queried.items.length,
            results: queried.items.map((e) => ({ key: e.key, labels: [...e.labels], version: e.version })),
          },
          labels,
          this.fingerprintFor(method, stepPath, params),
        );
        const out: Record<string, unknown> = { items };
        if (queried.nextCursor !== undefined) out["next_cursor"] = queried.nextCursor;
        return out;
      }
      case "memory.export": {
        // Default export scope is the user namespace for (agent, user), tenant-checked by derivation.
        const scope = this.deriveMemoryScope(params, "user");
        const format = this.optionalStringParam(params, "format");
        if (format !== undefined && format !== "json" && format !== "json-lines") {
          fail("invalid_argument", `unsupported memory export format: ${format}`, { subcode: "unsupported_export_format" });
        }
        const allEntries: Awaited<ReturnType<MemoryStore["query"]>>["items"] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await this.callMemoryStore("export query", () =>
            this.memoryStore.query(scope, {
              limit: 1000,
              ...(cursor !== undefined ? { cursor } : {}),
              nowMs: this.clock.nowMs(),
            }),
          );
          allEntries.push(...page.items);
          if (page.nextCursor === undefined) break;
          cursor = page.nextCursor;
        }
        // S-059: secret-labelled entries are excluded; granted secret values are redacted.
        const live = allEntries.filter((e) => !e.labels.includes("secret"));
        const bundle = live.map((e) => ({
          key: e.key,
          value: this.redactSecretValues(deepClone(e.value)),
          version: e.version,
          labels: [...e.labels],
          namespace: e.namespace,
          expires_at: e.expiresAt,
        }));
        const bundleSha = sha256Hex(canonicalBytes(bundle));
        const exportId = this.idGen();
        // M-2: exported values enter agent-visible lineage under their own
        // labels, and any spillover artifact carries the joined entry
        // labels (not just the frame's claimed labels).
        for (const b of bundle) this.recordLineage(b.value, b.labels);
        const exportLabels = [...this.joinLabels(new Set([...labels, ...bundle.flatMap((b) => b.labels)]))];
        const visibleBundle = await this.spillIfOversize(bundle, exportLabels, stepPath, "memory.export");
        await this.appendHistory(
          "memory.export.completed",
          stepPath,
          { export_id: exportId, namespace: scope.namespace, count: bundle.length, keys: bundle.map((b) => b.key), sha256: bundleSha },
          labels,
          this.fingerprintFor(method, stepPath, params),
        );
        this.auditHost("memory_export", { export_id: exportId, namespace: scope.namespace, count: bundle.length });
        const out: Record<string, unknown> = {
          export_id: exportId,
          format: "json",
          namespace: scope.namespace,
          count: bundle.length,
          entries: visibleBundle,
          sha256: bundleSha,
        };
        if (visibleBundle !== bundle) out["artifact"] = visibleBundle;
        return out;
      }
      case "artifact.put": {
        if (params["stream"] === true && params["content"] === undefined && params["chunks"] === undefined && params["content_base64"] === undefined) {
          fail("unsupported", "streaming artifact.put (stream quartet) is not implemented in M4; send content inline, content_base64, or base64 chunks", {
            subcode: "streaming_not_in_m4",
          });
        }
        const { bytes: data, sourceLabels } = await this.artifactBytesFromPutParams(params);
        const writeLabels = [...this.joinLabels(new Set([...this.unionWriteLabels(params, labels), ...sourceLabels]))];
        const expectedSha = this.optionalStringParam(params, "sha256") ?? this.optionalStringParam(params, "expected_sha256");
        const contentType = this.optionalStringParam(params, "media_type") ?? this.optionalStringParam(params, "content_type");
        const artifactId = this.optionalStringParam(params, "artifact_id");
        const stored = await this.callArtifactStore("put", () =>
          this.artifactStore.put({
            tenant: this.tenantRef,
            data,
            ...(contentType !== undefined ? { contentType } : {}),
            labels: writeLabels,
            ...(expectedSha !== undefined ? { expectedSha256: expectedSha } : {}),
            ...(artifactId !== undefined ? { artifactId } : {}),
            maxBytes: this.limits.max_artifact_bytes,
            nowMs: this.clock.nowMs(),
          }),
        );
        const mediaType = stored.contentType ?? "application/octet-stream";
        await this.appendHistory("artifact.put.completed", stepPath, { artifact_id: stored.artifactId, sha256: stored.sha256, bytes: stored.bytes, deduplicated: stored.deduplicated }, labels, this.fingerprintFor(method, stepPath, { artifact_id: stored.artifactId, sha256: stored.sha256, bytes: stored.bytes }));
        this.auditHost("artifact_put", { artifact_id: stored.artifactId, bytes: stored.bytes, deduplicated: stored.deduplicated });
        return {
          artifact_id: stored.artifactId,
          sha256: stored.sha256,
          bytes: stored.bytes,
          media_type: mediaType,
          content_type: mediaType,
          content_type_trusted: false,
          labels: [...stored.labels],
          deduplicated: stored.deduplicated,
        };
      }
      case "artifact.get": {
        const artifactId = params["artifact_id"];
        if (typeof artifactId !== "string" || artifactId === "") fail("invalid_argument", "artifact.get requires artifact_id");
        const rangeRec = isRecord(params["range"]) ? params["range"] : {};
        const offsetRaw = params["offset"] ?? params["byte_offset"] ?? rangeRec["offset"];
        const lengthRaw = params["length"] ?? params["byte_length"] ?? rangeRec["length"];
        if (offsetRaw !== undefined && typeof offsetRaw !== "number") fail("invalid_argument", "artifact offset must be an integer", { subcode: "invalid_range" });
        if (lengthRaw !== undefined && typeof lengthRaw !== "number") fail("invalid_argument", "artifact length must be an integer", { subcode: "invalid_range" });
        const got = await this.callArtifactStore("get", () =>
          this.artifactStore.get(this.tenantRef, artifactId, {
            ...(offsetRaw !== undefined ? { offset: offsetRaw } : {}),
            ...(lengthRaw !== undefined ? { length: lengthRaw } : {}),
          }),
        );
        if (got === null) fail("not_found", "artifact not found", { subcode: "artifact_not_found", details: { artifact_id: artifactId } });
        // M-2: base64 content is invisible to the string canary scrubber,
        // so check the decoded bytes here: registered host canaries deny
        // the read; other labelled content enters lineage under its labels.
        const decodedText = Buffer.from(got.data).toString("utf8");
        for (const c of this.canaryValues) {
          if (c.length > 0 && decodedText.includes(c)) {
            this.auditHost("taint_violation", { method: "artifact.get", reason: "canary_in_artifact" });
            fail("taint_violation", "artifact content contains a registered secret canary", {
              subcode: "canary_in_artifact",
              details: { artifact_id: artifactId },
            });
          }
        }
        this.recordLineage(decodedText, got.meta.labels);
        await this.appendHistory("artifact.get.completed", stepPath, { artifact_id: artifactId, offset: got.offset, length: got.length, sha256: got.sha256, bytes: got.bytes }, labels, this.fingerprintFor(method, stepPath, { artifact_id: artifactId, offset: got.offset, length: got.length }));
        const mediaType = got.meta.contentType ?? "application/octet-stream";
        const contentBase64 = Buffer.from(got.data).toString("base64");
        return {
          artifact_id: artifactId,
          content: contentBase64,
          content_base64: contentBase64,
          sha256: got.sha256,
          bytes: got.bytes,
          total_bytes: got.bytes,
          media_type: mediaType,
          content_type: mediaType,
          content_type_trusted: false,
          labels: [...got.meta.labels],
          offset: got.offset,
          length: got.length,
        };
      }
      case "artifact.list": {
        const prefix = this.optionalStringParam(params, "prefix");
        const cursor = this.optionalStringParam(params, "cursor");
        const limitRaw = params["limit"];
        if (limitRaw !== undefined && typeof limitRaw !== "number") fail("invalid_argument", "limit must be an integer");
        const listed = await this.callArtifactStore("list", () =>
          this.artifactStore.list(this.tenantRef, {
            ...(prefix !== undefined ? { prefix } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
          }),
        );
        await this.appendHistory("artifact.list.completed", stepPath, { count: listed.items.length, artifact_ids: listed.items.map((i) => i.artifactId) }, labels, this.fingerprintFor(method, stepPath, params));
        const out: Record<string, unknown> = {
          items: listed.items.map((i) => ({
            artifact_id: i.artifactId,
            sha256: i.sha256,
            bytes: i.sizeBytes,
            media_type: i.contentType ?? "application/octet-stream",
            content_type: i.contentType ?? "application/octet-stream",
            content_type_trusted: false,
            labels: [...i.labels],
            created_at: i.createdAt,
          })),
        };
        if (listed.nextCursor !== undefined) out["next_cursor"] = listed.nextCursor;
        return out;
      }
      case "artifact.delete": {
        const artifactId = params["artifact_id"];
        if (typeof artifactId !== "string" || artifactId === "") fail("invalid_argument", "artifact.delete requires artifact_id");
        const deleted = await this.callArtifactStore("delete", () => this.artifactStore.delete(this.tenantRef, artifactId));
        await this.appendHistory("artifact.delete.completed", stepPath, { artifact_id: artifactId, deleted }, labels, this.fingerprintFor(method, stepPath, { artifact_id: artifactId }));
        this.auditHost("artifact_delete", { artifact_id: artifactId, deleted });
        return { deleted };
      }
      case "agent.call":
        return this.dispatchAgentCall(params, labels, stepPath);
      case "trigger.register": {
        const rec = this.buildTriggerRecord(params);
        const plaintextToken = rec.webhookToken;
        const stored = await this.callTriggerStore("register", () => this.triggerStore.put(rec));
        await this.appendHistory("trigger.register.completed", stepPath, { trigger_id: stored.triggerId, kind: stored.kind }, labels, this.fingerprintFor(method, stepPath, params));
        const out: Record<string, unknown> = { trigger_id: stored.triggerId, kind: stored.kind };
        // Plaintext token is returned ONCE here (stores keep only its hash).
        if (plaintextToken !== undefined) out["webhook_token"] = plaintextToken;
        if (stored.path !== undefined) out["path"] = stored.path;
        return out;
      }
      case "trigger.unregister": {
        const triggerId = typeof params["trigger_id"] === "string" ? params["trigger_id"] : "";
        if (triggerId === "") fail("invalid_argument", "trigger.unregister requires trigger_id");
        const deleted = await this.callTriggerStore("unregister", () => this.triggerStore.delete(this.tenantRef, triggerId));
        await this.appendHistory("trigger.unregister.completed", stepPath, { trigger_id: triggerId, deleted }, labels, this.fingerprintFor(method, stepPath, params));
        return { deleted };
      }
      default:
        fail("unsupported", `method not implemented in the M2 runtime-host skeleton: ${method}`, {
          subcode: "not_in_m2_skeleton",
        });
    }
  }

  // ------------------------------------------------------------------ tools/models

  private deriveRisk(scope: string, _params: Record<string, unknown>): KernelRisk {
    // H-2: agent-claimed params.risk is NEVER trusted — risk derives from
    // the (host-validated) scope only; the kernel re-derives independently.
    void _params;
    if (scope.endsWith(".send") || scope.endsWith(".run") || scope.endsWith(".act")) return "high";
    if (scope.endsWith(".read")) return "low";
    return "medium";
  }

  /**
   * Taint gate for tool.call (M5, 06 §5.4 / ADR-0015): arg labels are the
   * host-side join of agent-claimed labels and lineage labels (H-1:
   * exact + containment + base64/hex-encoded fingerprint matches). Secret-labelled values may reach a tool only through
   * $secret_ref credential slots. Tainted/pii args into a high-risk or
   * host-declared mutating tool follow config.taintPolicy (default
   * approval): the request parks in waiting_input with NO gateway call
   * until the host resolves the approval (approved -> proceed in the same
   * request; denied -> approval_denied). Every decision is recorded in
   * history (labels + hashes only, never values).
   */
  private async enforceToolTaintGate(args: {
    toolId: string;
    params: Record<string, unknown>;
    labels: string[];
    stepPath: string;
    scope: string;
    substitutedArgs: unknown;
  }): Promise<void> {
    const toolConfig = this.config.tools?.[args.toolId] ?? {};
    const claimed = new Set<string>([...args.labels]);
    const pLabels = args.params["labels"];
    if (Array.isArray(pLabels)) for (const l of pLabels) if (typeof l === "string") claimed.add(l);
    const lineage = this.lineageLabelsFor(args.params["args"] ?? null);
    // M-2: $artifact refs in args carry their stored labels into the gate.
    const artifactLabels = await this.artifactLabelsForValue(args.params["args"] ?? null);
    const joined = this.joinLabels(new Set([...claimed, ...lineage, ...artifactLabels]));
    const secretRefPresent = this.hasSecretRef(args.params["args"] ?? null);
    if (secretRefPresent) joined.add("secret");
    const labelList = [...joined].sort();
    if (joined.has("secret")) {
      if (toolConfig.allowsSecret !== true || !secretRefPresent) {
        this.auditHost("taint_violation", { method: "tool.call", tool_id: args.toolId, reason: "secret_to_tool" });
        await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, decision: "denied", reason: "secret_to_tool" }, [...joined]).catch(() => undefined);
        fail("taint_violation", "secret-labelled content must reach tools only via $secret_ref credential slots", {
          subcode: "secret_to_tool",
          details: { tool_id: args.toolId, labels: labelList },
        });
      }
      return;
    }
    const taintedish = joined.has("tainted") || joined.has("pii");
    if (!taintedish) return;
    const mutating = toolConfig.mutating === true;
    // H-2: no host tool config → fail-closed high risk (approval gate),
    // never fall back to agent-influenced scope heuristics for the gate.
    const gateRisk: KernelRisk =
      toolConfig.risk ?? (mutating || this.config.tools?.[args.toolId] === undefined ? "high" : this.deriveRisk(args.scope, {}));
    if (gateRisk !== "high" && !mutating) {
      await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, risk: gateRisk, decision: "allowed_low_risk" }, [...joined]);
      return;
    }
    const policy = this.config.taintPolicy?.highRiskTainted ?? "approval";
    if (policy === "allow") {
      await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, risk: gateRisk, decision: "allowed_by_policy" }, [...joined]);
      return;
    }
    if (policy === "deny") {
      this.auditHost("taint_violation", { method: "tool.call", tool_id: args.toolId, reason: "tainted_high_risk" });
      await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, risk: gateRisk, decision: "denied" }, [...joined]);
      fail("taint_violation", "tainted content must not drive this high-risk/mutating tool", {
        subcode: "tainted_high_risk",
        details: { tool_id: args.toolId, labels: labelList, risk: gateRisk },
      });
    }
    // approval: approve-bound to canonical substituted args (ADR-0015).
    const argsHash = sha256Hex(canonicalBytes({ tool: args.toolId, args: args.substitutedArgs, step_path: args.stepPath }));
    const approvalId = this.idGen();
    const waitId = this.idGen();
    this.approvals.set(approvalId, { status: "pending", scopes: [], wait_id: waitId });
    this.registerWait(waitId, "approval", args.stepPath, undefined, { approval_id: approvalId });
    this.deriveRunStateFromPendingWaits();
    await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, risk: gateRisk, decision: "approval_requested", approval_id: approvalId, args_sha256: argsHash }, [...joined]);
    this.auditHost("taint_gate_approval_requested", { tool_id: args.toolId, approval_id: approvalId, labels: labelList });
    const approved = await new Promise<boolean>((resolve) => {
      this.pendingTaintApprovals.set(approvalId, { resolve, toolId: args.toolId, stepPath: args.stepPath, argsHash });
    });
    this.pendingTaintApprovals.delete(approvalId);
    if (!approved) {
      await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, decision: "denied", approval_id: approvalId }, [...joined]);
      fail("permission_denied", "taint approval was denied", { subcode: "approval_denied", details: { approval_id: approvalId } });
    }
    const recheck = sha256Hex(canonicalBytes({ tool: args.toolId, args: args.substitutedArgs, step_path: args.stepPath }));
    if (recheck !== argsHash) {
      await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, decision: "approval_mismatch", approval_id: approvalId }, [...joined]);
      fail("permission_denied", "tool args changed after approval", { subcode: "approval_mismatch", details: { approval_id: approvalId } });
    }
    await this.appendHistory("taint_gate.completed", args.stepPath, { tool_id: args.toolId, labels: labelList, risk: gateRisk, decision: "approval_granted", approval_id: approvalId, args_sha256: argsHash }, [...joined]);
  }

  /**
   * Taint gate for model.generate (M5, ADR-0015): secret labels in the
   * model input (lineage-derived or $secret_ref) always violate; pii/
   * tainted inputs require a manifest-declared data practice
   * (config.manifestDataPractices non-empty) unless modelAllowsTainted.
   * Returns the joined input label set (outputs inherit it).
   */
  private async enforceModelTaintGate(params: Record<string, unknown>, labels: string[], stepPath: string): Promise<Set<string>> {
    const claimed = new Set<string>([...labels]);
    const pLabels = params["labels"];
    if (Array.isArray(pLabels)) for (const l of pLabels) if (typeof l === "string") claimed.add(l);
    const lineage = this.lineageLabelsFor(params["messages"] ?? params["prompt"] ?? null);
    // M-2: $artifact refs anywhere in the request carry stored labels.
    const artifactLabels = await this.artifactLabelsForValue(params);
    const joined = this.joinLabels(new Set([...claimed, ...lineage, ...artifactLabels]));
    const secretRefPresent = this.hasSecretRef(params["messages"] ?? null) || this.hasSecretRef(params["prompt"] ?? null);
    if (secretRefPresent) joined.add("secret");
    const labelList = [...joined].sort();
    if (joined.has("secret")) {
      const lineageSecret = lineage.has("secret") || secretRefPresent;
      if (lineageSecret || this.config.modelAllowsSecret !== true) {
        this.auditHost("taint_violation", { method: "model.generate", reason: "secret_to_model" });
        await this.appendHistory("taint_gate.completed", stepPath, { method: "model.generate", labels: labelList, decision: "denied", reason: "secret_to_model" }, [...joined]).catch(() => undefined);
        fail("taint_violation", "secret-labelled content must not enter model context", {
          subcode: "secret_to_model",
          details: { labels: labelList },
        });
      }
    }
    if (joined.has("pii") || joined.has("tainted")) {
      const declared = (this.config.manifestDataPractices ?? []).length > 0;
      if (!declared && this.config.modelAllowsTainted !== true) {
        this.auditHost("taint_violation", { method: "model.generate", reason: "undeclared_data_practice" });
        await this.appendHistory("taint_gate.completed", stepPath, { method: "model.generate", labels: labelList, decision: "denied", reason: "undeclared_data_practice" }, [...joined]).catch(() => undefined);
        fail("taint_violation", "pii/tainted model inputs require a manifest-declared data practice", {
          subcode: "undeclared_data_practice",
          details: { labels: labelList },
        });
      }
      await this.appendHistory("taint_gate.completed", stepPath, { method: "model.generate", labels: labelList, decision: "allowed_declared_practice" }, [...joined]);
    }
    return joined;
  }

  private async dispatchToolCall(params: Record<string, unknown>, msg: ArpMessage, labels: string[]): Promise<Record<string, unknown>> {
    const toolId = typeof params["tool_id"] === "string" ? params["tool_id"] : "";
    if (toolId === "") fail("invalid_argument", "tool.call requires tool_id");
    if (params["stream"] === true) {
      fail("unsupported", "streaming tool.call is not implemented in the M2 skeleton", { subcode: "not_in_m2_skeleton" });
    }
    const stepPath = typeof msg.meta.step_path === "string" ? msg.meta.step_path : "";
    // Slot validation + server-side substitution before any effect.
    const substitutedArgs = this.substituteSecretRefs(toolId, params["args"] ?? null);
    const toolConfig = this.config.tools?.[toolId] ?? {};
    await this.assertAffordableAsync(toolConfig.costMinor ?? 0, params);
    const scope = typeof params["scope"] === "string" ? params["scope"] : `tools:${toolId}`;
    const decision = await this.evaluateKernel({
      tenant: { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId },
      runId: this.runId,
      attempt: this.attempt,
      stepPath,
      scope,
      resourcePattern: typeof params["resource_pattern"] === "string" ? params["resource_pattern"] : toolId,
      risk: this.deriveRisk(scope, params),
      untrustedText: JSON.stringify(params["args"] ?? null).slice(0, 4000),
      toolId,
    });
    this.assertKernelAllows(decision, "tool.call");
    await this.enforceToolTaintGate({ toolId, params, labels, stepPath, scope, substitutedArgs });
    let gatewayResult: Awaited<ReturnType<ToolGateway["call"]>>;
    try {
      gatewayResult = await this.toolGateway.call({
        tenant: { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId },
        runId: this.runId,
        attempt: this.attempt,
        stepPath,
        toolId,
        args: substitutedArgs,
        idempotencyKey: typeof msg.meta.idempotency_key === "string" ? msg.meta.idempotency_key : null,
        ...(typeof params["reservation_id"] === "string" ? { reservationId: params["reservation_id"] } : {}),
        scope,
        resourcePattern: typeof params["resource_pattern"] === "string" ? params["resource_pattern"] : toolId,
        risk: this.deriveRisk(scope, params),
        labels: [...labels],
      });
    } catch (err) {
      if (err instanceof ToolGatewayError) {
        fail(err.code, err.message, {
          retryable: err.retryable,
          ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
          ...(err.details !== undefined ? { details: err.details } : {}),
        });
      }
      fail("unavailable", "tool gateway failed", { retryable: true, subcode: "tool_gateway_failed" });
    }
    const actualCost = gatewayResult.costMinor ?? toolConfig.costMinor ?? 0;
    try {
      await this.chargeCostAsync(actualCost, params);
    } catch (err) {
      // Effect already happened; record the failure honestly, never hide it.
      await this.appendHistory("tool.call.failed", stepPath, { tool_id: toolId }, labels, this.fingerprintFor("tool.call", stepPath, params)).catch(() => undefined);
      throw err;
    }
    this.auditHost("tool_call", { tool_id: toolId });
    const resultLabels = [...(gatewayResult.labels ?? labels)];
    this.recordLineage(gatewayResult.result, resultLabels);
    const redactedResult = this.redactSecretValues(deepClone(gatewayResult.result));
    // Spillover (03 §6.10.2): oversize results are stored as artifacts and
    // the agent-visible result becomes exactly {$artifact, sha256, bytes}.
    let visibleResult: unknown;
    try {
      visibleResult = await this.spillIfOversize(redactedResult, resultLabels, stepPath, "tool.call");
    } catch (err) {
      await this.appendHistory("tool.call.failed", stepPath, { tool_id: toolId }, labels, this.fingerprintFor("tool.call", stepPath, params)).catch(() => undefined);
      throw err;
    }
    // R-1: completion + dedupe terminality land before the ack is returned.
    const completedPayload: Record<string, unknown> = { tool_id: toolId };
    if (visibleResult !== redactedResult && isRecord(visibleResult) && typeof visibleResult["$artifact"] === "string") {
      completedPayload["spilled"] = true;
      completedPayload["artifact_id"] = visibleResult["$artifact"];
      completedPayload["sha256"] = visibleResult["sha256"];
      completedPayload["bytes"] = visibleResult["bytes"];
    }
    await this.appendHistory("tool.call.completed", stepPath, completedPayload, labels, this.fingerprintFor("tool.call", stepPath, params));
    return {
      result: visibleResult,
      labels: resultLabels,
    };
  }

  private async dispatchModelGenerate(params: Record<string, unknown>, msg: ArpMessage, labels: string[]): Promise<Record<string, unknown>> {
    if (params["stream"] === true) {
      fail("unsupported", "streaming model.generate is not implemented in the M2 skeleton", { subcode: "not_in_m2_skeleton" });
    }
    const hasPrompt = typeof params["prompt"] === "string" && params["prompt"] !== "";
    const hasMessages = Array.isArray(params["messages"]) && (params["messages"] as unknown[]).length > 0;
    if (!hasPrompt && !hasMessages) {
      fail("invalid_argument", "model.generate requires messages or prompt");
    }
    const stepPath = typeof msg.meta.step_path === "string" ? msg.meta.step_path : "";
    const inputLabels = await this.enforceModelTaintGate(params, labels, stepPath);
    const modelAlias = typeof params["model"] === "string" ? params["model"] : "model";
    const decision = await this.evaluateKernel({
      tenant: { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId },
      runId: this.runId,
      attempt: this.attempt,
      stepPath,
      scope: "model.generate",
      resourcePattern: modelAlias,
      risk: this.deriveRisk("model.generate", params),
      untrustedText: JSON.stringify(params["messages"] ?? params["prompt"] ?? null).slice(0, 4000),
    });
    this.assertKernelAllows(decision, "model.generate");
    let generated: Awaited<ReturnType<ModelGateway["generate"]>>;
    try {
      generated = await this.modelGateway.generate({
        tenant: { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId },
        runId: this.runId,
        attempt: this.attempt,
        stepPath,
        ...(typeof params["model"] === "string" ? { model: params["model"] } : {}),
        ...(params["messages"] !== undefined ? { messages: deepClone(params["messages"]) } : {}),
        ...(typeof params["prompt"] === "string" ? { prompt: params["prompt"] } : {}),
        ...(typeof params["max_output_tokens"] === "number" ? { maxOutputTokens: params["max_output_tokens"] } : {}),
        idempotencyKey: typeof msg.meta.idempotency_key === "string" ? msg.meta.idempotency_key : null,
        ...(typeof params["reservation_id"] === "string" ? { reservationId: params["reservation_id"] } : {}),
        labels: [...labels],
      });
    } catch (err) {
      if (err instanceof ModelGatewayError) {
        fail(err.code, err.message, {
          retryable: err.retryable,
          ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
        });
      }
      fail("model_failed", "model gateway failed", { retryable: true, subcode: "model_gateway_failed" });
    }
    const cost = generated.costMinor ?? 0;
    try {
      await this.chargeCostAsync(cost, params);
    } catch (err) {
      await this.appendHistory("model.generate.failed", stepPath, {}, labels, this.fingerprintFor("model.generate", stepPath, params)).catch(() => undefined);
      throw err;
    }
    this.auditHost("model_call", { method: "model.generate" });
    const visibleContentRaw = this.redactSecretValues(generated.content);
    const visibleContent: string = typeof visibleContentRaw === "string" ? visibleContentRaw : String(visibleContentRaw ?? "");
    this.recordLineage(visibleContent, [...this.joinLabels(new Set([...inputLabels, ...(generated.labels ?? [])]))]);
    // Spillover (03 §6.10.2): oversize model output is stored (raw text bytes)
    // and `content` becomes the {$artifact, sha256, bytes} reference.
    let contentValue: unknown = visibleContent;
    try {
      if (canonicalBytes(visibleContent).length > this.limits.max_inline_payload_bytes) {
        contentValue = await this.spillBytes(Buffer.from(visibleContent, "utf8"), labels, stepPath, "model.generate");
      }
    } catch (err) {
      await this.appendHistory("model.generate.failed", stepPath, {}, labels, this.fingerprintFor("model.generate", stepPath, params)).catch(() => undefined);
      throw err;
    }
    await this.appendHistory("model.generate.completed", stepPath, {}, labels, this.fingerprintFor("model.generate", stepPath, params));
    const result: Record<string, unknown> = {
      content: contentValue,
      finish_reason: "stop",
    };
    if (contentValue !== visibleContent) result["content_artifact"] = contentValue;
    if (generated.usage !== undefined) result["usage"] = deepClone(generated.usage);
    if (generated.modelRef !== undefined) result["model_ref"] = generated.modelRef;
    if (generated.providerKind !== undefined) result["provider_kind"] = generated.providerKind;
    return result;
  }

  // ------------------------------------------------------------------ waits/races/timers

  private registerWait(
    waitId: string,
    kind: string,
    stepPath: string,
    groupId: string | undefined,
    extra: { approval_id?: string; input_id?: string; signal_name?: string; child_run_id?: string; timer_id?: string },
  ): WaitRec {
    const rec: WaitRec = {
      wait_id: waitId,
      kind,
      status: "pending",
      step_path: stepPath,
      sinceMs: this.clock.nowMs(),
      ...(groupId !== undefined ? { group_id: groupId } : {}),
      ...extra,
    };
    this.waits.set(waitId, rec);
    return rec;
  }

  private async cancelWaitInternal(rec: WaitRec, notifyAgent: boolean): Promise<ArpMessage[]> {
    if (rec.status !== "pending") return [];
    rec.status = "cancelled";
    if (rec.kind === "timer" && rec.timer_id !== undefined) {
      const t = this.timers.get(rec.timer_id);
      if (t !== undefined && t.status === "pending") {
        t.status = "cancelled";
        try {
          await this.timerStore.cancel(this.runKey, t.timer_id);
        } catch {
          // Local state is cancelled; a failed durable cancel must not
          // resurrect the timer locally. loadPendingTimers only merges
          // ids absent locally, and claim() refuses non-pending rows —
          // but a store still holding it pending could refire after a
          // restart. Surface honestly instead of hiding it.
          this.auditHost("timer_cancel_persist_failed", { timer_id: t.timer_id });
        }
      }
    }
    if (rec.kind === "approval" && rec.approval_id !== undefined) {
      const a = this.approvals.get(rec.approval_id);
      if (a !== undefined && a.status === "pending") a.status = "cancelled";
    }
    if (rec.kind === "input" && rec.input_id !== undefined) {
      const i = this.inputs.get(rec.input_id);
      if (i !== undefined && i.status === "pending") i.status = "cancelled";
    }
    this.deriveRunStateFromPendingWaits();
    if (!notifyAgent) return [];
    const params: Record<string, unknown> = { wait_id: rec.wait_id };
    if (rec.group_id !== undefined) params["group_id"] = rec.group_id;
    return [this.buildNotification("wait.cancelled", params, { step_path: rec.step_path })];
  }

  private async resolveWaitWithRaceLosers(winner: WaitRec): Promise<ArpMessage[]> {
    const out: ArpMessage[] = [];
    if (winner.group_id !== undefined) {
      for (const other of this.waits.values()) {
        if (other !== winner && other.group_id === winner.group_id && other.status === "pending") {
          out.push(...(await this.cancelWaitInternal(other, true)));
          await this.appendHistory(
            "wait.cancel.completed",
            other.step_path,
            { wait_id: other.wait_id, group_id: winner.group_id, race_loser: true },
            [],
            this.fingerprintFor("wait.cancel", other.step_path, { wait_id: other.wait_id }),
          );
        }
      }
    }
    this.deriveRunStateFromPendingWaits();
    return out;
  }

  /**
   * Merge durable-store pending timers for this run into the local
   * registries (restart survival). Ids already known locally are never
   * resurrected over a local fired/cancelled outcome; store rows a
   * peer cancelled are refused at claim() time during tick().
   */
  private async loadPendingTimers(): Promise<void> {
    let records: Awaited<ReturnType<TimerStore["listPending"]>>;
    try {
      records = await this.timerStore.listPending(this.runKey);
    } catch {
      this.auditHost("timer_load_failed");
      return;
    }
    for (const stored of records) {
      if (this.timers.has(stored.timerId)) continue;
      const rec: TimerRec = {
        timer_id: stored.timerId,
        scheduledForMs: Date.parse(stored.scheduledFor),
        ...(stored.groupId !== null ? { group_id: stored.groupId } : {}),
        wait_id: stored.waitId,
        status: "pending",
        step_path: stored.stepPath,
        creationSeq: stored.creationSeq,
      };
      this.timers.set(stored.timerId, rec);
      if (!this.waits.has(stored.waitId)) {
        this.registerWait(stored.waitId, "timer", stored.stepPath, stored.groupId ?? undefined, { timer_id: stored.timerId });
      }
      if (stored.creationSeq > this.timerCreationSeq) this.timerCreationSeq = stored.creationSeq;
    }
  }

  /**
   * Rebuild the buffered-signal inbox from persisted signal.delivered
   * events (chain-wide when segment records exist, else this run).
   * Buffered events add their payload; buffered_consumed events remove
   * it. Idempotent and deduped by signal_id against the live inbox.
   */
  private async restoreBufferedSignalsFromHistory(): Promise<void> {
    if (this.bufferedSignalsRestored) return;
    this.bufferedSignalsRestored = true;
    let events: Awaited<ReturnType<HistoryStore["readChain"]>>;
    try {
      events = await this.depsHistory.readChain(this.tenantRef, this.chainId);
      if (events.length === 0) {
        const page = await this.depsHistory.read(this.runKey, -1, Number.MAX_SAFE_INTEGER);
        events = page.events;
      }
    } catch {
      this.auditHost("signal_inbox_restore_failed");
      return;
    }
    for (const event of events) {
      if (event.kind !== "signal.delivered.completed") continue;
      const payloadRec = asRecord(event.payload);
      const signalId = payloadRec["signal_id"];
      const signalName = payloadRec["signal_name"];
      if (typeof signalId !== "string" || typeof signalName !== "string") continue;
      if (payloadRec["buffered"] === true) {
        if (!this.bufferedSignals.some((s) => s.signal_id === signalId)) {
          this.bufferedSignals.push({
            signal_id: signalId,
            signal_name: signalName,
            payload: deepClone(payloadRec["payload"] ?? null),
            labels: Array.isArray(payloadRec["labels"]) ? (payloadRec["labels"] as string[]) : [],
          });
        }
      } else if (payloadRec["buffered_consumed"] === true) {
        const idx = this.bufferedSignals.findIndex((s) => s.signal_id === signalId);
        if (idx >= 0) this.bufferedSignals.splice(idx, 1);
      }
    }
  }

  async resolveApproval(approvalId: string | null, decision: "approved" | "denied" | "expired", reason?: string): Promise<ArpMessage[]> {
    const id = approvalId ?? [...this.approvals.entries()].find(([, v]) => v.status === "pending")?.[0];
    if (id === undefined) fail("not_found", "no pending approval");
    const rec = this.approvals.get(id) as { status: string; wait_id: string };
    if (rec.status !== "pending") {
      fail("conflict", "approval already resolved", { subcode: "approval_mismatch" });
    }
    rec.status = decision;
    (rec as { decision?: string }).decision = decision;
    const pendingGate = this.pendingTaintApprovals.get(id);
    if (pendingGate !== undefined) pendingGate.resolve(decision === "approved");
    const wait = this.waits.get(rec.wait_id);
    await this.appendHistory("approval.resolved.completed", wait?.step_path ?? "", { approval_id: id, decision }, []);
    const params: Record<string, unknown> = { approval_id: id, decision };
    if (reason !== undefined) params["reason"] = reason;
    const out: ArpMessage[] = [this.buildNotification("approval.resolved", params, { step_path: wait?.step_path ?? "" })];
    if (wait !== undefined && wait.status === "pending") {
      wait.status = "resolved";
      out.push(...(await this.resolveWaitWithRaceLosers(wait)));
    }
    return out;
  }

  async provideInput(inputId: string | null, value: unknown, inputLabels: string[] = []): Promise<ArpMessage[]> {
    const id = inputId ?? [...this.inputs.entries()].find(([, v]) => v.status === "pending")?.[0];
    if (id === undefined) fail("not_found", "no pending input request");
    const rec = this.inputs.get(id) as { status: string; wait_id: string };
    if (rec.status !== "pending") fail("conflict", "input already provided");
    rec.status = "provided";
    const wait = this.waits.get(rec.wait_id);
    await this.appendHistory("input.provided.completed", wait?.step_path ?? "", { input_id: id }, []);
    const out: ArpMessage[] = [
      this.buildNotification(
        "input.provided",
        { input_id: id, value: deepClone(value), labels: [...inputLabels] },
        { step_path: wait?.step_path ?? "" },
      ),
    ];
    if (wait !== undefined && wait.status === "pending") {
      wait.status = "resolved";
      out.push(...(await this.resolveWaitWithRaceLosers(wait)));
    }
    return out;
  }

  private async deliverSignalInternal(args: {
    signal_name: string;
    payload: unknown;
    sender_run_id?: string;
    signal_id?: string;
    labels?: string[];
  }): Promise<{ messages: ArpMessage[]; deliveredToWait: boolean }> {
    const signalId = args.signal_id ?? this.idGen();
    const sigLabels = args.labels ?? [];
    const wait = [...this.waits.values()].find((w) => w.kind === "signal" && w.status === "pending" && w.signal_name === args.signal_name);
    if (wait === undefined) {
      this.bufferedSignals.push({ signal_id: signalId, signal_name: args.signal_name, payload: deepClone(args.payload), labels: [...sigLabels] });
      // Inbox persistence (M3): the buffered event carries the signal
      // payload so a restarted coordinator can rebuild the inbox from
      // history alone (§6.3).
      await this.appendHistory(
        "signal.delivered.completed",
        "",
        { signal_id: signalId, signal_name: args.signal_name, buffered: true, payload: deepClone(args.payload), labels: [...sigLabels] },
        [],
      );
      return { messages: [], deliveredToWait: false };
    }
    wait.status = "resolved";
    await this.appendHistory(
      "signal.delivered.completed",
      wait.step_path,
      { signal_id: signalId, signal_name: args.signal_name, payload: deepClone(args.payload), labels: [...sigLabels] },
      [],
    );
    const params: Record<string, unknown> = { signal_id: signalId, signal_name: args.signal_name, payload: deepClone(args.payload), labels: [...sigLabels] };
    if (args.sender_run_id !== undefined) params["sender_run_id"] = args.sender_run_id;
    const out: ArpMessage[] = [this.buildNotification("signal.deliver", params, { step_path: wait.step_path, labels: sigLabels })];
    out.push(...(await this.resolveWaitWithRaceLosers(wait)));
    this.deriveRunStateFromPendingWaits();
    return { messages: out, deliveredToWait: true };
  }

  /**
   * Host control API (portal/console wiring): deliver an external signal
   * into this run — to a pending signal wait, else buffered in history.
   */
  async deliverSignal(args: { signal_name: string; payload: unknown; sender_run_id?: string; signal_id?: string; labels?: string[] }): Promise<ArpMessage[]> {
    const { messages } = await this.deliverSignalInternal(args);
    return messages;
  }

  /**
   * Peer delivery entry point used by a SENDER coordinator's signal.send
   * routing (same tenant enforced by the hub lookup before this call).
   * The delivery is persisted in THIS run's history and any resulting
   * notifications are queued for this run's transport loop — never sent
   * down the sender's session.
   */
  async deliverSignalFromPeer(args: { signal_name: string; payload: unknown; sender_run_id?: string; signal_id?: string; labels?: string[] }): Promise<{ delivered: number; queued: number }> {
    const { messages, deliveredToWait } = await this.deliverSignalInternal(args);
    this.queueOutboundMessages(messages);
    return deliveredToWait ? { delivered: 1, queued: 0 } : { delivered: 0, queued: 1 };
  }

  private async routeSignalSend(params: Record<string, unknown>, labels: string[], stepPath: string): Promise<Record<string, unknown>> {
    const signalName = typeof params["signal_name"] === "string" ? params["signal_name"] : "";
    if (signalName === "") fail("invalid_argument", "signal.send requires signal_name and target");
    const rawTarget = params["target"];
    const target = typeof rawTarget === "string" ? { kind: rawTarget } : asRecord(rawTarget);
    const payload = params["payload"] ?? null;
    const kind = typeof target["kind"] === "string" ? (target["kind"] as string) : "";
    const targetRunId =
      (typeof target["run_id"] === "string" ? (target["run_id"] as string) : undefined) ??
      (typeof params["target_run_id"] === "string" ? (params["target_run_id"] as string) : undefined);

    // Cross-tenant targets are indistinguishable from missing targets
    // (not_found, no leak): an explicit tenant on the target that is not
    // ours fails before any routing or history write.
    const targetTenantKind = typeof target["tenant_kind"] === "string" ? (target["tenant_kind"] as string) : undefined;
    const targetTenantId = typeof target["tenant_id"] === "string" ? (target["tenant_id"] as string) : undefined;
    if (
      (targetTenantKind !== undefined && targetTenantKind !== this.config.tenantKind) ||
      (targetTenantId !== undefined && targetTenantId !== this.config.tenantId)
    ) {
      this.auditHost("signal_cross_tenant", { signal_name: signalName });
      fail("not_found", "signal target not found", { subcode: "signal_target_not_found" });
    }

    const recordSend = async (delivered: number, queued: number, resolvedKind: string, resolvedRunId?: string): Promise<Record<string, unknown>> => {
      await this.appendHistory(
        "signal.send.completed",
        stepPath,
        {
          signal_name: signalName,
          target_kind: resolvedKind,
          ...(resolvedRunId !== undefined ? { target_run_id: resolvedRunId } : {}),
          delivered,
          queued,
        },
        labels,
        this.fingerprintFor("signal.send", stepPath, params),
      );
      return { delivered, queued };
    };

    if (kind === "child") {
      const childId = targetRunId ?? "";
      const rec = this.children.get(childId);
      if (rec === undefined) fail("not_found", "signal target child not found");
      rec.inbox.push(deepClone(payload));
      const peer = this.peerCoordinator(childId);
      if (peer !== null && peer !== this) {
        const res = await peer.deliverSignalFromPeer({ signal_name: signalName, payload: deepClone(payload), sender_run_id: this.runId, labels });
        return recordSend(res.delivered, res.queued, "child", childId);
      }
      // Spawned child with no attached coordinator session: the parent-side
      // inbox record above is the delivery (child session attaches later
      // and re-reads via its own inbox/history surface).
      return recordSend(1, 0, "child", childId);
    }
    if (kind === "parent") {
      const parentId = this.config.parentRunId ?? undefined;
      const peer = parentId !== undefined ? this.peerCoordinator(parentId) : null;
      if (peer === null || peer === this) {
        fail("not_found", "signal target parent not found", { subcode: "signal_target_not_found" });
      }
      const res = await (peer as ExecutionCoordinator).deliverSignalFromPeer({
        signal_name: signalName,
        payload: deepClone(payload),
        sender_run_id: this.runId,
        labels,
      });
      return recordSend(res.delivered, res.queued, "parent", parentId);
    }
    if (kind === "run" || targetRunId !== undefined) {
      const destId = targetRunId ?? "";
      if (destId === this.runId) {
        const before = this.bufferedSignals.length;
        const msgs = await this.deliverSignal({ signal_name: signalName, payload, labels });
        const delivered = msgs.length > 0 ? 1 : 0;
        const queued = this.bufferedSignals.length > before ? 1 : 0;
        this.outboundQueue.push(...msgs);
        return recordSend(delivered, queued, "run", destId);
      }
      const peer = this.peerCoordinator(destId);
      if (peer === null) {
        this.auditHost("signal_target_missing", { signal_name: signalName });
        fail("not_found", "signal target not found", { subcode: "signal_target_not_found" });
      }
      const res = await (peer as ExecutionCoordinator).deliverSignalFromPeer({
        signal_name: signalName,
        payload: deepClone(payload),
        sender_run_id: this.runId,
        labels,
      });
      return recordSend(res.delivered, res.queued, "run", destId);
    }
    // self / broadcast / unspecified: deliver to own pending wait or buffer.
    const before = this.bufferedSignals.length;
    const msgs = await this.deliverSignal({ signal_name: signalName, payload, labels });
    const delivered = msgs.length > 0 ? 1 : 0;
    const queued = this.bufferedSignals.length > before ? 1 : 0;
    this.outboundQueue.push(...msgs);
    return recordSend(delivered, queued, kind === "" ? "self" : kind);
  }

  /**
   * Due-scan tick (M3): merge durable pending timers, claim each due
   * timer under a fencing lease, then fire exactly once — history
   * `timer.fired.completed` append precedes any outbound message.
   * Wake semantics: a run that was `sleeping` transitions
   * sleeping->starting->running (via wait derivation) and, when a
   * worker is attached (ready session), is redispatched with a
   * run.resume carrying the history cursor before the timer.fired
   * notification. Fast-wait (running) timers only notify. With no
   * worker attached the fire is still recorded durably; the worker
   * observes it on resume replay instead of a live notification.
   * `nowMs` optionally sets the injected clock (monotonic).
   */
  async tick(nowMs?: number): Promise<ArpMessage[]> {
    if (nowMs !== undefined) this.clock.setNowMs(nowMs);
    await this.loadPendingTimers();
    this.deriveRunStateFromPendingWaits();
    const now = this.clock.nowMs();
    const due = [...this.timers.values()]
      .filter((t) => t.status === "pending" && t.scheduledForMs <= now)
      .sort((a, b) => a.scheduledForMs - b.scheduledForMs || a.creationSeq - b.creationSeq);
    const out: ArpMessage[] = [];
    for (const t of due) {
      const stateBefore = this._runState;
      let token: number | null;
      try {
        token = await this.timerStore.claim(this.runKey, t.timer_id, this.timerOwnerId(), 60_000, now);
      } catch {
        this.auditHost("timer_claim_failed", { timer_id: t.timer_id });
        continue;
      }
      if (token === null) {
        // Lost the race (peer fired/cancelled, or lease held elsewhere):
        // mirror the durable outcome locally and never double-fire.
        try {
          const stored = await this.timerStore.get(this.runKey, t.timer_id);
          if (stored !== null && stored.status !== "pending") {
            t.status = stored.status;
            const w = this.waits.get(t.wait_id);
            if (w !== undefined && w.status === "pending") {
              w.status = stored.status === "fired" ? "resolved" : "cancelled";
            }
            this.deriveRunStateFromPendingWaits();
          }
        } catch {
          this.auditHost("timer_sync_failed", { timer_id: t.timer_id });
        }
        continue;
      }
      let firedOk: boolean;
      try {
        firedOk = await this.timerStore.markFired(this.runKey, t.timer_id, token, this.clock.nowIso());
      } catch {
        this.auditHost("timer_fire_persist_failed", { timer_id: t.timer_id });
        continue;
      }
      if (!firedOk) continue;
      t.status = "fired";
      const wait = this.waits.get(t.wait_id);
      if (wait !== undefined && wait.status === "pending") wait.status = "resolved";
      await this.appendHistory("timer.fired.completed", t.step_path, { timer_id: t.timer_id }, []);
      const raceOut = wait !== undefined ? await this.resolveWaitWithRaceLosers(wait) : [];
      this.deriveRunStateFromPendingWaits();
      const batch: ArpMessage[] = [];
      if (stateBefore === "sleeping" && this._runState === "running" && this.sessionState === "ready") {
        batch.push(await this.resumeRun());
      }
      if (this.sessionState === "ready") {
        batch.push(
          this.buildNotification(
            "timer.fired",
            { timer_id: t.timer_id, fired_at: this.clock.nowIso(), wake_at: new Date(t.scheduledForMs).toISOString() },
            { step_path: t.step_path },
          ),
        );
      } else {
        this.auditHost("timer_fired_unattached", { timer_id: t.timer_id });
      }
      batch.push(...raceOut);
      out.push(...batch);
    }
    // M5 trigger due-scan: debounced lanes whose window elapsed, then
    // schedule triggers matching the current wall-clock minute (once per
    // minute per trigger, guarded by last_fired_at).
    const triggerNowMs = this.clock.nowMs();
    for (const lane of this.triggerLanes.values()) {
      if (lane.debounce !== undefined && triggerNowMs >= lane.debounce.fireAtMs) {
        const pending = lane.debounce;
        lane.debounce = undefined;
        this.startTriggerRun(pending.rec, pending.payload, lane);
      }
    }
    try {
      const triggers = await this.triggerStore.listByTenant(this.tenantRef);
      const currentMinute = Math.floor(triggerNowMs / 60000);
      for (const rec of triggers) {
        if (rec.kind !== "schedule" || !rec.enabled || rec.cron === undefined) continue;
        if (rec.lastFiredAt !== null && Math.floor(Date.parse(rec.lastFiredAt) / 60000) === currentMinute) continue;
        let parsed: ParsedCron;
        try {
          parsed = parseCron(rec.cron);
        } catch {
          continue;
        }
        if (!cronMatches(parsed, rec.timezone ?? "UTC", triggerNowMs)) continue;
        await this.triggerStore.touchFired(this.tenantRef, rec.triggerId, this.clock.nowIso()).catch(() => undefined);
        this.fireTrigger(rec, rec.input);
      }
    } catch {
      this.auditHost("trigger_scan_failed");
    }
    this.notifyTriggerIdle();
    return this.scrubMessages(out);
  }

  async advanceTime(ms: number): Promise<ArpMessage[]> {
    this.clock.advance(ms);
    return this.tick();
  }

  // ------------------------------------------------------------------ children/budget escrow

  /** Spawn depth of a child spawned by this run (M5): own depth + 1, bounded by maxChildDepth (default 8). */
  private childDepthForSpawn(): number {
    return (this.config.childDepth ?? 0) + 1;
  }

  private assertSpawnDepthAllowed(): number {
    const depth = this.childDepthForSpawn();
    const max = this.config.maxChildDepth ?? 8;
    if (!Number.isInteger(max) || max < 0) fail("invalid_argument", "maxChildDepth must be a non-negative integer");
    if (depth > max) {
      this.auditHost("spawn_depth_denied", { depth, max_child_depth: max });
      fail("quota_exceeded", `spawn depth ${depth} exceeds maxChildDepth ${max}`, {
        subcode: "max_child_depth",
        details: { depth, max_child_depth: max },
      });
    }
    return depth;
  }

  /**
   * Attenuation (M5, 06 §4): child scopes = parent granted ∩ requested.
   * A request beyond the parent's granted scopes (or capabilities) is
   * denied typed — never silently widened or silently narrowed.
   */
  private attenuateChildAccess(params: Record<string, unknown>): { scopes: string[]; capabilities: string[] } {
    const parentScopes = [...(this.config.grantedScopes ?? [])];
    const requestedRaw = params["scopes"] ?? params["requested_scopes"];
    let scopes = parentScopes;
    if (requestedRaw !== undefined) {
      if (!Array.isArray(requestedRaw) || requestedRaw.some((s) => typeof s !== "string")) {
        fail("invalid_argument", "requested scopes must be an array of strings");
      }
      const requested = requestedRaw as string[];
      const beyond = requested.filter((s) => !parentScopes.includes(s));
      if (beyond.length > 0) {
        this.auditHost("spawn_attenuation_denied", { beyond });
        fail("permission_denied", "child scopes exceed the parent's granted scopes", {
          subcode: "scope_widening",
          details: { beyond },
        });
      }
      scopes = requested.filter((s, i, arr) => arr.indexOf(s) === i);
    }
    const parentCaps = [...this.grantedCapabilities];
    const requestedCapsRaw = params["capabilities"] ?? params["requested_capabilities"];
    let capabilities = parentCaps;
    if (requestedCapsRaw !== undefined) {
      if (!Array.isArray(requestedCapsRaw) || requestedCapsRaw.some((c) => typeof c !== "string")) {
        fail("invalid_argument", "requested capabilities must be an array of strings");
      }
      const requested = requestedCapsRaw as string[];
      const beyond = requested.filter((c) => !parentCaps.includes(c));
      if (beyond.length > 0) {
        this.auditHost("spawn_attenuation_denied", { beyond });
        fail("permission_denied", "child capabilities exceed the parent's granted capabilities", {
          subcode: "capability_widening",
          details: { beyond },
        });
      }
      capabilities = requested.filter((c, i, arr) => arr.indexOf(c) === i);
    }
    return { scopes, capabilities };
  }

  private async settleChildDischarge(rec: ChildRecord): Promise<void> {
    if (rec.escrow_reservation_id === null) return;
    const escrowId = rec.escrow_reservation_id;
    rec.escrow_reservation_id = null;
    try {
      await this.ensureLedger();
      this.budget = await this.callBudget("child settle", () =>
        this.budgetLedger.settle(this.runKey, escrowId, rec.budget_snapshot.spent_minor),
      );
    } catch (err) {
      // Discharge failure must not lose the child outcome; audit honestly.
      this.auditHost("child_escrow_settle_failed", {
        child_run_id: rec.child_run_id,
        error: err instanceof HostError ? err.body.code : "unknown",
      });
    }
  }

  private async dispatchSpawnChild(params: Record<string, unknown>, labels: string[], stepPath: string): Promise<Record<string, unknown>> {
    const cap = typeof params["budget_cap_minor"] === "number" ? params["budget_cap_minor"] : 0;
    if (!Number.isInteger(cap) || cap < 0) fail("invalid_argument", "budget_cap_minor must be a non-negative integer");
    const depth = this.assertSpawnDepthAllowed();
    const attenuated = this.attenuateChildAccess(params);
    await this.ensureLedger();
    const childRunId = this.idGen();
    const childKey: RunKey = { tenantKind: this.config.tenantKind, tenantId: this.config.tenantId, runId: childRunId };
    let escrowId: string | null = null;
    let childSnapshot: BudgetSnapshot = { currency: this.currency, total_minor: cap, reserved_minor: 0, spent_minor: 0, reservations: [] };
    if (cap > 0) {
      const split = await this.callBudget("spawn escrow", () =>
        this.budgetLedger.split(this.runKey, childKey, cap, { reservationId: this.idGen(), stepPath }),
      );
      escrowId = split.reservationId;
      this.budget = split.parent;
      childSnapshot = split.child;
    } else {
      childSnapshot = await this.callBudget("child open", () => this.budgetLedger.open(childKey, { currency: this.currency, totalMinor: 0 }));
    }
    const rec: ChildRecord = {
      child_run_id: childRunId,
      parent_run_id: this.runId,
      root_run_id: this.config.rootRunId ?? this.runId,
      status: "running",
      input: deepClone(params["input"] ?? null),
      budget_snapshot: deepClone(childSnapshot),
      escrow_reservation_id: escrowId,
      inbox: [],
      depth,
      granted_scopes: [...attenuated.scopes],
      capabilities: [...attenuated.capabilities],
    };
    this.children.set(childRunId, rec);
    await this.appendHistory("run.spawn_child.completed", stepPath, { child_run_id: childRunId, budget_cap_minor: cap, depth, granted_scopes: [...attenuated.scopes] }, labels, this.fingerprintFor("run.spawn_child", stepPath, params));
    this.auditHost("run_spawn_child", { child_run_id: childRunId, depth });
    // M5 execution: only an explicitly injected runner executes the child
    // session. With no runner injected the child stays recorded-running
    // (M4 contract) until the host completes it via completeChild() —
    // production wiring injects a runner; nothing is faked either way.
    if (this.childRunnerInjected) {
      void this.runChildRunner(rec, params, "spawn_child").catch(() => undefined);
    }
    return { child_run_id: childRunId, child_budget_snapshot: deepClone(childSnapshot), depth };
  }

  /**
   * Execute a spawned child through the ChildAgentRunner port and settle
   * it exactly once. Fire-and-forget from spawn (the spawn response is
   * not blocked); completion flows through completeChildInternal, which
   * discharges escrow, records history and resolves run.await waits.
   */
  private async runChildRunner(rec: ChildRecord, params: Record<string, unknown>, source: "spawn_child" | "trigger"): Promise<void> {
    let result: Awaited<ReturnType<ChildAgentRunner["run"]>>;
    try {
      result = await this.childRunner.run({
        tenant: this.tenantRef,
        parentRunId: this.runId,
        childRunId: rec.child_run_id,
        rootRunId: rec.root_run_id,
        depth: rec.depth,
        ...(typeof params["agent_id"] === "string" ? { agentId: params["agent_id"] as string } : {}),
        ...(typeof params["agent_version"] === "string" ? { agentVersion: params["agent_version"] as string } : {}),
        input: deepClone(rec.input),
        grantedScopes: [...rec.granted_scopes],
        capabilities: [...rec.capabilities],
        budgetCapMinor: rec.budget_snapshot.total_minor,
        currency: this.currency,
        source,
      });
    } catch (err) {
      const body: ArpErrorBody =
        err instanceof HostError
          ? err.body
          : makeErrorBody("unavailable", "child runner failed", { retryable: true, subcode: "child_runner_failed" });
      const msgs = await this.completeChildInternal(rec.child_run_id, "failed", undefined, body).catch(() => [] as ArpMessage[]);
      this.queueOutboundMessages(msgs);
      return;
    }
    if (result.budgetSnapshot !== undefined) rec.budget_snapshot = deepClone(result.budgetSnapshot);
    const outcome = result.status === "completed" ? "completed" : result.status === "cancelled" ? "cancelled" : "failed";
    const msgs = await this.completeChildInternal(rec.child_run_id, outcome, result.output, result.error).catch(() => [] as ArpMessage[]);
    this.queueOutboundMessages(msgs);
  }

  /**
   * agent.call (M5, S-070): resolve via the AgentResolver port, enforce
   * exact-version/digest + composable, run under attenuated caller caps,
   * charge actuals, emit the revenue-split hook (S-072; records only —
   * never posts money), and label the output tainted unless the resolver
   * declares otherwise (06 §5.3). Not-found is existence-hiding.
   */
  private async dispatchAgentCall(params: Record<string, unknown>, labels: string[], stepPath: string): Promise<Record<string, unknown>> {
    const agentId =
      (typeof params["agent_id"] === "string" ? params["agent_id"] : undefined) ??
      (typeof params["target_agent_id"] === "string" ? params["target_agent_id"] : undefined) ??
      (typeof params["target"] === "string" ? params["target"] : undefined);
    if (agentId === undefined || agentId === "") fail("invalid_argument", "agent.call requires agent_id");
    const exactVersion =
      (typeof params["exact_version"] === "string" ? params["exact_version"] : undefined) ??
      (typeof params["version"] === "string" ? params["version"] : undefined);
    const digest =
      (typeof params["digest"] === "string" ? params["digest"] : undefined) ??
      (typeof params["content_digest"] === "string" ? params["content_digest"] : undefined);
    if (this.agentResolver === undefined) {
      fail("unavailable", "agent resolver is not configured for this runtime host", { retryable: true, subcode: "agent_resolver_not_configured" });
    }
    const depth = this.assertSpawnDepthAllowed();
    let resolved: Awaited<ReturnType<AgentResolver["resolve"]>>;
    try {
      resolved = await (this.agentResolver as AgentResolver).resolve(agentId, exactVersion, digest);
    } catch {
      fail("unavailable", "agent resolution failed", { retryable: true, subcode: "agent_resolver_failed" });
    }
    if (resolved === null || resolved === undefined) {
      fail("not_found", "target agent not found", { subcode: "agent_not_found", details: { agent_id: agentId } });
    }
    if (exactVersion !== undefined && resolved.exactVersion !== undefined && resolved.exactVersion !== exactVersion) {
      fail("not_found", "target agent version not found", { subcode: "agent_version_not_found", details: { agent_id: agentId } });
    }
    if (digest !== undefined && resolved.digest !== undefined && resolved.digest !== digest) {
      this.auditHost("agent_call_denied", { agent_id: agentId, reason: "digest_mismatch" });
      fail("permission_denied", "target agent digest does not match the requested digest", {
        subcode: "digest_mismatch",
        details: { agent_id: agentId },
      });
    }
    if (!resolved.composable) {
      this.auditHost("agent_call_denied", { agent_id: agentId, reason: "not_composable" });
      fail("permission_denied", "target agent is not composable", { subcode: "agent_not_composable", details: { agent_id: agentId } });
    }
    const childRunId = this.idGen();
    const input = params["input"] ?? params["args"] ?? null;
    const capRaw = params["budget_cap_minor"];
    const budgetCapMinor = typeof capRaw === "number" && Number.isInteger(capRaw) && capRaw >= 0 ? capRaw : 0;
    let result: Awaited<ReturnType<ChildAgentRunner["run"]>>;
    try {
      result = await resolved.runner.run({
        tenant: this.tenantRef,
        parentRunId: this.runId,
        childRunId,
        rootRunId: this.config.rootRunId ?? this.runId,
        depth,
        agentId,
        ...(resolved.exactVersion !== undefined ? { agentVersion: resolved.exactVersion } : {}),
        input: deepClone(input),
        grantedScopes: [...(this.config.grantedScopes ?? [])],
        capabilities: [...this.grantedCapabilities],
        budgetCapMinor,
        currency: this.currency,
        source: "agent.call",
      });
    } catch (err) {
      const body =
        err instanceof HostError ? err.body : makeErrorBody("unavailable", "agent.call target failed", { retryable: true, subcode: "agent_call_failed" });
      await this.appendHistory("agent.call.failed", stepPath, { agent_id: agentId, code: body.code }, labels, this.fingerprintFor("agent.call", stepPath, params)).catch(() => undefined);
      throw new HostError(body);
    }
    if (result.status !== "completed") {
      const body = result.error ?? makeErrorBody("unavailable", `target agent ${result.status}`, { subcode: "agent_call_failed" });
      await this.appendHistory("agent.call.failed", stepPath, { agent_id: agentId, code: body.code }, labels, this.fingerprintFor("agent.call", stepPath, params)).catch(() => undefined);
      throw new HostError(body);
    }
    const actualCost = result.costMinor ?? (typeof params["cost_minor"] === "number" ? (params["cost_minor"] as number) : 0);
    await this.chargeCostAsync(actualCost, params);
    try {
      await this.revenueLedger.recordSplit({
        payerTenant: this.tenantRef,
        payerRunId: this.runId,
        targetAgentId: agentId,
        ...(resolved.exactVersion !== undefined ? { targetVersion: resolved.exactVersion } : {}),
        childRunId,
        basis: "agent.call",
        amountMinor: actualCost,
        currency: this.currency,
        at: this.clock.nowIso(),
      });
    } catch {
      this.auditHost("revenue_hook_failed", { agent_id: agentId });
    }
    const outLabels = [...(result.labels ?? resolved.labels ?? ["tainted"])];
    this.recordLineage(result.output, outLabels);
    await this.appendHistory(
      "agent.call.completed",
      stepPath,
      { agent_id: agentId, version: resolved.exactVersion ?? null, cost_minor: actualCost, labels: [...outLabels] },
      labels,
      this.fingerprintFor("agent.call", stepPath, params),
    );
    this.auditHost("agent_call", { agent_id: agentId, cost_minor: actualCost });
    return {
      agent_id: agentId,
      ...(resolved.exactVersion !== undefined ? { version: resolved.exactVersion } : {}),
      output: deepClone(result.output ?? null),
      labels: [...outLabels],
      cost_minor: actualCost,
    };
  }

  // ------------------------------------------------------------------ triggers (M5)

  private async callTriggerStore<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HostError) throw err;
      return fail("unavailable", `trigger store failed during ${op}`, { retryable: true, subcode: "trigger_store_failed" });
    }
  }

  private buildTriggerRecord(params: Record<string, unknown>): TriggerRecord {
    const kindRaw = params["kind"] ?? params["type"] ?? params["trigger_kind"];
    if (kindRaw !== "schedule" && kindRaw !== "webhook" && kindRaw !== "event") {
      fail("invalid_argument", "trigger.register requires kind schedule|webhook|event", { subcode: "invalid_trigger_kind" });
    }
    const kind = kindRaw as TriggerRecord["kind"];
    const triggerId = typeof params["trigger_id"] === "string" && params["trigger_id"] !== "" ? (params["trigger_id"] as string) : this.idGen();
    const overlapRaw = isRecord(params["overlap_policy"]) ? params["overlap_policy"] : {};
    const modeRaw = overlapRaw["mode"] ?? params["overlap_mode"] ?? "allow";
    if (modeRaw !== "allow" && modeRaw !== "skip" && modeRaw !== "queue" && modeRaw !== "cancel_previous" && modeRaw !== "debounce") {
      fail("invalid_argument", "overlap_policy.mode must be allow|skip|queue|cancel_previous|debounce", { subcode: "invalid_overlap_policy" });
    }
    const overlapPolicy: OverlapPolicy = { mode: modeRaw as OverlapPolicy["mode"] };
    const maxDepth = overlapRaw["maxDepth"] ?? overlapRaw["max_depth"] ?? params["overlap_max_depth"];
    if (maxDepth !== undefined) {
      if (typeof maxDepth !== "number" || !Number.isInteger(maxDepth) || maxDepth < 0) {
        fail("invalid_argument", "overlap_policy.maxDepth must be a non-negative integer");
      }
      overlapPolicy.maxDepth = maxDepth;
    }
    const windowMs = overlapRaw["windowMs"] ?? overlapRaw["window_ms"] ?? params["overlap_window_ms"];
    if (windowMs !== undefined) {
      if (typeof windowMs !== "number" || !Number.isInteger(windowMs) || windowMs < 0) {
        fail("invalid_argument", "overlap_policy.windowMs must be a non-negative integer");
      }
      overlapPolicy.windowMs = windowMs;
    }
    if (overlapPolicy.mode === "debounce" && overlapPolicy.windowMs === undefined) overlapPolicy.windowMs = 1000;
    const rec: TriggerRecord = {
      triggerId,
      tenantKind: this.config.tenantKind,
      tenantId: this.config.tenantId,
      ownerRunId: this.runId,
      kind,
      concurrencyKey:
        typeof params["concurrency_key"] === "string"
          ? (params["concurrency_key"] as string)
          : typeof params["concurrencyKey"] === "string"
            ? (params["concurrencyKey"] as string)
            : undefined,
      overlapPolicy,
      input: deepClone(params["input"] ?? null),
      enabled: params["enabled"] !== false,
      lastFiredAt: null,
      createdAt: this.clock.nowIso(),
    };
    if (kind === "schedule") {
      const cron = typeof params["cron"] === "string" ? params["cron"] : undefined;
      if (cron === undefined) fail("invalid_argument", "schedule trigger requires cron", { subcode: "invalid_trigger" });
      parseCron(cron);
      rec.cron = cron;
      rec.timezone = validateTimezone(typeof params["timezone"] === "string" ? (params["timezone"] as string) : "UTC");
    } else if (kind === "webhook") {
      const path = (typeof params["path"] === "string" ? params["path"] : undefined) ?? (typeof params["url_path"] === "string" ? params["url_path"] : undefined);
      if (path === undefined || path === "") fail("invalid_argument", "webhook trigger requires path", { subcode: "invalid_trigger" });
      rec.path = path;
      // M-3: tokens are ALWAYS server-generated (client-supplied tokens
      // are ignored); stores persist only the SHA-256 hash.
      rec.webhookToken = this.idGen();
    } else {
      const eventName =
        (typeof params["event_name"] === "string" ? params["event_name"] : undefined) ??
        (typeof params["event"] === "string" ? params["event"] : undefined) ??
        (typeof params["name"] === "string" ? params["name"] : undefined);
      if (eventName === undefined || eventName === "") fail("invalid_argument", "event trigger requires event_name", { subcode: "invalid_trigger" });
      rec.eventName = eventName;
    }
    return rec;
  }

  private laneFor(rec: TriggerRecord): { laneKey: string; lane: TriggerLane } {
    const laneKey = `${this.config.tenantKind}\u0000${this.config.tenantId}\u0000${rec.concurrencyKey ?? rec.triggerId}`;
    let lane = this.triggerLanes.get(laneKey);
    if (lane === undefined) {
      lane = { activeTokens: new Set<string>(), cancelledTokens: new Set<string>(), queue: [] };
      this.triggerLanes.set(laneKey, lane);
    }
    return { laneKey, lane };
  }

  private notifyTriggerIdle(): void {
    for (const lane of this.triggerLanes.values()) {
      if (lane.activeTokens.size > 0 || lane.queue.length > 0 || lane.debounce !== undefined) return;
    }
    const waiters = this.triggerIdleWaiters.splice(0, this.triggerIdleWaiters.length);
    for (const w of waiters) w();
  }

  /** Resolves when no trigger-spawned run is active/queued/debouncing in this coordinator. */
  whenTriggersIdle(): Promise<void> {
    for (const lane of this.triggerLanes.values()) {
      if (lane.activeTokens.size > 0 || lane.queue.length > 0 || lane.debounce !== undefined) {
        return new Promise<void>((resolve) => this.triggerIdleWaiters.push(resolve));
      }
    }
    return Promise.resolve();
  }

  /** Dead letters for this tenant (host control API; portal reads later). */
  async listDeadLetters(limit = 100): Promise<DeadLetterRecord[]> {
    return this.callTriggerStore("listDeadLetters", () => this.triggerStore.listDeadLetters(this.tenantRef, limit));
  }

  /** Revenue hook records observed by this coordinator (ledger-hook visibility for tests/console). */
  revenueRecords(): unknown[] {
    const rec = this.revenueLedger as RevenueLedger & { records?: unknown[] };
    return Array.isArray(rec.records) ? deepClone(rec.records) : [];
  }

  private async insertDeadLetter(rec: TriggerRecord, payload: unknown, code: string, message: string): Promise<void> {
    try {
      await this.triggerStore.insertDeadLetter({
        deadLetterId: this.idGen(),
        tenantKind: this.config.tenantKind,
        tenantId: this.config.tenantId,
        triggerId: rec.triggerId,
        payload: deepClone(payload ?? null),
        error: { code, message },
        createdAt: this.clock.nowIso(),
      });
    } catch {
      this.auditHost("dead_letter_persist_failed", { trigger_id: rec.triggerId });
    }
    this.auditHost("trigger_dead_letter", { trigger_id: rec.triggerId, code });
  }

  private startTriggerRun(rec: TriggerRecord, payload: unknown, lane: TriggerLane): string {
    const token = this.idGen();
    lane.activeTokens.add(token);
    const childRunId = this.idGen();
    void (async (): Promise<void> => {
      try {
        const depth = (this.config.childDepth ?? 0) + 1;
        const max = this.config.maxChildDepth ?? 8;
        if (depth > max) {
          await this.insertDeadLetter(rec, payload, "quota_exceeded", `spawn depth ${depth} exceeds maxChildDepth ${max}`);
          return;
        }
        const result = await this.childRunner.run({
          tenant: this.tenantRef,
          parentRunId: this.runId,
          childRunId,
          rootRunId: this.config.rootRunId ?? this.runId,
          depth,
          input: deepClone(payload ?? rec.input),
          grantedScopes: [...(this.config.grantedScopes ?? [])],
          capabilities: [...this.grantedCapabilities],
          budgetCapMinor: 0,
          currency: this.currency,
          triggerId: rec.triggerId,
          source: "trigger",
        });
        if (lane.cancelledTokens.has(token)) {
          this.auditHost("trigger_run_cancelled_previous", { trigger_id: rec.triggerId, child_run_id: childRunId });
          return;
        }
        if (result.status !== "completed") {
          await this.insertDeadLetter(rec, payload, result.error?.code ?? "unavailable", result.error?.message ?? `trigger-spawned run ${result.status}`);
        }
      } catch (err) {
        if (lane.cancelledTokens.has(token)) {
          this.auditHost("trigger_run_cancelled_previous", { trigger_id: rec.triggerId, child_run_id: childRunId });
          return;
        }
        const code = err instanceof HostError ? err.body.code : "unavailable";
        const message = err instanceof Error ? err.message : "trigger-spawned run failed";
        await this.insertDeadLetter(rec, payload, code, message);
      } finally {
        lane.activeTokens.delete(token);
        lane.cancelledTokens.delete(token);
        const next = lane.queue.shift();
        if (next !== undefined) this.startTriggerRun(next.rec, next.payload, lane);
        this.notifyTriggerIdle();
      }
    })();
    return token;
  }

  /** Apply the trigger's overlap policy; returns the lane disposition. */
  private fireTrigger(rec: TriggerRecord, payload: unknown): "started" | "queued" | "skipped" | "debounced" | "dead" {
    const { lane } = this.laneFor(rec);
    const mode = rec.overlapPolicy.mode;
    if (mode === "skip" && lane.activeTokens.size > 0) {
      this.auditHost("trigger_skipped", { trigger_id: rec.triggerId, reason: "lane_active" });
      return "skipped";
    }
    if (mode === "debounce") {
      lane.debounce = { rec, payload: deepClone(payload ?? null), fireAtMs: this.clock.nowMs() + (rec.overlapPolicy.windowMs ?? 1000) };
      this.auditHost("trigger_debounced", { trigger_id: rec.triggerId });
      return "debounced";
    }
    if (mode === "cancel_previous" && lane.activeTokens.size > 0) {
      for (const t of lane.activeTokens) lane.cancelledTokens.add(t);
      lane.activeTokens.clear();
      this.auditHost("trigger_cancel_previous", { trigger_id: rec.triggerId });
    }
    if (mode === "queue" && lane.activeTokens.size > 0) {
      const maxDepth = rec.overlapPolicy.maxDepth ?? 1;
      if (lane.queue.length >= maxDepth) {
        void this.insertDeadLetter(rec, payload, "quota_exceeded", "trigger lane queue is full");
        return "dead";
      }
      lane.queue.push({ rec, payload: deepClone(payload ?? null) });
      return "queued";
    }
    this.startTriggerRun(rec, payload, lane);
    return "started";
  }

  /**
   * Public webhook delivery (portal/transport wiring lands later): looks
   * up the trigger by token for this tenant and fires it through the lane
   * policy. Unknown tokens answer delivered:false (no existence leak).
   */
  async deliverWebhookTrigger(token: string, payload: unknown): Promise<{ delivered: boolean; trigger_id?: string; status?: string }> {
    const rec = await this.callTriggerStore("findByToken", () => this.triggerStore.findByToken(this.tenantRef, token));
    if (rec === null || !rec.enabled) return { delivered: false };
    await this.callTriggerStore("touchFired", () => this.triggerStore.touchFired(this.tenantRef, rec.triggerId, this.clock.nowIso())).catch(() => undefined);
    const status = this.fireTrigger(rec, payload);
    return { delivered: status !== "dead", trigger_id: rec.triggerId, status };
  }

  /** Public event delivery: fires the first enabled event trigger with this name for the tenant. */
  async deliverEventTrigger(eventName: string, payload: unknown): Promise<{ delivered: boolean; trigger_id?: string; status?: string }> {
    const all = await this.callTriggerStore("listByTenant", () => this.triggerStore.listByTenant(this.tenantRef));
    const rec = all.find((t) => t.kind === "event" && t.eventName === eventName && t.enabled);
    if (rec === undefined) return { delivered: false };
    await this.callTriggerStore("touchFired", () => this.triggerStore.touchFired(this.tenantRef, rec.triggerId, this.clock.nowIso())).catch(() => undefined);
    const status = this.fireTrigger(rec, payload);
    return { delivered: status !== "dead", trigger_id: rec.triggerId, status };
  }

  private async completeChildInternal(childRunId: string, outcome: string, output: unknown, error?: ArpErrorBody): Promise<ArpMessage[]> {
    const rec = this.children.get(childRunId);
    if (rec === undefined) fail("not_found", "child run not found");
    if (rec.status !== "running") return [];
    rec.status = outcome as ChildRecord["status"];
    if (output !== undefined) rec.output = deepClone(output);
    if (error !== undefined) rec.error = deepClone(error);
    await this.settleChildDischarge(rec);
    await this.appendHistory("child.completed.completed", "", { child_run_id: childRunId, outcome }, []);
    const params: Record<string, unknown> = { child_run_id: childRunId, outcome };
    if (output !== undefined) params["output"] = deepClone(output);
    if (error !== undefined) params["error"] = deepClone(error);
    const out: ArpMessage[] = [this.buildNotification("child.completed", params)];
    for (const w of [...this.waits.values()]) {
      if (w.kind === "run.await" && w.child_run_id === childRunId && w.status === "pending") {
        w.status = "resolved";
        out.push(...(await this.resolveWaitWithRaceLosers(w)));
      }
    }
    this.deriveRunStateFromPendingWaits();
    return out;
  }

  async completeChild(childRunId: string | null, outcome: "completed" | "failed" | "cancelled", output?: unknown, error?: ArpErrorBody): Promise<ArpMessage[]> {
    const id = childRunId ?? [...this.children.keys()].find((k) => this.children.get(k)?.status === "running");
    if (id === undefined) fail("not_found", "no running child run");
    return this.completeChildInternal(id, outcome, output, error);
  }

  private async dispatchContinueAsNew(params: Record<string, unknown>, labels: string[], stepPath: string): Promise<Record<string, unknown>> {
    if (!("state" in params)) fail("invalid_argument", "run.continue_as_new requires state");
    const carry = asRecord(params["carry"]);
    if (typeof carry["memory"] !== "boolean" || typeof carry["budget"] !== "boolean") {
      fail("invalid_argument", "run.continue_as_new requires carry {memory:boolean, budget:boolean}");
    }
    const oldRunId = this.runId;
    const oldRunKey = this.runKey;
    const newRunId = this.idGen();
    const nextSegmentSeq = this.segmentSeq + 1;
    const successorRunKey: RunKey = {
      tenantKind: this.config.tenantKind,
      tenantId: this.config.tenantId,
      runId: newRunId,
    };
    const expectedLastSeq = await this.ensureLastSeq();
    const closeDraft = {
      kind: "run.continued_as_new",
      step_path: stepPath,
      payload: {
        segment_seq: this.segmentSeq,
        successor_run_id: newRunId,
        carry: { memory: carry["memory"], budget: carry["budget"] },
      },
      command_fingerprint: this.fingerprintFor("run.continue_as_new", stepPath, params),
      labels: [...labels],
      recorded_at: this.clock.nowIso(),
    };
    const headerDraft = {
      kind: "segment.header",
      step_path: "",
      payload: {
        chain_id: this.chainId,
        segment_seq: nextSegmentSeq,
        predecessor_run_id: oldRunId,
        state: deepClone(params["state"]),
        carry: { memory: carry["memory"], budget: carry["budget"] },
        started_at: this.clock.nowIso(),
      },
      labels: [] as string[],
      recorded_at: this.clock.nowIso(),
    };
    // Atomic segment close (04 §8.2/R-6): close event + successor segment
    // (+ E[0] header) commit together when the store supports it (PG:
    // one transaction; in-memory: one synchronous block). Stores without
    // the atomic method fall back to the sequential pair.
    if (this.depsHistory.closeSegmentAndCreateSuccessor !== undefined) {
      try {
        await this.depsHistory.closeSegmentAndCreateSuccessor(oldRunKey, {
          closeEvent: closeDraft,
          successorRunKey,
          successor: {
            chainId: this.chainId,
            segmentSeq: nextSegmentSeq,
            predecessorRunId: oldRunId,
            createdAt: this.clock.nowIso(),
          },
          successorHeader: headerDraft,
          expectedLastSeq,
          predecessorSegmentSeq: this.segmentSeq,
        });
      } catch (err) {
        if (err instanceof HistoryConflictError) {
          fail("conflict", "history append conflicted with a concurrent append", { subcode: "history_conflict" });
        }
        throw err;
      }
      this.lastSeqCache = expectedLastSeq + 1;
    } else {
      await this.appendHistory(
        "run.continued_as_new",
        stepPath,
        { segment_seq: this.segmentSeq, successor_run_id: newRunId },
        labels,
        this.fingerprintFor("run.continue_as_new", stepPath, params),
      );
      await this.depsHistory.createSegment(successorRunKey, {
        chainId: this.chainId,
        segmentSeq: nextSegmentSeq,
        predecessorRunId: oldRunId,
        createdAt: this.clock.nowIso(),
      });
      await this.depsHistory.append(successorRunKey, [headerDraft], {
        expectedLastSeq: -1,
        chainId: this.chainId,
        segmentSeq: nextSegmentSeq,
        nowIso: this.clock.nowIso(),
      });
    }
    // Carry rules (04 §15.3): pending timers keep timer_id under the
    // successor run id; buffered signals, saga registrations and
    // pending approval/input entities carry on this coordinator (the
    // successor session re-attaches by wait_id derivation); open budget
    // reservations settle/release at close with the balance carrying
    // iff carry.budget. Per-segment step counters restart.
    try {
      await this.timerStore.moveRun(oldRunKey, newRunId);
    } catch {
      this.auditHost("timer_carry_failed", { new_run_id: newRunId });
    }
    this.signalHub?.unregister(this);
    this.dedupe.aliasRun(oldRunId, newRunId);
    this.predecessorRunId = oldRunId;
    this.segmentSeq = nextSegmentSeq;
    this.successorRunId = newRunId;
    this.runId = newRunId;
    this.attempt = 1;
    this.lastSeqCache = null;
    this.manualPark = false;
    this.stepCounters.clear();
    this.steps.clear();
    this.signalHub?.register(this);
    assertTransition("running", "continued_as_new");
    this._runState = "continued_as_new";
    this.terminated = true;
    // Settle/release open reservations at close (balance carries iff carry.budget).
    // M5: performed against the BudgetLedger port (old run account released;
    // successor account copied when carrying, fresh when not).
    try {
      await this.callBudget("close releaseAll", () => this.budgetLedger.releaseAll(oldRunKey));
      if (carry["budget"] === true) {
        this.budget = await this.callBudget("close copyAccount", () => this.budgetLedger.copyAccount(oldRunKey, successorRunKey));
      } else {
        await this.callBudget("close resetAccount", () =>
          this.budgetLedger.resetAccount(successorRunKey, { currency: this.currency, totalMinor: this.initialBudgetTotal }),
        );
        this.budget = { currency: this.currency, total_minor: this.initialBudgetTotal, reserved_minor: 0, spent_minor: 0, reservations: [] };
      }
      this.ledgerReady = Promise.resolve(this.budget);
    } catch (err) {
      this.auditHost("budget_carry_failed", { error: err instanceof HostError ? err.body.code : "unknown" });
      this.budget.reservations = [];
      this.budget.reserved_minor = 0;
      if (carry["budget"] === false) {
        this.budget = { currency: this.currency, total_minor: this.initialBudgetTotal, reserved_minor: 0, spent_minor: 0, reservations: [] };
      }
      this.ledgerReady = null;
    }
    // Memory carry (M4): contents stay in the MemoryStore (§8.3) and need no
    // segment action — the `run` namespace is keyed by chain_id and the
    // user/agent/team scopes are segment-independent, so the successor
    // resolves the same scopes through its own run_context. carry.memory
    // === false is not yet honoured as a scope-narrowing instruction (M4
    // records the flag only; narrowing is a successor-policy follow-up).
    this.sessionState = "awaiting_successor";
    this.auditHost("run_continue_as_new", { new_run_id: newRunId });
    return { new_run_id: newRunId };
  }
}





