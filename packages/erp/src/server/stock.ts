/**
 * Stock persistence on top of domain/inventory.ts. Shared by every area: change it additively.
 * Any area that moves stock (sales issue, PO receipt, adjustment, transfer) calls moveStock in its transaction.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { issue, lowStockCrossing, qtyToScaled, receive, scaledToQty, transfer, count, StockError, type ItemStock } from "../domain/inventory.ts";
import type { IsoDay } from "../domain/dates.ts";
import type { Minor } from "../domain/money.ts";
import { n, nOrNull, UserError } from "./util.ts";

export interface ItemRow {
  id: string;
  sku: string;
  name: string;
  kind: "stock" | "service";
  unit: string;
  salePrice: Minor;
  purchasePrice: Minor;
  saleTaxRateId: string | null;
  purchaseTaxRateId: string | null;
  incomeAccountId: string | null;
  expenseAccountId: string | null;
  reorderPoint: number | null;
  stockValue: Minor;
  archived: boolean;
  description: string;
}

export function toItem(r: Record<string, unknown>): ItemRow {
  return {
    id: String(r.id),
    sku: String(r.sku),
    name: String(r.name),
    kind: r.kind as "stock" | "service",
    unit: String(r.unit ?? "unit"),
    salePrice: n(r.sale_price),
    purchasePrice: n(r.purchase_price),
    saleTaxRateId: (r.sale_tax_rate_id as string | null) ?? null,
    purchaseTaxRateId: (r.purchase_tax_rate_id as string | null) ?? null,
    incomeAccountId: (r.income_account_id as string | null) ?? null,
    expenseAccountId: (r.expense_account_id as string | null) ?? null,
    reorderPoint: nOrNull(r.reorder_point),
    stockValue: n(r.stock_value),
    archived: r.archived_at != null,
    description: String(r.description ?? ""),
  };
}

export async function getItem(sql: Sql, ctx: ModuleContext, itemId: string, opts: { lock?: boolean } = {}): Promise<ItemRow | null> {
  const [r] = opts.lock
    ? await sql`select * from one_erp.items where workspace_id = ${ctx.workspace.id} and id = ${itemId} for update`
    : await sql`select * from one_erp.items where workspace_id = ${ctx.workspace.id} and id = ${itemId}`;
  return r ? toItem(r) : null;
}

export async function loadStock(sql: Sql, ctx: ModuleContext, item: ItemRow): Promise<ItemStock> {
  const rows = await sql`select location_id, on_hand::text as q from one_erp.stock_levels where workspace_id = ${ctx.workspace.id} and item_id = ${item.id}`;
  const qtyByLocation: Record<string, number> = {};
  for (const r of rows) qtyByLocation[String(r.location_id)] = qtyToScaled(String(r.q));
  return { itemId: item.id, qtyByLocation, value: item.stockValue };
}

export async function defaultLocationId(sql: Sql, ctx: ModuleContext): Promise<string> {
  const [r] = await sql`select id from one_erp.stock_locations where workspace_id = ${ctx.workspace.id} and archived_at is null order by is_default desc, created_at limit 1`;
  if (!r) throw new UserError("Add a stock location first");
  return String(r.id);
}

export type StockOp =
  | { kind: "receive"; locationId: string; qty: number | string; unitCost: Minor; reason?: "receipt" | "opening" | "return" }
  | { kind: "issue"; locationId: string; qty: number | string; reason?: "sale" | "adjustment" }
  | { kind: "transfer"; fromLocationId: string; toLocationId: string; qty: number | string }
  | { kind: "count"; locationId: string; counted: number | string };

export interface StockResult {
  /** value moved (+ receipt / count gain, - issue / count loss); for an issue = -cost */
  value: Minor;
  /** issue cost (positive) for COGS posting; 0 otherwise */
  cost: Minor;
  /** receive-after-negative correction to post as COGS (see domain receive) */
  cogsCorrection: Minor;
  qtyDelta: number;
}

/**
 * Apply one stock operation to a tracked item and record the movement(s). Locks the item row. Sends a low-stock
 * notification + `erp.stock.low` event when the item crosses its reorder point. Service items are ignored (zero result).
 */
