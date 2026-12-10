"use client";

import * as React from "react";
import { PageHeader } from "@/components/shell/AppShell";
import { Chip } from "@/components/ui/Controls";
import { getMockMode, setMockMode, type MockMode } from "@/mocks/state";
import { ReauthSheet } from "@/components/domain/ReauthSheet";
import { Button } from "@/components/ui/Button";

/** Dev-only panel (brief §11): force slow / failing / offline mock responses. */
export default function DevPanelPage() {
  const [mode, setMode] = React.useState<MockMode>("normal");
  const [reauthOpen, setReauthOpen] = React.useState(false);

  React.useEffect(() => {
    setMode(getMockMode());
  }, []);

  const choose = (m: MockMode) => {
    setMode(m);
    setMockMode(m);
    window.location.reload();
  };

  if (process.env.NODE_ENV === "production") {
    // Launch gate L-5: mock controls never ship in production builds.
    return (
      <>
        <PageHeader title="Mock controls" contextLine="Developer" />
        <p className="type-body max-w-xl text-ink-2">This developer panel is not available in production builds.</p>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Mock controls" contextLine="Developer" />
      <p className="type-body max-w-xl text-ink-2">
        Force how the mock API behaves so every loading, error, and offline
        state can be seen and tested. Reloads the page after each change.
      </p>
      <div className="mt-6 flex flex-wrap gap-2">
        {(["normal", "slow", "failing", "offline"] as const).map((m) => (
          <Chip key={m} selected={mode === m} onSelect={() => choose(m)}>
            {m}
          </Chip>
        ))}
      </div>
      <p className="type-footnote mt-4 text-ink-2">
        Current mode: <span className="font-medium text-ink">{mode}</span>. Stored
        locally; reset by choosing normal.
      </p>
      <div className="mt-8 border-t border-line pt-6">
        <h2 className="type-title-3">Session expiry</h2>
        <p className="type-subhead mt-1 text-ink-2">
          Preview the re-authentication sheet that preserves your place.
        </p>
        <Button variant="tonal" className="mt-3" onClick={() => setReauthOpen(true)}>
          Simulate session expiry
        </Button>
      </div>
      <ReauthSheet open={reauthOpen} onClose={() => setReauthOpen(false)} />
    </>
  );
}
