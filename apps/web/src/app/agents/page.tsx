"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { PageHeader } from "@/components/shell/AppShell";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { Shelf } from "@/components/patterns/Shelf";
import { AgentCard } from "@/components/domain/AgentCard";
import { RowShelf } from "@/components/domain/RowShelf";
import { AgentRow } from "@/components/domain/AgentRow";
import { Chip } from "@/components/ui/Controls";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { useAgents } from "@/lib/api/hooks";
import { Warning } from "phosphor-react";
import { Button } from "@/components/ui/Button";
import type { AgentSummary } from "@/lib/api/contract";
import { formatNumber } from "@/lib/format";

type FilterLabelKey = "verified" | "free" | "payPerRun" | "subscription" | "autonomous" | "asksBeforeActing" | "usesBrowser" | "runsCode";

type FilterKey =
  | "verified"
  | "free"
  | "per_run"
  | "subscription"
  | "autonomous"
  | "asks"
  | "browser"
  | "code";

const FILTERS: Array<{ key: FilterKey; labelKey: FilterLabelKey }> = [
  { key: "verified", labelKey: "verified" },
  { key: "free", labelKey: "free" },
  { key: "per_run", labelKey: "payPerRun" },
  { key: "subscription", labelKey: "subscription" },
  { key: "autonomous", labelKey: "autonomous" },
  { key: "asks", labelKey: "asksBeforeActing" },
  { key: "browser", labelKey: "usesBrowser" },
  { key: "code", labelKey: "runsCode" },
];

function matches(agent: AgentSummary, active: Set<FilterKey>): boolean {
  for (const f of active) {
    switch (f) {
      case "verified":
        if (!agent.publisher.verified) return false;
        break;
      case "free":
        if (agent.pricing.model !== "free") return false;
        break;
      case "per_run":
        if (agent.pricing.model !== "per_run" && agent.pricing.model !== "usage") return false;
        break;
      case "subscription":
        if (agent.pricing.model !== "subscription") return false;
        break;
      case "autonomous":
        if (agent.autonomyLevel < 4) return false;
        break;
      case "asks":
        if (agent.autonomyLevel > 2) return false;
        break;
      case "browser":
        if (!(agent.toolsUsed ?? []).includes("browser")) return false;
        break;
      case "code":
        if (agent.runtimeKind !== "code") return false;
        break;
    }
  }
  return true;
}

