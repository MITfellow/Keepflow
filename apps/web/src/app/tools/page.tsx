"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { Warning, Wrench } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl } from "@/components/ui/Controls";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { ToolRow, toolTypeLabel } from "@/components/domain/ToolRow";
import dynamic from "next/dynamic";

const ConnectSheet = dynamic(
  () => import("@/components/domain/ConnectSheet").then((m) => m.ConnectSheet),
  { ssr: false },
);
import { useTools } from "@/lib/api/hooks";
import { api } from "@/lib/api/client";
import type { Tool, ToolType } from "@/lib/api/contract";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "@/lib/cn";

const TYPE_FILTERS: Array<{ value: ToolType | "all"; label: string }> = [
  { value: "all", label: "All" },
  { value: "integration", label: "Integrations" },
  { value: "skill", label: "Skills" },
  { value: "connector", label: "Data connectors" },
  { value: "browser", label: "Browser tools" },
  { value: "runtime", label: "Code runtimes" },
  { value: "knowledge", label: "Knowledge packs" },
];

export default function ToolsPage() {
  const t = useTranslations("nav");
  const tt = useTranslations("toolsPage");
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [type, setType] = React.useState<ToolType | "all">("all");
  const [connectTool, setConnectTool] = React.useState<Tool | null>(null);
  const [disconnectTool, setDisconnectTool] = React.useState<Tool | null>(null);
  const tools = useTools(type === "all" ? undefined : type);
  const items = tools.data?.items ?? [];

  // Single disconnect call. (Previously this also fired connectTool in
  // parallel, racing the disconnect and briefly reconnecting the tool.)
  const disconnect = async () => {
    if (!disconnectTool) return;
    const tool = disconnectTool;
    try {
      await api.disconnectConnection(tool.id);
      void queryClient.invalidateQueries({ queryKey: ["tools"] });
      setDisconnectTool(null);
      toast(`${tool.name} disconnected. Agents can no longer use it until you connect it again.`);
    } catch {
      toast("Could not disconnect. Please try again.", { kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title={t("tools")} />
      <p className="type-subhead text-ink-2">
        {tt("intro")}
      </p>

      <div className="shelf-scroll -mx-4 mt-5 overflow-x-auto px-4 pb-1 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
        <SegmentedControl
          label="Tool type"
          options={TYPE_FILTERS}
          value={type}
          onChange={setType}
        />
      </div>

      {tools.isLoading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton className="h-12 w-12 rounded-md" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/4" />
                <Skeleton className="h-4 w-1/2" />
              </div>
              <Skeleton className="h-8 w-20 rounded-pill" />
            </div>
          ))}
        </div>
      ) : tools.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Tools could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void tools.refetch()}>Retry</Button>}
        />
      ) : items.length === 0 ? (
        <StateBlock
          icon={<Wrench size={64} weight="light" aria-hidden />}
          title="No tools here"
          body={
            type === "all"
              ? "No tools are available right now. Check back soon."
              : "No tools in this category. Try a different category."
          }
          action={
            type !== "all" ? (
              <Button variant="tonal" onClick={() => setType("all")}>Show all tools</Button>
            ) : undefined
          }
        />
      ) : (
        <div className="mt-4 grid gap-x-10 md:grid-cols-2">
          {items.map((tool) => (
            <div key={tool.id} className={cn("border-b border-line")}>
              <p className="sr-only">{toolTypeLabel(tool.type)}</p>
              <ToolRow
                tool={tool}
                onConnect={(tl) => setConnectTool(tl)}
                onDisconnect={(tl) => setDisconnectTool(tl)}
              />
            </div>
          ))}
        </div>
      )}

      <ConnectSheet
        tool={connectTool}
        open={Boolean(connectTool)}
        onClose={() => setConnectTool(null)}
        onConnected={() => void queryClient.invalidateQueries({ queryKey: ["tools"] })}
      />

      <Sheet
        open={Boolean(disconnectTool)}
        onOpenChange={(o) => !o && setDisconnectTool(null)}
        title={disconnectTool ? `Disconnect ${disconnectTool.name}?` : "Disconnect"}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" onClick={() => setDisconnectTool(null)}>Keep connected</Button>
            <Button variant="destructive-plain" onClick={() => void disconnect()}>Disconnect</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          {disconnectTool?.name} will be disconnected from your workspace. Agents will no
          longer be able to use it until you connect it again. Nothing is deleted — your
          settings for it stay.
        </p>
      </Sheet>
    </>
  );
}
