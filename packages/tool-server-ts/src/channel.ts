/**
 * Message channels for the native tool-server wire.
 *
 * A MessageChannel is a bidirectional, message-oriented request/response
 * transport: `send` one JSON-shaped message, consume inbound messages via
 * the single-consumer async iterable `messages()`. Correlation ids and
 * notification routing live in the server/client layers (server.ts /
 * client.ts), not here.
 *
 * Two implementations:
 * - InMemoryChannel: connected pair for tests / in-process embedding.
 * - StdioChannel: 4-byte big-endian length-prefixed JSON framing over byte
 *   streams, byte-layout compatible with the ARP framing (arp-spec /
 *   sdk-ts transport.ts). This is a small local re-implementation on
 *   purpose: bodies are plain JSON.stringify output, NOT canonicalized,
 *   so byte content differs from ARP canonical frames while framing
 *   semantics (zero-length rejected, oversize rejected before the body is
 *   read, partial/coalesced tolerated, dead after a framing error) match.
 */
import type { Readable, Writable } from "node:stream";

export interface MessageChannel {
  send(message: unknown): Promise<void> | void;
  /** Single-consumer inbound message stream. Ends when the peer closes. */
  messages(): AsyncIterable<unknown>;
  close(): Promise<void> | void;
}

/** Alias matching serveToolServer's parameter name in the spec. */
export type ToolTransport = MessageChannel;

// ---------------------------------------------------------------- InMemory

interface EndpointState {
  queue: unknown[];
  waiters: Array<(msg: unknown | null) => void>;
  closed: boolean;
}

function statePush(state: EndpointState, msg: unknown): void {
  if (state.closed) return;
  const waiter = state.waiters.shift();
  if (waiter !== undefined) waiter(msg);
  else state.queue.push(msg);
}

function stateClose(state: EndpointState): void {
  state.closed = true;
  const waiters = state.waiters.splice(0);
  for (const waiter of waiters) waiter(null);
}

function stateNext(state: EndpointState): Promise<unknown | null> {
  const head = state.queue.shift();
  if (head !== undefined) return Promise.resolve(head);
  if (state.closed) return Promise.resolve(null);
  return new Promise<unknown | null>((resolve) => {
    state.waiters.push(resolve);
  });
}

/**
 * One end of an in-memory pair. Messages are structured-cloned on send so
 * sender/receiver never share mutable references (wire-like semantics).
 */
export class InMemoryChannel implements MessageChannel {
  private readonly inbound: EndpointState;
  private readonly outbound: EndpointState;
  private closedFlag = false;
  private consumed = false;

  private constructor(inbound: EndpointState, outbound: EndpointState) {
    this.inbound = inbound;
    this.outbound = outbound;
  }

  static pair(): [InMemoryChannel, InMemoryChannel] {
    const aToB: EndpointState = { queue: [], waiters: [], closed: false };
    const bToA: EndpointState = { queue: [], waiters: [], closed: false };
    return [new InMemoryChannel(bToA, aToB), new InMemoryChannel(aToB, bToA)];
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  send(message: unknown): void {
    if (this.closedFlag) throw new Error("InMemoryChannel is closed");
    let copy: unknown = message;
    try {
      copy = structuredClone(message);
    } catch {
      // Non-cloneable payloads pass by reference; transports above this
      // layer only carry JSON-shaped values.
    }
    statePush(this.outbound, copy);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    if (this.consumed) throw new Error("InMemoryChannel.messages() is single-consumer");
    this.consumed = true;
    for (;;) {
      const msg = await stateNext(this.inbound);
      if (msg === null) return;
      yield msg;
    }
  }

  messages(): AsyncIterable<unknown> {
    return this;
  }

  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    stateClose(this.outbound);
    stateClose(this.inbound);
  }
}

/** Connected in-memory pair [clientEnd, serverEnd] for tests/embedding. */
export function createInMemoryChannelPair(): [InMemoryChannel, InMemoryChannel] {
  return InMemoryChannel.pair();
}

// ------------------------------------------------------------------ framing

export const DEFAULT_MAX_FRAME_BYTES = 1_048_576;

export class FrameError extends Error {
  readonly code: "frame_too_large" | "invalid_frame" | "truncated_frame";

  constructor(code: FrameError["code"], message: string) {
    super(message);
    this.name = "FrameError";
    this.code = code;
  }
}

/** Encode one value as a framed buffer (4-byte BE length + JSON body). */
export function encodeLengthPrefixedFrame(value: unknown, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): Uint8Array {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length === 0) throw new FrameError("invalid_frame", "zero-length frame rejected");
  if (body.length > maxFrameBytes) {
    throw new FrameError("frame_too_large", `frame body ${body.length} bytes exceeds max frame bytes ${maxFrameBytes}`);
  }
  const out = new Uint8Array(4 + body.length);
  out[0] = (body.length >>> 24) & 0xff;
  out[1] = (body.length >>> 16) & 0xff;
  out[2] = (body.length >>> 8) & 0xff;
  out[3] = body.length & 0xff;
  out.set(body, 4);
  return out;
}

/**
 * Chunked-stream decoder for the framing above. push() returns every
 * complete message now available; finish() throws on a partial remainder.
 * After any error the decoder is dead and refuses further input.
 */
