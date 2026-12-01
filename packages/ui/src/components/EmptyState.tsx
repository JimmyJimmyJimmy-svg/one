import type { EmptyStateProps } from "../types";
import { Icon } from "./Icon";

export function EmptyState({ icon = "inbox", title, description, action }: EmptyStateProps) {
  return (
    <div data-empty-state="" className="flex flex-col items-center justify-center gap-2.5 rounded-lg bg-subtle px-6 py-14 text-center">
      <div className="mb-1.5 grid h-[52px] w-[52px] place-items-center rounded-full bg-surface text-muted shadow-card">
        <Icon name={icon} size={22} />
      </div>
      <h3 className="font-display text-[19px] font-medium leading-6 text-fg">{title}</h3>
      {description ? <p className="max-w-[380px] text-sm text-muted">{description}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
