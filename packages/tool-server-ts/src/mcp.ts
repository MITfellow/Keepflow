/**
 * Minimal hand-rolled MCP (Model Context Protocol) bridge over stdio.
 * No MCP SDK dependency: JSON-RPC 2.0 exchanged as NDJSON lines.
 *
 * - wrapStdioMcpServer(command, args, filters?) spawns an MCP server,
 *   performs initialize → notifications/initialized → tools/list, and maps
 *   every listed tool to a ToolDef named `mcp.<server>.<tool>` with
 *   idempotency "idempotent_with_key" and taintReturns ["tainted"] (third-
 *   party output is never trusted — 06-security-model §5.3). The returned
 *   value is the tool array itself, augmented with close()/callTool()/
 *   rawTools/serverInfo, so both `const tools = await wrap...()` and
 *   `const {tools, close} = await wrap...()` work. close() kills the child.
 * - exposeAsMcp(tools) runs the reverse: AgentStore tools served as a
 *   minimal MCP server (initialize / tools/list / tools/call) on stdio, for
 *   interop with MCP clients and for tests.
 *
 * MCP `tools/call` error results (isError) become tool_failed. Structured
 * content passes through when the server provides it; otherwise a single
 * text content block is JSON-parsed when possible.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import {
  defineTool,
  schemaToJsonSchema,
  ToolServerError,
  type AnyToolDef,
  type ToolHandlerContext,
  type ToolListEntry,
  type ToolRisk,
} from "./define.js";
import { ToolEngine, type ToolServerStats } from "./server.js";
import type { IdempotencyStore } from "./idempotency.js";

export interface McpRawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export type McpToolsFilter = readonly string[] | ((tool: McpRawTool) => boolean);

export interface WrapStdioMcpServerOptions {
  /** Server segment for `mcp.<server>.<tool>` names. Default: initialize serverInfo.name, else sanitized command basename. */
  serverName?: string;
  /** Risk for tools without a readOnlyHint. Default "write_irreversible" (unknown ⇒ not read). */
  defaultRisk?: ToolRisk;
  /** Per-request timeout ms. Default 30000 (initialize: this value too). */
  timeoutMs?: number;
  env?: Record<string, string>;
  cwd?: string;
  shell?: boolean;
  toolsFilter?: McpToolsFilter;
  onNotification?: (msg: Record<string, unknown>) => void;
}

