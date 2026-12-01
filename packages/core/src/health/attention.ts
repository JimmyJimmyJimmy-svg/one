/**
 * Home "Needs your attention" ranking (contract 1.3.0 ATTENTION_RANKING v1). Pure: no I/O, unit-tested in
 * test/health.test.ts. Tiers, first match wins; tie-break inside a tier:
 *   1 meeting starting within 60 min (or started <= 15 min ago)        -> soonest start
 *   2 overdue (dueAt passed; dueIsDate: the day ended)                 -> most overdue, then larger amount
 *   3 waiting on you >= 4 h (waitingSince)                             -> longest waiting
 *   4 due today, meeting later today, waiting < 4 h                     -> soonest due / longest waiting
 *   5 no time pressure (deal with no next step, approvals without date) -> larger amount, then oldest
 * Top N = best ranked, at most 2 of one kind while another kind is still available.
 */
import type { AttentionItem } from "@one/contract";

export type RankedAttention = AttentionItem & { module: string; tier: 1 | 2 | 3 | 4 | 5; key: number };

const H = 3_600_000;

/** End of the calendar day of `iso` (a date-only value) in time zone `tz`, as epoch ms. */
export function endOfDay(isoDate: string, tz: string): number {
  const day = isoDate.slice(0, 10);
  // Offset of tz at that day's noon (good enough: DST shifts move the end of day by at most an hour).
  const noon = new Date(`${day}T12:00:00Z`);
  const local = new Date(noon.toLocaleString("en-US", { timeZone: tz }));
  const offset = local.getTime() - new Date(noon.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  return new Date(`${day}T23:59:59.999Z`).getTime() - offset;
}

function startOfToday(now: number, tz: string): number {
  const d = new Date(now).toLocaleDateString("en-CA", { timeZone: tz }); // YYYY-MM-DD
  return endOfDay(d, tz) - 24 * H + 1;
}

export function classify(item: AttentionItem, now: number, tz: string): { tier: RankedAttention["tier"]; key: number } {
  const due = item.dueAt ? (item.dueIsDate ? endOfDay(item.dueAt, tz) : Date.parse(item.dueAt)) : null;
  const waiting = item.waitingSince ? now - Date.parse(item.waitingSince) : null;
  const amount = item.amountCents ?? 0;
  const todayEnd = startOfToday(now, tz) + 24 * H - 1;
  if (item.kind === "meeting" && due !== null) {
    if (due - now <= H && now - due <= 0.25 * H) return { tier: 1, key: due };
    if (due > now && due <= todayEnd) return { tier: 4, key: due };
    // Later meetings (crm sends the next 24 h) lead tier 5, ahead of open deals, in start order.
    if (due > now) return { tier: 5, key: -1e15 + (due - now) };
    return { tier: 5, key: Number.MAX_SAFE_INTEGER }; // meeting long over: lowest
  }
  if (due !== null && due < now) return { tier: 2, key: -(now - due) * 1e3 - amount / 1e6 };
  if (waiting !== null && waiting >= 4 * H) return { tier: 3, key: -waiting };
  if (due !== null && due <= todayEnd) return { tier: 4, key: due };
  if (waiting !== null) return { tier: 4, key: now - waiting };
  return { tier: 5, key: -amount * 1e3 + (due ?? now) / 1e9 };
}

export function rankAttention(byModule: { module: string; items: AttentionItem[] }[], now: number, tz: string, n = 3): RankedAttention[] {
  const all: RankedAttention[] = byModule.flatMap(({ module, items }) => items.map((i) => ({ ...i, module, ...classify(i, now, tz) })));
  all.sort((a, b) => a.tier - b.tier || a.key - b.key || a.module.localeCompare(b.module) || a.id.localeCompare(b.id));
  const out: RankedAttention[] = [];
  const perKind = new Map<string, number>();
  const rest: RankedAttention[] = [];
  for (const it of all) {
    if (out.length >= n) break;
    if ((perKind.get(it.kind) ?? 0) >= 2) { rest.push(it); continue; }
    out.push(it);
    perKind.set(it.kind, (perKind.get(it.kind) ?? 0) + 1);
  }
  // Only one kind available: fill up with it.
  for (const it of rest) if (out.length < n) out.push(it);
  return out.sort((a, b) => a.tier - b.tier || a.key - b.key);
}

/** "Overdue 2 days" / "Due today 3:00 PM" / "Starts in 25 min" / "Waiting 5 h" — core renders time, apps the rest. */
export function attentionWhen(item: AttentionItem, now: number, tz: string): string | null {
  const due = item.dueAt ? (item.dueIsDate ? endOfDay(item.dueAt, tz) : Date.parse(item.dueAt)) : null;
  const span = (ms: number) => {
    const m = Math.round(ms / 60_000);
    if (m < 60) return `${Math.max(1, m)} min`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} h`;
    const d = Math.round(h / 24);
    return `${d} day${d === 1 ? "" : "s"}`;
  };
  if (item.kind === "meeting" && due !== null) return due > now ? `Starts in ${span(due - now)}` : `Started ${span(now - due)} ago`;
  if (due !== null && due < now) return item.dueIsDate && now - due < 24 * H ? "Due yesterday" : `Overdue ${span(now - due)}`;
  if (due !== null && due <= startOfToday(now, tz) + 24 * H - 1)
    return item.dueIsDate ? "Due today" : `Due today ${new Date(due).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" })}`;
  if (item.waitingSince) return `Waiting ${span(now - Date.parse(item.waitingSince))}`;
  if (due !== null) return `Due ${new Date(due).toLocaleDateString("en-US", { timeZone: tz, month: "short", day: "numeric" })}`;
  return null;
}
