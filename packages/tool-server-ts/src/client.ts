/**
 * Scripted client for the native tool-server wire (used by the Gateway in
 * production and by the conformance harness in tests). Owns the channel's
 * single inbound stream and routes responses by correlation id; progress/
 * chunk notifications route by their originating call id.
 */
import type { MessageChannel } from "./channel.js";
import { ToolServerError, type ToolErrorCode, type ToolListEntry } from "./define.js";

export interface ToolCallClientOptions {
  /** Maps to tool_id (defaults to the tool name argument). */
  toolId?: string;
  idempotencyKey?: string;
  /** Relative budget ms (wire deadline_ms). */
  deadlineMs?: number;
  /** Alias of deadlineMs (wire timeout_ms). */
  timeoutMs?: number;
  /** Absolute deadline epoch ms (wire deadline). */
  deadline?: number;
  labels?: readonly string[];
  dryRun?: boolean;
  signal?: AbortSignal;
  onProgress?: (evt: { percent?: number; message?: string; tool_id: string }) => void;
  onChunk?: (chunk: unknown, tool_id: string) => void;
  onNotification?: (msg: Record<string, unknown>) => void;
}

export interface ToolCallEnvelope {
  result: unknown;
  costMinor?: number;
  dryRun: boolean;
  simulated: boolean;
  replayed: boolean;
  toolId: string;
  taintReturns?: string[];
}

interface Pending {
  resolve: (env: ToolCallEnvelope) => void;
  reject: (err: ToolServerError) => void;
  opts: ToolCallClientOptions;
  toolName: string;
  cleanup?: () => void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function wireError(msg: Record<string, unknown>): ToolServerError {
  const errRaw = msg["error"];
  const err = isRecord(errRaw) ? errRaw : {};
  const code = typeof err["code"] === "string" ? (err["code"] as ToolErrorCode) : "tool_failed";
  const message = typeof err["message"] === "string" ? err["message"] : "tool call failed";
  const fieldsRaw = err["fields"] ?? err["issues"];
  const fields = Array.isArray(fieldsRaw)
    ? fieldsRaw.filter(isRecord).map((f) => ({ path: String(f["path"] ?? ""), message: String(f["message"] ?? "") }))
    : undefined;
  return new ToolServerError(code, message, fields !== undefined ? { fields } : {});
}

export class ToolServerClient {
  private readonly channel: MessageChannel;
  private readonly pending = new Map<string | number, Pending>();
  private seq = 0;
  private loopStarted = false;
  private closedFlag = false;
  private loopError: Error | null = null;

