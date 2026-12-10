/**
 * @agentstore/test harness (07 §8/§14): drives a real TS SDK agent
 * (serve()) against the arp-spec ScriptedHost simulator over an in-memory
 * framed pair — the m3-durable.test.ts bridge pattern, encapsulated with
 * scripted model/tool doubles, approval interception, a virtual clock,
 * model-call cassette record/replay, and crash-at-event-k resume used by
 * verifyCrashResilience.
 *
 * Simulator imports are relative: the arp-spec package does not export
 * ./simulator (same M2-local precedent as sdk-ts tests).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { ManualClock, ScriptedHost, type HostConfig, type ModelScriptEntry as HostModelEntry } from "../../arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../arp-spec/src/simulator/types.js";
import {
  LengthPrefixedTransport,
  createInMemoryPair,
  serve,
  type AgentDefinition,
  type ByteTransport,
} from "../../sdk-ts/src/index.js";

import {
  convertModelEntry,
  isScriptedModel,
  modelEntryMatches,
  normalizeApprovalDecision,
  toToolScript,
  type ApprovalDecision,
  type ApprovalHandlerResult,
  type ApprovalRequestInfo,
  type ApprovalsOptions,
  type ApprovalsSpec,
  type ModelCallInfo,
  type ModelScriptEntry,
  type ScriptedModel,
  type SelectedModelEntry,
  type ToolDouble,
} from "./doubles.js";

export type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalHandlerResult,
  ApprovalRequestInfo,
  ApprovalAuto,
  ApprovalsOptions,
  ApprovalsSpec,
  FaultSpec,
  ModelCallInfo,
  ModelMatchSpec,
  ModelRespond,
  ModelScriptEntry,
  ModelUsageSpec,
  ScriptedModel,
  ToolCallContext,
  ToolDouble,
  ToolDoubleSpec,
  ToolHandler,
} from "./doubles.js";
export { failingModel, faultyTool, scriptedModel, toolResult } from "./doubles.js";

// --------------------------------------------------------------------- types

export interface ToolCallRecord {
  toolId: string;
  args: unknown;
  idempotencyKey: string | null;
  stepPath: string;
}

export interface ModelCallRecord {
  index: number;
  model: string | undefined;
  promptText: string;
  stepPath: string;
  idempotencyKey: string | null;
}

export interface HarnessErrorInfo {
  code: string;
  message: string;
  subcode: string | undefined;
}

export interface HarnessRunResult<O = unknown> {
  output: O | undefined;
  error: HarnessErrorInfo | undefined;
  historyKinds: string[];
  toolCalls: ToolCallRecord[];
  modelCalls: ModelCallRecord[];
  budgetSpentMinor: number;
  harnessErrors: string[];
  /** True when runWithCrashAt actually crashed and resumed. */
  crashed: boolean;
  attempts: number;
}

export interface HarnessOptions {
  /** ScriptedModel, entry list, single text respond, or a (sync) function. */
  model?: ScriptedModel | ReadonlyArray<ModelScriptEntry | string> | string | ((call: ModelCallInfo) => unknown);
  tools?: Record<string, ToolDouble>;
  approvals?: ApprovalsSpec;
  secrets?: Record<string, string>;
  /** Extra strings scrubbed from cassettes (not granted secrets; the host
   * taint-scans granted values out of agent->host payloads entirely). */
  sensitiveValues?: string[];
  /** Simulator ManualClock, ISO start string, or epoch-ms start. */
  clock?: ManualClock | string | number;
  budget?: { currency?: string; totalMinor?: number };
  capabilities?: string[];
  executionMode?: "durable" | "checkpoint";
  patched?: string[];
  runId?: string;
  /** Real-time drive deadline per attempt (tests must stay well under it). */
  timeoutMs?: number;
}

export interface RunOptions {
  /** Advance virtual time to the next due timer whenever the run waits. */
  autoAdvanceTimers?: boolean;
  timeoutMs?: number;
}

export interface Harness {
  readonly clock: HarnessClock;
  readonly host: ScriptedHost;
  run<I, O>(input: I, opts?: RunOptions): Promise<HarnessRunResult<O>>;
  runWithCrashAt<I, O>(eventIndex: number, input: I, opts?: RunOptions): Promise<HarnessRunResult<O>>;
  recordModel(enabled?: boolean, path?: string): Harness;
  replayCassette(source: string | ModelCassette): Harness;
  cassette(): ModelCassette;
  toolCallCount(toolId: string): number;
  /** Throws unless every recorded wire for toolId carried one identical key. */
  assertSameKeyAcrossRetries(toolId: string): void;
  dispose(): Promise<void>;
}

export interface HarnessClock {
  nowMs(): number;
  nowIso(): string;
  advance(ms: number): Promise<void>;
  advanceTo(target: string | number): Promise<void>;
  runUntilIdle(opts?: { maxSteps?: number }): Promise<void>;
}

// ------------------------------------------------------------------- cassette

