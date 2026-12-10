/**
 * Layer 2 patterns (09-patterns-cookbook, M6) composed strictly on the
 * Layer 1 public API in context.ts (`ctx.step` / `tools` / `model` /
 * `approval` / `signal` / `sleep` / `parallel` / `scope` / `shield` /
 * `budget` / `spawnChild` / `callAgent` / `memory` / `artifacts` / `ui` /
 * `status` / `context`). No pattern-private persistence, metering,
 * approval, or narration mechanism is introduced (cookbook §1).
 *
 * Documented mapping where Layer 1 differs from cookbook pseudocode
 * (Appendix C freeze wins):
 * - `ctx.model.generate` returns `{ text, usage? }` only — there is no
 *   `tools` parameter and no native `tool_calls` field. `reactLoop`
 *   therefore declares tools in a system message (name, idempotency
 *   tier, derived risk, input JSON Schema when convertible) and parses
 *   the returned text: JSON `{"tool_calls":[{"tool","args"}],...}`
 *   executes tools; JSON `{"text"|"output": ...}` or plain text is the
 *   final output.
 * - `ToolRef` carries no risk/scope metadata. Risk is read from
 *   optional `risk`/`mutating`/`readOnly` fields when present,
 *   otherwise derived from the idempotency tier
 *   (idempotent → read_only, idempotent_with_key → mutating,
 *   non_idempotent → high).
 * - Budgets use `{ amountMinor }` (App.C; `budgetCapMinorUnits`
 *   superseded). A pattern budget is enforced by escrowing it through
 *   `ctx.scope({ budgetMinor })` (Layer 1 `budget.split`); the host
 *   ledger remains the enforcement point during spend.
 * - Approval denials inside patterns use `onDenied: "return"` so a
 *   denial is data (observation / patch), never silently swallowed.
 */
import {
  AgentStoreError,
  BudgetExceededError,
  InvalidArgumentError,
  type AgentStoreErrorOptions,
} from "./errors.js";
import { zodToJsonSchema } from "./zod-schema.js";
import {
  validateWithSchema,
  type AgentContext,
  type AgentRef,
  type AgentRefCamel,
  type AgentRefInput,
  type ApprovalResult,
  type ArtifactRef,
  type CallAgentOptions,
  type ChildCallOptions,
  type ModelMessageLike,
  type ModelTier,
  type SchemaLike,
  type ToolRef,
} from "./context.js";

// ------------------------------------------------------------ shared helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deterministic JSON stringify with sorted object keys (cycle hashing, summaries). */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value) as string | undefined;
    return s ?? String(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const parts = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${parts.join(",")}}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): string | undefined {
  return err instanceof AgentStoreError ? err.code : undefined;
}

function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = k === "$secret_ref" ? "[secret-ref]" : redactSecrets(v);
    return out;
  }
  return value;
}

function safeSummary(value: unknown, max = 300): string {
  const s = stableStringify(redactSecrets(value));
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function assertPositiveInt(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new InvalidArgumentError(`${what} must be a positive integer`, { subcode: "validation_failed" });
  }
}

export interface PatternBudget {
  amountMinor: number;
  currency?: string;
}

type AnyCtx = AgentContext<unknown>;

/**
 * Run `fn` inside a Layer-1 budget scope when a pattern budget is given:
 * `ctx.scope` escrows `amountMinor` via one recorded `budget.split` and
 * releases the transfer on exit (M3/M5 scope semantics).
 */
async function withBudgetScope<T>(ctx: AnyCtx, name: string, budget: PatternBudget | undefined, fn: () => Promise<T>): Promise<T> {
  if (budget === undefined) return fn();
  assertPositiveInt(budget.amountMinor, `${name} budget amountMinor`);
  return ctx.scope(async () => fn(), {
    name,
    budgetMinor: budget.amountMinor,
    ...(budget.currency !== undefined ? { budget: { amountMinor: budget.amountMinor, currency: budget.currency } } : {}),
  });
}

async function assertBudgetRemaining<I>(ctx: AgentContext<I>, budget: PatternBudget | undefined, where: string): Promise<void> {
  if (budget === undefined) return;
  const remaining = await ctx.budget.remaining;
  if (remaining <= 0) {
    throw new BudgetExceededError(`pattern budget exhausted before ${where}`, {
      subcode: "budget_exceeded",
      details: { amount_minor: budget.amountMinor, remaining_minor: remaining },
    });
  }
}

// ------------------------------------------------------------ pattern errors
// App.C: pattern errors are subcodes of existing ARP codes (no new codes).

export class CycleDetectedError extends AgentStoreError {
  readonly tool: string;
  readonly hash: string;
  readonly occurrences: number;
  constructor(message: string, opts: { tool: string; hash: string; occurrences: number } & AgentStoreErrorOptions = {} as never) {
    super("invalid_argument", message, { subcode: "cycle_detected", ...opts });
    this.name = "CycleDetectedError";
    this.tool = opts.tool;
    this.hash = opts.hash;
    this.occurrences = opts.occurrences;
  }
}
/** Cookbook §3 name for the same condition. */
export const ToolCycleDetectedError = CycleDetectedError;

export class MaxTurnsExceededError extends AgentStoreError {
  readonly partialOutput: unknown;
  readonly turns: number;
  readonly toolCalls: number;
  constructor(message: string, opts: { partialOutput?: unknown; turns: number; toolCalls: number } & AgentStoreErrorOptions = {} as never) {
    super("invalid_argument", message, { subcode: "max_turns_exceeded", ...opts });
    this.name = "MaxTurnsExceededError";
    this.partialOutput = opts.partialOutput;
    this.turns = opts.turns;
    this.toolCalls = opts.toolCalls;
  }
}

export class ToolLoopExhaustedError extends AgentStoreError {
  readonly partialOutput: unknown;
  readonly turns: number;
  readonly toolCalls: number;
  readonly consecutiveErrors: number;
  constructor(message: string, opts: { partialOutput?: unknown; turns: number; toolCalls: number; consecutiveErrors: number } & AgentStoreErrorOptions = {} as never) {
    super("tool_failed", message, { subcode: "tool_loop_exhausted", ...opts });
    this.name = "ToolLoopExhaustedError";
    this.partialOutput = opts.partialOutput;
    this.turns = opts.turns;
    this.toolCalls = opts.toolCalls;
    this.consecutiveErrors = opts.consecutiveErrors;
  }
}

export class GraphDeadEndError extends AgentStoreError {
  readonly node: string;
  constructor(message: string, opts: { node: string } & AgentStoreErrorOptions = {} as never) {
    super("tool_failed", message, { subcode: "graph_dead_end", ...opts });
    this.name = "GraphDeadEndError";
    this.node = opts.node;
  }
}

export class GraphIterationLimitError extends AgentStoreError {
  readonly node: string;
  readonly visited: readonly string[];
  readonly maxIterations: number;
  constructor(message: string, opts: { node: string; visited: readonly string[]; maxIterations: number } & AgentStoreErrorOptions = {} as never) {
    super("invalid_argument", message, { subcode: "graph_iteration_limit", ...opts });
    this.name = "GraphIterationLimitError";
    this.node = opts.node;
    this.visited = opts.visited;
    this.maxIterations = opts.maxIterations;
  }
}

/** Approval-integrity failure (S-145): reserved state keys are system-owned. */
export class ReservedStateError extends AgentStoreError {
  readonly key: string;
  readonly node: string;
  constructor(message: string, opts: { key: string; node: string } & AgentStoreErrorOptions = {} as never) {
    super("permission_denied", message, { subcode: "reserved_state_key", ...opts });
    this.name = "ReservedStateError";
    this.key = opts.key;
    this.node = opts.node;
  }
}
export const GraphApprovalIntegrityError = ReservedStateError;

