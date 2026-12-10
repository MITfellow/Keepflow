"use client";

import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { CheckCircle, Info, WarningCircle } from "phosphor-react";
import { cn } from "@/lib/cn";

/* ---------- Tooltip (e2, md radius, Footnote, 400ms delay — §7.15) ---------- */

export function TooltipProvider({ children }: { children: React.ReactNode }) {
  return (
    <TooltipPrimitive.Provider delayDuration={400}>{children}</TooltipPrimitive.Provider>
  );
}

export function Tooltip({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          sideOffset={6}
          className="z-dropdown max-w-64 rounded-md bg-surface p-2 shadow-e2 type-footnote text-ink"
        >
          {label}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

/* ---------- Toast (§7.15): 48px pill, material, role=status ---------- */

interface ToastItem {
  id: number;
  message: string;
  kind: "success" | "error" | "info";
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastContextValue {
  toast: (message: string, opts?: Partial<Omit<ToastItem, "id" | "message">>) => void;
}

const ToastContext = React.createContext<ToastContextValue>({ toast: () => {} });

export function useToast(): ToastContextValue {
  return React.useContext(ToastContext);
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastItem[]>([]);
  const timers = React.useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = React.useCallback((id: number) => {
    setItems((cur) => cur.filter((t) => t.id !== id));
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const toast = React.useCallback<ToastContextValue["toast"]>(
    (message, opts) => {
      const id = Date.now() + Math.random();
      setItems((cur) => [...cur.slice(-2), { id, message, kind: opts?.kind ?? "success", actionLabel: opts?.actionLabel, onAction: opts?.onAction }]);
      timers.current.set(id, setTimeout(() => dismiss(id), 4000));
    },
    [dismiss],
  );

  const pause = (id: number) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  };
  const resume = (id: number) => {
    if (!timers.current.has(id)) {
      timers.current.set(id, setTimeout(() => dismiss(id), 4000));
    }
  };

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-0 bottom-20 left-0 z-toast flex flex-col items-center gap-2 px-4 md:right-auto md:bottom-6 md:left-1/2 md:-translate-x-1/2"
      >
        {items.map((item) => (
          <div
            key={item.id}
            role="status"
            onMouseEnter={() => pause(item.id)}
            onMouseLeave={() => resume(item.id)}
            className="pointer-events-auto flex min-h-12 max-w-full items-center gap-2 rounded-pill bg-bar px-4 py-1 shadow-e2 backdrop-blur-xl type-subhead"
            style={{ backdropFilter: "blur(20px) saturate(180%)" }}
          >
            {item.kind === "success" ? (
              <CheckCircle size={20} weight="fill" className="shrink-0 text-success" aria-hidden />
            ) : item.kind === "error" ? (
              <WarningCircle size={20} weight="fill" className="shrink-0 text-danger" aria-hidden />
            ) : (
              <Info size={20} weight="fill" className="shrink-0 text-accent-text" aria-hidden />
            )}
            <span className="min-w-0 line-clamp-2">{item.message}</span>
            {item.actionLabel ? (
              <button
                type="button"
                onClick={() => {
                  item.onAction?.();
                  dismiss(item.id);
                }}
                className="inline-flex min-h-11 shrink-0 items-center rounded-pill px-2 font-semibold text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
              >
                {item.actionLabel}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Empty / error state block (brief §7.15): 64px glyph slot, Title 3, Subhead, one action. */
export function StateBlock({
  icon,
  title,
  body,
  action,
  className,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-2 px-6 py-12 text-center",
        className,
      )}
    >
      <span aria-hidden className="text-ink-3">
        {icon}
      </span>
      <h2 className="type-title-3">{title}</h2>
      <p className="type-subhead max-w-sm text-ink-2">{body}</p>
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