export interface ModelCassetteCall {
  index: number;
  request: { model?: string; messages: unknown };
  response: {
    content?: unknown;
    error?: { code: string; message: string; retryable: boolean };
  };
}

export interface ModelCassette {
  format: "agentstore-model-cassette";
  version: 1;
  calls: ModelCassetteCall[];
}

// ------------------------------------------------------------ crash reporting

export interface CrashCaseResult {
  k: number;
  passed: boolean;
  detail: string;
  output: unknown;
  historyKinds: string[];
}

export interface CrashReport {
  cleanOutput: unknown;
  cleanHistoryKinds: string[];
  eventCount: number;
  mode: "exhaustive" | "sampled";
  results: CrashCaseResult[];
}

export class CrashResilienceAssertionError extends Error {
  readonly report: CrashReport;
  constructor(report: CrashReport, failures: string[]) {
    super(
      `verifyCrashResilience failed (${failures.length} case(s)):\n${failures.join("\n")}`,
    );
    this.name = "AssertionError";
    this.report = report;
  }
}

export interface VerifyCrashResilienceOptions {
  strategy?: "every_event" | { sample: number[] };
  assertSameOutput?: boolean;
  assertSameHistoryShape?: boolean;
  assertSameSideEffects?: boolean;
  harness?: HarnessOptions;
  timeoutMs?: number;
}

// ------------------------------------------------------------------- helpers

const ALL_CAPABILITIES: readonly string[] = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part["text"] === "string" ? (part["text"] as string) : ""))
      .join("");
  }
  return "";
}

function promptTextOf(params: Record<string, unknown>): string {
  if (typeof params["prompt"] === "string") return params["prompt"];
  const messages = params["messages"];
  if (Array.isArray(messages)) {
    return messages.map((m) => (isRecord(m) ? contentText(m["content"]) : "")).join("\n");
  }
  return "";
}

function deepCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function scrubValue(value: unknown, canaries: readonly string[]): unknown {
  if (canaries.length === 0) return value;
  if (typeof value === "string") {
    let out = value;
    for (const canary of canaries) {
      if (canary !== "") out = out.split(canary).join("[REDACTED-SECRET]");
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, canaries));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v, canaries);
    return out;
  }
  return value;
}

/** ScriptedHost subclass: the one simulator-internal seam (next-model entry). */
class HarnessHost extends ScriptedHost {
  setNextModel(entry: HostModelEntry): void {
    const self = this as unknown as { config: HostConfig; modelScriptIndex: number };
    self.config.models = [entry];
    self.modelScriptIndex = 0;
  }
}

// -------------------------------------------------------------- model selector

type ModelFn = (call: ModelCallInfo) => unknown;

class ModelSelector {
  private consumed = new Set<number>();
  private byKey = new Map<string, SelectedModelEntry>();
  /** Fallback for re-sent wires after a crash (new idempotency ordinal,
   * same step+prompt): replaying the already-selected response keeps the
   * double idempotent without consuming the next script entry. */
  private byStepPrompt = new Map<string, SelectedModelEntry>();
  private readonly entries: ModelScriptEntry[];
  private readonly fn: ModelFn | undefined;
  private readonly onError: (message: string) => void;

  constructor(
    entries: ModelScriptEntry[],
    fn: ModelFn | undefined,
    onError: (message: string) => void,
  ) {
    this.entries = entries;
    this.fn = fn;
    this.onError = onError;
  }

  async select(call: ModelCallInfo): Promise<SelectedModelEntry> {
    const cacheKey = call.idempotencyKey ?? `turn:${call.index}`;
    const cached = this.byKey.get(cacheKey);
    if (cached !== undefined) return cached;
    const stepPromptKey = `${call.stepPath}\u0000${call.promptText}`;
    let selected: SelectedModelEntry;
    if (this.fn !== undefined) {
      const respond = this.fn(call);
      selected = convertModelEntry({ respond: respond as ModelScriptEntry["respond"] }, call);
    } else {
      let found: ModelScriptEntry | undefined;
      for (let i = 0; i < this.entries.length; i += 1) {
        if (this.consumed.has(i)) continue;
        const entry = this.entries[i] as ModelScriptEntry;
        if (modelEntryMatches(entry, call)) {
          this.consumed.add(i);
          found = entry;
          break;
        }
      }
      if (found === undefined) {
        const replayed = this.byStepPrompt.get(stepPromptKey);
        if (replayed !== undefined) {
          this.onError(
            `model double: re-sent wire at ${call.stepPath} replayed the already-selected response (step+prompt cache)`,
          );
          this.byKey.set(cacheKey, replayed);
          return replayed;
        }
        const message =
          `model double: no script entry matched model call #${call.index} ` +
          `(model=${call.model ?? "?"}, prompt=${JSON.stringify(call.promptText.slice(0, 120))})`;
        this.onError(message);
        selected = { hostEntry: { error: { code: "internal", message, retryable: false } } };
      } else {
        selected = convertModelEntry(found, call);
      }
    }
    this.byKey.set(cacheKey, selected);
    this.byStepPrompt.set(stepPromptKey, selected);
    return selected;
  }
}

