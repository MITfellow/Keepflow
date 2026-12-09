/**
 * Layer 0 transport (03 §6.2.1): 4-byte unsigned big-endian length-prefixed
 * framing over a byte stream, plus stream-credit accounting helpers.
 *
 * Framing semantics mirror the arp-spec simulator (own implementation here;
 * the simulator is never imported by SDK source):
 * - zero-length frames are rejected;
 * - a length prefix over the bound throws before the claimed body is read;
 * - partial reads (split inside prefix or body) and coalesced frames are
 *   tolerated; after any framing error the decoder is dead.
 */
import { canonicalize } from "@agentstore/arp-spec/canonical";
import { ProtocolError, QuotaExceededError } from "./errors.js";

export const DEFAULT_MAX_FRAME_BYTES = 1048576;

export class FrameTooLargeError extends ProtocolError {
  constructor(message: string) {
    super(message, { subcode: "frame_too_large" });
    this.name = "FrameTooLargeError";
  }
}

export class InvalidFrameError extends ProtocolError {
  constructor(message: string) {
    super(message, { subcode: "invalid_frame" });
    this.name = "InvalidFrameError";
  }
}

export class TruncatedFrameError extends ProtocolError {
  constructor(message: string) {
    super(message, { subcode: "truncated_frame" });
    this.name = "TruncatedFrameError";
  }
}

/** Encode one value as a framed buffer (canonical JSON body). */
export function encodeFrame(value: unknown, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): Uint8Array {
  const body = Buffer.from(canonicalize(value), "utf8");
  return encodeFrameBody(body, maxFrameBytes);
}

/** Encode raw body bytes; zero-length and oversize bodies are rejected. */
export function encodeFrameBody(body: Uint8Array, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): Uint8Array {
  if (body.length === 0) {
    throw new InvalidFrameError("zero-length frame rejected");
  }
  if (body.length > maxFrameBytes) {
    throw new FrameTooLargeError(
      `frame body ${body.length} bytes exceeds max_frame_bytes ${maxFrameBytes}`,
    );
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
 * Chunked-stream frame decoder. push() returns every complete JSON value
 * now available; finish() throws TruncatedFrameError if a partial frame
 * remains. After any error the decoder is dead and refuses further input.
 */
export class FrameDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private dead = false;
  readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 1) {
      throw new RangeError(`FrameDecoder: maxFrameBytes must be a positive integer, got ${String(maxFrameBytes)}`);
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
    if (this.dead) {
      throw new InvalidFrameError("frame decoder is dead after a prior framing error");
    }
    try {
      const merged = new Uint8Array(this.buffer.length + chunk.length);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.length);
      this.buffer = merged;
      const out: unknown[] = [];
      for (;;) {
        if (this.buffer.length < 4) break;
        const length =
          ((this.buffer[0] ?? 0) << 24) |
          ((this.buffer[1] ?? 0) << 16) |
          ((this.buffer[2] ?? 0) << 8) |
          (this.buffer[3] ?? 0);
        if (length === 0) {
          throw new InvalidFrameError("zero-length frame rejected");
        }
        const unsigned = length >>> 0;
        if (unsigned > this.maxFrameBytes) {
          // Do not read or allocate the claimed body (03 §6.2.1(4)).
          throw new FrameTooLargeError(
            `frame length ${unsigned} exceeds max_frame_bytes ${this.maxFrameBytes}`,
          );
        }
        if (this.buffer.length < 4 + unsigned) break;
        const body = this.buffer.subarray(4, 4 + unsigned);
        this.buffer = this.buffer.slice(4 + unsigned);
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(body);
        } catch {
          throw new InvalidFrameError("frame body is not valid UTF-8");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new InvalidFrameError("frame body is not valid JSON");
        }
        out.push(parsed);
      }
      return out;
    } catch (err) {
      this.dead = true;
      this.buffer = new Uint8Array(0);
      throw err;
    }
  }

  finish(): void {
    if (this.dead) {
      throw new InvalidFrameError("frame decoder is dead after a prior framing error");
    }
    if (this.buffer.length > 0) {
      this.dead = true;
      const pending = this.buffer.length;
      this.buffer = new Uint8Array(0);
      throw new TruncatedFrameError(`truncated stream: ${pending} byte(s) of an incomplete frame remain`);
    }
  }
}

/** Byte transport: readable chunk source + writable sink. */
export interface ByteTransport {
  readable: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
  writable: { write(data: Uint8Array): void | Promise<void> };
  close?(): void | Promise<void>;
}

function toAsyncIterator(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncIterator<Uint8Array> {
  if (Symbol.asyncIterator in Object(source)) {
    return (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  }
  const reader = (source as ReadableStream<Uint8Array>).getReader();
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      const { done, value } = await reader.read();
      if (done) return { done: true, value: undefined };
      return { done: false, value };
    },
    async return(): Promise<IteratorResult<Uint8Array>> {
      await reader.cancel().catch(() => undefined);
      return { done: true, value: undefined };
    },
  };
}

/**
 * Length-prefixed message transport over a byte transport. send() frames
 * one JSON message; messages() decodes every inbound frame. Credit
 * accounting lives in the session layer (client.ts); this layer only
 * guarantees framing integrity and sender-side frame-size bounds.
 */
export class LengthPrefixedTransport {
  private readonly source: ByteTransport;
  private readonly iterator: AsyncIterator<Uint8Array>;
  private readonly decoder: FrameDecoder;
  private closedFlag = false;
  private messagesStarted = false;

