import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cn } from "@/lib/cn";

export type ButtonVariant =
  | "tonal"
  | "primary"
  | "secondary"
  | "plain"
  | "destructive-plain"
  | "icon";
export type ButtonSize = "small" | "medium" | "large";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  asChild?: boolean;
  loading?: boolean;
}

const base =
  "relative inline-flex items-center justify-center gap-2 rounded-pill font-semibold whitespace-nowrap select-none transition-transform duration-press ease-out active:scale-97 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

const variants: Record<ButtonVariant, string> = {
  tonal:
    "bg-surface-2 text-accent-text hover:bg-surface-3",
  primary: "bg-accent text-white hover:brightness-110",
  secondary:
    "bg-surface text-ink border border-line-strong hover:bg-surface-2",
  plain: "bg-transparent text-accent-text hover:underline",
  "destructive-plain": "bg-transparent text-danger hover:underline",
  icon: "bg-surface-2 text-ink hover:bg-surface-3 rounded-full p-0",
};

// All sizes keep a 44px minimum touch target; small/medium differ by padding only.
const sizes: Record<ButtonSize, string> = {
  small: "min-h-11 px-3 type-subhead",
  medium: "min-h-11 px-4 type-subhead",
  large: "min-h-12 px-6 type-headline",
};

const iconSizes: Record<ButtonSize, string> = {
  small: "h-11 w-11 min-h-11 min-w-11",
  medium: "h-11 w-11 min-h-11 min-w-11",
  large: "h-11 w-11 min-h-11 min-w-11",
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = "tonal",
      size = "medium",
      asChild = false,
      loading = false,
      className,
      children,
      disabled,
      ...props
    },
    ref,
  ) => {
    const Comp = asChild ? Slot : "button";
    const isDisabled = disabled || loading;
    return (
      <Comp
        ref={ref}
        className={cn(
          base,
          variants[variant],
          variant === "icon" ? iconSizes[size] : sizes[size],
          // Slot (link) children get no native disabled attr, so block taps here.
          isDisabled && "pointer-events-none",
          className,
        )}
        disabled={asChild ? undefined : isDisabled}
        aria-disabled={isDisabled || undefined}
        aria-busy={loading || undefined}
        aria-label={
          loading && typeof children === "string" && !props["aria-label"]
            ? children
            : props["aria-label"]
        }
        {...props}
      >
        {loading ? (
          <>
            <span className="invisible">{children}</span>
            <span
              aria-hidden
              className="absolute inset-0 flex items-center justify-center"
            >
              <span className="block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" />
            </span>
          </>
        ) : (
          children
        )}
      </Comp>
    );
  },
);
Button.displayName = "Button";
