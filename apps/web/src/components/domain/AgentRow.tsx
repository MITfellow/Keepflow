"use client";

import * as React from "react";
import Link from "next/link";
import { Star } from "phosphor-react";
import type { AgentSummary } from "@/lib/api/contract";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { AddButton } from "@/components/ui/AddButton";
import { useToast } from "@/components/ui/Feedback";
import { formatCount, formatRating } from "@/lib/format";
import { cn } from "@/lib/cn";
import dynamic from "next/dynamic";

// Loaded on demand: the hire flow appears only when requested.
const InstallSheetForSlug = dynamic(
  () => import("./InstallSheet").then((m) => m.InstallSheetForSlug),
  { ssr: false },
);

/** Idle AddButton label from pricing (brief §7.2). */
export function idleLabelFor(agent: Pick<AgentSummary, "pricing" | "waitlist">): string {
  if (agent.waitlist) return "Join Waitlist";
  switch (agent.pricing.model) {
    case "free":
      return "Add";
    case "per_run":
      return "Hire";
    case "subscription":
      return "Subscribe";
    case "usage":
      return "Hire";
  }
}

/**
 * AgentRow (brief §7.3): 64px avatar, name, tagline, meta; trailing
 * AddButton as a separate target; whole row opens the agent page via a
 * stretched link. Min height 72px; hairline inset to text start.
 */
export function AgentRow({
  agent,
  showHairline = true,
  className,
}: {
  agent: AgentSummary;
  showHairline?: boolean;
  className?: string;
}) {
  const [installOpen, setInstallOpen] = React.useState(false);
  const { toast } = useToast();
  return (
    <div className={cn("group relative", className)}>
      <div className="row-min-h flex items-center gap-4 py-3">
        <AgentAvatar agentId={agent.avatarSeed} size={64} />
        <div className="min-w-0 flex-1">
          <p className="type-headline truncate">{agent.name}</p>
          <p className="type-subhead row-tagline line-clamp-2 text-ink-2">{agent.tagline}</p>
          <p className="type-footnote flex items-center gap-1 text-ink-2">
            {agent.rating !== null ? (
              <span className="inline-flex shrink-0 items-center gap-1">
                <Star size={12} weight="fill" aria-hidden className="text-ink" />
                <span className="tabular-nums">{formatRating(agent.rating)}</span>
                <span aria-hidden>·</span>
                <span className="tabular-nums">{formatCount(agent.ratingCount)}</span>
                <span aria-hidden>·</span>
              </span>
            ) : null}
            <span className="min-w-0 truncate">{agent.categories[0]}</span>
            <span aria-hidden className="shrink-0">·</span>
            <span className="shrink-0">{agent.pricing.displayText}</span>
          </p>
        </div>
        <div className="relative z-10 shrink-0">
          <AddButton
            agentId={agent.id}
            idleLabel={idleLabelFor(agent)}
            reserveLabel="Join Waitlist"
            microLabel={agent.includedWithPlus ? "Included with Plus" : undefined}
            onAdd={() =>
              agent.waitlist
                ? toast("Added to the waitlist. We'll email you when it opens.")
                : setInstallOpen(true)
            }
          />
        </div>
      </div>
      <Link
        href={`/agents/${agent.slug}`}
        aria-label={agent.name}
        className="absolute inset-0 rounded-md focus-visible:outline-2 focus-visible:outline-accent"
      />
      {showHairline ? (
        <div aria-hidden className="ml-20 border-b border-line" />
      ) : null}
      {installOpen ? (
        <InstallSheetForSlug slug={agent.slug} open={installOpen} onClose={() => setInstallOpen(false)} />
      ) : null}
    </div>
  );
}
