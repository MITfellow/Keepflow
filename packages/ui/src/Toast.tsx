import * as React from "react";

export type ToastKind = "success" | "error" | "info";

export interface ToastOptions {
  kind?: ToastKind;
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastContextValue {
  toast: (message: string, opts?: ToastOptions) => void;
}

const ToastContext = React.createContext<ToastContextValue>({ toast: () => {} });

export function useToast(): ToastContextValue {
  return React.useContext(ToastContext);
}

function SuccessIcon() {
  return (
    <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden focusable={false}>
      <circle cx={10} cy={10} r={9} fill="currentColor" />
      <path
        d="M6 10.5l2.5 2.5L14 7.5"
        stroke="#FFFFFF"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ErrorIcon() {
  return (
    <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden focusable={false}>
      <circle cx={10} cy={10} r={9} fill="currentColor" />
      <path d="M10 5v5" stroke="#FFFFFF" strokeWidth={2} strokeLinecap="round" />
      <circle cx={10} cy={13.2} r={1.3} fill="#FFFFFF" />
    </svg>
  );
}

/**
 * Toast provider + viewport (Stage 1 extraction of web's ToastProvider:
 * 48px pill, role="status", 4s auto-dismiss pausing on hover, max 3).
 * Icons are inline SVG here (web used phosphor-react) to keep zero deps.
 */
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
      setItems((cur) => [
        ...cur.slice(-2),
        { id, message, kind: opts?.kind ?? "success", actionLabel: opts?.actionLabel, onAction: opts?.onAction },
      ]);
      timers.current.set(id, setTimeout(() => dismiss(id), 4000));
    },
    [dismiss],
  );

  React.useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((timer) => clearTimeout(timer));
      map.clear();
    };
  }, []);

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
      <div aria-live="polite" className="ui-toast-viewport">
        {items.map((item) => (
          <div
            key={item.id}
            role="status"
            onMouseEnter={() => pause(item.id)}
            onMouseLeave={() => resume(item.id)}
            className="ui-toast"
          >
            {item.kind === "success" ? (
              <span aria-hidden className="ui-toast__icon ui-toast__icon--success">
                <SuccessIcon />
              </span>
            ) : item.kind === "error" ? (
              <span aria-hidden className="ui-toast__icon ui-toast__icon--error">
                <ErrorIcon />
              </span>
            ) : null}
            <span className="ui-toast__message">{item.message}</span>
            {item.actionLabel ? (
              <button
                type="button"
                onClick={() => {
                  item.onAction?.();
                  dismiss(item.id);
                }}
                className="ui-toast__action"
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
