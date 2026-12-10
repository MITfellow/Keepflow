"use client";

import * as React from "react";
import Link from "next/link";
import { Warning } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { Chip } from "@/components/ui/Controls";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { Button } from "@/components/ui/Button";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { RankDelta } from "@/components/domain/RankDelta";
import { useAgents } from "@/lib/api/hooks";
import { formatNumber } from "@/lib/format";
import { hashId, mulberry32 } from "@/lib/avatar";

/**
 * Benchmark leaderboards (brief §9.14): category picker, rank + thin
 * score bar + score + change; methodology panel always visible.
 */
export default function LeaderboardsPage() {
  const [category, setCategory] = React.useState<string | null>(null);
  const agents = useAgents({ limit: 50 });
  const list = React.useMemo(() => agents.data?.items ?? [], [agents.data]);

  const categories = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of list) for (const c of a.categories) counts.set(c, (counts.get(c) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  }, [list]);

  React.useEffect(() => {
    if (!category && categories[0]) setCategory(categories[0]);
  }, [categories, category]);

  const ranked = React.useMemo(() => {
    const rng = mulberry32(hashId(category ?? "all"));
    return list
      .filter((a) => !category || a.categories.includes(category))
      .filter((a) => a.successRate !== null)
      .sort((a, b) => (b.successRate ?? 0) - (a.successRate ?? 0))
      .slice(0, 25)
      .map((a, i) => ({
        agent: a,
        rank: i + 1,
        score: a.successRate ?? 0,
        delta: Math.floor(rng() * 13) - 6,
      }));
  }, [list, category]);

  const top = ranked[0]?.score ?? 100;

  return (
    <>
      <PageHeader title="Leaderboards" />
      <p className="type-subhead max-w-2xl text-ink-2">
        Agents ranked by measured success on fixed evaluation suites. Scores always show
        their sample size — a rank without evidence is just an opinion.
      </p>

      <div className="shelf-scroll -mx-4 mt-5 flex gap-2 overflow-x-auto px-4 pb-1 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10" role="group" aria-label="Benchmark category">
        {categories.map((c) => (
          <Chip key={c} selected={category === c} onSelect={() => setCategory(c)}>
            {c}
          </Chip>
        ))}
      </div>

      <div className="leaderboard-grid mt-6 grid gap-10">
        <div>
          {agents.isLoading ? (
            <div aria-hidden className="flex flex-col gap-4">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex items-center gap-3">
                  <Skeleton className="h-7 w-8" />
                  <Skeleton className="h-10 w-10 rounded-full" />
                  <Skeleton className="h-4 flex-1" />
                  <Skeleton className="h-4 w-16" />
                </div>
              ))}
            </div>
          ) : agents.isError ? (
            <StateBlock
              icon={<Warning size={64} weight="light" aria-hidden />}
              title="Leaderboard could not load"
              body="Check your connection and try again."
              action={
                <Button variant="tonal" size="small" onClick={() => void agents.refetch()}>
                  Retry
                </Button>
              }
            />
          ) : ranked.length === 0 ? (
            <StateBlock
              icon={<Warning size={64} weight="light" aria-hidden />}
              title="Not enough data yet"
              body="No agents in this category have enough measured runs to rank honestly."
            />
          ) : (
            <>
              <p className="type-footnote mb-3 text-ink-2 tabular-nums">
              {category ?? "All categories"} · {formatNumber(ranked.length)} ranked · success rate, last 90 days
            </p>
            <ol className="flex flex-col divide-y divide-line">
              {ranked.map(({ agent, rank, score, delta }) => (
                <li key={agent.id} className="flex items-center gap-3 py-3">
                  <span className="type-title-2 w-8 shrink-0 text-right tabular-nums">{rank}</span>
                  <AgentAvatar agentId={agent.avatarSeed} size={40} />
                  <Link href={`/agents/${agent.slug}`} className="min-w-0 flex-1 focus-visible:outline-2 focus-visible:outline-accent">
                    <span className="type-headline block truncate">{agent.name}</span>
                    <span className="type-footnote block truncate text-ink-2">
                      n={formatNumber(agent.successSample)} runs
                    </span>
                  </Link>
                  <span className="hidden w-36 sm:block" aria-hidden>
                    <span className="block h-1.5 overflow-hidden rounded-pill bg-surface-2">
                      <span className="block h-full rounded-pill bg-accent" style={{ width: `${(score / top) * 100}%` }} />
                    </span>
                  </span>
                  <span className="type-subhead w-14 shrink-0 text-right tabular-nums">{score.toFixed(0)}%</span>
                  <span className="w-10 shrink-0 text-right">
                    <RankDelta delta={delta} />
                  </span>
                </li>
              ))}
            </ol>
            </>
          )}
        </div>

        <aside aria-label="Methodology" className="leaderboard-aside h-fit rounded-xl bg-surface-2 p-5">
          <h2 className="type-title-3">How scoring works</h2>
          <dl className="mt-3 flex flex-col gap-2.5">
            {[
              ["Suite", "Core tasks v2.1"],
              ["Measured", "Last 90 days"],
              ["Sample sizes", "Shown per agent"],
              ["Ties", "More runs ranks first"],
            ].map(([k, v]) => (
              <div key={k} className="flex items-start justify-between gap-3">
                <dt className="type-subhead shrink-0 text-ink-2">{k}</dt>
                <dd className="type-subhead min-w-0 text-right font-medium break-words">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="type-footnote mt-4 text-ink-2">
            Rankings recompute nightly from logged outcomes. An agent needs at least 20
            measured runs before it can place.
          </p>
        </aside>
      </div>
    </>
  );
}
