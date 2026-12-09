import * as React from "react";
import { cx } from "./lib/cx";

/** Skeleton block matching its final layout (zero layout shift). Size via className/style. */
export function Skeleton({
  className,
  style,
}: {
  className?: string;
  style?: React.CSSProperties;
}) {
  return <div aria-hidden className={cx("ui-skeleton", className)} style={style} />;
}

export interface SpinnerProps {
  size?: number;
  label?: string;
  className?: string;
}

/** Indeterminate spinner. Announces via role="status" + label. */
export function Spinner({ size = 20, label = "Loading", className }: SpinnerProps) {
  return (
    <span role="status" aria-label={label} className={className}>
      <span
        aria-hidden
        className="ui-spinner"
        style={{ width: size, height: size, borderWidth: Math.max(2, Math.round(size / 8)) }}
      />
      <span className="ui-visually-hidden">{label}</span>
    </span>
  );
}

export interface ProgressBarProps {
  /** 0–100. Omit for indeterminate. */
  value?: number;
  label: string;
  className?: string;
}

/** Determinate/indeterminate linear progress. */
export function ProgressBar({ value, label, className }: ProgressBarProps) {
  const indeterminate = value === undefined;
  const clamped = indeterminate ? 0 : Math.min(100, Math.max(0, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(clamped)}
      className={cx("ui-progress-bar", className)}
    >
      <div
        className={cx(
          "ui-progress-bar__fill",
          indeterminate && "ui-progress-bar__fill--indeterminate",
        )}
        style={indeterminate ? undefined : { width: `${clamped}%` }}
      />
    </div>
  );
}

export interface ProgressRingProps {
  /** 0–1. Omit for honestly-indeterminate (never invents a percentage). */
  value?: number;
  size?: 28 | 44;
  label: string;
  children?: React.ReactNode;
  className?: string;
}

/** 28px / 44px ring progress. Centre children (e.g. "62%") are presentational. */
export function ProgressRing({
  value,
  size = 28,
  label,
  children,
  className,
}: ProgressRingProps) {
  const r = (size - 3) / 2;
  const c = 2 * Math.PI * r;
  const clamped = value === undefined ? 0.3 : Math.min(1, Math.max(0, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value === undefined ? undefined : Math.round(value * 100)}
      className={cx("ui-progress-ring", className)}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} className="ui-progress-ring__svg" aria-hidden>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={3}
          className="ui-progress-ring__track"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={3}
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped)}
          strokeLinecap="round"
          className={cx(
            "ui-progress-ring__arc",
            value === undefined && "ui-progress-ring__arc--indeterminate",
          )}
        />
      </svg>
      {children ? <span className="ui-progress-ring__center">{children}</span> : null}
    </div>
  );
}
