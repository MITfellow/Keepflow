"use client";

import Link from "next/link";
import { ArrowRight } from "phosphor-react";
import type { Team } from "@/lib/api/contract";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/cn";

/** Stacked avatar group with page-background ring (brief §6.2). */
export function TeamAvatarStack({
  slugs,
  size = 40,
  max = 4,
}: {
  slugs: string[];
  size?: 28 | 40 | 64 | 88;
  max?: number;
}) {
  const shown = slugs.slice(0, max);
  const extra = slugs.length - shown.length;
  return (
    <span className="inline-flex items-center" aria-hidden>
      {shown.map((slug, i) => (
        <span
          key={slug}
          className="rounded-full"
          style={{ marginLeft: i === 0 ? 0 : -Math.round(size * 0.25), boxShadow: "0 0 0 2px var(--bg)" }}
        >
          <AgentAvatar agentId={slug} size={size} />
        </span>
      ))}
      {extra > 0 ? (
        <span
          className="type-caption flex items-center justify-center rounded-full bg-surface-3 font-semibold"
          style={{ width: size, height: size, marginLeft: -Math.round(size * 0.25), boxShadow: "0 0 0 2px var(--bg)" }}
        >
          +{extra}
        </span>
      ) : null}
    </span>
  );
}

/**
 * TeamCard (brief §9.3): stacked avatars, name, one-line workflow with
 * arrow separators, cost per run, Add team action.
 */
export function TeamCard({ team, className }: { team: Team; className?: string }) {
  return (
    <article
      className={cn(
        "relative w-80 shrink-0 snap-start rounded-xl border border-line bg-surface p-5 transition-shadow duration-fast hover:shadow-e1 md:w-96",
        className,
      )}
    >
      <Link
        href={`/teams/${team.slug}`}
        aria-label={team.name}
        className="absolute inset-0 rounded-xl focus-visible:outline-2 focus-visible:outline-accent"
      />
      <TeamAvatarStack slugs={team.members.map((m) => m.agentSlug)} size={40} />
      <h3 className="type-title-2 mt-3">{team.name}</h3>
      <p className="type-subhead mt-1 line-clamp-2 text-ink-2">{team.summary}</p>
      <p className="type-footnote mt-3 flex flex-wrap items-center gap-1 text-ink-2">
        {team.members.slice(0, 4).map((m, i) => (
          <span key={m.agentSlug} className="inline-flex items-center gap-1">
            {i > 0 ? <ArrowRight size={12} aria-hidden /> : null}
            {m.role}
          </span>
        ))}
        {team.members.length > 4 ? <span>+{team.members.length - 4} more</span> : null}
      </p>
      <div className="mt-4 flex items-center justify-between gap-3">
        <span className="type-subhead tabular-nums text-ink-2">
          {formatMoney(team.costPerRunMinor)} per run
        </span>
        <span className="relative z-10">
          <Button asChild variant="tonal" size="small">
            <Link href={`/teams/${team.slug}`}>Add team</Link>
          </Button>
        </span>
      </div>
    </article>
  );
}
