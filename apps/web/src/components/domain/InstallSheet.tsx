"use client";

import * as React from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Warning } from "phosphor-react";
import { useRouter } from "next/navigation";
import type { AgentDetail } from "@/lib/api/contract";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { ProgressRing } from "@/components/ui/Progress";
import { Radio } from "@/components/ui/Controls";
import { PermissionGroups } from "./Permissions";
import { api } from "@/lib/api/client";
import { useAgent, useMe, useTools } from "@/lib/api/hooks";
import { useInstallStore } from "@/lib/install-state";
import { summarizePermissions } from "@/lib/permission-summary";
import { formatMoney } from "@/lib/format";
import { useToast } from "@/components/ui/Feedback";
import { cn } from "@/lib/cn";

/**
 * Slug-based entry: fetches the detail record, then renders the flow.
 * Lets any AddButton (rows, cards, shelves) open the same sheet
 * without threading full detail objects through list payloads.
 */
export function InstallSheetForSlug({
  slug,
  open,
  onClose,
}: {
  slug: string;
  open: boolean;
  onClose: () => void;
}) {
  const fetched = useAgent(open ? slug : "");
  if (!fetched.data) {
    return (
      <Sheet open={open} onOpenChange={(o) => !o && onClose()} title="Add agent">
        <p role="status" className="type-subhead text-ink-2">Loading…</p>
      </Sheet>
    );
  }
  return <InstallSheet agent={fetched.data} open={open} onClose={onClose} />;
}


type Step = "review" | "connect" | "payment" | "setup" | "done";

const SETUP_STEPS = ["Verifying the package", "Granting permissions", "Preparing your workspace"] as const;