function normalizeModelEntries(
  model: HarnessOptions["model"],
): { entries: ModelScriptEntry[]; fn: ModelFn | undefined } {
  if (model === undefined) return { entries: [], fn: undefined };
  if (typeof model === "function") return { entries: [], fn: model as ModelFn };
  if (typeof model === "string") return { entries: [{ respond: model }], fn: undefined };
  if (isScriptedModel(model)) return { entries: [...model.entries], fn: undefined };
  if (Array.isArray(model)) {
    return {
      entries: model.map((e) => (typeof e === "string" ? { respond: e } : e)),
      fn: undefined,
    };
  }
  throw new TypeError("createHarness: opts.model must be a ScriptedModel, entry list, string, or function");
}

// ------------------------------------------------------------------- session

interface Session {
  transport: LengthPrefixedTransport;
  pump: Promise<void>;
  terminal: { kind: "complete"; output: unknown } | { kind: "fail"; params: Record<string, unknown> } | undefined;
  crashed: boolean;
  kickSent: boolean;
  timerQueue: Array<{ dueMs: number }>;
  /** Real-time of the last timer.start response send (waiter-registration settle gate). */
  lastTimerResponseAt: number;
  abort: AbortController;
  servePromise: Promise<void>;
  serveError: { value: string | null };
  started: boolean;
}

class HarnessImpl implements Harness {
  readonly host: HarnessHost;
  readonly clock: HarnessClock;
  private readonly agentDef: AgentDefinition<unknown, unknown>;
  private readonly opts: HarnessOptions;
  private readonly manualClock: ManualClock;
  private readonly timeoutMs: number;
  private session: Session | undefined;
  private used = false;
  private disposed = false;
  private selector: ModelSelector;
  private selectorEntries: ModelScriptEntry[];
  private selectorFn: ModelFn | undefined;
  private readonly harnessErrors: string[] = [];
  private readonly toolCallsAll: ToolCallRecord[] = [];
  private readonly modelCallsAll: ModelCallRecord[] = [];
  private lastToolId: string | undefined;
  private recordEnabled = false;
  private recordPath: string | undefined;
  private hostAppendCounter = 0;
  private cassetteCalls: ModelCassetteCall[] = [];
  private pendingCassetteById = new Map<string, number>();

  constructor(agentDef: AgentDefinition<unknown, unknown>, opts: HarnessOptions) {
    this.agentDef = agentDef;
    this.opts = opts;
    this.timeoutMs = opts.timeoutMs ?? 20000;
    if (opts.clock instanceof ManualClock) this.manualClock = opts.clock;
    else if (typeof opts.clock === "string" || typeof opts.clock === "number") this.manualClock = new ManualClock(opts.clock);
    else this.manualClock = new ManualClock();
    const normalized = normalizeModelEntries(opts.model);
    this.selectorEntries = normalized.entries;
    this.selectorFn = normalized.fn;
    this.selector = this.makeSelector();
    const tools: Record<string, ReturnType<typeof toToolScript>> = {};
    for (const [toolId, spec] of Object.entries(opts.tools ?? {})) {
      tools[toolId] = toToolScript(toolId, spec);
    }
    const defMode = agentDef.mode;
    const hostConfig: HostConfig = {
      runId: opts.runId ?? "00000000-0000-0000-0000-000000000001",
      agentId: agentDef.name,
      agentVersion: agentDef.version ?? "1.0.0",
      executionMode: opts.executionMode ?? (defMode === "checkpoint" ? "checkpoint" : "durable"),
      clock: this.manualClock,
      secrets: { granted: { ...(opts.secrets ?? {}) } },
      ...(Object.keys(tools).length > 0 ? { tools } : {}),
      ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    };
    this.host = new HarnessHost(hostConfig);
    for (const marker of opts.patched ?? []) this.host.patchedMarkers.push(marker);

    const self = this;
    this.clock = {
      nowMs: () => self.manualClock.nowMs(),
      nowIso: () => self.manualClock.nowIso(),
      advance: (ms: number) => self.advanceClock(ms),
      advanceTo: (target: string | number) => self.advanceClockTo(target),
      runUntilIdle: (runOpts?: { maxSteps?: number }) => self.runUntilIdle(runOpts?.maxSteps ?? 1000),
    };
  }

  private makeSelector(): ModelSelector {
    return new ModelSelector(this.selectorEntries, this.selectorFn, (m) => this.harnessErrors.push(m));
  }

  private canaries(): string[] {
    return [
      ...Object.values(this.opts.secrets ?? {}),
      ...(this.opts.sensitiveValues ?? []),
    ].filter((v) => v !== "");
  }

  // -------------------------------------------------------------- clock impl

  private async advanceClock(ms: number): Promise<void> {
    if (!Number.isInteger(ms) || ms < 0) {
      throw new RangeError(`harness.clock.advance: ms must be a non-negative integer, got ${String(ms)}`);
    }
    const msgs = this.host.advanceTime(ms);
    await this.sendFromHost(msgs);
  }

