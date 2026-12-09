/**
 * Layer 0 session + client (03 §6.3–§6.4, §6.6): JSON-RPC envelope with
 * per-direction seq tracking, request/response correlation, notification
 * dispatch, deadline enforcement, and stream credit accounting.
 *
 * Direction note: `initialize` is always an Agent→Host request; both
 * `connect()` (generic client) and `serve()` (agent runtime) initiate it.
 */
import { randomBytes } from "node:crypto";
import { canonicalBytes } from "@agentstore/arp-spec/canonical";
import {
  AgentStoreError,
  CancelledError,
  DeadlineExceededError,
  InvalidArgumentError,
  ProtocolError,
  agentErrorFromWire,
  type ArpErrorBodyLike,
} from "./errors.js";
import {
  CreditLedger,
  LengthPrefixedTransport,
  type ByteTransport,
} from "./transport.js";

export interface ArpMetaOut {
  seq: number;
  run_id: string | null;
  attempt: number | null;
  step_path: string;
  trace: { traceparent: string; tracestate?: string };
  deadline: string | null;
  idempotency_key: string | null;
  labels: string[];
}

export interface ArpMessageOut {
  jsonrpc: "2.0";
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: ArpErrorBodyLike };
  meta: ArpMetaOut;
}

export const VALID_LABELS: readonly string[] = ["secret", "tainted", "pii", "trusted"];

function rpcCodeFor(arpCode: string): number {
  switch (arpCode) {
    case "invalid_argument":
      return -32602;
    case "unsupported":
      return -32601;
    case "protocol_error":
      return -32600;
    default:
      return -32000;
  }
}

