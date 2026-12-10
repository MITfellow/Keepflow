"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useQuery, useQueries } from "@tanstack/react-query";
import { Warning } from "phosphor-react";
import { useAgents, useTeam } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { WorkflowDiagram } from "@/components/domain/WorkflowDiagram";
import { TeamAvatarStack } from "@/components/domain/TeamCard";
import { AgentRow } from "@/components/domain/AgentRow";
import { PermissionGroups } from "@/components/domain/Permissions";
import { RunTimeline } from "@/components/domain/RunTimeline";
import { api } from "@/lib/api/client";
import { initialRunState, reduceRunEvent } from "@/lib/run-reducer";
import { formatMoney, formatNumber } from "@/lib/format";
import type { AgentDetail, PermissionScope } from "@/lib/api/contract";
import { cn } from "@/lib/cn";

/**
 * Team detail (brief §9.3): stacked-avatar header, full-width workflow
 * diagram, roles, combined permissions (with owning agents), sample run.
 */
export default function TeamDetailPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const team = useTeam(slug);
  const agents = useAgents({ limit: 50 });
  const [installOpen, setInstallOpen] = React.useState(false);

  const t = team.data;
  const bySlug = React.useMemo(
    () => new Map((agents.data?.items ?? []).map((a) => [a.slug, a])),
    [agents.data],
  );

  // Sample run: fold the first member's sample script (read-only).
  const firstSlug = t?.members[0]?.agentSlug ?? "";
  const sample = useQuery({
    queryKey: ["sample-run", firstSlug],
    queryFn: () => api.sampleRun(firstSlug),
    enabled: Boolean(firstSlug),
  });
  const sampleState = React.useMemo(() => {
    const events = (sample.data?.events ?? []) as unknown as Array<{
      delayMs: number;
      event: import("@/lib/api/contract").RunEvent;
    }>;
    return events.reduce((s, x) => reduceRunEvent(s, x.event), initialRunState);
  }, [sample.data]);

  // Combined permissions need detail records (summaries lack scopes).
  // Hooks stay above the loading/error guards (rules of hooks).
  const memberDetails = useQueries({
    queries: (t?.members ?? []).map((m) => ({
      queryKey: ["agent", m.agentSlug],
      queryFn: () => api.agent(m.agentSlug),
      enabled: Boolean(t),
    })),
  });
  const detailBySlug = React.useMemo(() => {
    const map = new Map<string, AgentDetail>();
    for (const q of memberDetails) {
      if (q.data) map.set(q.data.slug, q.data);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberDetails.map((q) => q.dataUpdatedAt).join(",")]);

  if (team.isLoading) {
    return (
      <>
        <PageHeader title="Team" />
        <div aria-hidden className="flex flex-col gap-4">
          <Skeleton className="h-20 w-48 rounded-xl" />
          <Skeleton className="h-9 w-1/3" />
          <Skeleton className="workflow-h w-full rounded-xl" />
        </div>
      </>
    );
  }

  if (team.isError || !t) {
    return (
      <>
        <PageHeader title="Team" />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="We can't find that team"
          body="It may have been retired. Browse teams to find another combination."
          action={
            <Button asChild variant="tonal">
              <Link href="/teams">Browse teams</Link>
            </Button>
          }
        />
      </>
    );
  }

  // Combined permissions: union by scope+pattern, track owning agents.
  const merged = new Map<string, PermissionScope & { owners: string[] }>();
  for (const m of t?.members ?? []) {
    const agent = detailBySlug.get(m.agentSlug);
    for (const p of agent?.permissions ?? []) {
      const key = `${p.scope}:${p.resourcePattern}`;
      const existing = merged.get(key);
      if (existing) existing.owners.push(m.agentSlug);
      else merged.set(key, { ...p, owners: [m.agentSlug] });
    }
  }
  const mergedList = [...merged.values()];

  return (
    <>
      <PageHeader title={t.name} hideExpandedTitle />
      <header className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
        <TeamAvatarStack slugs={t.members.map((m) => m.agentSlug)} size={88} max={4} />
        <div className="min-w-0 flex-1">
          <h1 className="type-large-title">{t.name}</h1>
          <p className="type-body mt-1 max-w-2xl text-ink-2">{t.summary}</p>
          <p className="type-footnote mt-2 tabular-nums text-ink-2">
            {formatMoney(t.costPerRunMinor)} estimated per run · {t.members.length} agents ·{" "}
            {t.rating === null ? "not enough ratings yet" : `${t.rating.toFixed(1)} from ${formatNumber(t.ratingCount)} ratings`}
          </p>
          <div className="mt-4">
            <Button variant="primary" size="large" onClick={() => setInstallOpen(true)}>
              Add team
            </Button>
          </div>
        </div>
      </header>

      <section aria-label="Workflow" className="mt-10">
        <SectionHeader title="How they pass work" first />
        <WorkflowDiagram team={t} />
      </section>

      <section aria-label="Roles" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">Roles</h2>
        <p className="type-subhead mt-1 max-w-2xl text-ink-2">
          Each agent&rsquo;s job in the team, in the order work passes through them.
        </p>
        <div className="mt-3 max-w-2xl">
          {t.members.map((m, i) => {
            const agent = bySlug.get(m.agentSlug);
            if (!agent) return null;
            return (
              <div key={m.agentSlug}>
                <div className="flex items-center justify-between gap-3 pt-3">
                  <span aria-hidden className="type-mono text-ink-3 tabular-nums">
                    {i + 1}.
                  </span>
                  <span className="type-caption rounded-pill bg-surface-2 px-2.5 py-1 font-medium text-ink-2">
                    {m.role}
                  </span>
                </div>
                <AgentRow agent={agent} showHairline={i < t.members.length - 1} />
              </div>
            );
          })}
        </div>
      </section>

      <section aria-label="Combined permissions" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">Combined permissions</h2>
        <p className="type-subhead mt-1 max-w-2xl text-ink-2">
          Everything the team needs, merged. Small avatars show which agents need each scope.
        </p>
        <div className="mt-4 max-w-3xl">
          <PermissionGroups
            permissions={mergedList}
          />
          <ul className="mt-3 flex flex-col gap-1.5" aria-label="Scope owners">
            {mergedList.slice(0, 12).map((p) => (
              <li key={`${p.scope}:${p.resourcePattern}`} className="type-footnote flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-2">
                <code className="type-mono min-w-0 break-all">{p.scope}</code>
                <span className="flex shrink-0 -space-x-1.5" aria-hidden>
                  {p.owners.slice(0, 3).map((s) => (
                    <AgentAvatar key={s} agentId={s} size={28} />
                  ))}
                </span>
                <span className="shrink-0">{p.owners.length} agent{p.owners.length > 1 ? "s" : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section aria-label="Sample run" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">Sample run</h2>
        <p className="type-subhead mt-1 text-ink-2">A read-only recording of the first agent’s opening steps.</p>
        <div className="mt-4 max-w-2xl rounded-lg border border-line p-4">
          <RunTimeline state={sampleState} compact />
        </div>
      </section>

      <Sheet
        open={installOpen}
        onOpenChange={setInstallOpen}
        title={`Add ${t.name}`}
        wide
        footer={
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setInstallOpen(false)}>Done</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          Teams install as their member agents. Add the ones you want — each keeps its own
          permissions, reviewed individually.
        </p>
        <div className="mt-4">
          {t.members.map((m, i) => {
            const agent = bySlug.get(m.agentSlug);
            if (!agent) return null;
            return (
              <div key={m.agentSlug} className={cn(i > 0 && "border-t border-line")}>
                <AgentRow agent={agent} showHairline={false} />
              </div>
            );
          })}
        </div>
        <p className="type-footnote mt-4 tabular-nums text-ink-2">
          Estimated {formatMoney(t.costPerRunMinor)} per team run, within each agent’s own cap.
        </p>
      </Sheet>
    </>
  );
}