export class LengthPrefixedDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private dead = false;
  readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 1) {
      throw new RangeError(`LengthPrefixedDecoder: maxFrameBytes must be a positive integer, got ${String(maxFrameBytes)}`);
    }
    this.maxFrameBytes = maxFrameBytes;
  }

  get hasPartial(): boolean {
    return this.buffer.length > 0;
  }

  get isDead(): boolean {
    return this.dead;
  }

  push(chunk: Uint8Array): unknown[] {
    if (this.dead) throw new FrameError("invalid_frame", "frame decoder is dead after a prior framing error");
    try {
      if (chunk.length > 0) {
        const merged = new Uint8Array(this.buffer.length + chunk.length);
        merged.set(this.buffer, 0);
        merged.set(chunk, this.buffer.length);
        this.buffer = merged;
      }
      const out: unknown[] = [];
      for (;;) {
        if (this.buffer.length < 4) break;
        const length = (((this.buffer[0] ?? 0) << 24) | ((this.buffer[1] ?? 0) << 16) | ((this.buffer[2] ?? 0) << 8) | (this.buffer[3] ?? 0)) >>> 0;
        if (length === 0) throw new FrameError("invalid_frame", "zero-length frame rejected");
        if (length > this.maxFrameBytes) {
          throw new FrameError("frame_too_large", `frame length ${length} exceeds max frame bytes ${this.maxFrameBytes}`);
        }
        if (this.buffer.length < 4 + length) break;
        const body = this.buffer.subarray(4, 4 + length);
        this.buffer = this.buffer.slice(4 + length);
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(body);
        } catch {
          throw new FrameError("invalid_frame", "frame body is not valid UTF-8");
        }
        try {
          out.push(JSON.parse(text) as unknown);
        } catch {
          throw new FrameError("invalid_frame", "frame body is not valid JSON");
        }
      }
      return out;
    } catch (err) {
      this.dead = true;
      this.buffer = new Uint8Array(0);
      throw err;
    }
  }

  finish(): void {
    if (this.dead) throw new FrameError("invalid_frame", "frame decoder is dead after a prior framing error");
    if (this.buffer.length > 0) {
      this.dead = true;
      const pending = this.buffer.length;
      this.buffer = new Uint8Array(0);
      throw new FrameError("truncated_frame", `truncated stream: ${pending} byte(s) of an incomplete frame remain`);
    }
  }
}

// -------------------------------------------------------------------- stdio

export interface StdioChannelOptions {
  input: Readable | AsyncIterable<Uint8Array>;
  output: Writable;
  maxFrameBytes?: number;
  /** End the output stream on close(). Default false (never end process.stdout implicitly). */
  endOutputOnClose?: boolean;
}

function writeAsync(output: Writable, data: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    output.write(data, (err) => {
      if (err !== undefined && err !== null) reject(err);
      else resolve();
    });
  });
}

function toUint8(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  return Uint8Array.from(chunk as ArrayLike<number>);
}

/**
 * Length-prefixed framed channel over byte streams. With no arguments the
 * streams default to process.stdin/process.stdout: stdout is then the
 * framing channel and the owning process must never log to it.
 */
export class StdioChannel implements MessageChannel {
  private readonly input: Readable | AsyncIterable<Uint8Array>;
  private readonly output: Writable;
  private readonly decoder: LengthPrefixedDecoder;
  private readonly endOutputOnClose: boolean;
  private iterator: AsyncIterator<Uint8Array> | null = null;
  private closedFlag = false;
  private consumed = false;

  constructor(opts: StdioChannelOptions = { input: process.stdin, output: process.stdout }) {
    this.input = opts.input;
    this.output = opts.output;
    this.decoder = new LengthPrefixedDecoder(opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
    this.endOutputOnClose = opts.endOutputOnClose ?? false;
  }

  /** Channel over this process's stdio (stdout is the framing channel). */
  static stdio(opts?: { maxFrameBytes?: number; endOutputOnClose?: boolean }): StdioChannel {
    return new StdioChannel({
      input: process.stdin,
      output: process.stdout,
      maxFrameBytes: opts?.maxFrameBytes,
      endOutputOnClose: opts?.endOutputOnClose ?? false,
    });
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  async send(message: unknown): Promise<void> {
    if (this.closedFlag) throw new FrameError("invalid_frame", "StdioChannel is closed");
    const frame = encodeLengthPrefixedFrame(message, this.decoder.maxFrameBytes);
    await writeAsync(this.output, frame);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    if (this.consumed) throw new FrameError("invalid_frame", "StdioChannel.messages() is single-consumer");
    this.consumed = true;
    const iterable = this.input as AsyncIterable<Uint8Array>;
    this.iterator = iterable[Symbol.asyncIterator]();
    try {
      for (;;) {
        const { done, value } = await this.iterator.next();
        if (done) break;
        if (value === undefined || value.length === 0) continue;
        for (const decoded of this.decoder.push(toUint8(value))) {
          yield decoded;
        }
      }
      this.decoder.finish();
    } finally {
      this.closedFlag = true;
      this.iterator = null;
    }
  }

  messages(): AsyncIterable<unknown> {
    return this;
  }

  async close(): Promise<void> {
    if (this.closedFlag) return;
    this.closedFlag = true;
    // Close the SOURCE first: an async-generator return() waits for the
    // read it is suspended on, and only ending/destroying the input
    // stream settles that read (the same trap sdk-ts transport.ts
    // documents). process.stdin is never destroyed implicitly; for it the
    // return() is raced against a bounded grace instead.
    const inputAny = this.input as { destroy?: () => void };
    if (this.input !== process.stdin && typeof inputAny.destroy === "function") {
      try {
        inputAny.destroy();
      } catch {
        // Best-effort teardown.
      }
    }
    if (this.iterator !== null) {
      const iterator = this.iterator;
      this.iterator = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            try {
              await iterator.return?.();
            } catch {
              // Best-effort teardown.
            }
          })(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 250);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (this.endOutputOnClose) {
      try {
        this.output.end();
      } catch {
        // Best-effort teardown.
      }
    }
  }
}
