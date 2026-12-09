/**
 * ARP transports (03 §6.2.1 local profile) and the coordinator attach point.
 *
 * Framing semantics are ported from the M1 simulator: 4-byte unsigned
 * big-endian length prefix over one canonical UTF-8 JSON body. Oversize
 * prefixes are rejected before the claimed body is read/allocated; a
 * desynchronized stream is dead and refuses further input.
 *
 * Runtime-host M2 minimally ships: in-memory transport pair (tests) and a
 * stdio transport over caller-owned Node streams. Remote profiles
 * (SSE+POST / WebSocket, 03 §6.2.2) are post-M1-ADR work (R-16).
 */
import type { Readable, Writable } from "node:stream";

import { canonicalBytes } from "@agentstore/arp-spec/canonical";

import { deepClone, type ArpMessage } from "./ports.js";

export const DEFAULT_MAX_FRAME_BYTES = 1048576;

export class FrameError extends Error {
  readonly code: string;

  constructor(name: string, code: string, message: string) {
    super(message);
    this.name = name;
    this.code = code;
  }
}

export class FrameTooLargeError extends FrameError {
  constructor(message: string) {
    super("FrameTooLargeError", "invalid_argument", message);
  }
}

export class TruncatedFrameError extends FrameError {
  constructor(message: string) {
    super("TruncatedFrameError", "protocol_error", message);
  }
}

export class InvalidFrameError extends FrameError {
  constructor(message: string) {
    super("InvalidFrameError", "protocol_error", message);
  }
}

/** Encode one value as a framed buffer. Throws FrameTooLargeError over bound. */
export function encodeFrame(value: unknown, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): Buffer {
  return encodeFrameBytes(canonicalBytes(value), maxFrameBytes);
}

/** Encode raw body bytes (hostile/test construction). */
export function encodeFrameBytes(body: Uint8Array, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): Buffer {
  if (body.length === 0) {
    throw new InvalidFrameError("zero-length frame rejected");
  }
  if (body.length > maxFrameBytes) {
    throw new FrameTooLargeError(`frame body ${body.length} bytes exceeds max_frame_bytes ${maxFrameBytes}`);
  }
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(body.length, 0);
  return Buffer.concat([prefix, Buffer.from(body)]);
}

/** Length-prefix-only hostile header claiming `claimedBytes` (no body follows). */
export function oversizeHeader(claimedBytes: number): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(claimedBytes >>> 0, 0);
  return prefix;
}

/**
 * Chunked-stream decoder tolerant of partial reads (split inside the prefix
 * or body) and coalesced frames. After any error the decoder is dead.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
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
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      const out: unknown[] = [];
      for (;;) {
        if (this.buffer.length < 4) break;
        const length = this.buffer.readUInt32BE(0);
        if (length === 0) {
          throw new InvalidFrameError("zero-length frame rejected");
        }
        if (length > this.maxFrameBytes) {
          // Do not attempt to read or allocate the claimed body (03 §6.2.1(4)).
          throw new FrameTooLargeError(`frame length ${length} exceeds max_frame_bytes ${this.maxFrameBytes}`);
        }
        if (this.buffer.length < 4 + length) break;
        const body = this.buffer.subarray(4, 4 + length);
        this.buffer = Buffer.from(this.buffer.subarray(4 + length));
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(body);
        } catch {
          throw new InvalidFrameError("frame body is not valid UTF-8");
        }
        try {
          out.push(JSON.parse(text) as unknown);
        } catch {
          throw new InvalidFrameError("frame body is not valid JSON");
        }
      }
      return out;
    } catch (err) {
      this.dead = true;
      this.buffer = Buffer.alloc(0);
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
      this.buffer = Buffer.alloc(0);
      throw new TruncatedFrameError(`truncated stream: ${pending} byte(s) of an incomplete frame remain`);
    }
  }
}

export function decodeFrames(bytes: Uint8Array, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): unknown[] {
  const decoder = new FrameDecoder(maxFrameBytes);
  const out = decoder.push(bytes);
  decoder.finish();
  return out;
}

// ------------------------------------------------------------------ transports

export type MessageHandler = (msg: ArpMessage) => void | Promise<void>;

export interface MessageTransport {
  send(msg: ArpMessage): boolean;
  onMessage(handler: MessageHandler): void;
  close(): void;
  readonly closed: boolean;
}

/** In-memory transport end. Pairs are created with {@link InMemoryTransport.pair}. */
export class InMemoryTransport implements MessageTransport {
  private handler: MessageHandler | null = null;
  private peerEnd: InMemoryTransport | null = null;
  private isClosed = false;