  private async advanceClockTo(target: string | number): Promise<void> {
    const targetMs = typeof target === "number" ? target : Date.parse(target);
    if (!Number.isFinite(targetMs)) throw new TypeError(`harness.clock.advanceTo: invalid target ${String(target)}`);
    const delta = targetMs - this.manualClock.nowMs();
    if (delta < 0) throw new RangeError("harness.clock.advanceTo: target is in the past (clock is monotonic)");
    await this.advanceClock(delta);
  }

  private nextTimerDueMs(): number | undefined {
    const queue = this.session?.timerQueue;
    if (queue === undefined || queue.length === 0) return undefined;
    return Math.min(...queue.map((t) => t.dueMs));
  }

  private async runUntilIdle(maxSteps: number): Promise<void> {
    for (let step = 0; step < maxSteps; step += 1) {
      if (this.session?.terminal !== undefined) return;
      if (this.session?.kickSent === true && this.host.pendingTimerIds().length > 0) {
        const settledAt = this.session?.lastTimerResponseAt ?? 0;
        if (settledAt > 0 && Date.now() - settledAt < 10) {
          await realSleep(2);
          continue;
        }
        const due = this.nextTimerDueMs();
        const delta = due === undefined ? 1000 : Math.max(0, due - this.manualClock.nowMs());
        await this.advanceClock(delta);
        continue;
      }
      await realSleep(1);
      if (this.host.pendingTimerIds().length === 0 && this.session?.terminal === undefined) {
        // One quiet beat with no timers and no terminal: the run is either
        // about to finish on microtasks or waiting on a non-timer source.
        await realSleep(1);
        if (this.host.pendingTimerIds().length === 0) return;
      }
    }
    throw new Error(`harness.clock.runUntilIdle: exceeded ${maxSteps} steps with timers still pending`);
  }

  private async sendFromHost(msgs: ArpMessage[]): Promise<void> {
    const session = this.session;
    if (session === undefined) return;
    for (const msg of msgs) {
      this.noteTimerFired(msg);
      await session.transport.send(msg).catch(() => undefined);
    }
  }

  private noteTimerFired(msg: ArpMessage): void {
    if (msg.method === "timer.fired" && this.session !== undefined && this.session.timerQueue.length > 0) {
      this.session.timerQueue.shift();
    }
  }

  // ------------------------------------------------------------ approval impl

  private async decideApproval(info: ApprovalRequestInfo): Promise<{ decision: ApprovalDecision; reason?: string }> {
    const spec = this.opts.approvals;
    const options: ApprovalsOptions =
      spec === "approve" ? { auto: "approve" } : spec === "deny" ? { auto: "deny" } : (spec ?? {});
    if (options.onApproval !== undefined) {
      const raw: ApprovalHandlerResult = await options.onApproval(info.key, info);
      return normalizeApprovalDecision(raw);
    }
    const auto = options.auto;
    if (auto === "approve") return { decision: "approved" };
    if (auto === "deny") return { decision: "denied", reason: "denied by harness default" };
    if (Array.isArray(auto)) {
      for (const rule of auto) {
        const matched = rule.pattern instanceof RegExp ? rule.pattern.test(info.key) : info.key.includes(rule.pattern);
        if (matched) {
          return normalizeApprovalDecision(rule.decision);
        }
      }
    } else if (auto !== undefined) {
      for (const [pattern, decision] of Object.entries(auto)) {
        if (info.key.includes(pattern)) return normalizeApprovalDecision(decision);
      }
    }
    this.harnessErrors.push(
      `approval ${JSON.stringify(info.key)} denied by harness default (no auto/onApproval rule matched)`,
    );
    return { decision: "denied", reason: "denied by harness default" };
  }

  // --------------------------------------------------------------- bridge