export async function moveStock(
  sql: Sql,
  ctx: ModuleContext,
  itemId: string,
  op: StockOp,
  meta: { day: IsoDay; sourceType?: string; sourceId?: string | null; note?: string; entryId?: string | null; allowNegative?: boolean },
): Promise<StockResult> {
  const item = await getItem(sql, ctx, itemId, { lock: true });
  if (!item) throw new UserError("Item not found");
  if (item.kind !== "stock") return { value: 0, cost: 0, cogsCorrection: 0, qtyDelta: 0 };
  const before = await loadStock(sql, ctx, item);
  let after: ItemStock;
  const movements: { locationId: string; qtyScaled: number; value: number; reason: string }[] = [];
  let res: StockResult;
  try {
    if (op.kind === "receive") {
      const r = receive(before, op.locationId, op.qty, op.unitCost);
      after = r.stock;
      movements.push({ locationId: op.locationId, qtyScaled: qtyToScaled(op.qty), value: r.value - r.cogsCorrection, reason: op.reason ?? "receipt" });
      res = { value: r.value, cost: 0, cogsCorrection: r.cogsCorrection, qtyDelta: Number(op.qty) };
    } else if (op.kind === "issue") {
      const r = issue(before, op.locationId, op.qty, meta.allowNegative ?? false);
      after = r.stock;
      movements.push({ locationId: op.locationId, qtyScaled: -qtyToScaled(op.qty), value: -r.cost, reason: op.reason ?? "sale" });
      res = { value: -r.cost, cost: r.cost, cogsCorrection: 0, qtyDelta: -Number(op.qty) };
    } else if (op.kind === "transfer") {
      after = transfer(before, op.fromLocationId, op.toLocationId, op.qty);
      movements.push({ locationId: op.fromLocationId, qtyScaled: -qtyToScaled(op.qty), value: 0, reason: "transfer_out" });
      movements.push({ locationId: op.toLocationId, qtyScaled: qtyToScaled(op.qty), value: 0, reason: "transfer_in" });
      res = { value: 0, cost: 0, cogsCorrection: 0, qtyDelta: 0 };
    } else {
      const r = count(before, op.locationId, op.counted);
      after = r.stock;
      if (r.qtyDelta !== 0) movements.push({ locationId: op.locationId, qtyScaled: qtyToScaled(r.qtyDelta), value: r.valueDelta, reason: "adjustment" });
      res = { value: r.valueDelta, cost: r.valueDelta < 0 ? -r.valueDelta : 0, cogsCorrection: 0, qtyDelta: r.qtyDelta };
    }
  } catch (e) {
    if (e instanceof StockError) throw new UserError(`${item.name}: ${e.message}`);
    throw e;
  }
  for (const [loc, q] of Object.entries(after.qtyByLocation)) {
    if (q === (before.qtyByLocation[loc] ?? 0) && loc in before.qtyByLocation) continue;
    await sql`insert into one_erp.stock_levels (workspace_id, item_id, location_id, on_hand) values (${ctx.workspace.id}, ${item.id}, ${loc}, ${String(scaledToQty(q))})
      on conflict (workspace_id, item_id, location_id) do update set on_hand = excluded.on_hand`;
  }
  await sql`update one_erp.items set stock_value = ${after.value}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${item.id}`;
  for (const m of movements) {
    await sql`insert into one_erp.stock_movements (workspace_id, item_id, location_id, day, qty, value, reason, source_type, source_id, note, entry_id)
      values (${ctx.workspace.id}, ${item.id}, ${m.locationId}, ${meta.day}, ${String(scaledToQty(m.qtyScaled))}, ${m.value}, ${m.reason},
        ${meta.sourceType ?? null}, ${meta.sourceId ?? null}, ${meta.note ?? ""}, ${meta.entryId ?? null})`;
  }
  const alert = lowStockCrossing(before, after, item.reorderPoint);
  if (alert) await lowStockAlert(sql, ctx, item, alert.onHand);
  return res;
}

async function lowStockAlert(_sql: Sql, ctx: ModuleContext, item: ItemRow, onHand: number): Promise<void> {
  await ctx.events.publish("erp.stock.low", { itemId: item.id, onHand, reorderPoint: item.reorderPoint ?? 0 });
  const ms = await ctx.members();
  const to = ms.filter((m) => m.principal.kind === "user" && ["owner", "admin"].includes(m.roleId)).map((m) => m.principal.id);
  if (to.length)
    await ctx.notify({
      to,
      kind: "erp.stock_low",
      groupKey: `stock:${item.id}`,
      title: `Low stock: ${item.name}`,
      body: `${onHand} ${item.unit}${onHand === 1 ? "" : "s"} left (reorder at ${item.reorderPoint}).`,
      link: ctx.href("inventory", "items", item.id),
    });
}
