"use client";

import * as React from "react";
import { ArrowsIn, Minus, Plus } from "phosphor-react";
import type { Team } from "@/lib/api/contract";
import { useQueries } from "@tanstack/react-query";
import { api } from "@/lib/api/client";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { cn } from "@/lib/cn";

/**
 * WorkflowDiagram (brief §7.16): 160x72 nodes with 1.5px orthogonal
 * connectors + arrowheads. Pan (drag), zoom (buttons / ctrl-wheel),
 * fit-to-view, keyboard movement between nodes. Read-only.
 */

const NODE_W = 160;
const NODE_H = 72;
const GAP_X = 88;
const GAP_Y = 24;

interface PlacedNode {
  slug: string;
  name: string;
  role: string;
  x: number;
  y: number;
  depth: number;
}

function layout(team: Team, names: Map<string, string>): PlacedNode[] {
  const depth = new Map<string, number>();
  const nodes = new Map(team.members.map((m) => [m.agentSlug, m]));
  const visit = (slug: string, d: number, seen: Set<string>) => {
    if (seen.has(slug)) return;
    depth.set(slug, Math.max(depth.get(slug) ?? 0, d));
    seen.add(slug);
    for (const e of team.edges) {
      if (e.from === slug) visit(e.to, d + 1, seen);
    }
  };
  for (const m of team.members) {
    if (!team.edges.some((e) => e.to === m.agentSlug)) visit(m.agentSlug, 0, new Set());
  }
  for (const m of team.members) {
    if (!depth.has(m.agentSlug)) depth.set(m.agentSlug, 0);
  }
  const layers = new Map<number, string[]>();
  for (const m of team.members) {
    const d = depth.get(m.agentSlug) ?? 0;
    layers.set(d, [...(layers.get(d) ?? []), m.agentSlug]);
  }
  const placed: PlacedNode[] = [];
  for (const [d, slugs] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    slugs.forEach((slug, i) => {
      placed.push({
        slug,
        name: names.get(slug) ?? slug,
        role: nodes.get(slug)?.role ?? "",
        x: d * (NODE_W + GAP_X),
        y: i * (NODE_H + GAP_Y),
        depth: d,
      });
    });
  }
  return placed;
}

