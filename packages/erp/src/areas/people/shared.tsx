/** Small server-rendered pieces shared by the people pages. */
import type { ReactNode } from "react";
import Link from "next/link";
import type { ModuleContext } from "@one/contract";
import { Checkbox } from "@one/ui";
import { PERM } from "../../server/permissions.ts";

export type PeopleTab = "directory" | "former" | "time-off" | "timesheets" | "payslips";

/**
 * Top tabs across the people screens (the module nav has one "People" entry). The directory's current/former
 * filter lives in the same underline tab row as everything else (no second pill row). Labels stay short for phones.
 */
export function peopleTabs(ctx: ModuleContext, active: PeopleTab, opts: { linked: boolean; q?: string }) {
  const q = opts.q ? `q=${encodeURIComponent(opts.q)}` : "";
  const tabs: { label: string; href: string; active?: boolean }[] = [
    { label: "Team", href: `${ctx.href("people")}${q ? `?${q}` : ""}`, active: active === "directory" },
    { label: "Former", href: `${ctx.href("people")}?status=former${q ? `&${q}` : ""}`, active: active === "former" },
  ];
  if (ctx.can(PERM.timeoffRequest) || ctx.can(PERM.timeoffApprove)) tabs.push({ label: "Time off", href: ctx.href("people", "time-off"), active: active === "time-off" });
  if (ctx.can(PERM.timesheetSubmit) || ctx.can(PERM.timesheetApprove)) tabs.push({ label: "Timesheets", href: ctx.href("people", "timesheets"), active: active === "timesheets" });
  if (opts.linked) tabs.push({ label: "Payslips", href: ctx.href("people", "me", "payslips"), active: active === "payslips" });
  return tabs;
}

/** Secondary view switch inside a tab (My time off / To approve ...). Links, 40 px tall. */
export function Pills({ items }: { items: { label: string; href: string; active?: boolean; count?: number }[] }) {
  return (
    <div className="flex w-fit max-w-full flex-wrap gap-1 rounded-[22px] bg-surface p-1 shadow-card" role="navigation" aria-label="Filter">
      {items.map((it) => (
        <Link
          key={it.href}
          href={it.href}
          aria-current={it.active ? "page" : undefined}
          className={`inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3.5 text-sm font-semibold max-lg:h-11 ${it.active ? "bg-ink text-ink-fg hover:bg-ink" : "text-muted hover:bg-subtle hover:text-fg"}`}
        >
          {it.label}
          {it.count ? <span className={`grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-2xs font-semibold tabular-nums ${it.active ? "bg-white/20 text-ink-fg" : "bg-subtle text-muted"}`}>{it.count}</span> : null}
        </Link>
      ))}
    </div>
  );
}

/** Card list for queues (rows with actions don't fit the table cards). */
export function CardList({ children }: { children: ReactNode }) {
  return <ul className="flex flex-col divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">{children}</ul>;
}
export function CardItem({ children }: { children: ReactNode }) {
  return <li className="flex min-h-14 flex-col gap-3 px-3.5 py-3">{children}</li>;
}

/** Checkbox row (shared @one/ui Checkbox: 44 px touch target). */
export function Check({ name, label, defaultChecked }: { name: string; label: string; defaultChecked?: boolean }) {
  return (
    <Checkbox name={name} defaultChecked={defaultChecked} label={label} className="min-h-10" />
  );
}

export function apiHref(ctx: ModuleContext, ...segments: string[]): string {
  return `/api/w/${ctx.workspace.slug}/erp/${segments.map(encodeURIComponent).join("/")}`;
}
