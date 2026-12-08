"use client";

import type { AgentSummary } from "@/lib/api/contract";
import { Shelf } from "@/components/patterns/Shelf";
import { AgentRow } from "./AgentRow";
import { cn } from "@/lib/cn";

/**
 * Shelf of AgentRow columns (brief §7.3): rows arrange as columns of
 * three, paging horizontally. Mobile shows one column with a peek.
 */
export function RowShelf({
  label,
  agents,
  className,
}: {
  label: string;
  agents: AgentSummary[];
  className?: string;
}) {
  const columns: AgentSummary[][] = [];
  for (let i = 0; i < agents.length; i += 3) {
    columns.push(agents.slice(i, i + 3));
  }
  return (
    <Shelf label={label} className={className}>
      {columns.map((col, ci) => (
        <div
          key={ci}
          className="row-col flex shrink-0 snap-start flex-col"
        >
          {col.map((agent, ri) => (
            <AgentRow
              key={agent.id}
              agent={agent}
              showHairline={ri < col.length - 1}
            />
          ))}
        </div>
      ))}
    </Shelf>
  );
}
