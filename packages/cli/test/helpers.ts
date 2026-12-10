/**
 * Test fixtures: hand-rolled SchemaLike guards (no zod dependency in
 * this package) + agent definitions exercised against the emulator.
 */
import { defineAgent, defineSignal, defineToolRef, type SchemaLike } from "@agentstore/agent";

export function objectSchema<T>(guard: (data: unknown) => data is T): SchemaLike<T> {
  return {
    safeParse(data: unknown) {
      return guard(data)
        ? { success: true as const, data }
        : { success: false as const, error: { issues: [{ path: [] as PropertyKey[], message: "invalid shape" }] } };
    },
  };
}

export const isStr = (v: unknown): v is string => typeof v === "string";
export const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface HelloInput { name?: string }
export interface HelloOutput { greeting: string; text: string }

export const helloInput = objectSchema<HelloInput>(
  (d): d is HelloInput => isRec(d) && (d["name"] === undefined || isStr(d["name"])),
);
export const helloOutput = objectSchema<HelloOutput>(
  (d): d is HelloOutput => isRec(d) && isStr(d["greeting"]) && isStr(d["text"]),
);

export const EchoTool = defineToolRef({
  name: "text.echo",
  idempotency: "idempotent",
  input: objectSchema<{ text: string }>((d): d is { text: string } => isRec(d) && isStr(d["text"])),
  output: objectSchema<{ ok: boolean; args: { text: string } }>(
    (d): d is { ok: boolean; args: { text: string } } =>
      isRec(d) && isBool(d["ok"]) && isRec(d["args"]) && isStr(d["args"]["text"]),
  ),
});

/** Hello + echo-tool agent (completes immediately). */
export const HelloAgent = defineAgent({
  name: "com.example.hello",
  version: "0.1.0",
  input: helloInput,
  output: helloOutput,
  tools: [EchoTool],
  async run(ctx) {
    const name = ctx.input.name ?? "world";
    const out = await ctx.step("echo", () => ctx.tools.call(EchoTool, { text: name }));
    return { greeting: `Hello ${name}`, text: out.args.text };
  },
});

/** Tool + durable sleep agent (parks sleeping; crash-sample subject). */
export const SleepyAgent = defineAgent({
  name: "com.example.sleepy",
  version: "0.1.0",
  input: helloInput,
  output: helloOutput,
  tools: [EchoTool],
  async run(ctx) {
    const name = ctx.input.name ?? "world";
    const out = await ctx.step("echo", () => ctx.tools.call(EchoTool, { text: name }));
    await ctx.sleep(1500);
    return { greeting: `Hello ${name}`, text: out.args.text };
  },
});

/** Signal-waiting agent. */
export const jobDone = defineSignal(
  "job.done",
  objectSchema<{ id: string }>((d): d is { id: string } => isRec(d) && isStr(d["id"])),
);
export const SignalAgent = defineAgent({
  name: "com.example.waiter",
  input: helloInput,
  output: objectSchema<{ kind: string; id: string }>(
    (d): d is { kind: string; id: string } => isRec(d) && isStr(d["kind"]) && isStr(d["id"]),
  ),
  async run(ctx) {
    const r = await ctx.waitFor([ctx.signal(jobDone), ctx.timeout(60_000)]);
    const value = (typeof r.value === "object" && r.value !== null ? r.value : {}) as { id?: unknown };
    return { kind: r.source_kind, id: isStr(value.id) ? value.id : "" };
  },
});

/** Approval-gated agent (HITL subject). */
export const ApprovalAgent = defineAgent({
  name: "com.example.approver",
  input: helloInput,
  output: objectSchema<{ decision: string }>(
    (d): d is { decision: string } => isRec(d) && isStr(d["decision"]),
  ),
  async run(ctx) {
    void ctx;
    const res = await ctx.approval.request({
      key: "send:1",
      title: "Send message",
      description: "The agent wants to send a message.",
      risk: "medium",
      affectedResources: ["Inbox: 1 message"],
      preview: "hello body",
      actions: [
        { id: "approve", label: "Approve", kind: "approve" as const },
        { id: "deny", label: "Deny", kind: "deny" as const },
      ],
      timeoutMs: 60_000,
      onTimeout: "throw",
    });
    return { decision: res.decision };
  },
});

/** Model-echo agent for eval suites (scripted responses). */
export const ModelAgent = defineAgent({
  name: "com.example.model-echo",
  input: objectSchema<{ text: string }>((d): d is { text: string } => isRec(d) && isStr(d["text"])),
  output: objectSchema<{ echo: string }>((d): d is { echo: string } => isRec(d) && isStr(d["echo"])),
  tiers: ["fast"],
  tools: [EchoTool],
  async run(ctx) {
    const { text } = await ctx.model.generate({ tier: "fast", prompt: ctx.input.text });
    await ctx.tools.call(EchoTool, { text: ctx.input.text });
    return { echo: text };
  },
});
