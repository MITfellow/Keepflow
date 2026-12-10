/**
 * Structural tests for the QR encoder. Payload decoding is not asserted
 * here (no camera/decoder in this environment); instead the function
 * patterns, timing, dark module, and format information are checked
 * against values recomputed independently from the QR specification.
 * Format bits are recomputed with the classic Nayuki-style BCH loop,
 * while the implementation divides by the generator polynomial — the
 * two formulations agreeing catches placement and value bugs.
 */

import { describe, expect, it } from "vitest";
import { encodeQr, qrSvgPath, QrTooLongError } from "./qr";

/** Independent BCH format-bits recomputation (spec polynomial 0x537). */
function expectedFormatBits(mask: number): number {
  // ECC level M indicator bits are 00, so data bits are the mask itself.
  let remainder = mask;
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  return ((mask << 10) | remainder) ^ 0x5412;
}

/** Extract the 15 format bits from the first placement copy. */
function extractFormatBits(modules: boolean[][]): number {
  let bits = 0;
  const at = (row: number, col: number): number => (modules[row]?.[col] ? 1 : 0);
  for (let i = 0; i <= 5; i += 1) bits |= at(i, 8) << i;
  bits |= at(7, 8) << 6;
  bits |= at(8, 8) << 7;
  bits |= at(8, 7) << 8;
  for (let i = 9; i < 15; i += 1) bits |= at(8, 14 - i) << i;
  return bits;
}

/** Extract the 15 format bits from the second placement copy. */
function extractFormatBitsSecondCopy(modules: boolean[][]): number {
  const size = modules.length;
  let bits = 0;
  const at = (row: number, col: number): number => (modules[row]?.[col] ? 1 : 0);
  for (let i = 0; i < 8; i += 1) bits |= at(8, size - 1 - i) << i;
  for (let i = 8; i < 15; i += 1) bits |= at(size - 15 + i, 8) << i;
  return bits;
}

function expectFinderPattern(modules: boolean[][], topLeftX: number, topLeftY: number): void {
  const centerX = topLeftX + 3;
  const centerY = topLeftY + 3;
  for (let dy = -3; dy <= 3; dy += 1) {
    for (let dx = -3; dx <= 3; dx += 1) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      const expectedDark = distance !== 2;
      expect(modules[centerY + dy]?.[centerX + dx]).toBe(expectedDark);
    }
  }
}