export class GraphStateSchemaError extends InvalidArgumentError {
  constructor(message: string, opts: AgentStoreErrorOptions = {}) {
    super(message, { subcode: "state_schema_error", ...opts });
    this.name = "GraphStateSchemaError";
  }
}

/** Graph state key written by a non-HITL node (or any node for `__arp*`). */
export const RESERVED_APPROVED_KEY = "approved";
export const RESERVED_STATE_PREFIX = "__arp";

export class MapItemFailedError extends AgentStoreError {
  readonly index: number;
  constructor(message: string, opts: { index: number } & AgentStoreErrorOptions = {} as never) {
    super("tool_failed", message, { subcode: "map_item_failed", ...opts });
    this.name = "MapItemFailedError";
    this.index = opts.index;
  }
}

export class EvaluatorThresholdNotMetError extends InvalidArgumentError {
  readonly lineage: readonly EvaluatorLineageEntry<unknown>[];
  readonly bestScore: number | undefined;
  constructor(
    message: string,
    opts: { lineage: readonly EvaluatorLineageEntry<unknown>[]; bestScore?: number } & AgentStoreErrorOptions = {} as never,
  ) {
    super(message, { subcode: "quality_threshold_not_met", ...opts });
    this.name = "EvaluatorThresholdNotMetError";
    this.lineage = opts.lineage;
    this.bestScore = opts.bestScore;
  }
}
export const QualityThresholdNotMetError = EvaluatorThresholdNotMetError;

export class SupervisorWorkerFailedError extends AgentStoreError {
  readonly worker: string;
  readonly childRunId: string | undefined;
  constructor(message: string, opts: { worker: string; childRunId?: string } & AgentStoreErrorOptions = {} as never) {
    super("unavailable", message, { subcode: "supervisor_worker_failed", ...opts });
    this.name = "SupervisorWorkerFailedError";
    this.worker = opts.worker;
    this.childRunId = opts.childRunId;
  }
}

// ------------------------------------------------------------ 1. reactLoop

export type ToolRisk = "read_only" | "mutating" | "high";
export type ToolApprovalDecision = "auto" | "approve" | "deny";
/** Approval policy: may only tighten — the Layer-1 gateway still enforces its own gates. */
export type ApprovalPolicy = (toolName: string, risk: ToolRisk, args: unknown) => ToolApprovalDecision | Promise<ToolApprovalDecision>;

/** Risk of a tool ref: explicit metadata when present, else idempotency-derived (see header). */
export function toolRisk(ref: ToolRef<unknown, unknown>): ToolRisk {
  const extra = ref as unknown as Record<string, unknown>;
  const raw = extra["risk"] ?? extra["riskLevel"];
  if (raw === "read_only" || raw === "mutating" || raw === "high") return raw;
  if (raw === "low") return "read_only";
  if (raw === "medium") return "mutating";
  if (extra["readOnly"] === true || extra["read_only"] === true) return "read_only";
  if (extra["mutating"] === true) return "mutating";
  switch (ref.idempotency) {
    case "idempotent":
      return "read_only";
    case "idempotent_with_key":
      return "mutating";
    case "non_idempotent":
      return "high";
  }
}

/** Safe default policy: read-only auto, everything else requires approval. */
export function defaultApprovalPolicy(toolName: string, risk: ToolRisk): ToolApprovalDecision {
  void toolName;
  return risk === "read_only" ? "auto" : "approve";
}

export interface ReactLoopModelOptions {
  tier: ModelTier;
  prompt?: string;
  messages?: readonly ModelMessageLike[];
  system?: string;
}

export interface ReactLoopState<O = unknown> {
  output: O | undefined;
  text: string | undefined;
  turns: number;
  toolCalls: number;
  lastObservation: unknown;
  messages: readonly ModelMessageLike[];
}

export interface ReactLoopToolCallRecord {
  tool: string;
  args: unknown;
  ok: boolean;
  error?: string;
  denied?: boolean;
}

export interface ReactLoopResult<O = unknown> {
  output: O;
  turns: number;
  /** Number of `ctx.tools.call` executions attempted (denied/cycle-blocked calls excluded). */
  toolCalls: number;
  calls: ReactLoopToolCallRecord[];
  messages: ModelMessageLike[];
}

export interface ReactLoopOptions<O = unknown> {
  model: ReactLoopModelOptions;
  tools: readonly ToolRef<unknown, unknown>[];
  maxTurns: number;
  maxConsecutiveToolErrors?: number;
  /** Identical tool+args proposals allowed before CycleDetectedError. Default 3 (3rd identical proposal is blocked, never executed). */
  maxIdenticalCalls?: number;
  budget?: PatternBudget;
  approvalPolicy?: ApprovalPolicy;
  compact?: (ctx: AnyCtx, messages: ModelMessageLike[]) => Promise<ModelMessageLike[]> | ModelMessageLike[];
  compactEveryTurns?: number;
  compactThresholdMessages?: number;
  /** Also compact when `ctx.history.usage().fraction >= 0.8` (context pressure). Default true. */
  compactOnContextPressure?: boolean;
  terminate?: (state: ReactLoopState<O>) => boolean;
}
export type RunReactLoopOptions<O = unknown> = ReactLoopOptions<O>;
export type AgentLoopOptions<O = unknown> = ReactLoopOptions<O>;

interface RawToolCall {
  tool: string;
  args: unknown;
}

interface ParsedModelResponse {
  toolCalls: RawToolCall[] | null;
  malformed: string | null;
  finalText: string | undefined;
  finalValue: unknown;
  hasFinalValue: boolean;
}

function normalizeToolCall(item: unknown): RawToolCall | string {
  if (!isRecord(item)) return "tool call is not an object";
  const name = item["tool"] ?? item["name"] ?? item["tool_name"];
  if (typeof name !== "string" || name === "") return "tool call has no tool name";
  let args: unknown = item["args"] ?? item["input"] ?? item["arguments"];
  if (args === undefined) {
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(item)) {
      if (k !== "tool" && k !== "name" && k !== "tool_name") rest[k] = v;
    }
    args = rest;
  }
  return { tool: name, args };
}

/**
 * Map the Layer-1 `model.generate` text result onto loop semantics
 * (see header): JSON tool_calls → tool calls; JSON text/output or
 * plain text → final answer.
 */
export function parseReactModelText(text: string): ParsedModelResponse {
  const trimmed = text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { toolCalls: null, malformed: null, finalText: text, finalValue: text, hasFinalValue: true };
  }
  if (isRecord(parsed)) {
    const callsRaw = parsed["tool_calls"] ?? parsed["toolCalls"] ?? parsed["tool_call"] ?? parsed["calls"];
    if (Array.isArray(callsRaw) && callsRaw.length > 0) {
      const calls: RawToolCall[] = [];
      for (const item of callsRaw) {
        const norm = normalizeToolCall(item);
        if (typeof norm === "string") return { toolCalls: null, malformed: norm, finalText: undefined, finalValue: undefined, hasFinalValue: false };
        calls.push(norm);
      }
      return { toolCalls: calls, malformed: null, finalText: typeof parsed["text"] === "string" ? (parsed["text"] as string) : undefined, finalValue: undefined, hasFinalValue: false };
    }
    if ("output" in parsed) {
      const out = parsed["output"];
      return { toolCalls: null, malformed: null, finalText: typeof out === "string" ? out : trimmed, finalValue: out, hasFinalValue: true };
    }
    if (typeof parsed["text"] === "string") {
      return { toolCalls: null, malformed: null, finalText: parsed["text"] as string, finalValue: parsed["text"] as string, hasFinalValue: true };
    }
    return { toolCalls: null, malformed: null, finalText: trimmed, finalValue: parsed, hasFinalValue: true };
  }
  return { toolCalls: null, malformed: null, finalText: trimmed, finalValue: parsed, hasFinalValue: true };
}

