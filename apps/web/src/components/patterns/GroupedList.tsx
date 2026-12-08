"use client";

import * as React from "react";
import Link from "next/link";
import { CaretRight } from "phosphor-react";
import { cn } from "@/lib/cn";

/**
 * GroupedList + ListRow (brief §7.13): inset list on grouped backdrop,
 * 52px+ rows, 28px icon in surface-2 squircle, hairlines inset by
 * 16px + icon width. Variants: chevron value, switch, destructive.
 */
export interface GroupedListProps {
  label: string;
  children: React.ReactNode;
  className?: string;
}

export function GroupedList({ label, children, className }: GroupedListProps) {
  return (
    <section aria-label={label} className={className}>
      <h3 className="type-subhead mb-1.5 px-1 font-medium text-ink-2">{label}</h3>
      <div className="overflow-hidden rounded-lg bg-surface shadow-e1">
        {children}
      </div>
    </section>
  );
}

export interface ListRowProps {
  icon: React.ReactNode;
  title: string;
  value?: string;
  href?: string;
  onClick?: () => void;
  destructive?: boolean;
  trailing?: React.ReactNode;
  badge?: number;
}

export function ListRow({
  icon,
  title,
  value,
  href,
  onClick,
  destructive,
  trailing,
  badge,
}: ListRowProps) {
  const inner = (
    <>
      <span
        aria-hidden
        className="icon-tile flex h-7 w-7 shrink-0 items-center justify-center bg-surface-2 text-ink-2"
      >
        {icon}
      </span>
      <span
        className={cn(
          "type-body min-w-0 flex-1 truncate",
          destructive ? "text-danger" : "text-ink",
        )}
      >
        {title}
      </span>
      {badge !== undefined && badge > 0 ? (
        <span className="type-caption rounded-pill bg-accent px-1.5 py-0.5 font-semibold text-white tabular-nums">
          {badge}
        </span>
      ) : null}
      {value ? <span className="type-body shrink-0 text-ink-2">{value}</span> : null}
      {trailing ??
        (href || onClick ? (
          <CaretRight size={16} aria-hidden className="shrink-0 text-ink-3" />
        ) : null)}
    </>
  );
  const cls =
    "flex min-h-[52px] w-full items-center gap-3 px-4 text-left focus-visible:outline-2 focus-visible:outline-accent";

  if (href) {
    return (
      <Link href={href} className={cls}>
        {inner}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={cls}>
        {inner}
      </button>
    );
  }
  return <div className={cls}>{inner}</div>;
}

/** Hairline-separated stack wrapper for rows inside a GroupedList. */
export function GroupedRows({ children }: { children: React.ReactNode }) {
  return <div className="divide-y divide-line">{children}</div>;
}
