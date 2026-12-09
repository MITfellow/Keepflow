import * as React from "react";
import { cx } from "./lib/cx";

function FieldErrorIcon() {
  return (
    <span aria-hidden className="ui-field__error-icon">
      <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden focusable={false}>
        <path d="M8 1.5 15 14H1L8 1.5Z" fill="currentColor" />
        <path d="M8 6v3.2" stroke="#FFFFFF" strokeWidth={1.8} strokeLinecap="round" />
        <circle cx={8} cy={11.5} r={1} fill="#FFFFFF" />
      </svg>
    </span>
  );
}

export interface CheckboxProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: string;
  hint?: string;
  helperText?: string;
  error?: string;
  /** Native indeterminate state (set via DOM property, not attribute). */
  indeterminate?: boolean;
}

/**
 * Checkbox: native input styled as the 22px web box (accent fill + check
 * when checked). Unlike web's button-based checkbox, this is a real form
 * control: keyboard, form submit, and screen readers all work natively.
 */
export const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ label, hint, helperText, error, indeterminate, id, required, className, ...props }, ref) => {
    const autoId = React.useId();
    const fieldId = id ?? autoId;
    const hintText = hint ?? helperText;
    const showHint = Boolean(hintText) && !error;
    const hintId = showHint ? `${fieldId}-hint` : undefined;
    const errorId = error ? `${fieldId}-error` : undefined;

    const setRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        if (node) node.indeterminate = Boolean(indeterminate);
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [indeterminate, ref],
    );

    return (
      <div className="ui-field">
        <div className="ui-checkbox-row">
          <input
            ref={setRef}
            type="checkbox"
            id={fieldId}
            required={required}
            aria-invalid={error ? true : undefined}
            aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
            className={cx("ui-checkbox", className)}
            {...props}
          />
          <label htmlFor={fieldId} className="ui-checkbox__label">
            {label}
            {required ? " (required)" : ""}
          </label>
        </div>
        {showHint ? (
          <p id={hintId} className="ui-field__hint">
            {hintText}
          </p>
        ) : null}
        {error ? (
          <p id={errorId} role="alert" className="ui-field__error">
            <FieldErrorIcon />
            <span>{error}</span>
          </p>
        ) : null}
      </div>
    );
  },
);
Checkbox.displayName = "Checkbox";
