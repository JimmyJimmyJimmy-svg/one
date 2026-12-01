/**
 * People area: pure helpers (no I/O). Unit-tested in ./test/lib.test.ts.
 * Business rules themselves (balances, requested days, timesheet validation, payslips) live in ../../domain/people.ts.
 */
import { addDays, daysInMonth, eachDay, makeDay, startOfWeek, weekday, type IsoDay } from "../../domain/dates.ts";
import { accruedDays, balance, type Balance, type TimeOffPolicy } from "../../domain/people.ts";
import { parseMajor } from "../../domain/money.ts";

type Input = Record<string, unknown>;

/** A user-fixable input problem from the parsers below (ops turn it into a form error). */
export class RowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RowError";
  }
}

/** "1,234.50" -> minor units; throws RowError on junk or negatives. */
export function parseAmount(value: string, currency: string, label: string): number {
  const raw = value.replace(/[\s,]/g, "").replace(/^[^\d.-]+/, "");
  if (!/^\d*(\.\d*)?$/.test(raw) || raw === "" || raw === ".") throw new RowError(`${label}: enter an amount like 120.50`);
  try {
    return parseMajor(raw, currency);
  } catch {
    throw new RowError(`${label}: enter an amount like 120.50`);
  }
}

export const EMPLOYMENT_TYPES = [
  { value: "full_time", label: "Full time" },
  { value: "part_time", label: "Part time" },
  { value: "contractor", label: "Contractor" },
  { value: "intern", label: "Intern" },
] as const;
export const PAY_TYPES = [
  { value: "none", label: "Not paid through payroll" },
  { value: "salary", label: "Salary (per year)" },
  { value: "hourly", label: "Hourly" },
] as const;
export const PAY_FREQUENCIES = [
  { value: "monthly", label: "Monthly" },
  { value: "semimonthly", label: "Twice a month" },
  { value: "biweekly", label: "Every two weeks" },
  { value: "weekly", label: "Weekly" },
] as const;

export function labelOf(list: readonly { value: string; label: string }[], v: string): string {
  return list.find((x) => x.value === v)?.label ?? v;
}

/** Someone who has left: archived, or an end date before today. */
export function isFormer(p: { archivedAt: string | null; endDate: IsoDay | null }, today: IsoDay): boolean {
  return !!p.archivedAt || (!!p.endDate && p.endDate < today);
}

/** "1 day", "2.5 days" */
export function daysLabel(d: number): string {
  const v = Math.round(d * 100) / 100;
  return `${v} day${v === 1 ? "" : "s"}`;
}
/** "7.5 h" */
export function hoursLabel(h: number): string {
  return `${Math.round(h * 100) / 100} h`;
}

/** Monday-based week containing `day`, as 7 days. */
export function weekDays(day: IsoDay): IsoDay[] {
  const start = startOfWeek(day, 1);
  return eachDay(start, addDays(start, 6));
}

export function weekdayName(day: IsoDay, style: "short" | "long" = "short"): string {
  const names = style === "short" ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] : ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return names[weekday(day)]!;
}

/** "2026-11" -> first/last day; invalid -> month of `fallback`. */
export function monthBounds(month: string | undefined, fallback: IsoDay): { month: string; start: IsoDay; end: IsoDay; prev: string; next: string } {
  const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : fallback.slice(0, 7);
  const [y, mo] = m.split("-").map(Number) as [number, number];
  const start = makeDay(y, mo, 1);
  const end = makeDay(y, mo, daysInMonth(y, mo));
  const prev = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  return { month: m, start, end, prev, next };
}

/** Calendar grid for a month: weeks (Mon-Sun) of days; days outside the month are null. */
export function monthGrid(start: IsoDay, end: IsoDay): (IsoDay | null)[][] {
  const weeks: (IsoDay | null)[][] = [];
  let cur = startOfWeek(start, 1);
  while (cur <= end) {
    weeks.push(eachDay(cur, addDays(cur, 6)).map((d) => (d < start || d > end ? null : d)));
    cur = addDays(cur, 7);
  }
  return weeks;
}

