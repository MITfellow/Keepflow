import * as React from "react";
import { cx } from "./lib/cx";

export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral";

/** Listing lifecycle states, verbatim from docs/portal/11-ux.md §8. */
export type ListingStatus =
  | "live"
  | "rolling_out"
  | "in_review"
  | "changes_requested"
  | "rejected"
  | "suspended"
  | "revoked"
  | "removed"
  | "withdrawn"
  | "superseded"
  | "rolled_back";

export interface ListingStatusMeta {
  tone: StatusTone;
  pulsing?: boolean;
  label: string;
}

/** Dot tone + plain-language label per status (§8). Colour is redundant coding. */
export const LISTING_STATUS_META: Record<ListingStatus, ListingStatusMeta> = {
  live: { tone: "success", label: "Live" },
  rolling_out: { tone: "success", label: "Rolling out" },
  in_review: { tone: "info", pulsing: true, label: "In review" },
  changes_requested: { tone: "warning", label: "Changes requested" },
  rejected: { tone: "danger", label: "Rejected" },
  suspended: { tone: "danger", label: "Suspended" },
  revoked: { tone: "danger", label: "Revoked" },
  removed: { tone: "neutral", label: "Removed" },
  withdrawn: { tone: "neutral", label: "Withdrawn" },
  superseded: { tone: "neutral", label: "Superseded" },
  rolled_back: { tone: "warning", label: "Rolled back" },
};

export interface StatusDotProps {
  tone?: StatusTone;
  pulsing?: boolean;
  className?: string;
}

/** Decorative status dot. Always pair with a text label (see Badge). */
export function StatusDot({ tone = "neutral", pulsing, className }: StatusDotProps) {
  return (
    <span
      aria-hidden
      className={cx(
        "ui-status-dot",
        `ui-status-dot--${tone}`,
        pulsing ? "ui-status-dot--pulsing" : undefined,
        className,
      )}
    />
  );
}

export interface BadgeProps {
  tone?: StatusTone;
  pulsing?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Status badge: dot + label, never a filled pill (11-ux §6.6/§8).
 * For listing states prefer:
 * `<Badge tone={meta.tone} pulsing={meta.pulsing}>{meta.label}</Badge>`
 * using LISTING_STATUS_META.
 */
export function Badge({ tone = "neutral", pulsing, className, children }: BadgeProps) {
  return (
    <span className={cx("ui-badge", className)}>
      <StatusDot tone={tone} pulsing={pulsing} />
      <span>{children}</span>
    </span>
  );
}
