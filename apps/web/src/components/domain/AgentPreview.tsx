"use client";

import { hashId } from "@/lib/avatar";
import { cn } from "@/lib/cn";

/**
 * Agent preview frames (brief §6.3b): small React scenes (conversation,
 * report, table, timeline) in phone (9:19.5) or desktop (16:10) frames.
 * Crisp at any size, theme-aware, no image files. Scenes are derived
 * deterministically from the agent id via a name-hash pick.
 */

const SCENES = ["conversation", "report", "table", "timeline"] as const;
type Scene = (typeof SCENES)[number];

function sceneFor(seed: string): Scene {
  return SCENES[hashId(seed) % SCENES.length] ?? "conversation";
}

/**
 * Visible words inside each scene, exported so interactive wrappers
 * (preview buttons) can include them in their accessible name
 * (WCAG 2.5.3 label-in-name) while also describing the mock.
 */
export function previewSceneWords(seed: string): string[] {
  switch (sceneFor(seed)) {
    case "conversation":
      return ["Tuesday 9:00", "Summarize this week's inbox, please.", "Done — 14 threads, 3 need you."];
    case "report":
      return ["Weekly brief", "Sources cited · 12"];
    case "table":
      return [
        "Comparison",
        "Vendor A $1,240 Ready",
        "Vendor B $1,490 Ready",
        "Vendor C $980 Check",
        "Best value highlighted by the agent",
      ];
    case "timeline":
      return ["Planning", "Searching the web", "Reading 3 pages", "Drafting now"];
  }
}

function ConversationScene() {
  return (
    <div className="flex h-full flex-col gap-2 p-3">
      <span className="type-caption text-ink-2">Tuesday 9:00</span>
      <div className="rounded-lg rounded-bl-sm bg-surface-2 px-2.5 py-1.5" style={{ maxWidth: "80%" }}>
        <span className="type-footnote block">Summarize this week’s inbox, please.</span>
      </div>
      <div className="ml-auto rounded-lg rounded-br-sm bg-ink px-2.5 py-1.5 text-bg" style={{ maxWidth: "85%" }}>
        <span className="type-footnote block">
          Done — 14 threads, 3 need you. Drafts are ready for review.
        </span>
      </div>
      <div aria-hidden className="mt-auto flex gap-1.5">
        <span className="h-5 flex-1 rounded-pill bg-surface-2" />
        <span className="h-5 w-8 rounded-pill bg-ink" />
      </div>
    </div>
  );
}

function ReportScene() {
  return (
    <div className="flex h-full flex-col gap-2 p-3">
      <span className="type-scene-title">Weekly brief</span>
      <span aria-hidden className="h-2 w-full rounded-pill bg-surface-2" />
      <span aria-hidden className="h-2 w-5/6 rounded-pill bg-surface-2" />
      <span aria-hidden className="h-2 w-4/6 rounded-pill bg-surface-2" />
      <div aria-hidden className="mt-2 flex items-end gap-1">
        {[35, 55, 40, 70, 62, 85].map((h, i) => (
          <span
            key={i}
            className={cn("w-full rounded-t-sm", i === 5 ? "bg-accent" : "bg-surface-3")}
            style={{ height: h * 0.8 }}
          />
        ))}
      </div>
      <span className="type-caption mt-auto text-ink-2">Sources cited · 12</span>
    </div>
  );
}

function TableScene() {
  const rows = [
    ["Vendor A", "$1,240", "Ready"],
    ["Vendor B", "$1,490", "Ready"],
    ["Vendor C", "$980", "Check"],
  ];
  return (
    <div className="flex h-full flex-col p-3">
      <span className="type-scene-title">Comparison</span>
      <div className="mt-2 flex flex-col gap-1.5">
        {rows.map((r) => (
          <div key={r[0]} className="flex items-center justify-between rounded-md bg-surface-2 px-2 py-1.5">
            <span className="type-footnote font-medium">{r[0]}</span>
            <span className="type-footnote tabular-nums">{r[1]}</span>
            <span className="type-caption text-ink-2">{r[2]}</span>
          </div>
        ))}
      </div>
      <span className="type-caption mt-auto text-ink-2">Best value highlighted by the agent</span>
    </div>
  );
}

function TimelineScene() {
  const steps = ["Planning", "Searching the web", "Reading 3 pages", "Drafting"];
  return (
    <div className="flex h-full flex-col gap-2.5 p-3">
      {steps.map((s, i) => (
        <div key={s} className="flex items-center gap-2">
          <span
            aria-hidden
            className={cn(
              "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
              i < 3 ? "border-ink bg-ink" : "border-line-strong bg-transparent",
            )}
          >
            {i < 3 ? <span className="block h-1.5 w-1.5 rounded-full bg-bg" /> : null}
          </span>
          <span className="type-footnote">{s}</span>
          {i === 3 ? <span className="type-caption text-ink-2">now</span> : null}
        </div>
      ))}
    </div>
  );
}

export function AgentPreview({
  seed,
  shape = "phone",
  className,
}: {
  seed: string;
  shape?: "phone" | "desktop";
  className?: string;
}) {
  const scene = sceneFor(seed);
  const body =
    scene === "conversation" ? (
      <ConversationScene />
    ) : scene === "report" ? (
      <ReportScene />
    ) : scene === "table" ? (
      <TableScene />
    ) : (
      <TimelineScene />
    );
  return (
    <div
      aria-hidden
      inert
      className={cn(
        "relative overflow-hidden border border-line bg-surface shadow-e1",
        shape === "phone" ? "preview-phone w-44" : "preview-desktop w-full rounded-lg",
        className,
      )}
    >
      <div className="absolute inset-0">{body}</div>
    </div>
  );
}
