"use client";

import type { AgentSummary } from "@/lib/api/contract";
import { Tooltip } from "@/components/ui/Feedback";
import { cn } from "@/lib/cn";

/** AutonomyMeter (brief §7.11): five 4x14 segments + plain-language level. */
export function AutonomyMeter({
  level,
  label,
  showLabel = true,
}: {
  level: number;
  label: string;
  showLabel?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2">
      <span role="img" aria-label={`Autonomy level ${level} of 5`} className="inline-flex gap-1">
        {[1, 2, 3, 4, 5].map((i) => (
          <span
            key={i}
            className={cn("seg-h block w-1 rounded-pill", i <= level ? "bg-ink" : "bg-line-strong")}
          />
        ))}
      </span>
      {showLabel ? <span className="type-subhead text-ink-2">{label}</span> : null}
    </span>
  );
}

export function autonomyLabel(level: number): string {
  switch (level) {
    case 1:
      return "Level 1 of 5, asks before everything";
    case 2:
      return "Level 2 of 5, asks often";
    case 3:
      return "Level 3 of 5, asks before risky actions";
    case 4:
      return "Level 4 of 5, mostly independent";
    default:
      return "Level 5 of 5, runs on its own";
  }
}

/** TrustBadge (brief §7.11): rendered only when the check really passed. */
export function TrustBadge({
  icon,
  label,
  explanation,
}: {
  icon: React.ReactNode;
  label: string;
  explanation: string;
}) {
  return (
    <Tooltip label={explanation}>
      <span
        tabIndex={0}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-pill bg-surface-2 px-3 py-1 type-footnote font-medium text-ink focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span aria-hidden className="text-ink-2">{icon}</span>
        {label}
      </span>
    </Tooltip>
  );
}

/** PricingLabel (brief §7.11): Footnote in secondary ink. */
export function PricingLabel({ agent }: { agent: Pick<AgentSummary, "pricing"> }) {
  return <span className="type-footnote text-ink-2">{agent.pricing.displayText}</span>;
}

export interface StatCell {
  label: string;
  value: React.ReactNode;
  sub?: string;
}

/** StatsStrip (brief §7.8): Caption label, Title 3 tabular value, hairline-separated. */
export function StatsStrip({ cells }: { cells: StatCell[] }) {
  return (
    <div
      role="group"
      aria-label="Agent statistics"
      tabIndex={0}
      className="shelf-scroll -mx-4 flex snap-x overflow-x-auto px-4 focus-visible:outline-2 focus-visible:outline-accent md:mx-0 md:px-0"
    >
      {cells.map((cell, i) => (
        <div
          key={cell.label}
          className={cn(
            "flex min-w-24 shrink-0 snap-start flex-col px-4 md:flex-1",
            i > 0 && "border-l border-line",
            i === 0 && "pl-0",
          )}
        >
          <span className="type-caption text-ink-2">{cell.label}</span>
          <span className="type-title-3 mt-0.5 [overflow-wrap:anywhere] tabular-nums">{cell.value}</span>
          {cell.sub ? (
            <span className="type-caption [overflow-wrap:anywhere] text-ink-2">{cell.sub}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
