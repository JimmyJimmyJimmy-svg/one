/**
 * Inventory + purchase order reads (shared by pages, agent reads, tools, entity cards and ops).
 * Every query filters workspace_id. Runs inside the caller's tx.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { averageCost, onHand } from "../../domain/inventory.ts";
import type { TaxRate } from "../../domain/tax.ts";
import type { DocLineInput } from "../../domain/documents.ts";
import { computeTotals } from "../../domain/documents.ts";
import { getItem, loadStock, toItem, type ItemRow } from "../../server/stock.ts";
import { day, dayOrNull, listWith, n, NotFoundError } from "../../server/util.ts";
import { getBooks, toBooks } from "../../server/books.ts";
import { billedByLine, inferInclusive, isLow, type ItemTab } from "./helpers.ts";

/* ───────── locations ───────── */

export interface LocationRow {
  id: string;
  name: string;
  isDefault: boolean;
  archived: boolean;
  onHandUnits: number;
}

export async function listLocations(sql: Sql, ctx: ModuleContext, opts: { includeArchived?: boolean } = {}): Promise<LocationRow[]> {
  const rows = await sql`select l.id, l.name, l.is_default, l.archived_at,
      coalesce((select sum(s.on_hand) from one_erp.stock_levels s where s.workspace_id = l.workspace_id and s.location_id = l.id), 0)::text as units
    from one_erp.stock_locations l where l.workspace_id = ${ctx.workspace.id}
    ${opts.includeArchived ? sql`` : sql`and l.archived_at is null`}
    order by l.archived_at nulls first, l.is_default desc, lower(l.name)`;
  return rows.map((r) => ({ id: String(r.id), name: String(r.name), isDefault: Boolean(r.is_default), archived: r.archived_at != null, onHandUnits: Number(r.units) }));
}

/* ───────── items ───────── */

export interface ItemListRow extends ItemRow {
  onHand: number;
  low: boolean;
}

type ItemListOpts = { tab?: ItemTab; q?: string | null; limit?: number };

function itemsQuery(sql: Sql, ctx: ModuleContext, opts: ItemListOpts) {
  const tab = opts.tab ?? "";
  const q = opts.q?.trim();
  return sql`select i.*, coalesce((select sum(s.on_hand) from one_erp.stock_levels s where s.workspace_id = i.workspace_id and s.item_id = i.id), 0)::text as on_hand_total
    from one_erp.items i where i.workspace_id = ${ctx.workspace.id}
    ${tab === "archived" ? sql`and i.archived_at is not null` : sql`and i.archived_at is null`}
    ${tab === "services" ? sql`and i.kind = 'service'` : tab === "low" ? sql`and i.kind = 'stock' and i.reorder_point is not null` : sql``}
    ${q ? sql`and (i.name ilike ${"%" + q + "%"} or i.sku ilike ${"%" + q + "%"})` : sql``}
    order by lower(i.name) limit ${opts.limit ?? 500}`;
}

function itemRows(rows: Record<string, unknown>[], tab: ItemTab | undefined): ItemListRow[] {
  const out = rows.map((r) => {
    const it = toItem(r);
    const qty = Number(r.on_hand_total);
    return { ...it, onHand: qty, low: it.kind === "stock" && isLow(qty, it.reorderPoint) };
  });
  return tab === "low" ? out.filter((r) => r.low) : out;
}

export async function listItems(sql: Sql, ctx: ModuleContext, opts: ItemListOpts = {}): Promise<ItemListRow[]> {
  return itemRows(await itemsQuery(sql, ctx, opts), opts.tab);
}

export async function lowStockCount(sql: Sql, ctx: ModuleContext): Promise<number> {
  return (await listItems(sql, ctx, { tab: "low" })).length;
}

/**
 * The items page: list, low-stock count and books in one statement (was three: ~4 round trips more). The count uses
 * the same rule as the Overview to-do (on hand <= reorder point, active stock items).
 */