export function WorkflowDiagram({ team }: { team: Team }) {
  const memberQueries = useQueries({
    queries: team.members.map((m) => ({
      queryKey: ["agent", m.agentSlug],
      queryFn: () => api.agent(m.agentSlug),
    })),
  });
  const names = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const q of memberQueries) {
      if (q.data) map.set(q.data.slug, q.data.name);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberQueries.map((q) => q.dataUpdatedAt).join(",")]);
  const placed = React.useMemo(() => layout(team, names), [team, names]);
  const bySlug = React.useMemo(() => new Map(placed.map((n) => [n.slug, n])), [placed]);

  const bounds = React.useMemo(() => {
    const maxX = Math.max(...placed.map((n) => n.x + NODE_W), NODE_W);
    const maxY = Math.max(...placed.map((n) => n.y + NODE_H), NODE_H);
    return { w: maxX, h: maxY };
  }, [placed]);

  const [view, setView] = React.useState({ scale: 1, tx: 16, ty: 16 });
  const [selected, setSelected] = React.useState<string | null>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const drag = React.useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);

  const fit = React.useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const scale = Math.min(el.clientWidth / (bounds.w + 32), el.clientHeight / (bounds.h + 32), 1.2);
    setView({
      scale,
      tx: (el.clientWidth - bounds.w * scale) / 2,
      ty: (el.clientHeight - bounds.h * scale) / 2,
    });
  }, [bounds]);

  React.useEffect(() => {
    fit();
  }, [fit]);

  const onWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    setView((v) => ({ ...v, scale: Math.min(2.5, Math.max(0.3, v.scale * factor)) }));
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
    e.preventDefault();
    const idx = placed.findIndex((n) => n.slug === selected);
    const next =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? placed[(idx + 1) % placed.length]
        : placed[(idx - 1 + placed.length) % placed.length];
    if (next) setSelected(next.slug);
  };

  const ctrlBtn =
    "flex h-11 w-11 items-center justify-center rounded-full bg-surface-2 text-ink transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent";

  return (
    <div
      ref={containerRef}
      className="workflow-h relative touch-none overflow-hidden rounded-xl border border-line bg-surface-2 select-none"
      role="application"
      aria-label={`Workflow diagram for ${team.name}. Use arrow keys to move between agents.`}
      onKeyDown={onKeyDown}
    >
      <svg
        className="h-full w-full"
        onWheel={onWheel}
        onPointerDown={(e) => {
          (e.target as Element).setPointerCapture?.(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty };
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          setView((v) => ({
            ...v,
            tx: drag.current!.tx + (e.clientX - drag.current!.x),
            ty: drag.current!.ty + (e.clientY - drag.current!.y),
          }));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
      >
        <g transform={`translate(${view.tx} ${view.ty}) scale(${view.scale})`}>
          {team.edges.map((e, i) => {
            const from = bySlug.get(e.from);
            const to = bySlug.get(e.to);
            if (!from || !to) return null;
            const x1 = from.x + NODE_W;
            const y1 = from.y + NODE_H / 2;
            const x2 = to.x;
            const y2 = to.y + NODE_H / 2;
            const midX = x1 + (x2 - x1) / 2;
            return (
              <path
                key={`${e.from}-${e.to}-${i}`}
                d={`M${x1} ${y1} H${midX} V${y2} H${x2}`}
                fill="none"
                stroke="var(--line-strong)"
                strokeWidth={1.5}
                markerEnd="url(#wd-arrow)"
              />
            );
          })}
          <defs>
            <marker id="wd-arrow" viewBox="0 0 10 10" refX={8} refY={5} markerWidth={6} markerHeight={6} orient="auto-start-reverse">
              <path d="M0 0L10 5L0 10z" fill="var(--line-strong)" />
            </marker>
          </defs>
          {placed.map((n) => (
            <g
              key={n.slug}
              transform={`translate(${n.x} ${n.y})`}
              tabIndex={0}
              role="button"
              aria-label={`${n.name}, ${n.role}. ${selected === n.slug ? "Selected." : ""}`}
              aria-pressed={selected === n.slug}
              onClick={() => setSelected(n.slug)}
              onFocus={() => setSelected(n.slug)}
              className="cursor-pointer outline-none"
            >
              <rect
                width={NODE_W}
                height={NODE_H}
                rx={10}
                fill="var(--surface)"
                stroke={selected === n.slug ? "var(--accent)" : "var(--line-strong)"}
                strokeWidth={selected === n.slug ? 2 : 1}
              />
              <foreignObject x={10} y={14} width={44} height={44}>
                <AgentAvatar agentId={n.slug} size={40} />
              </foreignObject>
              <text x={62} y={34} fontSize={13} fontWeight={600} fill="var(--text)">
                {n.name.length > 18 ? `${n.name.slice(0, 17)}…` : n.name}
              </text>
              <text x={62} y={52} fontSize={11} fill="var(--text-2)">
                {n.role}
              </text>
            </g>
          ))}
        </g>
      </svg>

      <div className="absolute right-3 bottom-3 flex gap-1.5">
        <button type="button" aria-label="Zoom in" className={ctrlBtn} onClick={() => setView((v) => ({ ...v, scale: Math.min(2.5, v.scale * 1.2) }))}>
          <Plus size={17} aria-hidden />
        </button>
        <button type="button" aria-label="Zoom out" className={ctrlBtn} onClick={() => setView((v) => ({ ...v, scale: Math.max(0.3, v.scale * 0.83) }))}>
          <Minus size={17} aria-hidden />
        </button>
        <button type="button" aria-label="Fit to view" className={ctrlBtn} onClick={fit}>
          <ArrowsIn size={17} aria-hidden />
        </button>
      </div>

      <p className={cn("type-footnote pointer-events-none absolute bottom-3 left-3 max-w-[calc(100%-10rem)] text-ink-2")} aria-live="polite">
        {selected ? `${bySlug.get(selected)?.name} · ${bySlug.get(selected)?.role}` : "Drag to pan. Arrow keys move between agents."}
      </p>
    </div>
  );
}
