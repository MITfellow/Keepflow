"use client";

import * as React from "react";

/**
 * Starts the MSW mock worker when NEXT_PUBLIC_API_MODE=mock (the
 * default until a real backend exists). UI code never knows whether
 * responses are mocked or real — both speak the same contract.
 */
export function MockProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = React.useState(false);

  React.useEffect(() => {
    const mode = process.env.NEXT_PUBLIC_API_MODE ?? "mock";
    if (mode !== "mock") {
      setReady(true);
      return;
    }
    let cancelled = false;
    import("./browser")
      .then(async ({ worker }) => {
        await worker.start();
        if (!cancelled) setReady(true);
      })
      .catch(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!ready) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-bg">
        <span className="type-subhead text-ink-2">Starting…</span>
      </div>
    );
  }
  return <>{children}</>;
}
