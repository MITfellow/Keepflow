import * as React from "react";
import { cx } from "./lib/cx";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "danger"
  | "tonal"
  | "plain"
  | "destructive-plain";
export type ButtonSize = "small" | "medium" | "large";

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  /** Modal/ConfirmDialog initial-focus hint (queried as [data-autofocus]). */
  "data-autofocus"?: boolean;
}

/**
 * Button (Stage 1 extraction of apps/web Button, minus Radix `asChild`).
 * Type/padding match web sizes (small/medium/large), but every size now
 * carries a 44px min-height/min-width hit-area floor (D13 D1,
 * docs/evidence/d13-a11y.md) — small/medium render at least 44px tall and
 * icon-only buttons at least 44px wide; `size="large"` stays 48px for
 * emphasized primary actions. `danger` is the solid destructive variant web
 * lacks (web only had `destructive-plain`); `tonal` is web's default there
 * and is explicit here — this package defaults to `primary`.
 * `type` defaults to "button" so the component never submits a form
 * implicitly; pass `type="submit"` explicitly where intended.
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = "primary",
      size = "medium",
      loading = false,
      type = "button",
      className,
      children,
      disabled,
      ...props
    },
    ref,
  ) => {
    const isDisabled = Boolean(disabled || loading);
    const ariaLabel =
      loading && typeof children === "string" && !props["aria-label"]
        ? children
        : props["aria-label"];
    return (
      <button
        ref={ref}
        type={type}
        className={cx("ui-btn", `ui-btn--${variant}`, `ui-btn--${size}`, className)}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        aria-label={ariaLabel}
        {...props}
      >
        {loading ? (
          <>
            <span className="ui-btn__label-hidden">{children}</span>
            <span aria-hidden className="ui-btn__spinner">
              <span className="ui-btn__spinner-ring" />
            </span>
          </>
        ) : (
          children
        )}
      </button>
    );
  },
);
Button.displayName = "Button";
