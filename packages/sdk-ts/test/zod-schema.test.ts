import { describe, expect, it } from "vitest";
import { z } from "zod";
import { zodToJsonSchema } from "../src/zod-schema.js";

describe("zodToJsonSchema (M2 minimal converter)", () => {
  it("converts an object with scalar/array/enum/literal/optional fields", () => {
    const schema = zodToJsonSchema(
      z.object({
        name: z.string(),
        count: z.number(),
        flag: z.boolean(),
        tags: z.array(z.string()),
        kind: z.enum(["a", "b"]),
        fixed: z.literal("x"),
        maybe: z.string().optional(),
        withDefault: z.number().default(3),
        nested: z.object({ inner: z.string() }),
      }),
    );
    expect(schema["type"]).toBe("object");
    const props = schema["properties"] as Record<string, Record<string, unknown>>;
    expect(props["name"]).toEqual({ type: "string" });
    expect(props["count"]).toEqual({ type: "number" });
    expect(props["flag"]).toEqual({ type: "boolean" });
    expect(props["tags"]).toEqual({ type: "array", items: { type: "string" } });
    expect(props["kind"]).toEqual({ enum: ["a", "b"] });
    expect(props["fixed"]).toEqual({ const: "x" });
    expect(props["maybe"]).toEqual({ type: "string" });
    expect(props["withDefault"]).toEqual({ type: "number" });
    expect(props["nested"]?.["type"]).toBe("object");
    const required = schema["required"] as string[];
    expect(required).toContain("name");
    expect(required).not.toContain("maybe");
    expect(required).not.toContain("withDefault");
  });

  it("marks integer numbers as integer where detectable", () => {
    const intSchema = zodToJsonSchema(z.object({ n: z.int() }));
    const props = intSchema["properties"] as Record<string, Record<string, unknown>>;
    expect(props["n"]?.["type"]).toBe("integer");
  });

  it("throws honestly on unsupported schema kinds", () => {
    expect(() => zodToJsonSchema(z.date())).toThrow(/unsupported/i);
    expect(() => zodToJsonSchema(z.tuple([z.string()]))).toThrow(/unsupported/i);
  });

  it("converts nullable and union", () => {
    const schema = zodToJsonSchema(z.object({ a: z.string().nullable(), b: z.union([z.string(), z.number()]) }));
    const props = schema["properties"] as Record<string, Record<string, unknown>>;
    expect(props["a"]).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(props["b"]).toEqual({ anyOf: [{ type: "string" }, { type: "number" }] });
  });
});
