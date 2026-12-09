// @ts-nocheck
import { zodToJsonSchema } from "zod-to-json-schema";
import type { z } from "zod";

/**
 * OpenAPI pipeline (M0): route schemas are derived from the same Zod
 * schemas the handlers validate with, so docs cannot drift from code.
 * `format` keywords are stripped — Fastify's bundled ajv has no
 * ajv-formats, and Zod remains the real validator at the boundary.
 */
export function jsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const converted = zodToJsonSchema(schema, { $refStrategy: "none" }) as Record<
    string,
    unknown
  >;
  stripFormats(converted);
  delete converted.$schema;
  return converted;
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
