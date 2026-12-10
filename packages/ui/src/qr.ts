/**
 * Dependency-free QR Code generator for short platform-auth payloads
 * (for example an `otpauth://` TOTP setup URI).
 *
 * Scope, deliberately narrow and complete within it:
 * - Byte mode (UTF-8), error-correction level M, versions 1-12 auto-fit.
 * - Reed-Solomon over GF(256) (primitive polynomial 0x11d, generator 2),
 *   codeword blocks interleaved per the QR specification table for M.
 * - Function patterns (finder, timing, alignment, dark module), format
 *   information (15-bit BCH, generator 0x537, mask 0x5412) and, for
 *   version >= 7, version information (18-bit BCH, generator 0x1f25).
 * - All 8 data masks evaluated with the four penalty rules from the QR
 *   specification (rule 3 uses the equivalent 11-module window form);
 *   the lowest-penalty mask wins.
 *
 * This is a text-to-modules encoder only: it does not render, fetch, or
 * validate payloads. Rendering helpers: `qrSvgPath` here (React-free)
 * and the `QrCode` component in `./QrCode`.
 */

export interface QrEncoding {
  size: number;
  /** Row-major modules: `modules[row][col]`, true = dark. */
  modules: boolean[][];
}

export class QrTooLongError extends Error {
  constructor(
    message = "QR payload is too long for version 12 (error-correction level M, byte mode).",
  ) {
    super(message);
    this.name = "QrTooLongError";
  }
}

/* ---- Specification tables for ECC level M, versions 1-12 ---- */

interface EcBlockInfo {
  /** Error-correction codewords per block. */
  ecPerBlock: number;
  /** Number of EC blocks (short group first, then long group). */
  numBlocks: number;
  /** Total codewords (data + EC) in the version. */
  totalCodewords: number;
}

const ECC_M: readonly EcBlockInfo[] = [
  { ecPerBlock: 0, numBlocks: 0, totalCodewords: 0 },
  { ecPerBlock: 10, numBlocks: 1, totalCodewords: 26 },
  { ecPerBlock: 16, numBlocks: 1, totalCodewords: 44 },
  { ecPerBlock: 26, numBlocks: 1, totalCodewords: 70 },
  { ecPerBlock: 18, numBlocks: 2, totalCodewords: 100 },
  { ecPerBlock: 24, numBlocks: 2, totalCodewords: 134 },
  { ecPerBlock: 16, numBlocks: 4, totalCodewords: 172 },
  { ecPerBlock: 18, numBlocks: 4, totalCodewords: 196 },
  { ecPerBlock: 22, numBlocks: 4, totalCodewords: 242 },
  { ecPerBlock: 22, numBlocks: 5, totalCodewords: 292 },
  { ecPerBlock: 26, numBlocks: 5, totalCodewords: 346 },
  { ecPerBlock: 30, numBlocks: 5, totalCodewords: 404 },
  { ecPerBlock: 22, numBlocks: 8, totalCodewords: 466 },
];

const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
];

const MAX_VERSION = 12;
const MIN_VERSION = 1;

/* ---- GF(256) arithmetic (exp/log tables, built once at module init) ---- */

const GF_EXP = new Array<number>(512).fill(0);
const GF_LOG = new Array<number>(256).fill(0);

GF_EXP[0] = 1;
for (let i = 1; i < 255; i += 1) {
  let value = (GF_EXP[i - 1] ?? 1) << 1;
  if (value >= 256) value ^= 0x11d;
  GF_EXP[i] = value;
  GF_LOG[value] = i;
}
for (let i = 255; i < GF_EXP.length; i += 1) {
  GF_EXP[i] = GF_EXP[i - 255] ?? 0;
}
GF_LOG[1] = 0;

function gfMultiply(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

/* ---- UTF-8 bytes (no TextEncoder dependency) ---- */

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return bytes;
}

/* ---- Data codewords: mode + length + bytes, terminator, padding ---- */

function dataCodewordCount(version: number): number {
  const info = ECC_M[version] ?? ECC_M[MAX_VERSION];
  if (!info) throw new QrTooLongError();
  return info.totalCodewords - info.ecPerBlock * info.numBlocks;
}

