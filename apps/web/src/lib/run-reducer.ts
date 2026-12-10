import type { RunEvent, RunStatus } from "./api/contract";

/**
 * Pure run-event reducer (brief §11): folds the versioned event stream
 * into console state. Unit-tested in run-reducer.test.ts. The mock
 * simulator and the real backend emit the same events.
 */

export interface RunStepState {
  stepId: string;
  title: string;
  icon: string;
  state: "running" | "done" | "failed";
  detail?: string;
  toolCalls: Array<{
    callId: string;
    toolName: string;
    inputPreview: string;
    outputPreview?: string;
    durationMs?: number;
    costMinor?: number;
    done: boolean;
  }>;
  startedAt: number;
}

export interface RunState {
  runId: string | null;
  agentSlug: string | null;
  task: string | null;
  status: RunStatus;
  steps: RunStepState[];
  pendingApproval: {
    approvalId: string;
    title: string;
    preview: string;
    details: Record<string, string>;
    risk: "low" | "medium" | "high";
    expiresAt: number;
  } | null;
  totalCostMinor: number;
  elapsedMs: number;
  output: string;
  error: { code: string; message: string } | null;
  awaitingYou: boolean;
}

export const initialRunState: RunState = {
  runId: null,
  agentSlug: null,
  task: null,
  status: "queued",
  steps: [],
  pendingApproval: null,
  totalCostMinor: 0,
  elapsedMs: 0,
  output: "",
  error: null,
  awaitingYou: false,
};

export function reduceRunEvent(state: RunState, event: RunEvent): RunState {
  switch (event.type) {
    case "run.created":
      return {
        ...state,
        runId: event.runId,
        agentSlug: event.agentSlug,
        task: event.task,
        status: "queued",
      };
    case "step.started":
      return {
        ...state,
        status: "running",
        steps: [
          ...state.steps,
          {
            stepId: event.stepId,
            title: event.title,
            icon: event.icon,
            state: "running",
            toolCalls: [],
            startedAt: event.at,
          },
        ],
      };
    case "step.updated":
      return {
        ...state,
        steps: state.steps.map((s) =>
          s.stepId === event.stepId ? { ...s, detail: event.detail ?? s.detail } : s,
        ),
      };
    case "tool_call.started":
      return {
        ...state,
        steps: state.steps.map((s) =>
          s.stepId === event.stepId
            ? {
                ...s,
                toolCalls: [
                  ...s.toolCalls,
                  {
                    callId: event.callId,
                    toolName: event.toolName,
                    inputPreview: event.inputPreview,
                    done: false,
                  },
                ],
              }
            : s,
        ),
      };
    case "tool_call.finished":
      return {
        ...state,
        steps: state.steps.map((s) =>
          s.stepId === event.stepId
            ? {
                ...s,
                state: "done",
                toolCalls: s.toolCalls.map((c) =>
                  c.callId === event.callId
                    ? {
                        ...c,
                        outputPreview: event.outputPreview,
                        durationMs: event.durationMs,
                        costMinor: event.costMinor,
                        done: true,
                      }
                    : c,
                ),
              }
            : s,
        ),
        totalCostMinor: state.totalCostMinor + event.costMinor,
      };
    case "approval.requested":
      return {
        ...state,
        status: "waiting_approval",
        awaitingYou: true,
        pendingApproval: {
          approvalId: event.approvalId,
          title: event.title,
          preview: event.preview,
          details: event.details,
          risk: event.risk,
          expiresAt: event.expiresAt,
        },
      };
    case "approval.resolved":
      if (event.decision === "denied") {
        return {
          ...state,
          status: "failed",
          awaitingYou: false,
          pendingApproval:
            state.pendingApproval?.approvalId === event.approvalId
              ? null
              : state.pendingApproval,
          error: { code: "approval_denied", message: "This action was denied. Nothing further was sent or changed." },
        };
      }
      return {
        ...state,
        status: "running",
        awaitingYou: false,
        pendingApproval:
          state.pendingApproval?.approvalId === event.approvalId
            ? null
            : state.pendingApproval,
      };
    case "cost.updated":
      return {
        ...state,
        totalCostMinor: event.totalCostMinor,
        elapsedMs: event.elapsedMs,
      };
    case "output.delta":
      return { ...state, output: state.output + event.text };
    case "run.completed":
      return {
        ...state,
        status: "completed",
        awaitingYou: false,
        totalCostMinor: event.totalCostMinor,
        elapsedMs: event.durationMs,
      };
    case "run.failed":
      return {
        ...state,
        status: "failed",
        awaitingYou: false,
        error: { code: event.code, message: event.message },
      };
    case "run.stopped":
      return { ...state, status: "stopped", awaitingYou: false };
    default:
      // Unknown event types (e.g. ui.render, runtime waiting hints)
      // are ignored by the typed reducer; the S-UI layer derives
      // them from the raw event stream via lib/run-sui.ts.
      return state;
  }
}
