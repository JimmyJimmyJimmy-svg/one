/** Content calendar: month/week grids in a workspace time zone, and item moves. Bad input never throws. */

export type Channel = "email" | "web" | "social" | "ads" | "other";
export type CalendarStatus = "planned" | "ready" | "done" | "skipped";

export interface CalendarItem {
  id: string;
  title: string;
  channel: Channel;
  scheduledAt: string;
  status: CalendarStatus;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const isYmd = (s: string) => YMD.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** Local calendar date (YYYY-MM-DD) of an instant in an IANA time zone; null for a bad instant or zone. */
export function localDate(iso: string, timeZone: string): string | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(t));
  } catch {
    return null;
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Day keys for a month view: whole weeks (Monday first) covering the month. */
export function monthGrid(year: number, month1: number): string[] {
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12 || year < 1970 || year > 9999) return [];
  const first = `${year}-${String(month1).padStart(2, "0")}-01`;
  const dow = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7; // 0 = Monday
  const start = addDays(first, -dow);
  const daysInMonth = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const cells = Math.ceil((dow + daysInMonth) / 7) * 7;
  return Array.from({ length: cells }, (_, i) => addDays(start, i));
}

/** Seven day keys of the week (Monday first) containing a date. */
export function weekGrid(ymd: string): string[] {
  if (!isYmd(ymd)) return [];
  const dow = (new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7;
  const start = addDays(ymd, -dow);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/** Group items by local day, sorted by time within a day. Items with an unreadable time are left out. */
export function groupByDay<T extends Pick<CalendarItem, "scheduledAt">>(items: T[], timeZone: string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of [...items].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))) {
    const k = localDate(it.scheduledAt, timeZone);
    if (!k) continue;
    const list = out.get(k);
    if (list) list.push(it);
    else out.set(k, [it]);
  }
  return out;
}

/**
 * Move an item to another day (drag-and-drop) keeping its time of day. Done/skipped items, and moves with a
 * bad date or zone, return the item unchanged. Across a DST change the wall time shifts by an hour
 * (acceptable for a planning calendar).
 */
export function moveToDay(item: CalendarItem, targetYmd: string, timeZone: string): CalendarItem {
  if (item.status === "done" || item.status === "skipped" || !isYmd(targetYmd)) return item;
  const from = localDate(item.scheduledAt, timeZone);
  if (!from) return item;
  const days = Math.round((Date.parse(`${targetYmd}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
  if (days === 0) return item;
  return { ...item, scheduledAt: new Date(Date.parse(item.scheduledAt) + days * 86_400_000).toISOString() };
}
