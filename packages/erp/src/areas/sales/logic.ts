/**
 * Pure helpers for the sales area (no DB, no React): list filters, display status, AI line parsing,
 * timesheet grouping, email copy. Unit-tested in ./test/logic.test.ts.
 */
import { isOverdue, type InvoiceStatus } from "../../domain/workflow.ts";
import { currencyExponent, parseMajor, type Minor } from "../../domain/money.ts";
import { diffDays, type IsoDay } from "../../domain/dates.ts";

export type ListTab = "" | "draft" | "unpaid" | "overdue" | "paid" | "void" | "credit";
export const LIST_TABS: { value: ListTab; label: string }[] = [
  { value: "", label: "All" },
  { value: "draft", label: "Drafts" },
  { value: "unpaid", label: "Unpaid" },
  { value: "overdue", label: "Overdue" },
  { value: "paid", label: "Paid" },
  { value: "credit", label: "Credit notes" },
];

export function parseTab(v: string | null | undefined): ListTab {
  return (["draft", "unpaid", "overdue", "paid", "void", "credit"] as const).find((t) => t === v) ?? "";
}

/** Which tab(s) a row counts toward. "" (All) = every invoice that is not a credit note. */
export function tabsFor(row: { kind: string; status: string; dueDate: IsoDay | null }, today: IsoDay): ListTab[] {
  if (row.kind === "credit_note") return ["credit"];
  const out: ListTab[] = [""];
  if (row.status === "draft") out.push("draft");
  if (row.status === "issued" || row.status === "partially_paid") out.push("unpaid");
  if (isOverdue(row.status as InvoiceStatus, row.dueDate, today)) out.push("overdue");
  if (row.status === "paid") out.push("paid");
  if (row.status === "void") out.push("void");
  return out;
}

/**
 * Open for payment at the customer link: an unpaid invoice with an online pay link. One source for the public page's
 * Pay button and the invoice page's "can pay here" copy, so the two never disagree.
 */
export function payableOnline(inv: { kind: string; status: string; amountDue: number; payUrl: string | null }): boolean {
  return inv.kind === "invoice" && ["issued", "partially_paid"].includes(inv.status) && inv.amountDue > 0 && Boolean(inv.payUrl);
}

/** Status key for badges: "overdue" replaces issued/partly paid when past due. */
export function displayStatus(kind: string, status: string, dueDate: IsoDay | null, today: IsoDay): string {
  if (kind === "invoice" && isOverdue(status as InvoiceStatus, dueDate, today)) return "overdue";
  return status;
}

/** Plain label for a credit note status (the invoice labels read wrong for credit). */
export function creditNoteLabel(status: string): string | undefined {
  return ({ issued: "Open credit", partially_paid: "Partly used", paid: "Used" } as Record<string, string>)[status];
}

export function daysOverdue(dueDate: IsoDay, today: IsoDay): number {
  return Math.max(0, diffDays(today, dueDate));
}

/* ───────── AI draft: model reply -> lines ───────── */

export interface DraftLine {
  description: string;
  quantity: number;
  unitPrice: Minor;
}

/**
 * Parse the model's JSON reply ({"lines":[{"description","quantity","unitPrice"}], "notes"?}) where unitPrice is in
 * major units. Tolerates prose around the JSON. Invalid lines are dropped; returns [] when nothing usable.
 */
export function parseAiDraft(text: string, currency: string): { lines: DraftLine[]; notes: string } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { lines: [], notes: "" };
  let j: unknown;
  try {
    j = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { lines: [], notes: "" };
  }
  const o = (j ?? {}) as { lines?: unknown; notes?: unknown };
  const raw = Array.isArray(o.lines) ? o.lines : [];
  const lines: DraftLine[] = [];
  for (const r of raw.slice(0, 50)) {
    const l = (r ?? {}) as Record<string, unknown>;
    const description = String(l.description ?? "").trim().slice(0, 500);
    const quantity = Number(l.quantity ?? 1);
    const priceStr = String(l.unitPrice ?? l.price ?? "").replace(/[^\d.-]/g, "");
    if (!description || !Number.isFinite(quantity) || quantity <= 0 || !/^\d*(\.\d*)?$/.test(priceStr) || priceStr === "" || priceStr === ".") continue;
    let unitPrice: Minor;
    try {
      unitPrice = parseMajor(priceStr, currency);
    } catch {
      continue;
    }
    lines.push({ description, quantity: Math.round(quantity * 10_000) / 10_000, unitPrice });
  }
  return { lines, notes: typeof o.notes === "string" ? o.notes.slice(0, 2000) : "" };
}