export default function AgentsPage() {
  const t = useTranslations("nav");
  const a = useTranslations("agents");
  const ta = useTranslations("agentsPage");
  const [active, setActive] = React.useState<Set<FilterKey>>(new Set());
  const agents = useAgents({ limit: 50 });
  const list = React.useMemo(() => agents.data?.items ?? [], [agents.data]);

  const toggle = (key: FilterKey) =>
    setActive((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const categories = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of list) {
      const c = agent.categories[0];
      if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    return [...counts.entries()].sort((x, y) => y[1] - x[1]).map(([name]) => name);
  }, [list]);

  const visibleFilters = FILTERS.filter((f) => list.some((agent) => matches(agent, new Set([f.key]))));
  const filtered = list.filter((agent) => matches(agent, active));
  const filtering = active.size > 0;

  const byRating = (x: AgentSummary, y: AgentSummary) => (y.rating ?? -1) - (x.rating ?? -1);
  const shelves: Array<{ title: string; href: string; data: AgentSummary[] }> = [
    { title: a("newWeLove"), href: "/agents/collections/new", data: [...list].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)).slice(0, 9) },
    { title: a("topFree"), href: "/agents/collections/free", data: list.filter((x) => x.pricing.model === "free").sort(byRating).slice(0, 9) },
    { title: a("topPaid"), href: "/agents/collections/paid", data: list.filter((x) => x.pricing.model !== "free").sort(byRating).slice(0, 9) },
    { title: a("payPerTask"), href: "/agents/collections/per-task", data: list.filter((x) => x.pricing.model === "usage" || x.pricing.model === "per_run").sort(byRating).slice(0, 9) },
    { title: a("highestSuccess"), href: "/agents/collections/success", data: [...list].sort((x, y) => (y.successRate ?? -1) - (x.successRate ?? -1)).slice(0, 9) },
    { title: a("fastest"), href: "/agents/collections/fastest", data: list.filter((x) => x.avgTaskSeconds != null).sort((x, y) => (x.avgTaskSeconds ?? 1e9) - (y.avgTaskSeconds ?? 1e9)).slice(0, 9) },
    { title: a("lowestCost"), href: "/agents/collections/cheapest", data: [...list].sort((x, y) => (x.costPerTaskMinor ?? 1e9) - (y.costPerTaskMinor ?? 1e9)).slice(0, 9) },
    { title: a("hiddenGems"), href: "/agents/collections/gems", data: list.filter((x) => x.ratingCount < 200 && x.rating !== null).sort(byRating).slice(0, 9) },
  ];
  const visibleShelves = agents.isLoading ? shelves : shelves.filter((s) => s.data.length > 0);

  return (
    <>
      <PageHeader title={t("agents")} />

      {/* Hero carousel */}
      {agents.isLoading || list.length > 0 ? (
        <Shelf label="Featured agents">
          {agents.isLoading
            ? [0, 1, 2].map((i) => (
                <Skeleton key={i} className="aspect-card-media w-80 shrink-0 rounded-xl md:w-96" />
              ))
            : list.slice(0, 5).map((agent) => (
                <AgentCard key={agent.id} agent={agent} label="Featured" />
              ))}
        </Shelf>
      ) : (
        <p className="type-subhead rounded-lg border border-line bg-surface-2 px-4 py-3 text-ink-2">
          No agents yet. Check back soon.
        </p>
      )}

      {/* Browse by use case — two chip rows */}
      <section className="mt-10" aria-label={a("browseUseCase")}>
        <h2 className="type-title-2">{a("browseUseCase")}</h2>
        {categories.length > 0 ? (
          <div className="shelf-scroll -mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-1 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
            {categories.slice(0, 8).map((c) => (
              <Link
                key={c}
                href={`/agents/categories/${encodeURIComponent(c.toLowerCase().replace(/[^a-z0-9]+/g, "-"))}`}
                className="inline-flex min-h-11 shrink-0 items-center rounded-pill bg-surface-2 px-4 type-subhead font-medium whitespace-nowrap transition-colors duration-fast hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
              >
                {c}
              </Link>
            ))}
          </div>
        ) : null}
        {categories.length > 8 ? (
          <div className="shelf-scroll -mx-4 mt-2 flex gap-2 overflow-x-auto px-4 pb-1 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
            {categories.slice(8).map((c) => (
              <Link
                key={c}
                href={`/agents/categories/${encodeURIComponent(c.toLowerCase().replace(/[^a-z0-9]+/g, "-"))}`}
                className="inline-flex min-h-11 shrink-0 items-center rounded-pill bg-surface-2 px-4 type-subhead font-medium whitespace-nowrap transition-colors duration-fast hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
              >
                {c}
              </Link>
            ))}
          </div>
        ) : null}
      </section>

      {/* Sticky filter bar */}
      {visibleFilters.length > 0 ? (
        <div className="filter-sticky sticky z-sticky -mx-4 mt-8 bg-bg/80 px-4 py-3 backdrop-blur-xl md:-mx-6 md:px-6 lg:-mx-10 lg:px-10" style={{ backdropFilter: "blur(20px) saturate(180%)" }}>
          <div className="shelf-scroll flex gap-2 overflow-x-auto pb-0.5" role="group" aria-label="Agent filters">
            {visibleFilters.map((f) => (
              <span key={f.key} className="shrink-0">
                <Chip selected={active.has(f.key)} onSelect={() => toggle(f.key)}>
                  {ta(f.labelKey)}
                </Chip>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {agents.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Agents could not load"
          body="The catalog failed to load. Check your connection and try again."
          action={<Button variant="tonal" onClick={() => agents.refetch()}>Retry</Button>}
        />
      ) : filtering ? (
        <section aria-label="Filtered agents" className="mt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="type-subhead text-ink-2 tabular-nums">
              {ta("agentsCount", { count: filtered.length })}
            </p>
            <Button variant="plain" size="small" onClick={() => setActive(new Set())}>
              {ta("clearFilters")}
            </Button>
          </div>
          {filtered.length === 0 ? (
            <StateBlock
              icon={<Warning size={64} weight="light" aria-hidden />}
              title={ta("noMatchTitle")}
              body={ta("noMatchBody")}
              action={<Button variant="tonal" onClick={() => setActive(new Set())}>{ta("clearFilters")}</Button>}
            />
          ) : (
            <div className="mt-2 grid gap-x-8 md:grid-cols-2">
              {filtered.map((agent, i) => (
                <AgentRow key={agent.id} agent={agent} showHairline={i < filtered.length - 1} />
              ))}
            </div>
          )}
        </section>
      ) : (
        <>
          {visibleShelves.map((shelf, i) => (
            <section key={shelf.title} className="mt-10" aria-label={shelf.title}>
              <SectionHeader title={shelf.title} seeAllHref={shelf.href} first={i === 0} />
              {agents.isLoading ? (
                <div aria-hidden className="flex flex-col gap-4">
                  {[0, 1, 2].map((r) => (
                    <div key={r} className="flex items-center gap-4">
                      <Skeleton className="h-16 w-16 rounded-xl" />
                      <div className="flex flex-1 flex-col gap-2">
                        <Skeleton className="h-4 w-1/3" />
                        <Skeleton className="h-4 w-2/3" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <RowShelf label={shelf.title} agents={shelf.data} />
              )}
            </section>
          ))}
        </>
      )}
    </>
  );
}
