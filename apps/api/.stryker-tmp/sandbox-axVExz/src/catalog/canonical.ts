// @ts-nocheck
import { createHash } from "node:crypto";

/**
 * Canonical JSON + content hashing (package spec §1/§4).
 * Object keys sorted recursively, no whitespace — the same bytes are
 * signed and hashed, so any tampering changes the hash.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${parts.join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${typeof value}`);
}

/** SHA-256 hex over the canonical manifest serialization. */
export function contentHashOf(manifest: unknown): string {
  return createHash("sha256").update(canonicalJson(manifest), "utf8").digest("hex");
}