function buildDataCodewords(bytes: readonly number[], version: number): number[] {
  const capacityBits = dataCodewordCount(version) * 8;
  const bits: number[] = [];
  const pushBits = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode.
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) pushBits(byte, 8);
  // Terminator (up to 4 zero bits), then align to a byte boundary.
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] ?? 0);
    codewords.push(byte);
  }
  // Alternate pad bytes 0xec, 0x11 up to capacity.
  const pads = [0xec, 0x11];
  for (let padIndex = 0; codewords.length < capacityBits / 8; padIndex += 1) {
    codewords.push(pads[padIndex % 2] ?? 0xec);
  }
  return codewords;
}

/* ---- Reed-Solomon over GF(256) ---- */

function rsGeneratorPolynomial(ecLength: number): number[] {
  // g(x) = product_{i=0}^{ecLength-1} (x - alpha^i), coefficients high-to-low.
  // In characteristic 2, subtraction is addition.
  let poly = [1];
  for (let i = 0; i < ecLength; i += 1) {
    const root = GF_EXP[i] ?? 0;
    const next = new Array<number>(poly.length + 1).fill(0);
    next[0] = poly[0] ?? 1;
    for (let j = 1; j < poly.length; j += 1) {
      next[j] = (poly[j] ?? 0) ^ gfMultiply(poly[j - 1] ?? 0, root);
    }
    next[poly.length] = gfMultiply(poly[poly.length - 1] ?? 0, root);
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(
  data: readonly number[],
  generator: readonly number[],
  ecLength: number,
): number[] {
  const message = [...data, ...new Array<number>(ecLength).fill(0)];
  for (let i = 0; i < data.length; i += 1) {
    const coefficient = message[i] ?? 0;
    if (coefficient === 0) continue;
    for (let j = 0; j < generator.length; j += 1) {
      message[i + j] =
        (message[i + j] ?? 0) ^ gfMultiply(generator[j] ?? 0, coefficient);
    }
  }
  return message.slice(data.length);
}

function interleaveBlocks(dataCodewords: readonly number[], version: number): number[] {
  const info = ECC_M[version];
  if (!info) throw new QrTooLongError();
  const { ecPerBlock, numBlocks } = info;
  const generator = rsGeneratorPolynomial(ecPerBlock);
  const shortLength = Math.floor(dataCodewords.length / numBlocks);
  const numLongBlocks = dataCodewords.length % numBlocks;
  const numShortBlocks = numBlocks - numLongBlocks;
  interface Block {
    data: number[];
    ec: number[];
  }
  const blocks: Block[] = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b += 1) {
    const length = b < numShortBlocks ? shortLength : shortLength + 1;
    const data = dataCodewords.slice(offset, offset + length);
    offset += length;
    blocks.push({ data, ec: rsComputeRemainder(data, generator, ecPerBlock) });
  }
  const result: number[] = [];
  const maxDataLength = shortLength + (numLongBlocks > 0 ? 1 : 0);
  for (let i = 0; i < maxDataLength; i += 1) {
    for (const block of blocks) {
      const value = block.data[i];
      if (value !== undefined) result.push(value);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of blocks) result.push(block.ec[i] ?? 0);
  }
  return result;
}

/* ---- BCH format / version information ---- */

function bchFormatBits(mask: number): number {
  // ECC level M indicator bits are 00, so the 5 data bits are the mask.
  const data = mask & 0b111;
  let remainder = data << 10;
  const generator = 0x537;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if (((remainder >>> bit) & 1) !== 0) remainder ^= generator << (bit - 10);
  }
  return ((data << 10) | remainder) ^ 0x5412;
}

function bchVersionBits(version: number): number {
  let remainder = version << 12;
  const generator = 0x1f25;
  for (let bit = 17; bit >= 12; bit -= 1) {
    if (((remainder >>> bit) & 1) !== 0) remainder ^= generator << (bit - 12);
  }
  return (version << 12) | remainder;
}

function getBit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

/* ---- Function patterns ---- */

type Grid = boolean[][];

function makeGrid(size: number, fill: boolean): Grid {
  return Array.from({ length: size }, () => new Array<boolean>(size).fill(fill));
}

function setFunctionModule(
  modules: Grid,
  isFunction: Grid,
  x: number,
  y: number,
  dark: boolean,
): void {
  const size = modules.length;
  if (x < 0 || x >= size || y < 0 || y >= size) return;
  const row = modules[y];
  const flags = isFunction[y];
  if (!row || !flags) return;
  row[x] = dark;
  flags[x] = true;
}

