/**
 * Studio interpreter (dogfood SDK agent, S-127 / 02 §9.3 P4): an ordinary
 * Layer-1 SDK agent that executes a Studio Agent IR document
 * (`@agentstore/arp-spec` `AgentIr`, `ir/1`) as data.
 *
 * There is no privileged interpreter path: every effect goes through the
 * public Layer-1 surface of `@agentstore/agent` (`ctx.step` per node
 * transition named `ir/<nodeId>`, `ctx.model`, `ctx.tools.call`,
 * `ctx.approval.request`, `ctx.input.request`, `ctx.sleep`,
 * `ctx.spawnChild`, `ctx.ui.render`, `ctx.parallel`). Host/kernel/gateway
 * authority is unchanged; this package only orchestrates.
 *
 * Execution semantics for the M6 supported subset (see README.md):
 * - Entry is the first declared node with no incoming edges that is not a
 *   parallel branch root (fallbacks documented in README).
 * - Node outputs are patches shallow-merged into a `Record<string, unknown>`
 *   state seeded from `input.input`.
 * - Branch routing: edge conditions win (first true, in declared order),
 *   else positional (first edge = true, second = false). Loop routing is
 *   positional (first edge = body, second = exit) with the node condition
 *   as the exit predicate, bounded by `max_iterations`.
 * - Parallel branches run via `ctx.parallel` over per-branch regions and
 *   converge at the first shared successor.
 */
import { AgentIrSchema } from "@agentstore/arp-spec";
import {
  InvalidArgumentError,
  QuotaExceededError,
  UnsupportedError,
  assertUiComponentShape,
  defineAgent,
  type AgentContext,
  type AgentDefinition,
  type ModelTier,
  type SchemaLike,
  type ToolRef,
  type UiComponent,
} from "@agentstore/agent";
import { z } from "zod";
import { evaluateCondition } from "./condition.js";

/** Agent input: an IR graph plus the initial state/input. Hooks are programmatic only (`hooks` must be absent). */
export const StudioInterpreterInputSchema = z.strictObject({
  graph: AgentIrSchema,
  input: z.unknown(),
  hooks: z.never().optional(),
});
export type StudioInterpreterInput = z.infer<typeof StudioInterpreterInputSchema>;

/** Agent output: the final interpreted state. */
export const StudioInterpreterOutputSchema = z.record(z.string(), z.unknown());
export type StudioInterpreterOutput = Record<string, unknown>;

type ParsedGraph = z.infer<typeof AgentIrSchema>;
type ParsedNode = ParsedGraph["nodes"][number];
type ParsedEdge = ParsedGraph["edges"][number];
export type StudioIrCodeHookNode = Extract<ParsedNode, { kind: "code_hook" }>;
export type StudioIrNode = ParsedNode;

/**
 * A publisher code hook for a `code_hook` IR node. Keyed by node id in
 * {@link StudioInterpreterOptions.codeHooks} (fallback: the node's
 * `hook_id`). Receives a shallow snapshot of current state and returns a
 * partial-state patch to shallow-merge. Hooks run inside the node's
 * recorded `ctx.step`, so they replay from history.
 */
export type CodeHookFn = (
  ctx: AgentContext<StudioInterpreterInput>,
  node: StudioIrCodeHookNode,
  state: Readonly<Record<string, unknown>>,
) => Promise<Record<string, unknown>>;

export interface StudioInterpreterOptions {
  /** Code hooks keyed by node id (fallback key: IR `hook_id`). */
  codeHooks?: Readonly<Record<string, CodeHookFn>>;
  /** Resolve an IR tool pin (`tool_id`) to an SDK ToolRef. Undefined return = typed `tool_unresolved`. */
  toolResolver?: (toolId: string) => ToolRef<unknown, unknown> | undefined;
  /** Global cap on node executions per run (default 1000). */
  maxNodeExecutions?: number;
}

