"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ModalProps } from "../types";
import { Button } from "./Button";
import { cn } from "./cn";
import { Icon } from "./Icon";
import { useFocusTrap } from "./useFocusTrap";

const widths = { sm: "md:max-w-sm", md: "md:max-w-lg", lg: "md:max-w-3xl" } as const;

export function Modal({ size = "md", ...props }: ModalProps) {
  return <ModalFrame {...props} width={widths[size]} />;
}

// Shared frame; ConfirmDialog uses its own width (440 px, Dlg-Delete-contact) without widening the public size scale.
function ModalFrame({ open, onClose, title, children, footer, width }: Omit<ModalProps, "size"> & { width: string }) {
  const [mounted, setMounted] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const titleId = useId();
  useEffect(() => setMounted(true), []);
  useFocusTrap(panel, open, () => closeRef.current());

  if (!mounted || !open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end justify-center md:items-center md:p-6">
      <div className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px] animate-fade-in" onClick={() => closeRef.current()} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          "relative flex max-h-[90dvh] w-full flex-col gap-4 overflow-hidden bg-surface shadow-pop animate-fade-in focus:outline-none",
          "rounded-t-xl px-5 pb-[max(28px,env(safe-area-inset-bottom))] pt-2.5 md:gap-5 md:rounded-xl md:p-6",
          width,
        )}
      >
        <div className="mx-auto h-1 w-10 shrink-0 rounded-full bg-border md:hidden" aria-hidden="true" />
        <header className="flex shrink-0 items-center justify-between gap-2">
          <h2 id={titleId} className="min-w-0 flex-1 truncate font-display text-xl tracking-[-0.01em] text-fg md:text-[22px] md:leading-7">
            {title}
          </h2>
          <button
            type="button"
            onClick={() => closeRef.current()}
            aria-label="Close"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-subtle text-muted transition-colors duration-100 ease-one hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-lg:h-11 max-lg:w-11"
          >
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className="-mx-1 -my-1 min-h-0 flex-1 overflow-y-auto px-1 py-1 text-sm text-fg">{children}</div>
        {footer ? (
          <footer className="flex shrink-0 flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
            {footer}
          </footer>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** "danger" for destructive actions. */
  tone?: "primary" | "danger";
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "primary",
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      title={title}
      width="md:max-w-[440px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant={tone}
            loading={busy}
            data-autofocus
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
                onClose();
              } finally {
                setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {description ? <div className="text-base text-muted">{description}</div> : null}
    </ModalFrame>
  );
}
