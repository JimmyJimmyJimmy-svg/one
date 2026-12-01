/** Shared pieces for the books screens (server components only). */
import type { ReactNode } from "react";
import Link from "next/link";
import type { ModuleContext } from "@one/contract";
import { Button, Field, Input } from "@one/ui";
import { PeriodSelect } from "./PeriodSelect.tsx";
import { dateLabel } from "../../../ui/fmt.ts";
import { PERM } from "../../../server/permissions.ts";
import { PERIOD_KEYS, PERIOD_LABELS, type Period } from "../period.ts";

export function reportTabs(ctx: ModuleContext, active: "reports" | "accounts" | "journal") {
  const tabs = [
    { label: "Reports", href: ctx.href("reports"), active: active === "reports" },
    { label: "Accounts", href: ctx.href("reports", "accounts"), active: active === "accounts" },
    { label: "Journal", href: ctx.href("reports", "journal"), active: active === "journal" },
  ];
  return tabs;
}

export function settingsTabs(ctx: ModuleContext, active: string) {
  return [
    { label: "General", href: ctx.href("settings"), active: active === "" },
    { label: "Tax rates", href: ctx.href("settings", "tax"), active: active === "tax" },
    { label: "Currencies", href: ctx.href("settings", "currencies"), active: active === "currencies" },
    { label: "Numbering", href: ctx.href("settings", "numbering"), active: active === "numbering" },
    { label: "Reminders", href: ctx.href("settings", "reminders"), active: active === "reminders" },
  ];
}

export const canManageLedger = (ctx: ModuleContext) => ctx.can(PERM.ledgerManage);

/** Query string keeping the period (for drill-down links and CSV). */
export function periodQuery(p: { key?: string; from: string; to: string } | null, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  if (p) {
    if (p.key && p.key !== "custom") q.set("period", p.key);
    else { q.set("from", p.from); q.set("to", p.to); }
  }
  for (const [k, v] of Object.entries(extra)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Range query with explicit dates (drill-down from a report to an account ledger). */
export const rangeQuery = (from: string, to: string) => `?from=${from}&to=${to}`;

export function apiHref(ctx: ModuleContext, ...segments: string[]): string {
  return `/api/w/${ctx.workspace.slug}/erp/${segments.map(encodeURIComponent).join("/")}`;
}

/** CSV download: a quiet link with an icon, placed with the report controls (not the page's first control on phone). */
export function DownloadLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} download className={`${LINK_BTN} gap-1.5 font-medium`}>
      {children}
    </a>
  );
}

const CONTROL_H = "h-10 max-lg:h-11";
/** Text link on desktop; an outlined 44 px button below lg so it is easy to tap. */
const LINK_BTN = "inline-flex h-10 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-sm text-accent hover:bg-subtle max-lg:h-11 max-lg:border max-lg:border-control max-lg:bg-surface max-lg:px-4";
/** Period chips in the Tabs look: one rounded strip, the active period an ink pill (strip sits on a card, so subtle fill). */
const chip = (on: boolean) =>
  `inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-full px-3.5 text-sm font-semibold transition-colors duration-150 ease-one max-lg:h-11 motion-reduce:transition-none ${on ? "bg-ink text-ink-fg hover:bg-ink" : "text-muted hover:bg-surface hover:text-fg"}`;

/** "Nov 1, 2026 – Nov 30, 2026" (or one date when both ends match). */
export function rangeLabel(from: string, to: string): string {
  return from === to ? dateLabel(from) : `${dateLabel(from)} – ${dateLabel(to)}`;
}

/**
 * Period picker. No client JS.
 * Compact main (< lg container): one period dropdown + Apply (chips would be clipped). lg and up: preset chips + "Custom dates" chip.
 * Custom dates open From/To + Apply. Summary row: "Showing …" then compare toggle + CSV link on one aligned row.
 */
export function PeriodPicker({ action, period, compare, download }: { action: string; period: Period; compare?: boolean | null; download?: ReactNode }) {
  const cmp = compare ? "&compare=1" : "";
  const presets = PERIOD_KEYS.filter((k) => k !== "custom");
  const custom = period.key === "custom";
  const compareHref = `${action}${custom ? `?period=custom&from=${period.from}&to=${period.to}` : `?period=${period.key}`}${compare ? "" : "&compare=1"}`;
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card @lg/main:p-5">
      <form method="get" action={action} className="flex gap-2 @lg/main:hidden">
        {compare ? <input type="hidden" name="compare" value="1" /> : null}
        {/* Carried so that picking "Custom dates" opens the date fields on the current range. */}
        <input type="hidden" name="from" value={period.from} />
        <input type="hidden" name="to" value={period.to} />
        <PeriodSelect value={period.key} options={PERIOD_KEYS.map((k) => ({ value: k, label: PERIOD_LABELS[k] }))} />
        {/* Without JavaScript the dropdown can't apply itself. */}
        <noscript><Button type="submit" variant="secondary" className="h-11 shrink-0">Apply</Button></noscript>
      </form>
      <nav aria-label="Period" className="hidden w-fit max-w-full flex-wrap gap-1 rounded-[22px] bg-subtle p-1 @lg/main:flex">
        {presets.map((k) => (
          <Link key={k} href={`${action}?period=${k}${cmp}`} aria-current={period.key === k ? "page" : undefined} className={chip(period.key === k)}>
            {PERIOD_LABELS[k]}
          </Link>
        ))}
        <Link href={`${action}?period=custom&from=${period.from}&to=${period.to}${cmp}`} aria-current={custom ? "page" : undefined} className={chip(custom)}>
          {PERIOD_LABELS.custom}
        </Link>
      </nav>
      {custom ? (
        <form method="get" action={action} className="flex flex-wrap items-end gap-3">
          <input type="hidden" name="period" value="custom" />
          {compare ? <input type="hidden" name="compare" value="1" /> : null}
          <div className="w-[calc(50%-0.375rem)] @sm/main:w-40">
            <Field label="From" htmlFor="from"><Input name="from" type="date" defaultValue={period.from} className={CONTROL_H} /></Field>
          </div>
          <div className="w-[calc(50%-0.375rem)] @sm/main:w-40">
            <Field label="To" htmlFor="to"><Input name="to" type="date" defaultValue={period.to} className={CONTROL_H} /></Field>
          </div>
          <Button type="submit" variant="secondary" className={CONTROL_H}>Apply dates</Button>
        </form>
      ) : null}
      <p className="text-sm"><span className="text-muted">Showing </span><span className="font-medium text-fg">{rangeLabel(period.from, period.to)}</span></p>
      {compare !== undefined || download ? (
        <div className="flex flex-wrap items-center justify-between gap-2 @lg/main:-mx-3">
          {compare !== undefined ? (
            <Link href={compareHref} className={LINK_BTN}>
              {compare ? "Hide comparison" : "Compare to previous period"}
            </Link>
          ) : <span />}
          {download}
        </div>
      ) : null}
    </div>
  );
}

/** GET form for point-in-time reports (+ the CSV link). */
export function AsOfPicker({ action, asOf, download }: { action: string; asOf: string; download?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg bg-surface p-4 shadow-card @lg/main:p-5">
      <form method="get" action={action} className="flex min-w-0 flex-1 items-end gap-3">
        <div className="min-w-0 flex-1 @sm/main:w-44 @sm/main:flex-none">
          <Field label="As of" htmlFor="asOf"><Input name="asOf" type="date" defaultValue={asOf} className={CONTROL_H} /></Field>
        </div>
        <Button type="submit" variant="secondary" className={CONTROL_H}>Apply</Button>
      </form>
      {download}
    </div>
  );
}
