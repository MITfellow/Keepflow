/**
 * Tool engine + native wire server.
 *
 * Wire (JSON-shaped messages over any MessageChannel):
 *   request  {type:"tool.call", id, params:{tool_id|name, args,
 *             idempotency_key?, deadline_ms?|timeout_ms?|deadline?,
 *             labels?, dry_run?}}
 *   request  {type:"tools.list", id, params?}
 *   success  {type:"tool.result", id, tool_id, result, costMinor?,
 *             dry_run?, simulated?, replayed?}
 *   error    {type:"tool.error", id, tool_id?, error:{code, message,
 *             fields?[{path,message}]}}
 *   notify   {type:"tool.progress", id:callId, tool_id, percent?, message?}
 *   notify   {type:"tool.chunk", id:callId, tool_id, chunk}
 * (`type` is accepted as `kind`/`method` too; every outgoing message also
 * carries `kind` equal to `type`.)
 *
 * `deadline_ms` (and its alias `timeout_ms`) is a RELATIVE budget in ms
 * from receipt. `deadline` is an absolute epoch-ms/ISO deadline (ARP meta
 * style) and wins whenever it is earlier. The effective deadline is the
 * minimum of the caller's budget, the tool's timeoutMs, and the server
 * default. On expiry the handler's AbortSignal fires and the call fails
 * `deadline_exceeded` even if the handler ignores the signal.
 *
 * Unknown tools answer `not_found` (existence is not hidden here: the
 * Gateway, not the tool server, is the trust boundary — see README).
 */
import { createHash } from "node:crypto";
import {
  normalizeDryRun,
  ToolServerError,
  toolListEntry,
  type AnyToolDef,
  type SchemaLike,
  type ToolDef,
  type ToolFieldIssue,
  type ToolHandlerContext,
  type ToolListEntry,
} from "./define.js";
import { InMemoryIdempotencyStore, type IdempotencyStore, type StoredToolResult } from "./idempotency.js";
import type { MessageChannel } from "./channel.js";

export interface ToolAuthorizationInfo {
  toolName: string;
  args: unknown;
  labels: readonly string[];
  idempotencyKey: string | null;
  dryRun: boolean;
}

export interface ToolEngineOptions {
  idempotencyStore?: IdempotencyStore;
  defaultTimeoutMs?: number;
  /** Defense-in-depth hook; the Gateway remains the real control point. */
  authorize?: (info: ToolAuthorizationInfo) => boolean | Promise<boolean>;
  now?: () => number;
  onProgressError?: (err: unknown) => void;
}

export interface ToolInvocation {
  toolName: string;
  args: unknown;
  idempotencyKey?: string | null;
  /** Relative budget ms from receipt (deadline_ms/timeout_ms). */
  timeoutMs?: number;
  /** Absolute deadline: epoch ms or ISO string. */
  deadline?: number | string;
  labels?: readonly string[];
  dryRun?: boolean;
}

export interface ToolExecutionOutcome {
  result: unknown;
  costMinor?: number;
  dryRun: boolean;
  simulated: boolean;
  replayed: boolean;
}

export interface ToolEngineHooks {
  onProgress?: (evt: { percent?: number; message?: string }) => Promise<void> | void;
  onChunk?: (chunk: unknown) => Promise<void> | void;
}

export interface ToolPerStats {
  calls: number;
  executions: number;
  replays: number;
  errors: number;
  nonIdempotentExecutions: number;
}

export interface ToolServerStats {
  totalCalls: number;
  handlerExecutions: number;
  dryRunExecutions: number;
  simulatedDryRuns: number;
  replays: number;
  errors: number;
  nonIdempotentExecutions: number;
  warnings: { non_idempotent_execution: number };
  perTool: Record<string, ToolPerStats>;
}

