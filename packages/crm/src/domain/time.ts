/** IANA time-zone helpers on top of Intl (no dependencies). DST-correct. */

export interface ZonedParts {
  year: number; month: number; day: number; hour: number; minute: number; second: number;
  isoWeekday: number; // 1 = Monday … 7 = Sunday
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try { fmt(tz); return true; } catch { return false; }
}

const WD: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function zonedParts(instant: Date, tz: string): ZonedParts {
  const p: Record<string, string> = {};
  for (const part of fmt(tz).formatToParts(instant)) p[part.type] = part.value;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second),
    isoWeekday: WD[p.weekday as string] ?? 0,
  };
}

/** Offset (ms) of `tz` from UTC at `instant`: local wall clock − UTC. */
export function tzOffsetMs(instant: Date, tz: string): number {
  const z = zonedParts(instant, tz);
  const asUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * Instant of a local wall-clock time in `tz`. Ambiguous (fall back) → earlier occurrence.
 * Non-existent (spring-forward gap) → shifted forward by the gap (e.g. 02:30 → 03:30).
 */
export function zonedToInstant(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const o1 = tzOffsetMs(new Date(guess), tz);
  const o2 = tzOffsetMs(new Date(guess - o1), tz);
  const cands = [...new Set([guess - o1, guess - o2])].sort((a, b) => a - b);
  for (const t of cands) {
    const z = zonedParts(new Date(t), tz);
    if (z.year === year && z.month === month && z.day === day && z.hour === hour && z.minute === minute) return new Date(t);
  }
  return new Date(cands[cands.length - 1] as number);
}

/** Calendar date `n` days after (y,m,d) — pure calendar math, no tz. */
export function addDays(year: number, month: number, day: number, n: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function parseHHMM(s: string): { hour: number; minute: number } | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

/** Local calendar day key (YYYY-MM-DD) of an instant in tz — used for daily caps. */
export function localDayKey(instant: Date, tz: string): string {
  const z = zonedParts(instant, tz);
  return `${z.year}-${String(z.month).padStart(2, "0")}-${String(z.day).padStart(2, "0")}`;
}
