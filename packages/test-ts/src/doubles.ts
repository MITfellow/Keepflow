/**
 * Test doubles for @agentstore/test: scripted model entries, tool doubles
 * with fault schedules, and approval decision specs. These are plain data
 * + small pure helpers; the stateful selection/recording lives in
 * harness.ts. Nothing here imports production SDK code beyond types.
 */
import type { ModelScriptEntry as HostModelEntry, ToolScript } from "../../arp-spec/src/simulator/index.js";

export type { HostModelEntry, ToolScript };

/** HTTP-ish fault spec shared by model and tool doubles. */
export interface FaultSpec {
  /** HTTP-style status shorthand: 429 -> rate_limited, 500/503 -> unavailable. */
  status?: number;
  /** Explicit ARP error code (wins over status mapping). */
  code?: string;
  message?: string;
  /** Defaults to true for 429/5xx-mapped faults, false otherwise. */
  retryable?: boolean;
}

export function faultToWireError(fault: FaultSpec, fallbackMessage: string): { code: string; message: string; retryable: boolean } {
  let code = fault.code;
  let retryable = fault.retryable;
  if (code === undefined) {
    if (fault.status === 429) {
      code = "rate_limited";
    } else if (fault.status !== undefined && fault.status >= 400 && fault.status < 500) {
      code = "invalid_argument";
    } else {
      // No status / 5xx: transient by default — fault injection exists to
      // exercise retry paths, so retryable defaults to true here.
      code = "unavailable";
    }
    retryable ??= code === "rate_limited" || code === "unavailable";
  } else if (retryable === undefined) {
    retryable = code === "rate_limited" || code === "unavailable";
  }
  return { code, message: fault.message ?? fallbackMessage, retryable: retryable ?? false };
}

// --------------------------------------------------------------------- model

export interface ModelUsageSpec {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

export type ModelRespond =
  | string
  | { text: string; usage?: ModelUsageSpec; costMinor?: number }
  | { object: unknown; usage?: ModelUsageSpec; costMinor?: number }
  | { content: unknown; usage?: ModelUsageSpec; costMinor?: number }
  | { error: FaultSpec }
  | { chunks: unknown[]; usage?: ModelUsageSpec; costMinor?: number };

export interface ModelMatchSpec {
  prompt?: RegExp | string;
  /** 0-based model-call (model.generate wire) index. */
  turn?: number;
  /** Matches when the most recent tool.call wire used this tool id. */
  tool?: string;
}

/**
 * One scripted model turn. `match` may be a prompt RegExp/substring, a
 * turn index (number), or a ModelMatchSpec (all present fields must hold).
 * Entries without a match are sequential defaults consumed in order.
 */
export interface ModelScriptEntry {
  match?: RegExp | string | number | ModelMatchSpec;
  respond: ModelRespond;
  usage?: ModelUsageSpec;
  costMinor?: number;
}

/** Branded scripted-model double created by scriptedModel()/failingModel(). */
export interface ScriptedModel {
  readonly __agentstoreScriptedModel: true;
  readonly entries: readonly ModelScriptEntry[];
}

function normalizeEntry(entry: ModelScriptEntry | string): ModelScriptEntry {
  return typeof entry === "string" ? { respond: entry } : entry;
}

export function scriptedModel(entries: ReadonlyArray<ModelScriptEntry | string>): ScriptedModel {
  return Object.freeze({
    __agentstoreScriptedModel: true as const,
    entries: Object.freeze(entries.map((e) => Object.freeze(normalizeEntry(e)))),
  });
}

/** A model double whose every (first `times`) turns fail with the given fault. */
export function failingModel(
  spec: FaultSpec & { times?: number } = {},
): ScriptedModel {
  const times = spec.times ?? 1;
  if (!Number.isInteger(times) || times < 1) {
    throw new RangeError(`failingModel: times must be a positive integer, got ${String(times)}`);
  }
  const { times: _ignored, ...fault } = spec;
  return scriptedModel(Array.from({ length: times }, () => ({ respond: { error: { ...fault } } })));
}

export function isScriptedModel(value: unknown): value is ScriptedModel {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __agentstoreScriptedModel?: unknown }).__agentstoreScriptedModel === true &&
    Array.isArray((value as { entries?: unknown }).entries)
  );
}

