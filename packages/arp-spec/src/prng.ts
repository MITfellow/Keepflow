import { createHash, createHmac } from "node:crypto";

/**
 * Deterministic PRNG/UUID per ADR-0016 (counter-mode HMAC-SHA256 lite).
 *
 * - One shared counter `seq` per instance, starting at 1, incremented once
 *   per draw in call order across ALL draw kinds (nextFloat, nextInt,
 *   nextInt64, nextUuid). A uuid draw consumes exactly one seq. This makes
 *   replay order (orchestration order) the only ordering that matters.
 *   Note: this shared-counter rule is ADR-0016/task-pinned; it supersedes
 *   the disjoint-counter wording in 04 §3.3 for ctx.uuid().
 * - Float/int draws for seq:
 *     seed_material = utf8("arp-prng-v1") || utf8(runId) || uint64be(seq)
 *     block(i)      = HMAC-SHA256(key=seed_material,
 *                                 msg=utf8("block") || uint32be(i))
 *     uint64        = uint64be(first 8 bytes of block(0))
 *   (Only block(0) is ever needed: every draw consumes exactly 8 bytes.)
 * - nextFloat() = uint64 / 2^64, a double in [0, 1).
 * - nextInt(n)  = uint64 mod n (modulo bias accepted per ADR-0016).
 *   Number form requires integer 1 <= n <= 2^53 and returns a number;
 *   bigint form requires 1n <= n <= 2^64 and returns a bigint.
 * - nextUuid() for seq:
 *     bytes = sha256(utf8("arp-uuid-v1") || utf8(runId) || uint64be(seq))
 *   first 16 bytes, version nibble 5, variant bits 10, lowercase UUID text.
 * - Validation failures throw BEFORE consuming a seq, so a rejected call
 *   does not perturb the stream.
 */

const MAX_UINT64_SEQ: bigint = (1n << 64n) - 1n;
const MAX_NUMBER_INT_EXCLUSIVE: number = 2 ** 53;
const MAX_BIGINT_INT_EXCLUSIVE: bigint = 1n << 64n;
const TWO_POW_64: number = 2 ** 64;

function uint64be(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value, 0);
  return bytes;
}

function uint32be(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value, 0);
  return bytes;
}

/** Deterministic random source for one run. All draws share one seq counter. */
export interface DetRandom {
  /** Double in [0, 1): uint64be(block0[0..8]) / 2^64 for the next seq. */
  nextFloat(): number;
  /** Integer in [0, maxExclusive). Number input (<= 2^53) returns a number. */
  nextInt(maxExclusive: number): number;
  /** Integer in [0, maxExclusive). Bigint input (<= 2^64) returns a bigint. */
  nextInt(maxExclusive: bigint): bigint;
  /** Raw uint64be(block0[0..8]) draw for the next seq. */
  nextInt64(): bigint;
  /** Deterministic UUIDv5-shaped string for the next seq. */
  nextUuid(): string;
}

/**
 * Create the deterministic random source for `runId`.
 * `runId` is used as its UTF-8 bytes verbatim (no hex decode), per ADR-0016.
 */
export function createDetRandom(runId: string): DetRandom {
  if (typeof runId !== "string" || runId.length === 0) {
    throw new TypeError("createDetRandom: runId must be a non-empty string");
  }

  const runIdBytes = Buffer.from(runId, "utf8");
  let seq = 0n;

  function takeSeq(): bigint {
    const next = seq + 1n;
    if (next > MAX_UINT64_SEQ) {
      throw new RangeError("createDetRandom: seq counter exhausted (2^64 draws)");
    }
    seq = next;
    return seq;
  }

  function drawUint64(forSeq: bigint): bigint {
    const seedMaterial = Buffer.concat([
      Buffer.from("arp-prng-v1", "utf8"),
      runIdBytes,
      uint64be(forSeq),
    ]);
    const block0 = createHmac("sha256", seedMaterial)
      .update(Buffer.concat([Buffer.from("block", "utf8"), uint32be(0)]))
      .digest();
    return block0.readBigUInt64BE(0);
  }

  function nextFloatImpl(): number {
    const value = drawUint64(takeSeq());
    // Number(bigint) rounds to nearest double; dividing by 2^64 (a power of
    // two, exact) then yields the correctly rounded double, matching a
    // Python `int / 2**64` true division bit-for-bit.
    return Number(value) / TWO_POW_64;
  }

  function nextInt64Impl(): bigint {
    return drawUint64(takeSeq());
  }

  function nextIntImpl(maxExclusive: number): number;
  function nextIntImpl(maxExclusive: bigint): bigint;
  function nextIntImpl(maxExclusive: number | bigint): number | bigint {
    // Validate before consuming seq so failures do not perturb the stream.
    if (typeof maxExclusive === "number") {
      if (!Number.isInteger(maxExclusive)) {
        throw new RangeError(
          `nextInt: maxExclusive must be an integer, got ${String(maxExclusive)}`,
        );
      }
      if (maxExclusive < 1 || maxExclusive > MAX_NUMBER_INT_EXCLUSIVE) {
        throw new RangeError(
          `nextInt: maxExclusive (number) must satisfy 1 <= n <= 2^53, got ${String(maxExclusive)}`,
        );
      }
      const value = drawUint64(takeSeq());
      return Number(value % BigInt(maxExclusive));
    }
    if (typeof maxExclusive === "bigint") {
      if (maxExclusive < 1n || maxExclusive > MAX_BIGINT_INT_EXCLUSIVE) {
        throw new RangeError(
          `nextInt: maxExclusive (bigint) must satisfy 1n <= n <= 2^64, got ${maxExclusive.toString()}n`,
        );
      }
      const value = drawUint64(takeSeq());
      return value % maxExclusive;
    }
    throw new TypeError(
      `nextInt: maxExclusive must be a number or bigint, got ${typeof maxExclusive}`,
    );
  }

  function nextUuidImpl(): string {
    const forSeq = takeSeq();
    const digest = createHash("sha256")
      .update(
        Buffer.concat([
          Buffer.from("arp-uuid-v1", "utf8"),
          runIdBytes,
          uint64be(forSeq),
        ]),
      )
      .digest();
    const bytes = Buffer.from(digest.subarray(0, 16));
    bytes[6] = (bytes[6] ?? 0) & 0x0f;
    bytes[6] = (bytes[6] ?? 0) | 0x50;
    bytes[8] = (bytes[8] ?? 0) & 0x3f;
    bytes[8] = (bytes[8] ?? 0) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  return {
    nextFloat: nextFloatImpl,
    nextInt: nextIntImpl,
    nextInt64: nextInt64Impl,
    nextUuid: nextUuidImpl,
  };
}