function toolDeclarations(tools: readonly ToolRef<unknown, unknown>[]): string {
  const decls = tools.map((ref) => {
    let inputSchema: Record<string, unknown> | undefined;
    try {
      inputSchema = zodToJsonSchema(ref.input as unknown);
    } catch {
      inputSchema = undefined; // exotic schema kinds: name+tier still declared
    }
    return {
      name: ref.name,
      idempotency: ref.idempotency,
      risk: toolRisk(ref),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    };
  });
  return [
    "You may call these tools:",
    JSON.stringify(decls),
    'Respond with ONLY JSON: {"tool_calls":[{"tool":"<name>","args":<object>}],"text":"<optional note>"} to call tools,',
    'or {"text":"<final answer>"} (or plain text) when you are done. Do not invent tool names.',
  ].join("\n");
}

function riskToApprovalRisk(risk: ToolRisk): "low" | "medium" | "high" {
  return risk === "read_only" ? "low" : risk === "mutating" ? "medium" : "high";
}

/**
 * Bounded model↔tool loop (`patterns.reactLoop`, alias `patterns.toolLoop`).
 * Each model/tool/approval call is a recorded Layer-1 command, so replay
 * reconstructs the loop from history without re-executing effects.
 */
export async function runReactLoop<O = unknown, I = unknown>(ctx: AgentContext<I>, opts: ReactLoopOptions<O>): Promise<ReactLoopResult<O>> {
  assertPositiveInt(opts.maxTurns, "reactLoop maxTurns");
  const maxConsecutive = opts.maxConsecutiveToolErrors ?? 3;
  assertPositiveInt(maxConsecutive, "reactLoop maxConsecutiveToolErrors");
  const maxIdentical = opts.maxIdenticalCalls ?? 3;
  assertPositiveInt(maxIdentical, "reactLoop maxIdenticalCalls");
  if (opts.compactEveryTurns !== undefined) assertPositiveInt(opts.compactEveryTurns, "reactLoop compactEveryTurns");
  if (!opts.model.tier) {
    throw new InvalidArgumentError("reactLoop model.tier is required", { subcode: "validation_failed" });
  }
  const anyCtx = ctx as unknown as AnyCtx;
  return withBudgetScope(anyCtx, "reactLoop", opts.budget, async () => {
    const toolsByName = new Map<string, ToolRef<unknown, unknown>>();
    for (const t of opts.tools) toolsByName.set(t.name, t);
    const policy: ApprovalPolicy = opts.approvalPolicy ?? defaultApprovalPolicy;

    const messages: ModelMessageLike[] = [];
    if (opts.model.system !== undefined) messages.push({ role: "system", content: opts.model.system });
    if (opts.tools.length > 0) messages.push({ role: "system", content: toolDeclarations(opts.tools) });
    if (opts.model.messages !== undefined && opts.model.messages.length > 0) {
      for (const m of opts.model.messages) messages.push({ role: m.role, content: m.content });
    } else if (opts.model.prompt !== undefined) {
      messages.push({ role: "user", content: opts.model.prompt });
    } else if (messages.length === 0) {
      messages.push({ role: "user", content: "" });
    }

    const calls: ReactLoopToolCallRecord[] = [];
    const identicalCounts = new Map<string, number>();
    let executedTools = 0;
    let consecutiveErrors = 0;
    let lastObservation: unknown;
    let lastText: string | undefined;
    let turnsSinceCompact = 0;

    /** Count a tool error; throws ToolLoopExhaustedError at the cap. */
    const noteToolError = (observation: unknown, turn: number): void => {
      consecutiveErrors += 1;
      lastObservation = observation;
      if (consecutiveErrors >= maxConsecutive) {
        throw new ToolLoopExhaustedError(`reactLoop exhausted after ${consecutiveErrors} consecutive tool errors`, {
          partialOutput: observation,
          turns: turn,
          toolCalls: executedTools,
          consecutiveErrors,
          details: { observation: safeSummary(observation) },
        });
      }
    };

    for (let turn = 1; turn <= opts.maxTurns; turn += 1) {
      ctx.status.set({ title: `Turn ${turn}`, detail: `of ${opts.maxTurns}` });
      await assertBudgetRemaining(ctx, opts.budget, `reactLoop turn ${turn}`);

      // Compaction hook (recorded step so the compacted window replays).
      turnsSinceCompact += 1;
      if (opts.compact !== undefined && turn > 1) {
        let pressure = false;
        if (opts.compactOnContextPressure !== false) {
          try {
            pressure = ctx.history.usage().fraction >= 0.8;
          } catch {
            pressure = false;
          }
        }
        const due =
          (opts.compactEveryTurns !== undefined && turnsSinceCompact >= opts.compactEveryTurns) ||
          (opts.compactThresholdMessages !== undefined && messages.length >= opts.compactThresholdMessages) ||
          pressure;
        if (due) {
          const compactFn = opts.compact;
          const snapshot = messages.map((m) => ({ role: m.role, content: m.content }));
          const compacted = await ctx.step(`compact.${turn}`, async () => compactFn(anyCtx, snapshot));
          if (!Array.isArray(compacted) || compacted.some((m) => !isRecord(m) || typeof m["role"] !== "string" || !("content" in m))) {
            throw new InvalidArgumentError("reactLoop compact must return an array of messages {role, content}", { subcode: "validation_failed" });
          }
          messages.length = 0;
          for (const m of compacted) messages.push({ role: m.role as ModelMessageLike["role"], content: m.content as ModelMessageLike["content"] });
          turnsSinceCompact = 0;
        }
      }

      const resp = await ctx.model.generate({ tier: opts.model.tier, messages: messages.map((m) => ({ role: m.role, content: m.content })) });
      const parsed = parseReactModelText(resp.text);
      lastText = resp.text;

      if (parsed.malformed !== null) {
        const obs = { error: "malformed_tool_call", detail: parsed.malformed };
        calls.push({ tool: "(malformed)", args: resp.text.slice(0, 200), ok: false, error: parsed.malformed });
        messages.push({ role: "assistant", content: resp.text });
        messages.push({ role: "tool", content: JSON.stringify(obs) });
        noteToolError(obs, turn);
        continue;
      }

      if (parsed.toolCalls === null) {
        const state: ReactLoopState<O> = {
          output: parsed.hasFinalValue ? (parsed.finalValue as O) : (parsed.finalText as O | undefined),
          text: parsed.finalText,
          turns: turn,
          toolCalls: executedTools,
          lastObservation,
          messages: [...messages],
        };
        if (opts.terminate !== undefined && !opts.terminate(state)) {
          messages.push({ role: "assistant", content: resp.text });
          messages.push({ role: "user", content: "Continue." });
          continue;
        }
        return {
          output: state.output as O,
          turns: turn,
          toolCalls: executedTools,
          calls,
          messages: [...messages],
        };
      }

      // Execute this turn's tool calls in model-declared order.
      messages.push({ role: "assistant", content: resp.text });
      for (let seq = 0; seq < parsed.toolCalls.length; seq += 1) {
        const call = parsed.toolCalls[seq] as RawToolCall;
        const hash = stableStringify({ tool: call.tool, args: redactSecrets(call.args) });
        const occurrence = (identicalCounts.get(hash) ?? 0) + 1;
        identicalCounts.set(hash, occurrence);
        if (occurrence >= maxIdentical) {
          throw new CycleDetectedError(`reactLoop detected a tool-call cycle: ${call.tool} with identical args proposed ${occurrence} times`, {
            tool: call.tool,
            hash,
            occurrences: occurrence,
            details: { turn, seq },
          });
        }
        const ref = toolsByName.get(call.tool);
        if (ref === undefined) {
          const obs = { error: "unknown_tool", tool: call.tool };
          calls.push({ tool: call.tool, args: call.args, ok: false, error: "unknown_tool" });
          messages.push({ role: "tool", content: JSON.stringify(obs) });
          noteToolError(obs, turn);
          continue;
        }
        const risk = toolRisk(ref);
        const decision = await policy(call.tool, risk, call.args);
        if (decision === "deny") {
          const obs = { error: "denied_by_policy", tool: call.tool, risk };
          calls.push({ tool: call.tool, args: call.args, ok: false, error: "denied_by_policy", denied: true });
          messages.push({ role: "tool", content: JSON.stringify(obs) });
          noteToolError(obs, turn);
          continue;
        }
        if (decision === "approve") {
          const approval = await ctx.approval.request({
            key: `reactLoop.approve.${turn}.${seq}.${call.tool}`,
            title: `Approve tool call: ${call.tool}`,
            description: `The agent wants to run ${call.tool} (risk: ${risk}).`,
            preview: `Tool ${call.tool} args: ${safeSummary(call.args, 500)}`,
            risk: riskToApprovalRisk(risk),
            affectedResources: [call.tool],
            onDenied: "return",
          });
          if (approval.decision !== "approved") {
            const obs = { error: "approval_denied", tool: call.tool, decision: approval.decision };
            calls.push({ tool: call.tool, args: call.args, ok: false, error: "approval_denied", denied: true });
            messages.push({ role: "tool", content: JSON.stringify(obs) });
            noteToolError(obs, turn);
            continue;
          }
        }
        executedTools += 1;
        try {
          const result = await ctx.tools.call(ref, call.args, {
            ...(ref.idempotency === "idempotent_with_key" ? { idempotencyKey: `reactLoop:${turn}:${seq}:${call.tool}` } : {}),
          });
          consecutiveErrors = 0;
          lastObservation = result;
          calls.push({ tool: call.tool, args: call.args, ok: true });
          messages.push({ role: "tool", content: JSON.stringify({ tool: call.tool, result }).slice(0, 8000) });
        } catch (err) {
          const obs = { error: errorMessage(err), code: errorCode(err) ?? "tool_failed", tool: call.tool };
          calls.push({ tool: call.tool, args: call.args, ok: false, error: obs.error });
          messages.push({ role: "tool", content: JSON.stringify(obs) });
          noteToolError(obs, turn);
        }
      }

      if (opts.terminate !== undefined) {
        const state: ReactLoopState<O> = {
          output: undefined,
          text: parsed.finalText,
          turns: turn,
          toolCalls: executedTools,
          lastObservation,
          messages: [...messages],
        };
        if (opts.terminate(state)) {
          return { output: (lastObservation ?? parsed.finalText ?? lastText ?? "") as O, turns: turn, toolCalls: executedTools, calls, messages: [...messages] };
        }
      }
    }
    throw new MaxTurnsExceededError(`reactLoop reached maxTurns (${opts.maxTurns}) without terminating`, {
      partialOutput: lastObservation ?? lastText,
      turns: opts.maxTurns,
      toolCalls: executedTools,
    });
  });
}

