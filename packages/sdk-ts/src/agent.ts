/**
 * Agent definition + serve loop (05 App.C freeze: `run(ctx)` + `ctx.input`).
 *
 * serve() runs the agent side of ARP: it initiates `initialize` (03: the
 * initialize request is always Agent→Host), sends `initialized`, then
 * awaits `run.start`/`run.resume`, fetches durable history (the simulator
 * resume carries no events — see the M2 report), executes `run(ctx)`, and
 * terminates with `run.complete`/`run.fail`. `query.invoke` is answered
 * concurrently from `ctx.query.register` handlers with a frozen minimal
 * snapshot (full snapshots land in M4).
 */
import { fingerprintCommand, sha256Hex } from "@agentstore/arp-spec";
import {
  AgentStoreError,
  ContinueAsNewSignal,
  InvalidArgumentError,
  NondeterminismError,
  SagaIncompleteError,
  UnsupportedError,
  runFailCodeFor,
} from "./errors.js";
import {
  ArpSession,
  performHandshake,
  type ConnectOptions,
  type SdkInfo,
} from "./client.js";
import {
  LengthPrefixedTransport,
  stdioTransport,
  type ByteTransport,
} from "./transport.js";
import {
  AgentContextImpl,
  normalizeExactAgentRef,
  validateWithSchema,
  type AgentContext,
  type AgentRef,
  type HistoryEventLike,
  type ModelTier,
  type SchemaLike,
  type ToolRef,
} from "./context.js";

export type ExecutionMode = "durable" | "checkpoint" | "replay";

export interface AgentDefinition<I, O> {
  name: string;
  /** Alias for name (05 EX-01 spelling); name wins when both are set. */
  id?: string;
  version?: string;
  /** Execution mode (04 §2): `durable` (replay, default) or `checkpoint`; `replay` aliases `durable`. */
  mode?: ExecutionMode;
  input: SchemaLike<I>;
  output: SchemaLike<O>;
  tiers?: ModelTier[];
  tools?: ReadonlyArray<ToolRef<unknown, unknown>>;
  /** Declared child/composable pins (manifest `children[]`; 05 §2.15/App.C). Exact pins only. */
  children?: readonly AgentRef[];
  run(ctx: AgentContext<I>): Promise<O> | O;
}

function normalizeAgentMode(mode: ExecutionMode | undefined): "durable" | "checkpoint" | undefined {
  if (mode === "checkpoint") return "checkpoint";
  if (mode === "durable" || mode === "replay") return "durable";
  return undefined;
}

function shapeKeysOf(schema: unknown): string[] | null {
  if (typeof schema !== "object" || schema === null) return null;
  const zodInternal = (schema as { _zod?: { def?: { shape?: unknown } } })._zod;
  const shape = zodInternal?.def?.shape;
  if (typeof shape !== "object" || shape === null || Array.isArray(shape)) return null;
  return Object.keys(shape as Record<string, unknown>);
}

/**
 * Register an agent definition (05 P-60). App.C: TS codegen rejects an
 * input schema field named `request` (reserved for `ctx.input.request`);
 * enforced here at definition time when the shape is inspectable.
 */
export function defineAgent<I, O>(def: AgentDefinition<I, O>): AgentDefinition<I, O> {
  const name = def.name !== "" ? def.name : (def.id ?? "");
  if (name.trim() === "") {
    throw new InvalidArgumentError("defineAgent requires a non-empty name (or id)");
  }
  const keys = shapeKeysOf(def.input as unknown);
  if (keys !== null && keys.includes("request")) {
    throw new InvalidArgumentError(
      'input schema field "request" is reserved (ctx.input.request, 05 App.C) and is rejected at definition time',
      { subcode: "reserved_input_field" },
    );
  }
  // Declared child pins are validated eagerly (exact pin or nothing, App.C).
  const children =
    def.children !== undefined
      ? Object.freeze(def.children.map((c, i) => normalizeExactAgentRef(c, `defineAgent children[${i}]`)))
      : undefined;
  return Object.freeze({ ...def, name, ...(children !== undefined ? { children } : {}) });
}

