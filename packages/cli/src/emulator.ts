/**
 * Local emulator (M6 CLI): Runtime v2 ExecutionCoordinator behind a
 * loopback-only control HTTP API + Dev Console.
 *
 * Security posture (documented, binding): binds 127.0.0.1 strictly, no
 * authentication — this is a single-developer local tool. Never expose
 * it beyond loopback. Agents run as subprocesses (tsx bootstrap) or
 * in-process via sdk-ts `serve()` for tests; neither path is a sandbox —
 * local dev only, never production agent execution.
 *
 * Model gateway: per-run `modelResponses` (scripted queue) win; else
 * MODEL_API_KEY env selects the apps/api OpenAI-compatible provider via
 * dynamic import (honest `unavailable` if that module cannot load);
 * else the runtime-host DeterministicEcho gateway, labelled dev-fake.
 * Tool gateway: local echo recorder (no real tools, no credentials).
 * Kernel: local allow-all policy, labelled as emulator-only.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import type {
  ArpMessage,
  ByteTransport,
  CoordinatorConfig,
  ExecutionCoordinator,
  HistoryStore,
  KernelPolicy,
  ModelGateway,
  StoredHistoryEvent,
  ToolGateway,
} from "./host-types.js";
import type { AgentDefLike } from "./load-agent.js";

import { CliError } from "./errors.js";
import {
  JsonlHistoryStore,
  deriveState,
  redactValue,
  sanitizeRunId,
  type BundleEvent,
  type RunMetaLine,
} from "./jsonl-history.js";
import {
  loadRuntimeHost,
  loadSdk,
  repoPath,
  resolveBootstrapPath,
  resolveTsxCli,
} from "./load-agent.js";
import { readConsoleAssetFile, renderConsoleFallback } from "./console.js";

export const EMULATOR_TENANT = { tenantKind: "local" as const, tenantId: "local-emulator" };

const ALL_CAPS = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

export interface RunToolCall {
  toolId: string;
  args: unknown;
}

export interface RunResult {
  runId: string;
  status: "completed" | "failed" | "cancelled" | "timeout" | "error";
  state: string;
  output?: unknown;
  error?: { code?: string; message: string };
  events: StoredHistoryEvent[];
  toolCalls: Array<string | RunToolCall>;
  costMinor: number;
}

export interface RunHandle {
  runId: string;
  done: Promise<RunResult>;
  signal(name: string, payload: unknown): Promise<{ delivered: boolean; queued: boolean }>;
  approve(approvalId: string | null, decision: "approved" | "denied"): Promise<{ sent: number }>;
  cancel(): Promise<{ sent: number }>;
}

export interface RunRecordView {
  runId: string;
  agentId: string;
  agentVersion?: string;
  entry?: string;
  state: string;
  live: boolean;
  eventCount: number;
  startedAt?: string;
  costMinor?: number;
  output?: unknown;
  error?: { code?: string; message: string };
}

export interface EmulatorOptions {
  runsDir?: string;
  port?: number;
  entry?: string;
  env?: Record<string, string | undefined>;
  /** Explicit model gateway (tests). Overrides env/scripted selection. */
  modelGateway?: ModelGateway;
  kernelPolicy?: KernelPolicy;
  toolGateway?: ToolGateway;
  /** Replay mode: serve a recorded bundle read-only in the console. */
  replay?: { runId: string; events: BundleEvent[] };
  loadExisting?: boolean;
  budgetMinor?: number;
  defaultTimeoutMs?: number;
}

interface LiveRun {
  runId: string;
  coordinator: ExecutionCoordinator;
  transport: { send(msg: ArpMessage): boolean; close(): void } | null;
  cleanup: () => Promise<void>;
  child?: ChildProcess;
  stderrLines: string[];
  serveError?: string;
  exitError?: string;
  output?: unknown;
  failError?: { code?: string; message: string };
  wire: Array<Record<string, unknown>>;
  done: Promise<RunResult>;
  resolveDone: (r: RunResult) => void;
  settled: boolean;
  ticking: boolean;
  cancelRequested: boolean;
  agentId: string;
  agentVersion?: string;
  entry?: string;
  startedAt: string;
  resumableDef?: AgentDefLike;
  resumableEntry?: string;
}

