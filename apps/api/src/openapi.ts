import { z, type ZodTypeAny } from "zod";

/**
 * OpenAPI pipeline (M0): route schemas are derived from the same Zod
 * schemas the handlers validate with, so docs cannot drift from code.
 * Zod v4 native toJSONSchema (target openapi-3.0); `format` keywords
 * are stripped — Fastify's bundled ajv has no ajv-formats, and Zod
 * remains the real validator at the boundary.
 */
export function jsonSchema(schema: ZodTypeAny): Record<string, unknown> {
  const converted = z.toJSONSchema(schema, { target: "openapi-3.0" }) as Record<
    string,
    unknown
  >;
  stripFormats(converted);
  normalizeBounds(converted);
  delete converted.$schema;
  return converted;
}

/**
 * Zod v4 emits draft-07 boolean exclusiveMinimum/Maximum; Fastify's
 * ajv (2019-09 dialect) requires numeric. Convert: true →
 * exclusiveX = X's value, drop the inclusive bound.
 */
function normalizeBounds(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(normalizeBounds);
    return;
  }
  if (node !== null && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (obj.exclusiveMinimum === true && typeof obj.minimum === "number") {
      obj.exclusiveMinimum = obj.minimum;
      delete obj.minimum;
    } else if (obj.exclusiveMinimum === false) {
      delete obj.exclusiveMinimum;
    }
    if (obj.exclusiveMaximum === true && typeof obj.maximum === "number") {
      obj.exclusiveMaximum = obj.maximum;
      delete obj.maximum;
    } else if (obj.exclusiveMaximum === false) {
      delete obj.exclusiveMaximum;
    }
    Object.values(obj).forEach(normalizeBounds);
  }
}

function stripFormats(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(stripFormats);
    return;
  }
  if (node !== null && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    delete obj.format;
    Object.values(obj).forEach(stripFormats);
  }
}

/** Shared error body: `{ error: { code, message } }` on every failure. */
export const ErrorBodySchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
      },
    },
  },
} as const;

export const errorResponses = {
  400: ErrorBodySchema,
  401: ErrorBodySchema,
  404: ErrorBodySchema,
  409: ErrorBodySchema,
  500: ErrorBodySchema,
  503: ErrorBodySchema,
};