export interface ServeOptions {
  sdk?: SdkInfo;
  capabilities?: string[];
  maxFrameBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_CAPABILITIES: readonly string[] = ["durable_replay", "children", "a2a", "triggers"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractAnchorMs(params: Record<string, unknown>, runContext: Record<string, unknown>): number | null {
  const candidates: unknown[] = [
    params["event_time"],
    params["started_at"],
    params["startedAt"],
    params["run_started_at"],
    runContext["started_at"],
    runContext["event_time"],
  ];
  const replayInfo = params["replay_info"];
  if (isRecord(replayInfo)) {
    candidates.push(replayInfo["started_at"], replayInfo["event_time"], replayInfo["run_started_at"]);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return parsed;
    } else if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return null;
}

function normalizeError(err: unknown): AgentStoreError {
  if (err instanceof AgentStoreError) return err;
  if (err instanceof Error) return new AgentStoreError("internal", err.message, { cause: err });
  return new AgentStoreError("internal", String(err));
}

export async function serve<I, O>(
  agentDef: AgentDefinition<I, O>,
  transport: ByteTransport | "stdio",
  opts: ServeOptions = {},
): Promise<void> {
  const byteTransport: ByteTransport = transport === "stdio" ? stdioTransport() : transport;
  const lengthPrefixed = new LengthPrefixedTransport(byteTransport, {
    ...(opts.maxFrameBytes !== undefined ? { maxFrameBytes: opts.maxFrameBytes } : {}),
  });
  const session = new ArpSession(lengthPrefixed);
  const loopPromise = session.startReceiveLoop();

  const defMode = normalizeAgentMode(agentDef.mode);
  const defaultCaps = defMode === "checkpoint" ? ["checkpoint", "children", "a2a", "triggers"] : [...DEFAULT_CAPABILITIES];
  const connectOpts: ConnectOptions = {
    ...(opts.sdk !== undefined ? { sdk: opts.sdk } : {}),
    capabilities: [...(opts.capabilities ?? defaultCaps)],
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
  const handshake = await performHandshake(session, connectOpts);
  const granted = handshake.grantedCapabilities;
  const limits = handshake.limits;
  const runContext = handshake.runContext;
  const rcModeRaw = typeof runContext["execution_mode"] === "string" ? runContext["execution_mode"] : "durable";
  const rcMode = rcModeRaw === "replay" ? "durable" : rcModeRaw;
  const executionMode = defMode ?? rcMode;
  const recordingEnabled = granted.includes("durable_replay") && executionMode === "durable";

  let currentContext: AgentContextImpl<I> | null = null;
  let currentAbort: AbortController | null = null;
  let runInProgress = false;
  const runRef: { promise: Promise<void> | null } = { promise: null };

  const onOuterAbort = (): void => {
    currentAbort?.abort();
    void session.close().catch(() => undefined);
  };
  if (opts.signal !== undefined) {
    if (opts.signal.aborted) onOuterAbort();
    else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  session.onNotification((msg) => {
    if (msg.method === "cancel") {
      currentAbort?.abort();
    }
    // M3: timers/signals/approvals/input/child/trigger/budget notifications
    // resolve pending waits inside the live context.
    if (currentContext !== null) {
      currentContext.handleNotification(msg);
    }
  });

  async function fetchHistory(): Promise<HistoryEventLike[]> {
    if (!granted.includes("durable_replay") || executionMode !== "durable") return [];
    const events: HistoryEventLike[] = [];
    let after = -1;
    try {
      for (;;) {
        const page = await session.request<Record<string, unknown>>(
          "history.read",
          { after_event_seq: after, limit: 100 },
          {},
        );
        const pageEvents = (Array.isArray(page["events"]) ? page["events"] : []) as HistoryEventLike[];
        for (const ev of pageEvents) {
          events.push(ev);
          if (typeof ev.event_id === "number" && ev.event_id > after) after = ev.event_id;
        }
        if (page["has_more"] !== true || pageEvents.length === 0) break;
      }
    } catch {
      // History unavailable (not granted / checkpoint mode): live-only execution.
      return events;
    }
    return events;
  }

  function splitRecordedInput(events: HistoryEventLike[]): { recordedInput: unknown; hasRecordedInput: boolean; rest: HistoryEventLike[] } {
    let recordedInput: unknown;
    let hasRecordedInput = false;
    const rest: HistoryEventLike[] = [];
    for (const ev of events) {
      if (ev.kind === "command.scheduled" && isRecord(ev.payload) && ev.payload["type"] === "run.input") {
        if (!hasRecordedInput) {
          recordedInput = ev.payload["result"];
          hasRecordedInput = true;
        }
        continue;
      }
      rest.push(ev);
    }
    return { recordedInput, hasRecordedInput, rest };
  }

  function headerInput(events: HistoryEventLike[]): { found: boolean; input: unknown } {
    for (const ev of events) {
      // Successor segments seed input from continueAsNew `state`
      // (coordinator segment.header payload.state — F6 fix).
      if (isRecord(ev.payload) && ev.kind.includes("header") && "state" in ev.payload) {
        return { found: true, input: ev.payload["state"] };
      }
      if (isRecord(ev.payload) && "input" in ev.payload && (ev.kind.includes("started") || ev.kind.includes("header"))) {
        return { found: true, input: ev.payload["input"] };
      }
    }
    return { found: false, input: undefined };
  }

  async function executeRun(params: Record<string, unknown>, isResume: boolean): Promise<void> {
    const abortController = new AbortController();
    currentAbort = abortController;
    const linkOuter = (): void => abortController.abort();
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) abortController.abort();
      else opts.signal.addEventListener("abort", linkOuter, { once: true });
    }
    const runId = session.runId ?? "";
    let activeCtx: AgentContextImpl<I> | null = null;
    try {
      void isResume;
      const events = await fetchHistory();
      const { recordedInput, hasRecordedInput, rest } = splitRecordedInput(events);
      const anchorSeedMs = extractAnchorMs(params, runContext);

      let rawInput: unknown;
      if ("input" in params) rawInput = params["input"];
      else if ("initial_input" in params) rawInput = params["initial_input"];
      else if (hasRecordedInput) rawInput = recordedInput;
      else {
        const header = headerInput(events);
        if (header.found) rawInput = header.input;
      }
      if (rawInput === undefined) {
        throw new InvalidArgumentError(
          "run carried no input (run.start/run.resume params, recorded run.input, and history header all absent)",
          { subcode: "missing_run_input" },
        );
      }
      const validatedInput = validateWithSchema(agentDef.input, rawInput, "agent input");

      // Persist the run input once (fresh run only) so a later resume can
      // recover it even when the host resume params omit it (R-1 allowlist:
      // kind=command.scheduled; the entry is stripped before command matching).
      if (events.length === 0 && recordingEnabled) {
        const inputJson = JSON.parse(JSON.stringify(validatedInput)) as unknown;
        await session.request(
          "history.append",
          {
            events: [
              {
                kind: "command.scheduled",
                step_path: "",
                payload: {
                  type: "run.input",
                  step_path: "",
                  fingerprint: fingerprintCommand({ type: "run.input", step_path: "", target: {} }),
                  result: inputJson,
                },
              },
            ],
          },
          { stepPath: "", idempotencyKey: sha256Hex(Buffer.from(`${runId}|run.input`, "utf8")) },
        );
      }

      // Checkpoint mode resume: load the latest (or addressed) checkpoint
      // and expose its payload as ctx.checkpointState (04 §2.2).
      let checkpointState: unknown;
      if (executionMode === "checkpoint") {
        try {
          const loadParams: Record<string, unknown> = {};
          const ref = params["checkpoint_ref"] ?? params["checkpoint_id"];
          if (typeof ref === "string" && ref !== "") loadParams["checkpoint_id"] = ref;
          else if (isRecord(ref) && typeof ref["checkpoint_id"] === "string") loadParams["checkpoint_id"] = ref["checkpoint_id"];
          const loaded = await session.request<Record<string, unknown>>("checkpoint.load", loadParams, {
            signal: abortController.signal,
          });
          checkpointState = loaded["payload"] ?? loaded["state"];
        } catch {
          checkpointState = undefined; // no checkpoint yet (fresh run)
        }
      }

      const ctx = new AgentContextImpl<I>({
        session,
        runContext,
        input: validatedInput,
        ...(agentDef.tiers !== undefined ? { tiers: agentDef.tiers } : {}),
        ...(agentDef.tools !== undefined ? { tools: agentDef.tools } : {}),
        ...(agentDef.children !== undefined ? { children: agentDef.children } : {}),
        grantedCapabilities: granted,
        limits,
        abortController,
        historyEvents: rest,
        anchorSeedMs,
        executionMode,
        checkpointState,
      });
      activeCtx = ctx;
      currentContext = ctx;

      // Anchor ctx.now() for fresh runs: the run.input append above is the
      // first host-recorded event when the handshake carried no start time
      // (simulator run_context has no started_at; real hosts may send one
      // via run.start/replay_info, which extractAnchorMs prefers).
      await ctx.refreshAnchor();

      const output = await agentDef.run(ctx);
      await ctx.flushPendingRecords();
      ctx.assertFullyConsumed();
      const validatedOutput = validateWithSchema(agentDef.output, output, "agent output");
      const completeParams: Record<string, unknown> = { output: validatedOutput };
      try {
        completeParams["output_summary"] = JSON.stringify(validatedOutput).slice(0, 256);
      } catch {
        // Non-serializable output already failed validation above; summary is best-effort.
      }
      await session.request("run.complete", completeParams, {
        idempotencyKey: sha256Hex(Buffer.from(`${runId}|run.complete`, "utf8")),
      });
    } catch (err) {
      if (err instanceof ContinueAsNewSignal) {
        // Segment closed atomically host-side (04 §8.2): the old segment
        // must not send run.complete/run.fail.
        return;
      }
      const agentErr = normalizeError(err);
      // Saga rollback on failure/cancel (shielded, LIFO, best-effort);
      // skipped on replay mismatch, where compensations would mismatch too.
      if (activeCtx !== null && !(agentErr instanceof NondeterminismError)) {
        await activeCtx.rollbackSagas(agentErr).catch(() => undefined);
      }
      if (agentErr instanceof NondeterminismError) {
        void session
          .notify("error.report", {
            code: "nondeterminism_detected",
            details: {
              subcode: "replay_mismatch",
              expected: agentErr.expected,
              actual: agentErr.actual,
              step_path: agentErr.stepPath,
              history_index: agentErr.historyIndex,
            },
          })
          .catch(() => undefined);
      }
      const sagaIncomplete =
        agentErr instanceof SagaIncompleteError || (activeCtx !== null && activeCtx.sagaIncomplete);
      const failParams: Record<string, unknown> = {
        code: sagaIncomplete && agentErr.code === "cancelled" ? "internal" : runFailCodeFor(agentErr),
        message: agentErr.message,
      };
      if (sagaIncomplete) {
        failParams["details"] = {
          subcode: "saga_incomplete",
          failures:
            agentErr instanceof SagaIncompleteError
              ? agentErr.failures
              : activeCtx !== null
                ? activeCtx.sagaFailures
                : [],
        };
      } else if (agentErr.subcode !== undefined) {
        failParams["details"] = { subcode: agentErr.subcode };
      }
      await session
        .request("run.fail", failParams, {
          idempotencyKey: sha256Hex(Buffer.from(`${runId}|run.fail`, "utf8")),
        })
        .catch(() => undefined);
    } finally {
      currentContext = null;
      currentAbort = null;
      runInProgress = false;
      if (opts.signal !== undefined) opts.signal.removeEventListener("abort", linkOuter);
    }
  }

  session.onRequest(async (msg) => {
    const method = msg.method ?? "";
    const params = isRecord(msg.params) ? msg.params : {};
    switch (method) {
      case "ping":
        return {};
      case "shutdown.prepare":
        return { ready: true };
      case "query.invoke": {
        const queryName = typeof params["query_name"] === "string" ? params["query_name"] : "";
        if (currentContext === null || !currentContext.hasQueryHandler(queryName)) {
          throw new UnsupportedError(`unknown query handler: ${queryName}`, { subcode: "unknown_query" });
        }
        const result = await currentContext.invokeQuery(queryName, params["payload"] ?? null);
        return { payload: result ?? null };
      }
      case "run.start":
      case "run.resume": {
        if (runInProgress) {
          throw new AgentStoreError("conflict", "a run is already in progress on this session", { subcode: "run_in_progress" });
        }
        runInProgress = true;
        runRef.promise = executeRun(params, method === "run.resume");
        void runRef.promise.catch(() => undefined);
        return {};
      }
      default:
        throw new UnsupportedError(`unsupported host request: ${method}`);
    }
  });

  await loopPromise;
  if (runRef.promise !== null) {
    await runRef.promise.catch(() => undefined);
  }
  if (session.fatal !== null) {
    throw session.fatal;
  }
}
