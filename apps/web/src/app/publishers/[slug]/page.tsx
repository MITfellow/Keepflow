"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { ArrowSquareOut, ShieldCheck, Warning } from "phosphor-react";
import { usePublisher } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { RowShelf } from "@/components/domain/RowShelf";
import { StatsStrip, TrustBadge } from "@/components/domain/Trust";
import { formatCount, formatNumber } from "@/lib/format";

/**
 * Publisher page (brief §9.15): read-only. No editing or publishing
 * controls anywhere (publisher surfaces are out of scope).
 */
export default function PublisherPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const publisher = usePublisher(slug);
  const tp = useTranslations("publisherPage");
  const p = publisher.data;

  if (publisher.isLoading) {
    return (
      <>
        <PageHeader title="Publisher" />
        <div aria-hidden className="flex flex-col gap-4">
          <Skeleton className="h-20 w-20 rounded-lg" />
          <Skeleton className="h-9 w-1/3" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
        <span role="status" className="sr-only">Loading publisher</span>
      </>
    );
  }

  if (publisher.isError || !p) {
    return (
      <>
        <PageHeader title="Publisher" />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title={tp("notFoundTitle")}
          body={tp("notFoundBody")}
          action={
            <Link href="/agents" className="type-subhead font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
              Browse agents
            </Link>
          }
        />
      </>
    );
  }

  const agents = p.agents ?? [];

  return (
    <>
      <PageHeader title={p.name} hideExpandedTitle />
      <header className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
        <AgentAvatar agentId={p.slug} size={88} className="shrink-0" />
        <div className="min-w-0">
          <h1 className="type-large-title flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
            {p.name}
            {p.verified ? (
              <TrustBadge
                icon={<ShieldCheck size={15} weight="fill" aria-hidden />}
                label={tp("verified")}
                explanation={tp("verifiedWhy")}
              />
            ) : null}
          </h1>
          {p.bio ? <p className="type-body mt-2 max-w-2xl text-ink-2">{p.bio}</p> : null}
          {p.websiteUrl ? (
            <p className="mt-2">
              <a
                href={p.websiteUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${tp("website")}: ${p.name}`}
                className="type-subhead inline-flex items-center gap-1 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
              >
                {tp("website")} <ArrowSquareOut size={14} aria-hidden />
              </a>
            </p>
          ) : null}
        </div>
      </header>

      <div className="mt-8 border-y border-line py-4">
        <StatsStrip
          cells={[
            { label: "Average rating", value: p.avgRating === null || p.avgRating === undefined ? "—" : p.avgRating.toFixed(1) },
            { label: "Total runs", value: formatCount(p.totalRuns ?? 0) },
            {
              label: "Trust score",
              value: p.trustScore === null || p.trustScore === undefined ? "—" : p.trustScore.toFixed(1),
              sub: "of 100",
            },
            { label: "Agents", value: formatNumber(agents.length) },
          ]}
        />
      </div>
      {p.trustScore !== null && p.trustScore !== undefined ? (
        <p className="type-footnote mt-2 text-ink-2">
          Trust score blends identity verification, review outcomes, and run reliability. It is recomputed nightly; the inputs are listed on each agent page.
        </p>
      ) : null}

      {agents.length > 0 ? (
        <section aria-label={`Agents by ${p.name}`} className="mt-10">
          <h2 className="type-title-2">{tp("agentsBy", { name: p.name })}</h2>
          <div className="mt-4">
            <RowShelf label={`Agents by ${p.name}`} agents={agents} />
          </div>
        </section>
      ) : (
        <p className="type-body mt-10 text-ink-2">{tp("noAgents")}</p>
      )}
    </>
  );
}
