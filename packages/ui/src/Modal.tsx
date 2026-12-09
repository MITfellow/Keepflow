import * as React from "react";
import { Button } from "./Button";
import { cx } from "./lib/cx";

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  /** 640px panel instead of 560px (wide dialogs such as permission review). */
  wide?: boolean;
  /** Close on backdrop click. Default true. Esc always closes. */
  closeOnOverlayClick?: boolean;
  className?: string;
}

/**
 * Modal (lite): role="dialog" + aria-modal, Esc to close, Tab trapped
 * inside the panel, initial focus on [data-autofocus] else first focusable
 * else the panel, focus restored to the invoker on close. No Radix/Vaul
 * and no portal in Stage 1 — rendering is a fixed overlay, so callers must
 * mount it where fixed positioning is not clipped by ancestors
 * (top-level in the page is safest). Full focus/portal behavior arrives
 * with the Stage 2 console tranche if needed.
 */
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  wide,
  closeOnOverlayClick = true,
  className,
}: ModalProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const restoreRef = React.useRef<Element | null>(null);
  const onCloseRef = React.useRef(onClose);
  React.useEffect(() => {
    onCloseRef.current = onClose;
  });
  const autoId = React.useId();
  const titleId = `${autoId}-title`;
  const descriptionId = description ? `${autoId}-description` : undefined;

  React.useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement;
    const panel = panelRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusInitial = () => {
      if (!panel) return;
      const preferred = panel.querySelector<HTMLElement>("[data-autofocus]");
      const first = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (preferred ?? first ?? panel).focus({ preventScroll: true });
    };
    focusInitial();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const firstEl = focusables[0];
      const lastEl = focusables[focusables.length - 1];
      if (!firstEl || !lastEl) return;
      const active = document.activeElement;
      if (event.shiftKey && (active === firstEl || active === panel)) {
        event.preventDefault();
        lastEl.focus({ preventScroll: true });
      } else if (!event.shiftKey && active === lastEl) {
        event.preventDefault();
        firstEl.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKeyDown, true);

    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.body.style.overflow = previousOverflow;
      const restore = restoreRef.current;
      if (restore instanceof HTMLElement && document.contains(restore)) {
        restore.focus({ preventScroll: true });
      }
    };
    // Re-runs only on open/close; latest onClose is read via onCloseRef so
    // parent re-renders (e.g. ConfirmDialog loading) never steal focus.
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="ui-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && closeOnOverlayClick) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className={cx("ui-modal-panel", wide ? "ui-modal-panel--wide" : undefined, className)}
      >
        <div className="ui-modal-header">
          <h2 id={titleId} className="ui-modal-title">
            {title}
          </h2>
          <button type="button" aria-label="Close" onClick={onClose} className="ui-modal-close">
            <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden focusable={false}>
              <path
                d="M5 5l10 10M15 5L5 15"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
        {description ? (
          <p id={descriptionId} className="ui-modal-description">
            {description}
          </p>
        ) : null}
        {children ? <div className="ui-modal-body">{children}</div> : null}
        {footer ? <div className="ui-modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  /** Short subtext under the title. */
  description?: string;
  /** Consequence copy slot: exactly what happens, to what, and the undo path. */
  children?: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: "danger" | "primary";
  loading?: boolean;
  wide?: boolean;
}

/**
 * Consequence-named confirmation (11-ux §10): title + consequence copy in
 * `children`, buttons name the outcome ("Remove listing", not "Confirm").
 * Cancel is autofocused and closing is blocked while `loading`.
 * Destructive actions stay separated in their own danger button.
 */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  variant = "primary",
  loading = false,
  wide,
}: ConfirmDialogProps) {
  const handleClose = React.useCallback(() => {
    if (!loading) onClose();
  }, [loading, onClose]);

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={title}
      description={description}
      wide={wide}
      closeOnOverlayClick={!loading}
      footer={
        <>
          <Button variant="secondary" data-autofocus onClick={handleClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button variant={variant} loading={loading} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Modal>
  );
}
