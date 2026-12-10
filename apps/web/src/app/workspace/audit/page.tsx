"use client";

import * as React from "react";
import { CaretDown, DownloadSimple, Warning } from "phosphor-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useAudit } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { SearchField } from "@/components/ui/FormFields";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { formatExactDate } from "@/lib/format";
import { cn } from "@/lib/cn";

/** Audit log (brief §9.16): filterable, expandable rows, CSV/JSON export. */
export default function AuditPage() {
  const audit = useAudit();
  const [query, setQuery] = React.useState("");
  const [expanded, setExpanded] = React.useState<string | null>(null);

  const items = (audit.data?.items ?? []).filter((e) =>
    !query ||
    `${e.actor} ${e.action} ${e.target} ${e.detail}`.toLowerCase().includes(query.toLowerCase()),
  );

  const exportAs = (format: "csv" | "json") => {
    const rows = audit.data?.items ?? [];
    let content: string;
    let type: string;
    if (format === "json") {
      content = JSON.stringify(rows, null, 2);
      type = "application/json";
    } else {
      content = ["at,actor,action,target,detail", ...rows.map((r) => [r.at, r.actor, r.action, r.target, r.detail].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))].join("\n");
      type = "text/csv";
    }
    const url = URL.createObjectURL(new Blob([content], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `audit-log.${format}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <PageHeader title="Audit log" />
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-44 flex-1 sm:max-w-sm">
          <SearchField label="Filter audit log" placeholder="Filter by actor, action, or target" value={query} onChange={setQuery} onCancel={() => setQuery("")} />
        </div>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button variant="tonal" size="small">
              <DownloadSimple size={15} aria-hidden /> Export <CaretDown size={13} aria-hidden />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={6} className="z-dropdown w-40 rounded-md bg-surface p-1.5 shadow-e2">
              <DropdownMenu.Item className="flex min-h-11 items-center rounded-md px-3 type-subhead outline-none data-[highlighted]:bg-surface-2" onSelect={() => exportAs("csv")}>
                CSV
              </DropdownMenu.Item>
              <DropdownMenu.Item className="flex min-h-11 items-center rounded-md px-3 type-subhead outline-none data-[highlighted]:bg-surface-2" onSelect={() => exportAs("json")}>
                JSON
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      <p className="type-footnote mt-3 max-w-xl text-ink-2">
        Every agent action and workspace change is recorded here with who, what, and when.
        Entries are append-only and hash-chained.
      </p>

      {audit.isLoading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-3">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12 w-full rounded-lg" />
          ))}
        </div>
      ) : audit.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Audit log could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void audit.refetch()}>Retry</Button>}
        />
      ) : items.length === 0 ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="No matching events"
          body="Try a broader filter."
        />
      ) : (
        <ul className="mt-4 divide-y divide-line rounded-xl border border-line">
          {items.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                onClick={() => setExpanded(expanded === e.id ? null : e.id)}
                aria-expanded={expanded === e.id}
                className="flex w-full items-start gap-3 px-4 py-3 text-left focus-visible:outline-2 focus-visible:outline-accent"
              >
                <span className="type-mono w-32 shrink-0 text-ink-2 tabular-nums max-md:hidden">
                  {e.at.slice(5, 16).replace("T", " ")}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="type-subhead block truncate font-medium">
                    {e.actor} · {e.action}
                  </span>
                  <span className="type-footnote block truncate text-ink-2">{e.detail}</span>
                  <span className="type-footnote block text-ink-2 tabular-nums md:hidden">
                    {formatExactDate(e.at)}
                  </span>
                </span>
                <CaretDown
                  size={16}
                  aria-hidden
                  className={cn("mt-0.5 shrink-0 text-ink-3 transition-transform duration-fast", expanded === e.id && "rotate-180")}
                />
              </button>
              {expanded === e.id ? (
                <div className="audit-detail-pl px-4 pb-3">
                  <p className="type-mono rounded-md bg-surface-2 p-3 text-ink-2">
                    {JSON.stringify({ at: e.at, date: formatExactDate(e.at), actor: e.actor, action: e.action, target: e.target, detail: e.detail }, null, 2)}
                  </p>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
