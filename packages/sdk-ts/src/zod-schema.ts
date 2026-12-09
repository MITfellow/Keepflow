/**
 * Minimal Zod → JSON Schema converter for `ctx.model.object` (M2).
 *
 * Decision (documented): `model.object` accepts a Zod schema and converts
 * it with this small converter — no new dependency (`zod-to-json-schema`
 * is not adopted). Supported: object, string, number/integer, boolean,
 * array, enum, literal, optional, nullable, default, union (anyOf),
 * record (additionalProperties), null. Anything else throws
 * UnsupportedSchemaError honestly instead of emitting a wrong schema.
 *
 * Validation checks (min/max/pattern/regex etc.) are intentionally NOT
 * carried into the wire schema in M2: SDK-side Zod validation after the
 * model call is authoritative (05 App.C: SDK Layer-1 owns repair).
 */
import { InvalidArgumentError } from "./errors.js";

export class UnsupportedSchemaError extends InvalidArgumentError {
  constructor(message: string) {
    super(message, { subcode: "unsupported_schema" });
    this.name = "UnsupportedSchemaError";
  }
}

interface ZodDefLike {
  type?: unknown;
  shape?: unknown;
  element?: unknown;
  innerType?: unknown;
  entries?: unknown;
  values?: unknown;
  options?: unknown;
  valueType?: unknown;
  format?: unknown;
  checks?: unknown;
}

function defOf(schema: unknown): ZodDefLike | null {
  if (typeof schema !== "object" || schema === null) return null;
  const zodInternal = (schema as { _zod?: { def?: unknown } })._zod;
  if (typeof zodInternal !== "object" || zodInternal === null) return null;
  const def = zodInternal.def;
  return typeof def === "object" && def !== null ? (def as ZodDefLike) : null;
}

function isOptionalLike(def: ZodDefLike): boolean {
  return def.type === "optional" || def.type === "default";
}

function unwrap(schema: unknown): unknown {
  let current: unknown = schema;
  for (;;) {
    const def = defOf(current);
    if (def === null || !isOptionalLike(def)) return current;
    current = def.innerType;
  }
}

function enumValues(schema: unknown, def: ZodDefLike): unknown[] {
  if (Array.isArray(def.entries)) return def.entries;
  if (typeof def.entries === "object" && def.entries !== null) {
    return Object.values(def.entries as Record<string, unknown>);
  }
  const direct = (schema as { options?: unknown }).options;
  if (Array.isArray(direct)) return direct;
  const enumRecord = (schema as { enum?: unknown }).enum;
  if (typeof enumRecord === "object" && enumRecord !== null) {
    return Object.values(enumRecord as Record<string, unknown>);
  }
  throw new UnsupportedSchemaError("enum schema has no readable values");
}

const INTEGER_FORMATS: ReadonlySet<string> = new Set(["int32", "int64", "uint32", "uint64", "safeint", "integer"]);

function checkNumberInt(def: ZodDefLike): boolean {
  if (typeof def.format === "string" && INTEGER_FORMATS.has(def.format)) return true;
  // z.int() puts a single format check at def.check; z.number().int()
  // nests it under def.checks[].def (Zod v4 internals, verified by probe).
  const single = def as unknown as Record<string, unknown>;
  if (single["check"] === "number_format" && typeof def.format === "string" && INTEGER_FORMATS.has(def.format)) {
    return true;
  }
  if (Array.isArray(def.checks)) {
    for (const check of def.checks) {
      if (typeof check !== "object" || check === null) continue;
      const record = check as Record<string, unknown>;
      const innerDef = (record["def"] ?? record["_def"]) as Record<string, unknown> | undefined;
      const kind = record["check"] ?? innerDef?.["check"] ?? innerDef?.["checkType"];
      const format = record["format"] ?? innerDef?.["format"];
      if (kind === "number_format" && typeof format === "string" && INTEGER_FORMATS.has(format)) return true;
      if (String(kind).includes("int")) return true;
    }
  }
  return false;
}

