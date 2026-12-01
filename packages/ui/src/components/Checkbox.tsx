"use client";
import { useEffect, useRef, type InputHTMLAttributes, type ReactNode } from "react";
import { cn } from "./cn";

export type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> & {
  /** Visible label. Without it, pass aria-label. */
  label?: ReactNode;
  indeterminate?: boolean;
};

/**
 * Checkbox with a 44 px touch target on narrow / touch screens while the box itself stays 18 px, so dense tables
 * and task lists keep their rhythm. The hit area is a pseudo-element on the wrapping label (clicks toggle the input).
 * Daylight: the native input is restyled (appearance-none, ink when checked); the mark is drawn over it.
 */
export function Checkbox({ label, indeterminate, className, ...rest }: CheckboxProps) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate);
  }, [indeterminate]);
  return (
    <label
      className={cn(
        "relative inline-flex cursor-pointer items-center gap-2.5 text-sm text-fg has-[:disabled]:opacity-45",
        "before:absolute before:-inset-3.5 before:content-[''] md:before:hidden [@media(pointer:coarse)]:before:block",
        rest.disabled && "cursor-not-allowed",
        className,
      )}
    >
      <span className="relative inline-flex h-[18px] w-[18px] shrink-0">
        <input
          ref={ref}
          type="checkbox"
          className={
            "peer m-0 h-[18px] w-[18px] shrink-0 cursor-pointer appearance-none rounded-[6px] border-[1.5px] border-control bg-surface " +
            "transition-colors checked:border-ink checked:bg-ink indeterminate:border-ink indeterminate:bg-ink disabled:cursor-not-allowed " +
            "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          }
          {...rest}
        />
        <svg className="pointer-events-none absolute inset-0 m-auto hidden text-ink-fg peer-checked:block peer-indeterminate:hidden" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 6 9 17l-5-5" />
        </svg>
        <svg className="pointer-events-none absolute inset-0 m-auto hidden text-ink-fg peer-indeterminate:block" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
          <path d="M5 12h14" />
        </svg>
      </span>
      {label != null && <span className="relative">{label}</span>}
    </label>
  );
}
