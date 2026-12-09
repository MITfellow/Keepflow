import { describe, expect, it } from "vitest";
import { initialRunState, reduceRunEvent } from "./run-reducer";
import { simulateRun } from "@/mocks/simulator";
import type { RunEvent } from "./api/contract";

function fold(events: RunEvent[]) {
  let s = initialRunState;
  for (const e of events) s = reduceRunEvent(s, e);
  return s;
}

describe("run reducer over simulator scripts", () => {
  it("success scenario completes with output and cost", () => {
    const script = simulateRun({ runId: "r1", agentSlug: "a", agentName: "A", task: "Do thing", scenario: "success" });
    const s = fold(script.map((x) => x.event));
    expect(s.status).toBe("completed");
    expect(s.output).toContain("Do thing");
    expect(s.totalCostMinor).toBeGreaterThan(0);
    expect(s.steps.length).toBeGreaterThanOrEqual(3);
  });

  it("failure scenario lands in failed with a safe message", () => {
    const script = simulateRun({ runId: "r2", agentSlug: "a", agentName: "A", task: "Boom", scenario: "failure" });
    const s = fold(script.map((x) => x.event));
    expect(s.status).toBe("failed");
    expect(s.error?.code).toBe("tool_timeout");
    expect(s.error?.message).toContain("Retry");
  });

  it("approval scenario parks in waiting_approval until resolved", () => {
    const script = simulateRun({ runId: "r3", agentSlug: "a", agentName: "A", task: "Send it", scenario: "approval" });
    const approvalIdx = script.findIndex((x) => x.event.type === "approval.requested");
    expect(approvalIdx).toBeGreaterThan(0);
    const before = fold(script.map((x) => x.event).slice(0, approvalIdx + 1));
    expect(before.status).toBe("waiting_approval");
    expect(before.awaitingYou).toBe(true);
    expect(before.pendingApproval?.title).toContain("Send");
    const after = fold(script.map((x) => x.event));
    expect(after.status).toBe("completed");
    expect(after.awaitingYou).toBe(false);
  });

  it("denied approval stops the run with a clear message", () => {
    const base = {
      runId: "r5",
      at: 1,
      agentSlug: "agent.calendar",
      task: "Send the draft",
    } as const;
    const s = fold([
      { type: "run.created", ...base },
      {
        type: "approval.requested",
        runId: "r5",
        at: 2,
        approvalId: "ap1",
        title: "Send email",
        preview: "Send the draft",
        details: { To: "team@example.com" },
        risk: "high",
        expiresAt: Date.now() + 60_000,
      },
      { type: "approval.resolved", runId: "r5", at: 3, approvalId: "ap1", decision: "denied" },
    ]);
    expect(s.status).toBe("failed");
    expect(s.awaitingYou).toBe(false);
    expect(s.pendingApproval).toBeNull();
    expect(s.error?.code).toBe("approval_denied");
    expect(s.error?.message).toContain("denied");
  });

  it("tool calls attach to their step and accumulate cost", () => {
    const script = simulateRun({ runId: "r4", agentSlug: "a", agentName: "A", task: "X", scenario: "success" });
    const s = fold(script.map((x) => x.event));
    const step1 = s.steps[0];
    expect(step1?.toolCalls[0]?.done).toBe(true);
    expect(step1?.toolCalls[0]?.outputPreview).toBeTruthy();
  });
});
