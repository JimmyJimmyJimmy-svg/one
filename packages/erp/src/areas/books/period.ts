/** Report periods: pure date math for the period picker (no DB, no UI). */
import { addDays, addMonths, daysInMonth, diffDays, fiscalYearStart, isIsoDay, makeDay, type IsoDay } from "../../domain/dates.ts";

export const PERIOD_KEYS = ["this-month", "last-month", "this-quarter", "last-quarter", "this-year", "last-year", "custom"] as const;
export type PeriodKey = (typeof PERIOD_KEYS)[number];

export const PERIOD_LABELS: Record<PeriodKey, string> = {
  "this-month": "This month",
  "last-month": "Last month",
  "this-quarter": "This quarter",
  "last-quarter": "Last quarter",
  "this-year": "This year",
  "last-year": "Last year",
  custom: "Custom dates",
};

export interface Period {
  key: PeriodKey;
  from: IsoDay;
  to: IsoDay;
  label: string;
}

const monthStart = (d: IsoDay): IsoDay => `${d.slice(0, 7)}-01`;
const monthEnd = (d: IsoDay): IsoDay => {
  const [y, m] = d.split("-").map(Number) as [number, number];
  return makeDay(y, m, daysInMonth(y, m));
};

/** First day of the (fiscal) quarter containing `day`; quarters follow the fiscal year start month. */
export function quarterStart(day: IsoDay, fiscalStartMonth: number): IsoDay {
  const fy = fiscalYearStart(day, fiscalStartMonth);
  const months = (Number(day.slice(0, 4)) - Number(fy.slice(0, 4))) * 12 + Number(day.slice(5, 7)) - Number(fy.slice(5, 7));
  return addMonths(fy, Math.floor(months / 3) * 3);
}

/** Resolve a picker choice to dates. Unknown keys fall back to this month; custom needs valid from/to (swapped if reversed). */
export function resolvePeriod(key: string | undefined, today: IsoDay, fiscalStartMonth: number, custom?: { from?: string | null; to?: string | null }): Period {
  const k: PeriodKey = (PERIOD_KEYS as readonly string[]).includes(key ?? "") ? (key as PeriodKey) : "this-month";
  let from: IsoDay, to: IsoDay;
  switch (k) {
    case "this-month": from = monthStart(today); to = monthEnd(today); break;
    case "last-month": from = addMonths(monthStart(today), -1); to = monthEnd(from); break;
    case "this-quarter": from = quarterStart(today, fiscalStartMonth); to = addDays(addMonths(from, 3), -1); break;
    case "last-quarter": from = addMonths(quarterStart(today, fiscalStartMonth), -3); to = addDays(addMonths(from, 3), -1); break;
    case "this-year": from = fiscalYearStart(today, fiscalStartMonth); to = addDays(addMonths(from, 12), -1); break;
    case "last-year": from = addMonths(fiscalYearStart(today, fiscalStartMonth), -12); to = addDays(addMonths(from, 12), -1); break;
    case "custom": {
      const f = custom?.from && isIsoDay(custom.from) ? custom.from : null;
      const t = custom?.to && isIsoDay(custom.to) ? custom.to : null;
      if (!f && !t) return resolvePeriod("this-month", today, fiscalStartMonth);
      from = f ?? monthStart(t!);
      to = t ?? today;
      if (to < from) [from, to] = [to, from];
      break;
    }
  }
  return { key: k, from, to, label: k === "custom" ? `${from} to ${to}` : PERIOD_LABELS[k] };
}

/** True when [from, to] covers whole calendar months; returns the month count. */
function wholeMonths(from: IsoDay, to: IsoDay): number | null {
  if (from.slice(8) !== "01" || to !== monthEnd(to)) return null;
  const n = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
  return n > 0 ? n : null;
}

/** The period of the same length right before: whole months shift by months (Feb after Mar), otherwise by days. */
export function previousPeriod(p: { from: IsoDay; to: IsoDay }): { from: IsoDay; to: IsoDay } {
  const m = wholeMonths(p.from, p.to);
  if (m) {
    const from = addMonths(p.from, -m);
    return { from, to: addDays(p.from, -1) };
  }
  const len = diffDays(p.to, p.from) + 1;
  return { from: addDays(p.from, -len), to: addDays(p.from, -1) };
}

/** Percent change for the comparison column; null when the previous value is zero. */
export function changePercent(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}