function stringConstraints(def: ZodDefLike): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(def.checks)) return out;
  for (const check of def.checks) {
    if (typeof check !== "object" || check === null) continue;
    const record = check as Record<string, unknown>;
    const kind = String(record["check"] ?? "");
    const minimum = record["minimum"];
    const maximum = record["maximum"];
    if (kind === "min_length" && typeof minimum === "number" && out["minLength"] === undefined) {
      out["minLength"] = minimum;
    }
    if (kind === "max_length" && typeof maximum === "number" && out["maxLength"] === undefined) {
      out["maxLength"] = maximum;
    }
  }
  return out;
}

/** Convert a supported Zod schema to a JSON Schema object. Throws on unsupported kinds. */
export function zodToJsonSchema(schema: unknown): Record<string, unknown> {
  return convert(schema, new Set<object>());
}

function convert(schema: unknown, seen: Set<object>): Record<string, unknown> {
  if (typeof schema !== "object" || schema === null) {
    throw new UnsupportedSchemaError("schema is not a Zod schema object");
  }
  if (seen.has(schema)) {
    throw new UnsupportedSchemaError("recursive schema is not supported in M2");
  }
  seen.add(schema);
  try {
    const def = defOf(schema);
    if (def === null) {
      throw new UnsupportedSchemaError("schema has no Zod definition (expected a Zod v4 schema)");
    }
    switch (def.type) {
      case "object": {
        const shape = def.shape;
        if (typeof shape !== "object" || shape === null || Array.isArray(shape)) {
          throw new UnsupportedSchemaError("object schema shape is not readable");
        }
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const [key, valueSchema] of Object.entries(shape as Record<string, unknown>)) {
          properties[key] = convert(valueSchema, seen);
          const valueDef = defOf(valueSchema);
          if (valueDef === null || !isOptionalLike(valueDef)) required.push(key);
        }
        const out: Record<string, unknown> = { type: "object", properties };
        if (required.length > 0) out["required"] = required;
        out["additionalProperties"] = false;
        return out;
      }
      case "string":
        return { type: "string", ...stringConstraints(def) };
      case "number":
        return checkNumberInt(def) ? { type: "integer" } : { type: "number" };
      case "boolean":
        return { type: "boolean" };
      case "array": {
        if (def.element === undefined) {
          throw new UnsupportedSchemaError("array schema element is not readable");
        }
        return { type: "array", items: convert(def.element, seen) };
      }
      case "enum":
        return { enum: enumValues(schema, def) };
      case "literal": {
        const values = Array.isArray(def.values) ? def.values : [];
        if (values.length === 1) return { const: values[0] };
        if (values.length > 1) return { enum: [...values] };
        throw new UnsupportedSchemaError("literal schema has no values");
      }
      case "optional":
      case "default":
        return convert(def.innerType, seen);
      case "nullable":
        return { anyOf: [convert(def.innerType, seen), { type: "null" }] };
      case "null":
        return { type: "null" };
      case "undefined":
        return { not: {} };
      case "union": {
        const options = Array.isArray(def.options) ? def.options : null;
        if (options === null) throw new UnsupportedSchemaError("union options are not readable");
        return { anyOf: options.map((option) => convert(option, seen)) };
      }
      case "record": {
        const valueType = def.valueType ?? def.element;
        if (valueType === undefined) return { type: "object" };
        return { type: "object", additionalProperties: convert(valueType, seen) };
      }
      case "any":
      case "unknown":
        return {};
      default:
        throw new UnsupportedSchemaError(`unsupported Zod schema kind: ${String(def.type)}`);
    }
  } finally {
    seen.delete(schema);
  }
}

/** Unwrap optional/default wrappers to the inner schema (for shape inspection). */
export function unwrapSchema(schema: unknown): unknown {
  return unwrap(schema);
}