// ------------------------------------------------------------ 2. graph

export const GRAPH_END = "$end";

export interface GraphEdge<S = unknown> {
  from: string;
  to: string;
  when?: (state: Readonly<S>) => boolean;
}

export interface GraphHitlPrompt {
  title: string;
  description?: string;
  preview?: string;
  risk?: "low" | "medium" | "high";
  affectedResources?: string[];
  timeoutMs?: number;
}

export type GraphNode<S> =
  | { kind: "step"; run: (ctx: AnyCtx, state: Readonly<S>) => Promise<Partial<S> | void> | Partial<S> | void }
  | {
      kind: "tool";
      tool: ToolRef<unknown, unknown>;
      args: (state: Readonly<S>) => unknown;
      apply?: (result: unknown, state: Readonly<S>) => Promise<Partial<S> | void> | Partial<S> | void;
      idempotencyKey?: string;
    }
  | {
      kind: "subAgent";
      agent: AgentRefInput;
      input: (state: Readonly<S>) => unknown;
      output?: (childOut: unknown, state: Readonly<S>) => Promise<Partial<S> | void> | Partial<S> | void;
      budget?: PatternBudget | number;
      budgetMinor?: number;
      scopes?: readonly string[];
      timeoutMs?: number;
      outputSchema?: SchemaLike<unknown>;
    }
  | {
      kind: "router";
      route: (state: Readonly<S>) => Promise<string | null | { next: string | null; patch?: Partial<S> }> | string | null | { next: string | null; patch?: Partial<S> };
    }
  | {
      kind: "hitl";
      prompt: (state: Readonly<S>) => string | GraphHitlPrompt;
      apply: (decision: ApprovalResult, state: Readonly<S>) => Promise<Partial<S> | void> | Partial<S> | void;
      timeoutMs?: number;
    };

export interface GraphDefinition<S> {
  readonly state: SchemaLike<S>;
  /** Alias of `state` (05 §2.7-style spelling). */
  readonly stateSchema: SchemaLike<S>;
  readonly entry: string;
  readonly nodes: Readonly<Record<string, GraphNode<S>>>;
  readonly edges: readonly GraphEdge<S>[];
  readonly maxIterations: number;
}

export interface DefineGraphOptions<S> {
  state?: SchemaLike<S>;
  stateSchema?: SchemaLike<S>;
  entry: string;
  nodes: Record<string, GraphNode<S>>;
  edges?: readonly GraphEdge<S>[];
  maxIterations: number;
}

export interface GraphRunOptions<S = unknown> {
  /** Lower (never need raise) the definition bound for this run. */
  maxIterations?: number;
  budget?: PatternBudget;
  onNode?: (node: string, state: Readonly<S>) => void;
}

export function stepNode<S>(run: GraphNode<S> extends { run: infer R } ? R : never): GraphNode<S> {
  return { kind: "step", run } as GraphNode<S>;
}
export function routerNode<S>(route: Extract<GraphNode<S>, { kind: "router" }>["route"]): GraphNode<S> {
  return { kind: "router", route };
}
export function hitlNode<S>(
  prompt: Extract<GraphNode<S>, { kind: "hitl" }>["prompt"],
  apply: Extract<GraphNode<S>, { kind: "hitl" }>["apply"],
  opts?: { timeoutMs?: number },
): GraphNode<S> {
  return { kind: "hitl", prompt, apply, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) };
}
export function toolNode<S>(
  tool: ToolRef<unknown, unknown>,
  args: (state: Readonly<S>) => unknown,
  apply?: Extract<GraphNode<S>, { kind: "tool" }>["apply"],
  opts?: { idempotencyKey?: string },
): GraphNode<S> {
  return { kind: "tool", tool, args, ...(apply !== undefined ? { apply } : {}), ...(opts?.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}) };
}
export function subAgentNode<S>(
  agent: AgentRefInput,
  input: (state: Readonly<S>) => unknown,
  output?: Extract<GraphNode<S>, { kind: "subAgent" }>["output"],
  opts?: { budget?: PatternBudget | number; budgetMinor?: number; scopes?: readonly string[]; timeoutMs?: number; outputSchema?: SchemaLike<unknown> },
): GraphNode<S> {
  return {
    kind: "subAgent",
    agent,
    input,
    ...(output !== undefined ? { output } : {}),
    ...(opts?.budget !== undefined ? { budget: opts.budget } : {}),
    ...(opts?.budgetMinor !== undefined ? { budgetMinor: opts.budgetMinor } : {}),
    ...(opts?.scopes !== undefined ? { scopes: opts.scopes } : {}),
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts?.outputSchema !== undefined ? { outputSchema: opts.outputSchema } : {}),
  };
}