  private startAttempt(opts: {
    kick: "start" | "resume";
    input?: unknown;
    crashAt?: number;
  }): Session {
    const [agentByte, hostByte] = createInMemoryPair();
    const transport = new LengthPrefixedTransport(hostByte);
    const abort = new AbortController();
    const session: Session = {
      transport,
      pump: Promise.resolve(),
      terminal: undefined,
      crashed: false,
      kickSent: false,
      timerQueue: [],
      lastTimerResponseAt: 0,
      abort,
      servePromise: Promise.resolve(),
      serveError: { value: null },
      started: false,
    };
    const crashAt = opts.crashAt;
    const shouldCrash = (): boolean => crashAt !== undefined && this.host.history.length >= crashAt;

    const capabilities = this.opts.capabilities ?? [...ALL_CAPABILITIES];
    const servePromise = serve(this.agentDef as AgentDefinition<never, never>, agentByte, {
      capabilities,
      signal: abort.signal,
    });
    session.servePromise = servePromise;
    servePromise.catch((err: unknown) => {
      session.serveError.value = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    });

    const pump = (async (): Promise<void> => {
      try {
        for await (const raw of transport.messages()) {
          let msg = raw as ArpMessage;
          // Simulator seam (documented SDK limitation): the TS SDK derives
          // history.append dedupe keys from fingerprint+phase with no
          // ordinal for tool/model commands, so an error record and a later
          // success record at the same fingerprint collide in host dedupe
          // (idempotency_conflict) and step-retry-to-success is impossible.
          // The harness bridge uniquifies history.append keys with a
          // per-append counter so fault-injection retries exercise their
          // intended semantics. This masks that SDK bug in harness runs
          // only; it is reported as a known limitation, not fixed here.
          if (msg.method === "history.append" && isRecord(msg.meta) && typeof msg.meta["idempotency_key"] === "string") {
            const originalKey = msg.meta["idempotency_key"] as string;
            const uniquified = createHash("sha256").update(`${originalKey}|append#${this.hostAppendCounter}`).digest("hex");
            this.hostAppendCounter += 1;
            msg = { ...msg, meta: { ...msg.meta, idempotency_key: uniquified } };
          }
          const params = isRecord(msg.params) ? msg.params : {};
          const meta = msg.meta as unknown as Record<string, unknown>;
          if (msg.method === "tool.call") {
            const toolId = typeof params["tool_id"] === "string" ? params["tool_id"] : "";
            this.lastToolId = toolId;
            this.toolCallsAll.push({
              toolId,
              args: deepCloneJson(params["args"] ?? null),
              idempotencyKey: typeof meta["idempotency_key"] === "string" ? (meta["idempotency_key"] as string) : null,
              stepPath: typeof meta["step_path"] === "string" ? (meta["step_path"] as string) : "",
            });
          }
          if (msg.method === "timer.start" && typeof params["delay_ms"] === "number") {
            session.timerQueue.push({ dueMs: this.manualClock.nowMs() + (params["delay_ms"] as number) });
          }
          if (msg.method === "timer.cancel" && session.timerQueue.length > 0) {
            session.timerQueue.shift();
          }
          if (msg.method === "run.complete") {
            session.terminal = { kind: "complete", output: deepCloneJson(params["output"]) };
          }
          if (msg.method === "run.fail") {
            session.terminal = { kind: "fail", params: deepCloneJson(params) };
          }
          let pendingChunks: unknown[] | undefined;
          if (msg.method === "model.generate") {
            const promptText = promptTextOf(params);
            const record: ModelCallRecord = {
              index: this.modelCallsAll.length,
              model: typeof params["model"] === "string" ? (params["model"] as string) : undefined,
              promptText,
              stepPath: typeof meta["step_path"] === "string" ? (meta["step_path"] as string) : "",
              idempotencyKey: typeof meta["idempotency_key"] === "string" ? (meta["idempotency_key"] as string) : null,
            };
            this.modelCallsAll.push(record);
            const selected = await this.selector.select({
              index: record.index,
              promptText,
              model: record.model,
              stepPath: record.stepPath,
              idempotencyKey: record.idempotencyKey,
              lastToolId: this.lastToolId,
              stream: params["stream"] === true,
            });
            this.host.setNextModel(selected.hostEntry);
            pendingChunks = selected.chunks;
            if (this.recordEnabled && typeof msg.id === "string") {
              const cassetteIndex = this.cassetteCalls.length;
              this.cassetteCalls.push({
                index: record.index,
                request: { ...(record.model !== undefined ? { model: record.model } : {}), messages: deepCloneJson(params["messages"] ?? []) },
                response: {},
              });
              this.pendingCassetteById.set(msg.id, cassetteIndex);
            }
          }
          const outs = await this.host.handle(msg);
          if (shouldCrash()) session.crashed = true;
          for (const out of outs) {
            if (typeof out.id === "string") {
              const cassetteIndex = this.pendingCassetteById.get(out.id);
              if (cassetteIndex !== undefined) {
                const call = this.cassetteCalls[cassetteIndex] as ModelCassetteCall;
                if (isRecord(out.result)) {
                  call.response = { content: deepCloneJson(out.result["content"]) };
                } else if (isRecord(out.error) && isRecord(out.error["data"])) {
                  const data = out.error["data"] as Record<string, unknown>;
                  call.response = {
                    error: {
                      code: String(data["code"] ?? "internal"),
                      message: String(data["message"] ?? ""),
                      retryable: data["retryable"] === true,
                    },
                  };
                }
                this.pendingCassetteById.delete(out.id);
              }
            }
            await transport.send(out);
          }
          if (msg.method === "timer.start") session.lastTimerResponseAt = Date.now();
          // Streaming model chunks (Layer-0/streaming wires only; the SDK's
          // non-streaming generate/object surfaces reject streaming results).
          if (pendingChunks !== undefined) {
            const streamed = outs.find((o) => isRecord(o.result) && o.result["streaming"] === true && typeof o.result["stream_id"] === "string");
            if (streamed !== undefined) {
              const streamId = (streamed.result as Record<string, unknown>)["stream_id"] as string;
              for (const chunk of pendingChunks) {
                const produced = this.host.produceStreamChunk(streamId, chunk);
                if (produced.message !== null) await transport.send(produced.message);
              }
              const end = this.host.endStream(streamId, "completed");
              if (end !== null) await transport.send(end);
            }
          }
          if (msg.method === "approval.request") {
            const ack = outs.find((o) => isRecord(o.result));
            const approvalId = ack !== undefined && isRecord(ack.result) && typeof ack.result["approval_id"] === "string"
              ? (ack.result["approval_id"] as string)
              : null;
            if (approvalId !== null) {
              const info: ApprovalRequestInfo = {
                key: typeof params["key"] === "string" ? (params["key"] as string) : typeof params["approval_key"] === "string" ? (params["approval_key"] as string) : "",
                title: typeof params["title"] === "string" ? (params["title"] as string) : "",
                prompt: typeof params["prompt"] === "string" ? (params["prompt"] as string) : "",
                preview: typeof params["preview"] === "string" ? (params["preview"] as string) : "",
                risk: typeof params["risk"] === "string" ? (params["risk"] as string) : undefined,
                scopes: Array.isArray(params["scopes"]) ? (params["scopes"] as unknown[]).filter((s): s is string => typeof s === "string") : [],
                actions: params["actions"] ?? null,
                stepPath: typeof meta["step_path"] === "string" ? (meta["step_path"] as string) : "",
                params: deepCloneJson(params),
              };
              const decided = await this.decideApproval(info);
              let resolved: ArpMessage[] = [];
              try {
                resolved = this.host.resolveApproval(approvalId, decided.decision, decided.reason);
              } catch (err) {
                this.harnessErrors.push(`approval resolve failed for ${approvalId}: ${err instanceof Error ? err.message : String(err)}`);
              }
              if (shouldCrash()) session.crashed = true;
              for (const r of resolved) await transport.send(r);
            }
          }
          if (!session.kickSent && msg.method === "initialized") {
            session.kickSent = true;
            const kickMsg = opts.kick === "start" ? this.host.startRun(opts.input ?? null) : this.host.resumeRun();
            await transport.send(kickMsg);
          }
        }
      } catch {
        // Pump ends on transport close (crash/teardown) in tests.
      }
    })();
    session.pump = pump;
    this.session = session;
    return session;
  }

