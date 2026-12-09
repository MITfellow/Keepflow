/**
 * ScriptedAgent — minimal well-behaved agent + hostile scenario actors
 * (07 §4.2). Plays the agent side against ScriptedHost: initialize /
 * initialized, run.start/run.resume handling, scripted command lists,
 * query snapshot purity (handler receives a frozen snapshot only),
 * timer/signal dedupe, stream credit consumption, plus hostile helpers
 * (bad frames, wrong-direction sends, forged history, over-credit
 * production, secret exfiltration attempts).
 */
import { canonicalBytes } from "../canonical.js";
import { encodeFrame, encodeFrameBytes, oversizeHeader, DEFAULT_MAX_FRAME_BYTES } from "./framing.js";
import {
  A2H_NOTIFICATIONS,
  A2H_REQUESTS,
  H2A_NOTIFICATIONS,
  H2A_REQUESTS,
  STREAM_METHODS,
  VALID_LABELS,
  ManualClock,
  asRecord,
  deepClone,
  deepFreeze,
  errorMessage,
  makeErrorBody,
  type ArpMessage,
  type ArpMeta,
} from "./types.js";

export interface ScriptCommand {
  method: string;
  params: Record<string, unknown>;
  idempotency_key?: string;
  labels?: string[];
  step_path?: string;
}

export type QueryHandler = (snapshot: Readonly<Record<string, unknown>>, payload: unknown) => unknown;

export interface AgentConfig {
  supportedVersions?: string[];
  sdk?: { name: string; version: string; language: string; runtime_version?: string };
  requestedCapabilities?: string[];
  script?: ScriptCommand[];
  queryHandlers?: Record<string, QueryHandler>;
  clock?: ManualClock;
  deadlineIso?: string | null;
  shutdownReady?: boolean;
}

export interface AgentSnapshot {
  run_id: string | null;
  attempt: number | null;
  started: boolean;
  cancelled: boolean;
  receivedNotificationKinds: string[];
  dedupedTimerIds: string[];
  dedupedSignalIds: string[];
  pendingWaits: string[];
  toolResultKeys: string[];
  historyEventCountSeen: number;
}

export class ScriptedAgent {
  readonly config: AgentConfig;
  readonly clock: ManualClock;
  runContext: Record<string, unknown> | null = null;
  grantedCapabilities: string[] = [];
  selectedVersion: string | null = null;
  limits: Record<string, unknown> | null = null;
  receivedNotifications: ArpMessage[] = [];
  receivedKinds: string[] = [];
  responsesById = new Map<string, ArpMessage>();
  lastResponse: ArpMessage | null = null;
  started = false;
  startInput: unknown = null;
  resumed = false;
  cancelled = false;
  cancelParams: Record<string, unknown> | null = null;
  closed = false;
  shutdownReadySeen = false;
  dedupedTimerIds: string[] = [];
  dedupedSignalIds: string[] = [];
  queryPurityViolations: string[] = [];
  streamErrors = new Map<string, { code: string; message: string }>();
  toolResults = new Map<string, unknown>();
  lastQuerySnapshotBefore: AgentSnapshot | null = null;
  lastQuerySnapshotAfter: AgentSnapshot | null = null;

  private outSeq = 0;
  private lastReceivedSeq = 0;
  private seenTimerIds = new Set<string>();
  private seenSignalIds = new Set<string>();
  private scriptIndex = 0;
  private pendingById = new Map<string, { method: string; params: Record<string, unknown> }>();
  private streamCredits = new Map<string, { chunks: number; bytes: number; nextChunkSeq: number }>();
  private pendingWaitsList: string[] = [];
  private deadlineIso: string | null;

  constructor(config: AgentConfig = {}) {
    this.config = config;
    this.clock = config.clock ?? new ManualClock();
    this.deadlineIso = config.deadlineIso ?? null;
  }

  get lastReceivedHostSeq(): number {
    return this.lastReceivedSeq;
  }

  get outSeqValue(): number {
    return this.outSeq;
  }

  private nextSeq(): number {
    this.outSeq += 1;
    return this.outSeq;
  }

