/**
 * Server-safe helpers for the connect pages (no "use client": server components may call these directly).
 * Time and status wording stays in kit.tsx; server pages render it through the small client wrappers in bits.tsx.
 */
import { Icon, cn } from "@one/ui";
import type { ReactNode } from "react";
import { appName } from "../../names.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (v: string | undefined | null): v is string => !!v && UUID.test(v);

/** First value of a search param. */
export function sp(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** The One app a record type belongs to, by its prefix ("erp.invoice" -> "Operations"). */
export function appOf(recordRef: string | null): string {
  return recordRef ? appName(recordRef) : "matching";
}


export { countsText } from "./wording.ts";

export function outcomeText(outcome: string | null): { label: string; tone: "success" | "warning" | "danger" | "accent" } {
  if (outcome === "ok") return { label: "Finished", tone: "success" };
  if (outcome === "partial") return { label: "Finished, some rows need attention", tone: "warning" };
  if (outcome === "failed") return { label: "Stopped before finishing", tone: "danger" };
  return { label: "In progress", tone: "accent" };
}

export function Callout({ tone = "warning", title, children, action }: { tone?: "warning" | "danger" | "info"; title: string; children?: ReactNode; action?: ReactNode }) {
  const styles = { warning: "bg-warning-soft", danger: "bg-danger-soft", info: "bg-subtle" }[tone];
  const icon = tone === "info" ? "info" : "triangle-alert";
  const iconColor = { warning: "text-warning", danger: "text-danger", info: "text-muted" }[tone];
  return (
    <div role={tone === "info" ? undefined : "status"} className={cn("flex flex-col gap-3 rounded-[16px] py-3 pl-4 pr-3 text-sm @sm/main:flex-row @sm/main:items-center", styles)}>
      <div className="flex min-w-0 flex-1 gap-3">
        <span className={cn("mt-0.5 shrink-0", iconColor)}><Icon name={icon} size={16} /></span>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-fg">{title}</p>
          {children ? <div className="mt-0.5 text-[13px] text-muted">{children}</div> : null}
        </div>
      </div>
      {action ? <div className="shrink-0 [&>*]:w-full @sm/main:[&>*]:w-auto">{action}</div> : null}
    </div>
  );
}
