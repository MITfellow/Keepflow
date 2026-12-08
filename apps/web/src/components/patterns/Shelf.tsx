"use client";

import * as React from "react";
import { CaretLeft, CaretRight } from "phosphor-react";
import { cn } from "@/lib/cn";

/**
 * Horizontal shelf (brief §7.7): scroll-snap with a peek of the next
 * item, circular prev/next on pointer hover, arrow-key navigation.
 * role=group + aria-roledescription=carousel. Only the hero carousel
 * may auto-advance (not used here).
 */
export function Shelf({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  const ref = React.useRef<HTMLDivElement>(null);

  const scrollByPage = (dir: 1 | -1) => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: "smooth" });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      scrollByPage(1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      scrollByPage(-1);
    }
  };

  const btn =
    "flex h-10 w-10 items-center justify-center rounded-full bg-bar text-ink shadow-e2 backdrop-blur-xl transition-opacity duration-fast focus-visible:outline-2 focus-visible:outline-accent";

  return (
    <div className={cn("group relative", className)}>
      <div
        ref={ref}
        role="group"
        aria-roledescription="carousel"
        aria-label={label}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="shelf-scroll -mx-4 flex snap-x snap-mandatory gap-4 overflow-x-auto px-4 pb-1 focus-visible:outline-2 focus-visible:outline-accent md:-mx-6 md:px-6 lg:-mx-10 lg:px-10"
      >
        {children}
      </div>
      <button
        type="button"
        aria-label={`Previous: ${label}`}
        onClick={() => scrollByPage(-1)}
        className={cn(btn, "absolute top-1/2 left-2 -translate-y-1/2 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100")}
        tabIndex={-1}
      >
        <CaretLeft size={18} weight="bold" aria-hidden />
      </button>
      <button
        type="button"
        aria-label={`Next: ${label}`}
        onClick={() => scrollByPage(1)}
        className={cn(btn, "absolute top-1/2 right-2 -translate-y-1/2 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100")}
        tabIndex={-1}
      >
        <CaretRight size={18} weight="bold" aria-hidden />
      </button>
    </div>
  );
}
