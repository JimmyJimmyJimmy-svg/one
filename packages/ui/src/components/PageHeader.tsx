import Link from "next/link";
import type { PageHeaderProps } from "../types";
import { Icon } from "./Icon";

// Vertical rhythm: the header carries no bottom margin. Inside the shell's page column (flex, gap 14 / 24 px) the gap
// sets header -> next block; a page that wraps its content in a plain block <div> gets the same 14 / 24 px from the
// fallback margin (only applies when the parent is neither flex nor grid). Padding 8/4/4 phone, 4/4/8 wide (references).
export function PageHeader({ title, description, actions, breadcrumbs, leading, children }: PageHeaderProps) {
  const text = (
    <div className="flex min-w-0 flex-1 flex-col gap-2.5 @sm/main:gap-2">
      {breadcrumbs && breadcrumbs.length > 0 ? (
        <nav aria-label="Breadcrumb">
          <ol className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium">
            {breadcrumbs.map((b, i) => (
              <li key={`${b.label}-${i}`} className="flex min-w-0 items-center gap-1.5">
                {i > 0 ? <Icon name="chevron-right" size={14} className="shrink-0 text-faint" /> : null}
                {b.href ? (
                  <Link href={b.href} className="truncate rounded-sm text-faint transition-colors hover:text-fg">
                    {b.label}
                  </Link>
                ) : (
                  <span className="truncate text-muted" aria-current="page">
                    {b.label}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      <h1 className="font-display text-2xl font-medium text-fg @sm/main:text-3xl">{title}</h1>
      {description ? <p className="max-w-2xl text-base text-muted">{description}</p> : null}
      {children ? <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted">{children}</div> : null}
    </div>
  );
  return (
    <div
      className={
        "flex flex-wrap items-end gap-x-6 gap-y-2.5 px-1 pb-1 pt-2 @sm/main:gap-y-6 @sm/main:pb-2 @sm/main:pt-1 " +
        "[:not(.flex):not(.grid)>&]:mb-3.5 @lg/main:[:not(.flex):not(.grid)>&]:mb-6"
      }
    >
      {leading ? (
        // U14 X-C1: phone/compact = avatar on its own row above the text (one left edge, P-Contact); wider = same row.
        <div className="flex min-w-0 flex-[1_1_420px] flex-col items-start gap-3 @sm/main:flex-row @sm/main:items-center @sm/main:gap-5">
          <div className="shrink-0">{leading}</div>
          {text}
        </div>
      ) : (
        <div className="flex min-w-0 flex-[1_1_420px]">{text}</div>
      )}
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
