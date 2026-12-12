"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { CaretDown, Warning } from "phosphor-react";
import { useAgent, useAgentReviews } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { Chip } from "@/components/ui/Controls";
import { RatingSummary, ReviewCard } from "@/components/domain/Reviews";
import { WriteReviewSheet } from "@/components/domain/WriteReview";
import { StateBlock } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/cn";

const SORTS = [
  ["most_helpful", "Most helpful"],
  ["most_favorable", "Most favorable"],
  ["most_critical", "Most critical"],
  ["most_recent", "Most recent"],
] as const;

type SortKey = (typeof SORTS)[number][0];

/** Ratings and reviews (brief §9.12): summary, sort, filters, cards, write sheet. */
export default function AgentReviewsPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const queryClient = useQueryClient();
  const agent = useAgent(slug);
  const [sort, setSort] = React.useState<SortKey>("most_helpful");
  const [starFilter, setStarFilter] = React.useState<number | null>(null);
  const [verifiedOnly, setVerifiedOnly] = React.useState(false);
  const [writeOpen, setWriteOpen] = React.useState(false);
  const [visible, setVisible] = React.useState(12);

  React.useEffect(() => {
    if (window.location.hash === "#write") setWriteOpen(true);
  }, []);

  const reviews = useAgentReviews(slug, sort);
  const a = agent.data;
  const all = reviews.data?.items ?? [];

  const histogram = [0, 0, 0, 0, 0];
  for (const r of all) {
    const idx = 5 - r.stars;
    if (idx >= 0 && idx < 5) histogram[idx] = (histogram[idx] ?? 0) + 1;
  }

  const filtered = all.filter(
    (r) =>
      (starFilter === null || r.stars === starFilter) &&
      (!verifiedOnly || r.verifiedRun),
  );
  const shown = filtered.slice(0, visible);

  const vote = (id: string) => {
    void api.voteReview(id).then(() => void queryClient.invalidateQueries({ queryKey: ["reviews", slug] }));
  };

  return (
    <>
      <PageHeader title="Ratings and Reviews" />
      {a ? (
        <div className="flex items-center gap-4">
          <Link href={`/agents/${a.slug}`} aria-label={`Back to ${a.name}`} className="shrink-0 rounded-xl focus-visible:outline-2 focus-visible:outline-accent">
            <AgentAvatar agentId={a.avatarSeed} size={64} />
          </Link>
          <div className="min-w-0 flex-1">
            <h2 className="type-title-2 [overflow-wrap:anywhere]">{a.name}</h2>
            <p className="type-subhead line-clamp-2 [overflow-wrap:anywhere] text-ink-2">{a.tagline}</p>
            <Link href={`/agents/${a.slug}`} className="type-subhead inline-flex min-h-11 items-center font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
              Back to agent overview
            </Link>
          </div>
        </div>
      ) : null}

      {agent.isLoading || reviews.isLoading ? (
        <div aria-hidden className="mt-8 flex flex-col gap-4">
          <Skeleton className="h-36 w-full max-w-md rounded-lg" />
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-28 w-full rounded-lg" />
          ))}
        </div>
      ) : reviews.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Reviews could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void reviews.refetch()}>Retry</Button>}
        />
      ) : (
        <>
          <div className="mt-8">
            <RatingSummary
              average={a?.rating ?? null}
              count={a?.ratingCount ?? all.length}
              histogram={histogram}
              onRate={() => setWriteOpen(true)}
            />
          </div>

          <div className="mt-8 flex flex-wrap items-center gap-2">
            <label className="relative inline-flex items-center">
              <span className="sr-only">Sort reviews</span>
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as SortKey)}
                className="h-11 appearance-none rounded-pill bg-surface-2 pr-9 pl-4 type-subhead font-medium focus:outline-none focus:ring-2 focus:ring-accent"
              >
                {SORTS.map(([v, label]) => (
                  <option key={v} value={v}>{label}</option>
                ))}
              </select>
              <CaretDown size={16} aria-hidden className="pointer-events-none absolute right-3 text-ink-2" />
            </label>
            {[5, 4, 3, 2, 1].map((n) => (
              <Chip
                key={n}
                selected={starFilter === n}
                onSelect={() => setStarFilter(starFilter === n ? null : n)}
              >
                {n} star{n > 1 ? "s" : ""}
              </Chip>
            ))}
            <Chip selected={verifiedOnly} onSelect={() => setVerifiedOnly((v) => !v)}>
              Verified run only
            </Chip>
          </div>

          <p className="type-footnote mt-4 text-ink-2 tabular-nums">
            {formatNumber(filtered.length)} {filtered.length === 1 ? "review" : "reviews"}
          </p>

          {shown.length === 0 ? (
            <StateBlock
              icon={<Warning size={64} weight="light" aria-hidden />}
              title="No reviews match"
              body="Try a different star filter, or be the first to review this agent."
              action={<Button variant="tonal" onClick={() => setWriteOpen(true)}>Write a review</Button>}
            />
          ) : (
            <div className="mt-2">
              {shown.map((r) => (
                <ReviewCard key={r.id} review={r} onHelpful={vote} />
              ))}
            </div>
          )}

          {visible < filtered.length ? (
            <div className="mt-6 flex justify-center">
              <Button variant="tonal" onClick={() => setVisible((v) => v + 12)}>
                Show more reviews
              </Button>
            </div>
          ) : null}

          {!writeOpen ? (
            <div className="mt-10 flex justify-center">
              <Button variant="primary" onClick={() => setWriteOpen(true)}>
                Write a review
              </Button>
            </div>
          ) : null}
        </>
      )}

      {a ? (
        <WriteReviewSheet
          agentSlug={a.slug}
          agentName={a.name}
          open={writeOpen}
          onClose={() => setWriteOpen(false)}
          onSubmitted={() => void queryClient.invalidateQueries({ queryKey: ["reviews", slug] })}
        />
      ) : null}
    </>
  );
}
