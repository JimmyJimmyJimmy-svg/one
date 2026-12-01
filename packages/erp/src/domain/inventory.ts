/**
 * Stock: quantities per location, value per item (weighted average cost across locations).
 * Value is carried as an integer total (minor units) so average cost never drifts; issuing k of n units
 * removes round(value x k / n), and issuing the last unit removes exactly the remaining value.
 */
import { MoneyError, multiplyQty, mulDivRound, QTY_SCALE, toScaled, type Minor } from "./money.ts";

export interface ItemStock {
  itemId: string;
  /** scaled quantities (x 10^4) per location id */
  qtyByLocation: Record<string, number>;
  /** total value of all units on hand, base minor units */
  value: Minor;
}

export class StockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StockError";
  }
}

const S = Number(QTY_SCALE);

export function qtyToScaled(q: number | string): number {
  return Number(toScaled(q, 4));
}

export function scaledToQty(s: number): number {
  return s / S;
}

export function emptyStock(itemId: string): ItemStock {
  return { itemId, qtyByLocation: {}, value: 0 };
}

export function totalQtyScaled(s: ItemStock): number {
  return Object.values(s.qtyByLocation).reduce((a, b) => a + b, 0);
}

export function onHand(s: ItemStock, locationId?: string): number {
  return scaledToQty(locationId ? s.qtyByLocation[locationId] ?? 0 : totalQtyScaled(s));
}

/** Average unit cost in minor units (rounded) for display and PO defaults. */
export function averageCost(s: ItemStock): Minor {
  const q = totalQtyScaled(s);
  return q <= 0 ? 0 : mulDivRound(s.value, S, q);
}

function positiveQty(q: number | string): number {
  const v = qtyToScaled(q);
  if (v <= 0) throw new StockError("Quantity must be more than zero");
  return v;
}

export interface ReceiveResult {
  stock: ItemStock;
  /** qty x unit cost of the receipt (post Dr inventory / Cr clearing) */
  value: Minor;
  /**
   * When stock was negative (sold before received, allowNegative), the units that fill the backlog were costed
   * at 0 when sold. Their real cost moves to COGS now: post Dr COGS / Cr inventory for this amount.
   */
  cogsCorrection: Minor;
}

export function receive(s: ItemStock, locationId: string, qty: number | string, unitCost: Minor): ReceiveResult {
  const q = positiveQty(qty);
  if (!Number.isSafeInteger(unitCost) || unitCost < 0) throw new MoneyError("Unit cost must be zero or more");
  const value = multiplyQty(unitCost, qty);
  const total = totalQtyScaled(s);
  const backlog = total < 0 ? Math.min(-total, q) : 0;
  const cogsCorrection = backlog === 0 ? 0 : backlog === q ? value : mulDivRound(value, backlog, q);
  return {
    stock: { ...s, qtyByLocation: { ...s.qtyByLocation, [locationId]: (s.qtyByLocation[locationId] ?? 0) + q }, value: s.value + value - cogsCorrection },
    value,
    cogsCorrection,
  };
}

export interface IssueResult {
  stock: ItemStock;
  /** cost of goods removed, base minor units (feeds COGS) */
  cost: Minor;
}

/** Remove stock (sale or write-off). Negative stock is blocked unless allowNegative (then valued at 0 cost). */
export function issue(s: ItemStock, locationId: string, qty: number | string, allowNegative = false): IssueResult {
  const q = positiveQty(qty);
  const atLoc = s.qtyByLocation[locationId] ?? 0;
  if (q > atLoc && !allowNegative)
    throw new StockError(`Only ${scaledToQty(atLoc)} in stock at this location; can't remove ${scaledToQty(q)}`);
  const total = totalQtyScaled(s);
  const covered = Math.max(0, Math.min(q, total));
  const cost = total <= 0 ? 0 : covered === total ? s.value : mulDivRound(s.value, covered, total);
  return { stock: { ...s, qtyByLocation: { ...s.qtyByLocation, [locationId]: atLoc - q }, value: s.value - cost }, cost };
}

