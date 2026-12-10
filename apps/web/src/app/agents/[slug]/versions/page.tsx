"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { Warning } from "phosphor-react";
import { useAgent } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { formatExactDate, formatRelative } from "@/lib/format";

/** Version history (brief §9.6.11): immutable published versions, newest first. */
export default function VersionsPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const agent = useAgent(slug);
  const a = agent.data;

  if (agent.isError || (!agent.isLoading && !a)) {
    return (
      <>
        <PageHeader title="Versions" />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Agent could not load"
          body="Check your connection and try again, or browse the store to find it again."
          action={<Button variant="tonal" onClick={() => void agent.refetch()}>Retry</Button>}
        />
      </>
    );
  }

  if (agent.isLoading || !a) {
    return (
      <>
        <PageHeader title="Versions" />
        <div aria-hidden className="flex flex-col gap-3">
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
        <span role="status" className="sr-only">Loading versions</span>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Versions" />
      <div className="flex items-center gap-4">
        <AgentAvatar agentId={a.avatarSeed} size={64} className="shrink-0" />
        <div className="min-w-0">
          <h2 className="type-title-2 truncate">{a.name}</h2>
          <p className="type-subhead text-ink-2">Published versions are immutable. Changes ship as new versions.</p>
        </div>
      </div>
      {a.versions.length > 0 ? (
        <ol className="mt-8 divide-y divide-line border-y border-line">
          {a.versions.map((v) => (
            <li key={v.version} className="py-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="type-title-3 tabular-nums">Version {v.version}</span>
                {v.current ? (
                  <span className="rounded-pill bg-ink px-2 py-0.5 type-caption font-semibold text-bg">Current</span>
                ) : null}
                <span className="type-footnote ml-auto text-ink-2" title={formatExactDate(v.publishedAt)}>
                  {formatRelative(v.publishedAt)}
                </span>
              </div>
              <p className="type-body mt-1.5 max-w-2xl text-ink-2">{v.changelog}</p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="type-subhead mt-8 text-ink-2">No published versions yet.</p>
      )}
      <p className="type-subhead mt-5">
        <Link href={`/agents/${a.slug}`} className="font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
          Back to agent overview
        </Link>
      </p>
    </>
  );
}
