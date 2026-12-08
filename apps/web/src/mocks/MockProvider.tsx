"use client";

import * as React from "react";
import { SplashScreen } from "@/components/shell/SplashScreen";

/**
 * Starts the MSW mock worker when NEXT_PUBLIC_API_MODE=mock (the
 * default until a real backend exists). UI code never knows whether
 * responses are mocked or real — both speak the same contract.
 * Shows the application logo splash while the worker initializes.
 */
export function MockProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = React.useState(false);
  const [leaving, setLeaving] = React.useState(false);
  const [gone, setGone] = React.useState(false);
  const mountedAt = React.useRef<number>(Date.now());

  React.useEffect(() => {
    const mode = process.env.NEXT_PUBLIC_API_MODE ?? "mock";
    // Real mode (M3): a configured API base URL disables the mock worker
    // entirely — handlers use wildcard paths and would otherwise
    // intercept cross-origin catalog reads.
    if (mode !== "mock" || process.env.NEXT_PUBLIC_API_BASE_URL) {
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

  React.useEffect(() => {
    if (!ready) return;
    // Minimum splash display 450ms so the logo beat reads as intentional,
    // never a sub-perceptual flash (brief §12 anti-flicker spirit) —
    // kept short so it does not dominate LCP.
    const elapsed = Date.now() - mountedAt.current;
    const wait = Math.max(0, 450 - elapsed);
    const t1 = setTimeout(() => setLeaving(true), wait);
    const t2 = setTimeout(() => setGone(true), wait + 260);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [ready]);

  return (
    <>
      {ready ? children : null}
      {!gone ? <SplashScreen leaving={leaving} /> : null}
    </>
  );
}