function assertNoReservedStateKeys(patch: Record<string, unknown>, nodeKind: string, node: string): void {
  for (const key of Object.keys(patch)) {
    if (key.startsWith(RESERVED_STATE_PREFIX)) {
      throw new ReservedStateError(`graph state key "${key}" is reserved/system-owned (__arp*) and cannot be written by node "${node}"`, { key, node });
    }
    if (key === RESERVED_APPROVED_KEY && nodeKind !== "hitl") {
      throw new ReservedStateError(`graph state key "approved" is reserved for HITL nodes; node "${node}" (${nodeKind}) may not write it (S-145)`, { key, node });
    }
  }
}

function validateGraphDefinition<S>(def: DefineGraphOptions<S> | GraphDefinition<S>): GraphDefinition<S> {
  const stateSchema = (def as GraphDefinition<S>).stateSchema ?? (def as DefineGraphOptions<S>).state;
  if (stateSchema === undefined) {
    throw new InvalidArgumentError("graph definition requires a state schema (`state` or `stateSchema`)", { subcode: "validation_failed" });
  }
  assertPositiveInt((def as GraphDefinition<S>).maxIterations, "graph maxIterations");
  const nodes = (def as GraphDefinition<S>).nodes;
  if (!isRecord(nodes) || Object.keys(nodes).length === 0) {
    throw new InvalidArgumentError("graph definition requires at least one node", { subcode: "validation_failed" });
  }
  for (const [name, node] of Object.entries(nodes)) {
    if (name.trim() === "") throw new InvalidArgumentError("graph node names must be non-empty", { subcode: "validation_failed" });
    const kind = (node as GraphNode<S>)?.kind;
    if (kind !== "step" && kind !== "tool" && kind !== "subAgent" && kind !== "router" && kind !== "hitl") {
      throw new InvalidArgumentError(`graph node "${name}" has unknown kind: ${String(kind)}`, { subcode: "validation_failed" });
    }
  }
  const entry = (def as GraphDefinition<S>).entry;
  if (typeof entry !== "string" || entry === "" || nodes[entry] === undefined) {
    throw new InvalidArgumentError(`graph entry "${String(entry)}" is not a declared node`, { subcode: "validation_failed" });
  }
  const edges = ((def as GraphDefinition<S>).edges ?? []) as readonly GraphEdge<S>[];
  for (const edge of edges) {
    if (nodes[edge.from] === undefined) throw new InvalidArgumentError(`graph edge from unknown node "${edge.from}"`, { subcode: "validation_failed" });
    if (edge.to !== GRAPH_END && nodes[edge.to] === undefined) {
      throw new InvalidArgumentError(`graph edge to unknown node "${edge.to}"`, { subcode: "validation_failed" });
    }
  }
  return Object.freeze({
    state: stateSchema,
    stateSchema,
    entry,
    nodes: Object.freeze({ ...nodes }),
    edges: Object.freeze([...edges]),
    maxIterations: (def as GraphDefinition<S>).maxIterations,
  });
}

/**
 * Validate + freeze a graph definition. Cycles are bounded by the
 * required positive `maxIterations` (global node-execution cap) —
 * unbounded cyclic edges are rejected at definition time.
 */
export function defineGraph<S>(def: DefineGraphOptions<S>): GraphDefinition<S> {
  return validateGraphDefinition<S>(def);
}

interface GraphNodeEnvelope<S> {
  patch: Partial<S>;
  routed: boolean;
  next: string | null;
}

function validateGraphState<S>(schema: SchemaLike<S>, state: unknown, what: string): S {
  try {
    return validateWithSchema(schema, state, what);
  } catch (err) {
    if (err instanceof InvalidArgumentError) {
      throw new GraphStateSchemaError(err.message, { cause: err, details: { node: what } });
    }
    throw err;
  }
}

/**
 * Execute a graph as recorded steps: each node visit runs as step
 * `graph/<node>` returning a shallow-merge patch that is validated
 * against the state schema before folding. Reserved keys (`approved`
 * from non-HITL nodes, any `__arp*`) are rejected (S-145). A node with
 * no outgoing edges, a router returning `null`, or an edge to `$end`
 * terminates the run; a node with edges none of which match is a
 * `GraphDeadEndError`. Live narration via `ctx.status.set`. The state
 * schema must declare every state key (undeclared patch keys are
 * stripped by schema validation, except reserved keys which throw).
 */
