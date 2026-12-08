import { cn } from "@/lib/cn";

/** Skeleton block matching its final layout (brief §2 zero layout shift). */
export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "animate-pulse rounded-md bg-surface-2 motion-reduce:animate-none",
        className,
      )}
    />
  );
}

/** Determinate/indeterminate linear progress (brief §7.15). */
export function ProgressBar({
  value,
  label,
}: {
  value?: number;
  label: string;
}) {
  const indeterminate = value === undefined;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(value)}
      className="h-1 w-full overflow-hidden rounded-pill bg-surface-2"
    >
      <div
        className={cn(
          "h-full rounded-pill bg-accent transition-[width] duration-base ease-standard",
          indeterminate && "w-1/3 animate-pulse motion-reduce:animate-none",
        )}
        style={indeterminate ? undefined : { width: `${Math.min(100, Math.max(0, value))}%` }}
      />
    </div>
  );
}

/** 28px / 44px ring progress (brief §7.15, §7.2 provisioning state). */
export function ProgressRing({
  value,
  size = 28,
  label,
  children,
}: {
  value?: number;
  size?: 28 | 44;
  label: string;
  children?: React.ReactNode;
}) {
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
      className="relative inline-flex items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={3}
          className="stroke-accent-tint"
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
          className={cn(
            "stroke-accent transition-[stroke-dashoffset] duration-slow ease-standard",
            value === undefined && "animate-pulse motion-reduce:animate-none",
          )}
        />
      </svg>
      {children ? (
        <span className="absolute inset-0 flex items-center justify-center">
          {children}
        </span>
      ) : null}
    </div>
  );
}
