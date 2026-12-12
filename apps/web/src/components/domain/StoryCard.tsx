"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import type { Story } from "@/lib/api/contract";
import { AgentArt, useStoryTone } from "./AgentArt";
import { cn } from "@/lib/cn";

/**
 * StoryCard (brief §7.5): hero (full-width, Display on solid tonal),
 * tall (4:5), compact (1:1), list (thumbnail + text). All open the
 * story page with the shared-element expansion (§8.3).
 */
export function StoryCard({
  story,
  variant = "compact",
  className,
}: {
  story: Story;
  variant?: "hero" | "tall" | "compact" | "list";
  className?: string;
}) {
  const tone = useStoryTone(story.hue);
  const href = `/stories/${story.slug}`;

  if (variant === "hero") {
    return (
      <Link
        href={href}
        className={cn(
          "group block overflow-hidden rounded-xl focus-visible:outline-2 focus-visible:outline-accent",
          className,
        )}
      >
        <motion.div
          layoutId={`story-art-${story.slug}`}
          className="story-hero-h relative flex flex-col justify-end p-6 md:p-10"
          style={{ background: tone.bg, color: tone.glyph }}
        >
          <AgentArt
            seed={story.slug}
            hue={story.hue}
            glyphScale={0.9}
            className="absolute inset-0 opacity-25"
          />
          <div className="relative">
            <p className="type-caption font-medium">{story.label}</p>
            <h2 className="type-display mt-2 max-w-2xl">{story.title}</h2>
            <p className="type-subhead mt-2 max-w-xl">{story.subtitle}</p>
          </div>
        </motion.div>
      </Link>
    );
  }

  if (variant === "list") {
    return (
      <Link
        href={href}
        className={cn(
          "group flex items-center gap-4 rounded-md py-2 focus-visible:outline-2 focus-visible:outline-accent",
          className,
        )}
      >
        <AgentArt seed={story.slug} hue={story.hue} className="h-16 w-16 shrink-0 rounded-md" />
        <div className="min-w-0">
          <p className="type-caption font-medium text-ink-2">{story.label}</p>
          <h3 className="type-headline mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">{story.title}</h3>
          <p className="type-subhead line-clamp-1 text-ink-2">{story.subtitle}</p>
        </div>
      </Link>
    );
  }

  const tall = variant === "tall";
  return (
    <Link
      href={href}
      className={cn(
        "group block w-64 shrink-0 snap-start focus-visible:outline-2 focus-visible:outline-accent md:w-72",
        className,
      )}
    >
      <motion.div layoutId={`story-art-${story.slug}`} className="overflow-hidden rounded-xl">
        <AgentArt
          seed={story.slug}
          hue={story.hue}
          className={cn(
            "w-full transition-transform duration-card ease-standard group-hover:scale-102",
            tall ? "aspect-story-tall" : "aspect-story-compact",
          )}
        />
      </motion.div>
      <p className="type-caption mt-3 font-medium text-ink-2">{story.label}</p>
      <h3 className="type-title-3 mt-1 line-clamp-2 [overflow-wrap:anywhere]">{story.title}</h3>
      <p className="type-subhead mt-1 line-clamp-2 text-ink-2">{story.subtitle}</p>
    </Link>
  );
}
