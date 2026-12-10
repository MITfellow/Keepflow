"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Warning } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl } from "@/components/ui/Controls";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { Button } from "@/components/ui/Button";
import { AgentRow } from "@/components/domain/AgentRow";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { useCharts, useTeams, useTools } from "@/lib/api/hooks";
import type { ChartKind } from "@/lib/api/contract";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/cn";

const KINDS: Array<{ value: ChartKind; label: string }> = [
  { value: "free", label: "Free" },
  { value: "paid", label: "Paid" },
  { value: "trending", label: "Trending" },
  { value: "success_rate", label: "Highest success rate" },
  { value: "fastest", label: "Fastest" },
  { value: "cheapest", label: "Cheapest" },
];

import { RankDelta } from "@/components/domain/RankDelta";

type Entity = "agents" | "teams" | "tools";

/** Top Charts (brief §9.14): kind segmented control, entity toggle, ranked rows. */
export default function ChartsPage() {
  const t = useTranslations("nav");
  const tc = useTranslations("chartsPage");
  const [kind, setKind] = React.useState<ChartKind>("trending");
  const [entity, setEntity] = React.useState<Entity>("agents");
  const [visible, setVisible] = React.useState(24);
  const sentinelRef = React.useRef<HTMLDivElement>(null);

  const charts = useCharts(kind);
  const teams = useTeams();
  const tools = useTools();

  React.useEffect(() => {
    setVisible(24);
  }, [kind, entity]);

  React.useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => entries[0]?.isIntersecting && setVisible((v) => v + 24),
      { rootMargin: "600px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const agentItems = charts.data?.items ?? [];
  const teamItems = React.useMemo(
    () =>
      [...(teams.data?.items ?? [])]
        .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1))
        .map((team, i) => ({ ...team, rank: i + 1, rankDelta: ((i * 7) % 11) - 5 })),
    [teams.data],
  );
  const toolItems = React.useMemo(
    () =>
      [...(tools.data?.items ?? [])]
        .sort((a, b) => b.usedByCount - a.usedByCount)
        .map((tool, i) => ({ ...tool, rank: i + 1, rankDelta: ((i * 5) % 9) - 4 })),
    [tools.data],
  );

  const loading = entity === "agents" ? charts.isLoading : entity === "teams" ? teams.isLoading : tools.isLoading;
  const error = entity === "agents" ? charts.isError : entity === "teams" ? teams.isError : tools.isError;

  return (
    <>
      <PageHeader title={tc("topCharts")} />
      <div className="shelf-scroll -mx-4 flex items-center gap-3 overflow-x-auto px-4 pb-1 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
        <div className="shrink-0">
          <SegmentedControl
            label="Chart"
            options={KINDS}
            value={kind}
            onChange={(v) => setKind(v as ChartKind)}
          />
        </div>
        <div className="shrink-0">
          <SegmentedControl
            label="Kind"
            options={[
              { value: "agents", label: "Agents" },
              { value: "teams", label: "Teams" },
              { value: "tools", label: "Tools" },
            ]}
            value={entity}
            onChange={(v) => setEntity(v as Entity)}
          />
        </div>
      </div>
      <p className="type-footnote mt-3 text-ink-2 tabular-nums">
        {entity === "agents"
          ? `${formatNumber(agentItems.length)} agents · ${KINDS.find((k) => k.value === kind)?.label ?? kind} · updated today`
          : entity === "teams"
            ? `${formatNumber(teamItems.length)} teams · by rating`
            : `${formatNumber(toolItems.length)} tools · by agents using them`}
      </p>

      {loading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-center gap-4">
              <Skeleton className="h-7 w-8" />
              <Skeleton className="h-16 w-16 rounded-xl" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            </div>
          ))}
        </div>
      ) : error ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Chart could not load"
          body="Check your connection and try again."
          action={
            <Button variant="tonal" size="small" onClick={() => void (entity === "agents" ? charts.refetch() : entity === "teams" ? teams.refetch() : tools.refetch())}>
              Retry
            </Button>
          }
        />
      ) : (entity === "agents" ? agentItems : entity === "teams" ? teamItems : toolItems).length === 0 ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Nothing to chart yet"
          body="No published entries match this chart right now."
          action={<Button asChild variant="tonal"><Link href="/agents">Browse agents</Link></Button>}
        />
      ) : entity === "agents" ? (
        <ol className="mt-4 flex flex-col">
          {agentItems.slice(0, visible).map((agent) => (
            <li key={agent.id} className="flex items-center gap-3 border-b border-line py-1">
              <span className="type-title-2 w-10 shrink-0 text-right tabular-nums">{agent.rank}</span>
              <div className="min-w-0 flex-1">
                <AgentRow agent={agent} showHairline={false} />
              </div>
              <span className="shrink-0"><RankDelta delta={agent.rankDelta} /></span>
            </li>
          ))}
        </ol>
      ) : entity === "teams" ? (
        <ol className="mt-4 flex flex-col divide-y divide-line">
          {teamItems.slice(0, visible).map((team) => (
            <li key={team.id} className="flex items-center gap-3 py-3">
              <span className="type-title-2 w-10 shrink-0 text-right tabular-nums">{team.rank}</span>
              <span className="flex -space-x-2" aria-hidden>
                {team.members.slice(0, 3).map((m) => (
                  <AgentAvatar key={m.agentSlug} agentId={m.agentSlug} size={28} />
                ))}
              </span>
              <Link href={`/teams/${team.slug}`} className="min-w-0 flex-1 focus-visible:outline-2 focus-visible:outline-accent">
                <span className="type-headline block truncate">{team.name}</span>
                <span className="type-footnote block truncate text-ink-2">{team.summary}</span>
              </Link>
              <span className="shrink-0"><RankDelta delta={team.rankDelta} /></span>
            </li>
          ))}
        </ol>
      ) : (
        <ol className="mt-4 flex flex-col divide-y divide-line">
          {toolItems.slice(0, visible).map((tool) => (
            <li key={tool.id} className="flex items-center gap-3 py-3">
              <span className="type-title-2 w-10 shrink-0 text-right tabular-nums">{tool.rank}</span>
              <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-surface-2 type-headline">
                {tool.name[0]}
              </span>
              <Link href={`/tools/${tool.slug}`} className="min-w-0 flex-1 focus-visible:outline-2 focus-visible:outline-accent">
                <span className="type-headline block truncate">{tool.name}</span>
                <span className="type-footnote block truncate text-ink-2">{tool.tagline}</span>
              </Link>
              <span className="shrink-0"><RankDelta delta={tool.rankDelta} /></span>
            </li>
          ))}
        </ol>
      )}
      {!loading && !error && (entity === "agents" ? agentItems : entity === "teams" ? teamItems : toolItems).length > 0 ? (
        <p className="type-footnote mt-4 text-ink-2 tabular-nums">
          Showing{" "}
          {Math.min(visible, (entity === "agents" ? agentItems : entity === "teams" ? teamItems : toolItems).length)}{" "}
          of {(entity === "agents" ? agentItems : entity === "teams" ? teamItems : toolItems).length}
        </p>
      ) : null}
      <div ref={sentinelRef} aria-hidden className="h-px" />
      <span className="sr-only">{t("agents")}</span>
    </>
  );
}
