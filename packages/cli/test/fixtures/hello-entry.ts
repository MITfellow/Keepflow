/**
 * Subprocess fixture entry for the emulator tsx test.
 * Imports the SDK by relative path so it resolves in a bare checkout
 * (packages/cli has no node_modules until the coordinator installs).
 * The emulator bootstrap extracts the default export and serves it.
 */
import { defineAgent, defineToolRef, type SchemaLike } from "../../../sdk-ts/src/index.js";

function objectSchema<T>(guard: (data: unknown) => data is T): SchemaLike<T> {
  return {
    safeParse(data: unknown) {
      return guard(data)
        ? { success: true as const, data }
        : { success: false as const, error: { issues: [{ path: [] as PropertyKey[], message: "invalid" }] } };
    },
  };
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const Echo = defineToolRef({
  name: "text.echo",
  idempotency: "idempotent",
  input: objectSchema<{ text: string }>((d): d is { text: string } => isRec(d) && typeof d["text"] === "string"),
  output: objectSchema<{ ok: boolean; args: { text: string } }>(
    (d): d is { ok: boolean; args: { text: string } } =>
      isRec(d) && typeof d["ok"] === "boolean" && isRec(d["args"]) && typeof d["args"]["text"] === "string",
  ),
});

export default defineAgent({
  name: "com.example.hello-subprocess",
  version: "0.1.0",
  input: objectSchema<{ name?: string }>(
    (d): d is { name?: string } => isRec(d) && (d["name"] === undefined || typeof d["name"] === "string"),
  ),
  output: objectSchema<{ greeting: string; text: string }>(
    (d): d is { greeting: string; text: string } => isRec(d) && typeof d["greeting"] === "string" && typeof d["text"] === "string",
  ),
  tools: [Echo],
  async run(ctx) {
    const name = ctx.input.name ?? "world";
    const out = await ctx.step("echo", () => ctx.tools.call(Echo, { text: name }));
    return { greeting: `Hello ${name}`, text: out.args.text };
  },
});