function drawFinderPattern(modules: Grid, isFunction: Grid, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, isFunction, cx + dx, cy + dy, distance !== 2 && distance !== 4);
    }
  }
}

function drawAlignmentPattern(modules: Grid, isFunction: Grid, cx: number, cy: number): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, isFunction, cx + dx, cy + dy, distance !== 1);
    }
  }
}

function drawFormatBits(modules: Grid, isFunction: Grid, mask: number): void {
  const size = modules.length;
  const bits = bchFormatBits(mask);
  for (let i = 0; i <= 5; i += 1) setFunctionModule(modules, isFunction, 8, i, getBit(bits, i));
  setFunctionModule(modules, isFunction, 8, 7, getBit(bits, 6));
  setFunctionModule(modules, isFunction, 8, 8, getBit(bits, 7));
  setFunctionModule(modules, isFunction, 7, 8, getBit(bits, 8));
  for (let i = 9; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 14 - i, 8, getBit(bits, i));
  }
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(modules, isFunction, size - 1 - i, 8, getBit(bits, i));
  }
  for (let i = 8; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 8, size - 15 + i, getBit(bits, i));
  }
  setFunctionModule(modules, isFunction, 8, size - 8, true); // Dark module.
}

function drawVersionBits(modules: Grid, isFunction: Grid, version: number): void {
  if (version < 7) return;
  const size = modules.length;
  const bits = bchVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = getBit(bits, i);
    setFunctionModule(modules, isFunction, size - 11 + (i % 3), Math.floor(i / 3), bit);
    setFunctionModule(modules, isFunction, Math.floor(i / 3), size - 11 + (i % 3), bit);
  }
}

function buildBaseGrid(version: number): { modules: Grid; isFunction: Grid } {
  const size = 17 + 4 * version;
  const modules = makeGrid(size, false);
  const isFunction = makeGrid(size, false);
  // Timing patterns (drawn first; finders overwrite the ends).
  for (let i = 0; i < size; i += 1) {
    setFunctionModule(modules, isFunction, 6, i, i % 2 === 0);
    setFunctionModule(modules, isFunction, i, 6, i % 2 === 0);
  }
  drawFinderPattern(modules, isFunction, 3, 3);
  drawFinderPattern(modules, isFunction, size - 4, 3);
  drawFinderPattern(modules, isFunction, 3, size - 4);
  // Alignment patterns, skipping the three finder corners.
  const positions = ALIGNMENT_POSITIONS[version] ?? [];
  const count = positions.length;
  for (let i = 0; i < count; i += 1) {
    for (let j = 0; j < count; j += 1) {
      const skip =
        (i === 0 && j === 0) ||
        (i === 0 && j === count - 1) ||
        (i === count - 1 && j === 0);
      if (!skip) {
        drawAlignmentPattern(modules, isFunction, positions[j] ?? 6, positions[i] ?? 6);
      }
    }
  }
  // Reserve format modules (mask 0 placeholder; redrawn per candidate).
  drawFormatBits(modules, isFunction, 0);
  drawVersionBits(modules, isFunction, version);
  return { modules, isFunction };
}

/* ---- Data placement and masking ---- */

function placeDataModules(modules: Grid, isFunction: Grid, data: readonly number[]): void {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = data.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip the vertical timing column.
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        const row = modules[y];
        const flags = isFunction[y];
        if (!row || !flags || flags[x]) continue;
        if (bitIndex < totalBits) {
          row[x] = getBit(data[bitIndex >>> 3] ?? 0, 7 - (bitIndex & 7));
          bitIndex += 1;
        }
      }
    }
  }
}

