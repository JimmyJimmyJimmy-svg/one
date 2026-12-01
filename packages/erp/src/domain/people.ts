/**
 * People: time-off balances and requests, weekly timesheets, payroll gross/net. Records only; no tax tables
 * or filing (those are per-jurisdiction packs, deferred).
 */
import { MoneyError, multiplyQty, mulDivRound, sum, type Minor } from "./money.ts";
import { addDays, businessDays, compareDay, daysInMonth, diffDays, eachDay, isIsoDay, makeDay, startOfWeek, type IsoDay } from "./dates.ts";

const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- time off

export interface TimeOffPolicy {
  id: string;
  name: string;
  daysPerYear: number;
  /** max unused days carried into the next year; null = unlimited */
  carryOverMax: number | null;
  allowNegative?: boolean;
}

/**
 * Days accrued in `year` up to `asOf`, monthly accrual of daysPerYear/12. A month counts when the person
 * started on or before its 15th and was still employed at its last day (as of `asOf`); a leaver's final month
 * counts if they left on or after its 15th.
 */
export function accruedDays(policy: TimeOffPolicy, year: number, startDate: IsoDay, asOf: IsoDay, endDate?: IsoDay | null): number {
  const effective = endDate && endDate < asOf ? endDate : asOf;
  let months = 0;
  for (let m = 1; m <= 12; m++) {
    const mid = makeDay(year, m, 15);
    const last = makeDay(year, m, daysInMonth(year, m));
    if (startDate > mid) continue;
    const covered = effective >= last;
    const leaverMonth = !!endDate && endDate === effective && endDate >= mid && endDate <= last;
    if (covered || leaverMonth) months++;
  }
  return round2((policy.daysPerYear * months) / 12);
}

export interface Balance {
  carriedOver: number;
  accrued: number;
  used: number;
  pending: number;
  available: number;
}

export function balance(policy: TimeOffPolicy, prevYearRemaining: number, accrued: number, used: number, pending: number): Balance {
  const carriedOver = round2(Math.max(0, policy.carryOverMax === null ? prevYearRemaining : Math.min(prevYearRemaining, policy.carryOverMax)));
  const available = round2(carriedOver + accrued - used - pending);
  return { carriedOver, accrued, used, pending, available };
}

export interface ExistingRequest {
  id: string;
  startDate: IsoDay;
  endDate: IsoDay;
  status: "pending" | "approved" | "rejected" | "cancelled";
}

export interface TimeOffRequestInput {
  startDate: IsoDay;
  endDate: IsoDay;
  halfDayStart?: boolean;
  halfDayEnd?: boolean;
  holidays?: readonly IsoDay[];
}

/** Working days requested, half days counted as 0.5. */
export function requestedDays(r: TimeOffRequestInput): number {
  let d = businessDays(r.startDate, r.endDate, r.holidays ?? []);
  const isWork = (day: IsoDay) => businessDays(day, day, r.holidays ?? []) === 1;
  if (r.halfDayStart && isWork(r.startDate)) d -= 0.5;
  if (r.halfDayEnd && r.endDate !== r.startDate && isWork(r.endDate)) d -= 0.5;
  return Math.max(0, d);
}

export function validateTimeOff(r: TimeOffRequestInput, policy: TimeOffPolicy, available: number, existing: readonly ExistingRequest[]): string[] {
  const errs: string[] = [];
  if (!isIsoDay(r.startDate) || !isIsoDay(r.endDate)) return ["Pick valid dates"];
  if (compareDay(r.endDate, r.startDate) < 0) errs.push("End date is before the start date");
  const days = requestedDays(r);
  if (days === 0) errs.push("Those dates have no working days");
  const clash = existing.find((e) => (e.status === "pending" || e.status === "approved") && e.startDate <= r.endDate && r.startDate <= e.endDate);
  if (clash) errs.push(`Overlaps another request (${clash.startDate} to ${clash.endDate})`);
  if (!policy.allowNegative && days > available) errs.push(`Only ${available} day${available === 1 ? "" : "s"} available`);
  return errs;
}

// ---------------------------------------------------------------- timesheets

export interface TimesheetEntry {
  id: string;
  date: IsoDay;
  hours: number;
  billable: boolean;
  partyId?: string | null;
  description?: string;
  invoicedLineId?: string | null;
}

export function validateTimesheet(weekStart: IsoDay, entries: readonly TimesheetEntry[], weekStartsOn = 1): string[] {
  const errs: string[] = [];
  if (startOfWeek(weekStart, weekStartsOn) !== weekStart) errs.push("Week must start on the first day of the week");
  const days = new Set(eachDay(weekStart, addDays(weekStart, 6)));
  const perDay = new Map<IsoDay, number>();
  for (const e of entries) {
    if (!days.has(e.date)) errs.push(`${e.date} is outside this week`);
    if (!Number.isFinite(e.hours) || e.hours <= 0) errs.push(`Hours on ${e.date} must be more than zero`);
    if (Math.abs(Math.round(e.hours * 100) - e.hours * 100) > 1e-6) errs.push(`Use at most two decimals for hours on ${e.date}`);
    if (e.billable && !e.partyId) errs.push(`Billable time on ${e.date} needs a customer`);
    perDay.set(e.date, (perDay.get(e.date) ?? 0) + e.hours);
  }
  for (const [d, h] of perDay) if (h > 24) errs.push(`More than 24 hours on ${d}`);
  return [...new Set(errs)];
}

