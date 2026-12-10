"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  CaretDown,
  Copy,
  Download,
  Flag,
  Square,
  ThumbsDown,
  ThumbsUp,
  Warning,
  ArrowCounterClockwise,
} from "phosphor-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useAgent, useRuns } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { RunConsoleSui } from "@/components/domain/run-console/RunConsoleSui";
import { SafeMarkdown } from "@/components/domain/SafeMarkdown";
import { useRunPlayback } from "@/lib/use-run-playback";
import { api } from "@/lib/api/client";
import { formatDuration, formatMoney } from "@/lib/format";
import { cn } from "@/lib/cn";
import type { RunStatus } from "@/lib/api/contract";

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_approval: "Waiting for you",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

const STATUS_DOT: Record<RunStatus, string> = {
  queued: "bg-ink-3",
  running: "bg-accent",
  waiting_approval: "bg-warning",
  completed: "bg-success",
  failed: "bg-danger",
  stopped: "bg-ink-2",
};

export default function RunConsolePage() {
  const params = useParams<{ id: string }>();
  const runId = params.id ?? "";
  const router = useRouter();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const runs = useRuns();
  const seeded = React.useMemo(
    () => (runs.data?.items ?? []).find((r) => r.id === runId),
    [runs.data, runId],
  );
  const agent = useAgent(seeded?.agentSlug ?? "");
  const { state, loaded, decide, stop, rawEvents } = useRunPlayback(runId);
  const [rating, setRating] = React.useState<"up" | "down" | null>(null);
  const [reportOpen, setReportOpen] = React.useState(false);
  const [reportText, setReportText] = React.useState("");
  const startedAtRef = React.useRef<number>(Date.now());
  const [, forceTick] = React.useReducer((v: number) => v + 1, 0);

  const active = state.status === "running" || state.status === "waiting_approval" || state.status === "queued";
  React.useEffect(() => {
    if (!active) return;
    const t = setInterval(forceTick, 1000);
    return () => clearInterval(t);
  }, [active]);

  // Tab title shows a waiting count while approval is pending (§9.10).
  React.useEffect(() => {
    const base = state.agentSlug ? "Run" : "Run";
    document.title = state.awaitingYou ? `(1) Waiting for you · ${base}` : base;
    return () => {
      document.title = "AgentStore";
    };
  }, [state.awaitingYou, state.agentSlug]);

  const elapsed = state.elapsedMs + (active ? Date.now() - startedAtRef.current : 0);
  const agentName = agent.data?.name ?? seeded?.agentName ?? state.agentSlug ?? "Agent";
  const currency = agent.data?.pricing.currency ?? "USD";

  const copyOutput = async () => {
    try {
      await navigator.clipboard.writeText(state.output);
      toast("Copied to clipboard");
    } catch {
      toast("Could not copy.", { kind: "error" });
    }
  };

  const exportMarkdown = () => {
    const blob = new Blob([`# ${state.task ?? "Run"}\n\n${state.output}\n\n---\nCost: ${formatMoney(state.totalCostMinor, currency)} · Duration: ${formatDuration(state.elapsedMs)}\n`], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "run-result.md";
    a.click();
    URL.revokeObjectURL(url);
  };

  const rerun = async () => {
    const task = state.task ?? seeded?.taskTitle;
    const slug = state.agentSlug ?? seeded?.agentSlug;
    if (!task || !slug) return;
    try {
      const res = await api.startRun({ agentSlug: slug, task });
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      router.push(`/runs/${res.runId}`);
    } catch {
      toast("Could not rerun. Please try again.", { kind: "error" });
    }
  };

  const report = async () => {
    const slug = state.agentSlug ?? seeded?.agentSlug;
    if (!slug) return;
    try {
      await api.report(slug, { reason: "broken", details: reportText || `Run ${runId} failed or misbehaved from the Run Console.` });
      setReportOpen(false);
      toast("Report received. Thank you.");
    } catch {
      toast("Could not send the report.", { kind: "error" });
    }
  };

  if (!loaded && !seeded) {
    return (
      <>
        <PageHeader title="Run" />
        <p role="status" className="type-subhead text-ink-2">Loading run…</p>
      </>
    );
  }

  const status = state.runId ? state.status : seeded?.status ?? "queued";

  return (
    <>
      <PageHeader title="Run" />
      <div className="console-col mx-auto">
        {/* Top bar */}
        <div className="flex flex-wrap items-center gap-3">
          <AgentAvatar agentId={agent.data?.avatarSeed ?? seeded?.agentSlug ?? "run"} size={40} />
          <div className="min-w-0 flex-1">
            <p className="type-headline truncate" title={agentName}>{agentName}</p>
            <p className="type-footnote flex items-center gap-1.5 text-ink-2">
              <span aria-hidden className={cn("block h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[status])} />
              <span className={cn(status === "waiting_approval" && "font-medium text-ink")}>
                {STATUS_LABEL[status]}
              </span>
            </p>
          </div>
          <span className="type-subhead whitespace-nowrap tabular-nums text-ink-2" aria-label={`Elapsed time ${formatDuration(elapsed)}`}>
            {formatDuration(elapsed)}
          </span>
          <span aria-hidden className="text-ink-3">·</span>
          <span className="type-subhead whitespace-nowrap tabular-nums text-ink-2" aria-label={`Cost so far ${formatMoney(state.totalCostMinor, currency)}`}>
            {formatMoney(state.totalCostMinor, currency)}
          </span>
          {active ? (
            <Button variant="tonal" size="small" onClick={stop}>
              <Square size={13} weight="fill" aria-hidden /> Stop
            </Button>
          ) : null}
        </div>

        {/* Task */}
        <section aria-label="Task" className="mt-8">
          <h2 className="type-title-2">Task</h2>
          <p className="type-body mt-2 break-words">{state.task ?? seeded?.taskTitle ?? "Run task"}</p>
        </section>

        {/* History runs without a live script: honest summary, no fake replay */}
        {!state.runId && seeded ? (
          <div className="mt-8 rounded-lg bg-surface-2 p-4">
            <h2 className="type-title-3">Run summary</h2>
            <p className="type-body mt-2 text-ink-2">
              This run finished before live replay was available, so its step-by-step
              recording is not shown. Status, duration, and cost above are from its log.
            </p>
            <p className="type-footnote mt-2 tabular-nums text-ink-2">
              Started {seeded.startedAt.slice(0, 10)} · {seeded.durationMs ? formatDuration(seeded.durationMs) : "—"} ·{" "}
              {formatMoney(seeded.costMinor, currency)}
            </p>
            <div className="mt-4">
              <Button variant="tonal" onClick={() => void rerun()}>
                <ArrowCounterClockwise size={15} aria-hidden /> Run it again
              </Button>
            </div>
          </div>
        ) : null}

        {/* S-UI: waiting banners, host approval at the top, step tree,
            budget meter, agent UI panel (SDK M4). */}
        <RunConsoleSui
          runId={runId}
          playbackState={state}
          rawEvents={rawEvents}
          onDecidePlayback={decide}
          onStopPlayback={stop}
          capMinor={agent.data?.pricing.maxCostPerRunMinor ?? agent.data?.pricing.amountMinor ?? null}
          seededCostMinor={seeded?.costMinor ?? null}
          currency={currency}
          notify={(message, kind) => toast(message, kind ? { kind } : undefined)}
        />

        {/* Steps are rendered by the S-UI StepTree above (which also
            carries the host approval card and live output); the
            RunTimeline log remains in use by Try-It, not duplicated
            here. */}

        {/* Completed result */}
        {status === "completed" ? (
          <section aria-label="Result" className="mt-10 border-t border-line pt-8">
            <h2 className="type-title-2">Result</h2>
            <div className="mt-4">
              <SafeMarkdown text={state.output || "The run finished with no written output."} />
            </div>
            <div className="mt-6 flex flex-wrap gap-2">
              <Button variant="tonal" size="small" onClick={() => void copyOutput()}>
                <Copy size={15} aria-hidden /> Copy
              </Button>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <Button variant="tonal" size="small">
                    <Download size={15} aria-hidden /> Export <CaretDown size={13} aria-hidden />
                  </Button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content align="start" sideOffset={6} className="z-dropdown w-44 rounded-md bg-surface p-1.5 shadow-e2">
                    <DropdownMenu.Item className="flex min-h-11 items-center rounded-md px-3 type-subhead outline-none data-[highlighted]:bg-surface-2" onSelect={exportMarkdown}>
                      Markdown (.md)
                    </DropdownMenu.Item>
                    <DropdownMenu.Item className="flex min-h-11 items-center rounded-md px-3 type-subhead outline-none data-[highlighted]:bg-surface-2" onSelect={() => window.print()}>
                      PDF (print)
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
              <Button variant="tonal" size="small" onClick={() => void rerun()}>
                <ArrowCounterClockwise size={15} aria-hidden /> Rerun
              </Button>
            </div>
            <div className="mt-5 flex items-center gap-2">
              <span className="type-subhead text-ink-2">Rate this run</span>
              <button
                type="button"
                aria-label="Thumbs up"
                aria-pressed={rating === "up"}
                onClick={() => { setRating("up"); toast("Thanks — noted."); }}
                className={cn(
                  "flex h-11 w-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent",
                  rating === "up" ? "bg-ink text-bg" : "bg-surface-2 text-ink",
                )}
              >
                <ThumbsUp size={16} weight={rating === "up" ? "fill" : "regular"} aria-hidden />
              </button>
              <button
                type="button"
                aria-label="Thumbs down"
                aria-pressed={rating === "down"}
                onClick={() => { setRating("down"); toast("Thanks — noted."); }}
                className={cn(
                  "flex h-11 w-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent",
                  rating === "down" ? "bg-ink text-bg" : "bg-surface-2 text-ink",
                )}
              >
                <ThumbsDown size={16} weight={rating === "down" ? "fill" : "regular"} aria-hidden />
              </button>
            </div>
            <p className="type-footnote mt-4 text-ink-2 tabular-nums">
              Total cost {formatMoney(state.totalCostMinor, currency)} · {formatDuration(state.elapsedMs)}
            </p>
          </section>
        ) : null}

        {/* Failure */}
        {status === "failed" ? (
          <section aria-label="Failure" className="mt-10 border-t border-line pt-8">
            <div className="flex items-start gap-3 rounded-lg bg-surface-2 p-4">
              <Warning size={22} weight="fill" className="mt-0.5 shrink-0 text-warning" aria-hidden />
              <div>
                <h2 className="type-title-3">This run did not finish</h2>
                <p className="type-body mt-1 text-ink-2">{state.error?.message ?? "Something went wrong during the run."}</p>
              </div>
            </div>
            <details className="mt-4">
              <summary className="type-subhead cursor-pointer font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
                What happened
              </summary>
              <p className="type-mono mt-2 rounded-md bg-surface-2 p-3 text-ink-2">
                code: {state.error?.code ?? "unknown"} · run: {runId}
              </p>
            </details>
            <div className="mt-5 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void rerun()}>
                <ArrowCounterClockwise size={16} aria-hidden /> Retry
              </Button>
              <Button variant="tonal" onClick={() => setReportOpen(true)}>
                <Flag size={15} aria-hidden /> Report a problem
              </Button>
            </div>
            {state.output ? (
              <div className="mt-6">
                <h3 className="type-title-3">Partial output</h3>
                <div className="mt-2"><SafeMarkdown text={state.output} /></div>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Stopped */}
        {status === "stopped" ? (
          <section aria-label="Stopped" className="mt-10 border-t border-line pt-8">
            <h2 className="type-title-2">You stopped this run</h2>
            <p className="type-body mt-2 text-ink-2">
              Partial results stay visible below. Nothing further was sent, spent, or changed.
            </p>
            {state.output ? (
              <div className="mt-4"><SafeMarkdown text={state.output} /></div>
            ) : null}
            <div className="mt-5">
              <Button variant="tonal" onClick={() => void rerun()}>
                <ArrowCounterClockwise size={15} aria-hidden /> Run again
              </Button>
            </div>
          </section>
        ) : null}

        {/* Seeded history runs have no live script: honest replay note */}
        {!loaded ? (
          <p className="type-footnote mt-6 text-ink-2">
            Replaying this run’s recorded steps.
          </p>
        ) : null}
      </div>

      <Sheet
        open={reportOpen}
        onOpenChange={setReportOpen}
        title="Report a problem"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setReportOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void report()}>Send report</Button>
          </div>
        }
      >
        <label className="flex flex-col gap-1">
          <span className="type-subhead font-medium">What went wrong?</span>
          <textarea
            value={reportText}
            onChange={(e) => setReportText(e.target.value)}
            rows={4}
            placeholder="The agent did X when it should have done Y…"
            className="type-body rounded-md bg-surface-2 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-accent"
          />
        </label>
        <p className="type-footnote mt-3 text-ink-2">
          Reports go to a person on our team. This does not share your run contents beyond what you write here.
        </p>
      </Sheet>
    </>
  );
}