describe("encodeQr", () => {
  it("throws QrTooLongError beyond version 12 ECC M byte capacity", () => {
    // Version 12-M byte capacity is 287 bytes; 300 ASCII bytes must throw.
    expect(() => encodeQr("a".repeat(300))).toThrow(QrTooLongError);
    expect(() => encodeQr("x".repeat(1000))).toThrow(QrTooLongError);
  });

  it("sizes the matrix as 4 * version + 17", () => {
    const small = encodeQr("HELLO");
    expect(small.size).toBe(21); // Version 1.
    expect((small.size - 17) / 4).toBe(1);
    const medium = encodeQr("a".repeat(20)); // Past v1-M capacity (14).
    expect(medium.size).toBe(25); // Version 2.
    const large = encodeQr("a".repeat(200)); // Past v9-M capacity (180).
    expect(large.size).toBe(57); // Version 10.
    for (const encoding of [small, medium, large]) {
      expect(encoding.modules).toHaveLength(encoding.size);
      for (const row of encoding.modules) expect(row).toHaveLength(encoding.size);
    }
  });

  it("draws finder patterns at the three corners", () => {
    const { modules, size } = encodeQr(
      "otpauth://totp/AgentStore:user@example.com?secret=JBSWY3DPEHPK3PXP",
    );
    expectFinderPattern(modules, 0, 0);
    expectFinderPattern(modules, size - 7, 0);
    expectFinderPattern(modules, 0, size - 7);
  });

  it("alternates timing patterns between the finders", () => {
    const { modules, size } = encodeQr("timing-check-payload");
    for (let i = 8; i < size - 8; i += 1) {
      const expectedDark = i % 2 === 0;
      expect(modules[6]?.[i]).toBe(expectedDark);
      expect(modules[i]?.[6]).toBe(expectedDark);
    }
    // Timing modules on the finder edges: (6, 0) and (0, 6) are dark.
    expect(modules[0]?.[6]).toBe(true);
    expect(modules[6]?.[0]).toBe(true);
  });

  it("places format bits matching an independently recomputed BCH value", () => {
    for (const payload of ["A", "HELLO WORLD", "a".repeat(50), "a".repeat(200)]) {
      const { modules } = encodeQr(payload);
      const firstCopy = extractFormatBits(modules);
      const secondCopy = extractFormatBitsSecondCopy(modules);
      expect(secondCopy).toBe(firstCopy);
      const unmasked = firstCopy ^ 0x5412;
      const dataBits = unmasked >>> 10;
      // ECC M indicator bits (00) sit above the 3-bit mask.
      expect(dataBits >>> 3).toBe(0);
      const mask = dataBits & 0b111;
      expect(firstCopy).toBe(expectedFormatBits(mask));
    }
  });

  it("always sets the dark module", () => {
    for (const payload of ["A", "a".repeat(30), "a".repeat(200)]) {
      const { modules, size } = encodeQr(payload);
      // Row = 4 * version + 9 = size - 8, column = 8.
      expect(modules[size - 8]?.[8]).toBe(true);
    }
  });

  it("draws an alignment pattern centred at (18, 18) in version 2", () => {
    const { modules } = encodeQr("a".repeat(20)); // Version 2.
    const expected: boolean[][] = [
      [true, true, true, true, true],
      [true, false, false, false, true],
      [true, false, true, false, true],
      [true, false, false, false, true],
      [true, true, true, true, true],
    ];
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        expect(modules[18 + dy]?.[18 + dx]).toBe(expected[dy + 2]?.[dx + 2]);
      }
    }
  });

  it("includes version information blocks for version 7 and above", () => {
    const { modules, size } = encodeQr("a".repeat(130)); // Version 8.
    const versionFromSize = (size - 17) / 4;
    expect(versionFromSize).toBeGreaterThanOrEqual(7);
    // The two 6x3 version blocks are transposes of each other.
    for (let row = 0; row < 6; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        expect(modules[row]?.[size - 11 + col]).toBe(modules[size - 11 + col]?.[row]);
      }
    }
  });

  it("is deterministic for the same input", () => {
    const first = encodeQr("otpauth://totp/Example:alice?secret=ABC");
    const second = encodeQr("otpauth://totp/Example:alice?secret=ABC");
    expect(second.modules).toEqual(first.modules);
    expect(second.size).toBe(first.size);
  });
});

/* ---- Independent codeword extraction (regression guard for RS/GF) ---- */

const ECC_M_TEST: Record<number, { ecPerBlock: number; numBlocks: number; total: number }> = {
  1: { ecPerBlock: 10, numBlocks: 1, total: 26 },
  2: { ecPerBlock: 16, numBlocks: 1, total: 44 },
  3: { ecPerBlock: 26, numBlocks: 1, total: 70 },
  5: { ecPerBlock: 24, numBlocks: 2, total: 134 },
  10: { ecPerBlock: 26, numBlocks: 5, total: 346 },
  12: { ecPerBlock: 22, numBlocks: 8, total: 466 },
};

const ALIGN_TEST: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  5: [6, 30],
  10: [6, 28, 50],
  12: [6, 32, 58],
};

