/**
 * Layer 1 agent context (05 App.C freeze, M2 minimal surface):
 * input/meta/abortSignal, deterministic now/random/uuid, step with replay
 * memoization, tools.call, model.generate/object (bounded repair),
 * status.set/log, query.register. Timers/signals/memory/artifacts/
 * approvals/children/sagas/budgets/secrets/checkpoint primitives are
 * honest `unsupported` stubs in M2 (milestones M3–M5) — never faked.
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
 */
import { createDetRandom, fingerprintCommand, sha256Hex, type DetRandom } from "@agentstore/arp-spec";
import {
  AgentStoreError,
  CancelledError,
  InvalidArgumentError,
  ModelFailedError,
  ModelOutputInvalidError,
  NondeterminismError,
  PermissionDeniedError,
  ToolFailedError,
  UnsupportedError,
  agentErrorFromWire,
} from "./errors.js";
import type { ArpSession } from "./client.js";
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

/** Full M2 AgentContext surface (unsupported primitives throw honestly). */
export interface AgentContext<I> {
  readonly input: I;
  readonly meta: RunMetaLike;
  readonly abortSignal: AbortSignal;
  now(): number;
  random(): number;
  uuid(): string;
  step<T>(name: string, fn: (stepCtx: StepContext) => Promise<T> | T, opts?: StepOptions): Promise<T>;
  readonly tools: { call<I2, O2>(ref: ToolRef<I2, O2>, input: I2, opts?: ToolCallOptions): Promise<O2> };
  readonly model: ModelLike;
  readonly status: { set(args: { title: string; detail?: string; stepPath?: string }): void };
  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void;
  readonly query: { register(name: string, handler: QueryHandler): void };
  readonly history: { usage(): HistoryUsage };
  // --- M3–M5 primitives: honest unsupported stubs in M2 ---
  sleep(ms: number): Promise<never>;
  sleepUntil(at: number | string): Promise<never>;
  waitFor(...args: unknown[]): Promise<never>;
  saga(name: string, fn: () => Promise<unknown>, opts: { compensate: (result: unknown) => Promise<void> }): Promise<never>;
  parallel(...args: unknown[]): Promise<never>;
  scope(...args: unknown[]): Promise<never>;
  shield(...args: unknown[]): Promise<never>;
  readonly budget: { reserve(amountMinor: number, label: string): Promise<never>; readonly remaining: Promise<never> };
  readonly memory: Record<string, never>;
  readonly artifacts: Record<string, never>;
  readonly approval: { request(...args: unknown[]): Promise<never> };
  readonly signals: Record<string, never>;
  spawnChild(...args: unknown[]): Promise<never>;
  callAgent(...args: unknown[]): Promise<never>;
  readonly secrets: { get(...args: unknown[]): Promise<never> };
  checkpoint(state: unknown): Promise<never>;
  continueAsNew(...args: unknown[]): Promise<never>;
  patched(markerId: string): never;
  readonly metrics: { emit(...args: unknown[]): void };
  notifyUser(...args: unknown[]): Promise<never>;
  requestInput(...args: unknown[]): Promise<never>;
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
  return new UnsupportedError(`ctx.${primitive} is not available in SDK M2 (lands in M3–M5)`, {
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
}

export class AgentContextImpl<I> implements AgentContext<I> {
  readonly input: I;
  readonly meta: RunMetaLike;
  readonly abortSignal: AbortSignal;
  readonly tools: AgentContext<I>["tools"];
  readonly model: ModelLike;
  readonly status: AgentContext<I>["status"];
  readonly history: AgentContext<I>["history"];
  readonly query: AgentContext<I>["query"];

  private readonly session: ArpSession;
  private readonly runId: string;
  private readonly chainId: string;
  private readonly segmentSeq: number;
  private readonly detRandom: DetRandom;
  private readonly abortController: AbortController;
  private readonly recordingEnabled: boolean;
  private readonly historyReadable: boolean;
  private readonly declaredTiers: readonly string[] | undefined;
  private readonly declaredTools: readonly ToolRef<unknown, unknown>[] | undefined;
  private readonly limits: Record<string, unknown>;

  private queue: RecordedCommand[] = [];
  private replayIndex = 0;
  private ordinalCounters = new Map<string, number>();
  private pathStack: string[] = [""];
  private drawStack: number[] = [0];
  private anchorMs: number | null;
  private lastKnownEventId = -1;
  private historyEventCount = 0;
  private historyBytes = 0;
  private readonly queryHandlers = new Map<string, QueryHandler>();
  private anchorRefreshInFlight: Promise<void> | null = null;

  constructor(deps: AgentContextDeps) {
    this.session = deps.session;
    this.input = deps.input as I;
    this.abortController = deps.abortController;
    this.abortSignal = deps.abortController.signal;
    this.limits = deps.limits;
    this.declaredTiers = deps.tiers;
    this.declaredTools = deps.tools;

    const rc = deps.runContext;
    this.runId = typeof rc["run_id"] === "string" ? rc["run_id"] : (deps.session.runId ?? "");
    const agentId = typeof rc["agent_id"] === "string" ? rc["agent_id"] : "";
    const agentVersion = typeof rc["agent_version"] === "string" ? rc["agent_version"] : "";
    const source = typeof rc["source"] === "string" ? rc["source"] : "developer_test";
    const attempt = typeof rc["attempt"] === "number" ? rc["attempt"] : (deps.session.attempt ?? 1);
    this.chainId = typeof rc["chain_id"] === "string" ? rc["chain_id"] : this.runId;
    this.segmentSeq = typeof rc["segment_seq"] === "number" ? rc["segment_seq"] : 0;
    const executionMode = typeof rc["execution_mode"] === "string" ? rc["execution_mode"] : "durable";
    const grantedScopes = Array.isArray(rc["granted_scopes"]) ? (rc["granted_scopes"] as string[]) : [];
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
    };
    this.query = {
      register(name: string, handler: QueryHandler): void {
        self.queryHandlers.set(name, handler);
      },
    };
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
    const top = this.drawStack.length - 1;
    this.drawStack[top] = (this.drawStack[top] ?? 0) + 1;
  }

  private consumeDraws(count: number): void {
    for (let i = 0; i < count; i += 1) this.detRandom.nextFloat();
  }

  // ------------------------------------------------------------ internal state

  private currentPath(): string {
    return this.pathStack[this.pathStack.length - 1] ?? "";
  }

  private nextOrdinal(stepPath: string, opFamily: string): number {
    const key = `${stepPath} ${opFamily}`;
    const next = this.ordinalCounters.get(key) ?? 0;
    this.ordinalCounters.set(key, next + 1);
    return next;
  }

  private bumpOrdinal(stepPath: string, opFamily: string, ordinal: number): void {
    const key = `${stepPath} ${opFamily}`;
    const current = this.ordinalCounters.get(key) ?? 0;
    if (ordinal + 1 > current) this.ordinalCounters.set(key, ordinal + 1);
  }

  /** R-4 default derivation: H(chain_id | segment_seq | step_path | op_family | ordinal). */
  private deriveKey(opFamily: string, stepPath: string): string {
    const ordinal = this.nextOrdinal(stepPath, opFamily);
    return sha256Hex(
      Buffer.from([this.chainId, String(this.segmentSeq), stepPath, opFamily, String(ordinal)].join("|"), "utf8"),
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
    if (this.anchorMs === null && events.length > 0) {
      const first = events[0];
      if (first !== undefined) this.anchorMs = eventTimeMs(first);
    }
  }

  private noteHistoryEvent(ev: HistoryEventLike): void {
    this.historyEventCount += 1;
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
    if (entry.ordinal !== undefined) this.bumpOrdinal(entry.step_path, entry.type, entry.ordinal);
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
    await this.session.request(
      "history.append",
      { events: [{ kind: "command.scheduled", step_path: stepPath, payload }] },
      { stepPath, idempotencyKey: this.deriveKey("history.append", stepPath), signal: this.abortSignal },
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
  ): Promise<T> {
    const fingerprint = this.fingerprintFor(type, stepPath, target);
    if (this.replayIndex < this.queue.length) {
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
      await this.recordCommand({ type, step_path: stepPath, fingerprint, result });
      await this.refreshAnchor();
      return result;
    } catch (err) {
      const agentErr = err instanceof AgentStoreError ? err : new AgentStoreError("internal", err instanceof Error ? err.message : String(err), { cause: err });
      await this.recordCommand({ type, step_path: stepPath, fingerprint, error: agentErr.toWireBody() }).catch(() => undefined);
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
    if (this.replayIndex < this.queue.length) {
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
    this.pathStack.push(stepPath);
    this.drawStack.push(0);
    let result: T | undefined;
    let failure: AgentStoreError | null = null;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          result = await fn(stepCtx);
          failure = null;
          break;
        } catch (err) {
          const agentErr = err instanceof AgentStoreError ? err : new StepFailedError(`step "${name}" failed`, { cause: err });
          failure = agentErr;
          const code = agentErr.code;
          if (attempt >= maxAttempts || nonRetryable.has(code) || !agentErr.retryable) {
            // Terminal for this M2 step execution (retries exhausted or non-retryable).
            if (attempt < maxAttempts && agentErr.retryable && !nonRetryable.has(code)) {
              continue;
            }
            break;
          }
          // Retryable and attempts remain: re-execute fn (M2: no durable delay).
        }
      }
    } finally {
      this.pathStack.pop();
      const draws = this.drawStack.pop() ?? 0;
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
    if (failure !== null) throw failure;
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

  // ------------------------------------------------------------ unsupported stubs (M3–M5)

  async sleep(): Promise<never> {
    throw unsupportedNow("sleep");
  }

  async sleepUntil(): Promise<never> {
    throw unsupportedNow("sleepUntil");
  }

  async waitFor(): Promise<never> {
    throw unsupportedNow("waitFor");
  }

  async saga(): Promise<never> {
    throw unsupportedNow("saga");
  }

  async parallel(): Promise<never> {
    throw unsupportedNow("parallel");
  }

  async scope(): Promise<never> {
    throw unsupportedNow("scope");
  }

  async shield(): Promise<never> {
    throw unsupportedNow("shield");
  }

  get budget(): AgentContext<I>["budget"] {
    return {
      reserve: async (): Promise<never> => {
        throw unsupportedNow("budget.reserve");
      },
      get remaining(): Promise<never> {
        throw unsupportedNow("budget.remaining");
      },
    };
  }

  get memory(): Record<string, never> {
    return memoryStub();
  }

  get artifacts(): Record<string, never> {
    return artifactsStub();
  }

  get approval(): AgentContext<I>["approval"] {
    return {
      request: async (): Promise<never> => {
        throw unsupportedNow("approval.request");
      },
    };
  }

  get signals(): Record<string, never> {
    return signalsStub();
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

  async checkpoint(): Promise<never> {
    throw unsupportedNow("checkpoint");
  }

  async continueAsNew(): Promise<never> {
    throw unsupportedNow("continueAsNew");
  }

  patched(): never {
    throw unsupportedNow("patched");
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

  async requestInput(): Promise<never> {
    throw unsupportedNow("requestInput");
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

function signalsStub(): Record<string, never> {
  const fail = async (): Promise<never> => {
    throw unsupportedNow("signal.*");
  };
  return { send: fail, waitFor: fail } as unknown as Record<string, never>;
}

export { CancelledError };