export async function itemsPageData(sql: Sql, ctx: ModuleContext, opts: ItemListOpts) {
  const ws = ctx.workspace.id;
  const { rows, extra } = await listWith(sql, itemsQuery(sql, ctx, opts), sql`
    (select to_jsonb(b) from one_erp.books b where b.workspace_id = ${ws}) as _books,
    (select count(*)::int from (
      select i.id from one_erp.items i left join one_erp.stock_levels l on l.workspace_id = i.workspace_id and l.item_id = i.id
      where i.workspace_id = ${ws} and i.archived_at is null and i.kind = 'stock' and i.reorder_point is not null
      group by i.id, i.reorder_point having coalesce(sum(l.on_hand), 0) <= i.reorder_point) y) as _low`);
  const books = extra._books ? toBooks(extra._books as Record<string, unknown>) : await getBooks(sql, ctx);
  return { items: itemRows(rows, opts.tab), low: n(extra._low), books };
}

/** Find one item by exact SKU (case-insensitive), else by name (exact, then contains). */
export async function findItem(sql: Sql, ctx: ModuleContext, needle: string): Promise<ItemRow | null> {
  const s = needle.trim();
  if (!s) return null;
  const [r] = await sql`select * from one_erp.items where workspace_id = ${ctx.workspace.id} and (lower(sku) = lower(${s}) or lower(name) = lower(${s}))
    order by (lower(sku) = lower(${s})) desc, archived_at nulls first limit 1`;
  if (r) return toItem(r);
  const [c] = await sql`select * from one_erp.items where workspace_id = ${ctx.workspace.id} and archived_at is null and (name ilike ${"%" + s + "%"} or sku ilike ${"%" + s + "%"})
    order by lower(name) limit 1`;
  return c ? toItem(c) : null;
}

export interface MovementRow {
  id: string;
  day: string;
  locationId: string;
  locationName: string;
  qty: number;
  value: number;
  reason: string;
  sourceType: string | null;
  sourceId: string | null;
  sourceLabel: string | null;
  /** purchase order this movement came from (receipts) */
  poId: string | null;
  note: string;
}

export interface ItemDetail {
  item: ItemRow;
  onHand: number;
  averageCost: number;
  low: boolean;
  levels: { locationId: string; locationName: string; onHand: number }[];
  movements: MovementRow[];
  lastSupplier: { id: string; name: string } | null;
}

export async function itemDetail(sql: Sql, ctx: ModuleContext, itemId: string): Promise<ItemDetail> {
  const item = await getItem(sql, ctx, itemId);
  if (!item) throw new NotFoundError("Item");
  const stock = await loadStock(sql, ctx, item);
  const locs = await listLocations(sql, ctx, { includeArchived: true });
  const names = new Map(locs.map((l) => [l.id, l.name]));
  const levels = locs
    .filter((l) => !l.archived || (stock.qtyByLocation[l.id] ?? 0) !== 0)
    .map((l) => ({ locationId: l.id, locationName: l.name, onHand: onHand(stock, l.id) }));
  // receipts reference the PO line (source_type purchase_order_line); older rows reference the PO itself
  const mv = await sql`select m.*, po.id as po_id, po.number as po_number from one_erp.stock_movements m
      left join one_erp.purchase_order_lines pl on pl.workspace_id = m.workspace_id and m.source_type = 'purchase_order_line' and pl.id = m.source_id
      left join one_erp.purchase_orders po on po.workspace_id = m.workspace_id
        and po.id = coalesce(pl.po_id, case when m.source_type = 'purchase_order' then m.source_id end)
    where m.workspace_id = ${ctx.workspace.id} and m.item_id = ${itemId} order by m.created_at desc, m.reason limit 100`;
  const movements: MovementRow[] = mv.map((r) => ({
    id: String(r.id),
    day: day(r.day),
    locationId: String(r.location_id),
    locationName: names.get(String(r.location_id)) ?? "—",
    qty: Number(r.qty),
    value: n(r.value),
    reason: String(r.reason),
    sourceType: (r.source_type as string | null) ?? null,
    sourceId: (r.source_id as string | null) ?? null,
    sourceLabel: r.po_number ? String(r.po_number) : null,
    poId: (r.po_id as string | null) ?? null,
    note: String(r.note ?? ""),
  }));
  const total = onHand(stock);
  return {
    item,
    onHand: total,
    averageCost: averageCost(stock),
    low: item.kind === "stock" && isLow(total, item.reorderPoint),
    levels,
    movements,
    lastSupplier: (await lastSuppliers(sql, ctx, [itemId])).get(itemId) ?? null,
  };
}

