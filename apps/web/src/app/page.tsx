"use client";

import * as React from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Warning } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { Shelf } from "@/components/patterns/Shelf";
import { AgentCard } from "@/components/domain/AgentCard";
import { RowShelf } from "@/components/domain/RowShelf";
import { AgentRow } from "@/components/domain/AgentRow";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { useAgents, useStories } from "@/lib/api/hooks";
import dynamic from "next/dynamic";

// Framer-motion story expansion loads after first paint (JS budget).
const StoryCard = dynamic(
  () => import("@/components/domain/StoryCard").then((m) => m.StoryCard),
  {
    ssr: false,
    loading: () => <div aria-hidden className="story-hero-h animate-pulse rounded-xl bg-surface-2 motion-reduce:animate-none" />,
  },
);

function HeroSkeleton() {
  return <div aria-hidden className="story-hero-h animate-pulse rounded-xl bg-surface-2 motion-reduce:animate-none" />;
}

function RowsSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-4">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-4">
          <Skeleton className="h-16 w-16 rounded-xl" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-4 w-2/3" />
          </div>
          <Skeleton className="h-11 w-20 rounded-pill" />
        </div>
      ))}
    </div>
  );
}

/** Quiet empty note used for every shelf with no items yet. */
function EmptyNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="type-subhead rounded-lg border border-line bg-surface-2 px-4 py-3 text-ink-2">
      {children}
    </p>
  );
}

function InlineError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg bg-surface-2 px-4 py-3">
      <Warning size={20} className="shrink-0 text-warning" aria-hidden />
      <p className="type-subhead min-w-0 flex-1 text-ink-2">
        This section could not load. The rest of the page is fine.
      </p>
      <Button variant="tonal" size="small" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