  static pair(): [InMemoryTransport, InMemoryTransport] {
    const a = new InMemoryTransport();
    const b = new InMemoryTransport();
    a.peerEnd = b;
    b.peerEnd = a;
    return [a, b];
  }

  get closed(): boolean {
    return this.isClosed;
  }

  send(msg: ArpMessage): boolean {
    if (this.isClosed || this.peerEnd === null || this.peerEnd.isClosed) return false;
    const copy = deepClone(msg);
    void this.peerEnd.deliver(copy);
    return true;
  }

  onMessage(handler: MessageHandler): void {
    this.handler = handler;
  }

  close(): void {
    this.isClosed = true;
  }

  private async deliver(msg: ArpMessage): Promise<void> {
    if (this.handler === null || this.isClosed) return;
    await this.handler(msg);
  }
}

/**
 * Length-prefixed stdio transport over caller-owned streams (the sandbox
 * supervisor owns the streams; close() only detaches, it does not destroy
 * caller streams). Framing errors kill the decoder and surface via onError.
 */
export class StdioTransport implements MessageTransport {
  private readonly decoder: FrameDecoder;
  private handler: MessageHandler | null = null;
  private isClosed = false;
  private readonly onData: (chunk: Buffer) => void;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    opts: { maxFrameBytes?: number; onError?: (err: Error) => void } = {},
  ) {
    this.decoder = new FrameDecoder(opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
    const reportError = opts.onError ?? (() => undefined);
    this.onData = (chunk: Buffer): void => {
      if (this.isClosed) return;
      let values: unknown[];
      try {
        values = this.decoder.push(chunk);
      } catch (err) {
        reportError(err instanceof Error ? err : new Error(String(err)));
        this.close();
        return;
      }
      for (const value of values) {
        if (this.handler === null) continue;
        const msg = value as ArpMessage;
        // Handler failures surface through onError; the transport stays open
        // unless the coordinator closes the session itself.
        void Promise.resolve(this.handler(msg)).catch((err: unknown) => {
          reportError(err instanceof Error ? err : new Error(String(err)));
        });
      }
    };
    this.input.on("data", this.onData);
  }

  get closed(): boolean {
    return this.isClosed;
  }

  send(msg: ArpMessage): boolean {
    if (this.isClosed) return false;
    this.output.write(encodeFrame(msg, this.decoder.maxFrameBytes));
    return true;
  }

  onMessage(handler: MessageHandler): void {
    this.handler = handler;
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.input.off("data", this.onData);
  }
}

/**
 * Attach a coordinator to any MessageTransport: inbound messages go to
 * handleMessage, every outbound message is framed/sent by the transport.
 * Returns a detach function. Structural typing keeps transport.ts free of a
 * coordinator import cycle.
 */
export function attachCoordinator(
  transport: MessageTransport,
  coordinator: {
    handleMessage(msg: ArpMessage): Promise<ArpMessage[]>;
    readonly sessionClosed: boolean;
  },
): () => void {
  transport.onMessage(async (msg) => {
    const out = await coordinator.handleMessage(msg);
    for (const m of out) transport.send(m);
    if (coordinator.sessionClosed) transport.close();
  });
  return () => {
    transport.onMessage(() => undefined);
  };
}