function functionMapFor(version: number, size: number): boolean[][] {
  const flags = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const mark = (x: number, y: number): void => {
    if (x >= 0 && x < size && y >= 0 && y < size) {
      const row = flags[y];
      if (row) row[x] = true;
    }
  };
  for (let i = 0; i < size; i += 1) {
    mark(6, i);
    mark(i, 6);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) mark(cx + dx, cy + dy);
    }
  }
  const positions = ALIGN_TEST[version] ?? [];
  const count = positions.length;
  for (let i = 0; i < count; i += 1) {
    for (let j = 0; j < count; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === count - 1) || (i === count - 1 && j === 0)) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          mark((positions[j] ?? 6) + dx, (positions[i] ?? 6) + dy);
        }
      }
    }
  }
  for (let i = 0; i <= 5; i += 1) mark(8, i);
  mark(8, 7);
  mark(8, 8);
  mark(7, 8);
  for (let i = 9; i < 15; i += 1) mark(14 - i, 8);
  for (let i = 0; i < 8; i += 1) mark(size - 1 - i, 8);
  for (let i = 8; i < 15; i += 1) mark(8, size - 15 + i);
  mark(8, size - 8);
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      mark(size - 11 + (i % 3), Math.floor(i / 3));
      mark(Math.floor(i / 3), size - 11 + (i % 3));
    }
  }
  return flags;
}

function maskConditionTest(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return (row * col) % 2 + (row * col) % 3 === 0;
    case 6:
      return ((row * col) % 2 + (row * col) % 3) % 2 === 0;
    default:
      return ((row + col) % 2 + (row * col) % 3) % 2 === 0;
  }
}

/** Test-local GF(256): exp table by repeated doubling, log by inversion. */
function gfTablesTest(): { exp: number[]; log: number[] } {
  const exp = new Array<number>(512).fill(0);
  const log = new Array<number>(256).fill(0);
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    exp[i] = value;
    log[value] = i;
    value <<= 1;
    if (value >= 256) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) exp[i] = exp[i - 255] ?? 0;
  return { exp, log };
}

function rsRemainderTest(data: readonly number[], ecLength: number): number[] {
  const { exp, log } = gfTablesTest();
  const multiply = (a: number, b: number): number =>
    a === 0 || b === 0 ? 0 : (exp[(log[a] ?? 0) + (log[b] ?? 0)] ?? 0);
  let poly = [1];
  for (let i = 0; i < ecLength; i += 1) {
    const root = exp[i] ?? 0;
    const next = new Array<number>(poly.length + 1).fill(0);
    next[0] = poly[0] ?? 1;
    for (let j = 1; j < poly.length; j += 1) {
      next[j] = (poly[j] ?? 0) ^ multiply(poly[j - 1] ?? 0, root);
    }
    next[poly.length] = multiply(poly[poly.length - 1] ?? 0, root);
    poly = next;
  }
  const message = [...data, ...new Array<number>(ecLength).fill(0)];
  for (let i = 0; i < data.length; i += 1) {
    const coefficient = message[i] ?? 0;
    if (coefficient === 0) continue;
    for (let j = 0; j < poly.length; j += 1) {
      message[i + j] = (message[i + j] ?? 0) ^ multiply(poly[j] ?? 0, coefficient);
    }
  }
  return message.slice(data.length);
}

/**
 * Walk the data modules in placement order, unmask, and return the raw
 * codewords. Then deinterleave and verify each block's EC bytes against
 * a test-local Reed-Solomon recomputation, and decode the byte-mode
 * payload. Catches GF/RS and placement-order regressions that purely
 * structural checks (finders, timing, format) cannot see.
 */