/** Last supplier per item (most recent non-cancelled PO with that item). */
export async function lastSuppliers(sql: Sql, ctx: ModuleContext, itemIds: string[]): Promise<Map<string, { id: string; name: string }>> {
  if (!itemIds.length) return new Map();
  const rows = await sql`select distinct on (l.item_id) l.item_id, p.id as party_id, p.name
    from one_erp.purchase_order_lines l
    join one_erp.purchase_orders o on o.workspace_id = l.workspace_id and o.id = l.po_id
    join one_erp.parties p on p.workspace_id = o.workspace_id and p.id = o.party_id
    where l.workspace_id = ${ctx.workspace.id} and l.item_id in ${sql(itemIds)} and o.status <> 'cancelled'
    order by l.item_id, o.order_date desc, o.created_at desc`;
  return new Map(rows.map((r) => [String(r.item_id), { id: String(r.party_id), name: String(r.name) }]));
}

/* ───────── purchase orders ───────── */

export type PoStatus = "draft" | "sent" | "partially_received" | "received" | "closed" | "cancelled";

export interface PoRow {
  id: string;
  number: string | null;
  partyId: string | null;
  partyName: string | null;
  partyEmail: string | null;
  status: PoStatus;
  orderDate: string;
  expectedDate: string | null;
  currency: string;
  locationId: string | null;
  notes: string;
  total: number;
  sentAt: string | null;
  createdAt: string;
}

export interface PoLineRow {
  id: string;
  position: number;
  itemId: string | null;
  itemName: string | null;
  itemSku: string | null;
  itemKind: "stock" | "service" | null;
  description: string;
  quantity: number;
  quantityReceived: number;
  quantityBilled: number;
  unitPrice: number;
  taxRateId: string | null;
}

