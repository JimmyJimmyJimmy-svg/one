import type { ReactNode } from "react";
import { Icon } from "./Icon";

/**
 * Daylight State-Not-found (W6 U14 K5): centred surface card, 64 px subtle icon circle, display heading, actions below.
 * Use for "page / record not found" and error states; EmptyState stays the empty-list look.
 * `as` keeps a module's existing heading level (default h1 for a full-page state).
 */
export function NotFoundState({ icon = "search", title, description, action, as: H = "h1" }: {
  icon?: string;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  as?: "h1" | "h2" | "h3";
}) {
  return (
    <div className="mx-auto w-full max-w-[1120px] @md/main:pt-10">
      <div className="flex flex-col items-center gap-3 rounded-lg bg-surface px-6 py-14 text-center shadow-card @md/main:py-20">
        <span className="grid h-16 w-16 place-items-center rounded-full bg-subtle text-muted"><Icon name={icon} size={26} /></span>
        <H className="font-display text-2xl font-medium tracking-[-0.025em] text-fg @md/main:text-3xl">{title}</H>
        {description ? <p className="max-w-[460px] text-base text-muted">{description}</p> : null}
        {action ? <div className="mt-2 flex flex-wrap justify-center gap-2">{action}</div> : null}
      </div>
    </div>
  );
}