export function transfer(s: ItemStock, fromLocationId: string, toLocationId: string, qty: number | string): ItemStock {
  if (fromLocationId === toLocationId) throw new StockError("Pick two different locations");
  const q = positiveQty(qty);
  const from = s.qtyByLocation[fromLocationId] ?? 0;
  if (q > from) throw new StockError(`Only ${scaledToQty(from)} at the source location`);
  return { ...s, qtyByLocation: { ...s.qtyByLocation, [fromLocationId]: from - q, [toLocationId]: (s.qtyByLocation[toLocationId] ?? 0) + q } };
}

export interface CountResult {
  stock: ItemStock;
  /** signed value change to post (see postStockAdjustment) */
  valueDelta: Minor;
  qtyDelta: number;
}

/** Stock count: set a location to the counted quantity. Gains are valued at the current average cost. */
export function count(s: ItemStock, locationId: string, counted: number | string): CountResult {
  const c = qtyToScaled(counted);
  if (c < 0) throw new StockError("Counted quantity can't be negative");
  const cur = s.qtyByLocation[locationId] ?? 0;
  const d = c - cur;
  if (d === 0) return { stock: s, valueDelta: 0, qtyDelta: 0 };
  if (d > 0) {
    const unit = averageCost(s);
    const r = receive(s, locationId, scaledToQty(d), unit);
    return { stock: r.stock, valueDelta: r.value, qtyDelta: scaledToQty(d) };
  }
  const r = issue(s, locationId, scaledToQty(-d));
  return { stock: r.stock, valueDelta: -r.cost, qtyDelta: scaledToQty(d) };
}

export interface LowStockAlert {
  itemId: string;
  locationId: string | null;
  onHand: number;
  reorderPoint: number;
}

/**
 * Low-stock check after a movement. Fires only on the crossing (was above, now at or below) so repeated sales
 * don't spam alerts. Location-less check uses the total across locations.
 */
export function lowStockCrossing(before: ItemStock, after: ItemStock, reorderPoint: number | null | undefined, locationId: string | null = null): LowStockAlert | null {
  if (reorderPoint == null) return null;
  const rp = qtyToScaled(reorderPoint);
  const q = (s: ItemStock) => (locationId ? s.qtyByLocation[locationId] ?? 0 : totalQtyScaled(s));
  const b = q(before), a = q(after);
  return b > rp && a <= rp ? { itemId: after.itemId, locationId, onHand: scaledToQty(a), reorderPoint } : null;
}

// ---------------------------------------------------------------- purchase orders

export interface PoLine {
  id: string;
  qty: number;
  qtyReceived: number;
}

export type PoStatus = "draft" | "sent" | "partially_received" | "received" | "closed";

/** Apply a receipt to PO lines; returns updated lines + derived status. Over-receipt is blocked. */
export function receivePo(lines: readonly PoLine[], receipt: Readonly<Record<string, number>>): { lines: PoLine[]; status: PoStatus } {
  const out = lines.map((l) => {
    const r = receipt[l.id] ?? 0;
    if (r < 0) throw new StockError("Received quantity can't be negative");
    const nr = qtyToScaled(l.qtyReceived) + qtyToScaled(r);
    if (nr > qtyToScaled(l.qty)) throw new StockError("Can't receive more than ordered");
    return { ...l, qtyReceived: scaledToQty(nr) };
  });
  for (const id of Object.keys(receipt)) if (!lines.some((l) => l.id === id)) throw new StockError(`Unknown PO line ${id}`);
  const all = out.every((l) => qtyToScaled(l.qtyReceived) >= qtyToScaled(l.qty));
  const any = out.some((l) => l.qtyReceived > 0);
  return { lines: out, status: all ? "received" : any ? "partially_received" : "sent" };
}
