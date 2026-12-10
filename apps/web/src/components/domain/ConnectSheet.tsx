"use client";

import * as React from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Warning } from "phosphor-react";
import type { Tool } from "@/lib/api/contract";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { ProgressBar } from "@/components/ui/Progress";
import { api } from "@/lib/api/client";

/**
 * Connect flow (brief §9.4): one sheet, three steps —
 * consent (plain-language scopes), authorizing (progress),
 * success (400ms check draw). Failure shows cause + Retry.
 */
export function ConnectSheet({
  tool,
  open,
  onClose,
  onConnected,
}: {
  tool: Tool | null;
  open: boolean;
  onClose: () => void;
  onConnected?: () => void;
}) {
  const [step, setStep] = React.useState<"consent" | "authorizing" | "success" | "error">("consent");
  const [error, setError] = React.useState<string | null>(null);
  const timers = React.useRef<Array<ReturnType<typeof setTimeout>>>([]);

  React.useEffect(() => {
    if (open) {
      setStep("consent");
      setError(null);
    }
    const current = timers.current;
    return () => current.forEach(clearTimeout);
  }, [open, tool]);

  if (!tool) return null;

  const connect = () => {
    setStep("authorizing");
    timers.current.push(
      setTimeout(() => {
        void api
          .connectTool(tool.slug)
          .then(() => {
            setStep("success");
            onConnected?.();
          })
          .catch((e: unknown) => {
            setError(e instanceof Error ? e.message : "Connecting failed. Please try again.");
            setStep("error");
          });
      }, 1200),
    );
  };

  const footer = (() => {
    switch (step) {
      case "consent":
        return (
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={connect}>Connect {tool.name}</Button>
          </div>
        );
      case "authorizing":
        return (
          <div className="flex justify-end">
            <Button variant="plain" onClick={onClose}>Cancel</Button>
          </div>
        );
      case "success":
        return (
          <div className="flex justify-end">
            <Button variant="primary" onClick={onClose}>Done</Button>
          </div>
        );
      case "error":
        return (
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={connect}>Retry</Button>
          </div>
        );
    }
  })();

  const titles = {
    consent: `Connect ${tool.name}`,
    authorizing: `Connecting ${tool.name}…`,
    success: "Connected",
    error: "Could not connect",
  } as const;

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()} title={titles[step]} footer={footer}>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={step}
          initial={{ x: 24, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: -24, opacity: 0 }}
          transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }}
        >
          {step === "consent" ? (
            <div className="flex flex-col gap-4">
              <p className="type-body text-ink-2">{tool.tagline}. Agents will only use this connection inside the permissions you grant, and you can disconnect any time.</p>
              <div>
                <h3 className="type-subhead mb-1 font-semibold">Agents can</h3>
                <ul className="divide-y divide-line">
                  {tool.scopes.map((s) => (
                    <li key={s} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5">
                      <span className="type-body min-w-0 flex-1 basis-40">{scopeSentence(s)}</span>
                      <code className="type-mono shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 text-ink-2">{s}</code>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {step === "authorizing" ? (
            <div className="flex flex-col items-center gap-4 py-8">
              <ProgressBar label={`Connecting ${tool.name}`} />
              <p className="type-subhead text-ink-2">Waiting for {tool.name} to confirm…</p>
            </div>
          ) : null}

          {step === "success" ? (
            <div className="flex flex-col items-center gap-3 py-6 text-center">
              <motion.svg
                viewBox="0 0 52 52"
                className="h-16 w-16"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.4, ease: "easeOut" }}
                aria-hidden
              >
                <circle cx="26" cy="26" r="24" fill="none" stroke="var(--success)" strokeWidth="2.5" />
                <motion.path
                  d="M16 27l7 7 13-14"
                  fill="none"
                  stroke="var(--success)"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  initial={{ pathLength: 0 }}
                  animate={{ pathLength: 1 }}
                  transition={{ duration: 0.4, ease: "easeOut", delay: 0.1 }}
                />
              </motion.svg>
              <h3 className="type-title-3">Connected</h3>
              <p className="type-subhead text-ink-2">
                {tool.name} is connected. Revoke it any time from Tools or this page.
              </p>
            </div>
          ) : null}

          {step === "error" ? (
            <div className="flex flex-col items-center gap-3 py-6 text-center">
              <Warning size={48} weight="light" className="text-warning" aria-hidden />
              <h3 className="type-title-3">Could not connect</h3>
              <p className="type-subhead max-w-sm text-ink-2">{error}</p>
            </div>
          ) : null}
        </motion.div>
      </AnimatePresence>
    </Sheet>
  );
}

function scopeSentence(scope: string): string {
  const [resource, verb] = scope.split(":");
  const nouns: Record<string, string> = {
    mail: "your email",
    calendar: "your calendar",
    files: "your files",
    web: "the web",
    repo: "your code",
    contacts: "your contacts",
    crm: "your CRM records",
    tickets: "support tickets",
    chat: "chat messages",
    sheets: "your spreadsheets",
    tasks: "your tasks",
    notes: "your notes",
  };
  const noun = nouns[resource ?? ""] ?? "your data";
  switch (verb) {
    case "read":
      return `Read ${noun}`;
    case "write":
    case "draft":
      return `Change ${noun} (drafts for your review)`;
    case "send":
      return `Send on your behalf via ${noun}`;
    case "charge":
      return "Charge within limits you set";
    default:
      return `Use ${noun}`;
  }
}
