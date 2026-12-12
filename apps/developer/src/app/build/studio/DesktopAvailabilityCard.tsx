"use client";

/**
 * Desktop availability card for the Studio playground.
 *
 * Probes the machine-local AgentStore Desktop core (Local Core shell,
 * ADR-0018) once on mount via @/lib/desktopDetect. Renders only when
 * the probe reports the core running on this machine; while the probe
 * is pending and when it reports unavailable (including every
 * non-localhost origin, where the probe does not even fetch), this
 * renders nothing — no placeholder or fake UI in production.
 */

import { useEffect, useState } from "react";
import {
  LOCAL_CORE_BASE_URL,
  probeLocalCore,
  type LocalCoreProbeResult,
} from "@/lib/desktopDetect";

export function DesktopAvailabilityCard() {
  const [probe, setProbe] = useState<LocalCoreProbeResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    void probeLocalCore().then((result) => {
      if (!cancelled) {
        setProbe(result);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!probe?.available) {
    return null;
  }

  const versionSuffix = probe.version ? ` (core v${probe.version})` : "";

  return (
    <div className="studio-desktop-card">
      <p>
        AgentStore Desktop is running on this machine{versionSuffix}. You
        can also run this agent as an interactive chat there.
      </p>
      <p className="studio-desktop-actions">
        <a
          className="button button-primary"
          href={LOCAL_CORE_BASE_URL}
          target="_blank"
          rel="noopener"
        >
          Open Desktop
        </a>
      </p>
    </div>
  );
}
