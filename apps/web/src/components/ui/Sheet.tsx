"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, X } from "phosphor-react";
import { cn } from "@/lib/cn";

/**
 * Sheet (brief §7.12): mobile bottom sheet with drag handle; desktop
 * centered dialog (560px, 640px for permission review). One sheet at a
 * time; multi-step flows replace content inside (horizontal slide).
 * Vaul drag-to-dismiss lands at P10 behind this same API (decision D-F3).
 */

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** Wide variant: 640px desktop (permission review). */
  wide?: boolean;
  onBack?: () => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export function Sheet({
  open,
  onOpenChange,
  title,
  description,
  wide,
  onBack,
  footer,
  children,
}: SheetProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-sheet-backdrop bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out" />
        <Dialog.Content
          aria-describedby={description ? undefined : undefined}
          className={cn(
            "fixed z-sheet flex flex-col overflow-hidden bg-surface shadow-e3 focus:outline-none",
            // Mobile: bottom sheet, radius xl on top; desktop: centered dialog
            "inset-x-0 bottom-0 sheet-mobile rounded-t-xl pb-safe",
            "md:inset-x-auto md:top-1/2 md:right-auto md:bottom-auto md:left-1/2 md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl md:pb-0",
            wide ? "sheet-dialog-lg" : "sheet-dialog-sm",
            "w-full max-w-full md:max-w-none",
          )}
        >
          <span
            aria-hidden
            className="sheet-handle mx-auto mt-2 shrink-0 rounded-pill bg-line-strong md:hidden"
          />
          <header className="relative flex shrink-0 items-center justify-center px-12 pt-3 pb-2">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                aria-label="Back"
                className="absolute left-2 flex h-11 w-11 items-center justify-center rounded-full text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
              >
                <ArrowLeft size={20} aria-hidden />
              </button>
            ) : null}
            <Dialog.Title className="type-title-3 text-center">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close"
                className="absolute right-2 flex h-11 w-11 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <X size={20} aria-hidden />
              </button>
            </Dialog.Close>
          </header>
          {description ? (
            <Dialog.Description className="sr-only">{description}</Dialog.Description>
          ) : (
            <Dialog.Description className="sr-only">{title}</Dialog.Description>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 md:px-6">
            {children}
          </div>
          {footer ? (
            <footer className="sheet-footer shrink-0 border-t border-line bg-surface px-4 pt-3 md:px-6">
              {footer}
            </footer>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Convenience trigger wrapper used by specimens and flows. */
export function SheetTrigger({
  onOpen,
  children,
}: {
  onOpen: () => void;
  children: React.ReactNode;
}) {
  return (
    <button type="button" onClick={onOpen}>
      {children}
    </button>
  );
}