const DEFAULT_MAX_NODE_EXECUTIONS = 1000;
const RESERVED_PREFIXES: readonly string[] = ["$arp", "__arp"];
const ALL_MODEL_TIERS: readonly ModelTier[] = ["fast", "balanced", "reasoning", "fast-small", "deep-reasoning"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReservedKey(key: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function assertNoReservedKeys(keys: Iterable<string>, what: string): void {
  for (const key of keys) {
    if (isReservedKey(key)) {
      throw new InvalidArgumentError(
        `${what} uses reserved state key "${key}" (keys starting $arp/__arp are host-reserved in ir/1)`,
        { subcode: "reserved_state_key", details: { key } },
      );
    }
  }
}

interface GraphIndex {
  byId: Map<string, ParsedNode>;
  outs: Map<string, ParsedEdge[]>;
}

/**
 * Validate referential structure the JSON Schema cannot express (duplicate
 * ids, dangling edges/branches, unsupported IR major, reserved state keys
 * in `stateSchema.properties`). Throws typed errors; exported for eject.
 */
export function validateAgentIrGraph(graph: ParsedGraph): GraphIndex {
  const major = /^ir\/([1-9][0-9]*)$/.exec(graph.version);
  if (major === null || major[1] !== "1") {
    throw new UnsupportedError(`unsupported IR version "${graph.version}" (this interpreter supports ir/1)`, {
      subcode: "ir_version_unsupported",
      details: { version: graph.version },
    });
  }
  const byId = new Map<string, ParsedNode>();
  for (const node of graph.nodes) {
    if (byId.has(node.id)) {
      throw new InvalidArgumentError(`duplicate IR node id "${node.id}"`, {
        subcode: "graph_duplicate_node",
        details: { node_id: node.id },
      });
    }
    byId.set(node.id, node);
  }
  const outs = new Map<string, ParsedEdge[]>();
  for (const node of graph.nodes) outs.set(node.id, []);
  for (const edge of graph.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      throw new InvalidArgumentError(`IR edge "${edge.from}" -> "${edge.to}" references an unknown node`, {
        subcode: "graph_unknown_node",
        details: { from: edge.from, to: edge.to },
      });
    }
    outs.get(edge.from)?.push(edge);
  }
  for (const node of graph.nodes) {
    if (node.kind === "parallel") {
      for (const branchId of node.branches) {
        if (!byId.has(branchId)) {
          throw new InvalidArgumentError(`parallel node "${node.id}" references unknown branch node "${branchId}"`, {
            subcode: "graph_unknown_node",
            details: { node_id: node.id, branch_id: branchId },
          });
        }
      }
    }
  }
  const stateProps = isRecord(graph.stateSchema["properties"]) ? graph.stateSchema["properties"] : undefined;
  if (stateProps !== undefined) assertNoReservedKeys(Object.keys(stateProps), "stateSchema.properties");
  return { byId, outs };
}

/** Map an IR model alias to an SDK tier (documented v1 mapping; unknown aliases fall back to `balanced`). */
export function mapModelTier(alias: string | undefined): ModelTier {
  if (alias === undefined) return "balanced";
  if ((ALL_MODEL_TIERS as readonly string[]).includes(alias)) return alias as ModelTier;
  const lower = alias.toLowerCase();
  if (lower.includes("deep")) return "deep-reasoning";
  if (lower.includes("reason")) return "reasoning";
  if (lower.includes("fast") && lower.includes("small")) return "fast-small";
  if (lower.includes("fast")) return "fast";
  return "balanced";
}

function seedState(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (isRecord(input)) {
    assertNoReservedKeys(Object.keys(input), "initial input state");
    return { ...input };
  }
  return { value: input };
}

function patchFromResult(nodeId: string, value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : { [nodeId]: value };
}

function mergePatch(state: Record<string, unknown>, patch: Record<string, unknown>, written: Set<string> | null): void {
  assertNoReservedKeys(Object.keys(patch), "node output patch");
  for (const [key, value] of Object.entries(patch)) {
    state[key] = value;
    written?.add(key);
  }
}

interface Engine {
  index: GraphIndex;
  loopVisits: Map<string, number>;
  loopBodies: Map<string, number>;
  nodeVisits: Map<string, number>;
  executions: number;
  maxNodeExecutions: number;
}

function entryNodeId(graph: ParsedGraph): string {
  const branchRoots = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind === "parallel") {
      for (const branchId of node.branches) branchRoots.add(branchId);
    }
  }
  const hasIncoming = new Set<string>(graph.edges.map((e) => e.to));
  const firstRoot = graph.nodes.find((n) => !hasIncoming.has(n.id) && !branchRoots.has(n.id));
  if (firstRoot !== undefined) return firstRoot.id;
  // Pure-cycle graphs have no root: enter at the loop head when one exists.
  const firstLoop = graph.nodes.find((n) => n.kind === "loop" && !branchRoots.has(n.id));
  if (firstLoop !== undefined) return firstLoop.id;
  const firstNonBranch = graph.nodes.find((n) => !branchRoots.has(n.id));
  const fallback = firstNonBranch ?? graph.nodes[0];
  if (fallback === undefined) {
    throw new InvalidArgumentError("IR graph has no nodes", { subcode: "graph_empty" });
  }
  return fallback.id;
}

