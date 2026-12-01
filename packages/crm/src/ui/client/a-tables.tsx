"use client";
/** People lists (DataTable needs client-side callbacks). Rows arrive as plain, pre-formatted data. */
import { Avatar, Badge, DataTable, EmptyState } from "@one/ui";
import type { ReactNode } from "react";

export interface ContactRow { id: string; name: string; email: string | null; company: string | null; lifecycle: string; lifecycleLabel: string; lastActivity: string; lastActivityTs: number; optedOut: boolean }
export interface CompanyRow { id: string; name: string; domain: string | null; industry: string | null; contacts: number; openDeals: number }

const LIFE_TONE: Record<string, "neutral" | "accent" | "success" | "warning"> = { lead: "neutral", prospect: "accent", customer: "success", partner: "accent", other: "neutral" };

export function ContactsTable({ rows, base, empty }: { rows: ContactRow[]; base: string; empty: ReactNode }) {
  return (
    <DataTable<ContactRow>
      rows={rows}
      rowKey={(r) => r.id}
      rowHref={(r) => `${base}/${r.id}`}
      empty={empty ?? <EmptyState title="No contacts" />}
      columns={[
        { key: "name", header: "Name", sortable: true, cell: (r) => (
          <span className="flex min-w-0 items-center gap-3">
            <span aria-hidden="true" className="flex"><Avatar name={r.name} size="sm" /></span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-semibold text-fg">{r.name}</span>
              <span className="truncate text-xs font-normal text-muted @lg/main:hidden">{[r.company ?? r.email, r.lastActivity !== "—" ? r.lastActivity : null].filter(Boolean).join(" · ")}</span>
            </span>
          </span>
        ) },
        { key: "email", header: "Email", hideOnMobile: true, cell: (r) => (
          <span className="flex items-center gap-2"><span className="truncate">{r.email ?? "—"}</span>{r.optedOut ? <Badge tone="warning">Unsubscribed</Badge> : null}</span>
        ) },
        { key: "company", header: "Company", sortable: true, hideOnMobile: true, cell: (r) => r.company ?? "—", value: (r) => r.company ?? "" },
        { key: "lifecycle", header: "Stage", sortable: true, cell: (r) => <span className="flex justify-end @lg/main:justify-start"><Badge tone={LIFE_TONE[r.lifecycle] ?? "neutral"}>{r.lifecycleLabel}</Badge></span>, value: (r) => r.lifecycleLabel },
        { key: "lastActivity", header: "Last activity", sortable: true, hideOnMobile: true, align: "right", value: (r) => r.lastActivityTs },
      ]}
    />
  );
}

export function CompaniesTable({ rows, base, empty }: { rows: CompanyRow[]; base: string; empty: ReactNode }) {
  return (
    <DataTable<CompanyRow>
      rows={rows}
      rowKey={(r) => r.id}
      rowHref={(r) => `${base}/${r.id}`}
      empty={empty ?? <EmptyState title="No companies" />}
      columns={[
        { key: "name", header: "Name", sortable: true, cell: (r) => (
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-semibold text-fg">{r.name}</span>
            <span className="truncate text-xs font-normal text-muted @lg/main:hidden">{r.domain ?? ""}</span>
          </span>
        ) },
        { key: "domain", header: "Website", hideOnMobile: true, cell: (r) => r.domain ?? "—", value: (r) => r.domain ?? "" },
        { key: "industry", header: "Industry", hideOnMobile: true, sortable: true, cell: (r) => r.industry ?? "—", value: (r) => r.industry ?? "" },
        { key: "contacts", header: "People", sortable: true, align: "right" },
        { key: "openDeals", header: "Open deals", sortable: true, align: "right", hideOnMobile: true },
      ]}
    />
  );
}