function maskCondition(mask: number, row: number, col: number): boolean {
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

function applyMask(modules: Grid, isFunction: Grid, mask: number): void {
  const size = modules.length;
  for (let rowIndex = 0; rowIndex < size; rowIndex += 1) {
    const row = modules[rowIndex];
    const flags = isFunction[rowIndex];
    if (!row || !flags) continue;
    for (let col = 0; col < size; col += 1) {
      if (!flags[col] && maskCondition(mask, rowIndex, col)) {
        row[col] = !row[col];
      }
    }
  }
}

/* ---- Penalty scoring (specification rules 1-4) ---- */

function penaltyScore(modules: Grid): number {
  const size = modules.length;
  let score = 0;
  // Rule 1: runs of >= 5 same-colour modules in a row or column.
  const runPenalty = (line: readonly boolean[]): number => {
    let points = 0;
    let runLength = 1;
    for (let i = 1; i <= line.length; i += 1) {
      if (i < line.length && line[i] === line[i - 1]) {
        runLength += 1;
      } else {
        if (runLength >= 5) points += 3 + (runLength - 5);
        runLength = 1;
      }
    }
    return points;
  };
  for (let i = 0; i < size; i += 1) {
    score += runPenalty(modules[i] ?? []);
    score += runPenalty(modules.map((row) => row[i] ?? false));
  }
  // Rule 2: every 2x2 block of one colour.
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const value = modules[y]?.[x] ?? false;
      if (
        value === (modules[y]?.[x + 1] ?? false) &&
        value === (modules[y + 1]?.[x] ?? false) &&
        value === (modules[y + 1]?.[x + 1] ?? false)
      ) {
        score += 3;
      }
    }
  }
  // Rule 3: 1011101 with a 4-module light run on either side (11-module window).
  const patternA = [false, false, false, false, true, false, true, true, true, false, true];
  const patternB = [true, false, true, true, true, false, true, false, false, false, false];
  const matchesPattern = (window: readonly boolean[], pattern: readonly boolean[]): boolean =>
    window.every((value, index) => value === pattern[index]);
  const rule3Penalty = (line: readonly boolean[]): number => {
    let points = 0;
    for (let i = 0; i + 11 <= line.length; i += 1) {
      const window = line.slice(i, i + 11);
      if (matchesPattern(window, patternA) || matchesPattern(window, patternB)) points += 40;
    }
    return points;
  };
  for (let i = 0; i < size; i += 1) {
    score += rule3Penalty(modules[i] ?? []);
    score += rule3Penalty(modules.map((row) => row[i] ?? false));
  }
  // Rule 4: dark-module proportion vs 50%, in 5% steps.
  let darkCount = 0;
  for (const row of modules) {
    for (const cell of row) if (cell) darkCount += 1;
  }
  const total = size * size;
  if (total > 0) {
    const percent = (darkCount * 100) / total;
    const lower = Math.floor(percent / 5) * 5;
    const upper = Math.ceil(percent / 5) * 5;
    const steps = Math.min(Math.abs(lower - 50) / 5, Math.abs(upper - 50) / 5);
    score += steps * 10;
  }
  return score;
}

/* ---- Public encoders ---- */

/**
 * Encode `text` (UTF-8, byte mode, ECC level M) as a QR module matrix.
 * Auto-fits the smallest version in 1..12 and throws `QrTooLongError`
 * when the payload exceeds version 12 capacity at that level.
 */
export function encodeQr(text: string): QrEncoding {
  const bytes = utf8Bytes(text);
  let version = 0;
  for (let candidate = MIN_VERSION; candidate <= MAX_VERSION; candidate += 1) {
    const lengthBits = candidate <= 9 ? 8 : 16;
    const neededBits = 4 + lengthBits + bytes.length * 8;
    if (neededBits <= dataCodewordCount(candidate) * 8) {
      version = candidate;
      break;
    }
  }
  if (version === 0) throw new QrTooLongError();
  const finalCodewords = interleaveBlocks(buildDataCodewords(bytes, version), version);
  const { modules, isFunction } = buildBaseGrid(version);
  placeDataModules(modules, isFunction, finalCodewords);
  let best: Grid | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row) => [...row]);
    applyMask(candidate, isFunction, mask);
    drawFormatBits(candidate, isFunction, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  if (!best) throw new QrTooLongError();
  return { size: best.length, modules: best };
}

/**
 * SVG path data (`d` attribute) for the dark modules of a QR matrix,
 * as unit squares offset by `quietZone` modules on every side.
 * Pair with a viewBox of `size + 2 * quietZone` and a white background
 * rect so scanners see the required quiet zone.
 */
export function qrSvgPath(modules: readonly (readonly boolean[])[], quietZone = 2): string {
  const zone = Math.max(0, Math.floor(quietZone));
  const parts: string[] = [];
  for (let y = 0; y < modules.length; y += 1) {
    const row = modules[y] ?? [];
    for (let x = 0; x < row.length; x += 1) {
      if (row[x]) parts.push(`M${x + zone} ${y + zone}h1v1h-1Z`);
    }
  }
  return parts.join("");
}
