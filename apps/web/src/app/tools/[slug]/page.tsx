"use client";

import * as React from "react";
import { useParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Warning } from "phosphor-react";
import { useAgents, useTool } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { ToolGlyphTile, toolTypeLabel } from "@/components/domain/ToolRow";
import { RowShelf } from "@/components/domain/RowShelf";
import dynamic from "next/dynamic";

const ConnectSheet = dynamic(
  () => import("@/components/domain/ConnectSheet").then((m) => m.ConnectSheet),
  { ssr: false },
);
import { PermissionGroups } from "@/components/domain/Permissions";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import type { PermissionScope } from "@/lib/api/contract";

export default function ToolDetailPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const queryClient = useQueryClient();
  const tool = useTool(slug);
  const agents = useAgents({ limit: 50 });
  const { toast } = useToast();
  const [connectOpen, setConnectOpen] = React.useState(false);
  const [disconnectOpen, setDisconnectOpen] = React.useState(false);

  const t = tool.data;
  const using = (agents.data?.items ?? []).filter((a) => (a.toolsUsed ?? []).includes(slug));

  if (tool.isLoading) {
    return (
      <>
        <PageHeader title="Tool" />
        <div aria-hidden className="flex flex-col gap-4">
          <Skeleton className="h-16 w-16 rounded-xl" />
          <Skeleton className="h-8 w-1/3" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
      </>
    );
  }

  if (tool.isError || !t) {
    return (
      <>
        <PageHeader title="Tool" />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="We can't find that tool"
          body="It may have been retired. Browse the tools list to find something similar."
          action={
            <Button variant="tonal" onClick={() => void tool.refetch()}>Retry</Button>
          }
        />
      </>
    );
  }

  const connected = t.connectionState === "connected";
  const scopes: PermissionScope[] = t.scopes.map((s) => ({
    scope: s,
    resourcePattern: s,
    risk: s.includes("write") || s.includes("send") || s.includes("charge") ? "medium" : "low",
    justification: t.tagline,
    alwaysRequiresApproval: s.includes("send") || s.includes("charge"),
  }));

  const steps = t.setupSteps ?? [
    `Choose Connect and review the permissions ${t.name} needs.`,
    `Sign in to ${t.name} when prompted — credentials stay with the provider, never with us.`,
    "Approve the exact scopes. Anything new later asks again.",
    "Done. Disconnect any time from here.",
  ];

  return (
    <>
      <PageHeader title={t.name} />
      <header className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
        <ToolGlyphTile tool={t} size={88} />
        <div className="min-w-0 flex-1">
          <p className="type-caption eyebrow-caps text-ink-2">{toolTypeLabel(t.type)}</p>
          <h1 className="type-large-title mt-1">{t.name}</h1>
          <p className="type-body mt-1 text-ink-2">{t.tagline}</p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {connected ? (
              <>
                <span className="type-subhead inline-flex min-h-11 items-center gap-1.5 font-medium text-success">
                  <Check size={17} weight="bold" aria-hidden /> Connected
                </span>
                <Button variant="secondary" onClick={() => setDisconnectOpen(true)}>
                  Disconnect
                </Button>
              </>
            ) : (
              <Button variant="primary" size="large" onClick={() => setConnectOpen(true)}>
                Connect
              </Button>
            )}
          </div>
        </div>
      </header>

      <p className="type-body mt-8 max-w-3xl">{t.description}</p>

      <section aria-label="Permissions" className="mt-10 border-t border-line pt-8">
        <SectionHeader title="What agents can do with it" />
        <div className="max-w-3xl">
          <PermissionGroups permissions={scopes} />
        </div>
      </section>

      <section aria-label="Setup guide" className="mt-10 border-t border-line pt-8">
        <SectionHeader title="Setup" />
        <ol className="flex max-w-2xl flex-col gap-3">
          {steps.map((step, i) => (
            <li key={i} className="type-body flex items-start gap-3">
              <span
                aria-hidden
                className="type-subhead flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-2 font-semibold text-ink tabular-nums"
              >
                {i + 1}
              </span>
              <span className="min-w-0 pt-1">{step}</span>
            </li>
          ))}
        </ol>
      </section>

      {using.length > 0 ? (
        <section aria-label="Agents that use this tool" className="mt-10 border-t border-line pt-8">
          <SectionHeader title="Agents that use this tool" />
          <RowShelf label={`Agents using ${t.name}`} agents={using} />
        </section>
      ) : null}

      <ConnectSheet
        tool={t}
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        onConnected={() => void queryClient.invalidateQueries({ queryKey: ["tool", slug] })}
      />

      <Sheet
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        title={`Disconnect ${t.name}?`}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" onClick={() => setDisconnectOpen(false)}>Keep connected</Button>
            <Button
              variant="destructive-plain"
              onClick={async () => {
                try {
                  await api.disconnectConnection(t.id);
                  void queryClient.invalidateQueries({ queryKey: ["tool", slug] });
                  setDisconnectOpen(false);
                  toast(`${t.name} disconnected. Agents can no longer use it until you connect it again.`);
                } catch {
                  toast("Could not disconnect. Please try again.", { kind: "error" });
                }
              }}
            >
              Disconnect
            </Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          {t.name} will be disconnected from your workspace. Agents will no longer be able to
          use it until you connect it again. Nothing is deleted — your settings for it stay.
        </p>
      </Sheet>
    </>
  );
}
