"use client";

import * as React from "react";
import { cn } from "@/lib/cn";

/**
 * Hand-built minimal SVG charts (brief §6.4): one accent focal series,
 * neutral comparisons, 1.5px lines, hairline baseline, direct labels,
 * tabular numbers, focusable points, "View as table" alternative.
 * Draw-in 500ms on first viewport entry (off with reduced motion via CSS).
 */

function useInViewOnce<T extends HTMLElement>() {
  const ref = React.useRef<T | null>(null);
  const [seen, setSeen] = React.useState(false);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setSeen(true);
          obs.disconnect();
        }
      },
      { threshold: 0.3 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  return { ref, seen };
}

interface Series {
  label: string;
  values: number[];
  accent?: boolean;
}

export function LineChart({
  series,
  labels,
  height = 160,
  ariaLabel,
  formatValue = (v: number) => String(Math.round(v)),
}: {
  series: Series[];
  labels?: string[];
  height?: number;
  ariaLabel: string;
  formatValue?: (v: number) => string;
}) {
  const { ref, seen } = useInViewOnce<HTMLDivElement>();
  const [asTable, setAsTable] = React.useState(false);
  const width = 640;
  const all = series.flatMap((s) => s.values);
  const min = Math.min(...all, 0);
  const max = Math.max(...all, 1);
  const pad = (max - min) * 0.08 || 1;
  const lo = min - pad;
  const hi = max + pad;
  const x = (i: number, n: number) => (n === 1 ? width / 2 : (i / (n - 1)) * (width - 24) + 12);
  const y = (v: number) => height - 20 - ((v - lo) / (hi - lo)) * (height - 36);

  return (
    <figure ref={ref}>
      <div className="mb-1 flex items-center justify-between gap-3">
        <div className="flex flex-wrap gap-x-4 gap-y-1" aria-hidden>
          {series.map((s) => (
            <span key={s.label} className="type-caption flex items-center gap-1.5 text-ink-2">
              <span
                className={cn("inline-block h-1.5 w-4 rounded-pill", s.accent ? "bg-accent" : "bg-ink-3")}
              />
              {s.label}
            </span>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setAsTable((v) => !v)}
          className="type-caption shrink-0 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
          aria-pressed={asTable}
        >
          {asTable ? "View as chart" : "View as table"}
        </button>
      </div>
      {asTable ? (
        <table className="w-full type-subhead">
          <thead>
            <tr className="border-b border-line text-left text-ink-2">
              <th scope="col" className="py-1 font-medium">Series</th>
              {(labels ?? series[0]?.values.map((_, i) => `Point ${i + 1}`) ?? []).map((l, i) => (
                <th key={i} scope="col" className="py-1 text-right font-medium tabular-nums">{l}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {series.map((s) => (
              <tr key={s.label} className="border-b border-line">
                <th scope="row" className="py-1 text-left font-medium">{s.label}</th>
                {s.values.map((v, i) => (
                  <td key={i} className="py-1 text-right tabular-nums">{formatValue(v)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full"
          role="img"
          aria-label={ariaLabel}
          style={{ height }}
          preserveAspectRatio="none"
        >
          <line x1={12} x2={width - 12} y1={height - 20} y2={height - 20} stroke="var(--line-strong)" strokeWidth={1} />
          {series.map((s) => {
            const d = s.values
              .map((v, i) => `${i === 0 ? "M" : "L"}${x(i, s.values.length).toFixed(1)},${y(v).toFixed(1)}`)
              .join(" ");
            return (
              <g key={s.label}>
                <path
                  d={d}
                  fill="none"
                  stroke={s.accent ? "var(--accent)" : "var(--text-3)"}
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  pathLength={1}
                  strokeDasharray={1}
                  strokeDashoffset={seen ? 0 : 1}
                  style={{ transition: "stroke-dashoffset 500ms cubic-bezier(0.2,0,0,1)" }}
                >
                  <title>{s.label}</title>
                </path>
                {s.values.map((v, i) => (
                  <circle
                    key={i}
                    cx={x(i, s.values.length)}
                    cy={y(v)}
                    r={3}
                    fill={s.accent ? "var(--accent)" : "var(--text-3)"}
                    tabIndex={0}
                    className="focus:outline-none"
                  >
                    <title>{`${s.label}: ${formatValue(v)}`}</title>
                  </circle>
                ))}
              </g>
            );
          })}
          {labels && labels.length > 0 ? (
            <text x={width - 12} y={height - 4} textAnchor="end" className="fill-ink-3" fontSize={11}>
              {labels[labels.length - 1]}
            </text>
          ) : null}
        </svg>
      )}
    </figure>
  );
}

export function Sparkline({
  values,
  label,
  className,
}: {
  values: number[];
  label: string;
  className?: string;
}) {
  const w = 120;
  const h = 32;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pts = values
    .map((v, i) => `${((i / Math.max(1, values.length - 1)) * (w - 4) + 2).toFixed(1)},${(h - 3 - ((v - min) / range) * (h - 6)).toFixed(1)}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cn("h-8 w-28", className)} role="img" aria-label={label}>
      <polyline points={pts} fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function HBars({
  rows,
  max,
  ariaLabel,
}: {
  rows: Array<{ label: string; value: number; display: string; accent?: boolean }>;
  max?: number;
  ariaLabel: string;
}) {
  const top = max ?? Math.max(...rows.map((r) => r.value), 1);
  return (
    <div role="img" aria-label={ariaLabel} className="flex flex-col gap-2">
      {rows.map((r) => (
        <div key={r.label} className="flex items-center gap-3">
          <span className="type-subhead w-36 shrink-0 truncate text-ink-2">{r.label}</span>
          <span className="relative h-2 flex-1 rounded-pill bg-surface-2">
            <span
              className={cn("absolute inset-y-0 left-0 rounded-pill", r.accent ? "bg-accent" : "bg-ink-3")}
              style={{ width: `${Math.min(100, (r.value / top) * 100)}%` }}
            />
          </span>
          <span className="type-subhead w-16 shrink-0 text-right tabular-nums">{r.display}</span>
        </div>
      ))}
    </div>
  );
}

/** Budget ring: spent vs cap, 44px (brief §6.4). */
export function BudgetRing({
  spentMinor,
  capMinor,
  formatMoney,
}: {
  spentMinor: number;
  capMinor: number;
  formatMoney: (minor: number) => string;
}) {
  const size = 44;
  const r = (size - 5) / 2;
  const c = 2 * Math.PI * r;
  const frac = capMinor > 0 ? Math.min(1, spentMinor / capMinor) : 0;
  return (
    <div className="flex items-center gap-3">
      <svg width={size} height={size} className="-rotate-90" role="img" aria-label={`Spent ${formatMoney(spentMinor)} of ${formatMoney(capMinor)}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={4} stroke="var(--surface-3)" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={4}
          stroke="var(--accent)"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - frac)}
          strokeLinecap="round"
        />
      </svg>
      <p className="type-subhead text-ink-2">
        <span className="font-semibold text-ink tabular-nums">{formatMoney(spentMinor)}</span> of{" "}
        <span className="tabular-nums">{formatMoney(capMinor)}</span> spent this month
      </p>
    </div>
  );
}
