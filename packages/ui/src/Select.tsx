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

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  label: string;
  hint?: string;
  helperText?: string;
  error?: string;
  /** Disabled placeholder option shown when no value is selected. */
  placeholder?: string;
}

/**
 * Select: native <select> in the TextField box (48px, surface-2 fill) with
 * label/hint/error wiring identical to TextField. Options are children.
 */
export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ label, hint, helperText, error, placeholder, id, required, className, children, ...props }, ref) => {
    const autoId = React.useId();
    const fieldId = id ?? autoId;
    const hintText = hint ?? helperText;
    const showHint = Boolean(hintText) && !error;
    const hintId = showHint ? `${fieldId}-hint` : undefined;
    const errorId = error ? `${fieldId}-error` : undefined;
    return (
      <div className="ui-field">
        <label htmlFor={fieldId} className="ui-field__label">
          {label}
          {required ? " (required)" : ""}
        </label>
        <div className="ui-field__select-wrap">
          <select
            ref={ref}
            id={fieldId}
            required={required}
            aria-invalid={error ? true : undefined}
            aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
            className={cx("ui-field__input", "ui-field__select", className)}
            {...props}
          >
            {placeholder ? (
              <option value="" disabled hidden>
                {placeholder}
              </option>
            ) : null}
            {children}
          </select>
          <span aria-hidden className="ui-field__chevron">
            <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden focusable={false}>
              <path
                d="M4 6l4 4 4-4"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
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
Select.displayName = "Select";
