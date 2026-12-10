"use client";

import * as React from "react";
import { MagnifyingGlass, WarningCircle, X } from "phosphor-react";
import { cn } from "@/lib/cn";

export interface TextFieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  helperText?: string;
  error?: string;
  /** Show the SearchField clear button + sliding Cancel (brief §7.14). */
  showClear?: boolean;
  onClear?: () => void;
}

const fieldClasses =
  "w-full rounded-md bg-surface-2 text-ink type-body placeholder:text-ink-3 border-0 focus:outline-none focus:ring-2 focus:ring-accent px-4 aria-invalid:ring-2 aria-invalid:ring-danger";

/**
 * TextField (brief §7.14): 48px, surface-2 fill, label above (Subhead 500),
 * helper Footnote, error with icon + aria-describedby linkage.
 */
export const TextField = React.forwardRef<HTMLInputElement, TextFieldProps>(
  ({ label, helperText, error, id, className, showClear, onClear, ...props }, ref) => {
    const autoId = React.useId();
    const fieldId = id ?? autoId;
    const helperId = helperText ? `${fieldId}-helper` : undefined;
    const errorId = error ? `${fieldId}-error` : undefined;
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={fieldId} className="type-subhead font-medium text-ink">
          {label}
        </label>
        <div className="relative">
          <input
            ref={ref}
            id={fieldId}
            aria-invalid={error ? true : undefined}
            aria-describedby={[helperId, errorId].filter(Boolean).join(" ") || undefined}
            className={cn(fieldClasses, "h-12", className)}
            {...props}
          />
          {showClear ? (
            <button
              type="button"
              aria-label="Clear"
              onClick={onClear}
              className="absolute top-1/2 right-1 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-ink-2 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <X size={16} weight="bold" aria-hidden />
            </button>
          ) : null}
        </div>
        {helperText && !error ? (
          <p id={helperId} className="type-footnote text-ink-2">
            {helperText}
          </p>
        ) : null}
        {error ? (
          <p
            id={errorId}
            role="alert"
            className="type-footnote flex items-center gap-1 text-danger"
          >
            <WarningCircle size={14} weight="fill" aria-hidden />
            {error}
          </p>
        ) : null}
      </div>
    );
  },
);
TextField.displayName = "TextField";

export interface TextAreaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  helperText?: string;
  error?: string;
  /** Character counter shown under the field (brief §9.9, §9.12). */
  showCounter?: boolean;
}

/** Auto-growing TextArea (brief §7.14). maxLength + counter when requested. */
export const TextArea = React.forwardRef<HTMLTextAreaElement, TextAreaProps>(
  ({ label, helperText, error, id, className, showCounter, maxLength, onChange, defaultValue, ...props }, ref) => {
    const autoId = React.useId();
    const fieldId = id ?? autoId;
    const helperId = helperText ? `${fieldId}-helper` : undefined;
    const errorId = error ? `${fieldId}-error` : undefined;
    const [count, setCount] = React.useState(
      typeof defaultValue === "string" ? defaultValue.length : 0,
    );
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={fieldId} className="type-subhead font-medium text-ink">
          {label}
        </label>
        <textarea
          ref={ref}
          id={fieldId}
          maxLength={maxLength}
          aria-invalid={error ? true : undefined}
          aria-describedby={[helperId, errorId].filter(Boolean).join(" ") || undefined}
          onChange={(e) => {
            setCount(e.target.value.length);
            onChange?.(e);
          }}
          className={cn(fieldClasses, "min-h-24 resize-none py-3", className)}
          defaultValue={defaultValue}
          {...props}
        />
        {showCounter && maxLength ? (
          <p className="type-footnote self-end text-ink-2 tabular-nums">
            {count} / {maxLength}
          </p>
        ) : helperText && !error ? (
          <p id={helperId} className="type-footnote text-ink-2">
            {helperText}
          </p>
        ) : null}
        {error ? (
          <p
            id={errorId}
            role="alert"
            className="type-footnote flex items-center gap-1 text-danger"
          >
            <WarningCircle size={14} weight="fill" aria-hidden />
            {error}
          </p>
        ) : null}
      </div>
    );
  },
);
TextArea.displayName = "TextArea";

export interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  onCancel?: () => void;
  placeholder?: string;
  label: string;
  autoFocus?: boolean;
  id?: string;
}

/**
 * SearchField (brief §7.14): 36px, radius 10, magnifier, clear button,
 * plain Cancel that slides in on focus. Keyboard alternative: / focuses it (§8.6).
 */
export function SearchField({
  value,
  onChange,
  onCancel,
  placeholder,
  label,
  autoFocus,
  id: idProp,
}: SearchFieldProps) {
  const [focused, setFocused] = React.useState(false);
  const autoId = React.useId();
  const id = idProp ?? autoId;
  return (
    <div className="flex items-center gap-2">
      <div className="relative flex-1">
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <MagnifyingGlass
          size={16}
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-2"
        />
        <input
          id={id}
          type="search"
          value={value}
          autoFocus={autoFocus}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          className="h-11 w-full rounded-sm bg-surface-2 pr-11 pl-9 type-subhead text-ink placeholder:text-ink-3 focus:outline-none focus:ring-2 focus:ring-accent [&::-webkit-search-cancel-button]:hidden"
        />
        {value ? (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => onChange("")}
            className="absolute top-1/2 right-0.5 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-ink-2 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
          >
            <X size={16} weight="bold" aria-hidden />
          </button>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onCancel}
        aria-hidden={!focused}
        tabIndex={focused ? 0 : -1}
        className={cn(
          "type-subhead inline-flex min-h-11 shrink-0 items-center px-1 text-accent-text transition-all duration-base ease-standard",
          focused ? "w-auto opacity-100" : "w-0 overflow-hidden px-0 opacity-0",
        )}
      >
        Cancel
      </button>
    </div>
  );
}
