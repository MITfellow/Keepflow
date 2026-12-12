"use client";

import { Play, Square } from "phosphor-react";
import { cn } from "@/lib/cn";
import { useAgentInstallState, type InstallStatus } from "@/lib/install-state";
import { ProgressRing } from "./Progress";

export type AddButtonIdleLabel =
  | "Add"
  | "Hire"
  | "Subscribe"
  | "Join Waitlist"
  | (string & {});

export interface AddButtonProps {
  agentId: string;
  /** Idle label: Add / Hire / price / Subscribe / Join Waitlist (§7.2). */
  idleLabel: AddButtonIdleLabel;
  /** Widest label across states; reserves width so nothing shifts. */
  reserveLabel?: string;
  /** Live region text for state changes (polite, brief §13). */
  stateAnnouncement?: string;
  microLabel?: string;
  size?: "small" | "medium" | "large";
  primary?: boolean;
  /** Story/specimen override; production reads the shared store. */
  stateOverride?: InstallStatus;
  onAdd?: () => void;
  onOpen?: () => void;
  onStop?: () => void;
  onResume?: () => void;
  onRetry?: () => void;
  className?: string;
}

const SIZES = {
  // 44px touch floor (FABLE §10) at every size; small/medium differ by padding/type only.
  small: "min-h-11 px-3 type-subhead",
  medium: "min-h-11 px-4 type-subhead",
  large: "h-12 px-6 type-headline",
} as const;

/**
 * The signature control (brief §7.2). One component, identical in every
 * row, card, and detail page; all instances for an agent stay in sync
 * through `useAgentInstallState`. Width never shifts; state changes
 * cross-fade in 120ms and are announced politely.
 */
export function AddButton({
  agentId,
  idleLabel,
  reserveLabel,
  stateAnnouncement,
  microLabel,
  size = "medium",
  primary = false,
  stateOverride,
  onAdd,
  onOpen,
  onStop,
  onResume,
  onRetry,
  className,
}: AddButtonProps) {
  const storeState = useAgentInstallState(agentId);
  const state = stateOverride ?? storeState;

  const idleClasses = primary
    ? "bg-accent text-white hover:brightness-110"
    : "bg-surface-2 text-accent-text hover:bg-surface-3";

  let inner: React.ReactNode;
  let onClick: (() => void) | undefined;
  let title: string | undefined;
  let announcement = stateAnnouncement ?? "";

  switch (state.status) {
    case "provisioning":
      onClick = onStop;
      announcement = stateAnnouncement ?? "Adding agent…";
      inner = (
        <>
          <ProgressRing value={state.progress} size={28} label="Adding agent">
            <Square size={10} weight="fill" aria-hidden />
          </ProgressRing>
          <span className="sr-only">Stop adding</span>
        </>
      );
      break;
    case "paused":
      onClick = onResume;
      announcement = stateAnnouncement ?? "Adding paused. Tap to resume.";
      inner = (
        <>
          <ProgressRing value={state.progress} size={28} label="Adding paused">
            <Play size={12} weight="fill" aria-hidden />
          </ProgressRing>
          <span className="sr-only">Resume adding</span>
        </>
      );
      break;
    case "ready":
      onClick = onOpen;
      announcement = stateAnnouncement ?? "Added. Tap Open.";
      inner = <span>Open</span>;
      break;
    case "update":
      onClick = onAdd;
      announcement = stateAnnouncement ?? "Update available.";
      inner = <span>Update</span>;
      break;
    case "error":
      onClick = onRetry;
      title = state.reason;
      announcement = stateAnnouncement ?? `Could not add. ${state.reason}`;
      inner = <span>Retry</span>;
      break;
    default:
      onClick = onAdd;
      inner = <span>{idleLabel}</span>;
  }

  const busy = state.status === "provisioning" || state.status === "paused";

  return (
    <span className={cn("inline-flex flex-col items-center gap-1", className)}>
      <button
        type="button"
        onClick={onClick}
        title={title}
        aria-busy={busy || undefined}
        aria-label={
          state.status === "error"
            ? `Retry adding (${state.reason})`
            : state.status === "provisioning"
              ? "Stop adding"
              : state.status === "paused"
                ? "Resume adding"
                : undefined
        }
        className={cn(
          "relative inline-flex items-center justify-center rounded-pill font-semibold whitespace-nowrap select-none transition-[background-color] duration-fast ease-standard active:scale-97 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
          SIZES[size],
          busy
            ? "bg-surface-2 text-ink"
            : idleClasses,
        )}
      >
        {/* Width reserver: widest possible label, invisible */}
        <span aria-hidden className="invisible absolute">
          {reserveLabel ?? idleLabel}
        </span>
        <span className="inline-flex items-center gap-2 transition-opacity duration-fast">
          {inner}
        </span>
      </button>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
      {microLabel ? (
        <span className="type-footnote text-ink-2">{microLabel}</span>
      ) : null}
    </span>
  );
}