export interface ModelCallInfo {
  index: number;
  promptText: string;
  model: string | undefined;
  stepPath: string;
  idempotencyKey: string | null;
  lastToolId: string | undefined;
  stream: boolean;
}

export interface SelectedModelEntry {
  hostEntry: HostModelEntry;
  /** Present only for {chunks} responds on a streaming wire. */
  chunks?: unknown[] | undefined;
}

function respondParts(respond: ModelRespond): {
  content?: unknown;
  error?: FaultSpec;
  chunks?: unknown[];
  usage?: ModelUsageSpec;
  costMinor?: number;
} {
  if (typeof respond === "string") return { content: respond };
  if ("error" in respond) return { error: respond.error };
  if ("chunks" in respond) return { chunks: respond.chunks, usage: respond.usage, costMinor: respond.costMinor };
  if ("text" in respond) return { content: respond.text, usage: respond.usage, costMinor: respond.costMinor };
  if ("object" in respond) return { content: JSON.stringify(respond.object), usage: respond.usage, costMinor: respond.costMinor };
  return { content: respond.content, usage: respond.usage, costMinor: respond.costMinor };
}

export function convertModelEntry(entry: ModelScriptEntry, call: ModelCallInfo): SelectedModelEntry {
  const parts = respondParts(entry.respond);
  const usage = entry.usage ?? parts.usage;
  const costMinor = entry.costMinor ?? parts.costMinor;
  if (parts.error !== undefined) {
    const wire = faultToWireError(parts.error, "scripted model fault");
    return {
      hostEntry: {
        error: wire,
        ...(usage !== undefined ? { usage } : {}),
        ...(costMinor !== undefined ? { costMinor } : {}),
      },
    };
  }
  if (parts.chunks !== undefined) {
    if (call.stream) {
      // The host ignores the script entry on the streaming leg; the bridge
      // produces these chunks via produceStreamChunk/endStream.
      return { hostEntry: {}, chunks: parts.chunks };
    }
    // Non-streaming generate/object wires collapse chunks to joined text
    // (the TS SDK rejects streaming results on those surfaces — see README).
    const text = parts.chunks.map((c) => (typeof c === "string" ? c : JSON.stringify(c))).join("");
    return {
      hostEntry: {
        content: text,
        ...(usage !== undefined ? { usage } : {}),
        ...(costMinor !== undefined ? { costMinor } : {}),
      },
    };
  }
  return {
    hostEntry: {
      content: parts.content,
      ...(usage !== undefined ? { usage } : {}),
      ...(costMinor !== undefined ? { costMinor } : {}),
    },
  };
}

export function modelEntryMatches(entry: ModelScriptEntry, call: ModelCallInfo): boolean {
  const match = entry.match;
  if (match === undefined) return true;
  if (typeof match === "number") return match === call.index;
  if (match instanceof RegExp) return match.test(call.promptText);
  if (typeof match === "string") return call.promptText.includes(match);
  if (match.prompt !== undefined) {
    const ok = match.prompt instanceof RegExp ? match.prompt.test(call.promptText) : call.promptText.includes(match.prompt);
    if (!ok) return false;
  }
  if (match.turn !== undefined && match.turn !== call.index) return false;
  if (match.tool !== undefined && match.tool !== call.lastToolId) return false;
  return true;
}

// ---------------------------------------------------------------------- tools

export interface ToolCallContext {
  toolId: string;
  /** 0-based execution count for this tool on this harness (host-side). */
  callIndex: number;
}

export type ToolHandler = (args: unknown, ctx: ToolCallContext) => unknown | Promise<unknown>;

