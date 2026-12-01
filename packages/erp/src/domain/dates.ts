/** Calendar dates as ISO strings "YYYY-MM-DD", computed in UTC so no timezone drift. */

export type IsoDay = string;

export function isIsoDay(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  return d.getUTCFullYear() === +m[1]! && d.getUTCMonth() === +m[2]! - 1 && d.getUTCDate() === +m[3]!;
}

export function toUtc(day: IsoDay): Date {
  if (!isIsoDay(day)) throw new RangeError(`Invalid date: ${day}`);
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
}

export function fromUtc(d: Date): IsoDay {
  return d.toISOString().slice(0, 10);
}

export function makeDay(y: number, m: number, d: number): IsoDay {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function addDays(day: IsoDay, n: number): IsoDay {
  const d = toUtc(day);
  d.setUTCDate(d.getUTCDate() + n);
  return fromUtc(d);
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Add months keeping `anchorDay` (defaults to the day of `day`), clamped to month end: Jan 31 + 1 = Feb 28/29. */
export function addMonths(day: IsoDay, n: number, anchorDay?: number): IsoDay {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  toUtc(day);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return makeDay(ny, nm, Math.min(anchorDay ?? d, daysInMonth(ny, nm)));
}

export function diffDays(a: IsoDay, b: IsoDay): number {
  return Math.round((toUtc(a).getTime() - toUtc(b).getTime()) / 86_400_000);
}

export function compareDay(a: IsoDay, b: IsoDay): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 0 = Sunday .. 6 = Saturday */
export function weekday(day: IsoDay): number {
  return toUtc(day).getUTCDay();
}

/** Monday (default) of the week containing day. weekStartsOn: 0 = Sunday, 1 = Monday. */
export function startOfWeek(day: IsoDay, weekStartsOn = 1): IsoDay {
  const wd = weekday(day);
  return addDays(day, -((wd - weekStartsOn + 7) % 7));
}

export function eachDay(start: IsoDay, end: IsoDay): IsoDay[] {
  const out: IsoDay[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Working days in [start, end] inclusive, excluding weekend days and the given holidays. */
export function businessDays(start: IsoDay, end: IsoDay, holidays: readonly IsoDay[] = [], weekend: readonly number[] = [0, 6]): number {
  if (end < start) return 0;
  const h = new Set(holidays);
  return eachDay(start, end).filter((d) => !weekend.includes(weekday(d)) && !h.has(d)).length;
}

/** First day of the fiscal year containing `day`, given the start month (1..12). */
export function fiscalYearStart(day: IsoDay, startMonth: number): IsoDay {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) throw new RangeError("fiscal start month 1..12");
  const [y, m] = day.split("-").map(Number) as [number, number];
  return makeDay(m >= startMonth ? y : y - 1, startMonth, 1);
}
