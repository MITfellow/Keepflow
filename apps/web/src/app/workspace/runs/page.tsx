"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Play, Warning } from "phosphor-react";
import { useRuns } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl } from "@/components/ui/Controls";
import { SearchField } from "@/components/ui/FormFields";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { formatDuration, formatExactDate, formatMoney, formatRelative } from "@/lib/format";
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

const FILTERS = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "waiting_approval", label: "Waiting for you" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
] as const;

type FilterValue = (typeof FILTERS)[number]["value"];

/**
 * Runs list (brief §9.11): segmented filter, search, day-grouped rows,
 * pull-to-refresh on touch.
 */
export default function RunsPage() {
  const t = useTranslations("nav");
  const { toast } = useToast();
  const [filter, setFilter] = React.useState<FilterValue>("all");
  const [query, setQuery] = React.useState("");
  const runs = useRuns(filter === "all" ? undefined : filter);
  const touchY = React.useRef<number | null>(null);
  const refreshed = React.useRef(false);

  const items = React.useMemo(() => {
    const all = runs.data?.items ?? [];
    const q = query.trim().toLowerCase();
    const filtered = q
      ? all.filter((r) => `${r.taskTitle} ${r.agentName}`.toLowerCase().includes(q))
      : all;
    const groups = new Map<string, typeof filtered>();
    for (const r of filtered) {
      const day = r.startedAt.slice(0, 10);
      groups.set(day, [...(groups.get(day) ?? []), r]);
    }
    return [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [runs.data, query]);

  const onTouchStart = (e: React.TouchEvent) => {
    touchY.current = e.touches[0]?.clientY ?? null;
    refreshed.current = false;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (touchY.current === null || refreshed.current) return;
    const y = e.touches[0]?.clientY ?? 0;
    if (window.scrollY === 0 && y - touchY.current > 90) {
      refreshed.current = true;
      void runs.refetch();
      toast("Refreshed");
    }
  };

  return (
    <>
      <PageHeader title={t("runs")} />
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl
          label="Filter runs"
          options={FILTERS}
          value={filter}
          onChange={setFilter}
        />
        <div className="min-w-44 flex-1 sm:max-w-xs">
          <SearchField
            label="Search runs"
            placeholder="Search runs"
            value={query}
            onChange={setQuery}
            onCancel={() => setQuery("")}
          />
        </div>
      </div>

      <div
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        className="mt-4 flex flex-col"
      >
        {runs.isLoading ? (
          <div aria-hidden className="flex flex-col gap-3">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center gap-3">
                <Skeleton className="h-10 w-10 rounded-full" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-4 w-1/3" />
                </div>
              </div>
            ))}
          </div>
        ) : runs.isError ? (
          <StateBlock
            icon={<Warning size={64} weight="light" aria-hidden />}
            title="Runs could not load"
            body="Check your connection and try again."
            action={<Button variant="tonal" onClick={() => void runs.refetch()}>Retry</Button>}
          />
        ) : items.length === 0 ? (
          <StateBlock
            icon={<Play size={64} weight="light" aria-hidden />}
            title="No runs yet"
            body={query || filter !== "all" ? "Nothing matches. Try a different filter." : "When you run an agent, it shows up here with its cost and result."}
            action={
              query || filter !== "all" ? (
                <Button
                  variant="tonal"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  Show all runs
                </Button>
              ) : (
                <Button asChild variant="tonal">
                  <Link href="/agents">Browse agents</Link>
                </Button>
              )
            }
          />
        ) : (
          items.map(([day, dayRuns]) => (
            <section key={day} aria-label={formatExactDate(day)}>
              <h2 className="runs-day-header sticky z-sticky -mx-4 bg-bg px-4 py-2 type-footnote font-medium text-ink-2 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
                {formatExactDate(day)}
              </h2>
              <ul className="divide-y divide-line">
                {dayRuns.map((r) => (
                  <li key={r.id}>
                    <Link
                      href={`/runs/${r.id}`}
                      className="flex items-center gap-3 rounded-md py-3 focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      <AgentAvatar agentId={r.agentSlug} size={40} />
                      <span className="min-w-0 flex-1">
                        <span className="type-headline block truncate" title={r.taskTitle}>{r.taskTitle}</span>
                        <span className="type-footnote flex items-center gap-1.5 text-ink-2">
                          <span aria-hidden className={cn("block h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[r.status])} />
                          <span className={cn("shrink-0", r.status === "waiting_approval" && "font-medium text-ink")}>
                            {STATUS_LABEL[r.status]}
                          </span>
                          <span aria-hidden>·</span>
                          <span className="shrink-0" title={formatExactDate(r.startedAt)}>{formatRelative(r.startedAt)}</span>
                          <span aria-hidden>·</span>
                          <span className="min-w-0 truncate">{r.agentName}</span>
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="type-subhead block tabular-nums">{formatMoney(r.costMinor)}</span>
                        <span className="type-footnote block text-ink-2 tabular-nums">
                          {r.durationMs ? formatDuration(r.durationMs) : "—"}
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </>
  );
}
