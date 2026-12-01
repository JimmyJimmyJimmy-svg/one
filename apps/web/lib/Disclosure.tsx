"use client";
import { useState, type ReactNode } from "react";

/**
 * <details> whose open state belongs to the person, not the server render: a server refresh after a form inside it
 * succeeds (e.g. "AI teammate created. Its key ... shown only once") must not fold it and hide that message.
 */
export function Disclosure({ initialOpen, summary, children, className, testId }: { initialOpen: boolean; summary: ReactNode; children: ReactNode; className?: string; testId?: string }) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <details open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)} className={className} data-testid={testId}>
      {summary}
      {children}
    </details>
  );
}
