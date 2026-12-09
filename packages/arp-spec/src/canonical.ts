import { createHash } from "node:crypto";

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) subset per ADR-0016.
 *
 * - Object keys sorted by UTF-16 code units, minimal separators.
 * - Strings minimally escaped: only `"` `\` and controls < U+0020 are
 *   escaped, using the short escapes (\b \f \n \r \t) where defined and
 *   \u00xx (lowercase hex) otherwise. No other escaping; no NFC.
 * - Numbers per ECMA-262 `Number::toString` (shortest round-trip), which
 *   is exactly the rendering RFC 8785 §3.2.3 mandates ("-0" -> "0",
 *   1e21 -> "1e+21", 1e-7 -> "1e-7"). JavaScript `String(n)` implements
 *   that algorithm natively, so no custom float formatter is needed.
 *   Known edge: integer-valued doubles beyond ±2^53 are rendered from
 *   their double value (per JCS), never from a decimal literal.
 * - Explicit `null` stays `null`; absent keys stay absent. `undefined`
 *   is NOT a JSON value and is rejected (no silent drop/normalization),
 *   as are non-finite numbers, BigInt, functions, symbols, class
 *   instances, Map/Set/Date and other non-plain objects, circular
 *   structures, and strings containing unpaired surrogates (which have
 *   no valid UTF-8 encoding on the wire; ADR-0016 forbids them).
 */

/** JSON values accepted by {@link canonicalize}, recursively. */
export type CanonicalJsonValue =
  | null
  | boolean
  | string
  | number
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

/** Short escapes defined by RFC 8785 for control characters. */
const SHORT_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x08, "\\b"],
  [0x09, "\\t"],
  [0x0a, "\\n"],
  [0x0c, "\\f"],
  [0x0d, "\\r"],
]);

function escapeString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Reject unpaired surrogates: they cannot be encoded as valid UTF-8.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new TypeError(
          "canonicalize: string contains an unpaired high surrogate (invalid UTF-8 on the wire)",
        );
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = i > 0 ? value.charCodeAt(i - 1) : -1;
      if (prev < 0xd800 || prev > 0xdbff) {
        throw new TypeError(
          "canonicalize: string contains an unpaired low surrogate (invalid UTF-8 on the wire)",
        );
      }
    }

    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code < 0x20) {
      const short = SHORT_ESCAPES.get(code);
      out += short ?? `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += value.charAt(i);
    }
  }
  return `${out}"`;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError(
      `canonicalize: non-finite number (${String(value)}) is not a JSON value`,
    );
  }
  // String(-0) is already "0" in ECMAScript; keep the explicit case so the
  // ADR-0016 "-0 -> 0" rule is visible at the call site.
  if (value === 0) {
    return "0";
  }
  return String(value);
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Compare strings by UTF-16 code units (RFC 8785 key order). */
function compareUtf16(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function describeNonPlain(value: object): string {
  const ctor: unknown = Object.getPrototypeOf(value)?.constructor;
  if (typeof ctor === "function" && typeof ctor.name === "string" && ctor.name !== "") {
    return ctor.name;
  }
  return "object";
}

function canonicalizeValue(value: unknown, ancestors: Set<object>): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return escapeString(value);
    case "number":
      return formatNumber(value);
    case "undefined":
      throw new TypeError(
        "canonicalize: undefined is not a JSON value (absent vs explicit null are distinct; omit the key or use null)",
      );
    case "bigint":
      throw new TypeError(
        "canonicalize: bigint is not a JSON value (convert to number or string explicitly)",
      );
    case "function":
    case "symbol":
      throw new TypeError(
        `canonicalize: ${typeof value} is not a JSON value`,
      );
    case "object": {
      if (ancestors.has(value)) {
        throw new TypeError("canonicalize: circular structure is not a JSON value");
      }
      ancestors.add(value);
      try {
        if (Array.isArray(value)) {
          // Reject non-index own enumerable properties instead of dropping them.
          for (const key of Object.keys(value)) {
            const index = Number(key);
            if (!Number.isInteger(index) || String(index) !== key || index < 0 || index >= value.length) {
              throw new TypeError(
                `canonicalize: array has a non-index property "${key}" that JSON cannot represent`,
              );
            }
          }
          const parts: string[] = [];
          for (let i = 0; i < value.length; i += 1) {
            // Holes read as undefined and are rejected by the recursive call.
            parts.push(canonicalizeValue(value[i], ancestors));
          }
          return `[${parts.join(",")}]`;
        }

        if (!isPlainObject(value)) {
          throw new TypeError(
            `canonicalize: non-plain object (${describeNonPlain(value)}) is not a JSON value; use a plain object, array, or primitive`,
          );
        }

        for (const sym of Object.getOwnPropertySymbols(value)) {
          const descriptor = Object.getOwnPropertyDescriptor(value, sym);
          if (descriptor?.enumerable === true) {
            throw new TypeError(
              "canonicalize: object has an enumerable symbol-keyed property that JSON cannot represent",
            );
          }
        }

        const keys = Object.keys(value).sort(compareUtf16);
        const parts: string[] = [];
        for (const key of keys) {
          const propertyValue: unknown = Reflect.get(value, key);
          parts.push(`${escapeString(key)}:${canonicalizeValue(propertyValue, ancestors)}`);
        }
        return `{${parts.join(",")}}`;
      } finally {
        ancestors.delete(value);
      }
    }
    default:
      // Unreachable: typeof is exhaustive above, but keep a typed guard.
      throw new TypeError(`canonicalize: unsupported type ${typeof value}`);
  }
}

/**
 * Canonicalize a JSON value per RFC 8785 / ADR-0016.
 * Throws TypeError for non-JSON values (see module docstring).
 */
export function canonicalize(value: unknown): string {
  return canonicalizeValue(value, new Set<object>());
}

/** UTF-8 bytes of {@link canonicalize} — the bytes fingerprinting hashes. */
export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(canonicalize(value), "utf8");
}

/** Lowercase hex SHA-256 of the given bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Input to {@link fingerprintCommand} (ADR-0016 / 04 §3.4). */
export interface FingerprintCommandInput {
  /** Semantic/wire command type, e.g. "tool.call". */
  type: string;
  /** Step path of the emitting invocation, e.g. "root/fetch#0". */
  step_path: string;
  /** Everything the command addresses: target identity + argument payload. */
  target: unknown;
}

/**
 * Fingerprint: sha256(canonical_bytes({type, step_path, target})) as hex.
 * Key order in the input object is irrelevant (canonicalization sorts).
 */
export function fingerprintCommand(input: FingerprintCommandInput): string {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("fingerprintCommand: input must be an object {type, step_path, target}");
  }
  if (typeof input.type !== "string" || input.type.length === 0) {
    throw new TypeError("fingerprintCommand: type must be a non-empty string");
  }
  if (typeof input.step_path !== "string") {
    throw new TypeError("fingerprintCommand: step_path must be a string");
  }
  if (!("target" in input)) {
    throw new TypeError(
      "fingerprintCommand: target is required (use null for an explicit empty target; absent stays absent in canonical form)",
    );
  }
  return sha256Hex(
    canonicalBytes({ type: input.type, step_path: input.step_path, target: input.target }),
  );
}