function deadEnd(nodeId: string): InvalidArgumentError {
  return new InvalidArgumentError(`no outgoing IR edge selected from node "${nodeId}" (graph dead end)`, {
    subcode: "graph_dead_end",
    details: { node_id: nodeId },
  });
}

function chooseFromConditionedEdges(outs: readonly ParsedEdge[], state: Record<string, unknown>, nodeId: string): string {
  for (const edge of outs) {
    if (edge.condition !== undefined && evaluateCondition(edge.condition, state)) return edge.to;
  }
  const unconditional = outs.find((e) => e.condition === undefined);
  if (unconditional !== undefined) return unconditional.to;
  throw deadEnd(nodeId);
}

function chooseNext(node: ParsedNode, engine: Engine, state: Record<string, unknown>): string | null {
  const outs = engine.index.outs.get(node.id) ?? [];
  if (outs.length === 0) return null;
  if (node.kind === "branch") {
    if (outs.some((e) => e.condition !== undefined)) return chooseFromConditionedEdges(outs, state, node.id);
    const value = state[node.id] === true;
    if (value) return (outs[0] as ParsedEdge).to;
    const falseEdge = outs[1];
    if (falseEdge === undefined) throw deadEnd(node.id);
    return falseEdge.to;
  }
  if (node.kind === "loop") {
    const exitPredicate = node.condition !== undefined ? evaluateCondition(node.condition, state) : false;
    const bodies = engine.loopBodies.get(node.id) ?? 0;
    const exhausted = bodies >= node.max_iterations;
    if (exitPredicate || exhausted) {
      if (outs.length >= 2) return (outs[1] as ParsedEdge).to;
      if (exhausted && !exitPredicate) {
        throw new QuotaExceededError(
          `IR loop node "${node.id}" exhausted max_iterations=${node.max_iterations} with no exit edge`,
          { subcode: "ir_loop_exhausted", details: { node_id: node.id, max_iterations: node.max_iterations } },
        );
      }
      return null; // exit predicate with a single (body) edge: loop exit ends the graph
    }
    engine.loopBodies.set(node.id, bodies + 1);
    return (outs[0] as ParsedEdge).to;
  }
  if (outs.some((e) => e.condition !== undefined)) return chooseFromConditionedEdges(outs, state, node.id);
  if (outs.length > 1) {
    throw new InvalidArgumentError(
      `node "${node.id}" has ${outs.length} unconditional outgoing edges; use a branch/loop node or edge conditions`,
      { subcode: "graph_ambiguous_edges", details: { node_id: node.id } },
    );
  }
  return (outs[0] as ParsedEdge).to;
}

