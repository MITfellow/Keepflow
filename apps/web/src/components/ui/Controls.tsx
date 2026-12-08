"use client";

import * as React from "react";
import * as RadixSlider from "@radix-ui/react-slider";
import * as RadixSwitch from "@radix-ui/react-switch";
import { Check } from "phosphor-react";
import { cn } from "@/lib/cn";

/** Switch 51x31, white thumb with e1 shadow, accent on-state (brief §7.14). */
export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <RadixSwitch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={label}
      className="switch-root relative shrink-0 rounded-pill bg-surface-3 transition-colors duration-base ease-standard data-[state=checked]:bg-accent disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <RadixSwitch.Thumb className="switch-thumb block rounded-full bg-white shadow-e1 transition-transform duration-base ease-standard motion-reduce:transition-none" />
    </RadixSwitch.Root>
  );
}

/** Slider: 4px track, white thumb, live value above (brief §7.14). */
export function Slider({
  value,
  onValueChange,
  min,
  max,
  step = 1,
  label,
  formatValue,
  disabled,
}: {
  value: number;
  onValueChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  label: string;
  formatValue?: (v: number) => string;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between">
        <span className="type-subhead text-ink-2">{label}</span>
        <span className="type-subhead font-medium tabular-nums" aria-live="polite">
          {formatValue ? formatValue(value) : value}
        </span>
      </div>
      <RadixSlider.Root
        value={[value]}
        onValueChange={(v) => {
          const next = v[0];
          if (next !== undefined) onValueChange(next);
        }}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-label={label}
        className="relative flex h-7 w-full touch-none items-center select-none disabled:opacity-40"
      >
        <RadixSlider.Track className="relative h-1 flex-1 rounded-pill bg-surface-3">
          <RadixSlider.Range className="absolute h-full rounded-pill bg-accent" />
        </RadixSlider.Track>
        <RadixSlider.Thumb
          aria-label={label}
          aria-valuetext={formatValue ? formatValue(value) : undefined}
          className="block h-7 w-7 rounded-full bg-white shadow-e1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        />
      </RadixSlider.Root>
    </div>
  );
}

/** Chip: 36px pill; selected = ink fill with bg text (no extra accent, §7.14). */
export function Chip({
  selected,
  onSelect,
  children,
  disabled,
}: {
  selected: boolean;
  onSelect?: () => void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "inline-flex h-9 items-center gap-1.5 rounded-pill px-4 type-subhead font-medium whitespace-nowrap transition-colors duration-fast ease-standard active:scale-97 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        selected ? "bg-ink text-bg" : "bg-surface-2 text-ink hover:bg-surface-3",
      )}
    >
      {children}
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/** Segmented control: 32px on surface-2, sliding white pill thumb (§7.14). */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  const refs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const [thumb, setThumb] = React.useState<{ x: number; w: number } | null>(null);

  const measure = React.useCallback(() => {
    const el = refs.current.get(value);
    if (el) setThumb({ x: el.offsetLeft, w: el.offsetWidth });
  }, [value]);

  React.useEffect(() => {
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="relative inline-flex h-8 items-center gap-0.5 rounded-pill bg-surface-2 p-0.5"
    >
      {thumb ? (
        <span
          aria-hidden
          className="absolute top-0.5 bottom-0.5 rounded-pill bg-surface shadow-e1 transition-all duration-base ease-standard motion-reduce:transition-none"
          style={{ left: thumb.x, width: thumb.w }}
        />
      ) : null}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              if (el) refs.current.set(opt.value, el);
            }}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              "relative z-10 inline-flex h-7 items-center rounded-pill px-3 type-subhead font-medium whitespace-nowrap transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
              active ? "text-ink" : "text-ink-2 hover:text-ink",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Checkbox 22px (brief §7.14). */
export function Checkbox({
  checked,
  onCheckedChange,
  label,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "checkbox-box flex shrink-0 items-center justify-center border transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-40",
        checked
          ? "border-accent bg-accent text-white"
          : "border-line-strong bg-surface text-transparent",
      )}
    >
      <Check size={14} weight="bold" aria-hidden />
    </button>
  );
}

/** Radio 22px (brief §7.14). Pair with RadioRow for labeled choices. */
export function Radio({
  checked,
  label,
  disabled,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
}) {
  return (
    <span
      role="radio"
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={cn(
        "radio-box flex shrink-0 items-center justify-center rounded-full border transition-colors duration-fast",
        checked ? "border-accent" : "border-line-strong",
        disabled && "opacity-40",
      )}
    >
      {checked ? <span className="radio-dot block rounded-full bg-accent" /> : null}
    </span>
  );
}
