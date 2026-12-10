"use client";

import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import { motion } from "framer-motion";
import Link from "next/link";
import { ShareNetwork, Warning, X } from "phosphor-react";
import { useStory, useStories } from "@/lib/api/hooks";
import { useAgent } from "@/lib/api/hooks";
import { AgentArt, useStoryTone } from "@/components/domain/AgentArt";
import { AgentRow } from "@/components/domain/AgentRow";
import dynamic from "next/dynamic";

const StoryCard = dynamic(
  () => import("@/components/domain/StoryCard").then((m) => m.StoryCard),
  { ssr: false },
);
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { Shelf } from "@/components/patterns/Shelf";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { Button } from "@/components/ui/Button";
import { formatExactDate } from "@/lib/format";

function EmbeddedAgent({ slug }: { slug: string }) {
  const { data, isLoading } = useAgent(slug);
  if (isLoading) return <Skeleton className="h-20 w-full rounded-lg" />;
  if (!data) return null;
  return <AgentRow agent={data} showHairline={false} />;
}

export default function StoryPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const router = useRouter();
  const { toast } = useToast();
  const story = useStory(slug);
  const all = useStories();
  const tone = useStoryTone(story.data?.hue ?? 220);

  const share = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast("Link copied");
    } catch {
      toast("Could not copy the link", { kind: "error" });
    }
  };

  const close = () => {
    if (window.history.length > 1) router.back();
    else router.push("/");
  };

  if (story.isError || (!story.isLoading && !story.data)) {
    return (
      <StateBlock
        icon={<Warning size={64} weight="light" aria-hidden />}
        title="Story could not load"
        body="It may have been removed, or the link is wrong. Browse the store to find something similar."
        action={
          <span className="flex flex-wrap justify-center gap-2">
            <Button asChild variant="tonal">
              <Link href="/">Back to Discover</Link>
            </Button>
            <Button asChild variant="secondary">
              <Link href="/agents">Browse agents</Link>
            </Button>
          </span>
        }
      />
    );
  }

  if (!story.data) {
    return (
      <>
        <div className="story-art-h animate-pulse rounded-xl bg-surface-2 motion-reduce:animate-none" aria-hidden />
        <div className="story-measure mx-auto mt-8 flex flex-col gap-3" aria-hidden>
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
        <span role="status" className="sr-only">Loading story</span>
      </>
    );
  }

  const s = story.data;
  const body = s.body ?? [];
  const more = (all.data?.items ?? []).filter((x) => x.slug !== s.slug).slice(0, 6);

  return (
    <article>
      <div className="full-bleed relative">
        <motion.div layoutId={`story-art-${s.slug}`} className="story-art-h overflow-hidden">
          <AgentArt seed={s.slug} hue={s.hue} glyphScale={0.55} className="h-full w-full" />
        </motion.div>
        <div className="absolute top-4 right-4 flex gap-2">
          <button
            type="button"
            onClick={share}
            aria-label="Share"
            className="flex h-11 w-11 items-center justify-center rounded-full bg-bar shadow-e2 backdrop-blur-xl focus-visible:outline-2 focus-visible:outline-accent"
          >
            <ShareNetwork size={20} aria-hidden />
          </button>
          <button
            type="button"
            onClick={close}
            aria-label="Close story"
            className="flex h-11 w-11 items-center justify-center rounded-full bg-bar shadow-e2 backdrop-blur-xl focus-visible:outline-2 focus-visible:outline-accent"
          >
            <X size={20} aria-hidden />
          </button>
        </div>
      </div>

      <div className="story-measure mx-auto">
        <div
          className="mt-6 rounded-xl p-6 md:p-8"
          style={{ background: tone.bg, color: tone.glyph }}
        >
          <p className="type-caption eyebrow-caps">{s.label}</p>
          <h1 className="type-title-1 mt-2">{s.title}</h1>
          <p className="type-subhead mt-2">{s.subtitle}</p>
          <p className="type-footnote mt-3">
            {formatExactDate(s.publishedAt)}
          </p>
        </div>

        <div className="mt-8 flex flex-col gap-6">
          {body.map((para, i) => (
            <React.Fragment key={i}>
              <p className="type-longform">{para}</p>
              {i === 1 && s.pullQuote ? (
                <blockquote className="border-t border-line pt-6">
                  <p className="type-title-2 font-semibold">{s.pullQuote}</p>
                </blockquote>
              ) : null}
              {i === Math.floor(body.length / 2) && (s.agentSlugs?.length ?? 0) > 0 ? (
                <div className="border-y border-line py-2">
                  {(s.agentSlugs ?? []).map((aslug) => (
                    <EmbeddedAgent key={aslug} slug={aslug} />
                  ))}
                </div>
              ) : null}
            </React.Fragment>
          ))}
        </div>

        <div className="mt-8 flex justify-center">
          <Button variant="tonal" onClick={close}>
            Back to Discover
          </Button>
        </div>
      </div>

      {more.length > 0 ? (
        <section className="mt-16" aria-label="More stories">
          <SectionHeader title="More stories" />
          <Shelf label="More stories">
            {more.map((m) => (
              <StoryCard key={m.id} story={m} variant="compact" />
            ))}
          </Shelf>
        </section>
      ) : null}
    </article>
  );
}