  constructor(channel: MessageChannel) {
    this.channel = channel;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  private startLoop(): void {
    if (this.loopStarted) return;
    this.loopStarted = true;
    void (async () => {
      try {
        for await (const msg of this.channel.messages()) {
          this.dispatch(msg);
        }
      } catch (err) {
        this.loopError = err instanceof Error ? err : new Error(String(err));
      } finally {
        this.closedFlag = true;
        const pending = [...this.pending.values()];
        this.pending.clear();
        for (const p of pending) {
          p.cleanup?.();
          p.reject(new ToolServerError("internal_error", this.loopError?.message ?? "tool server channel closed"));
        }
      }
    })();
  }

  private dispatch(msg: unknown): void {
    if (!isRecord(msg)) return;
    const type = typeof msg["type"] === "string" ? msg["type"] : typeof msg["kind"] === "string" ? msg["kind"] : "";
    const id = msg["id"];
    const key = typeof id === "string" || typeof id === "number" ? id : undefined;
    if (type === "tool.progress" || type === "tool.chunk") {
      const pending = key !== undefined ? this.pending.get(key) : undefined;
      const all = pending !== undefined ? [pending] : [...this.pending.values()];
      for (const p of all) {
        p.opts.onNotification?.(msg);
        if (type === "tool.progress") {
          const evt: { percent?: number; message?: string; tool_id: string } = {
            tool_id: typeof msg["tool_id"] === "string" ? msg["tool_id"] : p.toolName,
          };
          if (typeof msg["percent"] === "number") evt.percent = msg["percent"];
          if (typeof msg["message"] === "string") evt.message = msg["message"];
          p.opts.onProgress?.(evt);
        } else {
          p.opts.onChunk?.(msg["chunk"], typeof msg["tool_id"] === "string" ? msg["tool_id"] : p.toolName);
        }
        if (pending !== undefined) break;
      }
      return;
    }
    if (key === undefined) return;
    const pending = this.pending.get(key);
    if (pending === undefined) return;
    this.pending.delete(key);
    pending.cleanup?.();
    if (type === "tool.error") {
      pending.reject(wireError(msg));
      return;
    }
    if (type === "tools.list.result") {
      const toolsRaw = msg["tools"] ?? (isRecord(msg["result"]) ? msg["result"]["tools"] : undefined);
      pending.resolve({
        result: Array.isArray(toolsRaw) ? toolsRaw : [],
        dryRun: false,
        simulated: false,
        replayed: false,
        toolId: "",
      });
      return;
    }
    // tool.result (and tolerant fallback shapes carrying a result field)
    const env: ToolCallEnvelope = {
      result: msg["result"],
      dryRun: msg["dry_run"] === true || msg["dryRun"] === true,
      simulated: msg["simulated"] === true,
      replayed: msg["replayed"] === true,
      toolId: typeof msg["tool_id"] === "string" ? msg["tool_id"] : pending.toolName,
    };
    if (typeof msg["costMinor"] === "number") env.costMinor = msg["costMinor"];
    if (Array.isArray(msg["taintReturns"])) {
      env.taintReturns = msg["taintReturns"].filter((t): t is string => typeof t === "string");
    }
    pending.resolve(env);
  }

  private async request<T>(type: string, params: Record<string, unknown>, toolName: string, opts: ToolCallClientOptions): Promise<T> {
    if (this.closedFlag) throw new ToolServerError("internal_error", "tool server client is closed");
    this.startLoop();
    const id = `call-${++this.seq}`;
    const promise = new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        toolName,
        opts,
        resolve: resolve as (env: ToolCallEnvelope) => void,
        reject,
      };
      this.pending.set(id, pending);
      if (opts.signal !== undefined) {
        const onAbort = (): void => {
          if (this.pending.delete(id)) {
            reject(new ToolServerError("deadline_exceeded", "tool call aborted by caller signal"));
          }
        };
        if (opts.signal.aborted) {
          this.pending.delete(id);
          reject(new ToolServerError("deadline_exceeded", "tool call aborted by caller signal"));
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () => opts.signal?.removeEventListener("abort", onAbort);
      }
    });
    const wire: Record<string, unknown> = { type, kind: type, id, params };
    try {
      await this.channel.send(wire);
    } catch (err) {
      this.pending.delete(id);
      throw new ToolServerError("internal_error", err instanceof Error ? err.message : "failed to send tool call");
    }
    return promise;
  }

  async listTools(): Promise<ToolListEntry[]> {
    const env = await this.request<ToolCallEnvelope>("tools.list", {}, "", {});
    return env.result as ToolListEntry[];
  }

  async callTool(name: string, args: unknown, opts: ToolCallClientOptions = {}): Promise<ToolCallEnvelope> {
    const params: Record<string, unknown> = { tool_id: opts.toolId ?? name, name, args };
    if (opts.idempotencyKey !== undefined) params["idempotency_key"] = opts.idempotencyKey;
    if (opts.deadlineMs !== undefined) params["deadline_ms"] = opts.deadlineMs;
    if (opts.timeoutMs !== undefined) params["timeout_ms"] = opts.timeoutMs;
    if (opts.deadline !== undefined) params["deadline"] = opts.deadline;
    if (opts.labels !== undefined) params["labels"] = [...opts.labels];
    if (opts.dryRun !== undefined) params["dry_run"] = opts.dryRun;
    return this.request<ToolCallEnvelope>("tool.call", params, name, opts);
  }

  /** Alias of callTool. */
  call(name: string, args: unknown, opts?: ToolCallClientOptions): Promise<ToolCallEnvelope> {
    return this.callTool(name, args, opts ?? {});
  }

  async close(): Promise<void> {
    this.closedFlag = true;
    try {
      await this.channel.close();
    } catch {
      // Best-effort teardown.
    }
  }
}

export function createToolServerClient(channel: MessageChannel): ToolServerClient {
  return new ToolServerClient(channel);
}
