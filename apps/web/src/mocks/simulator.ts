import type { RunEvent } from "@/lib/api/contract";

/**
 * Mock run simulator (brief §11) — lives ONLY in src/mocks and is clearly
 * named as a simulator. Emits the same versioned events as the real
 * backend from scripted scenarios: success, approval-gated, ~8% failure.
 * The client plays these back with delays; approvals pause playback
 * until the person decides (handled by the Run Console).
 */

export interface ScriptedEvent {
  delayMs: number;
  event: RunEvent;
}

export type ScenarioKind = "success" | "approval" | "failure";

export function scenarioFor(runId: string): ScenarioKind {
  let h = 0;
  for (let i = 0; i < runId.length; i++) h = (Math.imul(h, 31) + runId.charCodeAt(i)) >>> 0;
  const r = h % 100;
  if (r < 8) return "failure";
  if (r < 45) return "approval";
  return "success";
}

export function simulateRun(params: {
  runId: string;
  agentSlug: string;
  agentName: string;
  task: string;
  scenario?: ScenarioKind;
  approvalId?: string;
}): ScriptedEvent[] {
  const { runId, agentSlug, agentName, task } = params;
  const scenario = params.scenario ?? scenarioFor(runId);
  const approvalId = params.approvalId ?? `appr-${runId}`;
  let t = 0;
  const at = (ms: number) => {
    t += ms;
    return t;
  };
  const out: ScriptedEvent[] = [];
  const push = (delayMs: number, event: RunEvent) => out.push({ delayMs, event });
  // Mock-only demo agent-UI events (clearly labelled demo data): the
  // typed reducer ignores ui.render; the Run Console S-UI panel folds
  // these ops. Cast through unknown — never fed to typed consumers.
  const pushUiRender = (delayMs: number, event: Record<string, unknown>) =>
    out.push({ delayMs, event: event as unknown as RunEvent });

  push(0, { type: "run.created", runId, at: at(0), agentSlug, task });
  push(300, { type: "step.started", runId, at: at(300), stepId: "s1", title: "Planning", icon: "compass" });
  push(700, { type: "tool_call.started", runId, at: at(700), stepId: "s1", callId: "c1", toolName: "Web Search", inputPreview: `q: ${task.slice(0, 60)}` });
  push(900, { type: "tool_call.finished", runId, at: at(900), stepId: "s1", callId: "c1", outputPreview: "12 results · top 3 read in full", durationMs: 640, costMinor: 4 });
  push(500, { type: "step.started", runId, at: at(500), stepId: "s2", title: "Reading sources", icon: "book-open" });
  push(800, { type: "tool_call.started", runId, at: at(800), stepId: "s2", callId: "c2", toolName: "Browser", inputPreview: "top 3 results" });
  push(1100, { type: "tool_call.finished", runId, at: at(1100), stepId: "s2", callId: "c2", outputPreview: "3 pages · passages extracted with citations", durationMs: 820, costMinor: 6 });
  push(200, { type: "cost.updated", runId, at: at(200), totalCostMinor: 10, elapsedMs: t });

  if (scenario === "failure") {
    push(600, { type: "run.failed", runId, at: at(600), code: "tool_timeout", message: "A source took too long to respond, so the run stopped instead of guessing. Retry usually works — the source may be back." });
    return out;
  }

  if (scenario === "approval") {
    push(400, {
      type: "approval.requested", runId, at: at(400), approvalId,
      title: "Send the summary email?", preview: `Here is the summary you asked for.\n\n${task}\n\n— prepared by ${agentName}`,
      details: { To: "you@example.com", Subject: "Your summary", Via: "Mailbox", Risk: "Medium" },
      risk: "medium", expiresAt: Date.now() + 15 * 60_000,
    });
    // Playback pauses here in the console until approval.resolved arrives.
    pushUiRender(300, {
      type: "ui.render",
      runId,
      at: at(300),
      op: "replace",
      component: {
        type: "Markdown",
        text: "**Demo agent interface (mock data):** the summary is ready. Approving above will let the run finish sending it.",
      },
    });
  }

  push(600, { type: "step.started", runId, at: at(600), stepId: "s3", title: "Drafting", icon: "pencil" });
  pushUiRender(200, {
    type: "ui.render",
    runId,
    at: at(200),
    op: "append",
    component: { type: "MetricCard", label: "Demo sources read (mock)", value: 12 },
  });
  push(900, { type: "output.delta", runId, at: at(900), text: `# ${task}\n\n` });
  push(500, { type: "output.delta", runId, at: at(500), text: `Here is what ${agentName} found, with sources cited inline. The short version: the evidence is consistent, the caveats are listed below, and nothing here required spending or sending on your behalf.\n\n` });
  push(700, { type: "output.delta", runId, at: at(700), text: "## Key points\n\n- Sources agree on the core facts.\n- Two details conflicted; both versions are shown.\n- Nothing was sent or purchased.\n" });
  const total = 18 + (task.length % 23);
  push(300, { type: "run.completed", runId, at: at(300), totalCostMinor: total, durationMs: t });
  return out;
}