function reachableFrom(startId: string, outs: Map<string, ParsedEdge[]>, stopIds: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>([startId]);
  const queue: string[] = [startId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const edge of outs.get(current) ?? []) {
      if (stopIds.has(edge.to) || seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return seen;
}

function approvalLabel(kind: "approve" | "deny" | "edit"): string {
  return kind === "approve" ? "Approve" : kind === "deny" ? "Deny" : "Edit";
}

/** Minimal JSON-Schema -> Zod converter for `input` nodes (documented subset; see README). */
function jsonSchemaToZodForm(schema: Record<string, unknown>): SchemaLike<Record<string, unknown>> {
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  const required = new Set<string>(
    Array.isArray(schema["required"]) ? schema["required"].filter((v): v is string => typeof v === "string") : [],
  );
  const shape: Record<string, z.ZodType<unknown, unknown>> = {};
  for (const [name, raw] of Object.entries(properties)) {
    shape[name] = jsonSchemaProperty(isRecord(raw) ? raw : {}, required.has(name));
  }
  return z.looseObject(shape) as unknown as SchemaLike<Record<string, unknown>>;
}

function jsonSchemaProperty(prop: Record<string, unknown>, isRequired: boolean): z.ZodType<unknown, unknown> {
  let base: z.ZodType<unknown, unknown>;
  const enumValues = prop["enum"];
  if (Array.isArray(enumValues) && enumValues.length > 0 && enumValues.every((v) => typeof v === "string")) {
    base = z.enum(enumValues as [string, ...string[]]) as unknown as z.ZodType<unknown, unknown>;
  } else {
    switch (prop["type"]) {
      case "string":
        base = z.string() as unknown as z.ZodType<unknown, unknown>;
        break;
      case "number":
        base = z.number() as unknown as z.ZodType<unknown, unknown>;
        break;
      case "integer":
        base = z.number().int() as unknown as z.ZodType<unknown, unknown>;
        break;
      case "boolean":
        base = z.boolean() as unknown as z.ZodType<unknown, unknown>;
        break;
      case "array":
        base = z.array(z.unknown()) as unknown as z.ZodType<unknown, unknown>;
        break;
      case "object":
        base = z.looseObject({}) as unknown as z.ZodType<unknown, unknown>;
        break;
      default:
        base = z.unknown() as unknown as z.ZodType<unknown, unknown>;
        break;
    }
  }
  return isRequired ? base : (base.optional() as unknown as z.ZodType<unknown, unknown>);
}

async function executeNodePrimitive(
  ctx: AgentContext<StudioInterpreterInput>,
  node: ParsedNode,
  snapshot: Record<string, unknown>,
  options: StudioInterpreterOptions,
  loopVisits: number,
): Promise<Record<string, unknown>> {
  switch (node.kind) {
    case "model": {
      const tier = mapModelTier(node.model);
      const prompt = node.prompt ?? `Continue the task. Current state: ${JSON.stringify(snapshot)}`;
      const result = await ctx.model.generate({ tier, prompt });
      return { [node.id]: result.text };
    }
    case "tool": {
      const ref = options.toolResolver?.(node.toolRef.tool_id);
      if (ref === undefined) {
        throw new UnsupportedError(
          `no ToolRef resolved for IR tool "${node.toolRef.tool_id}@${node.toolRef.tool_version}" (node "${node.id}")`,
          {
            subcode: "tool_unresolved",
            details: { node_id: node.id, tool_id: node.toolRef.tool_id, tool_version: node.toolRef.tool_version },
          },
        );
      }
      const result = await ctx.tools.call(ref, { ...snapshot });
      return patchFromResult(node.id, result);
    }
    case "branch":
      return { [node.id]: evaluateCondition(node.condition, snapshot) };
    case "loop":
      return { [node.id]: loopVisits };
    case "parallel":
      // Handled by the walker via ctx.parallel; never reached here.
      throw new UnsupportedError(`parallel node "${node.id}" must go through the parallel walker`, {
        subcode: "internal_parallel_dispatch",
      });
    case "approval": {
      const result = await ctx.approval.request({
        key: `ir/${node.id}`,
        title: node.title ?? node.id,
        prompt: node.prompt,
        preview: node.prompt,
        actions: node.actions.map((kind) => ({ id: kind, label: approvalLabel(kind), kind })),
        onDenied: "return",
      });
      const patch: Record<string, unknown> =
        result.decision === "edited" && isRecord(result.editedInput) ? { ...result.editedInput } : {};
      patch[node.id] = result.decision;
      return patch;
    }
    case "input": {
      const value = await ctx.input.request({
        key: `ir/${node.id}`,
        title: node.title ?? node.id,
        ...(node.prompt !== undefined ? { prompt: node.prompt } : {}),
        form: jsonSchemaToZodForm(node.input_schema),
      });
      return patchFromResult(node.id, value);
    }
    case "sleep":
      await ctx.sleep(node.delay_ms);
      return { [node.id]: node.delay_ms };
    case "sub_agent": {
      const handle = await ctx.spawnChild(node.agentRef, { ...snapshot });
      const out: unknown = await handle.await();
      return patchFromResult(node.id, out);
    }
    case "ui": {
      assertUiComponentShape(node.component);
      await ctx.ui.render(node.component as unknown as UiComponent);
      return { [node.id]: node.component.type };
    }
    case "code_hook": {
      const hook = options.codeHooks?.[node.id] ?? options.codeHooks?.[node.hook_id];
      if (hook === undefined) {
        throw new UnsupportedError(
          `no code hook injected for IR code_hook node "${node.id}" (hook_id "${node.hook_id}"); hooks are programmatic only`,
          { subcode: "code_hook_missing", details: { node_id: node.id, hook_id: node.hook_id } },
        );
      }
      const patch = await hook(ctx, node, { ...snapshot });
      if (!isRecord(patch)) {
        throw new InvalidArgumentError(`code hook for node "${node.id}" must return a partial-state record patch`, {
          subcode: "hook_output_not_patch",
          details: { node_id: node.id },
        });
      }
      return patch;
    }
    default: {
      const exhaustive: never = node;
      throw new UnsupportedError(`unknown IR node kind: ${String((exhaustive as { kind: unknown }).kind)}`, {
        subcode: "unknown_node_kind",
      });
    }
  }
}

interface BranchOutcome {
  patch: Record<string, unknown>;
  next: string | null;
}

async function executeParallelNode(
  ctx: AgentContext<StudioInterpreterInput>,
  node: Extract<ParsedNode, { kind: "parallel" }>,
  state: Record<string, unknown>,
  engine: Engine,
  options: StudioInterpreterOptions,
): Promise<{ patch: Record<string, unknown>; nextHint: string | null }> {
  const stopAtParallel = new Set<string>([node.id]);
  const fullReach = new Map<string, Set<string>>();
  for (const branchId of node.branches) {
    fullReach.set(branchId, reachableFrom(branchId, engine.index.outs, stopAtParallel));
  }
  const reachCount = new Map<string, number>();
  for (const reach of fullReach.values()) {
    for (const id of reach) {
      if (!node.branches.includes(id)) reachCount.set(id, (reachCount.get(id) ?? 0) + 1);
    }
  }
  const regions = new Map<string, Set<string>>();
  for (const branchId of node.branches) {
    const others = new Set<string>(node.branches.filter((b) => b !== branchId));
    const reach = reachableFrom(branchId, engine.index.outs, new Set([node.id, ...others]));
    const region = new Set<string>();
    for (const id of reach) {
      if ((reachCount.get(id) ?? 0) >= 2) continue; // convergence node: owned by the main walker
      region.add(id);
    }
    regions.set(branchId, region);
  }

  const outcomes = await ctx.parallel(node.branches, async (branchId) => {
    const localState: Record<string, unknown> = { ...state };
    const written = new Set<string>();
    const next = await runRegion(ctx, engine, options, branchId, localState, regions.get(branchId) as Set<string>, written);
    const patch: Record<string, unknown> = {};
    for (const key of written) patch[key] = localState[key];
    return { patch, next } satisfies BranchOutcome;
  });

  const merged: Record<string, unknown> = {};
  let nextHint: string | null = null;
  for (const outcome of outcomes) {
    if (nextHint === null && outcome.next !== null) nextHint = outcome.next;
    Object.assign(merged, outcome.patch);
  }
  merged[node.id] = outcomes.map((o) => o.patch);
  return { patch: merged, nextHint };
}

/**
 * Walk a graph region starting at `startId`, mutating `state` by shallow
 * patch merges. Returns the first node id outside `region` (or null at a
 * dead end). `written` (branch mode) collects merged keys.
 */
async function runRegion(
  ctx: AgentContext<StudioInterpreterInput>,
  engine: Engine,
  options: StudioInterpreterOptions,
  startId: string,
  state: Record<string, unknown>,
  region: Set<string> | null,
  written: Set<string> | null,
): Promise<string | null> {
  let currentId: string | null = startId;
  while (currentId !== null) {
    if (region !== null && !region.has(currentId)) return currentId;
    const node = engine.index.byId.get(currentId);
    if (node === undefined) {
      throw new InvalidArgumentError(`IR graph references unknown node "${currentId}"`, {
        subcode: "graph_unknown_node",
        details: { node_id: currentId },
      });
    }
    engine.executions += 1;
    if (engine.executions > engine.maxNodeExecutions) {
      throw new QuotaExceededError(
        `IR graph exceeded maxNodeExecutions=${engine.maxNodeExecutions} at node "${node.id}"`,
        { subcode: "ir_max_node_executions", details: { max_node_executions: engine.maxNodeExecutions } },
      );
    }
    if (node.kind === "parallel") {
      const { patch, nextHint } = await executeParallelNode(ctx, node, state, engine, options);
      mergePatch(state, patch, written);
      currentId = nextHint ?? chooseNext(node, engine, state);
      continue;
    }
    let loopVisits = 0;
    if (node.kind === "loop") {
      loopVisits = (engine.loopVisits.get(node.id) ?? 0) + 1;
      engine.loopVisits.set(node.id, loopVisits);
    }
    const snapshot: Record<string, unknown> = { ...state };
    // First execution keeps the canonical `ir/<nodeId>` name; repeats get a
    // `#<seq>` suffix. The SDK keys recorded step.begin appends by
    // fingerprint (name + parent), so reusing one name at one parent in a
    // live run collides host-side (idempotency_conflict); the deterministic
    // per-node visit counter keeps names replay-stable.
    const visitSeq = engine.nodeVisits.get(node.id) ?? 0;
    engine.nodeVisits.set(node.id, visitSeq + 1);
    const stepName = visitSeq === 0 ? `ir/${node.id}` : `ir/${node.id}#${visitSeq}`;
    const patch = await ctx.step(stepName, async () =>
      executeNodePrimitive(ctx, node, snapshot, options, loopVisits),
    );
    mergePatch(state, patch, written);
    currentId = chooseNext(node, engine, state);
  }
  return null;
}

/**
 * Create the Studio interpreter dogfood agent. The returned definition is
 * named `com.agentstore.studio-interpreter`; its `run()` interprets
 * `ctx.input.graph` using only Layer-1 primitives (no privileged path).
 * Code hooks and the tool resolver are programmatic only — the agent
 * input schema rejects a `hooks` field (`hooks?: never`).
 */
export function createStudioInterpreter(options: StudioInterpreterOptions = {}): AgentDefinition<
  StudioInterpreterInput,
  StudioInterpreterOutput
> {
  const maxNodeExecutions = options.maxNodeExecutions ?? DEFAULT_MAX_NODE_EXECUTIONS;
  if (!Number.isInteger(maxNodeExecutions) || maxNodeExecutions < 1) {
    throw new InvalidArgumentError("maxNodeExecutions must be a positive integer", { subcode: "validation_failed" });
  }
  const effectiveOptions: StudioInterpreterOptions =
    options.maxNodeExecutions !== undefined ? options : { ...options, maxNodeExecutions };

  return defineAgent<StudioInterpreterInput, StudioInterpreterOutput>({
    name: "com.agentstore.studio-interpreter",
    input: StudioInterpreterInputSchema,
    output: StudioInterpreterOutputSchema,
    tiers: [...ALL_MODEL_TIERS],
    async run(ctx) {
      // serve() already validated ctx.input against the schema; re-check the
      // graph structurally and reject a present `hooks` field defensively
      // (serve-path validation is authoritative; this covers direct calls).
      const rawInput = ctx.input as unknown as Record<string, unknown>;
      if ("hooks" in rawInput && rawInput["hooks"] !== undefined) {
        throw new InvalidArgumentError("studio-interpreter input must not carry `hooks`; hooks are programmatic only", {
          subcode: "hooks_not_allowed",
        });
      }
      const parsedGraph = AgentIrSchema.safeParse(ctx.input.graph);
      if (!parsedGraph.success) {
        const issues = parsedGraph.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
        throw new InvalidArgumentError(`studio-interpreter graph failed IR validation: ${issues}`, {
          subcode: "validation_failed",
        });
      }
      const graph = parsedGraph.data;
      const engine: Engine = {
        index: validateAgentIrGraph(graph),
        loopVisits: new Map<string, number>(),
        loopBodies: new Map<string, number>(),
        nodeVisits: new Map<string, number>(),
        executions: 0,
        maxNodeExecutions,
      };
      const state = seedState(ctx.input.input);
      await runRegion(ctx, engine, effectiveOptions, entryNodeId(graph), state, null, null);
      return { ...state };
    },
  });
}

/** Default dogfood instance (no hooks, no tool resolver). */
export const studioInterpreter = createStudioInterpreter();
