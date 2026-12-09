/**
 * Length-prefixed framing (03 §6.2.1): 4-byte unsigned big-endian length
 * prefix counting only the JSON body bytes. Bodies are canonical UTF-8
 * JSON (ADR-0016 via canonicalize). Zero-length frames are rejected.
 * A receiver reading a prefix over the bound MUST NOT read/allocate the
 * claimed body; the decoder throws FrameTooLargeError as soon as the
 * prefix is available. A desynchronized stream is dead: after any error
 * the decoder refuses further input.
 *
 * Default bound 1 MiB matches the illustrative §6.4.4 example; the
 * normative pre-negotiation default is OPEN-01 (unresolved, documented).
 */
import { canonicalize } from "../canonical.js";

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
  const body = Buffer.from(canonicalize(value), "utf8");
  return encodeFrameBytes(body, maxFrameBytes);
}

/** Encode raw body bytes (hostile/test construction). */
export function encodeFrameBytes(body: Uint8Array, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): Buffer {
  if (body.length === 0) {
    throw new InvalidFrameError("frame too large-or-empty: zero-length frame rejected");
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
 * Chunked-stream decoder tolerant of partial reads (split inside the
 * prefix or body) and coalesced frames. push() returns every complete
 * value now available. finish() throws TruncatedFrameError if a partial
 * frame remains.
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
          // Do not attempt to read or allocate the claimed body (§6.2.1(4)).
          throw new FrameTooLargeError(
            `frame length ${length} exceeds max_frame_bytes ${this.maxFrameBytes}`,
          );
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

/** Decode a complete buffer of coalesced frames; throws on truncation. */
export function decodeFrames(bytes: Uint8Array, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): unknown[] {
  const decoder = new FrameDecoder(maxFrameBytes);
  const out = decoder.push(bytes);
  decoder.finish();
  return out;
}

/** Decode exactly one frame from the front of `bytes`. */
export function decodeFrame(bytes: Uint8Array, maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES): unknown {
  const values = decodeFrames(bytes, maxFrameBytes);
  if (values.length !== 1) {
    throw new InvalidFrameError(`expected exactly one frame, decoded ${values.length}`);
  }
  return values[0];
}
