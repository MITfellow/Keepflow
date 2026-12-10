/**
 * Tool definitions for publisher tool servers (@agentstore/tool-server, M5).
 *
 * A tool server is publisher-operated infrastructure OUTSIDE the agent
 * sandbox: the sandbox/host reaches it only through the Tool Gateway,
 * which remains the control point (kernel policy, grants, taint gates,
 * approvals — docs/sdk/06-security-model.md). This package only defines
 * and executes tools inside that boundary; it grants nothing by itself.
 *
 * Naming/idempotency tiers mirror `defineToolRef` in @agentstore/agent
 * (packages/sdk-ts/src/context.ts): the same three tiers, so a tool
 * declared here can be bound agent-side with the matching ToolRef.
 */
import { z } from "zod";

/** Minimal structural schema interface (Zod schemas satisfy it; same pattern as sdk-ts). */
export interface SchemaLike<I> {
  safeParse(data: unknown): { success: true; data: I } | { success: false; error: { issues: Array<{ path: Array<PropertyKey>; message: string }> } };
}

export type ToolRisk = "read" | "write_reversible" | "write_irreversible" | "destructive";

/** Idempotency tiers (identical spellings to sdk-ts ToolIdempotency). */
export type ToolIdempotencyTier = "idempotent" | "idempotent_with_key" | "non_idempotent";
export type ToolIdempotency = ToolIdempotencyTier;

/** Taint labels a tool's RETURN value may carry (06-security-model §5 lattice). */
export type ToolTaintReturn = "tainted" | "pii";

export type ToolErrorCode =
  | "tool_failed"
  | "not_found"
  | "permission_denied"
  | "invalid_argument"
  | "deadline_exceeded"
  | "internal_error";

export interface ToolFieldIssue {
  path: string;
  message: string;
}

/** Typed error crossing the wire (and thrown client-side from a wire error). */
export class ToolServerError extends Error {
  readonly code: ToolErrorCode;
  readonly fields?: ToolFieldIssue[];

