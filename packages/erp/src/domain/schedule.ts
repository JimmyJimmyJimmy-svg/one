/**
 * Time-based behaviour: recurring invoices, payment reminders, document numbering, payment terms.
 * The core scheduler calls these once per tick; they are idempotent given the stored state.
 */
import { addDays, addMonths, diffDays, toUtc, type IsoDay } from "./dates.ts";

export type Interval = "week" | "month" | "quarter" | "year";

export interface RecurringSchedule {
  interval: Interval;
  intervalCount: number;
  /** date of the first occurrence; month-based schedules keep its day (31st stays end-of-month) */
  startDate: IsoDay;
  endDate?: IsoDay | null;
}

/** The n-th occurrence (0 = start). Computed from the start, so month-end clamping never drifts. */
export function occurrence(s: RecurringSchedule, n: number): IsoDay {
  if (!Number.isInteger(s.intervalCount) || s.intervalCount < 1) throw new RangeError("intervalCount must be a positive integer");
  toUtc(s.startDate);
  const k = n * s.intervalCount;
  switch (s.interval) {
    case "week": return addDays(s.startDate, 7 * k);
    case "month": return addMonths(s.startDate, k);
    case "quarter": return addMonths(s.startDate, 3 * k);
    case "year": return addMonths(s.startDate, 12 * k);
  }
}

/**
 * Occurrences that should exist by `today` and haven't been generated yet (`generatedCount` so far).
 * Catch-up after downtime returns every missed one, in order; `maxCatchUp` caps a runaway backlog.
 */
export function dueOccurrences(s: RecurringSchedule, generatedCount: number, today: IsoDay, maxCatchUp = 12): IsoDay[] {
  const out: IsoDay[] = [];
  for (let n = generatedCount; out.length < maxCatchUp; n++) {
    const d = occurrence(s, n);
    if (d > today || (s.endDate && d > s.endDate)) break;
    out.push(d);
  }
  return out;
}

export function nextOccurrence(s: RecurringSchedule, generatedCount: number): IsoDay | null {
  const d = occurrence(s, generatedCount);
  return s.endDate && d > s.endDate ? null : d;
}

// ---------------------------------------------------------------- reminders

export const DEFAULT_REMINDER_OFFSETS: readonly number[] = [-3, 7, 14];

/**
 * Which reminder to send today for one open invoice. Offsets are days relative to the due date (negative =
 * before). Only the latest due-and-unsent offset is returned; older missed ones are reported as skipped so a
 * customer never gets three emails at once after downtime.
 */
export function reminderToSend(dueDate: IsoDay, offsets: readonly number[], sentOffsets: readonly number[], today: IsoDay, issueDate?: IsoDay): { send: number | null; skip: number[] } {
  const elapsed = diffDays(today, dueDate);
  const sent = new Set(sentOffsets);
  const lastSent = sentOffsets.length ? Math.max(...sentOffsets) : -Infinity;
  const pending = [...new Set(offsets)]
    .sort((a, b) => a - b)
    .filter((o) => o <= elapsed && !sent.has(o) && o > lastSent)
    // a "before due" reminder is pointless if the invoice was issued after that date
    .filter((o) => !issueDate || addDays(dueDate, o) >= issueDate);
  if (pending.length === 0) return { send: null, skip: [] };
  const send = pending[pending.length - 1]!;
  return { send, skip: pending.slice(0, -1) };
}

// ---------------------------------------------------------------- numbering

export interface NumberingRule {
  prefix: string; // "INV-"
  next: number; // next sequence number
  padding: number; // 4 -> 0042
}

export function formatNumber(r: NumberingRule, seq = r.next): string {
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError("sequence must be a positive integer");
  return `${r.prefix}${String(seq).padStart(r.padding, "0")}`;
}

/** Claim the next number; caller persists `rule` atomically with the document (unique index backs it up). */
export function claimNumber(r: NumberingRule): { number: string; rule: NumberingRule } {
  return { number: formatNumber(r), rule: { ...r, next: r.next + 1 } };
}

export const DEFAULT_NUMBERING: Readonly<Record<"invoice" | "credit_note" | "expense" | "purchase_order" | "payroll", NumberingRule>> = {
  invoice: { prefix: "INV-", next: 1, padding: 4 },
  credit_note: { prefix: "CN-", next: 1, padding: 4 },
  expense: { prefix: "EXP-", next: 1, padding: 4 },
  purchase_order: { prefix: "PO-", next: 1, padding: 4 },
  payroll: { prefix: "PAY-", next: 1, padding: 4 },
};

// ---------------------------------------------------------------- terms

/** Payment terms: net N days, or "end of following month" (EOM). */
export function dueDateFor(issueDate: IsoDay, terms: { days: number } | { endOfMonthPlus: number }): IsoDay {
  if ("days" in terms) return addDays(issueDate, terms.days);
  const [y, m] = issueDate.split("-").map(Number) as [number, number];
  const firstOfThis = `${y}-${String(m).padStart(2, "0")}-01`;
  return addDays(addMonths(firstOfThis, 1 + terms.endOfMonthPlus), -1);
}
