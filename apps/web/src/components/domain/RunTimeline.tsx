"use client";

import * as React from "react";
import {
  BookOpen,
  Check,
  Compass,
  PencilSimple,
  X,
} from "phosphor-react";
import type { RunState } from "@/lib/run-reducer";
import { Button } from "@/components/ui/Button";
import { RiskIndicator } from "./Permissions";
import { formatDuration } from "@/lib/format";
import { cn } from "@/lib/cn";

/**
 * Run timeline (brief §9.10): vertical steps with ToolCallCard
 * disclosures, inline approval block. role=log announces step
 * summaries only. Used by Try-It (compact) and the Run Console.
 */

const STEP_ICONS: Record<string, React.ComponentType<{ size?: number; className?: string }>> = {
  compass: Compass,
  "book-open": BookOpen,
  pencil: PencilSimple,
};

function maskSecrets(text: string): string {
  return text.replace(/(key|token|secret|password)\s*[:=]\s*\S+/gi, "$1: ••••");
}

function ToolCallCard({ call }: { call: RunState["steps"][number]["toolCalls"][number] }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="rounded-md bg-surface-2 px-3 py-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center justify-between gap-2 text-left focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span className="type-mono truncate">{call.toolName}</span>
        <span className="type-caption shrink-0 text-ink-2">
          {call.done ? `${formatDuration(call.durationMs ?? 0)}` : "running…"}
        </span>
      </button>
      {open ? (
        <div className="mt-2 flex flex-col gap-1.5">
          <p className="type-mono break-words text-ink-2">{maskSecrets(call.inputPreview)}</p>
          {call.outputPreview ? (
            <p className="type-mono break-words">{maskSecrets(call.outputPreview)}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ApprovalBlock({
  approval,
  onDecide,
  compact,
}: {
  approval: NonNullable<RunState["pendingApproval"]>;
  onDecide: (decision: "approved" | "edited" | "denied") => void;
  compact?: boolean;
}) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(approval.preview);
  const [now, setNow] = React.useState(Date.now());

  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const remainMs = Math.max(0, approval.expiresAt - now);
  const mm = String(Math.floor(remainMs / 60000)).padStart(2, "0");
  const ss = String(Math.floor((remainMs % 60000) / 1000)).padStart(2, "0");

  const headingRef = React.useRef<HTMLHeadingElement>(null);
  React.useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div
      role="group"
      aria-label={`Approval needed: ${approval.title}`}
      className={cn("rounded-lg bg-surface-2", compact ? "p-3" : "p-4")}
    >
      <div className="flex items-start justify-between gap-3">
        <h3 ref={headingRef} tabIndex={-1} className="type-headline outline-none">{approval.title}</h3>
        <RiskIndicator risk={approval.risk} />
      </div>
      {editing ? (
        <textarea
          aria-label="Edit the message"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={4}
          className="type-body mt-3 w-full resize-none rounded-md bg-surface px-3 py-2 focus:outline-none focus:ring-2 focus:ring-accent"
        />
      ) : (
        <blockquote className="type-body mt-3 border-l-2 border-line-strong pl-3 whitespace-pre-wrap">
          {approval.preview}
        </blockquote>
      )}
      <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
        {Object.entries(approval.details).map(([k, v]) => (
          <div key={k} className="flex min-w-0 gap-2">
            <dt className="type-footnote shrink-0 text-ink-2">{k}</dt>
            <dd className="type-footnote min-w-0 font-medium break-words sm:truncate" title={v}>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="type-footnote mt-2 text-ink-2 tabular-nums" aria-live="off">
        Expires in {mm}:{ss}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" size="medium" onClick={() => onDecide(editing ? "edited" : "approved")}>
          <Check size={16} weight="bold" aria-hidden /> Approve
        </Button>
        <Button variant="secondary" size="medium" onClick={() => setEditing((v) => !v)} aria-pressed={editing}>
          <PencilSimple size={16} aria-hidden /> Edit
        </Button>
        <Button variant="destructive-plain" size="medium" onClick={() => onDecide("denied")}>
          <X size={16} aria-hidden /> Deny
        </Button>
      </div>
      <p className="type-footnote mt-2 text-ink-2">
        Approving lets the run continue with exactly this. Denying stops the run here —
        nothing is sent.
      </p>
    </div>
  );
}

export function RunTimeline({
  state,
  onDecide,
  compact,
}: {
  state: RunState;
  onDecide?: (decision: "approved" | "edited" | "denied") => void;
  compact?: boolean;
}) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = React.useState(true);

  React.useEffect(() => {
    if (atBottom) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [state.steps.length, state.output, atBottom]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
  };

  const lastTwo = new Set(state.steps.slice(-2).map((s) => s.stepId));

  return (
    <div className="relative">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        role="log"
        aria-live="polite"
        aria-label="Run progress"
        className={cn("flex flex-col gap-4 overflow-y-auto pr-1", compact ? "max-h-80" : "max-h-[60dvh]")}
      >
        {state.steps.map((step) => {
          const Icon = STEP_ICONS[step.icon] ?? Compass;
          const expanded = lastTwo.has(step.stepId) || step.state === "running";
          return (
            <section key={step.stepId} aria-label={step.title} className="flex gap-3">
              <span
                aria-hidden
                className={cn(
                  "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-line-strong text-ink-2",
                  step.state === "running" && "animate-pulse motion-reduce:animate-none",
                )}
              >
                <Icon size={12} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="type-headline">
                  {step.title}
                  {step.detail ? (
                    <span className="type-footnote ml-2 font-normal text-ink-2">{step.detail}</span>
                  ) : null}
                </p>
                {expanded && step.toolCalls.length > 0 ? (
                  <div className="mt-2 flex flex-col gap-1.5">
                    {step.toolCalls.map((c) => (
                      <ToolCallCard key={c.callId} call={c} />
                    ))}
                  </div>
                ) : step.toolCalls.length > 0 ? (
                  <p className="type-footnote mt-0.5 text-ink-2">
                    {step.toolCalls.length} tool call{step.toolCalls.length > 1 ? "s" : ""}
                  </p>
                ) : null}
              </div>
            </section>
          );
        })}

        {state.pendingApproval && onDecide ? (
          <ApprovalBlock approval={state.pendingApproval} onDecide={onDecide} compact={compact} />
        ) : null}

        {state.output ? (
          <div className="type-body break-words whitespace-pre-wrap">{state.output}</div>
        ) : null}
      </div>

      {!atBottom ? (
        <button
          type="button"
          onClick={() => {
            const el = scrollRef.current;
            if (el) el.scrollTop = el.scrollHeight;
            setAtBottom(true);
          }}
          className="absolute right-2 -bottom-2 inline-flex min-h-11 items-center rounded-pill bg-ink px-4 py-2 type-footnote font-medium text-bg shadow-e2 focus-visible:outline-2 focus-visible:outline-accent"
        >
          Jump to latest
        </button>
      ) : null}
    </div>
  );
}
