"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useQueries } from "@tanstack/react-query";
import { Check, Minus, Plus, Warning } from "phosphor-react";
import { useAgent } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { AddButton } from "@/components/ui/AddButton";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { SearchField } from "@/components/ui/FormFields";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { AutonomyMeter, autonomyLabel } from "@/components/domain/Trust";
import { idleLabelFor } from "@/components/domain/AgentRow";
import { useAgents } from "@/lib/api/hooks";
import { api } from "@/lib/api/client";
import type { AgentDetail } from "@/lib/api/contract";
import { formatDuration, formatMoney, formatNumber } from "@/lib/format";
import { cn } from "@/lib/cn";

/**
 * Compare (brief §9.13): up to three agents, sticky header + first
 * column, grouped rows. Best value = weight 600 + check, never color.
 */
export default function ComparePage() {
  return (
    <React.Suspense
      fallback={
        <div aria-hidden className="mt-2 flex flex-col gap-3">
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-64 w-full rounded-xl" />
          <span role="status" className="sr-only">Loading compare</span>
        </div>
      }
    >
      <CompareInner />
    </React.Suspense>
  );
}

function CompareInner() {
  const searchParams = useSearchParams();
  const tcp = useTranslations("comparePage");
  const ids = (searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);
  const [pickerOpen, setPickerOpen] = React.useState(false);

  if (ids.length === 0) {
    return (
      <>
        <PageHeader title={tcp("comparePageTitle")} />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title={tcp("nothingTitle")}
          body={tcp("nothingBody")}
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      </>
    );
  }

  return (
    <>
      <PageHeader title={tcp("comparePageTitle")} />
      <CompareTable slugs={ids} onAddAnother={() => setPickerOpen(true)} />
      <AddAgentSheet open={pickerOpen} onClose={() => setPickerOpen(false)} current={ids} />
    </>
  );
}

function CompareColumn({ slug }: { slug: string }) {
  const router = useRouter();
  const agent = useAgent(slug);
  if (agent.isLoading || !agent.data) {
    return (
      <div className="flex flex-col items-center gap-2 px-4 py-2" aria-hidden>
        <Skeleton className="h-16 w-16 rounded-xl" />
        <Skeleton className="h-4 w-24" />
      </div>
    );
  }
  const a = agent.data;
  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-2 px-4 py-2 text-center">
      <Link href={`/agents/${a.slug}`} className="rounded-xl focus-visible:outline-2 focus-visible:outline-accent" aria-label={a.name}>
        <AgentAvatar agentId={a.avatarSeed} size={64} />
      </Link>
      <p className="type-headline line-clamp-2 [overflow-wrap:anywhere]">{a.name}</p>
      <AddButton
        agentId={a.id}
        idleLabel={idleLabelFor(a)}
        reserveLabel="Join Waitlist"
        size="small"
        onAdd={() => router.push(`/agents/${a.slug}`)}
        onOpen={() => router.push(`/runs/new?agent=${a.slug}`)}
      />
    </div>
  );
}

function bestFlags(values: Array<number | null>, higherBetter: boolean): boolean[] {
  const present = values.filter((v): v is number => v !== null);
  if (present.length === 0) return values.map(() => false);
  const best = higherBetter ? Math.max(...present) : Math.min(...present);
  // Only mark when there is a real difference to mark.
  const distinct = new Set(present).size > 1;
  return values.map((v) => distinct && v === best);
}

