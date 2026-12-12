"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, MagnifyingGlass, TrendUp, Warning, X } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { SearchField } from "@/components/ui/FormFields";
import { SegmentedControl, Chip, Slider } from "@/components/ui/Controls";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { AgentRow } from "@/components/domain/AgentRow";
import { AgentPreview } from "@/components/domain/AgentPreview";
import { ToolGlyphTile } from "@/components/domain/ToolRow";
import { useAgents, useAutocomplete, useSearch } from "@/lib/api/hooks";
import { api } from "@/lib/api/client";
import { useRecentSearches } from "@/lib/recent-searches";
import type { AgentSummary, SearchParams } from "@/lib/api/contract";
import { useAgentInstallState } from "@/lib/install-state";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/cn";

function Highlight({ text, query }: { text: string; query: string }) {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (!query || idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <span className="font-semibold">{text.slice(idx, idx + query.length)}</span>
      {text.slice(idx + query.length)}
    </>
  );
}

function useDebounced(value: string, ms: number): string {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Honest per-result state: Listed, Saved, and Waitlist are distinct.
 * Runnable is never claimed here — that is decided on the agent page.
 */
function ResultStatus({ agent }: { agent: AgentSummary }) {
  const install = useAgentInstallState(agent.id);
  const text =
    install.status === "ready"
      ? "Saved to your workspace"
      : install.status === "update"
        ? "Listed — an update is available in your workspace"
        : agent.waitlist
          ? "Waitlist — not yet open to add"
          : "Listed — review permissions and pricing before you add it";
  return (
    <p className="type-footnote mt-1 ml-20 flex items-center gap-1.5 text-ink-2">
      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {text}
    </p>
  );
}

const TRY_ASKING = [
  "An agent that triages my support inbox",
  "Summarize long documents with citations",
  "Watch prices and tell me when they drop",
  "Prepare my meeting briefs every morning",
];

export default function SearchPage() {
  const router = useRouter();
  const ts = useTranslations("searchPage");
  const searchParams = useSearchParams();
  const q = searchParams.get("q") ?? "";
  const type = (searchParams.get("type") as SearchParams["type"]) ?? "all";
  const sort = (searchParams.get("sort") as SearchParams["sort"]) ?? "relevance";

  const [draft, setDraft] = React.useState(q);
  const debounced = useDebounced(draft, 250);
  const [focused, setFocused] = React.useState(false);
  const [filtersOpen, setFiltersOpen] = React.useState(false);

  const recents = useRecentSearches((s) => s.queries);
  const addRecent = useRecentSearches((s) => s.add);
  const removeRecent = useRecentSearches((s) => s.remove);
  const clearRecents = useRecentSearches((s) => s.clear);

  const autocomplete = useAutocomplete(focused && !q ? debounced : "");
  const trending = useAgents({ sort: "rating", limit: 10 });

  const filterParams = React.useMemo(() => ({
    pricingModel: searchParams.get("pricing") as SearchParams["pricingModel"] | null,
    minRating: searchParams.get("minRating") ? Number(searchParams.get("minRating")) : undefined,
    verified: searchParams.get("verified") === "1" ? true : undefined,
    autonomy: searchParams.get("autonomy") ? Number(searchParams.get("autonomy")) : undefined,
    integration: searchParams.get("integration") ?? undefined,
    modelTier: (searchParams.get("tier") as SearchParams["modelTier"]) ?? undefined,
    maxCostMinor: searchParams.get("maxCost") ? Number(searchParams.get("maxCost")) : undefined,
    maxTaskSeconds: searchParams.get("maxSecs") ? Number(searchParams.get("maxSecs")) : undefined,
  }), [searchParams]);

  const results = useSearch(
    q
      ? ({
          q,
          type: (["all", "agents", "teams", "tools"] as const).includes(type as never) ? type : "all",
          sort,
          ...filterParams,
          pricingModel: filterParams.pricingModel ?? undefined,
        } satisfies SearchParams)
      : null,
  );
  const keepPrevious = results.data;

  const go = (next: string) => {
    const trimmed = next.trim();
    if (trimmed) addRecent(trimmed);
    router.push(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search");
  };

  const setParam = (updates: Record<string, string | null>) => {
    const sp = new URLSearchParams(searchParams.toString());
    for (const [k, v] of Object.entries(updates)) {
      if (v === null || v === "") sp.delete(k);
      else sp.set(k, v);
    }
    router.push(`/search?${sp.toString()}`);
  };

  const activeFilterCount = Object.values(filterParams).filter((v) => v !== undefined && v !== null).length;

  // ---------- Results mode ----------
  if (q) {
    const data = keepPrevious;
    const agentsShown = type === "all" || type === "agents" ? (data?.agents ?? []) : [];
    return (
      <>
        <PageHeader title="Search" />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            go(draft);
          }}
        >
          <SearchField
            label="Search"
            value={draft}
            onChange={setDraft}
            onCancel={() => { setDraft(""); router.push("/search"); }}
            placeholder="Search agents, teams, tools"
          />
        </form>

        <div className="mt-4 flex flex-wrap items-center gap-2 sm:gap-3">
          <div className="shelf-scroll min-w-0 max-w-full shrink-0 overflow-x-auto pb-0.5">
            <SegmentedControl
            label="Result type"
            options={[
              { value: "all", label: "All" },
              { value: "agents", label: "Agents" },
              { value: "teams", label: "Teams" },
              { value: "tools", label: "Tools" },
            ]}
            value={(["all", "agents", "teams", "tools"].includes(type ?? "") ? type : "all") as string}
            onChange={(v) => setParam({ type: v === "all" ? null : v })}
            />
          </div>
          <Button variant="tonal" size="small" onClick={() => setFiltersOpen(true)}>
            Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ""}
          </Button>
          <label className="relative inline-flex items-center">
            <span className="sr-only">Sort results</span>
            <select
              value={sort}
              onChange={(e) => setParam({ sort: e.target.value === "relevance" ? null : e.target.value })}
              className="h-11 appearance-none rounded-pill bg-surface-2 pr-4 pl-3 type-subhead font-medium focus:outline-none focus:ring-2 focus:ring-accent"
            >
              <option value="relevance">Best match</option>
              <option value="rating">Highest rated</option>
              <option value="success_rate">Success rate</option>
              <option value="newest">Newest</option>
              <option value="cheapest">Cheapest</option>
            </select>
          </label>
        </div>

        <p className="type-footnote mt-4 text-ink-2 tabular-nums" aria-live="polite">
          {results.isFetching && !data
            ? "Searching…"
            : ts("resultsFor", { count: data?.total ?? 0, q })}
        </p>

        {results.isError ? (
          <StateBlock
            icon={<Warning size={64} weight="light" aria-hidden />}
            title={ts("searchFailedTitle")}
            body={ts("searchFailedBody")}
            action={<Button variant="tonal" onClick={() => void results.refetch()}>Retry</Button>}
          />
        ) : results.isLoading && !data ? (
          <div aria-hidden className="mt-4 flex flex-col gap-4">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="flex items-center gap-4">
                <Skeleton className="h-16 w-16 rounded-xl" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-1/3" />
                  <Skeleton className="h-4 w-2/3" />
                </div>
              </div>
            ))}
          </div>
        ) : agentsShown.length === 0 && (data?.teams.length ?? 0) === 0 && (data?.tools.length ?? 0) === 0 ? (
          <StateBlock
            icon={<MagnifyingGlass size={64} weight="light" aria-hidden />}
            title={ts("noResultsTitle", { q })}
            body={ts("noResultsBody")}
            action={
              <span className="flex flex-wrap justify-center gap-2">
                {activeFilterCount > 0 ? (
                  <Button variant="tonal" onClick={() => setParam({ pricing: null, minRating: null, verified: null, autonomy: null, integration: null, tier: null, maxCost: null, maxSecs: null })}>
                    Clear filters
                  </Button>
                ) : null}
                <Button asChild variant="secondary">
                  <Link href="/agents">Browse agents</Link>
                </Button>
              </span>
            }
          />
        ) : (
          <div className="mt-2 flex flex-col gap-6">
            {agentsShown.map((agent) => (
              <div key={agent.id}>
                <AgentRow agent={agent} showHairline={false} />
                <ResultStatus agent={agent} />
                <div className="shelf-scroll -mx-4 mt-2 flex gap-3 overflow-x-auto px-4 pb-1 md:-mx-0 md:px-0">
                  {[0, 1, 2].map((i) => (
                    <AgentPreview key={i} seed={`${agent.avatarSeed}-${i}`} />
                  ))}
                </div>
              </div>
            ))}
            {(data?.teams ?? []).length > 0 && (type === "all" || type === "teams") ? (
              <section aria-label="Teams">
                <h2 className="type-title-3">Teams</h2>
                {(data?.teams ?? []).map((t) => (
                  <Link key={t.id} href={`/teams/${t.slug}`} className="type-body flex items-center justify-between gap-3 border-b border-line py-3 focus-visible:outline-2 focus-visible:outline-accent">
                    <span className="min-w-0 flex-1 truncate font-medium">{t.name}</span>
                    <span className="type-subhead shrink-0 text-ink-2 tabular-nums">{t.members.length} agents</span>
                  </Link>
                ))}
              </section>
            ) : null}
            {(data?.tools ?? []).length > 0 && (type === "all" || type === "tools") ? (
              <section aria-label="Tools">
                <h2 className="type-title-3">Tools</h2>
                {(data?.tools ?? []).map((t) => (
                  <Link key={t.id} href={`/tools/${t.slug}`} className="flex items-center gap-3 border-b border-line py-3 focus-visible:outline-2 focus-visible:outline-accent">
                    <ToolGlyphTile tool={t} size={40} />
                    <span className="min-w-0">
                      <span className="type-headline block truncate">{t.name}</span>
                      <span className="type-footnote block truncate text-ink-2">{t.tagline}</span>
                    </span>
                  </Link>
                ))}
              </section>
            ) : null}
          </div>
        )}

        <FiltersSheet
          open={filtersOpen}
          onClose={() => setFiltersOpen(false)}
          initial={filterParams}
          onApply={(next) => {
            setFiltersOpen(false);
            setParam({
              pricing: next.pricingModel ?? null,
              minRating: next.minRating !== undefined ? String(next.minRating) : null,
              verified: next.verified ? "1" : null,
              autonomy: next.autonomy !== undefined ? String(next.autonomy) : null,
              integration: next.integration ?? null,
              tier: next.modelTier ?? null,
              maxCost: next.maxCostMinor !== undefined ? String(next.maxCostMinor) : null,
              maxSecs: next.maxTaskSeconds !== undefined ? String(next.maxTaskSeconds) : null,
            });
          }}
          query={q}
        />
      </>
    );
  }

  // ---------- Idle / typing mode ----------
  const ac = autocomplete.data;
  const showSuggestions = focused && debounced.length > 0;
  return (
    <>
      <PageHeader title="Search" />
      <div className="relative">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            go(draft);
          }}
        >
          <div onFocus={() => setFocused(true)} onBlur={() => setTimeout(() => setFocused(false), 120)}>
            <SearchField
              label="Search"
              value={draft}
              onChange={setDraft}
              onCancel={() => setDraft("")}
              placeholder="Agents, teams, tools, publishers"
              autoFocus
            />
          </div>
        </form>

        {showSuggestions ? (
          <div className="absolute inset-x-0 top-full z-dropdown mt-2 rounded-lg border border-line bg-surface p-2 shadow-e2" role="listbox" aria-label="Suggestions">
            {autocomplete.isFetching && !ac ? (
              <p className="type-subhead px-2 py-1 text-ink-2">Searching…</p>
            ) : (
              <SuggestionGroups
                query={debounced}
                data={ac}
                onPick={(term) => go(term)}
              />
            )}
          </div>
        ) : null}
      </div>

      {recents.length > 0 ? (
        <section aria-label="Recent searches" className="mt-8">
          <div className="flex items-center justify-between">
            <h2 className="type-title-3">{ts("recent")}</h2>
            <button
              type="button"
              onClick={clearRecents}
              className="type-subhead inline-flex min-h-11 items-center px-2 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
            >
              {ts("clear")}
            </button>
          </div>
          <ul className="mt-2 divide-y divide-line">
            {recents.map((r) => (
              <li key={r} className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => go(r)}
                  className="type-body flex flex-1 items-center gap-3 py-3 text-left focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <Clock size={18} aria-hidden className="shrink-0 text-ink-2" />
                  <span className="min-w-0 flex-1 truncate">{r}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${r} from recent searches`}
                  onClick={() => removeRecent(r)}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <X size={15} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-label={ts("trending")} className="mt-10">
        <h2 className="type-title-3 flex items-center gap-2">
          <TrendUp size={20} aria-hidden className="text-ink-2" /> {ts("trending")}
        </h2>
        {trending.isLoading ? (
          <div aria-hidden className="mt-3 flex flex-col gap-4">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-4">
                <Skeleton className="h-7 w-8 shrink-0" />
                <Skeleton className="h-16 w-16 shrink-0 rounded-xl" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-1/3" />
                  <Skeleton className="h-4 w-2/3" />
                </div>
              </div>
            ))}
          </div>
        ) : (trending.data?.items ?? []).length === 0 ? (
          <p className="type-subhead mt-3 text-ink-2">Nothing trending yet.</p>
        ) : (
          <ol className="mt-3 flex flex-col divide-y divide-line">
            {(trending.data?.items ?? []).map((agent, i) => (
              <li key={agent.id} className="flex items-center gap-4 py-2.5">
                <span aria-hidden className="type-title-3 w-8 shrink-0 text-ink-2 tabular-nums">{i + 1}</span>
                <div className="min-w-0 flex-1">
                  <AgentRow agent={agent} showHairline={false} />
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-label="Try asking" className="mt-10">
        <h2 className="type-title-3">{ts("tryAsking")}</h2>
        <p className="type-subhead mt-1 text-ink-2">{ts("tryAskingSub")}</p>
        <div className="mt-3 flex flex-col gap-2">
          {TRY_ASKING.map((example) => (
            <button
              key={example}
              type="button"
              onClick={() => go(example)}
              className="rounded-lg bg-surface-2 px-4 py-3 text-left type-body transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
            >
              {example}
            </button>
          ))}
        </div>
      </section>
    </>
  );
}

function SuggestionGroups({
  query,
  data,
  onPick,
}: {
  query: string;
  data: Awaited<ReturnType<typeof api.autocomplete>> | undefined;
  onPick: (term: string) => void;
}) {
  if (!data) return null;
  const groups: Array<{ label: string; items: Array<{ name: string; term: string }> }> = [
    { label: "Agents", items: data.agents.map((x) => ({ name: x.name, term: x.name })) },
    { label: "Teams", items: data.teams.map((x) => ({ name: x.name, term: x.name })) },
    { label: "Tools", items: data.tools.map((x) => ({ name: x.name, term: x.name })) },
    { label: "Publishers", items: data.publishers.map((x) => ({ name: x.name, term: x.name })) },
    { label: "Use cases", items: data.useCases.map((x) => ({ name: x.name, term: x.name })) },
  ].filter((g) => g.items.length > 0);

  if (groups.length === 0) {
    return (
      <p className="type-subhead px-2 py-2 text-ink-2">
        No suggestions for “{query}”. Press Enter to search anyway.
      </p>
    );
  }

  return (
    <>
      {groups.map((g) => (
        <div key={g.label} className="mb-1">
          <p className="type-caption px-2 pt-1.5 pb-0.5 text-ink-2">{g.label}</p>
          {g.items.map((item) => (
            <button
              key={`${g.label}-${item.term}`}
              type="button"
              role="option"
              aria-selected={false}
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(item.term);
              }}
              className="type-body flex min-h-11 w-full min-w-0 items-center rounded-md px-2 py-1.5 text-left hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <span className="min-w-0 truncate">
                <Highlight text={item.name} query={query} />
              </span>
            </button>
          ))}
        </div>
      ))}
    </>
  );
}

function FiltersSheet({
  open,
  onClose,
  initial,
  onApply,
  query,
}: {
  open: boolean;
  onClose: () => void;
  initial: {
    pricingModel?: string | null;
    minRating?: number;
    verified?: boolean;
    autonomy?: number;
    integration?: string;
    modelTier?: string;
    maxCostMinor?: number;
    maxTaskSeconds?: number;
  };
  onApply: (next: {
    pricingModel?: string;
    minRating?: number;
    verified?: boolean;
    autonomy?: number;
    integration?: string;
    modelTier?: string;
    maxCostMinor?: number;
    maxTaskSeconds?: number;
  }) => void;
  query: string;
}) {
  const [pricing, setPricing] = React.useState<string | null>(initial.pricingModel ?? null);
  const [minRating, setMinRating] = React.useState(initial.minRating ?? 0);
  const [verified, setVerified] = React.useState(Boolean(initial.verified));
  const [autonomy, setAutonomy] = React.useState(initial.autonomy ?? 0);
  const [tier, setTier] = React.useState<string | null>(initial.modelTier ?? null);
  const [maxCost, setMaxCost] = React.useState(initial.maxCostMinor ?? 0);
  const [maxSecs, setMaxSecs] = React.useState(initial.maxTaskSeconds ?? 0);

  const candidate: SearchParams = {
    q: query,
    ...(pricing ? { pricingModel: pricing as SearchParams["pricingModel"] } : {}),
    ...(minRating > 0 ? { minRating } : {}),
    ...(verified ? { verified: true } : {}),
    ...(autonomy > 0 ? { autonomy } : {}),
    ...(tier ? { modelTier: tier as SearchParams["modelTier"] } : {}),
    ...(maxCost > 0 ? { maxCostMinor: maxCost } : {}),
    ...(maxSecs > 0 ? { maxTaskSeconds: maxSecs } : {}),
  };
  const countQuery = useQuery({
    queryKey: ["search-count", candidate],
    queryFn: () => api.search(candidate),
    enabled: open,
    placeholderData: (prev) => prev,
  });
  const count = countQuery.data?.total ?? 0;

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Filters"
      footer={
        <div className="flex flex-col-reverse justify-end gap-2 sm:flex-row">
          <Button
            variant="plain"
            className="w-full sm:mr-auto sm:w-auto"
            onClick={() => {
              setPricing(null);
              setMinRating(0);
              setVerified(false);
              setAutonomy(0);
              setTier(null);
              setMaxCost(0);
              setMaxSecs(0);
            }}
          >
            Clear all
          </Button>
          <Button variant="plain" className="w-full sm:w-auto" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            className="w-full sm:w-auto"
            onClick={() =>
              onApply({
                pricingModel: pricing ?? undefined,
                minRating: minRating > 0 ? minRating : undefined,
                verified: verified || undefined,
                autonomy: autonomy > 0 ? autonomy : undefined,
                modelTier: tier ?? undefined,
                maxCostMinor: maxCost > 0 ? maxCost : undefined,
                maxTaskSeconds: maxSecs > 0 ? maxSecs : undefined,
              })
            }
          >
            Show {formatNumber(count)} results
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        <div>
          <h3 className="type-subhead mb-2 font-semibold">Price model</h3>
          <div className="flex flex-wrap gap-2">
            {(
              [
                [null, "Any"],
                ["free", "Free"],
                ["per_run", "Pay per run"],
                ["subscription", "Subscription"],
                ["usage", "Usage"],
              ] as const
            ).map(([v, label]) => (
              <Chip key={label} selected={pricing === v} onSelect={() => setPricing(v)}>
                {label}
              </Chip>
            ))}
          </div>
        </div>
        <div className="border-t border-line pt-5">
          <h3 className="type-subhead mb-2 font-semibold">Minimum rating</h3>
          <div className="flex flex-wrap gap-2">
            {[0, 3, 4, 4.5].map((v) => (
              <Chip key={v} selected={minRating === v} onSelect={() => setMinRating(v)}>
                {v === 0 ? "Any" : `${v}+`}
              </Chip>
            ))}
          </div>
        </div>
        <div className="border-t border-line pt-5">
          <h3 className="type-subhead mb-2 font-semibold">Publisher</h3>
          <p className="type-footnote mb-2 text-ink-2">Only agents from verified publishers.</p>
          <div className="flex flex-wrap gap-2">
            <Chip selected={verified} onSelect={() => setVerified(!verified)}>
              Verified only
            </Chip>
          </div>
        </div>
        <div className="border-t border-line pt-5">
          <h3 className="type-subhead mb-2 font-semibold">Autonomy</h3>
          <div className="flex flex-wrap gap-2">
            {[0, 2, 3, 4, 5].map((v) => (
              <Chip key={v} selected={autonomy === v} onSelect={() => setAutonomy(v)}>
                {v === 0 ? "Any" : `Level ${v}`}
              </Chip>
            ))}
          </div>
        </div>
        <div className="border-t border-line pt-5">
          <h3 className="type-subhead mb-2 font-semibold">Model tier</h3>
          <div className="flex flex-wrap gap-2">
            {(
              [
                [null, "Any"],
                ["fast-small", "Fast"],
                ["balanced", "Balanced"],
                ["deep-reasoning", "Deep reasoning"],
              ] as const
            ).map(([v, label]) => (
              <Chip key={label} selected={tier === v} onSelect={() => setTier(v)}>
                {label}
              </Chip>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-5 border-t border-line pt-5">
        <Slider
          label="Max cost per task"
          value={maxCost}
          onValueChange={setMaxCost}
          min={0}
          max={200}
          step={5}
          formatValue={(v) => (v === 0 ? "Any" : `$${(v / 100).toFixed(2)}`)}
        />
        <Slider
          label="Max typical task time"
          value={maxSecs}
          onValueChange={setMaxSecs}
          min={0}
          max={600}
          step={30}
          formatValue={(v) => (v === 0 ? "Any" : `${v}s`)}
        />
        <p className={cn("type-footnote text-ink-2")}>
          Cost and speed filters use each agent’s measured averages.
        </p>
        </div>
      </div>
    </Sheet>
  );
}
