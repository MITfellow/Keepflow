"use client";

import * as React from "react";
import { CaretLeft, CaretRight, X } from "phosphor-react";
import { AgentPreview } from "./AgentPreview";

/**
 * Full-screen preview viewer (brief §9.6.4): black backdrop,
 * arrow-key + button navigation, Esc to close, "n of N" counter.
 */
export function PreviewViewer({
  seed,
  count,
  onClose,
}: {
  seed: string;
  count: number;
  onClose: () => void;
}) {
  const [index, setIndex] = React.useState(0);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight") setIndex((i) => Math.min(count - 1, i + 1));
      if (e.key === "ArrowLeft") setIndex((i) => Math.max(0, i - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count, onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Agent previews"
      className="fixed inset-0 z-palette flex flex-col bg-black text-white"
    >
      <div className="flex items-center justify-between px-4 py-3">
        <span className="type-subhead tabular-nums">
          {index + 1} of {count}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close previews"
          className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 focus-visible:outline-2 focus-visible:outline-white"
        >
          <X size={20} aria-hidden />
        </button>
      </div>
      <div className="flex flex-1 items-center justify-center gap-4 px-4 pb-10">
        <button
          type="button"
          aria-label="Previous preview"
          disabled={index === 0}
          onClick={() => setIndex((i) => Math.max(0, i - 1))}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-white"
        >
          <CaretLeft size={20} aria-hidden />
        </button>
        <div key={index} className="w-full max-w-lg [&>div]:w-full">
          <AgentPreview seed={`${seed}-${index}`} shape="desktop" />
        </div>
        <button
          type="button"
          aria-label="Next preview"
          disabled={index >= count - 1}
          onClick={() => setIndex((i) => Math.min(count - 1, i + 1))}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-white"
        >
          <CaretRight size={20} aria-hidden />
        </button>
      </div>
    </div>
  );
}