/** Registry + execution engine shared by the native server and MCP expose. */
export class ToolEngine {
  private readonly registry = new Map<string, AnyToolDef>();
  private readonly store: IdempotencyStore;
  private readonly defaultTimeoutMs?: number;
  private readonly authorizeFn?: ToolEngineOptions["authorize"];
  private readonly now: () => number;
  private readonly onProgressError?: ToolEngineOptions["onProgressError"];
  private readonly inflight = new Map<string, Promise<ToolExecutionOutcome>>();
  private readonly counters: ToolServerStats = {
    totalCalls: 0,
    handlerExecutions: 0,
    dryRunExecutions: 0,
    simulatedDryRuns: 0,
    replays: 0,
    errors: 0,
    nonIdempotentExecutions: 0,
    warnings: { non_idempotent_execution: 0 },
    perTool: {},
  };

  constructor(tools: readonly AnyToolDef[], opts: ToolEngineOptions = {}) {
    for (const tool of tools) {
      if (this.registry.has(tool.name)) {
        throw new TypeError(`duplicate tool name: ${JSON.stringify(tool.name)}`);
      }
      this.registry.set(tool.name, tool);
    }
    this.store = opts.idempotencyStore ?? new InMemoryIdempotencyStore();
    this.defaultTimeoutMs = opts.defaultTimeoutMs;
    this.authorizeFn = opts.authorize;
    this.now = opts.now ?? Date.now;
    this.onProgressError = opts.onProgressError;
  }

  listTools(): ToolListEntry[] {
    return [...this.registry.values()].map((t) => toolListEntry(t));
  }

  get(name: string): AnyToolDef | undefined {
    return this.registry.get(name);
  }

  stats(): ToolServerStats {
    const perTool: Record<string, ToolPerStats> = {};
    for (const [name, s] of Object.entries(this.counters.perTool)) perTool[name] = { ...s };
    return { ...this.counters, warnings: { ...this.counters.warnings }, perTool };
  }

  /**
   * Execute one invocation. Throws ToolServerError (typed codes) on any
   * failure; input is validated before the handler is ever invoked.
   * `registerController` lets a transport abort in-flight calls on close.
   */
  async execute(
    inv: ToolInvocation,
    hooks: ToolEngineHooks = {},
    registerController?: (controller: AbortController) => (() => void) | void,
  ): Promise<ToolExecutionOutcome> {
    const def = this.registry.get(inv.toolName);
    this.counters.totalCalls += 1;
    if (def !== undefined) this.perTool(def.name).calls += 1;
    try {
      if (def === undefined) {
        throw new ToolServerError("not_found", `unknown tool: ${inv.toolName}`);
      }
      const labels = inv.labels ?? [];
      const idempotencyKey = inv.idempotencyKey ?? null;
      const dryRun = inv.dryRun ?? false;
      if (this.authorizeFn !== undefined) {
        const allowed = await this.authorizeFn({ toolName: def.name, args: inv.args, labels, idempotencyKey, dryRun });
        if (!allowed) throw new ToolServerError("permission_denied", `tool call denied for: ${def.name}`);
      }

      // Effective deadline: min(absolute, relative budgets, tool, default).
      const startMs = this.now();
      let deadlineAbs: number | null = null;
      const consider = (candidate: number | null): void => {
        if (candidate !== null && Number.isFinite(candidate)) {
          deadlineAbs = deadlineAbs === null ? candidate : Math.min(deadlineAbs, candidate);
        }
      };
      if (inv.deadline !== undefined) {
        const parsed = typeof inv.deadline === "number" ? inv.deadline : Date.parse(inv.deadline);
        if (!Number.isFinite(parsed)) {
          throw new ToolServerError("invalid_argument", "deadline is not a valid epoch-ms/ISO timestamp", {
            fields: [{ path: "deadline", message: "deadline must be epoch milliseconds or an ISO timestamp" }],
          });
        }
        consider(parsed);
      }
      for (const rel of [inv.timeoutMs, def.timeoutMs, this.defaultTimeoutMs]) {
        if (rel !== undefined) consider(startMs + rel);
      }
      if (deadlineAbs !== null && deadlineAbs <= startMs) {
        throw new ToolServerError("deadline_exceeded", `deadline for ${def.name} already passed`);
      }

      // Idempotency tier contract (sdk-ts context.ts): a keyed tier called
      // without a key is a caller bug, surfaced before any execution.
      if (def.idempotency === "idempotent_with_key" && idempotencyKey === null && !dryRun) {
        throw new ToolServerError("invalid_argument", `tool ${def.name} is idempotent_with_key and requires an idempotency_key`, {
          fields: [{ path: "idempotency_key", message: "idempotency_key is required for idempotent_with_key tools" }],
        });
      }

      // Boundary validation: handler never runs on invalid input.
      const parsedInput = def.input.safeParse(inv.args);
      if (!parsedInput.success) {
        throw new ToolServerError("invalid_argument", `input for ${def.name} failed validation`, {
          fields: mapIssues(parsedInput.error.issues),
        });
      }
      const input: unknown = parsedInput.data;

      // Dry-run never reads/writes the idempotency store and never mutates
      // through the main handler (see runHandler dry-run policy below).
      // L-6: the store key includes an args fingerprint, so reusing a key
      // with DIFFERENT arguments executes instead of replaying the wrong
      // result (tenant/run scoping remains the Gateway's job).
      const storeKey =
        !dryRun && idempotencyKey !== null && def.idempotency !== "non_idempotent"
          ? JSON.stringify([def.name, idempotencyKey, argsFingerprint(input)])
          : null;

      if (storeKey !== null) {
        const stored = await this.store.get(storeKey);
        if (stored !== undefined) {
          this.counters.replays += 1;
          this.perTool(def.name).replays += 1;
          const replayed: ToolExecutionOutcome = { result: stored.result, dryRun: false, simulated: false, replayed: true };
          if (stored.costMinor !== undefined) replayed.costMinor = stored.costMinor;
          return replayed;
        }
        const pending = this.inflight.get(storeKey);
        if (pending !== undefined) {
          const shared = await pending;
          this.counters.replays += 1;
          this.perTool(def.name).replays += 1;
          return { ...shared, replayed: true };
        }
      }

      const run = this.runHandler(def, input, {
        labels,
        idempotencyKey,
        deadlineAbs,
        dryRun,
        hooks,
        registerController,
      });

      if (storeKey !== null) {
        this.inflight.set(storeKey, run);
        try {
          const outcome = await run;
          if (!outcome.dryRun) {
            const stored: StoredToolResult = { result: outcome.result };
            if (outcome.costMinor !== undefined) stored.costMinor = outcome.costMinor;
            await this.store.set(storeKey, stored);
          }
          return outcome;
        } finally {
          this.inflight.delete(storeKey);
        }
      }
      return run;
    } catch (err) {
      this.counters.errors += 1;
      if (def !== undefined) this.perTool(def.name).errors += 1;
      throw toToolError(err, def?.name);
    }
  }