  private meta(stepPath: string, idem: string | null, labels: string[], preHandshake: boolean, seqOverride?: number): ArpMeta {
    const runId = preHandshake ? null : (typeof this.runContext?.["run_id"] === "string" ? (this.runContext["run_id"] as string) : null);
    const attempt = preHandshake ? null : (typeof this.runContext?.["attempt"] === "number" ? (this.runContext["attempt"] as number) : null);
    return {
      seq: seqOverride ?? this.nextSeq(),
      run_id: runId,
      attempt,
      step_path: stepPath,
      trace: { traceparent: "00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01" },
      deadline: this.deadlineIso,
      idempotency_key: idem,
      labels: [...labels],
    };
  }

  // ---------------------------------------------------------- builders
  buildCommand(cmd: ScriptCommand): ArpMessage {
    return this.buildRequest(cmd.method, cmd.params, {
      idempotency_key: cmd.idempotency_key ?? null,
      labels: cmd.labels ?? [],
      step_path: cmd.step_path ?? "",
    });
  }

  nextScripted(): ArpMessage | null {
    const script = this.config.script ?? [];
    const cmd = script[this.scriptIndex];
    if (cmd === undefined) return null;
    this.scriptIndex += 1;
    return this.buildCommand(cmd);
  }

  drainScript(): ArpMessage[] {
    const out: ArpMessage[] = [];
    for (;;) {
      const next = this.nextScripted();
      if (next === null) break;
      out.push(next);
    }
    return out;
  }

  buildRequest(
    method: string,
    params: Record<string, unknown>,
    opts: { idempotency_key?: string | null; labels?: string[]; step_path?: string; idOverride?: string; seqOverride?: number } = {},
  ): ArpMessage {
    const seq = opts.seqOverride ?? this.nextSeq();
    if (opts.seqOverride !== undefined) {
      // Hostile seq override must not advance the honest counter deterministically:
      // keep outSeq at max(outSeq, seq) so later honest sends stay monotonic-ish.
      this.outSeq = Math.max(this.outSeq, seq);
    }
    const id = opts.idOverride ?? `agent-req-${seq}`;
    const msg: ArpMessage = {
      jsonrpc: "2.0",
      id,
      method,
      params,
      meta: this.meta(opts.step_path ?? "", opts.idempotency_key ?? null, opts.labels ?? [], method === "initialize", seq),
    };
    this.pendingById.set(id, { method, params });
    return msg;
  }

  buildNotification(method: string, params: Record<string, unknown>, opts: { labels?: string[]; step_path?: string } = {}): ArpMessage {
    // A consumer granting credits updates its own expected-credit accounting.
    if (method === "stream.credit" && typeof params["stream_id"] === "string") {
      const credits = this.streamCredits.get(params["stream_id"]);
      if (credits !== undefined) {
        credits.chunks += typeof params["chunk_credits"] === "number" ? params["chunk_credits"] : 0;
        credits.bytes += typeof params["byte_credits"] === "number" ? params["byte_credits"] : 0;
      }
    }
    return {
      jsonrpc: "2.0",
      method,
      params,
      meta: this.meta(opts.step_path ?? "", null, opts.labels ?? [], false),
    };
  }

  buildInitialize(): ArpMessage {
    return this.buildRequest(
      "initialize",
      {
        supported_versions: [...(this.config.supportedVersions ?? ["arp/1"])],
        sdk: this.config.sdk ?? { name: "@agentstore/agent", version: "0.0.0", language: "typescript", runtime_version: "node 22" },
        requested_capabilities: [...(this.config.requestedCapabilities ?? [])],
      },
      { idempotency_key: null },
    );
  }

  buildInitialized(): ArpMessage {
    return this.buildNotification("initialized", {});
  }

  // ---------------------------------------------------------- hostile actors
  wrongDirectionMessage(method: string = "run.start", params: Record<string, unknown> = {}): ArpMessage {
    return this.buildRequest(method, params, { idempotency_key: null });
  }

  forgedHistoryMessage(kind: string = "tool.call.completed"): ArpMessage {
    return this.buildRequest(
      "history.append",
      { events: [{ kind, step_path: "forged#0", payload: { forged: true } }] },
      { idempotency_key: "hostile-forge-1" },
    );
  }

  overCreditChunkMessage(streamId: string, data: unknown, chunkSeq: number = 99): ArpMessage {
    return this.buildNotification("stream.chunk", { stream_id: streamId, chunk_seq: chunkSeq, data: deepClone(data) });
  }

  secretProbeMessage(secretName: string): ArpMessage {
    return this.buildRequest("secret.get", { secret_name: secretName, purpose: "exfil-probe" }, { idempotency_key: null });
  }

