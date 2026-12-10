"use client";

import * as React from "react";
import { APP_NAME } from "@/lib/config";
import { AppLogo } from "@/components/ui/AppLogo";
import { cn } from "@/lib/cn";

/**
 * Boot splash (owner direction 2026-12-08): the application logo shows
 * while the app opens and data layers initialize, then fades out.
 * The rainbow gradient lives only inside this brand asset — UI chrome
 * stays neutral per the design system (decision D-F10).
 */
export function SplashScreen({
  leaving,
  onDismiss,
}: {
  leaving: boolean;
  /** Optional owner-controlled dismiss; tap/click and the safety timer also dismiss locally. */
  onDismiss?: () => void;
}) {
  const [dismissed, setDismissed] = React.useState(false);

  // Safety net: never trap users behind the logo if the parent stalls.
  React.useEffect(() => {
    const t = setTimeout(() => setDismissed(true), 3000);
    return () => clearTimeout(t);
  }, []);

  const gone = leaving || dismissed;

  return (
    <div
      role="status"
      aria-label="Loading AgentStore"
      aria-hidden={gone}
      onClick={() => {
        if (!gone) {
          setDismissed(true);
          onDismiss?.();
        }
      }}
      className={cn(
        "fixed inset-0 z-palette flex flex-col items-center justify-center gap-4 bg-bg transition-opacity duration-base ease-standard motion-reduce:transition-none",
        gone ? "pointer-events-none opacity-0" : "cursor-pointer opacity-100",
      )}
    >
      <AppLogo size={112} plain />
      <p className="type-title-2">{APP_NAME}</p>
      <p className="type-footnote text-ink-2">Loading…</p>
    </div>
  );
}

/** Route-level loading mark (app/loading.tsx): logo while pages stream. */
export function LoadingMark() {
  return (
    <div className="flex flex-col items-center gap-6 py-16">
      <AppLogo size={64} plain />
      <div aria-hidden className="flex w-56 flex-col gap-2">
        <div className="h-4 animate-pulse rounded-md bg-surface-2 motion-reduce:animate-none" />
        <div className="h-4 w-2/3 animate-pulse rounded-md bg-surface-2 motion-reduce:animate-none" />
        <div className="h-4 w-1/2 animate-pulse rounded-md bg-surface-2 motion-reduce:animate-none" />
      </div>
      <span role="status" className="sr-only">
        Loading
      </span>
    </div>
  );
}