function toPo(r: Record<string, unknown>): PoRow {
  return {
    id: String(r.id),
    number: (r.number as string | null) ?? null,
    partyId: (r.party_id as string | null) ?? null,
    partyName: (r.party_name as string | null) ?? null,
    partyEmail: (r.party_email as string | null) ?? null,
    status: r.status as PoStatus,
    orderDate: day(r.order_date),
    expectedDate: dayOrNull(r.expected_date),
    currency: String(r.currency),
    locationId: (r.location_id as string | null) ?? null,
    notes: String(r.notes ?? ""),
    total: n(r.total),
    sentAt: r.sent_at ? new Date(r.sent_at as string).toISOString() : null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

export async function listPos(sql: Sql, ctx: ModuleContext, opts: { status?: string | null; q?: string | null; limit?: number } = {}): Promise<PoRow[]> {
  const st = opts.status;
  const q = opts.q?.trim();
  const rows = await sql`select o.*, p.name as party_name, p.email as party_email from one_erp.purchase_orders o
    left join one_erp.parties p on p.workspace_id = o.workspace_id and p.id = o.party_id
    where o.workspace_id = ${ctx.workspace.id}
    ${st === "open" ? sql`and o.status in ('draft','sent','partially_received')` : st ? sql`and o.status = ${st}` : sql``}
    ${q ? sql`and (o.number ilike ${"%" + q + "%"} or p.name ilike ${"%" + q + "%"})` : sql``}
    order by o.order_date desc, o.created_at desc limit ${opts.limit ?? 300}`;
  return rows.map(toPo);
}

export async function poCounts(sql: Sql, ctx: ModuleContext): Promise<Record<string, number>> {
  const rows = await sql`select status, count(*)::int as c from one_erp.purchase_orders where workspace_id = ${ctx.workspace.id} group by status`;
  return Object.fromEntries(rows.map((r) => [String(r.status), Number(r.c)]));
}

export async function getPo(sql: Sql, ctx: ModuleContext, poId: string, opts: { lock?: boolean } = {}): Promise<PoRow | null> {
  if (opts.lock) await sql`select 1 from one_erp.purchase_orders where workspace_id = ${ctx.workspace.id} and id = ${poId} for update`;
  const [r] = await sql`select o.*, p.name as party_name, p.email as party_email from one_erp.purchase_orders o
    left join one_erp.parties p on p.workspace_id = o.workspace_id and p.id = o.party_id
    where o.workspace_id = ${ctx.workspace.id} and o.id = ${poId}`;
  return r ? toPo(r) : null;
}

export async function poLines(sql: Sql, ctx: ModuleContext, poId: string): Promise<PoLineRow[]> {
  const rows = await sql`select l.*, i.name as item_name, i.sku as item_sku, i.kind as item_kind from one_erp.purchase_order_lines l
    left join one_erp.items i on i.workspace_id = l.workspace_id and i.id = l.item_id
    where l.workspace_id = ${ctx.workspace.id} and l.po_id = ${poId} order by l.position`;
  // billed quantities are recomputed from the order's non-void bills; the stored column is only a cache
  const bills = await sql`select l.item_id, l.description, l.quantity::text as quantity from one_erp.expense_lines l
    join one_erp.expenses e on e.workspace_id = l.workspace_id and e.id = l.expense_id
    where e.workspace_id = ${ctx.workspace.id} and e.po_id = ${poId} and e.status <> 'void'`;
  const billed = billedByLine(
    rows.map((r) => ({ id: String(r.id), itemId: (r.item_id as string | null) ?? null, description: String(r.description ?? ""), quantity: Number(r.quantity) })),
    bills.map((b) => ({ itemId: (b.item_id as string | null) ?? null, description: String(b.description ?? ""), quantity: Number(b.quantity) })),
  );
  return rows.map((r) => ({
    id: String(r.id),
    position: n(r.position),
    itemId: (r.item_id as string | null) ?? null,
    itemName: (r.item_name as string | null) ?? null,
    itemSku: (r.item_sku as string | null) ?? null,
    itemKind: (r.item_kind as "stock" | "service" | null) ?? null,
    description: String(r.description ?? ""),
    quantity: Number(r.quantity),
    quantityReceived: Number(r.quantity_received),
    quantityBilled: billed[String(r.id)] ?? 0,
    unitPrice: n(r.unit_price),
    taxRateId: (r.tax_rate_id as string | null) ?? null,
  }));
}

export function domainLines(lines: readonly PoLineRow[]): DocLineInput[] {
  return lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRateId: l.taxRateId, accountId: "-", itemId: l.itemId }));
}

/** Totals for display (doc currency) + the recovered "prices include tax" flag. */
export function poTotals(po: PoRow, lines: readonly PoLineRow[], rates: ReadonlyMap<string, TaxRate>) {
  const dl = domainLines(lines);
  const inclusive = inferInclusive(dl, rates, po.total);
  let totals = { subtotal: po.total, taxTotal: 0, total: po.total, lines: [] as { net: number; gross: number }[] };
  try {
    const t = computeTotals(dl, rates, inclusive);
    totals = { subtotal: t.subtotal, taxTotal: t.taxTotal, total: t.total, lines: t.lines.map((x) => ({ net: x.net, gross: x.gross })) };
  } catch {
    /* unknown tax rate: show stored total */
  }
  return { inclusive, ...totals };
}

export async function billsForPo(sql: Sql, ctx: ModuleContext, poId: string) {
  const rows = await sql`select id, number, status, total, currency, day from one_erp.expenses where workspace_id = ${ctx.workspace.id} and po_id = ${poId} order by created_at`;
  return rows.map((r) => ({ id: String(r.id), number: (r.number as string | null) ?? null, status: String(r.status), total: n(r.total), currency: String(r.currency), day: day(r.day) }));
}

export async function locationName(sql: Sql, ctx: ModuleContext, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [r] = await sql`select name from one_erp.stock_locations where workspace_id = ${ctx.workspace.id} and id = ${id}`;
  return r ? String(r.name) : null;
}