export interface McpToolBundle extends Array<AnyToolDef> {
  tools: AnyToolDef[];
  rawTools: McpRawTool[];
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  closed: boolean;
  close(): Promise<void>;
  /** Call by mapped (`mcp.<server>.<tool>`) or original MCP tool name. */
  callTool(name: string, args: Record<string, unknown>, opts?: { idempotencyKey?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>;
  /** Raw JSON-RPC request against the spawned server. */
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitizeSegment(s: string): string {
  const cleaned = s.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned === "" ? "server" : cleaned;
}

function commandBasename(command: string): string {
  const parts = command.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? command;
  return last.replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

interface PendingRequest {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
  onProgress?: (percent: number, message?: string) => void;
}

class McpStdioClient {
  private readonly child: ChildProcess;
  private readonly rl: ReadlineInterface;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly byProgressToken = new Map<string, PendingRequest>();
  private nextId = 1;
  private closedFlag = false;
  private stderrTail = "";
  private exitInfo = "";

  constructor(command: string, args: readonly string[], opts: WrapStdioMcpServerOptions) {
    const useShell = opts.shell ?? /\.(cmd|bat)$/i.test(command);
    this.child = spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: useShell,
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    if (this.child.stdin === null || this.child.stdout === null) {
      throw new ToolServerError("tool_failed", "failed to spawn MCP server: missing stdio pipes");
    }
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-8192);
    });
    this.child.on("error", (err) => {
      this.closedFlag = true;
      this.rejectAll(new ToolServerError("tool_failed", `MCP server process error: ${err.message}`));
    });
    this.child.on("exit", (code, signal) => {
      this.closedFlag = true;
      this.exitInfo = `code=${String(code)} signal=${String(signal)}${this.stderrTail ? ` stderr=${JSON.stringify(this.stderrTail.slice(-500))}` : ""}`;
      this.rejectAll(new ToolServerError("tool_failed", `MCP server exited (${this.exitInfo})`));
    });
    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.onLine(line));
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  private rejectAll(err: unknown): void {
    for (const p of this.pending.values()) {
      if (p.timer !== undefined) clearTimeout(p.timer);
      p.cleanup?.();
      p.reject(err);
    }
    this.pending.clear();
    this.byProgressToken.clear();
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed) as unknown;
    } catch {
      return; // Non-JSON noise on the server stdout is ignored (protocol is NDJSON).
    }
    if (!isRecord(msg)) return;
    const id = msg["id"];
    if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.cleanup?.();
      for (const [token, p] of this.byProgressToken) {
        if (p === pending) this.byProgressToken.delete(token);
      }
      if (isRecord(msg["error"])) {
        const e = msg["error"];
        pending.reject(new ToolServerError("tool_failed", `MCP error ${String(e["code"] ?? "")}: ${String(e["message"] ?? "request failed")}`));
      } else {
        pending.resolve(msg["result"]);
      }
      return;
    }
    // Notification.
    if (msg["method"] === "notifications/progress" && isRecord(msg["params"])) {
      const params = msg["params"];
      const token = params["progressToken"];
      if (typeof token === "string" || typeof token === "number") {
        const pending = this.byProgressToken.get(String(token));
        const progress = typeof params["progress"] === "number" ? params["progress"] : 0;
        const message = typeof params["message"] === "string" ? params["message"] : undefined;
        pending?.onProgress?.(progress, message);
      }
    }
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closedFlag || this.child.stdin === null) return;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg["params"] = params;
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(
    method: string,
    params: Record<string, unknown> | undefined,
    opts: { timeoutMs?: number; signal?: AbortSignal; progressToken?: string; onProgress?: (percent: number, message?: string) => void } = {},
  ): Promise<unknown> {
    if (this.closedFlag) {
      return Promise.reject(new ToolServerError("tool_failed", "MCP server is closed"));
    }
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, onProgress: opts.onProgress };
      if (opts.progressToken !== undefined && opts.onProgress !== undefined) {
        this.byProgressToken.set(opts.progressToken, pending);
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
            reject(new ToolServerError("deadline_exceeded", `MCP ${method} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
      }
      if (opts.signal !== undefined) {
        const onAbort = (): void => {
          if (this.pending.delete(id)) {
            if (pending.timer !== undefined) clearTimeout(pending.timer);
            this.notify("notifications/cancelled", { requestId: id, reason: "aborted" });
            reject(new ToolServerError("deadline_exceeded", `MCP ${method} aborted by caller signal`));
          }
        };
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () => opts.signal?.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, pending);
      const msg: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) msg["params"] = params;
      this.child.stdin?.write(`${JSON.stringify(msg)}\n`, (err) => {
        if (err !== undefined && err !== null && this.pending.delete(id)) {
          if (pending.timer !== undefined) clearTimeout(pending.timer);
          pending.cleanup?.();
          reject(new ToolServerError("tool_failed", `failed to write MCP ${method}: ${err.message}`));
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.closedFlag && this.child.exitCode !== null) return;
    this.closedFlag = true;
    this.rejectAll(new ToolServerError("tool_failed", "MCP bridge closed"));
    try {
      this.rl.close();
    } catch {
      // ignore
    }
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise<void>((resolve) => {
        this.child.once("exit", () => resolve());
      });
      this.child.kill("SIGTERM");
      const done = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 1000);
        }),
      ]);
      if (!done) {
        this.child.kill("SIGKILL");
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
          }),
        ]);
      }
    }
  }
}

function textOfContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item["type"] === "text" && typeof item["text"] === "string") texts.push(item["text"]);
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

function unwrapMcpCallResult(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (raw["isError"] === true) {
    const text = textOfContent(raw["content"]);
    throw new ToolServerError("tool_failed", text ?? "MCP tool call failed");
  }
  if ("structuredContent" in raw) return raw["structuredContent"];
  const content = raw["content"];
  if (Array.isArray(content)) {
    const text = textOfContent(content);
    if (text !== undefined) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    }
    return content;
  }
  if ("result" in raw) return raw["result"];
  return raw;
}

/**
 * Spawn an MCP server over stdio and map its tools to ToolDefs.
 * Resolves after initialize + tools/list; the child stays alive until
 * the returned bundle's close() (SIGTERM, then SIGKILL after 1s).
 */
export async function wrapStdioMcpServer(
  command: string,
  args: readonly string[] = [],
  toolsFilterOrOptions?: McpToolsFilter | WrapStdioMcpServerOptions,
  options: WrapStdioMcpServerOptions = {},
): Promise<McpToolBundle> {
  let filter: McpToolsFilter | undefined;
  let opts: WrapStdioMcpServerOptions = { ...options };
  if (Array.isArray(toolsFilterOrOptions) || typeof toolsFilterOrOptions === "function") {
    filter = toolsFilterOrOptions;
  } else if (isRecord(toolsFilterOrOptions)) {
    opts = { ...(toolsFilterOrOptions as WrapStdioMcpServerOptions), ...options };
    if (opts.toolsFilter !== undefined && filter === undefined) filter = opts.toolsFilter;
  }
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const client = new McpStdioClient(command, args, opts);
  let progressSeq = 0;
  const originByMapped = new Map<string, string>();

  const callRaw = async (
    originalName: string,
    input: Record<string, unknown>,
    callOpts: { idempotencyKey?: string | null; deadline?: number | null; signal?: AbortSignal; timeoutMs?: number; onProgress?: (percent: number, message?: string) => void },
  ): Promise<unknown> => {
    if (client.closed) throw new ToolServerError("tool_failed", "MCP server is closed");
    const progressToken = `tool-call-${++progressSeq}`;
    const remaining =
      callOpts.deadline !== undefined && callOpts.deadline !== null
        ? Math.max(1, callOpts.deadline - Date.now())
        : (callOpts.timeoutMs ?? timeoutMs);
    const meta: Record<string, unknown> = {
      idempotency_key: callOpts.idempotencyKey ?? randomUUID(),
      progressToken,
    };
    if (callOpts.deadline !== undefined && callOpts.deadline !== null) meta["deadline"] = callOpts.deadline;
    const raw = await client.request(
      "tools/call",
      { name: originalName, arguments: input, _meta: meta },
      { timeoutMs: remaining, signal: callOpts.signal, progressToken, onProgress: callOpts.onProgress },
    );
    return unwrapMcpCallResult(raw);
  };

  try {
    const initRaw = await client.request(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "@agentstore/tool-server", version: "0.0.0" },
      },
      { timeoutMs },
    );
    client.notify("notifications/initialized", {});
    const init = isRecord(initRaw) ? initRaw : {};
    const serverInfoRaw = isRecord(init["serverInfo"]) ? init["serverInfo"] : {};
    const serverInfo = {
      name: typeof serverInfoRaw["name"] === "string" ? serverInfoRaw["name"] : undefined,
      version: typeof serverInfoRaw["version"] === "string" ? serverInfoRaw["version"] : undefined,
    };
    const protocolVersion = typeof init["protocolVersion"] === "string" ? init["protocolVersion"] : undefined;
    const serverSegment = sanitizeSegment(opts.serverName ?? serverInfo.name ?? commandBasename(command));

    const rawTools: McpRawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const params: Record<string, unknown> = cursor !== undefined ? { cursor } : {};
      const listed = await client.request("tools/list", params, { timeoutMs });
      if (!isRecord(listed) || !Array.isArray(listed["tools"])) {
        throw new ToolServerError("tool_failed", "MCP tools/list response has no tools array");
      }
      for (const t of listed["tools"]) {
        if (!isRecord(t) || typeof t["name"] !== "string") continue;
        const rawTool: McpRawTool = { name: t["name"] };
        if (typeof t["description"] === "string") rawTool.description = t["description"];
        if (isRecord(t["inputSchema"])) rawTool.inputSchema = t["inputSchema"];
        if (isRecord(t["outputSchema"])) rawTool.outputSchema = t["outputSchema"];
        if (isRecord(t["annotations"])) rawTool.annotations = t["annotations"];
        rawTools.push(rawTool);
      }
      const next = listed["nextCursor"];
      cursor = typeof next === "string" && next !== "" ? next : undefined;
      if (cursor === undefined) break;
    }

    const passes = (t: McpRawTool): boolean => {
      if (filter === undefined) return true;
      if (typeof filter === "function") return filter(t);
      return (filter as readonly string[]).includes(t.name);
    };

    const tools: AnyToolDef[] = [];
    for (const rawTool of rawTools) {
      if (!passes(rawTool)) continue;
      const mappedName = `mcp.${serverSegment}.${rawTool.name}`;
      originByMapped.set(mappedName, rawTool.name);
      const annotations = rawTool.annotations ?? {};
      const risk: ToolRisk =
        annotations["readOnlyHint"] === true ? "read" : (opts.defaultRisk ?? "write_irreversible");
      const originalName = rawTool.name;
      tools.push(
        defineTool<Record<string, unknown>, unknown>({
          name: mappedName,
          description: rawTool.description,
          // JSON Schema passthrough is carried on the def (inputSchema);
          // the enforcing zod schema is an unknown-record (MCP arguments
          // are objects by protocol).
          input: z.record(z.string(), z.unknown()),
          output: z.unknown(),
          risk,
          idempotency: "idempotent_with_key",
          taintReturns: ["tainted"],
          inputSchema: rawTool.inputSchema,
          outputSchema: rawTool.outputSchema ?? {},
          handler: async (ctx, input) => {
            if (!isRecord(input)) {
              throw new ToolServerError("invalid_argument", `MCP tool ${originalName} arguments must be an object`, {
                fields: [{ path: "", message: "arguments must be an object" }],
              });
            }
            return callRaw(originalName, input, {
              idempotencyKey: ctx.idempotencyKey,
              deadline: ctx.deadline,
              signal: ctx.signal,
              onProgress: (percent, message) => ctx.progress(percent, message),
            });
          },
        }),
      );
    }

    const bundle = tools as unknown as McpToolBundle;
    bundle.tools = tools;
    bundle.rawTools = rawTools;
    if (serverInfo.name !== undefined || serverInfo.version !== undefined) bundle.serverInfo = serverInfo;
    if (protocolVersion !== undefined) bundle.protocolVersion = protocolVersion;
    Object.defineProperty(bundle, "closed", { get: () => client.closed, enumerable: true });
    bundle.close = async () => {
      await client.close();
    };
    bundle.callTool = async (name, argsInput, callOpts = {}) => {
      const original = originByMapped.get(name) ?? name;
      const controller = new AbortController();
      const onAbort = (): void => controller.abort();
      callOpts.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await callRaw(original, argsInput, {
          idempotencyKey: callOpts.idempotencyKey ?? null,
          deadline: null,
          signal: controller.signal,
          timeoutMs: callOpts.timeoutMs,
        });
      } finally {
        callOpts.signal?.removeEventListener("abort", onAbort);
      }
    };
    bundle.request = async (method, params) => client.request(method, params, { timeoutMs });
    return bundle;
  } catch (err) {
    await client.close().catch(() => undefined);
    throw err;
  }
}

// ---------------------------------------------------------------- expose

export interface ExposeAsMcpOptions {
  name?: string;
  version?: string;
  input?: Readable;
  output?: Writable;
  idempotencyStore?: IdempotencyStore;
  defaultTimeoutMs?: number;
  authorize?: (info: { toolName: string; args: unknown; labels: readonly string[]; idempotencyKey: string | null; dryRun: boolean }) => boolean | Promise<boolean>;
  endOutputOnClose?: boolean;
}

export interface ExposeAsMcpHandle {
  close(): Promise<void>;
  done: Promise<void>;
  stats(): ToolServerStats;
  listTools(): ToolListEntry[];
  /** MCP-shaped tools/list entries. */
  mcpTools(): Array<Record<string, unknown>>;
}

function mcpListEntry(tool: AnyToolDef): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    name: tool.name,
    inputSchema: tool.inputSchema ?? schemaToJsonSchema(tool.input),
    annotations: {
      readOnlyHint: tool.risk === "read",
      idempotentHint: tool.idempotency !== "non_idempotent",
    },
  };
  if (tool.description !== undefined) entry["description"] = tool.description;
  const outSchema = tool.outputSchema ?? schemaToJsonSchema(tool.output);
  if (Object.keys(outSchema).length > 0) entry["outputSchema"] = outSchema;
  return entry;
}

function toMcpCallResult(result: unknown, costMinor?: number): Record<string, unknown> {
  const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
  const out: Record<string, unknown> = {
    content: [{ type: "text", text }],
    isError: false,
  };
  if (isRecord(result)) out["structuredContent"] = result;
  if (costMinor !== undefined) out["_meta"] = { costMinor };
  return out;
}

function toMcpErrorResult(err: ToolServerError): Record<string, unknown> {
  const errorObj: Record<string, unknown> = { code: err.code, message: err.message };
  if (err.fields !== undefined) errorObj["fields"] = err.fields;
  return {
    content: [{ type: "text", text: JSON.stringify(errorObj) }],
    structuredContent: { error: errorObj },
    isError: true,
  };
}

/**
 * Serve AgentStore tools as a minimal MCP server on stdio (NDJSON).
 * Runs until input EOF or close(). stdout defaults to the protocol
 * channel — the host process must not log to it.
 */
export function exposeAsMcp(tools: readonly AnyToolDef[], opts: ExposeAsMcpOptions = {}): ExposeAsMcpHandle {
  const engine = new ToolEngine(tools, {
    idempotencyStore: opts.idempotencyStore,
    defaultTimeoutMs: opts.defaultTimeoutMs,
    authorize: opts.authorize,
  });
  const input: Readable = opts.input ?? process.stdin;
  const output: Writable = opts.output ?? process.stdout;
  const serverName = opts.name ?? "agentstore-tool-server";
  const serverVersion = opts.version ?? "0.0.0";
  let writeChain: Promise<void> = Promise.resolve();
  const writeLine = (obj: Record<string, unknown>): Promise<void> => {
    const line = `${JSON.stringify(obj)}\n`;
    const task = writeChain.then(
      () =>
        new Promise<void>((resolve) => {
          output.write(line, () => resolve());
        }),
    );
    writeChain = task.catch(() => undefined);
    return task;
  };

  const tasks = new Set<Promise<void>>();
  const rl = createInterface({ input, crlfDelay: Infinity });

  const resolveToolName = (rawName: string): string => {
    if (engine.get(rawName) !== undefined) return rawName;
    if (rawName.startsWith("mcp.")) {
      const rest = rawName.slice("mcp.".length);
      const dot = rest.indexOf(".");
      if (dot >= 0) {
        const stripped = rest.slice(dot + 1);
        if (engine.get(stripped) !== undefined) return stripped;
      }
    }
    return rawName;
  };

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed) as unknown;
    } catch {
      await writeLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!isRecord(msg)) {
      await writeLine({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const id = msg["id"];
    const hasId = id !== undefined && id !== null;
    const method = typeof msg["method"] === "string" ? msg["method"] : "";
    const params = isRecord(msg["params"]) ? msg["params"] : {};
    const respond = async (result: Record<string, unknown>): Promise<void> => {
      if (!hasId) return;
      await writeLine({ jsonrpc: "2.0", id, result });
    };
    const respondError = async (code: number, message: string): Promise<void> => {
      if (!hasId) return;
      await writeLine({ jsonrpc: "2.0", id, error: { code, message } });
    };

    switch (method) {
      case "initialize": {
        const requested = params["protocolVersion"];
        await respond({
          protocolVersion: typeof requested === "string" ? requested : "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: serverName, version: serverVersion },
        });
        return;
      }
      case "ping":
        await respond({});
        return;
      case "tools/list":
        await respond({ tools: tools.map((t) => mcpListEntry(t)) });
        return;
      case "tools/call": {
        const rawName = params["name"];
        const meta = isRecord(params["_meta"]) ? params["_meta"] : {};
        if (typeof rawName !== "string" || rawName === "") {
          await respondError(-32602, "tools/call requires params.name");
          return;
        }
        const toolName = resolveToolName(rawName);
        const progressToken = meta["progressToken"];
        const keyRaw = meta["idempotency_key"] ?? meta["idempotencyKey"];
        const deadlineRaw = meta["deadline"];
        const timeoutRaw = meta["deadline_ms"] ?? meta["timeout_ms"];
        const labelsRaw = meta["labels"];
        const dryRaw = meta["dry_run"] ?? meta["dryRun"] ?? params["dry_run"];
        try {
          const outcome = await engine.execute(
            {
              toolName,
              args: params["arguments"] ?? {},
              idempotencyKey: typeof keyRaw === "string" ? keyRaw : null,
              deadline: typeof deadlineRaw === "number" || typeof deadlineRaw === "string" ? deadlineRaw : undefined,
              timeoutMs: typeof timeoutRaw === "number" ? timeoutRaw : undefined,
              labels: Array.isArray(labelsRaw) ? labelsRaw.filter((l): l is string => typeof l === "string") : undefined,
              dryRun: typeof dryRaw === "boolean" ? dryRaw : undefined,
            },
            {
              onProgress: async (evt) => {
                if (typeof progressToken !== "string" && typeof progressToken !== "number") return;
                const p: Record<string, unknown> = { progressToken, progress: evt.percent ?? 0 };
                if (evt.message !== undefined) p["message"] = evt.message;
                await writeLine({ jsonrpc: "2.0", method: "notifications/progress", params: p });
              },
              onChunk: async () => {
                // MCP minimal server: streamed chunks without a consumer
                // surface are dropped (progress carries the signal).
              },
            },
          );
          await respond(toMcpCallResult(outcome.result, outcome.costMinor));
        } catch (err) {
          const toolErr =
            err instanceof ToolServerError
              ? err
              : new ToolServerError("tool_failed", err instanceof Error ? err.message : String(err));
          await respond(toMcpErrorResult(toolErr));
        }
        return;
      }
      default:
        if (method.startsWith("notifications/")) return;
        if (method === "") {
          await respondError(-32600, "Invalid Request: missing method");
          return;
        }
        await respondError(-32601, `Method not found: ${method}`);
    }
  };

  let resolveDone: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  rl.on("line", (line) => {
    const task = handleLine(line)
      .catch(() => undefined)
      .finally(() => {
        tasks.delete(task);
      });
    tasks.add(task);
  });
  rl.on("close", () => {
    void (async () => {
      await Promise.allSettled([...tasks]);
      await writeChain.catch(() => undefined);
      resolveDone?.();
    })();
  });

  let closed = false;
  return {
    done,
    stats: () => engine.stats(),
    listTools: () => engine.listTools(),
    mcpTools: () => tools.map((t) => mcpListEntry(t)),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        rl.close();
      } catch {
        // ignore
      }
      if (input !== process.stdin) {
        try {
          input.destroy();
        } catch {
          // ignore
        }
      }
      if (opts.endOutputOnClose === true && output !== process.stdout) {
        try {
          output.end();
        } catch {
          // ignore
        }
      }
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 500);
        }),
      ]);
    },
  };
}