export function timesheetTotals(entries: readonly TimesheetEntry[]): { total: number; billable: number; unbilled: number } {
  const total = round2(entries.reduce((a, e) => a + e.hours, 0));
  const billable = round2(entries.filter((e) => e.billable).reduce((a, e) => a + e.hours, 0));
  const unbilled = round2(entries.filter((e) => e.billable && !e.invoicedLineId).reduce((a, e) => a + e.hours, 0));
  return { total, billable, unbilled };
}

export interface BillableLine {
  partyId: string;
  description: string;
  quantity: number; // hours
  unitPrice: Minor; // hourly rate
  entryIds: string[];
}

/** Approved, billable, not-yet-invoiced hours -> invoice lines, one per customer + description. */
export function billableLines(entries: readonly (TimesheetEntry & { personName: string })[], rateFor: (e: TimesheetEntry) => Minor): BillableLine[] {
  const m = new Map<string, BillableLine>();
  for (const e of entries) {
    if (!e.billable || e.invoicedLineId || !e.partyId) continue;
    const description = e.description?.trim() || `Time: ${e.personName}`;
    const rate = rateFor(e);
    const k = `${e.partyId}|${description}|${rate}`;
    const l = m.get(k) ?? { partyId: e.partyId, description, quantity: 0, unitPrice: rate, entryIds: [] };
    l.quantity = round2(l.quantity + e.hours);
    l.entryIds.push(e.id);
    m.set(k, l);
  }
  return [...m.values()];
}

// ---------------------------------------------------------------- payroll

export type PayFrequency = "weekly" | "biweekly" | "semimonthly" | "monthly";
export const PERIODS_PER_YEAR: Readonly<Record<PayFrequency, number>> = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12 };

export interface PayProfile {
  payType: "salary" | "hourly" | "none";
  /** salary: annual amount; hourly: per hour (minor units) */
  payRate: Minor;
  /** standing deductions/costs: fixed amount or percent of gross (bps) */
  deductions?: readonly { label: string; fixed?: Minor; bps?: number }[];
  employerCosts?: readonly { label: string; fixed?: Minor; bps?: number }[];
}

export interface PayslipDraft {
  gross: Minor;
  hours: number | null;
  deductions: { label: string; amount: Minor }[];
  employerCosts: { label: string; amount: Minor }[];
  net: Minor;
}

function lineAmountOf(gross: Minor, d: { fixed?: Minor; bps?: number }): Minor {
  return (d.fixed ?? 0) + (d.bps ? mulDivRound(gross, d.bps, 10_000) : 0);
}

/**
 * Prefill a payslip. Salary: annual / periods per year. Hourly: approved hours x rate. Partial periods
 * (joiner/leaver) prorate salary by calendar days employed within the period.
 */
export function draftPayslip(p: PayProfile, frequency: PayFrequency, approvedHours: number, period?: { start: IsoDay; end: IsoDay; employedFrom?: IsoDay; employedTo?: IsoDay | null }): PayslipDraft {
  let gross = 0;
  let hours: number | null = null;
  if (p.payType === "salary") {
    gross = mulDivRound(p.payRate, 1, PERIODS_PER_YEAR[frequency]);
    if (period) {
      const from = period.employedFrom && period.employedFrom > period.start ? period.employedFrom : period.start;
      const to = period.employedTo && period.employedTo < period.end ? period.employedTo : period.end;
      const total = diffDays(period.end, period.start) + 1;
      const worked = Math.max(0, diffDays(to, from) + 1);
      if (worked < total) gross = mulDivRound(gross, worked, total);
    }
  } else if (p.payType === "hourly") {
    hours = approvedHours;
    gross = multiplyQty(p.payRate, approvedHours);
  }
  const deductions = (p.deductions ?? []).map((d) => ({ label: d.label, amount: lineAmountOf(gross, d) }));
  const employerCosts = (p.employerCosts ?? []).map((d) => ({ label: d.label, amount: lineAmountOf(gross, d) }));
  return finalizePayslip({ gross, hours, deductions, employerCosts, net: 0 });
}

/** Recompute net after the user edits lines; blocks negative pay and negative lines. */
export function finalizePayslip(s: PayslipDraft): PayslipDraft {
  if (!Number.isSafeInteger(s.gross) || s.gross < 0) throw new MoneyError("Gross pay can't be negative");
  for (const d of [...s.deductions, ...s.employerCosts]) if (!Number.isSafeInteger(d.amount) || d.amount < 0) throw new MoneyError(`${d.label} can't be negative`);
  const net = s.gross - sum(s.deductions.map((d) => d.amount));
  if (net < 0) throw new MoneyError("Deductions are more than gross pay");
  return { ...s, net };
}

export function payrollTotals(slips: readonly PayslipDraft[]): { gross: Minor; deductions: Minor; employerCosts: Minor; net: Minor; cost: Minor } {
  const gross = sum(slips.map((s) => s.gross));
  const deductions = sum(slips.flatMap((s) => s.deductions.map((d) => d.amount)));
  const employerCosts = sum(slips.flatMap((s) => s.employerCosts.map((d) => d.amount)));
  return { gross, deductions, employerCosts, net: gross - deductions, cost: gross + employerCosts };
}