function CompareTable({ slugs, onAddAnother }: { slugs: string[]; onAddAnother: () => void }) {
  const tcp = useTranslations("comparePage");
  const queries = useQueries({
    queries: slugs.map((slug) => ({
      queryKey: ["agent", slug],
      queryFn: () => api.agent(slug),
    })),
  });
  const loaded = queries.map((q) => q.data).filter(Boolean) as AgentDetail[];
  const allLoaded = queries.every((q) => q.data);

  if (!allLoaded) {
    return (
      <div aria-hidden className="mt-6 flex flex-col gap-3">
        <Skeleton className="h-28 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  const a = loaded;
  const currencyOf = (x: AgentDetail) => x.pricing.currency ?? "USD";
  const rows: Array<{
    group: string;
    label: string;
    values: React.ReactNode[];
    numeric?: Array<number | null>;
    higherBetter?: boolean;
  }> = [
    { group: "Overview", label: "Rating", numeric: a.map((x) => x.rating), higherBetter: true, values: a.map((x) => (x.rating === null ? "—" : x.rating.toFixed(1))) },
    { group: "Overview", label: "Success rate", numeric: a.map((x) => x.successRate), higherBetter: true, values: a.map((x) => (x.successRate === null ? `Not enough runs yet (n=${formatNumber(x.successSample)})` : `${x.successRate.toFixed(0)}% (n=${formatNumber(x.successSample)})`)) },
    { group: "Overview", label: "Avg task time", numeric: a.map((x) => x.avgTaskSeconds), higherBetter: false, values: a.map((x) => (x.avgTaskSeconds === null ? "—" : formatDuration(x.avgTaskSeconds * 1000))) },
    { group: "Overview", label: "Cost per task", numeric: a.map((x) => x.costPerTaskMinor), higherBetter: false, values: a.map((x) => (x.costPerTaskMinor === null ? x.pricing.displayText : formatMoney(x.costPerTaskMinor, currencyOf(x)))) },
    { group: "Overview", label: "Price model", values: a.map((x) => x.pricing.displayText) },
    { group: "Autonomy", label: "Level", values: a.map((x) => <AutonomyMeter key={x.id} level={x.autonomyLevel} label={autonomyLabel(x.autonomyLevel)} />) },
    { group: "Model tier", label: "Tier", values: a.map((x) => x.capabilityTier) },
    { group: "Languages", label: "Languages", values: a.map((x) => x.languages.map((l) => l.toUpperCase()).join(" · ")) },
    { group: "Last updated", label: "Updated", values: a.map((x) => x.updatedAt.slice(0, 10)) },
  ];

  const allScopes = [...new Set(a.flatMap((x) => x.permissions.map((p) => p.scope)))].sort();

  return (
    <>
      <p className="type-footnote mt-2 text-ink-2">
        Best value in each row is marked with a check. Success rates show their sample size (n).
      </p>
      <div className="mt-2">
        <div className="compare-scroll overflow-x-auto">
          <table className="compare-table w-full border-collapse">
            <caption className="sr-only">Agents compared side by side</caption>
          <thead>
            <tr className="border-b border-line">
              <th scope="col" className="compare-first-col p-3 text-left type-subhead font-medium text-ink-2">
                Agents
              </th>
              {a.map((x) => (
                <th key={x.id} scope="col" className="min-w-44 p-0 align-top">
                  <CompareColumn slug={x.slug} />
                </th>
              ))}
              {a.length < 3 ? (
                <th scope="col" className="min-w-44 p-3 align-top">
                  <button
                    type="button"
                    onClick={onAddAnother}
                    className="flex h-28 w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong type-subhead font-medium text-accent-text transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    <Plus size={20} aria-hidden /> {tcp("addAnother")}
                  </button>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const best = row.numeric ? bestFlags(row.numeric, row.higherBetter ?? true) : null;
              return (
                <tr key={`${row.group}-${row.label}`} className="border-b border-line">
                  <th scope="row" className="compare-first-col p-3 text-left align-top">
                    <span className="type-caption block text-ink-2">{row.group}</span>
                    <span className="type-subhead font-medium">{row.label}</span>
                  </th>
                  {row.values.map((v, i) => (
                    <td
                      key={i}
                      className={cn(
                        "type-body p-3 align-top tabular-nums",
                        best?.[i] && "font-semibold",
                      )}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        {v}
                        {best?.[i] ? <Check size={15} weight="bold" aria-hidden className="text-accent-text" /> : null}
                      </span>
                    </td>
                  ))}
                  {a.length < 3 ? <td /> : null}
                </tr>
              );
            })}

            <tr>
              <th scope="row" colSpan={a.length + 1 + (a.length < 3 ? 1 : 0)} className="compare-first-col p-3 text-left">
                <span className="type-title-3">Permissions</span>
              </th>
            </tr>
            {allScopes.map((scope) => (
              <tr key={scope} className="border-b border-line">
                <th scope="row" className="compare-first-col p-3 text-left align-top">
                  <span className="type-subhead font-medium">{scope}</span>
                </th>
                {a.map((x) => {
                  const perm = x.permissions.find((p) => p.scope === scope);
                  return (
                    <td key={x.id} className="p-3 align-top">
                      {perm ? (
                        <span className="inline-flex items-center gap-1.5 type-subhead">
                          <Check size={15} weight="bold" aria-hidden className="text-accent-text" />
                          {perm.risk} risk
                          <span
                            aria-hidden
                            className={cn(
                              "block h-1.5 w-1.5 rounded-full",
                              perm.risk === "low" ? "bg-success" : perm.risk === "medium" ? "bg-warning" : "bg-danger",
                            )}
                          />
                        </span>
                      ) : (
                        <Minus size={15} aria-hidden className="text-ink-3" />
                      )}
                    </td>
                  );
                })}
                {a.length < 3 ? <td /> : null}
              </tr>
            ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

function AddAgentSheet({
  open,
  onClose,
  current,
}: {
  open: boolean;
  onClose: () => void;
  current: string[];
}) {
  const tcp = useTranslations("comparePage");
  const [q, setQ] = React.useState("");
  const agents = useAgents({ q: q || undefined, limit: 12 });

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()} title={tcp("addAgentTitle")}>
      <SearchField label="Search agents to compare" value={q} onChange={setQ} onCancel={() => setQ("")} placeholder="Search by name" />
      <ul className="mt-4 flex flex-col divide-y divide-line">
        {(agents.data?.items ?? []).map((agent) => {
          const inCompare = current.includes(agent.slug);
          return (
            <li key={agent.id}>
              <Link
                href={`/compare?ids=${[...current, agent.slug].slice(0, 3).join(",")}`}
                aria-disabled={inCompare || undefined}
                onClick={(e) => {
                  if (inCompare) e.preventDefault();
                  else onClose();
                }}
                className={cn(
                  "flex items-center gap-3 py-2.5 focus-visible:outline-2 focus-visible:outline-accent",
                  inCompare && "opacity-40",
                )}
              >
                <AgentAvatar agentId={agent.avatarSeed} size={40} />
                <span className="min-w-0 flex-1">
                  <span className="type-headline block truncate">{agent.name}</span>
                  <span className="type-footnote block truncate text-ink-2">{agent.tagline}</span>
                </span>
                {inCompare ? <span className="type-footnote text-ink-2">Added</span> : <Plus size={18} aria-hidden className="text-accent-text" />}
              </Link>
            </li>
          );
        })}
      </ul>
      {agents.isLoading ? (
        <p className="type-subhead mt-4 text-ink-2">Searching…</p>
      ) : agents.isError ? (
        <p className="type-subhead mt-4 text-ink-2">Could not search agents. Close this and try again.</p>
      ) : (agents.data?.items.length ?? 0) === 0 ? (
        <p className="type-subhead mt-4 text-ink-2">No agents match your search. Try a different name.</p>
      ) : null}
    </Sheet>
  );
}