/** Overlap test for inclusive day ranges. */
export function overlaps(aStart: IsoDay, aEnd: IsoDay, bStart: IsoDay, bEnd: IsoDay): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

export interface YearUsage {
  used: number;
  pending: number;
}

/**
 * Balance for a policy this year: carry-over = last year's unused accrual (capped by policy), accrual to today,
 * approved days used, pending days. Requests count in the year they start.
 */
export function policyBalance(policy: TimeOffPolicy, person: { startDate: IsoDay | null; endDate: IsoDay | null }, today: IsoDay, thisYear: YearUsage, lastYear: YearUsage): Balance {
  const year = Number(today.slice(0, 4));
  const start = person.startDate ?? "1900-01-01";
  const prevEnd = makeDay(year - 1, 12, 31);
  const prevAccrued = start > prevEnd ? 0 : accruedDays(policy, year - 1, start, prevEnd, person.endDate);
  const prevRemaining = Math.max(0, prevAccrued - lastYear.used);
  const accrued = accruedDays(policy, year, start, today, person.endDate);
  return balance(policy, prevRemaining, accrued, thisYear.used, thisYear.pending);
}

export interface CostRow {
  label: string;
  fixed?: number;
  bps?: number;
}

/**
 * Standing deductions / employer costs on a person. Agents send `<prefix>` as an array of {label, fixed?, bps?}
 * (fixed in minor units, bps = percent x 100). Forms send rows `<prefix>_label_N` + `<prefix>_value_N` where the
 * value is an amount ("150.00") or a percent ("5%"). Empty rows are skipped.
 */
export function parseStandingRows(i: Input, prefix: string, currency: string, maxRows = 10): CostRow[] {
  const raw = i[prefix];
  if (raw !== undefined && raw !== null && raw !== "") {
    const arr = typeof raw === "string" ? safeJson(raw, prefix) : raw;
    if (!Array.isArray(arr)) throw new RowError(`${prefix} must be a list`);
    return arr.map((r, k) => {
      const o = (r ?? {}) as Record<string, unknown>;
      const label = String(o.label ?? "").trim();
      if (!label) throw new RowError(`Line ${k + 1} needs a name`);
      const out: CostRow = { label: label.slice(0, 80) };
      if (o.fixed !== undefined && o.fixed !== null) {
        const f = Number(o.fixed);
        if (!Number.isSafeInteger(f) || f < 0) throw new RowError(`${label}: amount must be whole cents, not negative`);
        out.fixed = f;
      }
      if (o.bps !== undefined && o.bps !== null) {
        const b = Number(o.bps);
        if (!Number.isInteger(b) || b < 0 || b > 10_000) throw new RowError(`${label}: percent must be between 0 and 100`);
        out.bps = b;
      }
      if (out.fixed === undefined && out.bps === undefined) throw new RowError(`${label}: enter an amount or a percent`);
      return out;
    });
  }
  const rows: CostRow[] = [];
  for (let k = 0; k < maxRows; k++) {
    const label = String(i[`${prefix}_label_${k}`] ?? "").trim();
    const value = String(i[`${prefix}_value_${k}`] ?? "").trim();
    if (!label && !value) continue;
    if (!label) throw new RowError(`Give the line with ${value} a name`);
    if (!value) throw new RowError(`${label}: enter an amount or a percent`);
    if (value.endsWith("%")) {
      const pct = Number(value.slice(0, -1).trim());
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new RowError(`${label}: percent must be between 0 and 100`);
      rows.push({ label: label.slice(0, 80), bps: Math.round(pct * 100) });
    } else {
      rows.push({ label: label.slice(0, 80), fixed: parseAmount(value, currency, label) });
    }
  }
  return rows;
}

