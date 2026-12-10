"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl } from "@/components/ui/Controls";
import { Skeleton } from "@/components/ui/Progress";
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
  const queryClient = useQueryClient();
  const [type, setType] = React.useState<ToolType | "all">("all");
  const [connectTool, setConnectTool] = React.useState<Tool | null>(null);
  const tools = useTools(type === "all" ? undefined : type);
  const items = tools.data?.items ?? [];

  const disconnect = (tool: Tool) => {
    void api
      .connectTool(tool.slug)
      .then(() => queryClient.invalidateQueries({ queryKey: ["tools"] }))
      .catch(() => undefined);
    // Mock disconnect: refetch after marking via connect endpoint counterpart.
    // Real mode goes through the gated client helper (honest errors, no blind invalidation).
    void api
      .disconnectConnection(tool.id)
      .then(() => queryClient.invalidateQueries({ queryKey: ["tools"] }))
      .catch(() => undefined);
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
      ) : (
        <div className="mt-4 grid gap-x-10 md:grid-cols-2">
          {items.map((tool) => (
            <div key={tool.id} className={cn("border-b border-line")}>
              <p className="sr-only">{toolTypeLabel(tool.type)}</p>
              <ToolRow
                tool={tool}
                onConnect={(tl) => setConnectTool(tl)}
                onDisconnect={disconnect}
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
    </>
  );
}