export async function runGraph<S, I = unknown>(ctx: AgentContext<I>, definition: GraphDefinition<S> | DefineGraphOptions<S>, initialState: S, runOpts: GraphRunOptions<S> = {}): Promise<S> {
  const def = validateGraphDefinition<S>(definition);
  const maxIterations = runOpts.maxIterations ?? def.maxIterations;
  assertPositiveInt(maxIterations, "graph run maxIterations");
  const anyCtx = ctx as unknown as AnyCtx;

  if (isRecord(initialState)) assertNoReservedStateKeysPg(initialState as Record<string, unknown>);
  function assertNoReservedStateKeysPg(rec: Record<string, unknown>): void {
    for (const key of Object.keys(rec)) {
      if (key.startsWith(RESERVED_STATE_PREFIX)) {
        throw new ReservedStateError(`graph initial state key "${key}" is reserved/system-owned (__arp*)`, { key, node: def.entry });
      }
    }
  }

  const loop = async (): Promise<S> => {
    let state = validateGraphState(def.stateSchema, initialState, "graph initial state");
    let current = def.entry;
    const visited: string[] = [];
    const visitCounts = new Map<string, number>();

    for (;;) {
      if (visited.length >= maxIterations) {
        throw new GraphIterationLimitError(`graph exceeded maxIterations (${maxIterations}) at node "${current}"`, {
          node: current,
          visited: [...visited],
          maxIterations,
        });
      }
      const node = def.nodes[current] as GraphNode<S>;
      const visit = visitCounts.get(current) ?? 0;
      visitCounts.set(current, visit + 1);
      visited.push(current);
      ctx.status.set({ title: `Graph: ${current}` });
      if (runOpts.onNode !== undefined) runOpts.onNode(current, state);

      const envelope: GraphNodeEnvelope<S> = await ctx.step(`graph/${current}`, async (): Promise<GraphNodeEnvelope<S>> => {
        const frozen: Readonly<S> = Object.freeze({ ...state }) as Readonly<S>;
        switch (node.kind) {
          case "step": {
            const patch = (await node.run(anyCtx, frozen)) ?? {};
            return { patch: patch as Partial<S>, routed: false, next: null };
          }
          case "tool": {
            const toolArgs = node.args(frozen);
            const result: unknown = await anyCtx.tools.call(node.tool, toolArgs, {
              ...(node.tool.idempotency === "idempotent_with_key"
                ? { idempotencyKey: node.idempotencyKey ?? `graph:${current}:${visit}:${node.tool.name}` }
                : {}),
            });
            const patch = node.apply !== undefined ? ((await node.apply(result, frozen)) ?? {}) : {};
            return { patch: patch as Partial<S>, routed: false, next: null };
          }
          case "subAgent": {
            const childOut: unknown = await anyCtx.callAgent(node.agent, node.input(frozen), {
              ...(node.budget !== undefined ? { budget: node.budget } : {}),
              ...(node.budgetMinor !== undefined ? { budgetMinor: node.budgetMinor } : {}),
              ...(node.scopes !== undefined ? { scopes: node.scopes } : {}),
              ...(node.timeoutMs !== undefined ? { timeoutMs: node.timeoutMs } : {}),
              ...(node.outputSchema !== undefined ? { outputSchema: node.outputSchema } : {}),
            });
            const patch = node.output !== undefined ? ((await node.output(childOut, frozen)) ?? {}) : {};
            return { patch: patch as Partial<S>, routed: false, next: null };
          }
          case "router": {
            const r = await node.route(frozen);
            if (typeof r === "string" || r === null) return { patch: {}, routed: true, next: r };
            return { patch: (r.patch ?? {}) as Partial<S>, routed: true, next: r.next };
          }
          case "hitl": {
            const promptRaw = node.prompt(frozen);
            const prompt: GraphHitlPrompt = typeof promptRaw === "string" ? { title: promptRaw } : promptRaw;
            if (prompt.title === "") throw new InvalidArgumentError(`graph hitl node "${current}" prompt requires a title`, { subcode: "validation_failed" });
            const decision = await anyCtx.approval.request({
              key: `graph:${current}:${visit}`,
              title: prompt.title,
              ...(prompt.description !== undefined ? { description: prompt.description } : {}),
              preview: prompt.preview ?? prompt.title,
              ...(prompt.risk !== undefined ? { risk: prompt.risk } : {}),
              ...(prompt.affectedResources !== undefined ? { affectedResources: prompt.affectedResources } : {}),
              ...(node.timeoutMs !== undefined ? { timeoutMs: node.timeoutMs } : prompt.timeoutMs !== undefined ? { timeoutMs: prompt.timeoutMs } : {}),
              onDenied: "return",
            });
            const patch = (await node.apply(decision, frozen)) ?? {};
            return { patch: patch as Partial<S>, routed: false, next: null };
          }
        }
      });

      const patchRec = (envelope.patch ?? {}) as Record<string, unknown>;
      if (!isRecord(patchRec)) {
        throw new GraphStateSchemaError(`graph node "${current}" returned a non-object patch`, { details: { node: current } });
      }
      assertNoReservedStateKeys(patchRec, node.kind, current);
      state = validateGraphState(def.stateSchema, { ...state, ...patchRec }, `graph state after node "${current}"`);

      // Routing
      if (envelope.routed) {
        if (envelope.next === null || envelope.next === GRAPH_END) return state;
        if (def.nodes[envelope.next] === undefined) {
          throw new GraphDeadEndError(`graph router at "${current}" returned unknown node "${envelope.next}"`, { node: current });
        }
        current = envelope.next;
        continue;
      }
      const outgoing = def.edges.filter((e) => e.from === current);
      if (outgoing.length === 0) return state; // terminal node
      let next: string | undefined;
      for (const edge of outgoing) {
        let matches: boolean;
        try {
          matches = edge.when === undefined || edge.when(state);
        } catch (err) {
          throw new GraphDeadEndError(`graph edge ${current}->${edge.to} predicate threw: ${errorMessage(err)}`, { node: current, cause: err });
        }
        if (matches) {
          next = edge.to;
          break;
        }
      }
      if (next === undefined) {
        throw new GraphDeadEndError(`graph dead end at node "${current}": no outgoing edge matched`, { node: current });
      }
      if (next === GRAPH_END) return state;
      current = next;
    }
  };

  return withBudgetScope(anyCtx, "graph", runOpts.budget, loop);
}

// ------------------------------------------------------------ 3. mapReduce

export type MapItemErrorPolicy = "fail_fast" | "collect_errors" | "retry_failed";

export interface MapItemError {
  index: number;
  message: string;
  code?: string;
}

export interface MapReduceOptions<ItemOut, Merged> {
  concurrency?: number;
  /** Total escrow split equally across branches by Layer-1 `ctx.parallel` budget (M5). */
  budgetMinor?: number;
  onItemError?: MapItemErrorPolicy;
  /** Total attempts per item under `retry_failed` (including the first). Default 2. */
  maxAttempts?: number;
  reduce?: (ctx: AnyCtx, parts: readonly ItemOut[]) => Promise<Merged> | Merged;
  /** Pairwise/tree reduce via `reduce` (depth ≈ log_fanIn(n)). `reduce` must accept merged values as well as item outputs. */
  hierarchical?: boolean;
  mergeFanIn?: number;
}

export interface MapReduceResult<ItemOut, Merged> {
  output: Merged;
  /** Successful item outputs in input (index) order. */
  results: ItemOut[];
  errors: MapItemError[];
  failedIndices: number[];
  partial: boolean;
  total: number;
}

type ItemOutcome<ItemOut> = { index: number; ok: true; value: ItemOut } | { index: number; ok: false; message: string; code?: string };

/**
 * Deterministic fan-out over `items` (index order is the chunk order;
 * completion order never leaks into result order), then a recorded
 * merge. Per-item budget slices come from Layer-1 parallel escrow.
 * Partial failures are always labelled (`partial`, `errors[]`);
 * `fail_fast` throws `MapItemFailedError` and skips the merge —
 * in-flight items finish-or-are-recorded first (cookbook §5.6).
 */
export async function runMapReduce<Item, ItemOut, Merged = ItemOut[], I = unknown>(
  ctx: AgentContext<I>,
  items: readonly Item[],
  worker: (ctx: AnyCtx, item: Item, index: number) => Promise<ItemOut> | ItemOut,
  opts: MapReduceOptions<ItemOut, Merged> = {},
): Promise<MapReduceResult<ItemOut, Merged>> {
  const concurrency = opts.concurrency ?? 4;
  assertPositiveInt(concurrency, "mapReduce concurrency");
  const policy: MapItemErrorPolicy = opts.onItemError ?? "collect_errors";
  const maxAttempts = opts.maxAttempts ?? 2;
  if (policy === "retry_failed") assertPositiveInt(maxAttempts, "mapReduce maxAttempts");
  if (opts.budgetMinor !== undefined) assertPositiveInt(opts.budgetMinor, "mapReduce budgetMinor");
  const fanIn = opts.mergeFanIn ?? 2;
  if (fanIn < 2) throw new InvalidArgumentError("mapReduce mergeFanIn must be >= 2", { subcode: "validation_failed" });

  const anyCtx = ctx as unknown as AnyCtx;
  ctx.status.set({ title: `MapReduce: ${items.length} items`, detail: `concurrency ${concurrency}` });

  const outcomes = await ctx.parallel(
    items,
    async (item: Item, index: number): Promise<ItemOutcome<ItemOut>> => {
      const attempts = policy === "retry_failed" ? maxAttempts : 1;
      let lastErr: unknown;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          const value = await worker(anyCtx, item, index);
          return { index, ok: true, value };
        } catch (err) {
          lastErr = err;
        }
      }
      const code = errorCode(lastErr);
      return { index, ok: false, message: errorMessage(lastErr), ...(code !== undefined ? { code } : {}) };
    },
    {
      concurrency,
      failFast: false,
      ...(opts.budgetMinor !== undefined ? { budgetMinor: opts.budgetMinor } : {}),
    },
  );

  const sorted = [...outcomes].sort((a, b) => a.index - b.index);
  const errors: MapItemError[] = [];
  const results: ItemOut[] = [];
  for (const o of sorted) {
    if (o.ok) results.push(o.value);
    else errors.push({ index: o.index, message: o.message, ...(o.code !== undefined ? { code: o.code } : {}) });
  }

  if (policy === "fail_fast" && errors.length > 0) {
    const first = errors[0] as MapItemError;
    throw new MapItemFailedError(`mapReduce item ${first.index} failed: ${first.message}`, {
      index: first.index,
      ...(first.code !== undefined ? { details: { item_code: first.code } } : {}),
    });
  }

  let output: Merged;
  if (opts.reduce !== undefined) {
    const reduce = opts.reduce;
    if (opts.hierarchical === true || opts.mergeFanIn !== undefined) {
      if (results.length === 0) {
        output = await ctx.step("mapReduce.merge", async () => reduce(anyCtx, []));
      } else {
        let level: unknown[] = [...results];
        let depth = 0;
        while (level.length > 1) {
          const nextLevel: unknown[] = [];
          for (let g = 0; g < level.length; g += fanIn) {
            const group = level.slice(g, g + fanIn);
            const groupIdx = g / fanIn;
            nextLevel.push(await ctx.step(`mapReduce.merge.${depth}.${groupIdx}`, async () => reduce(anyCtx, group as ItemOut[])));
          }
          level = nextLevel;
          depth += 1;
        }
        output = level[0] as Merged;
      }
    } else {
      output = await ctx.step("mapReduce.merge", async () => reduce(anyCtx, [...results]));
    }
  } else {
    output = results as unknown as Merged;
  }

  return { output, results, errors, failedIndices: errors.map((e) => e.index), partial: errors.length > 0, total: items.length };
}