  private perTool(name: string): ToolPerStats {
    let entry = this.counters.perTool[name];
    if (entry === undefined) {
      entry = { calls: 0, executions: 0, replays: 0, errors: 0, nonIdempotentExecutions: 0 };
      this.counters.perTool[name] = entry;
    }
    return entry;
  }

  private async runHandler(
    def: AnyToolDef,
    input: unknown,
    opts: {
      labels: readonly string[];
      idempotencyKey: string | null;
      deadlineAbs: number | null;
      dryRun: boolean;
      hooks: ToolEngineHooks;
      registerController?: (controller: AbortController) => (() => void) | void;
    },
  ): Promise<ToolExecutionOutcome> {
    const dry = normalizeDryRun(def as ToolDef<unknown, unknown>);
    let handler: AnyToolDef["handler"] = def.handler;
    let simulated = false;
    if (opts.dryRun) {
      if (dry !== undefined) {
        handler = dry.handler;
        simulated = dry.simulated;
      } else if (def.risk === "read") {
        handler = def.handler; // read-only: executing is the dry run
      } else {
        this.counters.dryRunExecutions += 1;
        this.counters.simulatedDryRuns += 1;
        return { result: { dry_run: true, simulated: true }, dryRun: true, simulated: true, replayed: false };
      }
    }

    this.counters.handlerExecutions += 1;
    this.perTool(def.name).executions += 1;
    if (opts.dryRun) this.counters.dryRunExecutions += 1;
    if (def.idempotency === "non_idempotent" && !opts.dryRun) {
      this.counters.nonIdempotentExecutions += 1;
      this.counters.warnings.non_idempotent_execution += 1;
      this.perTool(def.name).nonIdempotentExecutions += 1;
    }

    const controller = new AbortController();
    const unregisterController = opts.registerController?.(controller);
    // Ordered notification queue: progress/chunk sends are serialized so a
    // later yield/result can never overtake an earlier notification.
    let sendChain: Promise<void> = Promise.resolve();
    const enqueue = (fn: () => Promise<void> | void): void => {
      sendChain = sendChain.then(async () => {
        try {
          await fn();
        } catch (err) {
          this.onProgressError?.(err);
        }
      });
    };
    const ctx: ToolHandlerContext = {
      toolName: def.name,
      toolId: def.name,
      idempotencyKey: opts.idempotencyKey,
      deadline: opts.deadlineAbs,
      deadlineMs: opts.deadlineAbs,
      dryRun: opts.dryRun,
      signal: controller.signal,
      labels: opts.labels,
      progress(percent?: number | string, message?: string): void {
        let pct: number | undefined;
        let msg: string | undefined;
        if (typeof percent === "number") {
          pct = percent;
          msg = message;
        } else if (typeof percent === "string") {
          msg = message !== undefined ? `${percent} ${message}` : percent;
        }
        enqueue(async () => {
          await opts.hooks.onProgress?.({ percent: pct, message: msg });
        });
      },
      emitChunk(chunk: unknown): void {
        enqueue(async () => {
          await opts.hooks.onChunk?.(chunk);
        });
      },
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectTimeout: ((err: ToolServerError) => void) | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    // The race below subscribes to timeoutPromise; this branch only keeps a
    // late rejection after a won race from surfacing as unhandled.
    void timeoutPromise.catch(() => undefined);
    if (opts.deadlineAbs !== null) {
      const remaining = Math.max(0, opts.deadlineAbs - this.now());
      timer = setTimeout(() => {
        controller.abort();
        rejectTimeout?.(new ToolServerError("deadline_exceeded", `deadline exceeded for ${def.name}`));
      }, remaining);
    }

    try {
      const raw = handler(ctx, input);
      const awaited: unknown = await raceWithTimeout(raw, timeoutPromise, controller);
      const finalRaw = isAsyncIterable(awaited) || isIterable(awaited)
        ? await drainStream(awaited, def, enqueue, timeoutPromise, controller, opts.hooks)
        : awaited;
      await sendChain;
      const unwrapped = unwrapOutcome(finalRaw, def.output);
      const parsedOutput = def.output.safeParse(unwrapped.result);
      if (!parsedOutput.success) {
        throw new ToolServerError("tool_failed", `output of ${def.name} failed validation`, {
          fields: mapIssues(parsedOutput.error.issues),
        });
      }
      const outcome: ToolExecutionOutcome = {
        result: parsedOutput.data,
        dryRun: opts.dryRun,
        simulated: opts.dryRun && simulated,
        replayed: false,
      };
      if (unwrapped.costMinor !== undefined) outcome.costMinor = unwrapped.costMinor;
      return outcome;
    } catch (err) {
      if (controller.signal.aborted && err instanceof ToolServerError && err.code === "deadline_exceeded") throw err;
      if (controller.signal.aborted && isAbortLike(err)) {
        throw new ToolServerError("deadline_exceeded", `deadline exceeded for ${def.name}`);
      }
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      unregisterController?.();
    }
  }
}

/** L-6: stable args fingerprint (sorted keys) so key reuse with different
 *  arguments cannot replay another call's result. */
function argsFingerprint(input: unknown): string {
  return createHash("sha256").update(stableStringify(input), "utf8").digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s;
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const parts = Object.keys(rec)
    .sort()
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`);
  return `{${parts.join(",")}}`;
}

function mapIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): ToolFieldIssue[] {
  return issues.map((issue) => ({
    path: issue.path.map((seg) => String(seg)).join("."),
    message: issue.message,
  }));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isAbortLike(err: unknown): boolean {
  return isRecord(err) && (err["name"] === "AbortError" || err["code"] === "ABORT_ERR");
}

function toToolError(err: unknown, toolName: string | undefined): ToolServerError {
  if (err instanceof ToolServerError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ToolServerError("tool_failed", toolName !== undefined ? `${toolName} failed: ${message}` : message, { cause: err });
}

function isAsyncIterable(v: unknown): v is AsyncIterable<unknown> {
  return typeof v === "object" && v !== null && Symbol.asyncIterator in v;
}

function isIterable(v: unknown): v is Iterable<unknown> {
  // Arrays/Maps/Sets/typed arrays are legitimate OUTPUT values, never streams.
  return (
    typeof v === "object" &&
    v !== null &&
    !(v instanceof Error) &&
    !Array.isArray(v) &&
    !(v instanceof Map) &&
    !(v instanceof Set) &&
    !(v instanceof Uint8Array) &&
    Symbol.iterator in v
  );
}

async function raceWithTimeout<T>(value: T | Promise<T>, timeoutPromise: Promise<never>, controller: AbortController): Promise<T> {
  const promise = Promise.resolve(value as Promise<T>);
  if (controller.signal.aborted) {
    throw new ToolServerError("deadline_exceeded", "deadline exceeded");
  }
  // race() subscribes to both; with no deadline the timeout promise simply
  // never settles and the handler wins.
  return Promise.race([promise, timeoutPromise]) as Promise<T>;
}

/** Drain a generator handler, forwarding each yield in order. Returns its final value. */
async function drainStream(
  stream: AsyncIterable<unknown> | Iterable<unknown>,
  def: AnyToolDef,
  enqueue: (fn: () => Promise<void> | void) => void,
  timeoutPromise: Promise<never>,
  controller: AbortController,
  hooks: ToolEngineHooks,
): Promise<unknown> {
  const sendAndWait = async (fn: () => Promise<void> | void): Promise<void> => {
    let done!: () => void;
    const waited = new Promise<void>((resolve) => {
      done = resolve;
    });
    enqueue(async () => {
      try {
        await fn();
      } finally {
        done();
      }
    });
    await waited;
  };

  const forward = async (yielded: unknown): Promise<void> => {
    if (isStreamEvent(yielded)) {
      if (yielded.percent !== undefined || yielded.message !== undefined) {
        const pct = yielded.percent;
        const msg = yielded.message;
        await sendAndWait(async () => {
          await hooks.onProgress?.({ percent: pct, message: msg });
        });
      }
      if ("chunk" in yielded) {
        const chunk = yielded.chunk;
        await sendAndWait(async () => {
          await hooks.onChunk?.(chunk);
        });
      }
      return;
    }
    await sendAndWait(async () => {
      await hooks.onChunk?.(yielded);
    });
  };

  if (isAsyncIterable(stream)) {
    const iterator = stream[Symbol.asyncIterator]();
    try {
      for (;;) {
        if (controller.signal.aborted) {
          try {
            await iterator.return?.();
          } catch {
            // Best-effort stop; deadline error below is authoritative.
          }
          throw new ToolServerError("deadline_exceeded", `deadline exceeded for ${def.name}`);
        }
        const step = await Promise.race([iterator.next(), timeoutPromise]);
        if (step.done) return step.value;
        await forward(step.value);
      }
    } catch (err) {
      if (controller.signal.aborted && isAbortLike(err)) {
        throw new ToolServerError("deadline_exceeded", `deadline exceeded for ${def.name}`);
      }
      throw err;
    }
  }
  const iterator = (stream as Iterable<unknown>)[Symbol.iterator]();
  for (;;) {
    if (controller.signal.aborted) {
      try {
        iterator.return?.();
      } catch {
        // Best-effort stop; deadline error below is authoritative.
      }
      throw new ToolServerError("deadline_exceeded", `deadline exceeded for ${def.name}`);
    }
    const step = iterator.next();
    if (step.done) return step.value;
    await forward(step.value);
  }
}

function isStreamEvent(v: unknown): v is { chunk?: unknown; percent?: number; message?: string } {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 0) return false;
  return keys.every((k) => k === "chunk" || k === "percent" || k === "message");
}

/**
 * Unwrap a `{result, costMinor?}` outcome. A bare `{result}` object whose
 * whole value validates against the output schema is treated as the output
 * itself (output shapes containing a `result` field stay usable); an
 * explicit numeric costMinor always marks the wrapper form.
 */
function unwrapOutcome(raw: unknown, output: SchemaLike<unknown>): { result: unknown; costMinor?: number } {
  if (!isRecord(raw) || !("result" in raw)) return { result: raw };
  const keys = Object.keys(raw);
  if (!keys.every((k) => k === "result" || k === "costMinor")) return { result: raw };
  const cost = raw["costMinor"];
  if (typeof cost === "number") return { result: raw["result"], costMinor: cost };
  if (output.safeParse(raw).success) return { result: raw };
  return { result: raw["result"] };
}

// ---------------------------------------------------------------- wire server

export interface ServeToolServerOptions extends ToolEngineOptions {}

export interface ToolServerHandle {
  close(): Promise<void>;
  stats(): ToolServerStats;
  listTools(): ToolListEntry[];
  /** Settles when the transport loop ends; rejects on a framing/transport error. */
  done: Promise<void>;
}

interface WireRequest {
  id: string | number | undefined;
  type: string;
  params: Record<string, unknown>;
}

function parseWireRequest(msg: unknown): WireRequest | null {
  if (!isRecord(msg)) return null;
  const rawType = msg["type"] ?? msg["kind"] ?? msg["method"];
  const idRaw = msg["id"] ?? msg["request_id"] ?? msg["requestId"];
  const id = typeof idRaw === "string" || typeof idRaw === "number" ? idRaw : undefined;
  const paramsRaw = msg["params"];
  const params: Record<string, unknown> = isRecord(paramsRaw) ? paramsRaw : msg;
  if (typeof rawType === "string" && rawType !== "") return { id, type: rawType, params };
  // Bare invocation object (no envelope type): treat the message as params.
  if (typeof params["tool_id"] === "string" || typeof params["name"] === "string") {
    return { id, type: "tool.call", params };
  }
  return null;
}

function invocationFromParams(params: Record<string, unknown>): ToolInvocation {
  const toolName = params["tool_id"] ?? params["name"];
  if (typeof toolName !== "string" || toolName === "") {
    throw new ToolServerError("invalid_argument", "tool invocation requires tool_id (or name)", {
      fields: [{ path: "tool_id", message: "tool_id is required" }],
    });
  }
  const inv: ToolInvocation = { toolName, args: params["args"] };
  const key = params["idempotency_key"] ?? params["idempotencyKey"];
  if (typeof key === "string") inv.idempotencyKey = key;
  else if (key !== undefined && key !== null) {
    throw new ToolServerError("invalid_argument", "idempotency_key must be a string", {
      fields: [{ path: "idempotency_key", message: "idempotency_key must be a string" }],
    });
  }
  const rel = params["deadline_ms"] ?? params["timeout_ms"] ?? params["timeoutMs"];
  if (typeof rel === "number") inv.timeoutMs = rel;
  else if (rel !== undefined) {
    throw new ToolServerError("invalid_argument", "deadline_ms must be a number of milliseconds", {
      fields: [{ path: "deadline_ms", message: "deadline_ms must be a number" }],
    });
  }
  const abs = params["deadline"];
  if (typeof abs === "number" || typeof abs === "string") inv.deadline = abs;
  const labels = params["labels"];
  if (Array.isArray(labels)) inv.labels = labels.filter((l): l is string => typeof l === "string");
  else if (labels !== undefined) {
    throw new ToolServerError("invalid_argument", "labels must be an array of strings", {
      fields: [{ path: "labels", message: "labels must be an array of strings" }],
    });
  }
  const dry = params["dry_run"] ?? params["dryRun"];
  if (typeof dry === "boolean") inv.dryRun = dry;
  return inv;
}

/** Serve tools over a MessageChannel until the channel closes / handle.close(). */
export function serveToolServer(tools: readonly AnyToolDef[], transport: MessageChannel, opts: ServeToolServerOptions = {}): ToolServerHandle {
  const engine = new ToolEngine(tools, opts);
  const inflightControllers = new Set<AbortController>();
  const inflightTasks = new Set<Promise<void>>();
  let closed = false;
  let seq = 0;

  const sendWire = async (msg: Record<string, unknown>): Promise<void> => {
    await transport.send(msg);
  };

  const respondError = async (id: string | number | undefined, toolId: string | undefined, err: ToolServerError): Promise<void> => {
    const error: Record<string, unknown> = { code: err.code, message: err.message };
    if (err.fields !== undefined) {
      error["fields"] = err.fields;
      error["issues"] = err.fields;
    }
    const msg: Record<string, unknown> = {
      type: "tool.error",
      kind: "tool.error",
      id: id ?? `server-${++seq}`,
      error,
    };
    if (toolId !== undefined) msg["tool_id"] = toolId;
    await sendWire(msg).catch(() => undefined);
  };

  const handleMessage = async (req: WireRequest): Promise<void> => {
    const type = req.type === "tools/call" ? "tool.call" : req.type === "tool.list" ? "tools.list" : req.type;
    if (type === "tools.list") {
      const toolsList = engine.listTools();
      await sendWire({
        type: "tools.list.result",
        kind: "tools.list.result",
        id: req.id ?? `server-${++seq}`,
        result: { tools: toolsList },
        tools: toolsList,
      }).catch(() => undefined);
      return;
    }
    if (type !== "tool.call") {
      await respondError(req.id, undefined, new ToolServerError("invalid_argument", `unsupported message type: ${req.type}`));
      return;
    }
    let inv: ToolInvocation;
    try {
      inv = invocationFromParams(req.params);
    } catch (err) {
      await respondError(req.id, undefined, toToolError(err, undefined));
      return;
    }
    const callId = req.id ?? `server-${++seq}`;
    try {
      const outcome = await engine.execute(
        inv,
        {
          onProgress: async (evt) => {
            const msg: Record<string, unknown> = {
              type: "tool.progress",
              kind: "tool.progress",
              id: callId,
              call_id: callId,
              tool_id: inv.toolName,
            };
            if (evt.percent !== undefined) msg["percent"] = evt.percent;
            if (evt.message !== undefined) msg["message"] = evt.message;
            await sendWire(msg);
          },
          onChunk: async (chunk) => {
            await sendWire({
              type: "tool.chunk",
              kind: "tool.chunk",
              id: callId,
              call_id: callId,
              tool_id: inv.toolName,
              chunk,
            });
          },
        },
        (controller) => {
          inflightControllers.add(controller);
          return () => {
            inflightControllers.delete(controller);
          };
        },
      );
      const msg: Record<string, unknown> = {
        type: "tool.result",
        kind: "tool.result",
        id: callId,
        tool_id: inv.toolName,
        result: outcome.result,
        dry_run: outcome.dryRun,
        dryRun: outcome.dryRun,
        simulated: outcome.simulated,
        replayed: outcome.replayed,
      };
      if (outcome.costMinor !== undefined) msg["costMinor"] = outcome.costMinor;
      const def = engine.get(inv.toolName);
      if (def !== undefined && def.taintReturns.length > 0) msg["taintReturns"] = [...def.taintReturns];
      await sendWire(msg).catch(() => undefined);
    } catch (err) {
      await respondError(callId, inv.toolName, toToolError(err, inv.toolName));
    }
  };

  const done = (async (): Promise<void> => {
    try {
      for await (const msg of transport.messages()) {
        if (closed) break;
        const req = parseWireRequest(msg);
        if (req === null) continue;
        const task = handleMessage(req)
          .catch(() => undefined)
          .finally(() => {
            inflightTasks.delete(task);
          });
        inflightTasks.add(task);
      }
    } finally {
      closed = true;
    }
  })();

  return {
    done,
    stats: () => engine.stats(),
    listTools: () => engine.listTools(),
    async close(): Promise<void> {
      closed = true;
      for (const controller of inflightControllers) {
        try {
          controller.abort();
        } catch {
          // Already settled.
        }
      }
      inflightControllers.clear();
      try {
        await transport.close();
      } catch {
        // Best-effort teardown.
      }
      if (inflightTasks.size > 0) {
        await Promise.race([
          Promise.allSettled([...inflightTasks]),
          new Promise<void>((resolve) => {
            setTimeout(resolve, 500);
          }),
        ]);
      }
      await Promise.race([
        done.catch(() => undefined),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 500);
        }),
      ]);
    },
  };
}
