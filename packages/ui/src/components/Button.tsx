import Link from "next/link";
import type { MouseEventHandler } from "react";
import type { ButtonProps } from "../types";
import { cn } from "./cn";
import { Icon } from "./Icon";

// Daylight: pill buttons, ink primary. Loading keeps the variant's fill (aria-busy), disabled dims (danger turns grey).
const base =
  "inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-full border font-semibold " +
  "transition-[background-color,filter,transform] duration-100 ease-one active:translate-y-px active:scale-[.98] " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
  "disabled:cursor-not-allowed disabled:active:translate-y-0 disabled:active:scale-100 aria-busy:cursor-progress " +
  "aria-disabled:pointer-events-none";

const variants: Record<NonNullable<ButtonProps["variant"]>, string> = {
  primary:
    "border-transparent bg-ink text-ink-fg hover:brightness-125 active:brightness-150 dark:hover:brightness-90 " +
    "disabled:brightness-100 dark:disabled:brightness-100 disabled:opacity-45 aria-busy:opacity-100 aria-disabled:opacity-45",
  secondary:
    "border-control bg-surface text-fg hover:bg-subtle active:bg-border disabled:bg-surface " +
    "disabled:opacity-45 aria-busy:opacity-100 aria-disabled:opacity-45",
  ghost:
    "border-transparent bg-transparent text-fg hover:bg-subtle active:bg-border disabled:bg-transparent " +
    "disabled:opacity-45 aria-busy:opacity-100 aria-disabled:opacity-45",
  danger:
    "border-transparent bg-danger text-danger-fg hover:brightness-110 active:brightness-95 " +
    "disabled:bg-subtle disabled:text-faint disabled:brightness-100 aria-disabled:bg-subtle aria-disabled:text-faint " +
    "aria-busy:bg-danger aria-busy:text-danger-fg",
};

const sizes: Record<NonNullable<ButtonProps["size"]>, string> = {
  sm: "h-8 text-[13px] max-lg:h-11",
  md: "h-10 text-sm max-lg:h-11",
};
// Padding kept apart from size so icon-only buttons get no conflicting px-* (cn does not merge classes).
const pad = { sm: "px-3.5", md: "px-[18px]" } as const;
const square = { sm: "w-8 px-0 max-lg:w-11", md: "w-10 px-0 max-lg:w-11" } as const;

/** Ring spinner, 1em by default (follows the text); Button sizes it to its icon size. */
export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={cn("shrink-0 animate-spin", className)} width="1em" height="1em" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

export function Button({
  variant = "primary",
  size = "md",
  href,
  icon,
  loading = false,
  className,
  children,
  disabled,
  type,
  ...rest
}: ButtonProps) {
  const iconOnly = children == null || children === false;
  const classes = cn(base, variants[variant], sizes[size], iconOnly ? square[size] : pad[size], className);
  const iconSize = size === "sm" ? 14 : 16;
  const content = (
    <>
      {loading ? <Spinner className={size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4"} /> : icon ? <Icon name={icon} size={iconSize} /> : null}
      {children}
    </>
  );

  if (href && !disabled && !loading && /^https?:\/\//i.test(href)) {
    // Off-site link (e.g. "Join" a video meeting): new tab, no opener.
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={classes} id={rest.id} title={rest.title} aria-label={rest["aria-label"]}
        onClick={rest.onClick as MouseEventHandler<HTMLAnchorElement> | undefined}>
        {content}
      </a>
    );
  }
  if (href && !disabled && !loading) {
    return (
      <Link
        href={href}
        className={classes}
        id={rest.id}
        title={rest.title}
        aria-label={rest["aria-label"]}
        onClick={rest.onClick as MouseEventHandler<HTMLAnchorElement> | undefined}
      >
        {content}
      </Link>
    );
  }
  return (
    <button
      type={type ?? "button"}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {content}
    </button>
  );
}