  private async teardown(session: Session): Promise<void> {
    session.abort.abort();
    await session.transport.close().catch(() => undefined);
    await Promise.race([
      Promise.allSettled([session.servePromise, session.pump]),
      realSleep(1000),
    ]);
    if (this.session === session) this.session = undefined;
  }

  /**
   * Let in-flight agent work settle after the crash point is reached
   * (m3-verification pattern: poll host history, quiesce, then fence).
   * The triggering response is delivered and the agent records it before
   * the bridge closes, so the preserved history prefix is consistent;
   * the fence may land a few events past k at the next settle point.
   */
  private async quiesce(session: Session): Promise<void> {
    const start = Date.now();
    let lastLen = -1;
    let stableSince = Date.now();
    while (Date.now() - start < 2000) {
      const len = this.host.history.length;
      if (len !== lastLen) {
        lastLen = len;
        stableSince = Date.now();
      }
      if (session.terminal !== undefined) return;
      if (Date.now() - stableSince >= 20) return;
      await realSleep(2);
    }
  }

  private async drive(session: Session, runOpts: RunOptions, crashAt?: number): Promise<"terminal" | "crashed" | "timeout"> {
    const timeoutMs = runOpts.timeoutMs ?? this.timeoutMs;
    const deadline = Date.now() + timeoutMs;
    const autoAdvance = runOpts.autoAdvanceTimers ?? true;
    for (;;) {
      if (crashAt !== undefined && this.host.history.length >= crashAt) {
        await this.quiesce(session);
        session.crashed = true;
        return "crashed";
      }
      if (session.terminal !== undefined) return "terminal";
      if (session.crashed) {
        await this.quiesce(session);
        return "crashed";
      }
      if (Date.now() > deadline) return "timeout";
      if (autoAdvance && session.kickSent && this.host.pendingTimerIds().length > 0) {
        // Registration settle gate: the agent registers its timer waiter
        // only after processing the timer.start response; firing before
        // that drops the notification on the floor (observed on resumed
        // sleeps). Wait a beat after the response was sent.
        if (session.lastTimerResponseAt > 0 && Date.now() - session.lastTimerResponseAt < 10) {
          await realSleep(2);
          continue;
        }
        const due = this.nextTimerDueMs();
        const delta = due === undefined ? 1000 : Math.max(0, due - this.manualClock.nowMs());
        await this.advanceClock(delta);
        continue;
      }
      await realSleep(2);
    }
  }

