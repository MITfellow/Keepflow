/**
 * Subprocess fixture entry for the headless-auto hardening test:
 * identical to approval-entry.ts except the agent-supplied risk label
 * is "low". Pre-D-03 the harness auto-approved this in headless+auto;
 * now agent-authored risk must never self-approve (harness.test.ts).
 */
import { defineAgent, type SchemaLike } from "../../../sdk-ts/src/index.js";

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

export default defineAgent({
  name: "com.example.approver-low-subprocess",
  input: objectSchema<Record<string, unknown>>((d): d is Record<string, unknown> => isRec(d)),
  output: objectSchema<{ decision: string }>(
    (d): d is { decision: string } => isRec(d) && typeof d["decision"] === "string",
  ),
  async run(ctx) {
    const res = await ctx.approval.request({
      key: "send:1",
      title: "Send message",
      description: "The agent wants to send a message.",
      risk: "low",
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
