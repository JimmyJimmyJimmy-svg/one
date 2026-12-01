/**
 * Deterministic detectors that the AI-gated nightly scan (erp.ai.anomalies) runs before asking the model to
 * explain/prioritise. Kept pure so the scan's findings are reproducible and testable.
 */
import type { Minor } from "./money.ts";
import { diffDays, type IsoDay } from "./dates.ts";

export interface ExpenseLite {
  id: string;
  partyId: string | null;
  date: IsoDay;
  total: Minor;
  reference?: string | null;
}

export interface Finding {
  kind: "duplicate_bill" | "unusual_amount" | "missing_recurring";
  recordIds: string[];
  severity: "low" | "medium" | "high";
  detail: string;
}

/** Same supplier + same total within `windowDays`, or same supplier + same reference. */
export function duplicateBills(xs: readonly ExpenseLite[], windowDays = 7): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  const sorted = [...xs].sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i]!, b = sorted[j]!;
      if (!a.partyId || a.partyId !== b.partyId) continue;
      const sameRef = !!a.reference && a.reference === b.reference;
      const near = a.total === b.total && Math.abs(diffDays(b.date, a.date)) <= windowDays;
      if (!sameRef && !near) continue;
      const k = [a.id, b.id].sort().join("|");
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ kind: "duplicate_bill", recordIds: [a.id, b.id], severity: sameRef ? "high" : "medium", detail: sameRef ? "Same supplier and reference" : `Same supplier and amount ${Math.abs(diffDays(b.date, a.date))} days apart` });
    }
  }
  return out;
}

/** Amount far above this supplier's history (median absolute deviation; needs >= 5 past bills). */
export function unusualAmounts(history: readonly ExpenseLite[], candidates: readonly ExpenseLite[], k = 5): Finding[] {
  const bySupplier = new Map<string, number[]>();
  for (const h of history) if (h.partyId) bySupplier.set(h.partyId, [...(bySupplier.get(h.partyId) ?? []), h.total]);
  const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
  const out: Finding[] = [];
  for (const c of candidates) {
    const past = c.partyId ? bySupplier.get(c.partyId) : undefined;
    if (!past || past.length < 5) continue;
    const med = median(past);
    const mad = median(past.map((x) => Math.abs(x - med))) || Math.max(1, med * 0.05);
    if (c.total > med + k * mad) out.push({ kind: "unusual_amount", recordIds: [c.id], severity: c.total > 3 * med ? "high" : "medium", detail: `About ${(c.total / med).toFixed(1)}x the usual amount for this supplier` });
  }
  return out;
}

/** A supplier billed monthly (>= 3 consecutive months) has nothing this month by `today` + grace. */
export function missingRecurring(history: readonly ExpenseLite[], today: IsoDay, graceDays = 10): Finding[] {
  const months = new Map<string, Set<string>>();
  for (const h of history) if (h.partyId) {
    const s = months.get(h.partyId) ?? new Set<string>();
    s.add(h.date.slice(0, 7));
    months.set(h.partyId, s);
  }
  const ym = (d: Date) => d.toISOString().slice(0, 7);
  const t = new Date(today + "T00:00:00Z");
  const cur = ym(t);
  const prev = (n: number) => ym(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - n, 1)));
  const out: Finding[] = [];
  if (t.getUTCDate() <= graceDays) return out;
  for (const [party, set] of months) {
    if (set.has(cur)) continue;
    if ([1, 2, 3].every((n) => set.has(prev(n)))) out.push({ kind: "missing_recurring", recordIds: [party], severity: "low", detail: "Usually billed monthly; nothing yet this month" });
  }
  return out;
}