  private buildResult(session: Session, crashed: boolean, attempts: number): HarnessRunResult<unknown> {
    const result: HarnessRunResult<unknown> = {
      output: undefined,
      error: undefined,
      historyKinds: this.host.historyKinds(),
      toolCalls: [...this.toolCallsAll],
      modelCalls: [...this.modelCallsAll],
      budgetSpentMinor: this.host.budgetSnapshot().spent_minor,
      harnessErrors: [...this.harnessErrors],
      crashed,
      attempts,
    };
    if (session.terminal?.kind === "complete") {
      result.output = session.terminal.output;
    } else if (session.terminal?.kind === "fail") {
      const params = session.terminal.params;
      const details = isRecord(params["details"]) ? params["details"] : {};
      result.error = {
        code: typeof params["code"] === "string" ? (params["code"] as string) : "internal",
        message: typeof params["message"] === "string" ? (params["message"] as string) : "run failed",
        subcode: typeof details["subcode"] === "string" ? (details["subcode"] as string) : undefined,
      };
    }
    return result;
  }

  private maybeWriteCassette(): void {
    if (this.recordEnabled && this.recordPath !== undefined) {
      writeFileSync(this.recordPath, `${JSON.stringify(this.cassette(), null, 2)}\n`, "utf8");
    }
  }

  private ensureUsable(): void {
    if (this.disposed) throw new Error("harness: already disposed");
    if (this.used) {
      throw new Error("harness: a harness drives exactly one run; create a fresh harness per run (crash-resume reuses the same host internally)");
    }
    this.used = true;
  }

  // ---------------------------------------------------------------- public

  async run<I, O>(input: I, opts: RunOptions = {}): Promise<HarnessRunResult<O>> {
    this.ensureUsable();
    const session = this.startAttempt({ kick: "start", input });
    const outcome = await this.drive(session, opts);
    if (outcome === "timeout") {
      this.harnessErrors.push(
        `run timed out after ${opts.timeoutMs ?? this.timeoutMs}ms real time; historyKinds=[${this.host.historyKinds().join(",")}] pendingTimers=${this.host.pendingTimerIds().length}`,
      );
    }
    const result = this.buildResult(session, false, 1) as HarnessRunResult<O>;
    if (outcome === "timeout" && result.error === undefined) {
      result.error = { code: "harness_timeout", message: "run did not terminate within the drive deadline", subcode: undefined };
    }
    await this.teardown(session);
    this.maybeWriteCassette();
    return result;
  }

  async runWithCrashAt<I, O>(eventIndex: number, input: I, opts: RunOptions = {}): Promise<HarnessRunResult<O>> {
    if (!Number.isInteger(eventIndex) || eventIndex < 1) {
      throw new RangeError(`runWithCrashAt: eventIndex must be a positive integer history length, got ${String(eventIndex)}`);
    }
    this.ensureUsable();
    const first = this.startAttempt({ kick: "start", input, crashAt: eventIndex });
    const firstOutcome = await this.drive(first, opts, eventIndex);
    if (firstOutcome === "terminal") {
      const result = this.buildResult(first, false, 1) as HarnessRunResult<O>;
      await this.teardown(first);
      this.maybeWriteCassette();
      return result;
    }
    if (firstOutcome === "timeout") {
      this.harnessErrors.push(`runWithCrashAt(${eventIndex}): first attempt timed out before reaching the crash point`);
      const result = this.buildResult(first, false, 1) as HarnessRunResult<O>;
      result.error = { code: "harness_timeout", message: "first attempt timed out before crash point", subcode: undefined };
      await this.teardown(first);
      this.maybeWriteCassette();
      return result;
    }
    // Crashed at/after eventIndex host events: fence the attempt and resume
    // on the same host (history retained), attempt+1, fresh serve().
    await this.teardown(first);
    await realSleep(10);
    this.host.fenceAttempt();
    const second = this.startAttempt({ kick: "resume" });
    const secondOutcome = await this.drive(second, opts);
    if (secondOutcome === "timeout") {
      this.harnessErrors.push("runWithCrashAt: resumed attempt timed out");
    }
    const result = this.buildResult(second, true, 2) as HarnessRunResult<O>;
    if (secondOutcome === "timeout" && result.error === undefined) {
      result.error = { code: "harness_timeout", message: "resumed attempt did not terminate within the drive deadline", subcode: undefined };
    }
    await this.teardown(second);
    this.maybeWriteCassette();
    return result;
  }

  recordModel(enabled = true, path?: string): Harness {
    this.recordEnabled = enabled;
    if (path !== undefined) this.recordPath = path;
    return this;
  }

  replayCassette(source: string | ModelCassette): Harness {
    if (this.used) throw new Error("replayCassette: harness has already run; create a fresh harness");
    const cassette: ModelCassette =
      typeof source === "string" ? (JSON.parse(readFileSync(source, "utf8")) as ModelCassette) : source;
    if (cassette.format !== "agentstore-model-cassette" || cassette.version !== 1 || !Array.isArray(cassette.calls)) {
      throw new TypeError("replayCassette: not an agentstore-model-cassette v1 file");
    }
    this.selectorEntries = cassette.calls.map((call) =>
      call.response.error !== undefined
        ? { respond: { error: { code: call.response.error.code, message: call.response.error.message, retryable: call.response.error.retryable } } }
        : { respond: { content: call.response.content } },
    );
    this.selectorFn = undefined;
    this.selector = this.makeSelector();
    return this;
  }

