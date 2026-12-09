import { describe, expect, it } from "vitest";
import {
  CreditLedger,
  FrameDecoder,
  FrameTooLargeError,
  InvalidFrameError,
  LengthPrefixedTransport,
  TruncatedFrameError,
  createInMemoryPair,
  encodeFrame,
  encodeFrameBody,
  type ByteTransport,
} from "../src/transport.js";
import { QuotaExceededError } from "../src/errors.js";

function headerOnly(claimedLength: number): Uint8Array {
  const bytes = new Uint8Array(4);
  bytes[0] = (claimedLength >>> 24) & 0xff;
  bytes[1] = (claimedLength >>> 16) & 0xff;
  bytes[2] = (claimedLength >>> 8) & 0xff;
  bytes[3] = claimedLength & 0xff;
  return bytes;
}

describe("framing", () => {
  it("round-trips coalesced frames", () => {
    const decoder = new FrameDecoder(1024);
    const a = encodeFrame({ jsonrpc: "2.0", method: "ping" }, 1024);
    const b = encodeFrame({ jsonrpc: "2.0", method: "pong", params: { n: 2 } }, 1024);
    const joined = new Uint8Array(a.length + b.length);
    joined.set(a, 0);
    joined.set(b, a.length);
    expect(decoder.push(joined)).toEqual([
      { jsonrpc: "2.0", method: "ping" },
      { jsonrpc: "2.0", method: "pong", params: { n: 2 } },
    ]);
    decoder.finish();
  });

  it("tolerates split reads byte-by-byte (split inside prefix and body)", () => {
    const decoder = new FrameDecoder(1024);
    const frame = encodeFrame({ hello: "world", pad: "x".repeat(50) }, 1024);
    const out: unknown[] = [];
    for (const byte of frame) {
      out.push(...decoder.push(new Uint8Array([byte])));
    }
    expect(out).toEqual([{ hello: "world", pad: "x".repeat(50) }]);
    decoder.finish();
  });

  it("rejects an oversize header before reading the claimed body", () => {
    const decoder = new FrameDecoder(16);
    expect(() => decoder.push(headerOnly(17))).toThrow(FrameTooLargeError);
    expect(decoder.isDead).toBe(true);
  });

  it("rejects oversize bodies at encode time", () => {
    expect(() => encodeFrameBody(new Uint8Array(17), 16)).toThrow(FrameTooLargeError);
  });

  it("rejects zero-length frames", () => {
    const decoder = new FrameDecoder(1024);
    expect(() => decoder.push(headerOnly(0))).toThrow(InvalidFrameError);
    expect(() => encodeFrameBody(new Uint8Array(0), 1024)).toThrow(InvalidFrameError);
  });

  it("rejects truncated streams at finish", () => {
    const decoder = new FrameDecoder(1024);
    const frame = encodeFrame({ partial: true }, 1024);
    decoder.push(frame.subarray(0, 3));
    expect(decoder.hasPartial).toBe(true);
    expect(() => decoder.finish()).toThrow(TruncatedFrameError);
  });
});

describe("in-memory transport pair", () => {
  it("delivers framed messages both ways", async () => {
    const [a, b] = createInMemoryPair();
    const ta = new LengthPrefixedTransport(a);
    const tb = new LengthPrefixedTransport(b);
    const receivedB: unknown[] = [];
    const receivedA: unknown[] = [];
    const pumpB = (async (): Promise<void> => {
      for await (const msg of tb.messages()) receivedB.push(msg);
    })();
    const pumpA = (async (): Promise<void> => {
      for await (const msg of ta.messages()) receivedA.push(msg);
    })();
    await ta.send({ jsonrpc: "2.0", method: "ping", params: {} });
    await tb.send({ jsonrpc: "2.0", method: "pong", params: { ok: true } });
    // Give the pumps a turn, then close both ends for EOF.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await ta.close();
    await tb.close();
    await Promise.all([pumpA, pumpB]);
    expect(receivedB).toEqual([{ jsonrpc: "2.0", method: "ping", params: {} }]);
    expect(receivedA).toEqual([{ jsonrpc: "2.0", method: "pong", params: { ok: true } }]);
  });

  it("survives chunk-split writes through the pair", async () => {
    const [a, b] = createInMemoryPair();
    const splitting = (inner: ByteTransport): ByteTransport => ({
      readable: inner.readable,
      writable: {
        write(data: Uint8Array): void {
          for (let i = 0; i < data.length; i += 3) {
            void inner.writable.write(data.subarray(i, i + 3));
          }
        },
      },
      close: () => inner.close?.(),
    });
    const ta = new LengthPrefixedTransport(splitting(a));
    const tb = new LengthPrefixedTransport(b);
    const received: unknown[] = [];
    const pump = (async (): Promise<void> => {
      for await (const msg of tb.messages()) received.push(msg);
    })();
    await ta.send({ jsonrpc: "2.0", method: "chunked", params: { payload: "y".repeat(100) } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await ta.close();
    await tb.close();
    await pump;
    expect(received).toEqual([{ jsonrpc: "2.0", method: "chunked", params: { payload: "y".repeat(100) } }]);
  });
});

describe("CreditLedger", () => {
  it("debits within credits and throws quota_exceeded client-side beyond them", () => {
    const ledger = new CreditLedger({ chunks: 2, bytes: 10 });
    ledger.debit(4);
    ledger.debit(6);
    expect(ledger.chunksRemaining).toBe(0);
    expect(() => ledger.debit(1)).toThrow(QuotaExceededError);
    ledger.grant(1, 5);
    ledger.debit(5);
    expect(ledger.chunksProduced).toBe(3);
  });

  it("refuses a single chunk larger than the byte grant", () => {
    const ledger = new CreditLedger({ chunks: 5, bytes: 3 });
    expect(() => ledger.debit(4)).toThrow(QuotaExceededError);
    expect(ledger.chunksProduced).toBe(0);
  });
});
