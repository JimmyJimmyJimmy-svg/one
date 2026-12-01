import type { BadgeProps, Tone } from "../types";
import { cn } from "./cn";

export const toneSoft: Record<Tone, string> = {
  neutral: "bg-subtle text-muted",
  accent: "bg-accent-soft text-accent",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
};

export const toneDot: Record<Tone, string> = {
  neutral: "bg-faint",
  accent: "bg-accent",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
};

export function Badge({ tone = "neutral", children }: BadgeProps) {
  return (
    <span
      className={cn(
        // font-sans + tracking-normal pin the badge when it sits inside a display heading.
        "inline-flex h-[22px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-[9px] font-sans text-2xs font-semibold leading-none tracking-normal tabular-nums",
        toneSoft[tone],
      )}
    >
      {children}
    </span>
  );
}