// ------------------------------------------------------------ 4. evaluatorOptimizer

export interface Evaluation {
  /** Score on the caller's rubric scale (convention: [0, 1]). */
  score: number;
  critique?: string;
  scores?: Record<string, number>;
}

export interface EvaluatorLineageEntry<Draft = unknown> {
  iteration: number;
  draft: Draft;
  score: number;
  critique: string;
  scores?: Record<string, number>;
  draftRef?: ArtifactRef;
  critiqueRef?: ArtifactRef;
}

export interface EvaluatorOptimizerOptions<Draft> {
  generate: (ctx: AnyCtx, critique: string | undefined, iteration: number) => Promise<Draft> | Draft;
  evaluate: (ctx: AnyCtx, draft: Draft, iteration: number) => Promise<Evaluation> | Evaluation;
  threshold: number;
  maxIterations: number;
  budget?: PatternBudget;
  /** Default false: exhaustion below threshold throws (labelled). True returns the best draft labelled `acceptedBelowThreshold`. */
  acceptBestOnExhaustion?: boolean;
}

export interface EvaluatorOptimizerResult<Draft> {
  draft: Draft;
  iteration: number;
  score: number;
  passed: boolean;
  acceptedBelowThreshold: boolean;
  lineage: EvaluatorLineageEntry<Draft>[];
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return JSON.stringify(String(value));
  }
}

/**
 * Generate → evaluate → revise loop. Drafts and critiques are stored
 * as JSON artifacts on every iteration (lineage is never deleted,
 * including worse drafts). Returns the first draft meeting
 * `threshold`; on exhaustion either throws
 * `EvaluatorThresholdNotMetError` carrying the lineage or, with
 * `acceptBestOnExhaustion`, returns the best draft labelled.
 */
export async function runEvaluatorOptimizer<Draft, I = unknown>(ctx: AgentContext<I>, opts: EvaluatorOptimizerOptions<Draft>): Promise<EvaluatorOptimizerResult<Draft>> {
  assertPositiveInt(opts.maxIterations, "evaluatorOptimizer maxIterations");
  if (!Number.isFinite(opts.threshold)) {
    throw new InvalidArgumentError("evaluatorOptimizer threshold must be a finite number", { subcode: "validation_failed" });
  }
  const anyCtx = ctx as unknown as AnyCtx;

  return withBudgetScope(anyCtx, "evaluatorOptimizer", opts.budget, async () => {
    const lineage: EvaluatorLineageEntry<Draft>[] = [];
    let critique: string | undefined;
    let best: EvaluatorLineageEntry<Draft> | undefined;

    for (let iteration = 0; iteration < opts.maxIterations; iteration += 1) {
      await assertBudgetRemaining(ctx, opts.budget, `evaluatorOptimizer iteration ${iteration}`);
      ctx.status.set({ title: `Draft ${iteration + 1}`, detail: `of ${opts.maxIterations}` });

      const draft = await ctx.step(`evaluatorOptimizer.generate.${iteration}`, async () => opts.generate(anyCtx, critique, iteration));
      const draftRef = await ctx.artifacts.put(safeJson(draft), { contentType: "application/json", filename: `evaluator-draft-${iteration}.json` });

      const evaluation = await ctx.step(`evaluatorOptimizer.evaluate.${iteration}`, async () => opts.evaluate(anyCtx, draft, iteration));
      if (!isRecord(evaluation) || typeof evaluation.score !== "number" || !Number.isFinite(evaluation.score)) {
        throw new InvalidArgumentError(`evaluatorOptimizer iteration ${iteration} evaluation must carry a finite numeric score`, { subcode: "validation_failed" });
      }
      const entryCritique = typeof evaluation.critique === "string" ? evaluation.critique : "";
      const critiqueRef = await ctx.artifacts.put(safeJson({ iteration, score: evaluation.score, critique: entryCritique, scores: evaluation.scores ?? null }), {
        contentType: "application/json",
        filename: `evaluator-critique-${iteration}.json`,
      });
      const entry: EvaluatorLineageEntry<Draft> = {
        iteration,
        draft,
        score: evaluation.score,
        critique: entryCritique,
        ...(evaluation.scores !== undefined ? { scores: evaluation.scores } : {}),
        draftRef,
        critiqueRef,
      };
      lineage.push(entry);
      if (best === undefined || entry.score > best.score) best = entry;
      critique = entryCritique;

      if (entry.score >= opts.threshold) {
        return { draft, iteration, score: entry.score, passed: true, acceptedBelowThreshold: false, lineage };
      }
    }

    if (opts.acceptBestOnExhaustion === true && best !== undefined) {
      return { draft: best.draft, iteration: best.iteration, score: best.score, passed: false, acceptedBelowThreshold: true, lineage };
    }
    throw new EvaluatorThresholdNotMetError(`evaluatorOptimizer did not reach threshold ${opts.threshold} in ${opts.maxIterations} iteration(s)`, {
      lineage: lineage as EvaluatorLineageEntry<unknown>[],
      ...(best !== undefined ? { bestScore: best.score } : {}),
      details: { threshold: opts.threshold, max_iterations: opts.maxIterations, best_iteration: best?.iteration ?? null },
    });
  });
}

// ------------------------------------------------------------ 5. supervisor / handoff / callAgent

export interface SupervisorWorker {
  name: string;
  /** Exact child pin (spawnChild requires App.C exact pins; selectors resolve via `callAgent`/`handoff`). */
  ref: AgentRef | AgentRefCamel;
  scopes?: readonly string[];
  budget?: PatternBudget | number;
  budgetMinor?: number;
  timeoutMs?: number;
  outputSchema?: SchemaLike<unknown>;
  /** Per-worker input value, or mapper from the supervisor task. Default: the task itself. */
  input?: unknown | ((task: unknown) => unknown);
}

export interface SupervisorOptions<Task = unknown, Out = unknown> {
  workers: readonly SupervisorWorker[];
  task: Task;
  inputFor?: (worker: SupervisorWorker, task: Task) => unknown;
  synthesize?: (ctx: AnyCtx, results: Readonly<Record<string, unknown>>) => Promise<Out> | Out;
  concurrency?: number;
  /** Default "propagate": first worker failure (worker order) throws after all workers settle. "collect" synthesizes/returns partial results with `errors`. */
  onWorkerError?: "propagate" | "collect";
}

