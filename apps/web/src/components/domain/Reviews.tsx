"use client";

import * as React from "react";
import { CheckCircle, Star, ThumbsUp } from "phosphor-react";
import type { Review } from "@/lib/api/contract";
import { formatExactDate, formatNumber, formatRelative } from "@/lib/format";
import { cn } from "@/lib/cn";

/** Monochrome star row (brief §7.9 — stars use ink, never yellow). */
export function StarRow({ value, size = 16 }: { value: number; size?: number }) {
  return (
    <span role="img" aria-label={`${value} out of 5 stars`} className="inline-flex gap-0.5 text-ink">
      {[1, 2, 3, 4, 5].map((i) => (
        <Star
          key={i}
          size={size}
          weight={i <= Math.round(value) ? "fill" : "regular"}
          aria-hidden
          className={i <= Math.round(value) ? "fill-ink" : "text-ink-3"}
        />
      ))}
    </span>
  );
}

/**
 * Rating summary (brief §7.9): average in Display, star row, count;
 * five-row histogram with thin ink bars on surface-2 tracks.
 * "Tap to rate" row when onRate is provided.
 */
export function RatingSummary({
  average,
  count,
  histogram,
  onRate,
}: {
  average: number | null;
  count: number;
  histogram: number[]; // counts for 5..1 stars
  onRate?: (stars: number) => void;
  myRating?: number;
}) {
  const [hover, setHover] = React.useState(0);
  const max = Math.max(1, ...histogram);
  return (
    <div className="flex flex-wrap items-start gap-8">
      <div className="flex flex-col items-start gap-1">
        <span className="type-display tabular-nums">
          {average === null ? "—" : average.toFixed(1)}
        </span>
        <StarRow value={average ?? 0} size={18} />
        <span className="type-footnote text-ink-2">
          {formatNumber(count)} ratings
        </span>
        {onRate ? (
          <div className="mt-2 flex items-center gap-1" onMouseLeave={() => setHover(0)}>
            <span className="type-footnote mr-1 text-ink-2">Tap to rate</span>
            {[1, 2, 3, 4, 5].map((i) => (
              <button
                key={i}
                type="button"
                aria-label={`Rate ${i} star${i > 1 ? "s" : ""}`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onClick={() => onRate(i)}
                className="flex h-11 w-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent"
              >
                <Star
                  size={22}
                  weight={i <= (hover || 0) ? "fill" : "regular"}
                  aria-hidden
                  className={i <= (hover || 0) ? "fill-ink" : "text-ink-3"}
                />
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex min-w-48 flex-1 flex-col gap-1.5 pt-2" aria-hidden>
        {histogram.map((n, i) => (
          <div key={i} className="flex items-center gap-2">
            <span className="type-caption w-6 text-ink-2 tabular-nums" aria-hidden>{5 - i}</span>
            <span className="relative h-1 flex-1 rounded-pill bg-surface-2">
              <span
                className="absolute inset-y-0 left-0 rounded-pill bg-ink"
                style={{ width: `${(n / max) * 100}%` }}
              />
            </span>
            <span className="type-caption w-10 text-right text-ink-2 tabular-nums">
              {formatNumber(n)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** ReviewCard (brief §7.16): initials avatar, mono stars, clamp+more, verified marker, helpful, publisher response. */
export function ReviewCard({
  review,
  onHelpful,
}: {
  review: Review;
  onHelpful?: (id: string) => void;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const long = review.body.length > 280;
  return (
    <article className="border-t border-line py-4 first:border-t-0 first:pt-0">
      <div className="flex items-center gap-3">
        <span
          aria-hidden
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface-2 type-footnote font-semibold"
        >
          {review.authorInitials}
        </span>
        <div className="min-w-0 flex-1">
          <p className="type-subhead truncate font-medium">{review.authorName}</p>
          <p className="type-caption flex items-center gap-2 text-ink-2">
            <span title={formatExactDate(review.createdAt)}>{formatRelative(review.createdAt)}</span>
            {review.verifiedRun ? (
              <span className="inline-flex items-center gap-1 font-medium text-ink-2">
                <CheckCircle size={13} weight="fill" aria-hidden className="text-success" />
                Verified run
              </span>
            ) : null}
          </p>
        </div>
        <StarRow value={review.stars} size={14} />
      </div>

      <h3 className="type-headline mt-3">{review.title}</h3>
      <p className={cn("type-body mt-1", !expanded && long && "line-clamp-5")}>
        {review.body}
      </p>
      {long ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="type-footnote mt-1 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
        >
          {expanded ? "Show less" : "more"}
        </button>
      ) : null}

      {review.tags.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {review.tags.map((t) => (
            <span key={t} className="rounded-pill bg-surface-2 px-2 py-0.5 type-caption text-ink-2">
              {t}
            </span>
          ))}
        </div>
      ) : null}

      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          onClick={() => onHelpful?.(review.id)}
          aria-pressed={review.votedHelpful}
          className={cn(
            "inline-flex h-8 items-center gap-1.5 rounded-pill px-3 type-footnote font-medium transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
            review.votedHelpful ? "bg-ink text-bg" : "bg-surface-2 text-ink hover:bg-surface-3",
          )}
        >
          <ThumbsUp size={14} weight={review.votedHelpful ? "fill" : "regular"} aria-hidden />
          Helpful · <span className="tabular-nums">{formatNumber(review.helpfulCount)}</span>
        </button>
      </div>

      {review.publisherResponse ? (
        <div className="ml-6 mt-3 rounded-lg bg-surface-2 p-3">
          <p className="type-caption font-semibold text-ink-2">Response from the publisher</p>
          <p className="type-subhead mt-1">{review.publisherResponse}</p>
        </div>
      ) : null}
    </article>
  );
}