export interface ToolDoubleSpec {
  /** Fixed result returned on success (ignored when handler is present). */
  result?: unknown;
  handler?: ToolHandler;
  /** Number of leading calls that fail with `error` (retryable by default). */
  failTimes?: number;
  error?: FaultSpec;
  labels?: string[];
  allowsSecret?: boolean;
  credentialSlots?: string[];
  requiresApproval?: boolean;
  costMinor?: number;
}

/**
 * A tool double: a handler function, a fixed-result/fault spec object, or
 * (via toolResult/faultyTool helpers) the same specs built concisely.
 */
export type ToolDouble = ToolHandler | ToolDoubleSpec;

export function toolResult(result: unknown): ToolDoubleSpec {
  return { result };
}

export function faultyTool(spec: ToolDoubleSpec & { failTimes: number }): ToolDoubleSpec {
  return { ...spec };
}

export function toToolScript(toolId: string, spec: ToolDouble): ToolScript {
  let executions = 0;
  const wrapHandler = (handler: ToolHandler): ToolScript["handler"] =>
    (args: unknown) => handler(args, { toolId, callIndex: executions++ });
  if (typeof spec === "function") {
    return { handler: wrapHandler(spec) };
  }
  const failTimes = spec.failTimes ?? 0;
  if (!Number.isInteger(failTimes) || failTimes < 0) {
    throw new RangeError(`tool double for ${toolId}: failTimes must be a non-negative integer, got ${String(failTimes)}`);
  }
  const wire = faultToWireError(spec.error ?? {}, `tool double fault injected for ${toolId}`);
  const script = Array.from({ length: failTimes }, () => ({ error: wire }));
  const out: ToolScript = {};
  if (script.length > 0) out.script = script;
  if (spec.result !== undefined) out.result = spec.result;
  if (spec.handler !== undefined) out.handler = wrapHandler(spec.handler);
  if (spec.labels !== undefined) out.labels = spec.labels;
  if (spec.allowsSecret !== undefined) out.allowsSecret = spec.allowsSecret;
  if (spec.credentialSlots !== undefined) out.credentialSlots = spec.credentialSlots;
  if (spec.requiresApproval !== undefined) out.requiresApproval = spec.requiresApproval;
  if (spec.costMinor !== undefined) out.costMinor = spec.costMinor;
  return out;
}

// ------------------------------------------------------------------ approvals

export type ApprovalDecision = "approved" | "denied" | "expired";

export interface ApprovalRequestInfo {
  key: string;
  title: string;
  prompt: string;
  preview: string;
  risk: string | undefined;
  scopes: string[];
  actions: unknown;
  stepPath: string;
  params: Record<string, unknown>;
}

export type ApprovalHandlerResult = ApprovalDecision | "approve" | "deny" | { decision: ApprovalDecision | "approve" | "deny"; reason?: string };

export type ApprovalHandler = (key: string, req: ApprovalRequestInfo) => ApprovalHandlerResult | Promise<ApprovalHandlerResult>;

export type ApprovalAuto =
  | "approve"
  | "deny"
  | Record<string, "approve" | "deny" | ApprovalDecision>
  | ReadonlyArray<{ pattern: string | RegExp; decision: "approve" | "deny" | ApprovalDecision; reason?: string }>;

export interface ApprovalsOptions {
  auto?: ApprovalAuto;
  onApproval?: ApprovalHandler;
}

export type ApprovalsSpec = ApprovalsOptions | "approve" | "deny";

export function normalizeApprovalDecision(value: ApprovalHandlerResult): { decision: ApprovalDecision; reason?: string } {
  if (typeof value === "string") {
    if (value === "approve" || value === "approved") return { decision: "approved" };
    if (value === "deny" || value === "denied") return { decision: "denied" };
    if (value === "expired") return { decision: "expired" };
    throw new TypeError(`approval handler returned unknown decision: ${value}`);
  }
  const inner = normalizeApprovalDecision(value.decision);
  return { decision: inner.decision, ...(value.reason !== undefined ? { reason: value.reason } : {}) };
}
