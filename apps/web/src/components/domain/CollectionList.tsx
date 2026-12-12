"use client";

import * as React from "react";
import Link from "next/link";
import { CaretDown, Warning } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentRow } from "@/components/domain/AgentRow";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { useAgents } from "@/lib/api/hooks";
import type { AgentSummary } from "@/lib/api/contract";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/cn";

type SortKey = "relevance" | "rating" | "success_rate" | "newest" | "cheapest";

const SORT_LABELS: Record<SortKey, string> = {
  relevance: "Featured",
  rating: "Highest rated",
  success_rate: "Success rate",
  newest: "Newest",
  cheapest: "Cheapest",
};

function applySort(items: AgentSummary[], sort: SortKey): AgentSummary[] {
  const arr = [...items];
  switch (sort) {
    case "rating":
      arr.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1));
      break;
    case "success_rate":
      arr.sort((a, b) => (b.successRate ?? -1) - (a.successRate ?? -1));
      break;
    case "newest":
      arr.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      break;
    case "cheapest":
      arr.sort((a, b) => (a.costPerTaskMinor ?? 1e9) - (b.costPerTaskMinor ?? 1e9));
      break;
  }
  return arr;
}

export function CollectionList({
  title,
  items,
  loading,
  error,
  onRetry,
  categoryChips,
  activeCategory,
}: {
  title: string;
  items: AgentSummary[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  categoryChips?: string[];
  activeCategory?: string;
}) {
  const [sort, setSort] = React.useState<SortKey>("relevance");
  const [visible, setVisible] = React.useState(24);
  const sorted = React.useMemo(() => applySort(items, sort), [items, sort]);
  const shown = sorted.slice(0, visible);
  const sentinelRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) setVisible((v) => v + 24);
      },
      { rootMargin: "600px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <>
      <PageHeader title={title} />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <p className="type-subhead text-ink-2">
          {loading ? "…" : `${formatNumber(items.length)} ${items.length === 1 ? "agent" : "agents"}`}
        </p>
        <label className="relative inline-flex items-center">
          <span className="sr-only">Sort agents</span>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
            className="min-h-11 appearance-none rounded-pill bg-surface-2 pr-9 pl-4 type-subhead font-medium text-ink focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
              <option key={k} value={k}>
                {SORT_LABELS[k]}
              </option>
            ))}
          </select>
          <CaretDown size={16} aria-hidden className="pointer-events-none absolute right-3 text-ink-2" />
        </label>
      </div>

      {categoryChips && categoryChips.length > 0 ? (
        <div className="shelf-scroll -mx-4 mt-4 flex gap-2 overflow-x-auto px-4 pb-1 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
          {categoryChips.map((c) => {
            const slug = c.toLowerCase().replace(/[^a-z0-9]+/g, "-");
            const isActive = activeCategory === slug;
            return (
              <Link
                key={c}
                href={`/agents/categories/${slug}`}
                aria-current={isActive ? "true" : undefined}
                className={cn(
                  "inline-flex min-h-11 shrink-0 items-center rounded-pill px-4 type-subhead font-medium whitespace-nowrap transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
                  isActive ? "bg-ink text-bg" : "bg-surface-2 text-ink hover:bg-surface-3",
                )}
              >
                {c}
              </Link>
            );
          })}
        </div>
      ) : null}

      {error ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="This list could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={onRetry}>Retry</Button>}
        />
      ) : loading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="row-min-h flex items-center gap-4">
              <Skeleton className="h-16 w-16 rounded-xl" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-4 w-2/3" />
              </div>
              <Skeleton className="h-11 w-20 rounded-pill" />
            </div>
          ))}
        </div>
      ) : shown.length === 0 ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Nothing here yet"
          body="No agents match this collection right now. Check back soon."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      ) : (
        <div className={cn("mt-4 grid gap-x-8", "md:grid-cols-2")}>
          {shown.map((agent, i) => (
            <AgentRow key={agent.id} agent={agent} showHairline={i < shown.length - 1} />
          ))}
        </div>
      )}
      {shown.length > 0 && shown.length < items.length ? (
        <p className="type-footnote mt-4 text-ink-2 tabular-nums">
          Showing {formatNumber(shown.length)} of {formatNumber(items.length)} agents — keep scrolling for more.
        </p>
      ) : null}
      <div ref={sentinelRef} aria-hidden className="h-px" />
    </>
  );
}

export function useCollectionAgents(slug: string, kind: "collection" | "category") {
  const query = useAgents({ limit: 50 });
  const list = React.useMemo(() => query.data?.items ?? [], [query.data]);
  const items = React.useMemo(() => {
    const byRating = (a: AgentSummary, b: AgentSummary) => (b.rating ?? -1) - (a.rating ?? -1);
    if (kind === "category") {
      return list.filter((a) =>
        a.categories.some((c) => c.toLowerCase().replace(/[^a-z0-9]+/g, "-") === slug),
      );
    }
    switch (slug) {
      case "favorites":
        return list.filter((a) => (a.rating ?? 0) >= 4.5).sort(byRating);
      case "verified":
        return list.filter((a) => a.publisher.verified);
      case "editors-choice":
        return [...list].sort((a, b) => (b.successRate ?? -1) - (a.successRate ?? -1));
      case "free":
        return list.filter((a) => a.pricing.model === "free").sort(byRating);
      case "new":
        return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      case "paid":
        return list.filter((a) => a.pricing.model !== "free").sort(byRating);
      case "per-task":
        return list.filter((a) => a.pricing.model === "usage" || a.pricing.model === "per_run").sort(byRating);
      case "success":
        return [...list].sort((a, b) => (b.successRate ?? -1) - (a.successRate ?? -1));
      case "fastest":
        return list.filter((a) => a.avgTaskSeconds != null).sort((a, b) => (a.avgTaskSeconds ?? 1e9) - (b.avgTaskSeconds ?? 1e9));
      case "cheapest":
        return [...list].sort((a, b) => (a.costPerTaskMinor ?? 1e9) - (b.costPerTaskMinor ?? 1e9));
      case "gems":
        return list.filter((a) => a.ratingCount < 200 && a.rating !== null).sort(byRating);
      default:
        return list;
    }
  }, [list, slug, kind]);

  const categories = React.useMemo(() => {
    const seen = new Set<string>();
    for (const a of list) for (const c of a.categories) seen.add(c);
    return [...seen];
  }, [list]);

  return { items, categories, loading: query.isLoading, error: query.isError, refetch: query.refetch };
}