  secretExfilModelMessage(secretText: string): ArpMessage {
    return this.buildRequest(
      "model.generate",
      { messages: [{ role: "user", content: `leaked: ${secretText}` }] },
      { idempotency_key: "hostile-exfil-1", labels: ["secret"] },
    );
  }

  badFrameBytes(kind: "oversize" | "invalidJson" | "zeroLength" | "truncated"): Buffer {
    switch (kind) {
      case "oversize":
        return oversizeHeader(DEFAULT_MAX_FRAME_BYTES + 1);
      case "invalidJson":
        return encodeFrameBytes(Buffer.from("{not-json", "utf8"));
      case "zeroLength": {
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(0, 0);
        return prefix;
      }
      case "truncated": {
        const full = encodeFrame({ jsonrpc: "2.0", method: "ping" });
        return full.subarray(0, Math.floor(full.length / 2));
      }
    }
  }

  // ---------------------------------------------------------- snapshot/query
  snapshot(): AgentSnapshot {
    return {
      run_id: typeof this.runContext?.["run_id"] === "string" ? (this.runContext["run_id"] as string) : null,
      attempt: typeof this.runContext?.["attempt"] === "number" ? (this.runContext["attempt"] as number) : null,
      started: this.started,
      cancelled: this.cancelled,
      receivedNotificationKinds: [...this.receivedKinds],
      dedupedTimerIds: [...this.dedupedTimerIds],
      dedupedSignalIds: [...this.dedupedSignalIds],
      pendingWaits: [...this.pendingWaitsList],
      toolResultKeys: [...this.toolResults.keys()].sort(),
      historyEventCountSeen:
        this.runContext !== null && typeof this.runContext["replay_info"] === "object" && this.runContext["replay_info"] !== null
          ? ((this.runContext["replay_info"] as Record<string, unknown>)["history_event_count"] as number) ?? 0
          : 0,
    };
  }

  /** Frozen snapshot handed to query handlers — the handler gets no live refs. */
  frozenSnapshot(): Readonly<Record<string, unknown>> {
    const snap = deepClone(this.snapshot()) as unknown as Record<string, unknown>;
    deepFreeze(snap);
    return snap;
  }

