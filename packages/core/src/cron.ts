/**
 * 5-field cron in UTC: minute hour day-of-month month day-of-week. Supports *, lists, ranges, steps, 0 or 7 for
 * Sunday, and month/day names (jan-dec, sun-sat). Standard (Vixie) semantics: when both day-of-month and
 * day-of-week are restricted, a day matches if EITHER matches.
 */
const NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function parseField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  const num = (s: string) => (s.toLowerCase() in NAMES ? NAMES[s.toLowerCase()]! : /^\d+$/.test(s) ? Number(s) : NaN);
  for (const part of field.split(",")) {
    const [range, stepS] = part.split("/");
    const step = stepS === undefined ? 1 : Number(stepS);
    if (!Number.isInteger(step) || step < 1 || !range) return null;
    let lo: number, hi: number;
    if (range === "*") [lo, hi] = [min, max];
    else if (range.includes("-")) {
      const [a, b] = range.split("-");
      [lo, hi] = [num(a!), num(b!)];
    } else {
      lo = num(range);
      hi = stepS === undefined ? lo : max;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

interface Parsed { m: Set<number>; h: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean }
const cache = new Map<string, Parsed | null>();

function parse(expr: string): Parsed | null {
  if (cache.has(expr)) return cache.get(expr)!;
  const f = expr.trim().split(/\s+/);
  let p: Parsed | null = null;
  if (f.length === 5) {
    const [m, h, dom, mon, dowRaw] = [parseField(f[0]!, 0, 59), parseField(f[1]!, 0, 23), parseField(f[2]!, 1, 31), parseField(f[3]!, 1, 12), parseField(f[4]!, 0, 7)];
    if (m && h && dom && mon && dowRaw) {
      const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
      p = { m, h, dom, mon, dow, domStar: f[2] === "*", dowStar: f[4] === "*" };
    }
  }
  cache.set(expr, p);
  return p;
}

export function cronMatches(expr: string, d: Date): boolean {
  const p = parse(expr);
  if (!p) return false;
  if (!p.m.has(d.getUTCMinutes()) || !p.h.has(d.getUTCHours()) || !p.mon.has(d.getUTCMonth() + 1)) return false;
  const domOk = p.dom.has(d.getUTCDate());
  const dowOk = p.dow.has(d.getUTCDay());
  if (p.domStar && p.dowStar) return true;
  if (p.domStar) return dowOk;
  if (p.dowStar) return domOk;
  return domOk || dowOk;
}

/** Most recent matching minute at or before `now`, searching back up to 8 days. null for invalid expressions. */
export function lastSlot(expr: string, now: Date): Date | null {
  if (!parse(expr)) return null;
  const t = new Date(now);
  t.setUTCSeconds(0, 0);
  for (let i = 0; i < 8 * 24 * 60; i++) {
    if (cronMatches(expr, t)) return t;
    t.setUTCMinutes(t.getUTCMinutes() - 1);
  }
  return null;
}