export function mintTraceparent(): string {
  const traceId = randomBytes(16).toString("hex");
  const parentId = randomBytes(8).toString("hex");
  return `00-${traceId}-${parentId}-01`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface RequestOptions {
  stepPath?: string;
  idempotencyKey?: string | null;
  labels?: string[];
  timeoutMs?: number;
  deadlineIso?: string | null;
  signal?: AbortSignal;
}

export interface NotifyOptions {
  stepPath?: string;
  labels?: string[];
  deadlineIso?: string | null;
}

export interface SdkInfo {
  name?: string;
  version?: string;
  language?: string;
  runtime_version?: string;
}

export interface HandshakeInfo {
  selectedVersion: string;
  grantedCapabilities: string[];
  limits: Record<string, unknown>;
  runContext: Record<string, unknown>;
}

interface PendingRequest {
  id: string;
  method: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: AgentStoreError) => void;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

interface ConsumerStream {
  streamId: string;
  ledger: CreditLedger;
  nextChunkSeq: number;
  queue: unknown[];
  waiters: Array<{ resolve: (value: IteratorResult<unknown>) => void; reject: (err: unknown) => void }>;
  done: boolean;
  error: AgentStoreError | null;
  /** Byte cost of the oldest queued chunk (for replenish-on-consume). */
  queueCosts: number[];
}

type RequestHandler = (msg: ArpMessageOut) => Promise<Record<string, unknown>>;
type NotificationHandler = (msg: ArpMessageOut) => void | Promise<void>;

const DEFAULT_STREAM_CREDITS = { chunks: 16, bytes: 65536 } as const;

/**
 * One ARP session over one transport. Own-side seq numbers start at 1 and
 * increase by exactly 1 per message (requests, notifications, responses).
 * Peer seqs are tracked contiguously: duplicates drop, gaps are fatal.
 */
export class ArpSession {
  readonly transport: LengthPrefixedTransport;
  private outSeq = 0;
  private lastReceivedSeq = 0;
  private boundRunId: string | null = null;
  private boundAttempt: number | null = null;
  private pending = new Map<string, PendingRequest>();
  private requestHandler: RequestHandler | null = null;
  private notificationHandler: NotificationHandler | null = null;
  private consumerStreams = new Map<string, ConsumerStream>();
  private producerStreams = new Map<string, { ledger: CreditLedger; nextChunkSeq: number }>();
  private receiveLoopPromise: Promise<void> | null = null;
  fatalError: ProtocolError | null = null;
  /** Count of responses whose id matched no in-flight request (discarded). */
  unmatchedResponses = 0;

  constructor(transport: LengthPrefixedTransport) {
    this.transport = transport;
  }

  get runId(): string | null {
    return this.boundRunId;
  }

  get attempt(): number | null {
    return this.boundAttempt;
  }

  /** Bind run_id/attempt from the handshake (meta-before/after allowance: both accepted pre-bind). */
  bindRun(runId: string, attempt: number): void {
    this.boundRunId = runId;
    this.boundAttempt = attempt;
  }

  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  private nextSeq(): number {
    this.outSeq += 1;
    return this.outSeq;
  }

  private buildMeta(opts: {
    stepPath: string;
    idem: string | null;
    labels: string[];
    deadline: string | null;
  }): ArpMetaOut {
    for (const label of opts.labels) {
      if (!VALID_LABELS.includes(label)) {
        throw new InvalidArgumentError(`unknown security label: ${label}`);
      }
    }
    return {
      seq: this.nextSeq(),
      run_id: this.boundRunId,
      attempt: this.boundAttempt,
      step_path: opts.stepPath,
      trace: { traceparent: mintTraceparent() },
      deadline: opts.deadline,
      idempotency_key: opts.idem,
      labels: [...opts.labels],
    };
  }

  /**
   * Typed request: correlates by JSON-RPC id, enforces client-side
   * deadlines (meta.deadline), and maps error responses to typed errors.
   */
  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, opts: RequestOptions = {}): Promise<T> {
    const signal = opts.signal;
    if (signal !== undefined && signal.aborted) {
      throw new CancelledError(`request ${method} aborted before send`);
    }
    let deadlineIso: string | null = opts.deadlineIso ?? null;
    if (deadlineIso === null && opts.timeoutMs !== undefined) {
      deadlineIso = new Date(Date.now() + opts.timeoutMs).toISOString();
    }
    if (deadlineIso !== null && Date.parse(deadlineIso) < Date.now()) {
      throw new DeadlineExceededError(`deadline for ${method} has already passed`, { retryable: true });
    }
    const seq = this.outSeq + 1;
    const id = `req-${seq}`;
    const meta = this.buildMeta({
      stepPath: opts.stepPath ?? "",
      idem: opts.idempotencyKey ?? null,
      labels: opts.labels ?? [],
      deadline: deadlineIso,
    });
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const entry: PendingRequest = { id, method, resolve, reject };
      if (opts.timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            entry.reject(new DeadlineExceededError(`request ${method} exceeded its deadline`, { retryable: true }));
          }
        }, opts.timeoutMs);
        entry.timer.unref?.();
      }
      if (signal !== undefined) {
        entry.signal = signal;
        entry.onAbort = (): void => {
          if (this.pending.delete(id)) {
            if (entry.timer !== undefined) clearTimeout(entry.timer);
            entry.reject(new CancelledError(`request ${method} cancelled`));
          }
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.pending.set(id, entry);
    });
    try {
      await this.transport.send({ jsonrpc: "2.0", id, method, params, meta });
    } catch (err) {
      const entry = this.pending.get(id);
      if (entry !== undefined) {
        this.settlePending(entry);
        throw err instanceof AgentStoreError ? err : new ProtocolError(`transport send failed for ${method}`, { cause: err });
      }
      throw err;
    }
    const result = await promise;
    return result as T;
  }

  private settlePending(entry: PendingRequest): void {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    this.pending.delete(entry.id);
  }

  async notify(method: string, params: Record<string, unknown>, opts: NotifyOptions = {}): Promise<void> {
    const meta = this.buildMeta({
      stepPath: opts.stepPath ?? "",
      idem: null,
      labels: opts.labels ?? [],
      deadline: opts.deadlineIso ?? null,
    });
    await this.transport.send({ jsonrpc: "2.0", method, params, meta });
  }

  /** Respond to an inbound request (session is the agent side). */
  async respondOk(req: ArpMessageOut, result: Record<string, unknown>): Promise<void> {
    const meta = this.responseMeta(req);
    await this.transport.send({ jsonrpc: "2.0", id: String(req.id ?? ""), result, meta });
  }

  async respondError(req: ArpMessageOut, err: AgentStoreError): Promise<void> {
    const meta = this.responseMeta(req);
    const body = err.toWireBody();
    await this.transport.send({
      jsonrpc: "2.0",
      id: String(req.id ?? ""),
      error: { code: rpcCodeFor(body.code), message: body.message, data: body },
      meta,
    });
  }

  private responseMeta(req: ArpMessageOut): ArpMetaOut {
    const reqMeta = req.meta;
    return {
      seq: this.nextSeq(),
      run_id: this.boundRunId,
      attempt: this.boundAttempt,
      step_path: typeof reqMeta?.step_path === "string" ? reqMeta.step_path : "",
      trace: { traceparent: typeof reqMeta?.trace?.traceparent === "string" ? reqMeta.trace.traceparent : mintTraceparent() },
      deadline: typeof reqMeta?.deadline === "string" ? reqMeta.deadline : null,
      idempotency_key: typeof reqMeta?.idempotency_key === "string" ? reqMeta.idempotency_key : null,
      labels: Array.isArray(reqMeta?.labels) ? [...reqMeta.labels] : [],
    };
  }

  // -------------------------------------------------------------- streams

  /**
   * Open a consumer stream: sends the originating request with
   * `stream: true` + initial credits, then yields chunk `data` values.
   * Credits replenish one-for-one as chunks are consumed (stream.credit).
   */
  async openStream(
    method: string,
    params: Record<string, unknown>,
    opts: RequestOptions & { initialCredits?: { chunks: number; bytes: number } } = {},
  ): Promise<AsyncIterable<unknown>> {
    const credits = opts.initialCredits ?? { ...DEFAULT_STREAM_CREDITS };
    const result = await this.request<Record<string, unknown>>(
      method,
      { ...params, stream: true, initial_stream_credits: { ...credits } },
      opts,
    );
    const streamId = result["stream_id"];
    if (result["streaming"] !== true || typeof streamId !== "string") {
      throw new ProtocolError(`${method} did not return a streaming result`);
    }
    const stream: ConsumerStream = {
      streamId,
      ledger: new CreditLedger(credits),
      nextChunkSeq: 0,
      queue: [],
      queueCosts: [],
      waiters: [],
      done: false,
      error: null,
    };
    this.consumerStreams.set(streamId, stream);
    const session = this;
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
        for (;;) {
          let value: unknown;
          let cost = 0;
          if (stream.queue.length > 0) {
            value = stream.queue.shift();
            cost = stream.queueCosts.shift() ?? 0;
          } else if (stream.error !== null) {
            throw stream.error;
          } else if (stream.done) {
            return;
          } else {
            const next = await new Promise<IteratorResult<unknown>>((resolve, reject) => {
              stream.waiters.push({ resolve, reject });
            });
            if (next.done) return;
            value = next.value;
            cost = stream.queueCosts.shift() ?? 0;
          }
          // Replenish-on-consume: return the consumed chunk/byte credit.
          void session.notify("stream.credit", {
            stream_id: streamId,
            chunk_credits: 1,
            byte_credits: cost,
          }).catch(() => undefined);
          yield value;
        }
      },
    };
  }

  /** Register a producer stream we will send chunks on (credit ledger enforced client-side). */
  registerProducer(streamId: string, initialCredits: { chunks: number; bytes: number }): void {
    this.producerStreams.set(streamId, { ledger: new CreditLedger(initialCredits), nextChunkSeq: 0 });
  }

  /**
   * Send one producer chunk. Throws quota_exceeded client-side BEFORE
   * sending when granted credits are insufficient — never over-produces.
   */
  async sendStreamChunk(streamId: string, data: unknown): Promise<void> {
    const producer = this.producerStreams.get(streamId);
    if (producer === undefined) {
      throw new ProtocolError(`unknown producer stream: ${streamId}`);
    }
    const cost = canonicalBytes(data).length;
    producer.ledger.debit(cost);
    const chunkSeq = producer.nextChunkSeq;
    producer.nextChunkSeq += 1;
    await this.notify("stream.chunk", { stream_id: streamId, chunk_seq: chunkSeq, data });
  }

  async endProducerStream(streamId: string, reason: "completed" | "cancelled" | "failed" | "quota_exceeded"): Promise<void> {
    const producer = this.producerStreams.get(streamId);
    if (producer === undefined) {
      throw new ProtocolError(`unknown producer stream: ${streamId}`);
    }
    await this.notify("stream.end", { stream_id: streamId, reason, chunk_count: producer.ledger.chunksProduced });
    this.producerStreams.delete(streamId);
  }

  producerCredits(streamId: string): { chunks: number; bytes: number } | undefined {
    const producer = this.producerStreams.get(streamId);
    if (producer === undefined) return undefined;
    return { chunks: producer.ledger.chunksRemaining, bytes: producer.ledger.bytesRemaining };
  }

  private handleStreamMessage(msg: ArpMessageOut): boolean {
    const method = msg.method ?? "";
    if (!method.startsWith("stream.")) return false;
    const params = isRecord(msg.params) ? msg.params : {};
    const streamId = typeof params["stream_id"] === "string" ? params["stream_id"] : "";
    if (method === "stream.credit") {
      const producer = this.producerStreams.get(streamId);
      if (producer !== undefined) {
        const chunks = typeof params["chunk_credits"] === "number" ? params["chunk_credits"] : 0;
        const bytes = typeof params["byte_credits"] === "number" ? params["byte_credits"] : 0;
        producer.ledger.grant(chunks, bytes);
      }
      return true;
    }
    const stream = this.consumerStreams.get(streamId);
    if (method === "stream.chunk") {
      if (stream === undefined) return true;
      const data = params["data"] ?? null;
      const cost = canonicalBytes(data).length;
      const chunkSeq = typeof params["chunk_seq"] === "number" ? params["chunk_seq"] : -1;
      if (stream.ledger.chunksRemaining < 1 || cost > stream.ledger.bytesRemaining) {
        stream.error = agentErrorFromWire({
          code: "quota_exceeded",
          message: "stream chunk exceeds granted credits",
          retryable: false,
          details: { subcode: "credit_exceeded" },
        });
        void this.notify("stream.cancel", { stream_id: streamId, reason: "quota_exceeded" }).catch(() => undefined);
        this.rejectStreamWaiters(stream);
        return true;
      }
      if (chunkSeq !== stream.nextChunkSeq) {
        stream.error = new ProtocolError(`stream chunk_seq gap: expected ${stream.nextChunkSeq}, received ${chunkSeq}`, { subcode: "chunk_seq_gap" });
        void this.notify("stream.cancel", { stream_id: streamId, reason: "protocol_error" }).catch(() => undefined);
        this.rejectStreamWaiters(stream);
        return true;
      }
      // Debit without the producer guard (receiver accounting mirrors the grant).
      stream.ledger.debit(cost);
      stream.nextChunkSeq += 1;
      stream.queueCosts.push(cost);
      const waiter = stream.waiters.shift();
      if (waiter !== undefined) waiter.resolve({ done: false, value: data });
      else stream.queue.push(data);
      return true;
    }
    if (method === "stream.end") {
      if (stream !== undefined) {
        stream.done = true;
        const waiters = stream.waiters.splice(0);
        for (const waiter of waiters) waiter.resolve({ done: true, value: undefined });
      }
      return true;
    }
    if (method === "stream.cancel") {
      if (stream !== undefined) {
        const reason = typeof params["reason"] === "string" ? params["reason"] : "cancelled";
        stream.error =
          reason === "quota_exceeded"
            ? agentErrorFromWire({ code: "quota_exceeded", message: "stream cancelled by peer (quota_exceeded)", retryable: false, details: { subcode: "credit_exceeded" } })
            : reason === "protocol_error"
              ? new ProtocolError("stream cancelled by peer (protocol_error)", { subcode: "stream_cancelled" })
              : new CancelledError("stream cancelled by peer");
        this.rejectStreamWaiters(stream);
      }
      return true;
    }
    return true;
  }

  private rejectStreamWaiters(stream: ConsumerStream): void {
    const waiters = stream.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(stream.error ?? new ProtocolError("stream failed"));
  }

  // -------------------------------------------------------------- receive loop

  startReceiveLoop(): Promise<void> {
    if (this.receiveLoopPromise !== null) return this.receiveLoopPromise;
    this.receiveLoopPromise = this.runReceiveLoop();
    return this.receiveLoopPromise;
  }

  private async runReceiveLoop(): Promise<void> {
    try {
      for await (const raw of this.transport.messages()) {
        const msg = raw as ArpMessageOut;
        if (!isRecord(msg) || !isRecord(msg["meta"])) {
          this.setFatal(new ProtocolError("inbound message missing meta", { subcode: "missing_meta:meta" }));
          return;
        }
        const meta = msg.meta;
        const seq = meta.seq;
        if (!Number.isInteger(seq) || seq < 1) {
          this.setFatal(new ProtocolError("inbound message missing or invalid meta.seq", { subcode: "missing_meta:seq" }));
          return;
        }
        if (seq <= this.lastReceivedSeq) {
          continue; // duplicate: dropped without re-execution (03 §6.3.3)
        }
        if (seq > this.lastReceivedSeq + 1) {
          const err = new ProtocolError(
            `sequence gap: expected ${this.lastReceivedSeq + 1}, received ${seq}`,
            { subcode: "seq_gap" },
          );
          this.setFatal(err);
          if (typeof msg.method === "string" && msg.id !== undefined) {
            await this.respondError(msg, err).catch(() => undefined);
          }
          return;
        }
        this.lastReceivedSeq = seq;

        // Response to one of our requests.
        if (msg.method === undefined) {
          const id = typeof msg.id === "string" ? msg.id : "";
          const pending = this.pending.get(id);
          if (pending === undefined) {
            this.unmatchedResponses += 1;
            continue;
          }
          this.settlePending(pending);
          if (msg.error !== undefined) {
            pending.reject(agentErrorFromWire(msg.error.data));
          } else {
            pending.resolve(isRecord(msg.result) ? msg.result : {});
          }
          continue;
        }

        if (this.handleStreamMessage(msg)) continue;

        const isRequest = msg.id !== undefined;
        if (isRequest) {
          // Deadline check (03 §6.7.1): a fresh request past its deadline
          // is refused with deadline_exceeded and never dispatched.
          const deadline = typeof meta.deadline === "string" ? Date.parse(meta.deadline) : Number.NaN;
          if (Number.isFinite(deadline) && deadline < Date.now()) {
            await this.respondError(
              msg,
              new DeadlineExceededError("request deadline has passed", { retryable: true, subcode: "deadline_passed" }),
            ).catch(() => undefined);
            continue;
          }
          if (this.requestHandler === null) {
            await this.respondError(msg, agentErrorFromWire({ code: "unsupported", message: `no request handler for ${msg.method}`, retryable: false })).catch(() => undefined);
            continue;
          }
          const handler = this.requestHandler;
          void (async (): Promise<void> => {
            try {
              const result = await handler(msg);
              await this.respondOk(msg, result);
            } catch (err) {
              const wireErr =
                err instanceof AgentStoreError
                  ? err
                  : new AgentStoreError("internal", `handler for ${msg.method ?? "?"} failed`);
              await this.respondError(msg, wireErr).catch(() => undefined);
            }
          })();
          continue;
        }
        // Notification.
        if (this.notificationHandler !== null) {
          try {
            await this.notificationHandler(msg);
          } catch {
            // Notification handlers must not kill the receive loop (M2).
          }
        }
      }
    } catch (err) {
      if (this.fatalError === null) {
        this.setFatal(
          err instanceof ProtocolError
            ? err
            : new ProtocolError(`receive loop failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      return;
    }
    // EOF: reject anything still in flight.
    const err = new ProtocolError("transport closed");
    for (const pending of [...this.pending.values()]) {
      this.settlePending(pending);
      pending.reject(err);
    }
  }

  private setFatal(err: ProtocolError): void {
    if (this.fatalError !== null) return;
    this.fatalError = err;
    for (const pending of [...this.pending.values()]) {
      this.settlePending(pending);
      pending.reject(err);
    }
  }

  get fatal(): ProtocolError | null {
    return this.fatalError;
  }

  async close(): Promise<void> {
    await this.transport.close();
    if (this.receiveLoopPromise !== null) {
      await this.receiveLoopPromise.catch(() => undefined);
    }
  }
}

export interface ConnectOptions {
  sdk?: SdkInfo;
  capabilities?: string[];
  maxFrameBytes?: number;
  timeoutMs?: number;
}

export interface ArpClient {
  readonly session: ArpSession;
  readonly handshake: HandshakeInfo;
  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, opts?: RequestOptions): Promise<T>;
  notify(method: string, params: Record<string, unknown>, opts?: NotifyOptions): Promise<void>;
  openStream(method: string, params: Record<string, unknown>, opts?: RequestOptions & { initialCredits?: { chunks: number; bytes: number } }): Promise<AsyncIterable<unknown>>;
  close(): Promise<void>;
}

function defaultSdkInfo(sdk: SdkInfo | undefined): Required<Omit<SdkInfo, "runtime_version">> & { runtime_version?: string } {
  return {
    name: sdk?.name ?? "@agentstore/agent",
    version: sdk?.version ?? "0.0.0",
    language: sdk?.language ?? "typescript",
    runtime_version: sdk?.runtime_version ?? process.version,
  };
}

/** Shared handshake: agent-initiated initialize → await result → initialized. */
export async function performHandshake(session: ArpSession, opts: ConnectOptions): Promise<HandshakeInfo> {
  const result = await session.request<Record<string, unknown>>(
    "initialize",
    {
      supported_versions: ["arp/1"],
      sdk: defaultSdkInfo(opts.sdk),
      requested_capabilities: [...(opts.capabilities ?? [])],
    },
    { timeoutMs: opts.timeoutMs ?? 15000 },
  );
  const runContext = isRecord(result["run_context"]) ? result["run_context"] : {};
  const runId = typeof runContext["run_id"] === "string" ? runContext["run_id"] : "";
  const attempt = typeof runContext["attempt"] === "number" ? runContext["attempt"] : 1;
  if (runId !== "") session.bindRun(runId, attempt);
  const handshake: HandshakeInfo = {
    selectedVersion: typeof result["selected_version"] === "string" ? result["selected_version"] : "",
    grantedCapabilities: Array.isArray(result["granted_capabilities"])
      ? (result["granted_capabilities"] as string[])
      : [],
    limits: isRecord(result["limits"]) ? result["limits"] : {},
    runContext,
  };
  await session.notify("initialized", {});
  return handshake;
}

/**
 * Connect a Layer 0 client: wraps the transport in a session, performs the
 * initialize → initialized handshake, and returns typed helpers.
 */
export async function connect(transport: ByteTransport, opts: ConnectOptions = {}): Promise<ArpClient> {
  const lengthPrefixed = new LengthPrefixedTransport(transport, {
    ...(opts.maxFrameBytes !== undefined ? { maxFrameBytes: opts.maxFrameBytes } : {}),
  });
  const session = new ArpSession(lengthPrefixed);
  void session.startReceiveLoop();
  const handshake = await performHandshake(session, opts);
  return {
    session,
    handshake,
    request: (method, params, ropts) => session.request(method, params, ropts),
    notify: (method, params, nopts) => session.notify(method, params, nopts),
    openStream: (method, params, sopts) => session.openStream(method, params, sopts),
    close: () => session.close(),
  };
}