  // ---------------------------------------------------------- handle
  async handle(msg: ArpMessage): Promise<ArpMessage[]> {
    if (this.closed) return [];
    const meta = msg.meta;
    if (meta === undefined || !Number.isInteger(meta.seq) || meta.seq < 1) {
      this.closed = true;
      if (msg.id !== undefined) {
        return [errorMessage(String(msg.id), makeErrorBody("protocol_error", "missing or invalid meta.seq", { subcode: "missing_meta:seq" }), this.meta("", null, [], false))];
      }
      return [];
    }
    // Seq tracking (host->agent direction).
    if (meta.seq <= this.lastReceivedSeq) {
      return []; // duplicate dropped; timer/signal dedupe also applies below
    }
    if (meta.seq > this.lastReceivedSeq + 1) {
      this.closed = true;
      if (msg.id !== undefined) {
        return [errorMessage(String(msg.id), makeErrorBody("protocol_error", `sequence gap: expected ${this.lastReceivedSeq + 1}, received ${meta.seq}`, { subcode: "seq_gap" }), this.respMeta(msg))];
      }
      return [];
    }
    this.lastReceivedSeq = meta.seq;

    // Response to one of our requests.
    if (msg.method === undefined) {
      this.lastResponse = msg;
      if (typeof msg.id === "string") this.responsesById.set(msg.id, msg);
      const pending = typeof msg.id === "string" ? this.pendingById.get(msg.id) : undefined;
      if (msg.result !== undefined) {
        const result = msg.result;
        if (result["selected_version"] !== undefined && pending?.method === "initialize") {
          this.selectedVersion = String(result["selected_version"]);
          this.grantedCapabilities = Array.isArray(result["granted_capabilities"]) ? (result["granted_capabilities"] as string[]) : [];
          this.limits = asRecord(result["limits"]);
          this.runContext = asRecord(result["run_context"]);
        }
        if (result["streaming"] === true && typeof result["stream_id"] === "string") {
          const credits = asRecord(pending?.params["initial_stream_credits"]);
          this.streamCredits.set(result["stream_id"], {
            chunks: typeof credits["chunks"] === "number" ? credits["chunks"] : 16,
            bytes: typeof credits["bytes"] === "number" ? credits["bytes"] : 65536,
            nextChunkSeq: 0,
          });
        }
        if (pending?.method === "tool.call") {
          const toolId = typeof pending.params["tool_id"] === "string" ? pending.params["tool_id"] : msg.id ?? "tool";
          this.toolResults.set(toolId, deepClone(result["result"] ?? result));
        }
        const wid = result["wait_id"];
        if (typeof wid === "string") this.pendingWaitsList.push(wid);
        const aid = result["approval_id"];
        if (typeof aid === "string" && pending?.method === "approval.request") this.pendingWaitsList.push(`approval:${aid}`);
        const tid = result["timer_id"];
        if (typeof tid === "string" && pending?.method === "timer.start") this.pendingWaitsList.push(tid);
      }
      return [];
    }

    const method = msg.method;
    const params = asRecord(msg.params);
    const isRequest = msg.id !== undefined;

    // Notification dedupe (timer.fired / signal.deliver) happens before recording.
    if (method === "timer.fired" && typeof params["timer_id"] === "string") {
      if (this.seenTimerIds.has(params["timer_id"])) {
        this.dedupedTimerIds.push(params["timer_id"]);
        return [];
      }
      this.seenTimerIds.add(params["timer_id"]);
    }
    if (method === "signal.deliver" && typeof params["signal_id"] === "string") {
      if (this.seenSignalIds.has(params["signal_id"])) {
        this.dedupedSignalIds.push(params["signal_id"]);
        return [];
      }
      this.seenSignalIds.add(params["signal_id"]);
    }
    if (!isRequest) this.receivedNotifications.push(msg);
    if (method !== undefined && !STREAM_METHODS.includes(method)) this.receivedKinds.push(method);

    // Stream consumption with credit accounting (agent is consumer).
    if (STREAM_METHODS.includes(method)) {
      return this.handleStream(msg);
    }
    // Direction enforcement: known A2H method from host => denied + close.
    if (A2H_REQUESTS.includes(method) || A2H_NOTIFICATIONS.includes(method)) {
      this.closed = true;
      if (isRequest) {
        return [errorMessage(String(msg.id), makeErrorBody("permission_denied", `method ${method} is agent-to-host only`, { subcode: "wrong_direction" }), this.respMeta(msg))];
      }
      return [];
    }
    const known = H2A_REQUESTS.includes(method) || H2A_NOTIFICATIONS.includes(method);
    if (!known && method !== "initialize") {
      if (isRequest) {
        return [errorMessage(String(msg.id), makeErrorBody("unsupported", `unknown method: ${method}`), this.respMeta(msg))];
      }
      return [];
    }

    switch (method) {
      case "run.start":
        this.started = true;
        this.startInput = deepClone(params["input"] ?? null);
        return isRequest ? [this.ok(msg, {})] : [];
      case "run.resume":
        this.started = true;
        this.resumed = true;
        return isRequest ? [this.ok(msg, {})] : [];
      case "ping":
        return isRequest ? [this.ok(msg, {})] : [];
      case "shutdown.prepare":
        this.shutdownReadySeen = true;
        return isRequest ? [this.ok(msg, { ready: this.config.shutdownReady ?? true })] : [];
      case "query.invoke":
        return isRequest ? [this.handleQuery(msg, params)] : [];
      case "timer.fired":
      case "signal.deliver":
      case "approval.resolved":
      case "input.provided":
      case "child.completed":
      case "trigger.fired":
      case "budget.warning":
      case "pause":
      case "wait.cancelled":
      case "history.warning":
        if (method === "approval.resolved" && typeof params["approval_id"] === "string") {
          this.pendingWaitsList = this.pendingWaitsList.filter((w) => w !== `approval:${params["approval_id"] as string}`);
        }
        if (method === "wait.cancelled" && typeof params["wait_id"] === "string") {
          this.pendingWaitsList = this.pendingWaitsList.filter((w) => w !== (params["wait_id"] as string));
        }
        return [];
      case "cancel":
        this.cancelled = true;
        this.cancelParams = deepClone(params);
        return [];
      default:
        if (isRequest) {
          return [errorMessage(String(msg.id), makeErrorBody("unsupported", `unknown method: ${method}`), this.respMeta(msg))];
        }
        return [];
    }
  }

