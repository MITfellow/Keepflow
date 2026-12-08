"use client";

import { Warning } from "phosphor-react";
import { Button } from "@/components/ui/Button";
import { StateBlock } from "@/components/ui/Feedback";

/** Route error boundary (brief §9.20): plain explanation + retry. Details stay technical-behind-disclosure. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <StateBlock
      icon={<Warning size={64} weight="light" aria-hidden />}
      title="Something went wrong"
      body="This page hit a snag. Your saved work is unaffected — try again, and if it keeps happening, tell us what you were doing."
      action={
        <div className="flex flex-col items-center gap-3">
          <Button variant="primary" onClick={reset}>
            Try again
          </Button>
          <details className="text-left">
            <summary className="type-footnote cursor-pointer text-ink-2 focus-visible:outline-2 focus-visible:outline-accent">
              Technical details
            </summary>
            <p className="type-mono mt-1 max-w-md rounded-md bg-surface-2 p-3 text-ink-2">
              {error.message}
              {error.digest ? ` (${error.digest})` : ""}
            </p>
          </details>
        </div>
      }
    />
  );
}
