"use client";

import * as React from "react";
import "@agentstore/agent-ui/agent-ui.css";
import "@agentstore/ui/ui.css";
import {
  AgentUiRenderer,
  ApprovalCard,
  ProgressBar as AgentProgressBar,
  StatusBadge,
} from "@agentstore/agent-ui";
import { Button } from "@/components/ui/Button";
import { api, isRealApiMode } from "@/lib/api/client";
import type { RunEvent } from "@/lib/api/contract";
import { formatDuration, formatMoney } from "@/lib/format";
import {
  buildStepTree,
  countInternalSteps,
  deriveSuiHints,
  flattenVisibleSteps,
  stepMetaFromEvents,
  toolCostsByStep,
  type SuiChildCost,
  type SuiStepInput,
  type SuiStepNode,
} from "@/lib/run-sui";
import { initialRunState, reduceRunEvent, type RunState } from "@/lib/run-reducer";

/**
 * Run Console S-UI (SDK M4): waiting banners, the host-rendered
 * ApprovalCard at the top, a hierarchical StepTree, a live BudgetMeter,
 * and the agent-authored Agent UI panel (ui.render ops).
 *
 * Data paths, honestly separated:
 * - Mock mode (no NEXT_PUBLIC_API_BASE_URL): playback state + raw
 *   played events from useRunPlayback (MSW simulator). The agent-UI
 *   panel is labelled mock demo data.
 * - Real mode: polls GET /v1/runs/:id/events every 2s, folds typed
 *   events through the same reducer, derives hints from raw records,
 *   decides approvals via POST /v1/approvals/:id/decide and resumes
 *   via POST /v1/runs/:id/resume (both real kernel/run routes).
 *   Paused Resume/Cancel use resume/stop. Sleeping/signal banners
 *   appear only when events actually carry those fields.
 *
 * Approval authority stays host-side (T-24): the card at the top is
 * fed from server/playback approval state, never from agent payloads.
 */

export interface RunConsoleSuiProps {
  runId: string;
  playbackState: RunState;
  rawEvents: readonly unknown[];
  onDecidePlayback: (decision: "approved" | "edited" | "denied") => void;
  onStopPlayback: () => void;
  capMinor?: number | null | undefined;
  seededCostMinor?: number | null | undefined;
  currency?: string | undefined;
  notify: (message: string, kind?: "error") => void;
}

const KNOWN_EVENT_TYPES = new Set([
  "run.created",
  "step.started",
  "step.updated",
  "tool_call.started",
  "tool_call.finished",
  "approval.requested",
  "approval.resolved",
  "cost.updated",
  "output.delta",
  "run.completed",
  "run.failed",
  "run.stopped",
]);

function foldPolledEvents(items: readonly unknown[]): RunState {
  let state = initialRunState;
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const nested = record["event"];
    const eventRecord =
      typeof nested === "object" && nested !== null
        ? (nested as Record<string, unknown>)
        : record;
    const type = eventRecord["type"];
    if (typeof type === "string" && KNOWN_EVENT_TYPES.has(type)) {
      state = reduceRunEvent(state, eventRecord as unknown as RunEvent);
    }
  }
  return state;
}