export default function DiscoverPage() {
  const t = useTranslations("nav");
  const d = useTranslations("discover");
  const locale = useLocale();
  const today = new Intl.DateTimeFormat(locale === "hi" ? "hi-IN" : "en-IN", {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(new Date());

  const stories = useStories();
  const agents = useAgents({ limit: 50 });
  const list = agents.data?.items ?? [];

  if (stories.isError) {
    return (
      <>
        <PageHeader title={t("discover")} contextLine={today} />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Discover could not load"
          body="The storefront feed failed to load. Check your connection and try again — anything you saved is unaffected."
          action={
            <Button variant="tonal" onClick={() => stories.refetch()}>
              Retry
            </Button>
          }
        />
      </>
    );
  }

  const allStories = stories.data?.items ?? [];
  const hero = allStories.find((s) => s.kind === "agent_of_the_day") ?? allStories[0];
  const guides = allStories.filter((s) => s.kind === "guide");
  const spotlight = allStories.find((s) => s.kind === "spotlight");
  const trending = [...list].sort((a, b) => b.ratingCount - a.ratingCount).slice(0, 8);
  const favorites = [...list].filter((a) => (a.rating ?? 0) >= 4.5).slice(0, 9);
  const verified = list.filter((a) => a.publisher.verified).slice(0, 9);
  const editors = [...list].sort((a, b) => (b.successRate ?? 0) - (a.successRate ?? 0)).slice(0, 9);
  const freebies = list.filter((a) => a.pricing.model === "free").slice(0, 9);
  const collection = list.slice(0, 4);

  return (
    <>
      <PageHeader title={t("discover")} contextLine={today} />

      {/* 1. Hero */}
      <section aria-label="Agent of the Day">
        {stories.isLoading ? (
          <HeroSkeleton />
        ) : hero ? (
          <StoryCard story={hero} variant="hero" />
        ) : (
          <EmptyNote>No featured story today — browse the agents below.</EmptyNote>
        )}
      </section>

      {/* Primary browse action (search lives in the shell header) */}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button asChild variant="tonal">
          <Link href="/agents">Browse all agents</Link>
        </Button>
      </div>

      {/* 2. Our Favorites */}
      <section className="mt-12 md:mt-16" aria-label={d("ourFavorites")}>
        <SectionHeader title={d("ourFavorites")} seeAllHref="/agents/collections/favorites" />
        {agents.isLoading ? (
          <RowsSkeleton />
        ) : agents.isError ? (
          <InlineError onRetry={() => agents.refetch()} />
        ) : (
          favorites.length > 0 ? (
            <RowShelf label={d("ourFavorites")} agents={favorites} />
          ) : (
            <EmptyNote>No favorites yet.</EmptyNote>
          )
        )}
      </section>

      {/* 3. Use-Case Guides */}
      <section className="mt-12 md:mt-16" aria-label={d("useCaseGuides")}>
        <SectionHeader title={d("useCaseGuides")} description="Short reads on getting agent work right." />
        {stories.isLoading ? (
          <RowsSkeleton />
        ) : (
          guides.length > 0 ? (
            <Shelf label={d("useCaseGuides")}>
              {guides.map((s) => (
                <StoryCard key={s.id} story={s} variant="compact" />
              ))}
            </Shelf>
          ) : (
            <EmptyNote>No guides yet.</EmptyNote>
          )
        )}
      </section>

      {/* 4. Now Trending */}
      <section className="mt-12 md:mt-16" aria-label={d("nowTrending")}>
        <SectionHeader title={d("nowTrending")} seeAllHref="/charts" />
        {agents.isLoading ? (
          <RowsSkeleton />
        ) : agents.isError ? (
          <InlineError onRetry={() => agents.refetch()} />
        ) : (
          trending.length > 0 ? (
            <Shelf label={d("nowTrending")}>
              {trending.map((a) => (
                <AgentCard key={a.id} agent={a} label="Trending" />
              ))}
            </Shelf>
          ) : (
            <EmptyNote>No trending agents yet.</EmptyNote>
          )
        )}
      </section>

      {/* 5. Collection */}
      <section className="mt-12 md:mt-16" aria-label={d("collectionTitle")}>
        <div className="rounded-xl border border-line bg-surface p-5 md:p-8">
          <p className="type-subhead font-medium text-ink-2">Collection</p>
          <h2 className="type-title-2 mt-2">{d("collectionTitle")}</h2>
          <p className="type-subhead mt-1 text-ink-2">{d("collectionSub")}</p>
          <div className="mt-4">
            {agents.isLoading ? (
              <RowsSkeleton />
            ) : agents.isError ? (
              <InlineError onRetry={() => agents.refetch()} />
            ) : collection.length > 0 ? (
              collection.map((a, i) => (
                <AgentRow key={a.id} agent={a} showHairline={i < collection.length - 1} />
              ))
            ) : (
              <EmptyNote>No agents to feature yet.</EmptyNote>
            )}
          </div>
        </div>
      </section>

      {/* 6. Safety Spotlight */}
      {spotlight ? (
        <section className="mt-12 md:mt-16" aria-label={d("safetySpotlight")}>
          <SectionHeader title={d("safetySpotlight")} />
          <StoryCard story={spotlight} variant="hero" />
        </section>
      ) : null}

      {/* 7. Trust shelves */}
      {(
        [
          { title: d("verifiedBy"), data: verified, href: "/agents/collections/verified" },
          { title: d("editorsChoice"), data: editors, href: "/agents/collections/editors-choice" },
          { title: d("freeToTry"), data: freebies, href: "/agents/collections/free" },
        ] as const
      ).map((shelf) => (
        <section key={shelf.title} className="mt-12 md:mt-16" aria-label={shelf.title}>
          <SectionHeader title={shelf.title} seeAllHref={shelf.href} />
          {agents.isLoading ? (
            <RowsSkeleton />
          ) : agents.isError ? (
            <InlineError onRetry={() => agents.refetch()} />
          ) : (
            shelf.data.length > 0 ? (
              <RowShelf label={shelf.title} agents={shelf.data} />
            ) : (
              <EmptyNote>Nothing here yet.</EmptyNote>
            )
          )}
        </section>
      ))}
    </>
  );
}
