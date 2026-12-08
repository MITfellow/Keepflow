"use client";

import * as React from "react";
import { Star } from "phosphor-react";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { TextField, TextArea } from "@/components/ui/FormFields";
import { Chip } from "@/components/ui/Controls";
import { api } from "@/lib/api/client";
import { useToast } from "@/components/ui/Feedback";
import { cn } from "@/lib/cn";

const TAGS = ["Accurate", "Fast", "Easy to set up", "Over-permissive", "Expensive", "Unreliable"] as const;

/**
 * Write a review sheet (brief §9.12): 44px arrow-key star input,
 * title, body ≥20 chars with counter, tag chips, honest footnote.
 */
export function WriteReviewSheet({
  agentSlug,
  agentName,
  open,
  onClose,
  onSubmitted,
}: {
  agentSlug: string;
  agentName: string;
  open: boolean;
  onClose: () => void;
  onSubmitted?: () => void;
}) {
  const { toast } = useToast();
  const [stars, setStars] = React.useState(0);
  const [hover, setHover] = React.useState(0);
  const [title, setTitle] = React.useState("");
  const [body, setBody] = React.useState("");
  const [tags, setTags] = React.useState<Set<string>>(new Set());
  const [saving, setSaving] = React.useState(false);

  const valid = stars > 0 && title.trim().length >= 3 && body.trim().length >= 20;

  const submit = async () => {
    setSaving(true);
    try {
      await api.postReview(agentSlug, {
        stars,
        title: title.trim(),
        body: body.trim(),
        tags: [...tags],
      });
      toast("Review posted. Thank you.");
      setStars(0);
      setTitle("");
      setBody("");
      setTags(new Set());
      onClose();
      onSubmitted?.();
    } catch {
      toast("Could not post your review. Please try again.", { kind: "error" });
    } finally {
      setSaving(false);
    }
  };

  const onStarKeys = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      setStars((s) => Math.min(5, s + 1));
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      setStars((s) => Math.max(1, s - 1));
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={`Review ${agentName}`}
      footer={
        <div className="flex items-center justify-between gap-3">
          <p className="type-footnote hidden text-ink-2 sm:block">
            Reviews from people who ran this agent are marked “Verified run”.
          </p>
          <div className="flex gap-2">
            <Button variant="plain" onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!valid} loading={saving} onClick={() => void submit()}>
              Submit
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <div>
          <p className="type-subhead mb-1 font-medium" id="wr-stars-label">Your rating</p>
          <div
            role="radiogroup"
            aria-labelledby="wr-stars-label"
            className="flex items-center gap-1"
            onKeyDown={onStarKeys}
            onMouseLeave={() => setHover(0)}
          >
            {[1, 2, 3, 4, 5].map((i) => {
              const active = i <= (hover || stars);
              return (
                <button
                  key={i}
                  type="button"
                  role="radio"
                  aria-checked={stars === i}
                  aria-label={`${i} star${i > 1 ? "s" : ""}`}
                  tabIndex={stars === 0 ? (i === 1 ? 0 : -1) : i === stars ? 0 : -1}
                  onMouseEnter={() => setHover(i)}
                  onFocus={() => setHover(i)}
                  onClick={() => setStars(i)}
                  className={cn(
                    "flex h-11 w-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent",
                  )}
                >
                  <Star size={26} weight={active ? "fill" : "regular"} aria-hidden className={active ? "fill-ink" : "text-ink-3"} />
                </button>
              );
            })}
            <span className="type-footnote ml-2 text-ink-2" aria-live="polite">
              {stars > 0 ? `${stars} of 5` : "Tap a star"}
            </span>
          </div>
        </div>

        <TextField
          label="Headline"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Sum it up in a line"
          maxLength={80}
        />
        <TextArea
          label="Your review"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="What worked, what did not, what should others know?"
          showCounter
          maxLength={2000}
          helperText={body.trim().length > 0 && body.trim().length < 20 ? "A little more detail helps others (20 characters minimum)." : undefined}
          error={body.trim().length > 0 && body.trim().length < 20 ? undefined : undefined}
        />

        <div>
          <p className="type-subhead mb-2 font-medium">Tags</p>
          <div className="flex flex-wrap gap-2">
            {TAGS.map((t) => (
              <Chip
                key={t}
                selected={tags.has(t)}
                onSelect={() =>
                  setTags((prev) => {
                    const next = new Set(prev);
                    if (next.has(t)) next.delete(t);
                    else next.add(t);
                    return next;
                  })
                }
              >
                {t}
              </Chip>
            ))}
          </div>
        </div>
      </div>
    </Sheet>
  );
}