  constructor(source: ByteTransport, opts: { maxFrameBytes?: number } = {}) {
    this.source = source;
    this.iterator = toAsyncIterator(source.readable);
    this.decoder = new FrameDecoder(opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
  }

  get maxFrameBytes(): number {
    return this.decoder.maxFrameBytes;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  async send(message: unknown): Promise<void> {
    if (this.closedFlag) {
      throw new ProtocolError("transport is closed");
    }
    const frame = encodeFrame(message, this.decoder.maxFrameBytes);
    await this.source.writable.write(frame);
  }

  /** Single-consumer decoded message stream. Ends on EOF; throws on framing errors. */
  async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
    if (this.messagesStarted) {
      throw new ProtocolError("LengthPrefixedTransport.messages() is single-consumer");
    }
    this.messagesStarted = true;
    try {
      for (;;) {
        const { done, value } = await this.iterator.next();
        if (done) break;
        if (value.length === 0) continue;
        for (const decoded of this.decoder.push(value)) {
          yield decoded;
        }
        if (this.closedFlag && this.decoder.hasPartial === false) {
          // EOF after close with no partial frame: finish cleanly below.
        }
      }
      this.decoder.finish();
    } finally {
      this.closedFlag = true;
    }
  }

  /** Alias for the decoded message iterable. */
  messages(): AsyncIterable<unknown> {
    return this;
  }

  async close(): Promise<void> {
    if (this.closedFlag) return;
    this.closedFlag = true;
    // Close the byte source FIRST: an async-generator return() waits for
    // the generator's currently suspended read, which only the source
    // close can settle (in-memory channels, pipes). Reversing this order
    // deadlocks.
    await this.source.close?.();
    try {
      await this.iterator.return?.();
    } catch {
      // Best-effort teardown; the peer observes EOF via its own close.
    }
  }
}

/** Wrap raw readable/writable halves as a byte transport. */
export function transportFromStreams(
  readable: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  writable: { write(data: Uint8Array): void | Promise<void> },
): ByteTransport {
  return { readable, writable };
}

/**
 * Stdio factory: agent process stdin/stdout byte halves (raw mode is the
 * caller's responsibility; pipes/sockets need no raw mode). stdout is the
 * framing channel — agent code must never log to it.
 */
export function stdioTransport(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): ByteTransport {
  const readable: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
      for await (const chunk of input as AsyncIterable<unknown>) {
        yield chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk as Buffer);
      }
    },
  };
  return {
    readable,
    writable: {
      write(data: Uint8Array): Promise<void> {
        return new Promise<void>((resolve, reject) => {
          output.write(data, (err) => {
            if (err !== undefined && err !== null) reject(err);
            else resolve();
          });
        });
      },
    },
  };
}

interface Channel {
  queue: Uint8Array[];
  waiters: Array<(chunk: Uint8Array | null) => void>;
  closed: boolean;
}

function channelPush(channel: Channel, chunk: Uint8Array): void {
  if (channel.closed) return;
  channel.queue.push(chunk);
  const waiter = channel.waiters.shift();
  if (waiter !== undefined) waiter(channel.queue.shift() ?? null);
}

function channelClose(channel: Channel): void {
  channel.closed = true;
  const waiters = channel.waiters.splice(0);
  for (const waiter of waiters) waiter(null);
}

function channelNext(channel: Channel): Promise<Uint8Array | null> {
  const head = channel.queue.shift();
  if (head !== undefined) return Promise.resolve(head);
  if (channel.closed) return Promise.resolve(null);
  return new Promise<Uint8Array | null>((resolve) => {
    channel.waiters.push(resolve);
  });
}

function endpoint(inbound: Channel, outbound: Channel): ByteTransport {
  return {
    readable: {
      async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
        for (;;) {
          const chunk = await channelNext(inbound);
          if (chunk === null) return;
          yield chunk;
        }
      },
    },
    writable: {
      write(data: Uint8Array): void {
        channelPush(outbound, Uint8Array.from(data));
      },
    },
    close(): void {
      channelClose(outbound);
      channelClose(inbound);
    },
  };
}

/** Connected in-memory pair for tests and host-in-process embedding. */
export function createInMemoryPair(): [ByteTransport, ByteTransport] {
  const aToB: Channel = { queue: [], waiters: [], closed: false };
  const bToA: Channel = { queue: [], waiters: [], closed: false };
  return [endpoint(bToA, aToB), endpoint(aToB, bToA)];
}

/**
 * Producer-side credit ledger: tracks granted chunk/byte credits for one
 * outbound stream. sendChunkCost() MUST be consulted before sending — an
 * over-credit send throws QuotaExceededError client-side without writing.
 */
export class CreditLedger {
  private chunks: number;
  private bytes: number;
  private produced = 0;

  constructor(initial: { chunks: number; bytes: number }) {
    this.chunks = initial.chunks;
    this.bytes = initial.bytes;
  }

  get chunksRemaining(): number {
    return this.chunks;
  }

  get bytesRemaining(): number {
    return this.bytes;
  }

  get chunksProduced(): number {
    return this.produced;
  }

  grant(chunkCredits: number, byteCredits: number): void {
    if (!Number.isInteger(chunkCredits) || chunkCredits < 0 || !Number.isInteger(byteCredits) || byteCredits < 0) {
      throw new ProtocolError("stream.credit amounts must be non-negative integers");
    }
    this.chunks += chunkCredits;
    this.bytes += byteCredits;
  }

  /** Debit one chunk; throws quota_exceeded (client-side) if credits are insufficient. */
  debit(byteCost: number): void {
    if (this.chunks < 1 || byteCost > this.bytes) {
      throw new QuotaExceededError("stream chunk would exceed granted credits", {
        subcode: "credit_exceeded",
        details: { chunks_remaining: this.chunks, bytes_remaining: this.bytes, byte_cost: byteCost },
      });
    }
    this.chunks -= 1;
    this.bytes -= byteCost;
    this.produced += 1;
  }
}