function newRunId(): string {
  return `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function isTerminalState(state: string): boolean {
  return ["completed", "failed", "cancelled", "timed_out", "continued_as_new"].includes(state);
}

class LocalAllowKernel implements KernelPolicy {
  async evaluate(): Promise<{ outcome: "allow"; code: string; reasons: string[] }> {
    return {
      outcome: "allow",
      code: "local_emulator_allow",
      reasons: ["local emulator (loopback dev only) allows effects; no production kernel is consulted"],
    };
  }
}

class EchoToolGateway implements ToolGateway {
  readonly callsByRun = new Map<string, RunToolCall[]>();

  async call(req: Parameters<ToolGateway["call"]>[0]) {
    const entry: RunToolCall = { toolId: req.toolId, args: req.args };
    const list = this.callsByRun.get(req.runId) ?? [];
    list.push(entry);
    this.callsByRun.set(req.runId, list);
    return {
      result: { ok: true, tool_id: req.toolId, args: req.args },
      costMinor: 0,
      provider: "cli-emulator-echo",
    };
  }
}

interface ScriptedResponse {
  content: string;
  usage?: Record<string, unknown>;
}

class ScriptedModelGateway implements ModelGateway {
  private readonly queue: ScriptedResponse[];
  private readonly ErrorClass: new (code: string, message: string, opts?: { subcode?: string }) => Error;

  constructor(responses: readonly ScriptedResponse[], ErrorClass: ScriptedModelGateway["ErrorClass"]) {
    this.queue = [...responses];
    this.ErrorClass = ErrorClass;
  }

  async generate() {
    const next = this.queue.shift();
    if (next === undefined) {
      throw new this.ErrorClass(
        "model_failed",
        "scripted modelResponses exhausted for this run (suite supplied fewer responses than the agent requested)",
        { subcode: "scripted_responses_exhausted" },
      );
    }
    const tokens = Math.max(1, Math.ceil(next.content.length / 4));
    return {
      content: next.content,
      modelRef: "scripted-suite-model",
      providerKind: "scripted",
      costMinor: 0,
      usage: {
        input_tokens: next.usage?.["input_tokens"] as number | undefined ?? tokens,
        output_tokens: next.usage?.["output_tokens"] as number | undefined ?? tokens,
        total_tokens: next.usage?.["total_tokens"] as number | undefined ?? tokens * 2,
      },
    };
  }
}

export type ModelResponses = ReadonlyArray<string | ScriptedResponse>;

function normalizeResponses(responses: ModelResponses | undefined): ScriptedResponse[] | undefined {
  if (responses === undefined) return undefined;
  return responses.map((r) => (typeof r === "string" ? { content: r } : r));
}

/** L-4: agent subprocesses never inherit host secrets. */
function sanitizeAgentEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const secretish = /(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/i;
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (secretish.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export class Emulator {
  readonly runsDir: string;
  readonly entry?: string;
  private readonly opts: EmulatorOptions;
  private readonly env: Record<string, string | undefined>;
  private store: JsonlHistoryStore | null = null;
  private innerHistory: HistoryStore | null = null;
  private memoryStore: unknown = null;
  private artifactStore: unknown = null;
  private readonly runs = new Map<string, LiveRun>();
  private readonly recorded = new Map<string, { meta?: RunMetaLine; events: StoredHistoryEvent[] }>();
  private server: Server | null = null;
  private readonly serverSockets = new Set<import("node:net").Socket>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private readonly echoTools = new EchoToolGateway();
  private echoGatewayInstance: ModelGateway | null = null;
  private appsApiProviderPromise: Promise<{ complete(input: { system: string; task: string; tier: string }): Promise<{ text: string; costMinor: number; usage: { promptTokens: number; completionTokens: number } }> } | null> | null = null;
  actualPort: number;
  /** Per-boot control token (H-3): mutations require it; the Dev Console
   *  page receives it via meta tag, loopback CLI callers via /api/health. */
  readonly controlToken: string = randomBytes(32).toString("hex");
  /** "dev-fake" | "real" | "custom" — surfaced in the console banner. */
  readonly modelKind: string;

  constructor(opts: EmulatorOptions = {}) {
    this.opts = opts;
    this.env = opts.env ?? process.env;
    this.entry = opts.entry;
    this.runsDir = path.resolve(opts.runsDir ?? path.join(process.cwd(), ".agentstore", "runs"));
    this.actualPort = opts.port ?? 0;
    this.modelKind = opts.modelGateway !== undefined
      ? "custom"
      : this.env["MODEL_API_KEY"]
        ? "real"
        : "dev-fake";
  }

  get banner(): string {
    return this.modelKind === "dev-fake"
      ? "dev fake model — not production"
      : this.modelKind === "real"
        ? "real model via apps/api provider (MODEL_API_KEY set)"
        : "custom model gateway injected";
  }

  get replayMode(): boolean {
    return this.opts.replay !== undefined;
  }

  private async ensureStore(): Promise<JsonlHistoryStore> {
    if (this.store !== null) return this.store;
    const rh = await loadRuntimeHost();
    const InMemoryHistoryStore = rh["InMemoryHistoryStore"] as new () => HistoryStore;
    const InMemoryMemoryStore = rh["InMemoryMemoryStore"] as new () => unknown;
    const InMemoryArtifactStore = rh["InMemoryArtifactStore"] as new () => unknown;
    this.innerHistory = new InMemoryHistoryStore();
    this.memoryStore = new InMemoryMemoryStore();
    this.artifactStore = new InMemoryArtifactStore();
    this.store = new JsonlHistoryStore(this.innerHistory, this.runsDir);
    if (this.opts.loadExisting === true && !this.replayMode) {
      const { runIds, corruptLines } = await this.store.loadExisting();
      for (const runId of runIds) {
        const key = { tenantKind: EMULATOR_TENANT.tenantKind, tenantId: EMULATOR_TENANT.tenantId, runId };
        const page = await this.innerHistory.read(key, -1, Number.MAX_SAFE_INTEGER);
        const meta = this.store.loadedMeta.get(runId);
        this.recorded.set(runId, {
          ...(meta !== undefined ? { meta } : {}),
          events: page.events,
        });
      }
      if (corruptLines > 0) {
        process.stderr.write(
          `[emulator] warning: skipped ${corruptLines} corrupt line(s) while reloading ${this.runsDir}\n`,
        );
      }
    }
    return this.store;
  }

  private async modelGatewayFor(runResponses: ScriptedResponse[] | undefined): Promise<ModelGateway> {
    if (runResponses !== undefined) {
      const rh = await loadRuntimeHost();
      const ErrorClass = rh["ModelGatewayError"] as ScriptedModelGateway["ErrorClass"];
      return new ScriptedModelGateway(runResponses, ErrorClass);
    }
    if (this.opts.modelGateway !== undefined) return this.opts.modelGateway;
    if (this.env["MODEL_API_KEY"]) {
      return {
        generate: async (req: Parameters<ModelGateway["generate"]>[0]) => {
          const provider = await this.loadAppsApiProvider();
          if (provider === null) {
            const rh = await loadRuntimeHost();
            const ErrorClass = rh["ModelGatewayError"] as new (
              code: string, message: string, opts?: { subcode?: string },
            ) => Error;
            throw new ErrorClass(
              "model_failed",
              "MODEL_API_KEY is set but the apps/api model provider module could not be loaded; refusing to fake a completion",
              { subcode: "provider_unavailable" },
            );
          }
          const messages = Array.isArray(req.messages) ? req.messages : [];
          const system = messages
            .filter((m) => typeof m === "object" && m !== null && (m as { role?: unknown }).role === "system")
            .map((m) => String((m as { content?: unknown }).content ?? ""))
            .join("\n");
          const lastUser = [...messages].reverse().find((m) => typeof m === "object" && m !== null);
          const task = typeof req.prompt === "string" && req.prompt !== ""
            ? req.prompt
            : lastUser !== undefined
              ? String((lastUser as { content?: unknown }).content ?? "")
              : "";
          const completion = await provider.complete({ system, task, tier: req.model ?? "balanced" });
          return {
            content: completion.text,
            modelRef: req.model ?? "apps-api-provider",
            providerKind: "openai-compatible",
            costMinor: completion.costMinor,
            usage: {
              input_tokens: completion.usage.promptTokens,
              output_tokens: completion.usage.completionTokens,
              total_tokens: completion.usage.promptTokens + completion.usage.completionTokens,
            },
          };
        },
      };
    }
    if (this.echoGatewayInstance === null) {
      const rh = await loadRuntimeHost();
      const Echo = rh["DeterministicEchoModelGateway"] as new () => ModelGateway;
      this.echoGatewayInstance = new Echo();
    }
    return this.echoGatewayInstance;
  }

  private async loadAppsApiProvider() {
    this.appsApiProviderPromise ??= (async () => {
      const providerPath = repoPath("apps/api/src/runtime/provider.ts");
      if (providerPath === null) return null;
      try {
        const { pathToFileURL } = await import("node:url");
        const mod = (await import(pathToFileURL(providerPath).href)) as Record<string, unknown>;
        const getProvider = mod["getProvider"] as ((config: Record<string, unknown>) => unknown) | undefined;
        if (typeof getProvider !== "function") return null;
        const provider = getProvider({
          apiKey: this.env["MODEL_API_KEY"],
          baseUrl: this.env["MODEL_BASE_URL"] ?? "https://api.openai.com/v1",
          model: this.env["MODEL_MODEL"],
        }) as { complete(input: { system: string; task: string; tier: string }): Promise<{ text: string; costMinor: number; usage: { promptTokens: number; completionTokens: number } }> };
        return provider;
      } catch {
        return null;
      }
    })();
    return this.appsApiProviderPromise;
  }

  private runKey(runId: string) {
    return { tenantKind: EMULATOR_TENANT.tenantKind, tenantId: EMULATOR_TENANT.tenantId, runId };
  }

  private async createCoordinator(
    runId: string,
    agentId: string,
    agentVersion: string | undefined,
    input: unknown,
    modelResponses: ScriptedResponse[] | undefined,
  ): Promise<ExecutionCoordinator> {
    const store = await this.ensureStore();
    const rh = await loadRuntimeHost();
    const ExecutionCoordinator = rh["ExecutionCoordinator"] as new (
      config: CoordinatorConfig, deps: Record<string, unknown>,
    ) => ExecutionCoordinator;
    const ManualClock = rh["ManualClock"] as new (start?: number) => unknown;
    const config: CoordinatorConfig = {
      tenantKind: EMULATOR_TENANT.tenantKind,
      tenantId: EMULATOR_TENANT.tenantId,
      runId,
      agentId,
      ...(agentVersion !== undefined ? { agentVersion } : {}),
      source: "developer_test",
      manifestCapabilities: [...ALL_CAPS],
      grantedScopes: [],
      budget: { currency: "USD", totalMinor: this.opts.budgetMinor ?? 100000 },
      startInput: input,
      executionMode: "durable",
    };
    return new ExecutionCoordinator(config, {
      history: store,
      memoryStore: this.memoryStore,
      artifactStore: this.artifactStore,
      toolGateway: this.opts.toolGateway ?? this.echoTools,
      kernelPolicy: this.opts.kernelPolicy ?? new LocalAllowKernel(),
      modelGateway: await this.modelGatewayFor(modelResponses),
      clock: new ManualClock(Date.now()),
    });
  }

  private captureWire(run: LiveRun, msg: unknown): void {
    const rec = (typeof msg === "object" && msg !== null ? msg : {}) as Record<string, unknown>;
    const redacted = redactValue({
      method: typeof rec["method"] === "string" ? rec["method"] : undefined,
      params: rec["params"],
      id: rec["id"],
    }) as Record<string, unknown>;
    run.wire.push(redacted);
    try {
      this.store?.appendWire(this.runKey(run.runId), redacted);
    } catch {
      // Wire persistence is best-effort console sugar; history is authoritative.
    }
    if (rec["method"] === "run.complete") {
      const params = (typeof rec["params"] === "object" && rec["params"] !== null ? rec["params"] : {}) as Record<string, unknown>;
      run.output = params["output"];
    }
    if (rec["method"] === "run.fail") {
      const params = (typeof rec["params"] === "object" && rec["params"] !== null ? rec["params"] : {}) as Record<string, unknown>;
      run.failError = {
        ...(typeof params["code"] === "string" ? { code: params["code"] } : {}),
        message: typeof params["message"] === "string" ? params["message"] : "run failed",
      };
    }
  }

  private async flushQueued(run: LiveRun): Promise<void> {
    if (run.transport === null) return;
    const queued = run.coordinator.takeOutboundMessages() as ArpMessage[];
    for (const msg of queued) run.transport.send(msg);
  }

  private async checkTerminal(run: LiveRun): Promise<void> {
    if (run.settled) return;
    if (!isTerminalState(run.coordinator.runState)) return;
    run.settled = true;
    const result = await this.assembleResult(run);
    run.resolveDone(result);
  }

  private settleWithError(run: LiveRun, message: string): void {
    if (run.settled) return;
    run.settled = true;
    void this.assembleResult(run, message).then((r) => run.resolveDone(r));
  }

  private async assembleResult(run: LiveRun, errorMessage?: string): Promise<RunResult> {
    const store = await this.ensureStore();
    const page = await store.read(this.runKey(run.runId), -1, Number.MAX_SAFE_INTEGER);
    const events = page.events;
    const toolIds: string[] = [];
    for (const event of events) {
      if (event.kind === "tool.call.completed") {
        const payload = (typeof event.payload === "object" && event.payload !== null ? event.payload : {}) as Record<string, unknown>;
        if (typeof payload["tool_id"] === "string") toolIds.push(payload["tool_id"]);
      }
    }
    const gatewayCalls = this.echoTools.callsByRun.get(run.runId) ?? [];
    const state = run.coordinator.runState;
    let status: RunResult["status"];
    if (errorMessage !== undefined) status = "error";
    else if (state === "completed") status = "completed";
    else if (state === "cancelled") status = "cancelled";
    else if (state === "timed_out") status = "timeout";
    else if (state === "failed") status = "failed";
    else status = "error";
    const specificError = errorMessage ?? run.failError?.message ?? run.serveError ?? run.exitError;
    return {
      runId: run.runId,
      status,
      state,
      ...(run.output !== undefined ? { output: run.output } : {}),
      ...(specificError !== undefined
        ? { error: { ...(run.failError?.code !== undefined ? { code: run.failError.code } : {}), message: specificError } }
        : {}),
      events,
      toolCalls: toolIds.length > 0 ? toolIds : gatewayCalls.map((c) => c.toolId),
      costMinor: run.coordinator.budgetSnapshot().spent_minor,
    };
  }

  private makeHandle(run: LiveRun): RunHandle {
    return {
      runId: run.runId,
      done: run.done,
      signal: (name, payload) => this.deliverSignal(run.runId, name, payload),
      approve: (approvalId, decision) => this.approve(run.runId, approvalId, decision),
      cancel: () => this.cancel(run.runId),
    };
  }

  private register(run: LiveRun): void {
    this.runs.set(run.runId, run);
    const store = this.store;
    if (store !== null) {
      store.appendMeta(this.runKey(run.runId), {
        runId: run.runId,
        agentId: run.agentId,
        ...(run.agentVersion !== undefined ? { agentVersion: run.agentVersion } : {}),
        ...(run.entry !== undefined ? { entry: run.entry } : {}),
        startedAt: run.startedAt,
        source: "developer_test",
      });
    }
  }

  /** Start an agent in-process via sdk-ts serve() over PassThrough streams. */
  async startInProcess(
    def: AgentDefLike,
    input: unknown,
    opts: { runId?: string; modelResponses?: ModelResponses; timeoutMs?: number } = {},
  ): Promise<RunHandle> {
    const runId = opts.runId ?? newRunId();
    const agentId = typeof def.name === "string" && def.name !== "" ? def.name : "local-agent";
    const coordinator = await this.createCoordinator(
      runId, agentId, typeof def.version === "string" ? def.version : undefined, input,
      normalizeResponses(opts.modelResponses),
    );
    const rh = await loadRuntimeHost();
    const StdioTransport = rh["StdioTransport"] as new (
      input: NodeJS.ReadableStream, output: NodeJS.WritableStream,
      opts?: { onError?: (err: Error) => void },
    ) => { send(msg: ArpMessage): boolean; onMessage(h: (m: ArpMessage) => void | Promise<void>): void; close(): void };
    const sdk = await loadSdk();
    const serve = sdk.serve as unknown as (
      d: AgentDefLike, t: ByteTransport, opts?: { capabilities?: string[] },
    ) => Promise<void>;

    const agentToHost = new PassThrough();
    const hostToAgent = new PassThrough();
    const transport = new StdioTransport(agentToHost, hostToAgent);

    let resolveDone: (r: RunResult) => void = () => undefined;
    const done = new Promise<RunResult>((resolve) => { resolveDone = resolve; });
    const run: LiveRun = {
      runId, coordinator,
      transport: transport as unknown as LiveRun["transport"],
      cleanup: async () => {
        transport.close();
        agentToHost.end();
        hostToAgent.end();
      },
      stderrLines: [], wire: [], done, resolveDone, settled: false, ticking: false,
      cancelRequested: false, agentId,
      ...(typeof def.version === "string" ? { agentVersion: def.version } : {}),
      startedAt: new Date().toISOString(), resumableDef: def,
    };
    transport.onMessage(async (msg) => {
      this.captureWire(run, msg as unknown);
      const outs = await coordinator.handleMessage(msg);
      for (const out of outs) transport.send(out);
      await this.flushQueued(run);
      await this.checkTerminal(run);
    });
    this.register(run);
    const serveOpts = { capabilities: [...ALL_CAPS] };
    const servePromise = serve(def, {
      readable: hostToAgent,
      writable: { write: (b: Uint8Array) => { agentToHost.write(b); } },
    }, serveOpts);
    servePromise.catch((err: unknown) => {
      run.serveError = err instanceof Error ? err.message : String(err);
      if (!run.settled && !isTerminalState(coordinator.runState)) {
        this.settleWithError(run, `agent serve() failed: ${run.serveError}`);
      }
    });
    this.armTimeout(run, opts.timeoutMs);
    return this.makeHandle(run);
  }

  /** Start an agent entry as a tsx subprocess (bootstrap serves/exports). */
  async startSubprocess(
    entry: string,
    input: unknown,
    opts: { runId?: string; modelResponses?: ModelResponses; timeoutMs?: number; agentId?: string } = {},
  ): Promise<RunHandle> {
    const runId = opts.runId ?? newRunId();
    const bootstrap = resolveBootstrapPath();
    if (bootstrap === null) {
      throw new CliError("bootstrap_missing", "agent bootstrap module not found next to the CLI (build error?)");
    }
    const tsxCli = resolveTsxCli([path.dirname(path.resolve(entry)), process.cwd()]);
    const entryAbs = path.resolve(entry);
    const viaStripTypes = tsxCli === null;
    const args = viaStripTypes
      ? ["--experimental-strip-types", bootstrap, entryAbs]
      : [tsxCli, bootstrap, entryAbs];
    const agentId = opts.agentId ?? path.basename(entryAbs);
    const coordinator = await this.createCoordinator(
      runId, agentId, undefined, input, normalizeResponses(opts.modelResponses),
    );
    const rh = await loadRuntimeHost();
    const StdioTransport = rh["StdioTransport"] as new (
      input: NodeJS.ReadableStream, output: NodeJS.WritableStream,
      opts?: { onError?: (err: Error) => void },
    ) => { send(msg: ArpMessage): boolean; onMessage(h: (m: ArpMessage) => void | Promise<void>): void; close(): void };

    const child = spawn(process.execPath, args, {
      cwd: path.dirname(entryAbs),
      env: { ...sanitizeAgentEnv(this.env), AGENTSTORE_EMULATOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const transport = new StdioTransport(child.stdout, child.stdin, {
      onError: (err) => { runRef.current.stderrLines.push(`[transport] ${err.message}`); },
    });

    let resolveDone: (r: RunResult) => void = () => undefined;
    const done = new Promise<RunResult>((resolve) => { resolveDone = resolve; });
    const runRef: { current: LiveRun } = {
      current: undefined as unknown as LiveRun,
    };
    const run: LiveRun = {
      runId, coordinator,
      transport: transport as unknown as LiveRun["transport"],
      cleanup: async () => {
        transport.close();
        child.stdin.end();
        if (!child.killed) child.kill("SIGTERM");
        setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 1500).unref?.();
      },
      child, stderrLines: [], wire: [], done, resolveDone, settled: false, ticking: false,
      cancelRequested: false, agentId, entry: entryAbs, startedAt: new Date().toISOString(),
      resumableEntry: entryAbs,
    };
    runRef.current = run;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim() !== "") run.stderrLines.push(line.slice(0, 500));
      }
      if (run.stderrLines.length > 100) run.stderrLines.splice(0, run.stderrLines.length - 100);
    });
    child.on("error", (err) => {
      this.settleWithError(run, `agent subprocess failed to start (tsx=${tsxCli ?? "unresolved, strip-types fallback"}): ${err.message}`);
    });
    child.on("exit", (code, signal) => {
      if (run.settled) return;
      const tail = run.stderrLines.slice(-3).join(" | ");
      this.settleWithError(
        run,
        `agent subprocess exited (code=${String(code)}, signal=${String(signal)}). stderr tail: ${tail || "(empty)"}`,
      );
    });
    transport.onMessage(async (msg) => {
      this.captureWire(run, msg as unknown);
      const outs = await coordinator.handleMessage(msg);
      for (const out of outs) transport.send(out);
      await this.flushQueued(run);
      await this.checkTerminal(run);
    });
    this.register(run);
    this.armTimeout(run, opts.timeoutMs);
    if (viaStripTypes) {
      run.stderrLines.push("[emulator] tsx not resolvable; using node --experimental-strip-types fallback (erasable-syntax entries only)");
    }
    return this.makeHandle(run);
  }

  private armTimeout(run: LiveRun, timeoutMs: number | undefined): void {
    const limit = timeoutMs ?? this.opts.defaultTimeoutMs ?? 30_000;
    if (!Number.isFinite(limit) || limit <= 0) return;
    const timer = setTimeout(() => {
      if (run.settled || isTerminalState(run.coordinator.runState)) return;
      run.cancelRequested = true;
      void this.cancel(run.runId).catch(() => undefined);
      void run.cleanup().catch(() => undefined);
      setTimeout(() => {
        if (!run.settled) {
          run.settled = true;
          void this.assembleResult(run, `run timed out after ${limit}ms`).then((r) => {
            run.resolveDone({ ...r, status: "timeout" });
          });
        }
      }, 2000).unref?.();
    }, limit);
    timer.unref?.();
  }

  /** One-shot in-process run (waits for terminal). */
  async runInProcess(
    def: AgentDefLike, input: unknown,
    opts: { runId?: string; modelResponses?: ModelResponses; timeoutMs?: number } = {},
  ): Promise<RunResult> {
    const handle = await this.startInProcess(def, input, opts);
    return handle.done;
  }

  /** One-shot subprocess run (waits for terminal, kills the child after). */
  async runSubprocess(
    entry: string, input: unknown,
    opts: { runId?: string; modelResponses?: ModelResponses; timeoutMs?: number; agentId?: string } = {},
  ): Promise<RunResult> {
    const handle = await this.startSubprocess(entry, input, opts);
    const result = await handle.done;
    const run = this.runs.get(handle.runId);
    if (run !== undefined) await run.cleanup().catch(() => undefined);
    return result;
  }

  /**
   * Fence (crash) the live transport of a run: the coordinator survives
   * with durable history; a subsequent resume re-attaches a fresh agent
   * attempt. Used by `agent test` crash-resilience samples and dev reload.
   */
  async fenceRun(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (run === undefined) throw new CliError("run_not_live", `run ${runId} is not live in this emulator`);
    if (isTerminalState(run.coordinator.runState)) {
      throw new CliError("run_terminal", `run ${runId} is already ${run.coordinator.runState}; cannot fence a terminal run`);
    }
    run.coordinator.closeTransport();
    await run.cleanup().catch(() => undefined);
    run.transport = null;
    run.child = undefined;
    run.serveError = undefined;
    run.exitError = undefined;
  }

  /** Re-attach an in-process agent to a fenced run (run.resume replay). */
  async resumeInProcess(runId: string): Promise<RunHandle> {
    const run = this.runs.get(runId);
    if (run === undefined || run.resumableDef === undefined) {
      throw new CliError("run_not_resumable", `run ${runId} has no in-process agent definition to resume with`);
    }
    const def = run.resumableDef;
    const rh = await loadRuntimeHost();
    const StdioTransport = rh["StdioTransport"] as new (
      input: NodeJS.ReadableStream, output: NodeJS.WritableStream,
    ) => { send(msg: ArpMessage): boolean; onMessage(h: (m: ArpMessage) => void | Promise<void>): void; close(): void };
    const sdk = await loadSdk();
    const serve = sdk.serve as unknown as (d: AgentDefLike, t: ByteTransport, opts?: { capabilities?: string[] }) => Promise<void>;
    const agentToHost = new PassThrough();
    const hostToAgent = new PassThrough();
    const transport = new StdioTransport(agentToHost, hostToAgent);
    run.transport = transport as unknown as LiveRun["transport"];
    run.cleanup = async () => {
      transport.close();
      agentToHost.end();
      hostToAgent.end();
    };
    transport.onMessage(async (msg) => {
      this.captureWire(run, msg as unknown);
      const outs = await run.coordinator.handleMessage(msg);
      for (const out of outs) transport.send(out);
      await this.flushQueued(run);
      await this.checkTerminal(run);
    });
    const serveOpts = { capabilities: [...ALL_CAPS] };
    const servePromise = serve(def, {
      readable: hostToAgent,
      writable: { write: (b: Uint8Array) => { agentToHost.write(b); } },
    }, serveOpts);
    servePromise.catch((err: unknown) => {
      run.serveError = err instanceof Error ? err.message : String(err);
    });
    return this.makeHandle(run);
  }

  /** Re-attach a fresh subprocess to a fenced run (run.resume replay). */
  async resumeSubprocess(runId: string): Promise<RunHandle> {
    const run = this.runs.get(runId);
    if (run === undefined || run.resumableEntry === undefined) {
      throw new CliError("run_not_resumable", `run ${runId} has no subprocess entry to resume with`);
    }
    const entryAbs = run.resumableEntry;
    const bootstrap = resolveBootstrapPath();
    if (bootstrap === null) {
      throw new CliError("bootstrap_missing", "agent bootstrap module not found next to the CLI (build error?)");
    }
    const tsxCli = resolveTsxCli([path.dirname(entryAbs), process.cwd()]);
    const args = tsxCli === null
      ? ["--experimental-strip-types", bootstrap, entryAbs]
      : [tsxCli, bootstrap, entryAbs];
    const rh = await loadRuntimeHost();
    const StdioTransport = rh["StdioTransport"] as new (
      input: NodeJS.ReadableStream, output: NodeJS.WritableStream,
      opts?: { onError?: (err: Error) => void },
    ) => { send(msg: ArpMessage): boolean; onMessage(h: (m: ArpMessage) => void | Promise<void>): void; close(): void };
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(entryAbs),
      env: { ...sanitizeAgentEnv(this.env), AGENTSTORE_EMULATOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const transport = new StdioTransport(child.stdout, child.stdin, {
      onError: (err) => { run.stderrLines.push(`[transport] ${err.message}`); },
    });
    run.child = child;
    run.transport = transport as unknown as LiveRun["transport"];
    run.cleanup = async () => {
      transport.close();
      child.stdin.end();
      if (!child.killed) child.kill("SIGTERM");
      setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 1500).unref?.();
    };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim() !== "") run.stderrLines.push(line.slice(0, 500));
      }
      if (run.stderrLines.length > 100) run.stderrLines.splice(0, run.stderrLines.length - 100);
    });
    child.on("exit", (code, signal) => {
      if (run.settled) return;
      const tail = run.stderrLines.slice(-3).join(" | ");
      this.settleWithError(run, `agent subprocess exited on resume (code=${String(code)}, signal=${String(signal)}). stderr tail: ${tail || "(empty)"}`);
    });
    transport.onMessage(async (msg) => {
      this.captureWire(run, msg as unknown);
      const outs = await run.coordinator.handleMessage(msg);
      for (const out of outs) transport.send(out);
      await this.flushQueued(run);
      await this.checkTerminal(run);
    });
    return this.makeHandle(run);
  }

  /** Deliver an external signal to a live run (buffered if not yet waiting). */
  async deliverSignal(runId: string, name: string, payload: unknown): Promise<{ delivered: boolean; queued: boolean }> {
    const run = this.liveRunOrThrow(runId);
    const messages = await run.coordinator.deliverSignal({ signal_name: name, payload });
    for (const msg of messages) run.transport?.send(msg);
    await this.checkTerminal(run);
    return { delivered: messages.length > 0, queued: messages.length === 0 };
  }

  /** Resolve a pending approval on a live run. */
  async approve(runId: string, approvalId: string | null, decision: "approved" | "denied"): Promise<{ sent: number }> {
    const run = this.liveRunOrThrow(runId);
    const messages = await run.coordinator.resolveApproval(approvalId, decision);
    for (const msg of messages) run.transport?.send(msg);
    await this.checkTerminal(run);
    return { sent: messages.length };
  }

  /** Cancel a live run (graceful cancel notification). */
  async cancel(runId: string): Promise<{ sent: number }> {
    const run = this.liveRunOrThrow(runId);
    run.cancelRequested = true;
    const msg = run.coordinator.cancelRun({
      grace_deadline: new Date(Date.now() + 30_000).toISOString(),
      reason: "cancelled via local emulator",
    });
    const sent = run.transport?.send(msg) === false ? 0 : 1;
    return { sent };
  }

  /** Stop watching/kill a live run's agent process without terminal settle. */
  async stopRun(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (run === undefined) return;
    await run.cleanup().catch(() => undefined);
    run.transport = null;
  }

  private liveRunOrThrow(runId: string): LiveRun {
    if (this.replayMode) {
      throw new CliError("replay_readonly", "emulator is in replay mode (read-only): signals/approvals/cancel are disabled");
    }
    const run = this.runs.get(runId);
    if (run === undefined) {
      const recordedRun = this.recorded.has(runId);
      throw new CliError(
        "run_not_live",
        recordedRun
          ? `run ${runId} was loaded from disk and is not live in this emulator session; start a new run instead`
          : `run ${runId} not found in this emulator (no such live or recorded run)`,
      );
    }
    return run;
  }

  /** Poll a run until terminal (used by tests and the dev loop). */
  async waitFor(runId: string, timeoutMs = 30_000): Promise<RunResult> {
    const run = this.runs.get(runId);
    if (run === undefined) throw new CliError("run_not_live", `run ${runId} not found`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (run.settled) return run.done;
      await this.tickRun(run);
      if (run.settled) return run.done;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new CliError("timeout", `run ${runId} did not reach a terminal state within ${timeoutMs}ms (state=${run.coordinator.runState})`);
  }

  private async tickRun(run: LiveRun): Promise<void> {
    if (run.settled || run.ticking) return;
    run.ticking = true;
    try {
      const messages = await run.coordinator.tick(Date.now());
      for (const msg of messages) run.transport?.send(msg);
      await this.flushQueued(run);
      await this.checkTerminal(run);
    } catch {
      // Tick failures (clock monotonicity across fenced attempts) must not
      // kill the emulator loop; the run surfaces errors via its own path.
    } finally {
      run.ticking = false;
    }
  }

  async listRuns(): Promise<RunRecordView[]> {
    await this.ensureStore();
    const views: RunRecordView[] = [];
    if (this.opts.replay !== undefined) {
      views.push({
        runId: this.opts.replay.runId,
        agentId: "replay-bundle",
        state: deriveState(this.opts.replay.events),
        live: false,
        eventCount: this.opts.replay.events.length,
      });
      return views;
    }
    for (const run of this.runs.values()) {
      const key = this.runKey(run.runId);
      const last = this.store !== null ? await this.store.lastSeq(key) : -1;
      views.push({
        runId: run.runId,
        agentId: run.agentId,
        ...(run.agentVersion !== undefined ? { agentVersion: run.agentVersion } : {}),
        ...(run.entry !== undefined ? { entry: run.entry } : {}),
        state: run.coordinator.runState,
        live: !run.settled,
        eventCount: last + 1,
        startedAt: run.startedAt,
        costMinor: run.coordinator.budgetSnapshot().spent_minor,
        ...(run.output !== undefined ? { output: run.output } : {}),
        ...(run.failError !== undefined ? { error: run.failError } : {}),
      });
    }
    for (const [runId, rec] of this.recorded.entries()) {
      if (this.runs.has(runId)) continue;
      views.push({
        runId,
        agentId: rec.meta?.agentId ?? "recorded run (agent unknown)",
        ...(rec.meta?.agentVersion !== undefined ? { agentVersion: rec.meta.agentVersion } : {}),
        ...(rec.meta?.entry !== undefined ? { entry: rec.meta.entry } : {}),
        state: deriveState(rec.events as unknown as BundleEvent[]),
        live: false,
        eventCount: rec.events.length,
        ...(rec.meta?.startedAt !== undefined ? { startedAt: rec.meta.startedAt } : {}),
      });
    }
    return views;
  }

  async getEvents(runId: string): Promise<StoredHistoryEvent[]> {
    if (this.opts.replay !== undefined && runId === this.opts.replay.runId) {
      return this.opts.replay.events as unknown as StoredHistoryEvent[];
    }
    const store = await this.ensureStore();
    const page = await store.read(this.runKey(runId), -1, Number.MAX_SAFE_INTEGER);
    if (page.events.length === 0 && !this.runs.has(runId) && !this.recorded.has(runId)) {
      throw new CliError("run_not_found", `run ${runId} not found`);
    }
    return page.events;
  }

  async getWire(runId: string): Promise<Array<Record<string, unknown>>> {
    const run = this.runs.get(runId);
    if (run !== undefined) return run.wire;
    const store = await this.ensureStore();
    return store.loadedWire.get(runId) ?? [];
  }

  /** Start the control HTTP server on 127.0.0.1 (port 0 = ephemeral). */
  async start(): Promise<{ port: number }> {
    if (this.server !== null) return { port: this.actualPort };
    await this.ensureStore();
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err: unknown) => {
        this.sendJson(res, 500, { error: "internal", message: err instanceof Error ? err.message : String(err) });
      });
    });
    this.server.on("connection", (socket) => {
      this.serverSockets.add(socket);
      socket.once("close", () => this.serverSockets.delete(socket));
    });
    const requested = this.opts.port ?? 0;
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(requested, "127.0.0.1", () => resolve());
    });
    const address = this.server.address();
    this.actualPort = typeof address === "object" && address !== null ? address.port : requested;
    if (this.tickTimer === null) {
      this.tickTimer = setInterval(() => {
        for (const run of this.runs.values()) void this.tickRun(run);
      }, 100);
      this.tickTimer.unref?.();
    }
    return { port: this.actualPort };
  }

  /** Stop HTTP, timers, and every live agent subprocess/transport. */
  async stop(): Promise<void> {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const run of this.runs.values()) {
      await run.cleanup().catch(() => undefined);
      run.transport = null;
    }
    if (this.server !== null) {
      const server = this.server;
      this.server = null;
      // Destroy keep-alive sockets so close() cannot hang on them.
      for (const socket of this.serverSockets) socket.destroy();
      this.serverSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > 1_048_576) throw new CliError("payload_too_large", "request body exceeds 1 MiB emulator limit");
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (text === "") return {};
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new CliError("invalid_argument", "request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  }

  private httpError(res: ServerResponse, err: unknown): void {
    if (err instanceof CliError) {
      const status = err.code === "run_not_found" || err.code === "run_not_live"
        ? 404
        : err.code === "replay_readonly"
          ? 409
          : err.code === "payload_too_large"
            ? 413
            : 400;
      this.sendJson(res, status, { error: err.code, message: err.message });
      return;
    }
    const rec = (typeof err === "object" && err !== null ? err : {}) as Record<string, unknown>;
    const body = (typeof rec["body"] === "object" && rec["body"] !== null ? rec["body"] : {}) as Record<string, unknown>;
    if (typeof body["code"] === "string") {
      const status = body["code"] === "not_found" ? 404 : body["code"] === "conflict" ? 409 : 400;
      this.sendJson(res, status, { error: body["code"], message: String(body["message"] ?? err) });
      return;
    }
    this.sendJson(res, 500, { error: "internal", message: err instanceof Error ? err.message : String(err) });
  }

  private assertMutationAllowed(req: IncomingMessage, res: ServerResponse): boolean {
    // H-3 browser-attack guards: same-origin (when Origin present),
    // JSON content-type (forces preflight cross-origin), per-boot token.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let ok = false;
      try {
        ok = new URL(origin).host === (req.headers.host ?? "");
      } catch {
        ok = false;
      }
      if (!ok) {
        this.sendJson(res, 403, { error: "forbidden_origin", message: "cross-origin emulator mutations are refused" });
        return false;
      }
    }
    const contentType = String(req.headers["content-type"] ?? "");
    if (!contentType.includes("application/json")) {
      this.sendJson(res, 415, { error: "unsupported_media_type", message: "emulator mutations require application/json" });
      return false;
    }
    const token = req.headers["x-emulator-token"];
    const tokenOk =
      typeof token === "string" &&
      token.length === this.controlToken.length &&
      timingSafeEqual(Buffer.from(token), Buffer.from(this.controlToken));
    if (!tokenOk) {
      this.sendJson(res, 401, { error: "unauthorized", message: "missing or invalid emulator token (open the Dev Console page on this host)" });
      return false;
    }
    return true;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    // H-3 DNS-rebinding guard: only answer to the emulator's own loopback host.
    const hostHeader = req.headers.host ?? "";
    if (hostHeader !== `127.0.0.1:${this.actualPort}` && hostHeader !== `localhost:${this.actualPort}`) {
      this.sendJson(res, 403, { error: "forbidden_host", message: "emulator control API only answers to its loopback host" });
      return;
    }

    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = renderConsoleFallback(this).replace(
        "</head>",
        `<meta name="emulator-token" content="${this.controlToken}"></head>`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      // renderConsoleFallback loads the real src/console assets when present.
      res.end(html);
      return;
    }
    if (method === "GET" && (pathname === "/app.js" || pathname === "/styles.css")) {
      const asset = this.readConsoleAsset(pathname.slice(1));
      if (asset === null) {
        this.sendJson(res, 404, { error: "not_found", message: `${pathname} not available in this build` });
        return;
      }
      res.writeHead(200, {
        "content-type": pathname.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
      });
      res.end(asset);
      return;
    }
    if (method === "GET" && pathname === "/api/health") {
      this.sendJson(res, 200, {
        ok: true,
        modelKind: this.modelKind,
        banner: this.banner,
        replay: this.replayMode,
        runsDir: this.runsDir,
        runs: this.runs.size + this.recorded.size,
        controlToken: this.controlToken,
      });
      return;
    }
    if (method === "GET" && pathname === "/api/runs") {
      this.sendJson(res, 200, { runs: await this.listRuns() });
      return;
    }
    const runMatch = /^\/api\/runs\/([^/]+)(?:\/(events|messages|signal|approve|cancel))?$/.exec(pathname);
    if (runMatch !== null) {
      const runId = decodeURIComponent(runMatch[1] as string);
      const action = runMatch[2];
      try {
        if (method === "GET" && action === undefined) {
          const runs = await this.listRuns();
          const view = runs.find((r) => r.runId === runId);
          if (view === undefined) throw new CliError("run_not_found", `run ${runId} not found`);
          this.sendJson(res, 200, view);
          return;
        }
        if (method === "GET" && action === "events") {
          const events = await this.getEvents(runId);
          this.sendJson(res, 200, { runId, events: redactValue(events) });
          return;
        }
        if (method === "GET" && action === "messages") {
          this.sendJson(res, 200, { runId, messages: await this.getWire(runId) });
          return;
        }
        if (method === "POST" && action === "signal") {
          if (!this.assertMutationAllowed(req, res)) return;
          const body = await this.readJsonBody(req);
          const name = typeof body["name"] === "string" ? body["name"] : "";
          if (name === "") throw new CliError("invalid_argument", "signal requires a non-empty name");
          const result = await this.deliverSignal(runId, name, body["payload"] ?? null);
          this.sendJson(res, 200, { runId, signal: name, ...result });
          return;
        }
        if (method === "POST" && action === "approve") {
          if (!this.assertMutationAllowed(req, res)) return;
          const body = await this.readJsonBody(req);
          const decision = body["decision"] === "denied" ? "denied" : "approved";
          const approvalId = typeof body["approvalId"] === "string" ? body["approvalId"] : null;
          const result = await this.approve(runId, approvalId, decision);
          this.sendJson(res, 200, { runId, decision, ...result });
          return;
        }
        if (method === "POST" && action === "cancel") {
          if (!this.assertMutationAllowed(req, res)) return;
          const result = await this.cancel(runId);
          this.sendJson(res, 200, { runId, cancelled: true, ...result });
          return;
        }
      } catch (err) {
        this.httpError(res, err);
        return;
      }
    }
    if (method === "POST" && pathname === "/api/runs") {
      if (!this.assertMutationAllowed(req, res)) return;
      try {
        if (this.replayMode) throw new CliError("replay_readonly", "replay mode is read-only");
        if (this.entry === undefined) {
          throw new CliError("no_entry", "this emulator was started without an entry file; use `agentstore agent dev <entry>` to enable POST /api/runs");
        }
        const body = await this.readJsonBody(req);
        const handle = await this.startSubprocess(this.entry, body["input"] ?? {}, {
          ...(Array.isArray(body["modelResponses"]) ? { modelResponses: body["modelResponses"] as ModelResponses } : {}),
        });
        this.sendJson(res, 201, { runId: handle.runId });
        return;
      } catch (err) {
        this.httpError(res, err);
        return;
      }
    }
    this.sendJson(res, 404, { error: "not_found", message: `no route for ${method} ${pathname}` });
  }

  private readConsoleAsset(name: string): string | null {
    try {
      return readConsoleAssetFile(name);
    } catch {
      return null;
    }
  }
}

export { sanitizeRunId };