  constructor(code: ToolErrorCode, message: string, opts?: { fields?: ToolFieldIssue[]; cause?: unknown }) {
    super(message);
    this.name = "ToolServerError";
    this.code = code;
    if (opts?.fields !== undefined) this.fields = opts.fields;
    if (opts?.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

/** Context handed to every tool handler. */
export interface ToolHandlerContext {
  readonly toolName: string;
  /** Same value as toolName (ARP tool_id spelling). */
  readonly toolId: string;
  /** Caller-supplied idempotency key, or null when the call carried none. */
  readonly idempotencyKey: string | null;
  /** Absolute deadline (epoch ms) for this invocation, or null when none was set. */
  readonly deadline: number | null;
  /** Alias of `deadline` (epoch ms). */
  readonly deadlineMs: number | null;
  readonly dryRun: boolean;
  /** Aborted when the invocation deadline passes. Handlers that block must cooperate. */
  readonly signal: AbortSignal;
  readonly labels: readonly string[];
  /**
   * Report progress. Accepts (percent, message) or just a message string.
   * Delivery is ordered before any later chunk/result on the same call.
   */
  progress(percent?: number, message?: string): void;
  progress(message?: string): void;
  /** Emit one streamed chunk (forwarded as a tool.chunk notification). */
  emitChunk(chunk: unknown): void;
}

/** Explicit streamed event yielded by a generator handler (plain yielded values are chunks). */
export interface ToolStreamEvent {
  chunk?: unknown;
  percent?: number;
  message?: string;
}

/** Wrapper outcome carrying an optional integer-minor-unit cost. */
export interface ToolOutcome<O> {
  result: O;
  costMinor?: number;
}

export function toolResult<O>(result: O, costMinor?: number): ToolOutcome<O> {
  return costMinor === undefined ? { result } : { result, costMinor };
}

/**
 * Handler return: the output value itself, a `{result, costMinor?}` wrapper,
 * a promise of either, or a (async) generator yielding chunks / ToolStreamEvents
 * and returning either of the former. A yielded object whose keys are a subset
 * of {chunk, percent, message} (with at least one present) is treated as a
 * ToolStreamEvent; any other yielded value is forwarded as a chunk.
 */
export type ToolHandlerReturn<O> =
  | O
  | ToolOutcome<O>
  | AsyncIterable<unknown>
  | Iterable<unknown>
  | Promise<O | ToolOutcome<O> | AsyncIterable<unknown> | Iterable<unknown>>;

export type ToolHandler<I, O> = (ctx: ToolHandlerContext, input: I) => ToolHandlerReturn<O>;

/**
 * Dry-run behaviour: a handler function, or `{simulate}` naming the simulation
 * explicitly. When a tool has no dryRun at all: read tools execute for real,
 * mutating tools return a simulated placeholder WITHOUT executing (never mutate).
 */
export type ToolDryRun<I, O> = ToolHandler<I, O> | { simulate: ToolHandler<I, O> };

export interface ToolDefInput<I, O> {
  name: string;
  description?: string;
  input: SchemaLike<I>;
  output: SchemaLike<O>;
  risk: ToolRisk;
  idempotency: ToolIdempotencyTier;
  /** Labels the return value may carry. Default: [] (tool claims none). */
  taintReturns?: readonly ToolTaintReturn[];
  /** Per-tool relative timeout (ms); a caller's deadline can only tighten it. */
  timeoutMs?: number;
  /** JSON Schema passthrough (e.g. an MCP tool's declared inputSchema). */
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  dryRun?: ToolDryRun<I, O>;
  handler: ToolHandler<I, O>;
}

export interface ToolDef<I = unknown, O = unknown> {
  readonly name: string;
  readonly description?: string;
  readonly input: SchemaLike<I>;
  readonly output: SchemaLike<O>;
  readonly risk: ToolRisk;
  readonly idempotency: ToolIdempotencyTier;
  readonly taintReturns: readonly ToolTaintReturn[];
  readonly timeoutMs?: number;
  readonly inputSchema?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly dryRun?: ToolDryRun<I, O>;
  readonly handler: ToolHandler<I, O>;
}

// Registry erasure type: input/handler are contravariant, so heterogeneous
// tool lists are carried as ToolDef<any, any>. Erased handlers are only ever
// invoked after their own input schema has parsed the arguments.
export type AnyToolDef = ToolDef<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- registry erasure (see above)

const RISKS: ReadonlySet<string> = new Set(["read", "write_reversible", "write_irreversible", "destructive"]);
const TIERS: ReadonlySet<string> = new Set(["idempotent", "idempotent_with_key", "non_idempotent"]);

/** Define (and validate) a tool. Throws TypeError on a malformed definition. */
export function defineTool<I, O>(def: ToolDefInput<I, O>): ToolDef<I, O> {
  if (typeof def.name !== "string" || def.name.trim() === "" || /\s/.test(def.name)) {
    throw new TypeError(`defineTool requires a non-empty, whitespace-free name, got ${JSON.stringify(def.name)}`);
  }
  if (typeof def.input?.safeParse !== "function" || typeof def.output?.safeParse !== "function") {
    throw new TypeError(`defineTool(${def.name}): input and output must be Zod schemas (safeParse)`);
  }
  if (!RISKS.has(def.risk)) {
    throw new TypeError(`defineTool(${def.name}): risk must be one of read|write_reversible|write_irreversible|destructive`);
  }
  if (!TIERS.has(def.idempotency)) {
    throw new TypeError(`defineTool(${def.name}): idempotency must be one of idempotent|idempotent_with_key|non_idempotent`);
  }
  if (typeof def.handler !== "function") {
    throw new TypeError(`defineTool(${def.name}): handler must be a function`);
  }
  if (def.timeoutMs !== undefined && (!Number.isFinite(def.timeoutMs) || def.timeoutMs <= 0)) {
    throw new TypeError(`defineTool(${def.name}): timeoutMs must be a positive finite number`);
  }
  const taint: ToolTaintReturn[] = [];
  for (const t of def.taintReturns ?? []) {
    if (t !== "tainted" && t !== "pii") {
      throw new TypeError(`defineTool(${def.name}): taintReturns entries must be "tainted" or "pii"`);
    }
    if (!taint.includes(t)) taint.push(t);
  }
  if (def.dryRun !== undefined) {
    const d = def.dryRun;
    const ok = typeof d === "function" || (typeof d === "object" && d !== null && typeof d.simulate === "function");
    if (!ok) throw new TypeError(`defineTool(${def.name}): dryRun must be a handler or {simulate: handler}`);
  }
  const out: ToolDef<I, O> = {
    name: def.name,
    input: def.input,
    output: def.output,
    risk: def.risk,
    idempotency: def.idempotency,
    taintReturns: Object.freeze(taint),
    handler: def.handler,
    ...(def.description !== undefined ? { description: def.description } : {}),
    ...(def.timeoutMs !== undefined ? { timeoutMs: def.timeoutMs } : {}),
    ...(def.inputSchema !== undefined ? { inputSchema: def.inputSchema } : {}),
    ...(def.outputSchema !== undefined ? { outputSchema: def.outputSchema } : {}),
    ...(def.dryRun !== undefined ? { dryRun: def.dryRun } : {}),
  };
  return Object.freeze(out);
}

/** Metadata row returned by tools.list (risk/idempotency/taint are gateway policy inputs). */
export interface ToolListEntry {
  name: string;
  tool_id: string;
  description?: string;
  risk: ToolRisk;
  idempotency: ToolIdempotencyTier;
  taintReturns: ToolTaintReturn[];
  timeoutMs?: number;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

/**
 * Best-effort Zod -> JSON Schema conversion for listings (zod's own
 * `toJSONSchema`, $schema stripped for embedding). Unsupported schemas fall
 * back to `{}` (accept-anything) rather than throwing at listing time; the
 * authoritative validation is always the Zod schema itself at call time.
 */
export function schemaToJsonSchema(schema: unknown): Record<string, unknown> {
  try {
    const converted: unknown = z.toJSONSchema(schema as never);
    if (typeof converted === "object" && converted !== null && !Array.isArray(converted)) {
      const { $schema: _ignored, ...rest } = converted as Record<string, unknown>;
      return rest;
    }
  } catch {
    // Fall through to accept-anything.
  }
  return {};
}

/** Public listing metadata for one tool (declared passthrough schemas win). */
export function toolListEntry(tool: AnyToolDef): ToolListEntry {
  const entry: ToolListEntry = {
    name: tool.name,
    tool_id: tool.name,
    risk: tool.risk,
    idempotency: tool.idempotency,
    taintReturns: [...tool.taintReturns],
    inputSchema: tool.inputSchema ?? schemaToJsonSchema(tool.input),
    outputSchema: tool.outputSchema ?? schemaToJsonSchema(tool.output),
  };
  if (tool.description !== undefined) entry.description = tool.description;
  if (tool.timeoutMs !== undefined) entry.timeoutMs = tool.timeoutMs;
  return entry;
}

/** Normalize a tool's dryRun declaration to {handler, simulated} or undefined. */
export function normalizeDryRun<I, O>(tool: ToolDef<I, O>): { handler: ToolHandler<I, O>; simulated: boolean } | undefined {
  const d = tool.dryRun;
  if (d === undefined) return undefined;
  if (typeof d === "function") return { handler: d, simulated: false };
  return { handler: d.simulate, simulated: true };
}