export function InstallSheet({
  agent,
  open,
  onClose,
}: {
  agent: AgentDetail;
  open: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const me = useMe();
  const tools = useTools();
  const setInstall = useInstallStore((s) => s.set);

  const paid = agent.pricing.model !== "free";
  const requiredTools = React.useMemo(
    () => (tools.data?.items ?? []).filter((t) => agent.toolsUsed.includes(t.slug)),
    [tools.data, agent.toolsUsed],
  );
  const allConnected = requiredTools.every((t) => t.connectionState === "connected");

  const [step, setStep] = React.useState<Step>("review");
  const [approvalMode, setApprovalMode] = React.useState<"ask_every_time" | "ask_risky" | "autonomous">(
    agent.defaultApprovalMode,
  );
  const [spendCap, setSpendCap] = React.useState(500);
  const [enabledScopes, setEnabledScopes] = React.useState<Record<string, boolean>>({});
  const [setupIdx, setSetupIdx] = React.useState(0);
  const [authed, setAuthed] = React.useState(false);
  const timers = React.useRef<Array<ReturnType<typeof setTimeout>>>([]);

  React.useEffect(() => {
    const timersRef = timers;
    if (open) {
      setStep("review");
      setSetupIdx(0);
      setAuthed(false);
      setEnabledScopes({});
    }
    return () => timersRef.current.forEach(clearTimeout);
  }, [open]);

  const hasHighRisk = agent.permissions.some((p) => p.risk === "high");
  const hasSpend = agent.permissions.some((p) => p.scope.toLowerCase().includes("money"));

  const goNext = () => {
    if (step === "review") {
      if (requiredTools.length > 0 && !allConnected) setStep("connect");
      else if (paid) setStep("payment");
      else startSetup();
    } else if (step === "connect") {
      if (paid) setStep("payment");
      else startSetup();
    }
  };

  const [connecting, setConnecting] = React.useState<string | null>(null);

  const startSetup = () => {
    setStep("setup");
    setSetupIdx(0);
    setInstall(agent.id, { status: "provisioning", progress: 0 });
    SETUP_STEPS.forEach((_, i) => {
      timers.current.push(
        setTimeout(() => {
          setSetupIdx(i + 1);
          setInstall(agent.id, { status: "provisioning", progress: (i + 1) / SETUP_STEPS.length });
        }, 550 * (i + 1)),
      );
    });
    timers.current.push(
      setTimeout(() => {
        void api
          .install({ agentSlug: agent.slug, approvalMode, spendCapMinor: hasSpend ? spendCap : undefined })
          .then(() => {
            setInstall(agent.id, { status: "ready" });
            setStep("done");
          })
          .catch(() => {
            setInstall(agent.id, { status: "error", reason: "Setup could not finish. Try again." });
            onClose();
          });
      }, 550 * SETUP_STEPS.length + 350),
    );
  };

  const stopSetup = () => {
    timers.current.forEach(clearTimeout);
    setInstall(agent.id, { status: "paused", progress: setupIdx / SETUP_STEPS.length });
    onClose();
    toast("Adding paused. Tap the button to resume.");
  };

  const footer = (() => {
    switch (step) {
      case "review":
        return (
          <div className="flex justify-end">
            <Button variant="primary" onClick={goNext}>
              Continue
            </Button>
          </div>
        );
      case "connect":
        return (
          <div className="flex justify-end">
            <Button variant="primary" disabled={!allConnected} onClick={goNext}>
              Continue
            </Button>
          </div>
        );
      case "payment":
        return (
          <div className="flex justify-end">
            <Button variant="primary" disabled={!authed} onClick={startSetup}>
              Hire for {formatMoney(agent.pricing.amountMinor ?? 0, agent.pricing.currency ?? "USD")}
            </Button>
          </div>
        );
      case "setup":
        return (
          <div className="flex justify-end">
            <Button variant="plain" onClick={stopSetup}>
              Stop
            </Button>
          </div>
        );
      case "done":
        return (
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => { onClose(); router.push(`/workspace/agents/${agent.slug}`); }}>
              Configure
            </Button>
            <Button
              variant="primary"
              onClick={() => { onClose(); router.push(`/runs/new?agent=${agent.slug}`); }}
            >
              Open
            </Button>
          </div>
        );
    }
  })();

  const titles: Record<Step, string> = {
    review: `Review what ${agent.name.split(" ")[0]} can do`,
    connect: "Connect tools",
    payment: "Payment",
    setup: "Setting up",
    done: "Added",
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={titles[step]}
      wide={step === "review"}
      footer={footer}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={step}
          initial={{ x: 24, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: -24, opacity: 0 }}
          transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }}
          className="motion-reduce:transition-none"
        >
          {step === "review" ? (
            <div className="flex flex-col gap-5">
              <p className="type-body">{summarizePermissions(agent.permissions)}</p>
              <PermissionGroups
                permissions={agent.permissions}
                editable
                enabledByScope={enabledScopes}
                onEnabledChange={(scope, v) => setEnabledScopes((s) => ({ ...s, [scope]: v }))}
                spendCapMinor={hasSpend ? spendCap : undefined}
                onSpendCapChange={hasSpend ? setSpendCap : undefined}
                formatMoney={(m) => formatMoney(m, agent.pricing.currency ?? "USD")}
                dataRows={
                  <>
                    <div className="py-3">
                      <p className="type-subhead">
                        Keeps your data for{" "}
                        <span className="font-medium">
                          {agent.dataHandling.retention === "none"
                            ? "no retention period"
                            : agent.dataHandling.retention === "30d"
                              ? "30 days"
                              : "indefinitely"}
                        </span>
                        {agent.dataHandling.usedForTraining ? ", and may use it to train models" : ", and does not use it for training"}.
                      </p>
                    </div>
                  </>
                }
              />
              <fieldset>
                <legend className="type-subhead mb-2 font-semibold">Ask before acting?</legend>
                <div className="flex flex-col gap-2">
                  {(
                    [
                      { v: "ask_every_time", title: "Ask me every time", sub: "You approve every action, every time." },
                      { v: "ask_risky", title: "Ask me for risky actions", sub: "Recommended. Routine work flows; risky actions pause for you.", rec: true },
                      { v: "autonomous", title: "Run on its own", sub: "No approvals. Stays inside the permissions and caps above." },
                    ] as const
                  ).map((opt) => (
                    <label
                      key={opt.v}
                      className={cn(
                        "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors duration-fast",
                        approvalMode === opt.v ? "border-accent bg-accent-tint" : "border-line hover:bg-surface-2",
                      )}
                    >
                      <input
                        type="radio"
                        name="approval-mode"
                        className="sr-only"
                        checked={approvalMode === opt.v}
                        onChange={() => setApprovalMode(opt.v)}
                      />
                      <span className="mt-0.5">
                        <Radio label={opt.title} checked={approvalMode === opt.v} />
                      </span>
                      <span>
                        <span className="type-headline">
                          {opt.title}
                          {"rec" in opt && opt.rec ? (
                            <span className="type-footnote ml-2 text-ink-2">(recommended)</span>
                          ) : null}
                        </span>
                        <span className="type-subhead block text-ink-2">{opt.sub}</span>
                      </span>
                    </label>
                  ))}
                </div>
                {approvalMode === "autonomous" && hasHighRisk ? (
                  <div className="mt-3 flex items-start gap-2 rounded-lg bg-warning/10 p-3">
                    <Warning size={18} className="mt-0.5 shrink-0 text-warning" weight="fill" aria-hidden />
                    <p className="type-subhead">
                      This agent can do high-risk things. Without approvals, your caps and permissions are the only limits.
                    </p>
                  </div>
                ) : null}
              </fieldset>
            </div>
          ) : null}

          {step === "connect" ? (
            <div className="flex flex-col gap-3">
              <p className="type-body text-ink-2">
                Connect the tools {agent.name} needs. Continue unlocks when they are all connected.
              </p>
              {requiredTools.map((t) => (
                <div key={t.id} className="flex items-center justify-between gap-3 border-b border-line py-3">
                  <div>
                    <p className="type-headline">{t.name}</p>
                    <p className="type-subhead text-ink-2">{t.tagline}</p>
                  </div>
                  {t.connectionState === "connected" ? (
                    <span className="inline-flex items-center gap-1.5 type-subhead font-medium text-success">
                      <Check size={16} weight="bold" aria-hidden /> Connected
                    </span>
                  ) : (
                    <Button
                      variant="tonal"
                      size="small"
                      loading={connecting === t.slug}
                      onClick={() => {
                        setConnecting(t.slug);
                        void api
                          .connectTool(t.slug)
                          .then(() => tools.refetch())
                          .finally(() => setConnecting(null));
                      }}
                    >
                      Connect
                    </Button>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {step === "payment" ? (
            <div className="flex flex-col gap-4">
              <div className="rounded-lg bg-surface-2 p-4">
                <p className="type-headline">{agent.pricing.displayText}</p>
                <p className="type-subhead mt-1 text-ink-2">
                  Credit balance:{" "}
                  <span className="tabular-nums">
                    {me.data ? formatMoney(me.data.creditsMinor, me.data.countryRegion === "IN" ? "INR" : "USD") : "…"}
                  </span>
                  . Charged per completed run, capped by your spending limit.
                </p>
              </div>
              {authed ? (
                <p className="type-subhead flex items-center gap-2 text-success">
                  <Check size={16} weight="bold" aria-hidden /> Verified. You can hire now.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  <p className="type-subhead text-ink-2">Confirm it is you before money moves.</p>
                  <div>
                    <Button variant="secondary" onClick={() => setAuthed(true)}>
                      Re-authenticate
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {step === "setup" ? (
            <div className="flex flex-col items-center gap-6 py-6">
              <ProgressRing value={setupIdx / SETUP_STEPS.length} size={44} label="Setting up">
                <span className="type-footnote font-semibold tabular-nums">
                  {Math.round((setupIdx / SETUP_STEPS.length) * 100)}%
                </span>
              </ProgressRing>
              <ul className="flex w-full max-w-xs flex-col gap-2.5">
                {SETUP_STEPS.map((label, i) => (
                  <li key={label} className="flex items-center gap-2.5">
                    <span
                      aria-hidden
                      className={cn(
                        "flex h-5 w-5 items-center justify-center rounded-full border",
                        i < setupIdx ? "border-success bg-success text-white" : "border-line-strong text-transparent",
                      )}
                    >
                      <Check size={12} weight="bold" />
                    </span>
                    <span className={cn("type-body", i < setupIdx ? "text-ink" : "text-ink-2")}>{label}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {step === "done" ? (
            <div className="flex flex-col items-center gap-3 py-6 text-center">
              <motion.svg
                viewBox="0 0 52 52"
                className="h-16 w-16"
                initial={{ scale: 0.9, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ duration: 0.32, ease: [0.2, 0, 0, 1] }}
                aria-hidden
              >
                <circle cx="26" cy="26" r="24" fill="none" stroke="var(--success)" strokeWidth="2.5" />
                <path d="M16 27l7 7 13-14" fill="none" stroke="var(--success)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
              </motion.svg>
              <h3 className="type-title-3">Added to your workspace</h3>
              <p className="type-subhead max-w-sm text-ink-2">
                {agent.name} is ready. Open it to run a first task, or configure its instructions and schedule.
              </p>
            </div>
          ) : null}
        </motion.div>
      </AnimatePresence>
    </Sheet>
  );
}
