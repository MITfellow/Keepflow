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

export interface TextFieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  /** Help text under the field. `helperText` is accepted as web's name for the same slot. */
  hint?: string;
  helperText?: string;
  error?: string;
}

/**
 * TextField: 48px, surface-2 fill, label above, hint/error with
 * aria-describedby linkage. Required is text ("(required)"), never
 * colour alone (11-ux §7.1). Mirrors apps/web TextField, with one a11y
 * fix: a hint hidden behind an error is not referenced by aria-describedby.
 */
export const TextField = React.forwardRef<HTMLInputElement, TextFieldProps>(
  ({ label, hint, helperText, error, id, required, className, ...props }, ref) => {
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
        <input
          ref={ref}
          id={fieldId}
          required={required}
          aria-invalid={error ? true : undefined}
          aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
          className={cx("ui-field__input", className)}
          {...props}
        />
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
TextField.displayName = "TextField";

export interface TextAreaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  hint?: string;
  helperText?: string;
  error?: string;
  /** Character counter under the field (requires maxLength). */
  showCounter?: boolean;
}

/** Auto-height textarea with the same label/hint/error wiring as TextField. */
export const TextArea = React.forwardRef<HTMLTextAreaElement, TextAreaProps>(
  (
    {
      label,
      hint,
      helperText,
      error,
      showCounter,
      id,
      required,
      className,
      maxLength,
      onChange,
      defaultValue,
      value,
      ...props
    },
    ref,
  ) => {
    const autoId = React.useId();
    const fieldId = id ?? autoId;
    const hintText = hint ?? helperText;
    const showHint = Boolean(hintText) && !error && !showCounter;
    const hintId = showHint ? `${fieldId}-hint` : undefined;
    const errorId = error ? `${fieldId}-error` : undefined;
    const [count, setCount] = React.useState(() => {
      if (typeof value === "string") return value.length;
      if (typeof defaultValue === "string") return defaultValue.length;
      return 0;
    });
    React.useEffect(() => {
      if (typeof value === "string") setCount(value.length);
    }, [value]);
    return (
      <div className="ui-field">
        <label htmlFor={fieldId} className="ui-field__label">
          {label}
          {required ? " (required)" : ""}
        </label>
        <textarea
          ref={ref}
          id={fieldId}
          required={required}
          maxLength={maxLength}
          aria-invalid={error ? true : undefined}
          aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
          onChange={(e) => {
            setCount(e.target.value.length);
            onChange?.(e);
          }}
          className={cx("ui-field__input", "ui-field__textarea", className)}
          defaultValue={defaultValue}
          value={value}
          {...props}
        />
        {showCounter && maxLength ? (
          <p className="ui-field__counter">
            {count} / {maxLength}
          </p>
        ) : showHint ? (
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
TextArea.displayName = "TextArea";