function expectCodewordsIntact(payload: string): void {
  const { modules, size } = encodeQr(payload);
  const version = (size - 17) / 4;
  const info = ECC_M_TEST[version];
  if (!info) throw new Error(`no test table entry for version ${version}`);
  const formatBits = extractFormatBits(modules);
  const mask = ((formatBits ^ 0x5412) >>> 10) & 0b111;
  const flags = functionMapFor(version, size);
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const y = upward ? size - 1 - vert : vert;
        if (flags[y]?.[x]) continue;
        const dark = modules[y]?.[x] ?? false;
        bits.push(dark !== maskConditionTest(mask, y, x) ? 1 : 0);
      }
    }
  }
  const codewords: number[] = [];
  for (let i = 0; i + 8 <= info.total * 8; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] ?? 0);
    codewords.push(byte);
  }
  expect(codewords).toHaveLength(info.total);
  const dataTotal = info.total - info.ecPerBlock * info.numBlocks;
  const shortLength = Math.floor(dataTotal / info.numBlocks);
  const numLong = dataTotal % info.numBlocks;
  const numShort = info.numBlocks - numLong;
  const blockLengths = Array.from({ length: info.numBlocks }, (_, b) =>
    b < numShort ? shortLength : shortLength + 1,
  );
  const blockData: number[][] = Array.from({ length: info.numBlocks }, () => []);
  const blockEc: number[][] = Array.from({ length: info.numBlocks }, () => []);
  let cursor = 0;
  const maxData = shortLength + (numLong > 0 ? 1 : 0);
  for (let i = 0; i < maxData; i += 1) {
    for (let b = 0; b < info.numBlocks; b += 1) {
      if (i < (blockLengths[b] ?? 0)) {
        const target = blockData[b];
        if (target) target.push(codewords[cursor++] ?? 0);
      }
    }
  }
  for (let i = 0; i < info.ecPerBlock; i += 1) {
    for (let b = 0; b < info.numBlocks; b += 1) {
      const target = blockEc[b];
      if (target) target.push(codewords[cursor++] ?? 0);
    }
  }
  expect(cursor).toBe(info.total);
  for (let b = 0; b < info.numBlocks; b += 1) {
    expect(blockEc[b]).toEqual(rsRemainderTest(blockData[b] ?? [], info.ecPerBlock));
  }
  // Decode the byte-mode payload from the concatenated data blocks.
  const dataBits: number[] = [];
  for (const block of blockData) {
    for (const byte of block) {
      for (let i = 7; i >= 0; i -= 1) dataBits.push((byte >>> i) & 1);
    }
  }
  expect(dataBits.slice(0, 4)).toEqual([0, 1, 0, 0]); // Byte mode.
  const lengthBits = version <= 9 ? 8 : 16;
  let length = 0;
  for (let i = 0; i < lengthBits; i += 1) {
    length = (length << 1) | (dataBits[4 + i] ?? 0);
  }
  let decoded = "";
  for (let byteIndex = 0; byteIndex < length; byteIndex += 1) {
    let byte = 0;
    const start = 4 + lengthBits + byteIndex * 8;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (dataBits[start + j] ?? 0);
    decoded += String.fromCharCode(byte);
  }
  expect(decoded).toBe(payload);
}

describe("codeword integrity (independent extraction)", () => {
  it("round-trips payloads with valid Reed-Solomon blocks", () => {
    expectCodewordsIntact("HELLO WORLD"); // Version 1.
    expectCodewordsIntact("payload-5-xxxxx"); // Version 2 (remainder bits).
    expectCodewordsIntact("otpauth://totp/AgentStore:user@example.com?secret=JBSWY3DPEHPK3PXP"); // Version 3+
    expectCodewordsIntact("a".repeat(200)); // Version 10, multiple blocks.
    expectCodewordsIntact("x".repeat(287)); // Version 12 capacity.
  });
});

describe("qrSvgPath", () => {
  it("emits one square subpath per dark module, offset by the quiet zone", () => {
    const modules = [
      [true, false],
      [false, true],
    ];
    expect(qrSvgPath(modules, 2)).toBe("M2 2h1v1h-1ZM3 3h1v1h-1Z");
    expect(qrSvgPath(modules, 0)).toBe("M0 0h1v1h-1ZM1 1h1v1h-1Z");
  });

  it("keeps every coordinate inside the quiet-zone bounds", () => {
    const { modules, size } = encodeQr("quiet-zone-payload");
    const path = qrSvgPath(modules, 2);
    const starts = [...path.matchAll(/M(\d+) (\d+)/g)];
    expect(starts.length).toBeGreaterThan(0);
    for (const match of starts) {
      const x = Number(match[1]);
      const y = Number(match[2]);
      expect(x).toBeGreaterThanOrEqual(2);
      expect(y).toBeGreaterThanOrEqual(2);
      expect(x).toBeLessThan(size + 2);
      expect(y).toBeLessThan(size + 2);
    }
  });
});