export interface SupervisorResult<Out = unknown> {
  output: Out;
  results: Record<string, unknown>;
  errors: Record<string, string>;
  childRunIds: Record<string, string>;
}

function childCallOptsFromWorker(worker: SupervisorWorker): ChildCallOptions<unknown> {
  const opts: ChildCallOptions<unknown> = {};
  if (worker.budget !== undefined) opts.budget = worker.budget;
  if (worker.budgetMinor !== undefined) opts.budgetMinor = worker.budgetMinor;
  if (worker.scopes !== undefined) opts.scopes = worker.scopes;
  if (worker.timeoutMs !== undefined) opts.timeoutMs = worker.timeoutMs;
  if (worker.outputSchema !== undefined) opts.outputSchema = worker.outputSchema;
  return opts;
}

/**
 * Spawn every worker with attenuated scopes/budget (`spawnChild` —
 * the host intersects requested scopes with the parent grant and
 * escrows the sub-budget; the SDK only passes the request), await
 * all, then run the synthesizer step. Results are keyed by worker
 * name in declaration order.
 */
export async function runSupervisor<Task = unknown, Out = unknown, I = unknown>(ctx: AgentContext<I>, opts: SupervisorOptions<Task, Out>): Promise<SupervisorResult<Out>> {
  if (opts.workers.length === 0) throw new InvalidArgumentError("supervisor requires at least one worker", { subcode: "validation_failed" });
  const names = new Set<string>();
  for (const w of opts.workers) {
    if (w.name.trim() === "") throw new InvalidArgumentError("supervisor worker names must be non-empty", { subcode: "validation_failed" });
    if (names.has(w.name)) throw new InvalidArgumentError(`duplicate supervisor worker name "${w.name}"`, { subcode: "validation_failed" });
    names.add(w.name);
  }
  const anyCtx = ctx as unknown as AnyCtx;
  const concurrency = opts.concurrency ?? opts.workers.length;
  assertPositiveInt(concurrency, "supervisor concurrency");

  type WorkerOutcome =
    | { name: string; ok: true; value: unknown; childRunId: string }
    | { name: string; ok: false; message: string; childRunId?: string };
  const outcomes = await ctx.parallel(
    opts.workers,
    async (worker: SupervisorWorker): Promise<WorkerOutcome> => {
      ctx.status.set({ title: `Supervisor: ${worker.name}` });
      let childRunId: string | undefined;
      try {
        const input =
          opts.inputFor !== undefined
            ? opts.inputFor(worker, opts.task)
            : typeof worker.input === "function"
              ? (worker.input as (task: unknown) => unknown)(opts.task)
              : worker.input !== undefined
                ? worker.input
                : opts.task;
        const handle = await anyCtx.spawnChild(worker.ref, input, childCallOptsFromWorker(worker));
        childRunId = handle.childRunId;
        const value: unknown = await handle.await();
        return { name: worker.name, ok: true, value, childRunId };
      } catch (err) {
        return { name: worker.name, ok: false, message: errorMessage(err), ...(childRunId !== undefined ? { childRunId } : {}) };
      }
    },
    { concurrency, failFast: false },
  );

  const results: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const childRunIds: Record<string, string> = {};
  for (const o of outcomes) {
    if (o.childRunId !== undefined) childRunIds[o.name] = o.childRunId;
    if (o.ok) results[o.name] = o.value;
    else errors[o.name] = o.message;
  }

  const firstFailed = opts.workers.find((w) => errors[w.name] !== undefined);
  if (firstFailed !== undefined && opts.onWorkerError !== "collect") {
    throw new SupervisorWorkerFailedError(`supervisor worker "${firstFailed.name}" failed: ${errors[firstFailed.name] as string}`, {
      worker: firstFailed.name,
      ...(childRunIds[firstFailed.name] !== undefined ? { childRunId: childRunIds[firstFailed.name] as string } : {}),
      details: { errors },
    });
  }

  const output: Out =
    opts.synthesize !== undefined
      ? await ctx.step("supervisor.synthesize", async () => (opts.synthesize as NonNullable<SupervisorOptions<Task, Out>["synthesize"]>)(anyCtx, { ...results }))
      : (results as unknown as Out);
  return { output, results, errors, childRunIds };
}

export interface HandoffOptions {
  from?: string;
  to: AgentRefInput;
  input: unknown;
  scopes?: readonly string[];
  budget?: PatternBudget | number;
  budgetMinor?: number;
  timeoutMs?: number;
  outputSchema?: SchemaLike<unknown>;
}

function agentIdOf(ref: AgentRefInput): string {
  if (isRecord(ref)) {
    const id = ref["agent_id"] ?? ref["agentId"];
    if (typeof id === "string" && id !== "") return id;
  }
  return "unknown";
}

function isExactPin(ref: AgentRefInput): boolean {
  if (!isRecord(ref)) return false;
  const digest = (ref["content_digest"] ?? ref["contentDigest"]) as unknown;
  const version = (ref["agent_version"] ?? ref["agentVersion"]) as unknown;
  const id = (ref["agent_id"] ?? ref["agentId"]) as unknown;
  return typeof id === "string" && id !== "" && typeof version === "string" && version !== "" && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest);
}

/**
 * Single-transfer handoff: spawn + await one child with attenuated
 * scopes/budget. Exact pins go through `spawnChild`; selector forms
 * resolve through declared manifest pins via `callAgent` (App.C).
 */
export async function handoff<O = unknown, I = unknown>(ctx: AgentContext<I>, opts: HandoffOptions): Promise<O> {
  if (opts.to === undefined || opts.to === null) {
    throw new InvalidArgumentError("handoff requires a `to` agent ref", { subcode: "validation_failed" });
  }
  const anyCtx = ctx as unknown as AnyCtx;
  ctx.status.set({
    title: opts.from !== undefined ? `Handoff from ${opts.from}` : "Handoff",
    detail: agentIdOf(opts.to),
  });
  const callOpts: ChildCallOptions<O> = {};
  if (opts.budget !== undefined) callOpts.budget = opts.budget;
  if (opts.budgetMinor !== undefined) callOpts.budgetMinor = opts.budgetMinor;
  if (opts.scopes !== undefined) callOpts.scopes = opts.scopes;
  if (opts.timeoutMs !== undefined) callOpts.timeoutMs = opts.timeoutMs;
  if (opts.outputSchema !== undefined) callOpts.outputSchema = opts.outputSchema as SchemaLike<O>;
  if (isExactPin(opts.to)) {
    const handle = await anyCtx.spawnChild<O>(opts.to as AgentRef, opts.input, callOpts);
    return handle.await();
  }
  return anyCtx.callAgent<O>(opts.to, opts.input, callOpts);
}

/** Typed `ctx.callAgent` passthrough (exact-pin resolution stays host/codegen-side, App.C). */
export function callAgent<O = unknown, I = unknown>(ctx: AgentContext<I>, ref: AgentRefInput, input: unknown, opts?: CallAgentOptions<O>): Promise<O> {
  return ctx.callAgent<O>(ref, input, opts);
}

// ------------------------------------------------------------ patterns namespace

export const patterns = {
  reactLoop: runReactLoop,
  toolLoop: runReactLoop,
  graph: runGraph,
  defineGraph,
  runGraph,
  mapReduce: runMapReduce,
  evaluatorOptimizer: runEvaluatorOptimizer,
  supervisor: runSupervisor,
  handoff,
  callAgent,
} as const;
