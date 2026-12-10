/**
 * ADR-0015 label brands + ADR-0014 secret handles.
 *
 * Host-stamped labels are authoritative lineage; the SDK additionally
 * brands host-returned objects in-agent (WeakMap object -> label set) so
 * label joins propagate between `ctx.*` calls as advisory `meta.labels`.
 * `trusted` is never agent-sent (only the host mints it, 03 §6.10.4);
 * callers filter it out at wire boundaries.
 *
 * A `SecretHandle` is opaque: no `.value`, no `.present` (existence
 * oracle, ADR-0014 §2). It serializes as `{"$secret_ref": handle_id}`
 * via `toJSON` — only valid inside a declared credential-slot tool arg.
 * Known non-credential sinks (log, ui, model, memory, artifacts, notify,
 * status, signals) deep-scan with `assertNoSecret` and throw
 * `SecretExposureError` BEFORE anything is sent.
 */
import { SecretExposureError } from "./errors.js";

const brandStore = new WeakMap<object, Set<string>>();

/** Stamp labels onto an object value (no-op for primitives). Returns the value. */
export function brandValue<T>(value: T, labels: Iterable<string>): T {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return value;
  }
  const key = value as unknown as object;
  const existing = brandStore.get(key) ?? new Set<string>();
  for (const label of labels) {
    if (typeof label === "string" && label !== "") existing.add(label);
  }
  if (existing.size > 0) brandStore.set(key, existing);
  return value;
}

/** Labels branded directly on this exact object (no deep walk). */
export function directLabels(value: unknown): string[] {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") return [];
  const set = brandStore.get(value as unknown as object);
  return set === undefined ? [] : [...set];
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for a plain `{"$secret_ref": "<id>"}` object (single key). */
export function isSecretRefObject(value: unknown): value is { $secret_ref: string } {
  if (!isRecordLike(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "$secret_ref" && typeof value["$secret_ref"] === "string" && value["$secret_ref"] !== "";
}

/**
 * Opaque host-held secret handle (ADR-0014). Wire result of `secret.get`
 * is `{handle_id, labels:["secret"]}`; the value never enters the sandbox.
 */
export class SecretHandle {
  readonly handleId: string;
  readonly secretName: string;

  constructor(handleId: string, secretName: string) {
    this.handleId = handleId;
    this.secretName = secretName;
    Object.freeze(this);
  }

  /** Serializes ONLY as a credential-slot reference (common.schema SecretRef). */
  toJSON(): { $secret_ref: string } {
    return { $secret_ref: this.handleId };
  }

  /** Fixed redacted rendering — the only string coercion (ADR-0014 §2). */
  toString(): string {
    return `[secret:${this.secretName}]`;
  }

  [Symbol.toPrimitive](): string {
    return this.toString();
  }
}

export function isSecretHandle(value: unknown): value is SecretHandle {
  return value instanceof SecretHandle;
}

function walkValues(value: unknown, visit: (v: unknown) => void): void {
  const seen = new Set<object>();
  const visitInner = (v: unknown): void => {
    visit(v);
    if (typeof v !== "object" || v === null || v instanceof SecretHandle) return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) visitInner(item);
    } else {
      for (const item of Object.values(v as Record<string, unknown>)) visitInner(item);
    }
  };
  visitInner(value);
}

/** Deep union of branded labels (plus `secret` for any SecretHandle found). */
export function valueLabels(value: unknown): string[] {
  const out = new Set<string>();
  walkValues(value, (v) => {
    if (v instanceof SecretHandle) {
      out.add("secret");
      return;
    }
    for (const label of directLabels(v)) out.add(label);
  });
  return [...out];
}

export function hasSecretLabel(value: unknown): boolean {
  return valueLabels(value).includes("secret");
}

/**
 * True when any node other than a SecretHandle / `$secret_ref` slot object
 * is branded `secret` — i.e. plain secret-labelled data (for example a host
 * tool result stamped `["secret"]`). Credential-slot handles are the only
 * sanctioned secret carriage into `tool.call`; plain secret-branded data
 * must throw before the wire even at slot-capable sinks.
 */
export function hasSecretBrandedData(value: unknown): boolean {
  let found = false;
  walkValues(value, (v) => {
    if (found || v instanceof SecretHandle || isSecretRefObject(v)) return;
    if (directLabels(v).includes("secret")) found = true;
  });
  return found;
}

/**
 * Throw SecretExposureError if the value contains a SecretHandle, a
 * `$secret_ref` object, or any object branded `secret`. Call BEFORE
 * serializing anything into a non-credential sink.
 */
export function assertNoSecret(value: unknown, sink: string): void {
  let found = false;
  walkValues(value, (v) => {
    if (found) return;
    if (v instanceof SecretHandle || isSecretRefObject(v) || (isRecordLike(v) && typeof v["$secret_ref"] === "string")) {
      found = true;
      return;
    }
    if (directLabels(v).includes("secret")) found = true;
  });
  if (found) {
    throw new SecretExposureError(`secret material must not flow to ${sink} (ADR-0014); secret handles are only valid in declared credential-slot tool args`, {
      subcode: "secret_exposure",
      details: { sink },
    });
  }
}

/**
 * Deep-clone a tool-call input replacing SecretHandles with
 * `{"$secret_ref": handle_id}` (the wire credential-slot shape). Plain
 * objects/arrays are cloned; other values pass through to schema
 * validation unchanged. The host gateway enforces declared slots and
 * rejects `$secret_ref` anywhere else (simulator GT-15 / ADR-0014 §3).
 */
export function transformSecretHandles(value: unknown): unknown {
  const seen = new Map<object, unknown>();
  const walk = (v: unknown): unknown => {
    if (v instanceof SecretHandle) return { $secret_ref: v.handleId };
    if (typeof v !== "object" || v === null) return v;
    const cached = seen.get(v);
    if (cached !== undefined) return cached;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      seen.set(v, out);
      for (const item of v) out.push(walk(item));
      return out;
    }
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return v; // class instance (not a handle): leave for validators
    const out: Record<string, unknown> = {};
    seen.set(v, out);
    for (const [k, item] of Object.entries(v as Record<string, unknown>)) out[k] = walk(item);
    return out;
  };
  return walk(value);
}
