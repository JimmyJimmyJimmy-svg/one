/**
 * Pure helpers for the inventory + purchase order screens (unit-tested in ./test/helpers.test.ts).
 * No database, no React: safe to import from pages, ops and node:test.
 */
import { qtyToScaled, scaledToQty } from "../../domain/inventory.ts";
import { computeLineTax, type TaxRate } from "../../domain/tax.ts";
import { computeTotals, type DocLineInput } from "../../domain/documents.ts";
import { convert, type Minor } from "../../domain/money.ts";

/** At or below the reorder point (only for items with a reorder point). */
export function isLow(onHand: number, reorderPoint: number | null | undefined): boolean {
  if (reorderPoint === null || reorderPoint === undefined) return false;
  return qtyToScaled(onHand) <= qtyToScaled(reorderPoint);
}

/**
 * Suggested quantity to reorder: bring stock back up to twice the reorder point (a simple min/max rule),
 * rounded up to whole units, at least 1.
 */
export function reorderQty(onHand: number, reorderPoint: number | null | undefined): number {
  const rp = reorderPoint ?? 0;
  const target = Math.max(rp * 2, rp + 1);
  return Math.max(1, Math.ceil(target - onHand));
}

/** The supplier most items were last bought from (ties: first seen). null when none. */
export function pickSupplier(lastSupplierIds: readonly (string | null | undefined)[]): string | null {
  const counts = new Map<string, number>();
  for (const s of lastSupplierIds) if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
  let best: string | null = null;
  let bestN = 0;
  for (const [s, c] of counts) if (c > bestN) [best, bestN] = [s, c];
  return best;
}

export class ReceiptInputError extends Error {}

/**
 * Quantities to receive per PO line. Accepts, in order of preference:
 *   - `lines: [{ lineId, quantity }]` (agents)
 *   - `receipt: { <lineId>: qty }` (agents)
 *   - form fields `qty_<lineId>` (UI)
 * Blank = 0. Lines with 0 are dropped. Throws ReceiptInputError on a bad number.
 */
export function parseReceipt(input: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  const put = (lineId: string, raw: unknown) => {
    if (raw === undefined || raw === null || raw === "") return;
    const q = Number(String(raw).trim().replace(/,/g, ""));
    if (!Number.isFinite(q) || q < 0) throw new ReceiptInputError("Enter a quantity of zero or more on each line");
    if (q > 0) out[lineId] = scaledToQty(qtyToScaled(q) + qtyToScaled(out[lineId] ?? 0));
  };
  let lines = input.lines;
  if (typeof lines === "string" && lines.trim().startsWith("[")) {
    try {
      lines = JSON.parse(lines);
    } catch {
      throw new ReceiptInputError("lines is not valid JSON");
    }
  }
  if (Array.isArray(lines)) {
    for (const l of lines) {
      const o = (l ?? {}) as Record<string, unknown>;
      const id = String(o.lineId ?? o.id ?? "");
      if (!id) throw new ReceiptInputError("Each line needs a lineId");
      put(id, o.quantity ?? o.qty);
    }
  } else if (input.receipt && typeof input.receipt === "object") {
    for (const [id, q] of Object.entries(input.receipt as Record<string, unknown>)) put(id, q);
  } else {
    for (const [k, v] of Object.entries(input)) if (k.startsWith("qty_")) put(k.slice(4), v);
  }
  return out;
}

/** Quantity received but not yet on a bill (never negative). */
export function unbilledQty(received: number, billed: number): number {
  return Math.max(0, scaledToQty(qtyToScaled(received) - qtyToScaled(billed)));
}

/** Quantity still to receive on a line (never negative). */
export function remainingQty(ordered: number, received: number): number {
  return Math.max(0, scaledToQty(qtyToScaled(ordered) - qtyToScaled(received)));
}

/**
 * Cost per unit to put into stock for a PO line: the unit price without tax (tax on purchases is reclaimed,
 * not part of stock cost), converted to the base currency at `rate` (1 doc unit = rate base units).
 */
export function receiptUnitCost(unitPrice: Minor, rate: TaxRate | null | undefined, pricesIncludeTax: boolean, fxRate: number | string, currency: string, baseCurrency: string): Minor {
  const net = computeLineTax(unitPrice, rate, pricesIncludeTax).net;
  return currency === baseCurrency ? net : convert(net, fxRate, currency, baseCurrency);
}

/**
 * Purchase orders store their total but not the "prices include tax" choice (schema request filed). Recover it:
 * inclusive only when the stored total matches the inclusive computation and not the exclusive one.
 */
export function inferInclusive(lines: readonly DocLineInput[], rates: ReadonlyMap<string, TaxRate>, storedTotal: Minor): boolean {
  if (!lines.some((l) => l.taxRateId)) return false;
  try {
    const exclusive = computeTotals(lines, rates, false).total;
    const inclusive = computeTotals(lines, rates, true).total;
    return inclusive === storedTotal && exclusive !== storedTotal;
  } catch {
    return false;
  }
}

/** SKU: trimmed, inner whitespace collapsed to "-". Empty stays empty (caller requires it). */
export function cleanSku(s: string): string {
  return s.trim().replace(/\s+/g, "-").slice(0, 60);
}

/** Quantity from a form/JSON value: finite, >= 0 (or > 0 when positive), at most 4 decimals. */
export function parseQty(raw: unknown, opts: { positive?: boolean } = {}): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const q = Number(String(raw).trim().replace(/,/g, ""));
  if (!Number.isFinite(q) || q < 0 || (opts.positive && q === 0)) return NaN;
  if (Math.abs(q * 10_000 - Math.round(q * 10_000)) > 1e-6) return NaN;
  return q;
}

export const MOVEMENT_LABEL: Record<string, string> = {
  opening: "Opening stock",
  receipt: "Received",
  sale: "Sold",
  return: "Returned",
  adjustment: "Count adjustment",
  transfer_in: "Moved in",
  transfer_out: "Moved out",
};

export type ItemTab = "" | "low" | "services" | "archived";

export function itemTab(v: string | undefined): ItemTab {
  return v === "low" || v === "services" || v === "archived" ? v : "";
}

export interface PoLineKey {
  id: string;
  itemId: string | null;
  description: string;
  quantity: number;
}
export interface BillLineKey {
  itemId: string | null;
  description: string;
  quantity: number;
}

/**
 * Billed quantity per PO line, recomputed from the lines of every non-void bill of the order (never a stored
 * counter). Same matching as the purchases area's recompute: item lines match by item, item-less lines by
 * description (case-insensitive); bill quantities are consumed in PO line order, capped at the ordered quantity.
 * Extra bill lines (rounding, other charges) match nothing and are ignored.
 */
export function billedByLine(poLines: readonly PoLineKey[], billLines: readonly BillLineKey[]): Record<string, number> {
  const pool = billLines.map((b) => ({ item: b.itemId ?? null, desc: b.description.trim().toLowerCase(), q: qtyToScaled(b.quantity) }));
  const out: Record<string, number> = {};
  for (const pl of poLines) {
    const desc = pl.description.trim().toLowerCase();
    let want = qtyToScaled(pl.quantity);
    let got = 0;
    for (const b of pool) {
      if (want <= 0) break;
      if (b.q <= 0 || (pl.itemId ? b.item !== pl.itemId : b.item !== null || b.desc !== desc)) continue;
      const take = Math.min(b.q, want);
      b.q -= take;
      want -= take;
      got += take;
    }
    out[pl.id] = scaledToQty(got);
  }
  return out;
}