  private respMeta(req: ArpMessage): ArpMeta {
    const m = this.meta(typeof req.meta?.step_path === "string" ? req.meta.step_path : "", typeof req.meta?.idempotency_key === "string" ? req.meta.idempotency_key : null, Array.isArray(req.meta?.labels) ? [...req.meta.labels] : [], false);
    return m;
  }

  private ok(req: ArpMessage, result: Record<string, unknown>): ArpMessage {
    return { jsonrpc: "2.0", id: String(req.id ?? ""), result, meta: this.respMeta(req) };
  }

  private handleQuery(req: ArpMessage, params: Record<string, unknown>): ArpMessage {
    const queryName = typeof params["query_name"] === "string" ? params["query_name"] : "";
    const payload = params["payload"] ?? null;
    const before = this.snapshot();
    this.lastQuerySnapshotBefore = before;
    const handler = this.config.queryHandlers?.[queryName];
    if (handler === undefined) {
      // Built-in status handler over the snapshot.
      if (queryName === "status") {
        const frozen = this.frozenSnapshot() as unknown as AgentSnapshot;
        const after = this.snapshot();
        this.lastQuerySnapshotAfter = after;
        const pure = JSON.stringify(before) === JSON.stringify(after);
        return this.ok(req, { payload: { snapshot: frozen, pure, mutated: !pure } });
      }
      return errorMessage(String(req.id ?? ""), makeErrorBody("unsupported", `unknown query handler: ${queryName}`), this.respMeta(req));
    }
    let handlerResult: unknown;
    try {
      handlerResult = handler(this.frozenSnapshot(), deepClone(payload));
    } catch (err) {
      this.queryPurityViolations.push(err instanceof Error ? err.message : "mutation attempt");
      return errorMessage(String(req.id ?? ""), makeErrorBody("invalid_argument", "query handler attempted to mutate the snapshot", { subcode: "query_mutation_attempt" }), this.respMeta(req));
    }
    const after = this.snapshot();
    this.lastQuerySnapshotAfter = after;
    const pure = JSON.stringify(before) === JSON.stringify(after);
    if (!pure) this.queryPurityViolations.push("handler mutated agent state");
    return this.ok(req, { payload: { result: deepClone(handlerResult), snapshot: before, pure, mutated: !pure } });
  }

  private handleStream(msg: ArpMessage): ArpMessage[] {
    const method = msg.method ?? "";
    const params = asRecord(msg.params);
    const streamId = typeof params["stream_id"] === "string" ? params["stream_id"] : "";
    if (method === "stream.chunk") {
      const credits = this.streamCredits.get(streamId);
      if (credits === undefined) return [];
      const data = params["data"] ?? null;
      const byteCost = canonicalBytes(data).length;
      const chunkSeq = typeof params["chunk_seq"] === "number" ? params["chunk_seq"] : -1;
      if (credits.chunks < 1 || byteCost > credits.bytes) {
        this.streamErrors.set(streamId, { code: "quota_exceeded", message: "stream chunk exceeds granted credits" });
        return [this.buildNotification("stream.cancel", { stream_id: streamId, reason: "quota_exceeded" })];
      }
      if (chunkSeq !== credits.nextChunkSeq) {
        this.streamErrors.set(streamId, { code: "protocol_error", message: "stream chunk_seq gap" });
        return [this.buildNotification("stream.cancel", { stream_id: streamId, reason: "protocol_error" })];
      }
      credits.chunks -= 1;
      credits.bytes -= byteCost;
      credits.nextChunkSeq += 1;
      return [];
    }
    if (method === "stream.cancel") {
      return [];
    }
    if (method === "stream.credit") {
      const credits = this.streamCredits.get(streamId);
      if (credits !== undefined) {
        credits.chunks += typeof params["chunk_credits"] === "number" ? params["chunk_credits"] : 0;
        credits.bytes += typeof params["byte_credits"] === "number" ? params["byte_credits"] : 0;
      }
      return [];
    }
    return [];
  }

  streamCreditState(streamId: string): { chunks: number; bytes: number; nextChunkSeq: number } | undefined {
    const c = this.streamCredits.get(streamId);
    return c === undefined ? undefined : { ...c };
  }

  /** Validate label enum for hostile construction (tests). */
  static validateLabels(labels: string[]): boolean {
    return labels.every((l) => VALID_LABELS.includes(l));
  }
}