function maskSecrets(text: string): string {
  return text.replace(/(key|token|secret|password)\s*[:=]\s*\S+/gi, "$1: ••••");
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

const STEP_BADGE: Record<
  SuiStepInput["status"],
  { label: string; tone: "info" | "success" | "warning" | "error" | "neutral" }
> = {
  pending: { label: "Pending", tone: "neutral" },
  running: { label: "Running", tone: "info" },
  completed: { label: "Completed", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

function StepTreeView({ nodes, depth }: { nodes: SuiStepNode[]; depth: number }) {
  return (
    <ul
      className={
        depth === 0
          ? "flex flex-col gap-3"
          : "mt-2 flex flex-col gap-2 border-l border-line pl-3 sm:pl-4"
      }
    >
      {nodes.map((node) => {
        const meta = STEP_BADGE[node.status];
        return (
          <li key={node.id} className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="type-headline min-w-0 break-words">{node.title}</span>
              <StatusBadge label={meta.label} tone={meta.tone} />
              {node.durationMs !== undefined ? (
                <span className="type-footnote shrink-0 tabular-nums text-ink-2">
                  {formatDuration(node.durationMs)}
                </span>
              ) : null}
              {node.stepPath ? (
                <span className="type-caption break-all text-ink-2">{node.stepPath}</span>
              ) : null}
            </div>
            {node.detail ? <p className="type-footnote mt-0.5 break-words text-ink-2">{node.detail}</p> : null}
            {node.progress !== undefined ? (
              <div className="mt-1 max-w-sm">
                <AgentProgressBar value={node.progress} label={`Progress: ${node.title}`} />
              </div>
            ) : null}
            {node.details && node.details.length > 0 ? (
              <details className="mt-1">
                <summary className="type-subhead inline-flex min-h-11 cursor-pointer items-center px-1 text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
                  Details
                </summary>
                <ul className="mt-1 flex list-disc flex-col gap-1 pl-5">
                  {node.details.map((line, index) => (
                    <li key={index} className="type-footnote break-words text-ink-2">
                      {line}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {node.children.length > 0 ? <StepTreeView nodes={node.children} depth={depth + 1} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

function BudgetMeter({
  spentMinor,
  capMinor,
  currency,
  breakdown,
}: {
  spentMinor: number;
  capMinor?: number | undefined;
  currency: string;
  breakdown: SuiChildCost[];
}) {
  const pct = capMinor && capMinor > 0 ? Math.min(100, (spentMinor / capMinor) * 100) : undefined;
  return (
    <section aria-label="Budget">
      <h2 className="type-title-3">Budget</h2>
      <p className="type-body mt-2 tabular-nums">
        {formatMoney(spentMinor, currency)}
        {capMinor !== undefined ? (
          <>
            {" "}
            of {formatMoney(capMinor, currency)} cap
            {pct !== undefined ? ` (${Math.round(pct)}%)` : ""}
          </>
        ) : (
          <span className="type-footnote text-ink-2"> — no cap shown for this run</span>
        )}
      </p>
      {pct !== undefined ? (
        <div className="mt-2 max-w-sm">
          <AgentProgressBar value={pct} label="Budget used" />
        </div>
      ) : null}
      {breakdown.length > 0 ? (
        <div className="mt-3">
          <h3 className="type-subhead font-medium">Where the cost came from</h3>
          <ul className="mt-1 flex flex-col gap-1">
            {breakdown.map((entry, index) => (
              <li key={index} className="type-subhead flex max-w-sm items-baseline justify-between gap-3 text-ink-2">
                <span className="min-w-0 break-words">{entry.label}</span>
                <span className="shrink-0 tabular-nums">{formatMoney(entry.amountMinor, currency)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="type-footnote mt-2 text-ink-2">
          No per-step or child-run costs are recorded in this run&apos;s events.
        </p>
      )}
    </section>
  );
}

export function RunConsoleSui({
  runId,
  playbackState,
  rawEvents,
  onDecidePlayback,
  onStopPlayback,
  capMinor,
  seededCostMinor,
  currency = "USD",
  notify,
}: RunConsoleSuiProps) {
  const realMode = isRealApiMode();
  const [polledEvents, setPolledEvents] = React.useState<unknown[]>([]);
  const [pollFailed, setPollFailed] = React.useState(false);
  const [showInternal, setShowInternal] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());
  const [announcement, setAnnouncement] = React.useState("");

  React.useEffect(() => {
    if (!realMode || !runId) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      try {
        const res = await api.runEvents(runId);
        if (cancelled) return;
        setPolledEvents(res.items);
        setPollFailed(false);
        const last = res.items[res.items.length - 1] as Record<string, unknown> | undefined;
        const lastType = typeof last?.["type"] === "string" ? (last["type"] as string) : "";
        if (lastType === "run.completed" || lastType === "run.failed" || lastType === "run.stopped") {
          if (timer) clearInterval(timer);
        }
      } catch {
        if (!cancelled) setPollFailed(true);
      }
    };
    void poll();
    timer = setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [realMode, runId]);

  const polledState = React.useMemo(
    () => (realMode ? foldPolledEvents(polledEvents) : initialRunState),
    [realMode, polledEvents],
  );
  const effective: RunState =
    realMode && polledState.runId ? polledState : playbackState;
  const rawForHints = realMode ? polledEvents : rawEvents;
  const hints = React.useMemo(() => deriveSuiHints(rawForHints), [rawForHints]);

  React.useEffect(() => {
    if (hints.wakeAtMs === undefined) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hints.wakeAtMs]);

  const pending = effective.pendingApproval;

  const handleApproval = React.useCallback(
    (approvalId: string, decision: "approved" | "denied") => {
      if (!realMode && playbackState.pendingApproval?.approvalId === approvalId) {
        onDecidePlayback(decision);
        return;
      }
      void (async () => {
        try {
          await api.decideApproval(approvalId, decision);
          if (decision === "approved") await api.resumeRun(runId);
          notify(
            decision === "approved"
              ? "Approved. The run is resuming."
              : "Denied. Nothing was approved.",
          );
        } catch (error) {
          notify(
            error instanceof Error ? error.message : "Could not record your decision. Please try again.",
            "error",
          );
        }
      })();
    },
    [realMode, playbackState.pendingApproval, onDecidePlayback, runId, notify],
  );

  const handleResume = React.useCallback(() => {
    if (!realMode) {
      notify("Resume is not available for this demo run in the console.", "error");
      return;
    }
    void (async () => {
      try {
        await api.resumeRun(runId);
        notify("Run resumed.");
      } catch (error) {
        notify(error instanceof Error ? error.message : "Could not resume the run.", "error");
      }
    })();
  }, [realMode, runId, notify]);

  const handleCancelPaused = React.useCallback(() => {
    if (!realMode) {
      onStopPlayback();
      return;
    }
    void (async () => {
      try {
        await api.stopRun(runId);
        notify("Run stopped.");
      } catch (error) {
        notify(error instanceof Error ? error.message : "Could not stop the run.", "error");
      }
    })();
  }, [realMode, runId, notify, onStopPlayback]);

  // Step tree inputs: playback/polled steps, enriched with any
  // step_path/visibility the raw events carry.
  const stepInputs = React.useMemo<SuiStepInput[]>(() => {
    const meta = stepMetaFromEvents(rawForHints);
    return effective.steps.map((step) => {
      const stepMeta = meta.get(step.stepId);
      const toolDuration = step.toolCalls.reduce(
        (sum, call) => sum + (call.durationMs ?? 0),
        0,
      );
      const hasDuration = step.toolCalls.some((call) => call.durationMs !== undefined);
      const doneCalls = step.toolCalls.filter((call) => call.done).length;
      return {
        id: step.stepId,
        title: step.title,
        detail: step.detail,
        status: step.state === "done" ? "completed" : step.state === "failed" ? "failed" : "running",
        durationMs: hasDuration && toolDuration > 0 ? toolDuration : undefined,
        progress:
          step.toolCalls.length > 0
            ? Math.round((doneCalls / step.toolCalls.length) * 100)
            : undefined,
        visibility: stepMeta?.visibility ?? "user",
        stepPath: stepMeta?.stepPath,
        details: step.toolCalls.map(
          (call) =>
            `${call.toolName}: ${maskSecrets(call.inputPreview)}${call.outputPreview ? ` → ${maskSecrets(call.outputPreview)}` : ""}`,
        ),
      };
    });
  }, [effective.steps, rawForHints]);

  const internalCount = countInternalSteps(stepInputs);
  const visibleTree = React.useMemo(
    () => flattenVisibleSteps(buildStepTree(stepInputs), showInternal),
    [stepInputs, showInternal],
  );

  const spentMinor =
    effective.totalCostMinor > 0 ? effective.totalCostMinor : (seededCostMinor ?? 0);
  const rawCap = hints.budgetCapMinor ?? capMinor ?? undefined;
  const effectiveCap = rawCap !== undefined && rawCap > 0 ? rawCap : undefined;
  const breakdown = React.useMemo<SuiChildCost[]>(
    () => [...toolCostsByStep(effective.steps), ...hints.childCosts],
    [effective.steps, hints.childCosts],
  );

  const waitKind = hints.waitKind;
  const showApprovalBanner = Boolean(pending) || waitKind === "waiting_approval";
  const showSleeping = waitKind === "sleeping";
  const showSignal = waitKind === "waiting_signal";
  const showInput = waitKind === "waiting_input";
  const showPaused = hints.paused || waitKind === "paused";
  const showBudget =
    effectiveCap !== undefined || spentMinor > 0 || breakdown.length > 0;
  const showSteps = stepInputs.length > 0;
  const showAgentUi = hints.uiComponents.length > 0;

  // Polite announcements for state changes (countdowns stay aria-live=off).
  const announcementKey = `${effective.status}|${pending?.approvalId ?? ""}|${waitKind ?? ""}|${hints.paused ? "paused" : ""}`;
  const prevAnnouncementKey = React.useRef("");
  React.useEffect(() => {
    if (prevAnnouncementKey.current === announcementKey) return;
    prevAnnouncementKey.current = announcementKey;
    if (pending) {
      setAnnouncement(`Waiting for your approval: ${pending.title}`);
    } else if (waitKind === "sleeping") {
      setAnnouncement("The run is sleeping and will wake automatically.");
    } else if (waitKind === "waiting_signal") {
      setAnnouncement(
        `Waiting for a signal${hints.signalName ? `: ${hints.signalName}` : ""}.`,
      );
    } else if (waitKind === "waiting_input") {
      setAnnouncement("Waiting for your input.");
    } else if (hints.paused) {
      setAnnouncement("The run is paused.");
    } else {
      setAnnouncement(`Run status: ${effective.status.replace(/_/g, " ")}.`);
    }
  }, [announcementKey, pending, waitKind, hints.signalName, hints.paused, effective.status]);

  const wakeRemainMs = hints.wakeAtMs !== undefined ? hints.wakeAtMs - now : undefined;

  const hasContent =
    showApprovalBanner ||
    showSleeping ||
    showSignal ||
    showInput ||
    showPaused ||
    showBudget ||
    showSteps ||
    showAgentUi ||
    (realMode && pollFailed);
  if (!hasContent) return null;

  const bannerClass =
    "flex flex-col gap-3 rounded-lg bg-surface-2 p-4";

  return (
    <section aria-label="Run controls and agent interface" className="mt-8 flex flex-col gap-6">
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {realMode && pollFailed ? (
        <div role="status" className={bannerClass}>
          <p className="type-body">
            Live updates are unavailable right now. Showing the last known run state; nothing
            new has been saved from this view.
          </p>
        </div>
      ) : null}

      {showSleeping ? (
        <div role="status" className={bannerClass}>
          <p className="type-headline">Sleeping</p>
          <p className="type-body text-ink-2">
            {wakeRemainMs !== undefined && wakeRemainMs > 0 ? (
              <>
                Wakes in{" "}
                <span className="tabular-nums" aria-live="off">
                  {formatCountdown(wakeRemainMs)}
                </span>
                .
              </>
            ) : wakeRemainMs !== undefined ? (
              "The scheduled wake time has passed; waiting for the run to resume."
            ) : (
              "Waiting for its scheduled wake time."
            )}
            {hints.waitReason ? <> Reason: {hints.waitReason}.</> : null}
          </p>
        </div>
      ) : null}

      {showSignal ? (
        <div role="status" className={bannerClass}>
          <p className="type-headline">
            Waiting for a signal{hints.signalName ? `: ${hints.signalName}` : ""}
          </p>
          <p className="type-body text-ink-2">
            The run resumes when that signal arrives.
            {hints.waitReason ? <> Reason: {hints.waitReason}.</> : null}
            {hints.canSendSignal ? (
              <> This run allows a manual signal, but this console has no signal control yet.</>
            ) : null}
          </p>
        </div>
      ) : null}

      {showInput ? (
        <div role="status" className={bannerClass}>
          <p className="type-headline">Waiting for your input</p>
          <p className="type-body text-ink-2">
            {hints.waitReason ?? "The agent asked for information before continuing."}
          </p>
        </div>
      ) : null}

      {showPaused ? (
        <div role="status" className={bannerClass}>
          <p className="type-headline">Paused</p>
          <p className="type-body text-ink-2">
            {hints.waitReason ?? "This run is paused and will not spend or send anything until you resume it."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="large" onClick={handleResume}>
              Resume
            </Button>
            <Button variant="tonal" size="large" onClick={handleCancelPaused}>
              Cancel run
            </Button>
          </div>
        </div>
      ) : null}

      {pending ? (
        <div>
          <h2 className="type-title-3 mb-2">Waiting for your approval</h2>
          <ApprovalCard
            approval_id={pending.approvalId}
            prompt={pending.title}
            preview={pending.preview}
            risk={pending.risk}
            expiresAt={pending.expiresAt}
            onApproval={(approvalId, decision) => handleApproval(approvalId, decision)}
          />
          <p className="type-footnote mt-2 text-ink-2">
            Approving lets the run continue with exactly this action. Denying stops here —
            nothing is sent or spent on this step.
          </p>
          {Object.keys(pending.details).length > 0 ? (
            <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
              {Object.entries(pending.details).map(([keyName, value]) => (
                <div key={keyName} className="flex min-w-0 gap-2">
                  <dt className="type-footnote shrink-0 text-ink-2">{keyName}</dt>
                  <dd className="type-footnote min-w-0 font-medium break-words sm:truncate" title={value}>{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      ) : showApprovalBanner ? (
        <div role="status" className={`${bannerClass} border-l-4 border-l-warning`}>
          <p className="type-headline">Waiting for your approval</p>
          <p className="type-body text-ink-2">The run is paused until you decide.</p>
        </div>
      ) : null}

      {showBudget ? (
        <BudgetMeter
          spentMinor={spentMinor}
          capMinor={effectiveCap}
          currency={currency}
          breakdown={breakdown}
        />
      ) : null}

      {showSteps ? (
        <section aria-label="Steps">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="type-title-2">Steps</h2>
            {internalCount > 0 ? (
              <label className="type-subhead flex min-h-11 cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={showInternal}
                  onChange={(event) => setShowInternal(event.target.checked)}
                  style={{ accentColor: "var(--accent)" }}
                  className="h-5 w-5"
                />
                Show internal steps ({internalCount})
              </label>
            ) : null}
          </div>
          <div className="mt-3">
            <StepTreeView nodes={visibleTree} depth={0} />
          </div>
          {effective.output ? (
            <div className="mt-4" aria-label="Live output">
              <h3 className="type-title-3">Live output</h3>
              <p className="type-body mt-2 max-h-80 overflow-y-auto break-words whitespace-pre-wrap">
                {effective.output}
              </p>
            </div>
          ) : null}
        </section>
      ) : null}

      {showAgentUi ? (
        <section aria-label="Agent interface">
          <h2 className="type-title-2">Agent interface</h2>
          {!realMode ? (
            <p className="type-footnote mt-1 text-ink-2">
              Mock demo data from the simulated agent — not a real run.
            </p>
          ) : null}
          <div className="mt-3">
            <AgentUiRenderer
              components={hints.uiComponents}
              onAction={(actionId) =>
                notify(
                  `The agent interface sent “${actionId}”, but this console cannot send it back yet.`,
                  "error",
                )
              }
              onSubmit={(formId) =>
                notify(
                  `The agent form “${formId}” was filled in, but this console cannot send it yet.`,
                  "error",
                )
              }
            />
          </div>
        </section>
      ) : null}
    </section>
  );
}
