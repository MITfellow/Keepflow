"use client";

/**
 * Component gallery (M3): domain components with live catalog data.
 * Primitives live at /design; this page shows how they compose into
 * storefront pieces (rows, cards, rank deltas, avatars, skeletons).
 */
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Skeleton } from "@/components/ui/Progress";
import { AgentCard } from "@/components/domain/AgentCard";
import { AgentRow } from "@/components/domain/AgentRow";
import { RankDelta } from "@/components/domain/RankDelta";
import { useAgents } from "@/lib/api/hooks";

function GallerySection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="mb-10">
      <h2 className="type-title-2 mb-1">{title}</h2>
      <div className="grid gap-4">{children}</div>
    </section>
  );
}

export default function GalleryPage() {
  const agents = useAgents({ limit: 3 });
  const items = agents.data?.items ?? [];

  return (
    <>
      <PageHeader title="Component gallery" />
      <div className="mx-auto w-full max-w-3xl">
      <p className="type-body mb-10 text-ink-2">
        Domain components fed by the live catalog query (mock or real API,
        per environment). Primitives — buttons, controls, fields, sheets —
        are showcased at{" "}
        <a className="text-accent-text underline" href="/design">
          /design
        </a>
        .
      </p>

      <GallerySection title="Agent rows">
        {agents.isPending ? (
          <>
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </>
        ) : items.length === 0 ? (
          <p className="type-subhead text-ink-2">No published agents to show yet.</p>
        ) : (
          items.map((agent) => <AgentRow key={agent.id} agent={agent} />)
        )}
      </GallerySection>

      <GallerySection title="Agent card">
        {agents.isPending ? (
          <Skeleton className="h-56 w-full max-w-sm" />
        ) : items[0] ? (
          <div className="max-w-sm">
            <AgentCard agent={items[0]} />
          </div>
        ) : (
          <p className="type-subhead text-ink-2">No published agents to show yet.</p>
        )}
      </GallerySection>

      <GallerySection title="Avatars">
        <div className="flex flex-wrap items-end gap-4">
          {([28, 40, 64, 88] as const).map((size) => (
            <AgentAvatar key={size} agentId="harbor-calendar" size={size} />
          ))}
        </div>
      </GallerySection>

      <GallerySection title="Rank deltas">
        <div className="flex flex-wrap items-center gap-6">
          <span className="type-subhead">
            Up <RankDelta delta={3} />
          </span>
          <span className="type-subhead">
            Down <RankDelta delta={-2} />
          </span>
          <span className="type-subhead">
            Flat <RankDelta delta={0} />
          </span>
        </div>
      </GallerySection>
      </div>
    </>
  );
}