/** Display a standing row's value for a form input ("5%" / "150.00"). */
export function standingValue(r: CostRow, toMajor: (minor: number) => string): string {
  if (r.bps !== undefined && r.fixed === undefined) return `${r.bps / 100}%`;
  return toMajor(r.fixed ?? 0);
}

export interface AmountRow {
  label: string;
  amount: number;
}

/**
 * Payslip lines edited per run: agents send `<prefix>` as [{label, amount}] (minor units); forms send
 * `<prefix>_label_N` + `<prefix>_amount_N` (major units). Empty rows skipped.
 */
export function parseAmountRows(i: Input, prefix: string, currency: string, maxRows = 10): AmountRow[] {
  const raw = i[prefix];
  if (raw !== undefined && raw !== null && raw !== "") {
    const arr = typeof raw === "string" ? safeJson(raw, prefix) : raw;
    if (!Array.isArray(arr)) throw new RowError(`${prefix} must be a list`);
    return arr.map((r, k) => {
      const o = (r ?? {}) as Record<string, unknown>;
      const label = String(o.label ?? "").trim();
      const amount = Number(o.amount);
      if (!label) throw new RowError(`Line ${k + 1} needs a name`);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new RowError(`${label}: amount must be whole cents, not negative`);
      return { label: label.slice(0, 80), amount };
    });
  }
  const rows: AmountRow[] = [];
  for (let k = 0; k < maxRows; k++) {
    const label = String(i[`${prefix}_label_${k}`] ?? "").trim();
    const value = String(i[`${prefix}_amount_${k}`] ?? "").trim();
    if (!label && !value) continue;
    if (!label) throw new RowError(`Give the line with ${value} a name`);
    rows.push({ label: label.slice(0, 80), amount: value ? parseAmount(value, currency, label) : 0 });
  }
  return rows;
}

function safeJson(s: string, k: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    throw new RowError(`${k} is not valid JSON`);
  }
}

export interface MemberLite {
  id: string;
  kind: "user" | "agent";
  roleId: string;
}

/**
 * Who can approve a person's time off / timesheet: workspace owners and admins (users; they hold the approve
 * permissions by default) plus the person's manager. Agents may approve through the API when permitted, but are
 * not counted, so an owner alone in a workspace can still approve their own request (domain canApprove).
 */
export function approverIds(members: readonly MemberLite[], managerPrincipalId: string | null): string[] {
  const ids = new Set(members.filter((m) => m.kind === "user" && (m.roleId === "owner" || m.roleId === "admin")).map((m) => m.id));
  if (managerPrincipalId) ids.add(managerPrincipalId);
  return [...ids];
}

/** Days a time-off request / timesheet waits on the person's manager before every approver is asked too. */
export const APPROVAL_FALLBACK_DAYS = 3;

/**
 * Who is ASKED to decide (notifications, Home, overview count): the person's manager when that manager is a user in the
 * workspace; otherwise the owners/admins. (Who MAY decide is wider: approverIds.)
 */
export function askedApprovers(members: readonly MemberLite[], managerPrincipalId: string | null): string[] {
  if (managerPrincipalId && members.some((m) => m.id === managerPrincipalId && m.kind === "user")) return [managerPrincipalId];
  return approverIds(members, null);
}

/** Timesheet week param: any day -> its Monday; invalid -> week of `fallback`. */
export function weekParam(v: string | undefined, fallback: IsoDay): IsoDay {
  const d = v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : fallback;
  return startOfWeek(d, 1);
}

/** Days a request covers inside [from, to] (calendar days, for "who is off" listings). */
export function daysWithin(reqStart: IsoDay, reqEnd: IsoDay, from: IsoDay, to: IsoDay): IsoDay[] {
  const s = reqStart > from ? reqStart : from;
  const e = reqEnd < to ? reqEnd : to;
  return s <= e ? eachDay(s, e) : [];
}