/* ───────── timesheets -> invoice lines ───────── */

export interface BillableEntry {
  id: string;
  personId: string;
  personName: string;
  rate: Minor;
  hours: number;
  day: IsoDay;
  description: string;
}

export interface TimesheetLine {
  description: string;
  quantity: number;
  unitPrice: Minor;
  timesheetEntryIds: string[];
}

/** One line per person and rate: "Ana Lopez: logo, layout (Nov 3 - Nov 7)". Hours summed to 2 decimals. */
export function groupTimesheetLines(entries: readonly BillableEntry[]): TimesheetLine[] {
  const groups = new Map<string, BillableEntry[]>();
  for (const e of entries) {
    const k = `${e.personId}|${e.rate}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const out: TimesheetLine[] = [];
  for (const g of groups.values()) {
    const sorted = [...g].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    const hours = Math.round(sorted.reduce((a, e) => a + e.hours, 0) * 100) / 100;
    const notes = [...new Set(sorted.map((e) => e.description.trim()).filter(Boolean))];
    const first = sorted[0]!.day;
    const last = sorted[sorted.length - 1]!.day;
    const span = first === last ? shortDay(first) : `${shortDay(first)} - ${shortDay(last)}`;
    const what = notes.length ? `: ${truncate(notes.join(", "), 160)}` : "";
    out.push({ description: `${sorted[0]!.personName}${what} (${span})`, quantity: hours, unitPrice: sorted[0]!.rate, timesheetEntryIds: sorted.map((e) => e.id) });
  }
  return out.sort((a, b) => a.description.localeCompare(b.description));
}

function shortDay(d: IsoDay): string {
  const dt = new Date(`${d}T00:00:00Z`);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/* ───────── email copy ───────── */

export interface InvoiceEmailInput {
  businessName: string;
  customerName: string;
  number: string;
  kind: "invoice" | "credit_note";
  amountDue: string;
  total: string;
  dueDate: string | null;
  /** reminder offset in days relative to due date; undefined = first send */
  reminderOffset?: number;
  viewUrl: string;
  pdfUrl: string;
  /** payableOnline(invoice) at send time: only then does the email promise online payment. */
  payable: boolean;
}

export function invoiceEmail(i: InvoiceEmailInput): { subject: string; text: string } {
  const what = i.kind === "credit_note" ? "credit note" : "invoice";
  let subject = `${cap(what)} ${i.number} from ${i.businessName}`;
  let opening = `Here is ${what} ${i.number} for ${i.total}.`;
  if (i.kind === "invoice" && i.dueDate) opening += ` It is due on ${i.dueDate}.`;
  if (i.reminderOffset !== undefined) {
    if (i.reminderOffset < 0) {
      subject = `Reminder: invoice ${i.number} is due on ${i.dueDate}`;
      opening = `A friendly reminder that invoice ${i.number} (${i.amountDue} to pay) is due on ${i.dueDate}.`;
    } else if (i.reminderOffset === 0) {
      subject = `Invoice ${i.number} is due today`;
      opening = `Invoice ${i.number} (${i.amountDue} to pay) is due today.`;
    } else {
      subject = `Invoice ${i.number} is overdue`;
      opening = `Invoice ${i.number} was due on ${i.dueDate} and ${i.amountDue} is still open. If you have already paid, thank you, and please ignore this message.`;
    }
  }
  const lines = [
    `Hi ${i.customerName},`,
    "",
    opening,
    "",
    i.payable ? `View and pay online: ${i.viewUrl}` : `View it online: ${i.viewUrl}`,
    `Download PDF: ${i.pdfUrl}`,
    "",
    "Thank you,",
    i.businessName,
  ];
  return { subject, text: lines.join("\n") };
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "every month", "every 2 weeks" */
export function intervalLabel(interval: string, count: number): string {
  const unit = interval === "week" ? "week" : interval === "quarter" ? "quarter" : interval === "year" ? "year" : "month";
  return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
}

/** Minor units -> number of decimal places for this currency (fallback 2). */
export function exponentOf(currency: string): number {
  try {
    return currencyExponent(currency);
  } catch {
    return 2;
  }
}