  cassette(): ModelCassette {
    const scrubbed = scrubValue(this.cassetteCalls, this.canaries()) as ModelCassetteCall[];
    return { format: "agentstore-model-cassette", version: 1, calls: scrubbed };
  }

  toolCallCount(toolId: string): number {
    return this.toolCallsAll.filter((c) => c.toolId === toolId).length;
  }

  assertSameKeyAcrossRetries(toolId: string): void {
    const keys = [...new Set(this.toolCallsAll.filter((c) => c.toolId === toolId).map((c) => c.idempotencyKey))];
    if (keys.length > 1) {
      throw new Error(
        `tool ${toolId}: idempotency keys diverged across retries: ${keys.map((k) => String(k)).join(", ")}`,
      );
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.session !== undefined) await this.teardown(this.session);
  }
}

export function createHarness<I, O>(agentDef: AgentDefinition<I, O>, opts: HarnessOptions = {}): Harness {
  return new HarnessImpl(agentDef as AgentDefinition<unknown, unknown>, opts);
}

// -------------------------------------------------------- verifyCrashResilience

function sideEffectShape(toolCalls: ToolCallRecord[]): string[] {
  const seen = new Set<string>();
  const shape: string[] = [];
  for (const call of toolCalls) {
    const key = `${call.toolId}\u0000${call.idempotencyKey ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      shape.push(call.toolId);
    }
  }
  return shape;
}

/**
 * E1-style crash verification (07 §8.6): clean run to measure N host events,
 * then for each k crash at k events and resume; compare output/history
 * shape (and optionally per-key side-effect shape) against the control.
 * Throws CrashResilienceAssertionError listing every failing k.
 */
export async function verifyCrashResilience<I, O>(
  agentDef: AgentDefinition<I, O>,
  input: I,
  opts: VerifyCrashResilienceOptions = {},
): Promise<CrashReport> {
  const assertSameOutput = opts.assertSameOutput ?? true;
  const assertSameHistoryShape = opts.assertSameHistoryShape ?? true;
  const assertSameSideEffects = opts.assertSameSideEffects ?? false;
  const cleanHarness = createHarness(agentDef, opts.harness);
  const clean = await cleanHarness.run(input, opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {});
  const report: CrashReport = {
    cleanOutput: clean.output,
    cleanHistoryKinds: clean.historyKinds,
    eventCount: clean.historyKinds.length,
    mode: "exhaustive",
    results: [],
  };
  if (clean.error !== undefined) {
    throw new CrashResilienceAssertionError(report, [
      `clean run failed: ${clean.error.code}: ${clean.error.message} (harnessErrors: ${clean.harnessErrors.join("; ")})`,
    ]);
  }
  const strategy = opts.strategy ?? "every_event";
  let ks: number[];
  if (strategy === "every_event") {
    ks = Array.from({ length: report.eventCount }, (_, i) => i + 1);
  } else {
    report.mode = "sampled";
    ks = [...strategy.sample];
    for (const k of ks) {
      if (!Number.isInteger(k) || k < 1 || k > report.eventCount) {
        throw new RangeError(`verifyCrashResilience: sample k=${String(k)} outside 1..${report.eventCount}`);
      }
    }
  }
  const failures: string[] = [];
  for (const k of ks) {
    const harness = createHarness(agentDef, opts.harness);
    const res = await harness.runWithCrashAt(k, input, opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {});
    const problems: string[] = [];
    if (res.error !== undefined) problems.push(`error=${res.error.code}: ${res.error.message}`);
    if (!res.crashed && res.error === undefined && clean.output !== undefined) {
      problems.push("crash point was never reached (run completed before k host events)");
    }
    if (assertSameOutput && JSON.stringify(res.output) !== JSON.stringify(clean.output)) {
      problems.push(`output=${JSON.stringify(res.output)} expected=${JSON.stringify(clean.output)}`);
    }
    if (assertSameHistoryShape && JSON.stringify(res.historyKinds) !== JSON.stringify(clean.historyKinds)) {
      problems.push(`historyKinds=[${res.historyKinds.join(",")}] expected=[${clean.historyKinds.join(",")}]`);
    }
    if (assertSameSideEffects && JSON.stringify(sideEffectShape(res.toolCalls)) !== JSON.stringify(sideEffectShape(clean.toolCalls))) {
      problems.push(
        `sideEffects=${JSON.stringify(sideEffectShape(res.toolCalls))} expected=${JSON.stringify(sideEffectShape(clean.toolCalls))}`,
      );
    }
    if (res.harnessErrors.length > 0 && res.error !== undefined) {
      problems.push(`harnessErrors=[${res.harnessErrors.join("; ")}]`);
    }
    const passed = problems.length === 0;
    report.results.push({
      k,
      passed,
      detail: passed ? `crash at k=${k} resumed with identical output` : problems.join("; "),
      output: res.output,
      historyKinds: res.historyKinds,
    });
    if (!passed) failures.push(`k=${k}: ${problems.join("; ")}`);
  }
  if (failures.length > 0) throw new CrashResilienceAssertionError(report, failures);
  return report;
}
