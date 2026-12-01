import type { CardProps } from "../types";
import { cn } from "./cn";

export function Card({ title, description, actions, children, className }: CardProps) {
  const hasHeader = title || description || actions;
  return (
    <section className={cn("flex min-w-0 flex-col gap-[18px] rounded-lg bg-surface p-6 shadow-card max-lg:p-5", className)}>
      {hasHeader ? (
        <header className="flex items-start gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {title ? <h2 className="truncate font-display text-xl font-medium text-fg">{title}</h2> : null}
            {description ? <p className="text-[13px] leading-[1.5] text-faint">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
        </header>
      ) : null}
      {children != null ? <div className="min-w-0">{children}</div> : null}
    </section>
  );
}
