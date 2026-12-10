"use client";

import * as React from "react";
import { PaperPlaneTilt } from "phosphor-react";
import type { AgentDetail } from "@/lib/api/contract";
import { api } from "@/lib/api/client";
import { useRunPlayback } from "@/lib/use-run-playback";
import { RunTimeline } from "./RunTimeline";
import { AddButton } from "@/components/ui/AddButton";
import { idleLabelFor } from "./AgentRow";
import { useToast } from "@/components/ui/Feedback";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/cn";

/**
 * Try-It sandbox (brief §9.6.5): suggested prompts, streaming output via
 * the same timeline as the Run Console, trial counter. Exhausted trials
 * swap the input for the AddButton + one-line explanation.
 */
export function TryIt({
  agent,
  onTrialStarted,
  onAdd,
}: {
  agent: AgentDetail;
  onTrialStarted: () => void;
  onAdd: () => void;
}) {
  const { toast } = useToast();
  const td = useTranslations("detail");
  const [prompt, setPrompt] = React.useState("");
  const [runId, setRunId] = React.useState<string | null>(null);
  const [starting, setStarting] = React.useState(false);
  const { state, decide } = useRunPlayback(runId);

  const total = agent.pricing.trialRunCount ?? 0;
  const left = agent.trialRunsLeft ?? Math.max(0, total);
  const exhausted = total > 0 && left <= 0;
  const suggestions = agent.canDo.slice(0, 3);

  const start = async (task: string) => {
    const trimmed = task.trim();
    if (!trimmed || starting) return;
    setStarting(true);
    try {
      const res = await api.startTrial(agent.slug, trimmed);
      setRunId(res.runId);
      onTrialStarted();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not start the trial.", { kind: "error" });
      onTrialStarted();
    } finally {
      setStarting(false);
    }
  };

  return (
    <section aria-label="Try it" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
      <h2 className="type-title-2">{td("tryIt")}</h2>
      <p className="type-subhead mt-1 text-ink-2">
        {td("tryItSub")}
      </p>
      <div className="mt-4 rounded-lg bg-surface-2 px-4 py-3">
        <p className="type-subhead">
          {td("sandboxBanner")}
        </p>
      </div>

      <div className="mt-4 rounded-lg border border-line p-4">
        {runId ? (
          <div className="flex flex-col gap-3">
            <RunTimeline state={state} onDecide={decide} compact />
            {!exhausted ? (
              <p className="type-footnote text-ink-2">
                {td("trialsLeft", { left, total })}
              </p>
            ) : null}
          </div>
        ) : exhausted ? (
          <div className="flex flex-col items-start gap-3">
            <p className="type-body">{td("trialsUsedUp")}</p>
            <AddButton
              agentId={agent.id}
              idleLabel={idleLabelFor(agent)}
              reserveLabel="Join Waitlist"
              primary
              size="large"
              onAdd={onAdd}
            />
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-2">
              {suggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void start(s)}
                  className="inline-flex min-h-11 max-w-full items-center rounded-pill bg-surface-2 px-4 py-2 text-left type-subhead transition-colors duration-fast hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <span className="min-w-0">{s}</span>
                </button>
              ))}
            </div>
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void start(prompt);
              }}
            >
              <label htmlFor="try-input" className="sr-only">
                Describe a task to try
              </label>
              <input
                id="try-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe a task to try…"
                className="h-11 flex-1 rounded-md bg-surface-2 px-3 type-body placeholder:text-ink-3 focus:outline-none focus:ring-2 focus:ring-accent"
              />
              <button
                type="submit"
                disabled={starting || !prompt.trim()}
                aria-label="Run trial"
                className={cn(
                  "flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-opacity focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40",
                )}
              >
                <PaperPlaneTilt size={18} weight="fill" aria-hidden />
              </button>
            </form>
            {total > 0 ? (
              <p className="type-footnote text-ink-2">
                {td("trialsLeft", { left, total })}
              </p>
            ) : (
              <p className="type-footnote text-ink-2">No free trial runs for this agent.</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
