"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Paperclip, Warning } from "phosphor-react";
import { useAgent } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/cn";

/**
 * New run composer (brief §9.10): task textarea, suggestion chips,
 * attach menu, Run button, cost estimate footnote.
 */
function Composer() {
  const tr = useTranslations("runsPage");
  const searchParams = useSearchParams();
  const slug = searchParams.get("agent") ?? "";
  const router = useRouter();
  const { toast } = useToast();
  const agent = useAgent(slug);
  const [task, setTask] = React.useState("");
  const [attachments, setAttachments] = React.useState<string[]>([]);
  const [starting, setStarting] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const a = agent.data;
  const typicalMinor = a?.pricing.amountMinor ?? 0;
  const capMinor = a?.pricing.maxCostPerRunMinor ?? typicalMinor * 4;

  const run = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !a || starting) return;
    setStarting(true);
    try {
      const res = await api.startRun({ agentSlug: a.slug, task: trimmed });
      router.push(`/runs/${res.runId}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not start the run.", { kind: "error" });
      setStarting(false);
    }
  };

  if (!slug) {
    return (
      <>
        <PageHeader title={tr("newRun")} />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Choose an agent first"
          body="Runs start from an agent page. Pick one and choose Run."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      </>
    );
  }

  if (agent.isLoading) {
    return (
      <>
        <PageHeader title={tr("newRun")} />
        <div aria-hidden className="flex flex-col gap-4">
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-28 w-full rounded-lg" />
        </div>
      </>
    );
  }

  if (!a) {
    return (
      <>
        <PageHeader title={tr("newRun")} />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="We can't find that agent"
          body="It may have been removed. Browse the store instead."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      </>
    );
  }

  return (
    <>
      <PageHeader title={tr("newRun")} />
      <div className="flex items-center gap-3">
        <AgentAvatar agentId={a.avatarSeed} size={40} />
        <div>
          <h2 className="type-title-3">{a.name}</h2>
          <p className="type-subhead text-ink-2">{a.tagline}</p>
        </div>
      </div>

      <div className="console-col mx-auto mt-8">
        <label htmlFor="task-input" className="type-subhead font-medium">
          {tr("whatShould", { name: a.name.split(" ")[0] ?? a.name })}
        </label>
        <textarea
          id="task-input"
          value={task}
          onChange={(e) => setTask(e.target.value)}
          rows={5}
          placeholder={tr("taskPlaceholder")}
          className="type-body mt-2 w-full resize-none rounded-lg bg-surface-2 px-4 py-3 placeholder:text-ink-3 focus:outline-none focus:ring-2 focus:ring-accent"
        />

        <div className="mt-3 flex flex-wrap gap-2">
          {a.canDo.slice(0, 3).map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setTask(c)}
              aria-pressed={task === c}
              className={cn(
                "inline-flex min-h-11 items-center rounded-pill px-4 py-2 type-subhead transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent",
                task === c ? "bg-ink text-bg" : "bg-surface-2",
              )}
            >
              {c}
            </button>
          ))}
        </div>
        <p className="type-footnote mt-2 text-ink-2">
          Tap a suggestion to fill the task box. Nothing runs until you tap Run.
        </p>

        {attachments.length > 0 ? (
          <ul className="mt-3 flex flex-wrap gap-2" aria-label="Attachments">
            {attachments.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  onClick={() => setAttachments(attachments.filter((x) => x !== name))}
                  aria-label={`Remove ${name}`}
                  className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-pill bg-surface-2 px-3 type-footnote focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <span className="min-w-0 truncate">{name}</span> ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            aria-label="Attach a file"
            className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-2 text-ink transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
          >
            <Paperclip size={19} aria-hidden />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            className="sr-only"
            aria-label="Choose files to attach"
            onChange={(e) => {
              const names = Array.from(e.target.files ?? []).map((f) => f.name);
              if (names.length) setAttachments((prev) => [...prev, ...names.slice(0, 5)]);
            }}
          />
          <span className="flex-1" />
          <Button
            variant="primary"
            size="large"
            loading={starting}
            disabled={!task.trim()}
            onClick={() => void run(task)}
          >
            Run
          </Button>
        </div>
        <p className={cn("type-footnote mt-3 text-ink-2 tabular-nums")} aria-live="polite">
          {a.pricing.model === "free"
            ? tr("freeRuns")
            : typicalMinor > 0 && typicalMinor !== capMinor
              ? tr("estimatedCap", { typical: formatMoney(typicalMinor, a.pricing.currency ?? "USD"), cap: formatMoney(capMinor, a.pricing.currency ?? "USD") })
              : tr("cappedAt", { cap: formatMoney(capMinor, a.pricing.currency ?? "USD") })}
        </p>
      </div>
    </>
  );
}

export default function NewRunPage() {
  return (
    <React.Suspense fallback={<p className="type-subhead text-ink-2">Loading…</p>}>
      <Composer />
    </React.Suspense>
  );
}
