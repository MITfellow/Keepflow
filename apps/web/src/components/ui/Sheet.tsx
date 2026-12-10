"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Drawer } from "vaul";
import { ArrowLeft, X } from "phosphor-react";
import { cn } from "@/lib/cn";

/**
 * Sheet (brief §7.12): mobile bottom sheet (vaul: drag handle, swipe to
 * dismiss, 92dvh detent) / desktop centered dialog (Radix).
 * One sheet at a time; multi-step flows replace content inside with a
 * horizontal slide. Focus trap + restore handled by both primitives.
 * (50% snap detent dropped: controlled snap left the footer below the
 * fold on mobile — single detent keeps actions reachable, D-F11.)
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

function useIsMobile(): boolean {
  const [mobile, setMobile] = React.useState(false);
  React.useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return mobile;
}

function SheetHeader({
  title,
  description,
  onBack,
  onClose,
  TitleComponent,
  DescriptionComponent,
}: {
  title: string;
  description?: string;
  onBack?: () => void;
  onClose: () => void;
  TitleComponent: React.ElementType;
  DescriptionComponent: React.ElementType;
}) {
  return (
    <>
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
        <TitleComponent className="type-title-3 text-center">{title}</TitleComponent>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-2 flex h-11 w-11 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
        >
          <X size={20} aria-hidden />
        </button>
      </header>
      <DescriptionComponent className="sr-only">{description ?? title}</DescriptionComponent>
    </>
  );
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
  const isMobile = useIsMobile();
  const close = () => onOpenChange(false);

  const body = (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 md:px-6" data-vaul-no-drag>
        {children}
      </div>
      {footer ? (
        <footer className="sheet-footer shrink-0 border-t border-line bg-surface px-4 pt-3 md:px-6" data-vaul-no-drag>
          {footer}
        </footer>
      ) : null}
    </>
  );

  if (isMobile) {
    return (
      <Drawer.Root
        open={open}
        onOpenChange={onOpenChange}
        shouldScaleBackground={false}
      >
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-sheet-backdrop bg-black/40" />
          <Drawer.Content
            aria-describedby={undefined}
            className="sheet-detent fixed inset-x-0 bottom-0 z-sheet flex flex-col rounded-t-xl bg-surface shadow-e3 outline-none"
          >
            <span
              aria-hidden
              className="sheet-handle mx-auto mt-2 shrink-0 rounded-pill bg-line-strong"
            />
            <SheetHeader
              title={title}
              description={description}
              onBack={onBack}
              onClose={close}
              TitleComponent={Drawer.Title}
              DescriptionComponent={Drawer.Description}
            />
            {body}
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-sheet-backdrop bg-black/40" />
        <Dialog.Content
          aria-describedby={undefined}
          className={cn(
            "sheet-desktop fixed z-sheet flex flex-col overflow-hidden bg-surface shadow-e3 focus:outline-none md:top-1/2 md:left-1/2 md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl",
            wide ? "sheet-dialog-lg" : "sheet-dialog-sm",
          )}
        >
          <SheetHeader
            title={title}
            description={description}
            onBack={onBack}
            onClose={close}
            TitleComponent={Dialog.Title}
            DescriptionComponent={Dialog.Description}
          />
          {body}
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
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-accent"
    >
      {children}
    </button>
  );
}
