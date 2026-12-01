/**
 * Server-rendered building blocks for every ERP screen (no function props, so pages stay RSC).
 * Shared by every area. Composes @one/ui only; one pattern per job:
 *   Screen (page frame) · ListTable (table when main >= 960 px, hideOnMobile columns from main >= 1120 px, card rows below = compact main; container queries) · Stat · DetailList · StatusBadge · Section · SearchBar
 */
import Link from "next/link";
import type { ReactNode } from "react";
import { AiComingNote, Badge, Button, Card, EmptyState, Icon, Input, PageHeader, Tabs, type Tone } from "@one/ui";
import { AIGateClosedError, type ModuleContext } from "@one/contract";
import { MoreMenu, type MoreLink } from "./MoreMenu.tsx";

/** N-E5: every erp breadcrumb starts at "Operations ›" (the module home), as Invoices and Expenses already do. */
function withRoot(crumbs?: { label: string; href?: string }[]) {
  if (!crumbs?.length || crumbs[0]?.label === "Operations") return crumbs;
  const root = crumbs.find((c) => c.href)?.href?.match(/^\/w\/[^/]+\/[^/?#]+/)?.[0]; // ctx.href() = "/w/<ws>/<module>"
  return root ? [{ label: "Operations", href: root }, ...crumbs] : crumbs;
}

export function Screen({ title, description, actions, breadcrumbs, tabs, lead, children, width = "wide" }: {
  title: string;
  description?: string;
  actions?: ReactNode;
  breadcrumbs?: { label: string; href?: string }[];
  tabs?: { label: string; href: string; active?: boolean; count?: number }[];
  /** Block between the header and the tabs (stat tiles; phone header actions), per SCREENS order. Spacing comes from the Screen gap (no own margin). */
  lead?: ReactNode;
  children: ReactNode;
  width?: "narrow" | "wide";
}) {
  return (
    // Page width and gutters come from the shell main wrapper (W6); "narrow" only caps the content column of forms.
    // W6 iter 2: header, lead, tabs and content are spaced by the shell rhythm (14 px phone, 24 px wide); @one/ui PageHeader/Tabs carry no margin.
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={title} description={description} actions={actions} breadcrumbs={withRoot(breadcrumbs)} />
      {lead}
      {/* @one/ui Tabs owns the scroll cue (edge fade + active tab scrolled into view). */}
      {tabs ? <Tabs tabs={tabs} /> : null}
      <div className={`flex flex-col gap-4 ${width === "narrow" ? "max-w-3xl" : ""}`}>{children}</div>
    </div>
  );
}

/**
 * Page header actions, one pattern on every list/record page (W6 iter 2, E8/N-E1). Goes in Screen `actions`; PageHeader
 * lays them out in one wrapping row. Wide: secondaries, then `more` as secondary links, then the primary last (right).
 * Compact main (< 640 px): one inline row, primary first, then the secondaries at natural width; `more` links fold into
 * a "More" menu (<details>; MoreMenu adds Escape / tap-outside close), so a primary + one or two secondaries stay on one
 * row. Three or more action buttons (e.g. a draft PO) can still wrap: `more` takes links only. Detail pages whose SCREENS spec asks for full-width buttons
 * under the tiles keep their own pattern.
 */
/** Same look as a secondary Button; for plain <a> (new-tab) links. */
const moreLinkClass =
  "inline-flex h-10 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg hover:bg-subtle active:bg-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-lg:h-11";

/** A `more` link as a wide-main secondary button; external links (PDFs) open in a new tab. */
function moreButton(m: MoreLink) {
  return m.external ? (
    <a key={m.href} href={m.href} target="_blank" rel="noopener" className={moreLinkClass}>
      {m.icon ? <Icon name={m.icon} size={16} /> : null}
      {m.label}
    </a>
  ) : (
    <Button key={m.href} href={m.href} variant="secondary" icon={m.icon}>{m.label}</Button>
  );
}

export function HeaderActions({ primary, secondaries = [], more = [] }: {
  primary?: ReactNode;
  secondaries?: ReactNode[];
  more?: MoreLink[];
}) {
  // A single `more` link with no other secondary is shown inline (a one-item menu beside nothing is noise).
  const one = more.length === 1 && !secondaries.some(Boolean) ? more[0] : undefined; // only when nothing else sits beside the primary
  const list = [...secondaries.filter(Boolean), ...(one ? [moreButton(one)] : [])];
  if (one) more = [];
  return (
    <>
      {/* Primary first in the DOM so focus order matches the phone row; moved to the end on wide main. */}
      {primary ? <span className="flex min-w-0 @sm/main:order-last">{primary}</span> : null}
      {list.map((n, i) => (
        <span key={`s${i}`} className="flex min-w-0">{n}</span>
      ))}
      {more.map((m) => (
        <span key={m.href} className="hidden @sm/main:flex">
          {moreButton(m)}
        </span>
      ))}
      {more.length ? <MoreMenu items={more} /> : null}
    </>
  );
}

export interface ListColumn {
  header: string;
  align?: "left" | "right";
  /** Table column hidden while main is 960..1120 px so the table fits; still shown on wide main and in the card row. */
  hideOnMobile?: boolean;
  /** Card rows (compact main): "hide" leaves the value to the table/detail page; "end" pins it to the right of line 2 (status badge); "label" prefixes the value with the header (bare figures, e.g. "Ordered 20"). */
  card?: "hide" | "end" | "label";
}
export interface ListRow {
  key: string;
  href?: string;
  cells: ReactNode[];
  /** Card rows: line-1 amount when the last (right-aligned) cell is empty for this row, e.g. paid invoices show their total. */
  cardAmount?: ReactNode;
  /** Card rows: extra cell indexes to leave out for this row (e.g. Total when it equals the line-1 amount). */
  cardHide?: number[];
  /** Card rows: line-1 title instead of the first cell (e.g. the customer); the first cell then leads line 2 (cardHide [0] drops it). */
  cardTitle?: ReactNode;
}

/** Table when main is >= 960 px (hideOnMobile columns from 1120 px), card rows below (compact main = main < 960 px, chat pane open or not) (first cell = card title). Container queries on <main> (Daylight compact main). No sideways page scroll at 390 px. */
export function ListTable({ columns, rows, empty, footer }: { columns: ListColumn[]; rows: ListRow[]; empty?: ReactNode; footer?: ReactNode[] }) {
  // Empty lists sit on a white card on the grey page (one empty look, N-E4/minor 7); inside a card they sit flat.
  if (rows.length === 0)
    return (
      <div className="rounded-lg bg-surface p-2 shadow-card [section_&]:bg-transparent [section_&]:p-0 [section_&]:shadow-none [&_p]:[text-wrap:balance]">
        {empty ?? <EmptyState icon="inbox" title="Nothing here yet" />}
      </div>
    );
  return (
    // Inside a card (Section renders <section>) the list sits flat on the card: no nested card (PATTERNS #1).
    <div className="overflow-hidden rounded-lg bg-surface shadow-card [section_&]:-mx-2 [section_&]:rounded-none [section_&]:bg-transparent [section_&]:shadow-none">
      <div className="hidden overflow-x-auto @lg/main:block">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left">
            {columns.map((c, i) => (
              <th key={i} className={`h-10 whitespace-nowrap px-4 text-2xs font-semibold text-faint ${c.align === "right" ? "text-right" : ""} ${c.hideOnMobile ? "hidden @xl/main:table-cell" : ""}`}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="hover:bg-subtle">
              {r.cells.map((cell, i) => (
                <td key={i} className={`h-14 border-t border-border px-4 py-2 align-middle tabular-nums ${i === 0 ? "font-medium text-fg" : "whitespace-nowrap"} ${columns[i]?.align === "right" ? "text-right" : ""} ${columns[i]?.hideOnMobile ? "hidden @xl/main:table-cell" : ""}`}>
                  {cell === null || cell === undefined || cell === "" ? (
                    <span className="text-faint">—</span>
                  ) : i === 0 && r.href ? (
                    <Link href={r.href} className="rounded-sm font-semibold text-fg hover:text-accent">
                      {cell}
                    </Link>
                  ) : (
                    cell
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer ? (
          <tfoot>
            <tr className="font-semibold">
              {footer.map((cell, i) => (
                <td key={i} className={`h-14 border-t border-border px-4 py-2 tabular-nums ${columns[i]?.align === "right" ? "text-right" : ""} ${columns[i]?.hideOnMobile ? "hidden @xl/main:table-cell" : ""}`}>
                  {cell}
                </td>
              ))}
            </tr>
          </tfoot>
        ) : null}
      </table>
      </div>
      {/* Inside a card the rows' text lines up with the card's fields (N-E2): no list inset there. */}
      <ul className="divide-y divide-border p-1.5 @lg/main:hidden [section_&]:-mx-1.5 [section_&]:p-0">
        {rows.map((r) => {
          // Card row, two lines (Xero/QBO style): title + headline amount, then the other values with the "end" value
          // (status badge) pinned right. No dot separators: they strand at line starts when the row wraps.
          const empty = (c: ReactNode) => c === null || c === undefined || c === "";
          const last = columns.length - 1;
          const lastRight = columns.length > 1 && columns[last]?.align === "right";
          const amount = lastRight ? (empty(r.cells[last]) ? r.cardAmount : r.cells[last]) : null;
          const endIdx = columns.findIndex((c) => c.card === "end");
          const rest = r.cells
            .map((c, i) => ({ c, i }))
            .filter(({ c, i }) => (i > 0 || !empty(r.cardTitle)) && !(lastRight && i === last) && i !== endIdx && (i === 0 || columns[i]?.card !== "hide") && !r.cardHide?.includes(i) && !empty(c));
          const end = endIdx > 0 && !empty(r.cells[endIdx]) ? r.cells[endIdx] : null;
          const body = (
            <div className="flex min-h-14 flex-col gap-1.5 px-3.5 py-3">
              <div className="flex items-start justify-between gap-3">
                <span className="min-w-0 break-words font-semibold text-fg">{empty(r.cardTitle) ? r.cells[0] : r.cardTitle}</span>
                {!empty(amount) ? (
                  <span className="shrink-0 text-right text-base font-semibold tabular-nums text-fg">{amount}</span>
                ) : null}
              </div>
              {rest.length || end ? (
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
                    {rest.map(({ c, i }) => (
                      <span key={i} className="min-w-0">{columns[i]?.card === "label" ? <>{columns[i]?.header} <span className="tabular-nums text-fg">{c}</span></> : c}</span>
                    ))}
                  </div>
                  {end ? <span className="shrink-0">{end}</span> : null}
                </div>
              ) : null}
            </div>
          );
          return <li key={r.key}>{r.href ? <Link href={r.href} className="block rounded-md hover:bg-subtle focus-visible:outline-offset-[-2px]">{body}</Link> : body}</li>;
        })}
        {footer ? (
          <li className="flex min-h-14 items-center justify-between px-3.5 py-3 text-sm font-semibold">
            <span>{footer[0]}</span>
            <span className="tabular-nums">{footer[footer.length - 1]}</span>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

export function Stat({ label, value, hint, tone, href }: { label: string; value: ReactNode; hint?: ReactNode; tone?: Tone; href?: string }) {
  // Daylight: the figure stays ink; a status tone colours the line under it (or the figure when there is no line).
  const color = tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : tone === "success" ? "text-success" : "";
  const inner = (
    <div className="h-full rounded-lg bg-surface p-5 shadow-card">
      <div className="text-[13px] text-muted">{label}</div>
      <div className={`mt-1.5 font-display text-[22px] leading-[26px] tracking-[-0.03em] tabular-nums @lg/main:text-[28px] @lg/main:leading-[30px] ${hint ? "text-fg" : color || "text-fg"}`}>{value}</div>
      {hint ? <div className={`mt-1.5 text-[13px] ${color ? `font-semibold ${color}` : "text-faint"}`}>{hint}</div> : null}
    </div>
  );
  return href ? <Link href={href} className="block rounded-lg transition-shadow hover:shadow-pop">{inner}</Link> : inner;
}

export function StatGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-2 gap-3 @lg/main:grid-cols-4 @lg/main:gap-4">{children}</div>;
}

export function DetailList({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-4 text-sm @sm/main:grid-cols-2">
      {items.map((it) => (
        <div key={it.label} className="min-w-0">
          <dt className="text-[13px] text-muted">{it.label}</dt>
          <dd className="mt-0.5 break-words text-fg">{it.value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Section({ title, description, actions, children }: { title?: string; description?: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <Card title={title} description={description} actions={actions}>
      {children}
    </Card>
  );
}

const STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" },
  issued: { label: "Awaiting payment", tone: "accent" },
  overdue: { label: "Overdue", tone: "danger" },
  partially_paid: { label: "Partly paid", tone: "warning" },
  paid: { label: "Paid", tone: "success" },
  void: { label: "Void", tone: "neutral" },
  submitted: { label: "Waiting for approval", tone: "warning" },
  approved: { label: "Approved", tone: "accent" },
  posted: { label: "Unpaid", tone: "accent" },
  rejected: { label: "Rejected", tone: "danger" },
  sent: { label: "Sent", tone: "accent" },
  partially_received: { label: "Partly received", tone: "warning" },
  received: { label: "Received", tone: "success" },
  closed: { label: "Closed", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  unmatched: { label: "To review", tone: "warning" },
  matched: { label: "Matched", tone: "success" },
  created: { label: "Recorded", tone: "success" },
  transfer: { label: "Transfer", tone: "success" },
  skipped: { label: "Skipped", tone: "neutral" },
  pending: { label: "Pending", tone: "warning" },
  finalized: { label: "Finalized", tone: "success" },
  active: { label: "Active", tone: "success" },
  archived: { label: "Archived", tone: "neutral" },
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  // Unknown codes never reach the screen raw ("partially_paid" -> "Partially paid").
  const s = STATUS[status] ?? { label: (status.charAt(0).toUpperCase() + status.slice(1)).replace(/_/g, " "), tone: "neutral" as Tone };
  return <Badge tone={s.tone}>{label ?? s.label}</Badge>;
}

/** Status filter tabs from the current search params (?status=). */
export function statusTabs(base: string, current: string | undefined, options: { value: string; label: string; count?: number }[]) {
  return options.map((o) => ({ label: o.label, href: o.value ? `${base}?status=${o.value}` : base, active: (current ?? "") === o.value, count: o.count }));
}

export function sp(searchParams: Record<string, string | string[] | undefined>, k: string): string | undefined {
  const v = searchParams[k];
  return Array.isArray(v) ? v[0] : v;
}

/** Plain-language hint row under forms. */
export function Hint({ children }: { children: ReactNode }) {
  return <p className="text-xs text-muted">{children}</p>;
}

/** AI gate for rendering: "on", or why it is closed (plan = not in this workspace yet; daily_limit = today's allowance used). */
export type AiState = "on" | "plan" | "daily_limit";
export async function aiState(ctx: ModuleContext, feature: string): Promise<AiState> {
  try {
    await ctx.ai.require(feature);
    return "on";
  } catch (e) {
    // by code, not instanceof: the gate error can come from another bundle's copy of @one/contract (e2e 2026-11-28)
    const g = e as { code?: string; reason?: string } | null;
    if (g?.code === "AI_GATE_CLOSED") return g.reason === "daily_limit" ? "daily_limit" : "plan";
    throw e;
  }
}

/** Shown instead of an AI button when the gate is closed. Wording is core's (@one/ui AiComingNote), never ours. */
export function AiOff({ state, ws, what }: { state: AiState; ws: string; what: string }) {
  if (state === "on") return null;
  if (state === "daily_limit") return <Hint>{new AIGateClosedError(what, "daily_limit").message}</Hint>;
  return <AiComingNote what={what} workspaceSlug={ws} />;
}

/** Two-column form grid that collapses on mobile. */
export function FormGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-4 @sm/main:grid-cols-2">{children}</div>;
}

/**
 * The one search pattern for ERP lists: full-width input + Search button of the same height (44 px on touch sizes).
 * `keep` carries the current filters (e.g. status tab) through the GET form.
 */
export function SearchBar({ action, q, placeholder, label, keep }: { action: string; q?: string; placeholder: string; label: string; keep?: Record<string, string | undefined> }) {
  return (
    <form method="get" action={action} className="flex w-full gap-2" role="search">
      {Object.entries(keep ?? {}).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
      <Input name="q" type="search" defaultValue={q} placeholder={placeholder} aria-label={label} className="h-10 rounded-full px-4 max-lg:h-11" />
      <Button type="submit" variant="secondary" className="h-10 shrink-0 rounded-full max-lg:h-11">Search</Button>
    </form>
  );
}
