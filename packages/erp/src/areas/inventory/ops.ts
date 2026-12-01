/**
 * Inventory + purchase order mutations. One op = one transaction: permission (runOp / API) -> tx { write ->
 * audit -> search -> events }. Every stock value change posts a balanced journal entry so the Inventory account
 * always equals the sum of item stock values.
 */
import type { ModuleContext, Sql } from "@one/contract";
import type { Op, OpResult } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { accountsById, claimNumber, getBooks, resolveRate, systemAccounts, taxRatesById } from "../../server/books.ts";
import { postEntry } from "../../server/ledger.ts";
import { defaultLocationId, getItem, moveStock } from "../../server/stock.ts";
import { ensureParty, getParty, insertExpenseDraft, normaliseLines, type LineIn } from "../../server/documents.ts";
import { renderPdf } from "../../server/pdf.ts";
import { dateField, id, idOrNull, json, moneyField, NotFoundError, str, strOrNull, today, tx, UserError, type Input } from "../../server/util.ts";
import { postStockAdjustment, postStockReceipt, type ReceiptLine } from "../../domain/posting.ts";
import { PURCHASE_ORDER, transition, TransitionError, type PurchaseOrderAction } from "../../domain/workflow.ts";
import { receivePo, StockError } from "../../domain/inventory.ts";
import { computeTotals } from "../../domain/documents.ts";
import { addDays, type IsoDay } from "../../domain/dates.ts";
import type { JournalDraft } from "../../domain/ledger.ts";
import { money, qty as fmtQty, dateLabel } from "../../ui/fmt.ts";
import { cleanSku, parseQty, parseReceipt, ReceiptInputError, receiptUnitCost, unbilledQty } from "./helpers.ts";
import { getPo, locationName, poLines, poTotals, type PoRow } from "./data.ts";

/* ───────── small parsers ───────── */

function qtyInput(i: Input, k: string, label: string, opts: { required?: boolean; positive?: boolean } = {}): number | null {
  const q = parseQty(i[k], { positive: opts.positive });
  if (q === null) {
    if (opts.required) throw new UserError(`${label} is required`, [{ path: k, message: "Required" }]);
    return null;
  }
  if (Number.isNaN(q))
    throw new UserError(`${label}: enter a number${opts.positive ? " above zero" : " of zero or more"} (up to 4 decimals)`, [{ path: k, message: "Invalid" }]);
  return q;
}

async function locationIdOrDefault(sql: Sql, ctx: ModuleContext, raw: string | null, label = "Location"): Promise<string> {
  if (!raw) return defaultLocationId(sql, ctx);
  const [r] = await sql`select id from one_erp.stock_locations where workspace_id = ${ctx.workspace.id} and id = ${raw} and archived_at is null`;
  if (!r) throw new UserError(`${label} not found`, [{ path: "locationId", message: "Not found" }]);
  return raw;
}

/** Post a stock-value entry (may be null when value is 0) and link this transaction's movements to it. */
async function postAndLink(sql: Sql, ctx: ModuleContext, draft: JournalDraft | null, link: { itemId?: string; sourceId?: string }): Promise<string | null> {
  if (!draft) return null;
  const entryId = await postEntry(sql, ctx, draft);
  if (!link.itemId && !link.sourceId) return entryId;
  // movements inserted in this transaction share created_at = now() (transaction start time)
  await sql`update one_erp.stock_movements set entry_id = ${entryId} where workspace_id = ${ctx.workspace.id} and entry_id is null and created_at = now()
    ${link.itemId ? sql`and item_id = ${link.itemId}` : sql``} ${link.sourceId ? sql`and source_id = ${link.sourceId}` : sql``}`;
  return entryId;
}

/** Receive-after-negative: move the late cost from Inventory to Cost of goods sold. */
function cogsCorrection(sourceId: string, date: IsoDay, amount: number, inventory: string, cogs: string): JournalDraft | null {
  if (!amount) return null;
  const d = postStockAdjustment(sourceId, date, -amount, inventory, cogs);
  return d ? { ...d, memo: "Cost of goods sold (sold before received)" } : null;
}

async function indexItem(ctx: ModuleContext, it: { id: string; name: string; sku: string; description: string }) {
  await ctx.search.index({ type: "item", id: it.id, title: it.name, body: [it.sku, it.description].filter(Boolean).join(" "), url: ctx.href("inventory", "items", it.id), permission: PERM.inventoryView });
}

/* ───────── items ───────── */

async function addOpeningStock(sql: Sql, ctx: ModuleContext, itemId: string, locationId: string, qty: number, unitCost: number, onDay: IsoDay) {
  const acc = await systemAccounts(sql, ctx);
  const r = await moveStock(sql, ctx, itemId, { kind: "receive", locationId, qty, unitCost, reason: "opening" }, { day: onDay, sourceType: "opening", sourceId: itemId, note: "Opening stock" });
  const opening = postStockAdjustment(itemId, onDay, r.value, acc.inventory, acc.openingBalances);
  await postAndLink(sql, ctx, opening ? { ...opening, sourceType: "opening", memo: "Opening stock" } : null, { itemId });
  await postAndLink(sql, ctx, cogsCorrection(itemId, onDay, r.cogsCorrection, acc.inventory, acc.cogs), {});
  return r;
}

async function saveItem(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const itemId = idOrNull(i, "id");
  const name = str(i, "name", { required: true, max: 200, label: "Name" });
  const sku = cleanSku(str(i, "sku", { required: true, max: 60, label: "SKU" }));
  const kind = str(i, "kind") || "stock";
  if (kind !== "stock" && kind !== "service") throw new UserError("Pick stock item or service", [{ path: "kind", message: "Invalid" }]);
  const unit = str(i, "unit", { max: 30 }) || "unit";
  const description = str(i, "description", { max: 2000 });
  const reorderPoint = kind === "stock" ? qtyInput(i, "reorderPoint", "Reorder point") : null;
  const openingQty = itemId || kind !== "stock" ? null : qtyInput(i, "openingQty", "Opening quantity");
  return tx(ctx, async (sql) => {
    const books = await getBooks(sql, ctx);
    const cur = books.baseCurrency;
    const salePrice = moneyField(i, "salePrice", cur, { label: "Sale price" }) ?? 0;
    const purchasePrice = moneyField(i, "purchasePrice", cur, { label: "Purchase price" }) ?? 0;
    const rates = await taxRatesById(sql, ctx);
    const accounts = await accountsById(sql, ctx);
    const acc = await systemAccounts(sql, ctx);
    const saleTax = idOrNull(i, "saleTaxRateId");
    const purchaseTax = idOrNull(i, "purchaseTaxRateId");
    for (const t of [saleTax, purchaseTax]) if (t && !rates.has(t)) throw new UserError("Pick a tax rate from the list", [{ path: "saleTaxRateId", message: "Unknown" }]);
    const income = idOrNull(i, "incomeAccountId") ?? acc.sales;
    if (accounts.get(income)?.type !== "income") throw new UserError("Pick an income account for sales", [{ path: "incomeAccountId", message: "Invalid" }]);
    // stock items are bought into Inventory (cost moves to Cost of goods sold when sold)
    let expense = kind === "stock" ? acc.inventory : idOrNull(i, "expenseAccountId");
    if (expense && kind === "service") {
      const a = accounts.get(expense);
      if (!a || !["expense", "asset"].includes(a.type)) throw new UserError("Pick an expense account for purchases", [{ path: "expenseAccountId", message: "Invalid" }]);
    }
    expense = expense ?? null;
    const [dup] = await sql`select id from one_erp.items where workspace_id = ${ctx.workspace.id} and lower(sku) = lower(${sku}) ${itemId ? sql`and id <> ${itemId}` : sql``}`;
    if (dup) throw new UserError(`SKU ${sku} is already used by another item`, [{ path: "sku", message: "Already used" }]);
    let row;
    if (itemId) {
      const cur0 = await getItem(sql, ctx, itemId, { lock: true });
      if (!cur0) throw new NotFoundError("Item");
      if (cur0.kind === "stock" && kind === "service") {
        const [mv] = await sql`select 1 from one_erp.stock_movements where workspace_id = ${ctx.workspace.id} and item_id = ${itemId} limit 1`;
        if (mv || cur0.stockValue !== 0) throw new UserError("This item has stock history, so it can't become a service. Archive it and add a service instead.", [{ path: "kind", message: "Has stock" }]);
      }
      [row] = await sql`update one_erp.items set sku = ${sku}, name = ${name}, description = ${description}, kind = ${kind}, unit = ${unit}, sale_price = ${salePrice},
          purchase_price = ${purchasePrice}, sale_tax_rate_id = ${saleTax}, purchase_tax_rate_id = ${purchaseTax}, income_account_id = ${income},
          expense_account_id = ${expense}, reorder_point = ${reorderPoint === null ? null : String(reorderPoint)}, updated_at = now()
        where workspace_id = ${ctx.workspace.id} and id = ${itemId} returning id`;
    } else {
      [row] = await sql`insert into one_erp.items (workspace_id, sku, name, description, kind, unit, sale_price, purchase_price, sale_tax_rate_id, purchase_tax_rate_id,
          income_account_id, expense_account_id, reorder_point)
        values (${ctx.workspace.id}, ${sku}, ${name}, ${description}, ${kind}, ${unit}, ${salePrice}, ${purchasePrice}, ${saleTax}, ${purchaseTax},
          ${income}, ${expense}, ${reorderPoint === null ? null : String(reorderPoint)}) returning id`;
    }
    const newId = String(row!.id);
    if (openingQty) {
      const loc = await locationIdOrDefault(sql, ctx, idOrNull(i, "openingLocationId"));
      const cost = moneyField(i, "openingCost", cur, { label: "Cost per unit" }) ?? purchasePrice;
      await addOpeningStock(sql, ctx, newId, loc, openingQty, cost, (dateField(i, "openingDate") ?? (await today(ctx))) as IsoDay);
    }
    await indexItem(ctx, { id: newId, name, sku, description });
    await ctx.audit.log({ action: itemId ? "erp.item.updated" : "erp.item.created", targetType: "item", targetId: newId, data: { sku } });
    return { id: newId, redirect: `inventory/items/${newId}`, message: itemId ? "Item saved" : `${name} added`, data: { id: newId, sku } };
  });
}

/* ───────── purchase orders ───────── */

function poLabel(po: { number: string | null }) {
  return po.number ?? "Draft order";
}

async function savePo(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const poId = idOrNull(i, "id");
  return tx(ctx, async (sql) => {
    const books = await getBooks(sql, ctx);
    let partyId = idOrNull(i, "partyId");
    const newName = str(i, "supplierName", { max: 200 });
    if (!partyId && newName) {
      const email = strOrNull(i, "supplierEmail", 320);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("Enter a valid supplier email", [{ path: "supplierEmail", message: "Invalid" }]);
      partyId = (await ensureParty(sql, ctx, { name: newName, kind: "supplier", email })).id;
    }
    const party = partyId ? await getParty(sql, ctx, partyId) : null;
    if (partyId && !party) throw new UserError("Supplier not found", [{ path: "partyId", message: "Not found" }]);
    const currency = (str(i, "currency") || party?.currency || books.baseCurrency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new UserError("Pick a 3-letter currency code", [{ path: "currency", message: "Invalid" }]);
    const orderDate = (dateField(i, "orderDate") ?? (await today(ctx))) as IsoDay;
    const expected = dateField(i, "expectedDate");
    if (expected && expected < orderDate) throw new UserError("Expected date can't be before the order date", [{ path: "expectedDate", message: "Invalid" }]);
    const locationId = await locationIdOrDefault(sql, ctx, idOrNull(i, "locationId"), "Delivery location");
    const notes = str(i, "notes", { max: 5000 });
    const raw = json<unknown>(i, "lines", []);
    const lines = normaliseLines(raw, "-").filter((l) => l.itemId || l.description.trim() || l.unitPrice);
    if (!lines.length) throw new UserError("Add at least one line", [{ path: "lines", message: "Required" }]);
    const itemIds = [...new Set(lines.map((l) => l.itemId).filter(Boolean) as string[])];
    const items = itemIds.length ? await sql`select id, name, kind from one_erp.items where workspace_id = ${ctx.workspace.id} and id in ${sql(itemIds)}` : [];
    const itemsById = new Map(items.map((r) => [String(r.id), String(r.name)]));
    for (const [k, l] of lines.entries()) {
      if (l.itemId && !itemsById.has(l.itemId)) throw new UserError(`Line ${k + 1}: item not found`, [{ path: `lines.${k}.itemId`, message: "Not found" }]);
      const q = Number(l.quantity);
      if (!(q > 0)) throw new UserError(`Line ${k + 1}: quantity must be more than zero`, [{ path: `lines.${k}.quantity`, message: "Invalid" }]);
      if (l.unitPrice < 0) throw new UserError(`Line ${k + 1}: price can't be negative`, [{ path: `lines.${k}.unitPrice`, message: "Invalid" }]);
      if (!l.description.trim()) l.description = l.itemId ? itemsById.get(l.itemId)! : "";
      if (!l.description.trim()) throw new UserError(`Line ${k + 1}: add a description`, [{ path: `lines.${k}.description`, message: "Required" }]);
    }
    const rates = await taxRatesById(sql, ctx);
    let total;
    try {
      total = computeTotals(lines.map((l) => ({ ...l, accountId: "-" })), rates, String(i.pricesIncludeTax ?? "") === "true" || i.pricesIncludeTax === true).total;
    } catch (e) {
      throw new UserError(e instanceof Error ? e.message : "Check the lines");
    }
    let id0 = poId;
    if (poId) {
      const po = await getPo(sql, ctx, poId, { lock: true });
      if (!po) throw new NotFoundError("Purchase order");
      if (po.status !== "draft") throw new UserError("Only draft orders can be edited");
      await sql`update one_erp.purchase_orders set party_id = ${partyId}, order_date = ${orderDate}, expected_date = ${expected}, currency = ${currency},
        location_id = ${locationId}, notes = ${notes}, total = ${total}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${poId}`;
      await sql`delete from one_erp.purchase_order_lines where workspace_id = ${ctx.workspace.id} and po_id = ${poId}`;
    } else {
      const [r] = await sql`insert into one_erp.purchase_orders (workspace_id, party_id, status, order_date, expected_date, currency, location_id, notes, total)
        values (${ctx.workspace.id}, ${partyId}, 'draft', ${orderDate}, ${expected}, ${currency}, ${locationId}, ${notes}, ${total}) returning id`;
      id0 = String(r!.id);
    }
    for (const [k, l] of lines.entries()) {
      await sql`insert into one_erp.purchase_order_lines (workspace_id, po_id, position, item_id, description, quantity, unit_price, tax_rate_id)
        values (${ctx.workspace.id}, ${id0}, ${k}, ${l.itemId ?? null}, ${l.description}, ${String(l.quantity)}, ${l.unitPrice}, ${l.taxRateId ?? null})`;
    }
    await ctx.audit.log({ action: poId ? "erp.purchase_order.updated" : "erp.purchase_order.created", targetType: "purchase_order", targetId: id0!, data: { total, currency } });
    await ctx.search.index({ type: "purchase_order", id: id0!, title: `Purchase order${party ? ` for ${party.name}` : ""}`, body: lines.map((l) => l.description).join(" "), url: ctx.href("inventory", "purchase-orders", id0!), permission: PERM.purchaseManage });
    return { id: id0!, redirect: `inventory/purchase-orders/${id0}`, message: poId ? "Order saved" : "Draft order saved", data: { id: id0, total, currency } };
  });
}

function step(po: PoRow, action: PurchaseOrderAction) {
  try {
    return transition(PURCHASE_ORDER, po.status, action);
  } catch (e) {
    if (e instanceof TransitionError) throw new UserError(e.message);
    throw e;
  }
}

/** Purchase order PDF (signed-in download, public supplier link and email all render this). */
export async function poPdf(sql: Sql, ctx: ModuleContext, poId: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const po = await getPo(sql, ctx, poId);
  if (!po) throw new NotFoundError("Purchase order");
  const lines = await poLines(sql, ctx, poId);
  const rates = await taxRatesById(sql, ctx);
  const t = poTotals(po, lines, rates);
  const party = po.partyId ? await getParty(sql, ctx, po.partyId) : null;
  const biz = await ctx.business();
  const deliverTo = await locationName(sql, ctx, po.locationId);
  const bytes = renderPdf({
    title: "Purchase order",
    meta: [
      { label: "Number", value: po.number ?? "Draft" },
      { label: "Order date", value: dateLabel(po.orderDate) },
      ...(po.expectedDate ? [{ label: "Expected by", value: dateLabel(po.expectedDate) }] : []),
    ],
    from: [biz.legalName || biz.name, ...(biz.postalAddress ?? "").split("\n").filter(Boolean)],
    to: { heading: "SUPPLIER", lines: party ? [party.name, ...party.address.split("\n").filter(Boolean), ...(party.email ? [party.email] : [])] : ["—"] },
    table: {
      columns: [
        { header: "Item", width: 46 },
        { header: "Qty", align: "right", width: 10 },
        { header: "Unit price", align: "right", width: 16 },
        { header: "Tax", align: "right", width: 12 },
        { header: "Amount", align: "right", width: 16 },
      ],
      rows: lines.map((l, k) => [
        l.itemSku ? `${l.description} (${l.itemSku})` : l.description,
        fmtQty(l.quantity),
        money(l.unitPrice, po.currency),
        l.taxRateId ? (rates.get(l.taxRateId)?.name ?? "") : "",
        money((t.inclusive ? t.lines[k]?.gross : t.lines[k]?.net) ?? 0, po.currency),
      ]),
    },
    totals: [
      { label: t.inclusive ? "Subtotal (before tax)" : "Subtotal", value: money(t.subtotal, po.currency) },
      { label: "Tax", value: money(t.taxTotal, po.currency) },
      { label: "Total", value: money(t.total, po.currency), bold: true },
    ],
    notes: [...(deliverTo ? [`Deliver to: ${deliverTo}${biz.postalAddress ? `, ${biz.postalAddress.replace(/\n/g, ", ")}` : ""}`] : []), ...(po.notes ? [po.notes] : [])],
    footer: `${biz.name} · ${po.number ?? "Draft"}`,
  });
  return { bytes, filename: `${po.number ?? "purchase-order"}.pdf` };
}

export function poPdfPublicUrl(ctx: ModuleContext, poId: string): string {
  const token = ctx.tokens.sign({ po: poId }, { scope: "po_pdf", expiresInSeconds: 180 * 24 * 3600 });
  // publicHref builds the public page URL (/p/<ws>/erp/...); the PDF is served by the public API twin.
  return ctx.publicHref("purchase-order-pdf", token).replace(`/p/${ctx.workspace.slug}/`, `/api/public/${ctx.workspace.slug}/`);
}

async function sendPo(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const poId = id(i, "id");
  const mode = str(i, "mode") || "email";
  if (mode !== "email" && mode !== "mark") throw new UserError("mode must be email or mark");
  // 1) validate + number (tx). Status changes only after the email went out (integrations are not transactional).
  const prep = await tx(ctx, async (sql) => {
    const po = await getPo(sql, ctx, poId, { lock: true });
    if (!po) throw new NotFoundError("Purchase order");
    const resend = po.status !== "draft";
    if (resend && (mode === "mark" || po.status === "cancelled" || po.status === "closed")) step(po, "send");
    if (!po.partyId) throw new UserError("Pick a supplier first", [{ path: "partyId", message: "Required" }]);
    const lines = await poLines(sql, ctx, poId);
    if (!lines.length) throw new UserError("Add at least one line first");
    const number = po.number ?? (await claimNumber(sql, ctx, "purchase_order"));
    if (!po.number) await sql`update one_erp.purchase_orders set number = ${number}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${poId}`;
    const to = (strOrNull(i, "to", 320) ?? po.partyEmail ?? "").trim();
    if (mode === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))
      throw new UserError("This supplier has no email address. Add one to the supplier, or use Mark as sent.", [{ path: "to", message: "Email needed" }]);
    const rates = await taxRatesById(sql, ctx);
    const t = poTotals({ ...po, number }, lines, rates);
    const deliverTo = await locationName(sql, ctx, po.locationId);
    return { po: { ...po, number }, lines, total: t.total, to, resend, deliverTo };
  });
  if (mode === "email") {
    if (!(await ctx.rateLimit("erp:po-email", 100, 3600))) throw new UserError("Too many emails sent in the last hour. Try again later.");
    const biz = await ctx.business();
    const { po } = prep;
    const link = poPdfPublicUrl(ctx, po.id);
    const text = [
      `Hello ${po.partyName ?? ""},`.replace(" ,", ","),
      "",
      `Please find our purchase order ${po.number} below.`,
      ...(po.expectedDate ? [`Needed by: ${dateLabel(po.expectedDate)}`] : []),
      ...(prep.deliverTo ? [`Deliver to: ${prep.deliverTo}${biz.postalAddress ? `, ${biz.postalAddress.replace(/\n/g, ", ")}` : ""}`] : []),
      "",
      ...prep.lines.map((l) => `- ${fmtQty(l.quantity)} x ${l.description}${l.itemSku ? ` (${l.itemSku})` : ""} at ${money(l.unitPrice, po.currency)}`),
      "",
      `Total: ${money(prep.total, po.currency)}`,
      "",
      `Download the order as a PDF: ${link}`,
      ...(po.notes ? ["", po.notes] : []),
      "",
      "Thank you,",
      biz.defaultFromName || biz.name,
    ].join("\n");
    const res = await ctx.integrations.email.send({
      to: [prep.to],
      subject: `Purchase order ${po.number} from ${biz.name}`,
      text,
      fromName: biz.defaultFromName || biz.name,
      replyTo: biz.replyTo ?? undefined,
      idempotencyKey: prep.resend ? `erp-po-${po.id}-${Date.now()}` : `erp-po-${po.id}-first`,
      tags: { kind: "purchase_order", id: po.id },
    });
    if (!res.ok && res.status === "failed") throw new UserError(`The email could not be sent${res.error ? `: ${res.error}` : ""}. The order is still a draft.`);
  }
  // 2) mark as sent
  return tx(ctx, async (sql) => {
    const po = await getPo(sql, ctx, poId, { lock: true });
    if (!po) throw new NotFoundError("Purchase order");
    if (po.status === "draft") {
      step(po, "send");
      await sql`update one_erp.purchase_orders set status = 'sent', sent_at = now(), updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${poId}`;
    } else {
      await sql`update one_erp.purchase_orders set sent_at = now(), updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${poId}`;
    }
    await ctx.audit.log({ action: mode === "email" ? "erp.purchase_order.emailed" : "erp.purchase_order.sent", targetType: "purchase_order", targetId: poId, data: { number: po.number, to: mode === "email" ? prep.to : null } });
    await ctx.search.index({ type: "purchase_order", id: poId, title: `${po.number} · ${po.partyName ?? "Purchase order"}`, body: prep.lines.map((l) => l.description).join(" "), url: ctx.href("inventory", "purchase-orders", poId), permission: PERM.purchaseManage });
    return { id: poId, message: mode === "email" ? `Order ${po.number} emailed to ${prep.to}` : `Order ${po.number} marked as sent`, data: { number: po.number, status: "sent" } };
  });
}

async function receive(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const poId = id(i, "id");
  let receipt: Record<string, number>;
  try {
    receipt = parseReceipt(i);
  } catch (e) {
    if (e instanceof ReceiptInputError) throw new UserError(e.message);
    throw e;
  }
  if (!Object.keys(receipt).length) throw new UserError("Enter how many you received on at least one line");
  return tx(ctx, async (sql) => {
    const po = await getPo(sql, ctx, poId, { lock: true });
    if (!po) throw new NotFoundError("Purchase order");
    const lines = await poLines(sql, ctx, poId);
    let next;
    try {
      next = receivePo(lines.map((l) => ({ id: l.id, qty: l.quantity, qtyReceived: l.quantityReceived })), receipt);
    } catch (e) {
      if (e instanceof StockError) throw new UserError(e.message === "Can't receive more than ordered" ? "That's more than was ordered on a line. Check the quantities." : e.message);
      throw e;
    }
    const status = step(po, next.status === "received" ? "receive_all" : "receive_partial");
    const onDay = (dateField(i, "date") ?? (await today(ctx))) as IsoDay;
    const locationId = await locationIdOrDefault(sql, ctx, idOrNull(i, "locationId") ?? po.locationId);
    const books = await getBooks(sql, ctx);
    const fx = await resolveRate(sql, ctx, po.currency, onDay, str(i, "fxRate") || null);
    const rates = await taxRatesById(sql, ctx);
    const t = poTotals(po, lines, rates);
    const acc = await systemAccounts(sql, ctx);
    for (const l of lines) {
      const q = receipt[l.id];
      if (!q) continue;
      await sql`update one_erp.purchase_order_lines set quantity_received = quantity_received + ${String(q)} where workspace_id = ${ctx.workspace.id} and id = ${l.id}`;
      if (!l.itemId || l.itemKind !== "stock") continue;
      const unitCost = receiptUnitCost(l.unitPrice, l.taxRateId ? rates.get(l.taxRateId) : null, t.inclusive, fx, po.currency, books.baseCurrency);
      // movements and entries reference the PO line, so the value credited to "Goods received, not yet billed"
      // is known per line (see settlePo)
      const r = await moveStock(sql, ctx, l.itemId, { kind: "receive", locationId, qty: q, unitCost, reason: "receipt" }, { day: onDay, sourceType: "purchase_order_line", sourceId: l.id, note: `From ${po.number ?? "purchase order"}` });
      const line: ReceiptLine = { itemId: l.itemId, qty: q, unitCost };
      await postAndLink(sql, ctx, postStockReceipt(l.id, onDay, [line], acc.inventory, acc.goodsReceivedClearing), { sourceId: l.id });
      await postAndLink(sql, ctx, cogsCorrection(l.id, onDay, r.cogsCorrection, acc.inventory, acc.cogs), {});
    }
    await sql`update one_erp.purchase_orders set status = ${status}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${poId}`;
    await ctx.audit.log({ action: "erp.purchase_order.received", targetType: "purchase_order", targetId: poId, data: { receipt, status } });
    await ctx.events.publish("erp.po.received", { poId, status });
    return { id: poId, message: status === "received" ? "Everything received" : "Received. The rest is still to come.", data: { status, received: receipt } };
  });
}

async function createBill(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const poId = id(i, "id");
  return tx(ctx, async (sql) => {
    const po = await getPo(sql, ctx, poId, { lock: true });
    if (!po) throw new NotFoundError("Purchase order");
    if (po.status === "draft" || po.status === "cancelled") throw new UserError("Receive items on this order before creating a bill");
    if (!po.partyId) throw new UserError("Pick a supplier first");
    const lines = await poLines(sql, ctx, poId);
    // quantityBilled is recomputed from the non-void bills of this order (poLines), never a stale counter
    const open = lines.map((l) => ({ l, q: unbilledQty(l.quantityReceived, l.quantityBilled) })).filter((x) => x.q > 0);
    if (!open.length) throw new UserError("Everything received on this order is already on a bill");
    const acc = await systemAccounts(sql, ctx);
    const [other] = await sql`select id from one_erp.accounts where workspace_id = ${ctx.workspace.id} and code = '7900' and archived_at is null`;
    const defaultExpense = other ? String(other.id) : acc.cogs;
    const itemIds = open.map((x) => x.l.itemId).filter(Boolean) as string[];
    const items = itemIds.length ? await sql`select id, expense_account_id from one_erp.items where workspace_id = ${ctx.workspace.id} and id in ${sql(itemIds)}` : [];
    const expenseAcct = new Map(items.map((r) => [String(r.id), (r.expense_account_id as string | null) ?? null]));
    const rates = await taxRatesById(sql, ctx);
    const t = poTotals(po, lines, rates);
    const billLines: LineIn[] = open.map(({ l, q }) =>
      l.itemKind === "stock"
        ? // received stock already sits in Inventory against "Goods received, not yet billed"; the bill clears it.
          // itemId + PO description/quantity let both areas recompute billed quantities (purchases never moves
          // stock for bill lines). Price/exchange differences are settled when the order is closed (settlePo).
          { itemId: l.itemId, description: l.description, quantity: q, unitPrice: l.unitPrice, taxRateId: l.taxRateId, accountId: acc.goodsReceivedClearing }
        : { itemId: l.itemId, description: l.description, quantity: q, unitPrice: l.unitPrice, taxRateId: l.taxRateId, accountId: (l.itemId && expenseAcct.get(l.itemId)) || defaultExpense },
    );
    const onDay = await today(ctx);
    const party = await getParty(sql, ctx, po.partyId);
    const books = await getBooks(sql, ctx);
    const fx = await resolveRate(sql, ctx, po.currency, onDay, str(i, "fxRate") || null);
    const expenseId = await insertExpenseDraft(sql, ctx, {
      partyId: po.partyId,
      day: onDay,
      dueDate: addDays(onDay, party?.paymentTermsDays ?? books.paymentTermsDays),
      currency: po.currency,
      fxRate: fx,
      description: `Bill for ${po.number ?? "purchase order"}`,
      reference: po.number ?? "",
      lines: billLines,
      pricesIncludeTax: t.inclusive,
      poId: po.id,
    });
    // cache only (screens and agents read the recomputed value)
    for (const { l, q } of open)
      await sql`update one_erp.purchase_order_lines set quantity_billed = ${String(l.quantityBilled + q)} where workspace_id = ${ctx.workspace.id} and id = ${l.id}`;
    await ctx.audit.log({ action: "erp.purchase_order.billed", targetType: "purchase_order", targetId: poId, data: { expenseId } });
    return { id: expenseId, redirect: `expenses/${expenseId}`, message: "Bill drafted from the order. Check it and post it.", data: { expenseId, poId } };
  });
}

/**
 * Settle "Goods received, not yet billed" (2150) for an order being closed.
 * Receipts credit 2150 at the receipt-date rate with per-unit cost rounding; posted bills debit it at the bill rate
 * with per-line rounding. Bill lines must stay positive (supplier prices), so the bill can't absorb the difference
 * itself. Instead, when everything received is billed and every bill is posted, the remaining 2150 balance for
 * this order is moved to Exchange gains and losses (7000) for foreign-currency orders, or Stock adjustments (5100)
 * for price/rounding differences in the base currency. Received-but-unbilled stock stays in 2150 (still owed).
 */
async function settlePo(sql: Sql, ctx: ModuleContext, po: PoRow): Promise<{ amount: number; currency: string; accountCode: string } | null> {
  const lines = await poLines(sql, ctx, po.id);
  const [pending] = await sql`select 1 from one_erp.expenses where workspace_id = ${ctx.workspace.id} and po_id = ${po.id}
    and status not in ('void','posted','paid') limit 1`;
  if (pending) throw new UserError("Post or discard the draft bills for this order first, so any price difference can be settled.");
  if (lines.some((l) => unbilledQty(l.quantityReceived, l.quantityBilled) > 0)) return null;
  const acc = await systemAccounts(sql, ctx);
  const books = await getBooks(sql, ctx);
  const sources = [po.id, ...lines.map((l) => l.id)];
  const [rcv] = await sql`select coalesce(sum(jl.credit - jl.debit), 0)::text as v from one_erp.journal_lines jl
    join one_erp.journal_entries je on je.workspace_id = jl.workspace_id and je.id = jl.entry_id
    where jl.workspace_id = ${ctx.workspace.id} and jl.account_id = ${acc.goodsReceivedClearing}
      and je.source_type = 'stock' and je.source_id in ${sql(sources)}`;
  const [bil] = await sql`select coalesce(sum(jl.debit - jl.credit), 0)::text as v from one_erp.journal_lines jl
    join one_erp.expenses e on e.workspace_id = jl.workspace_id and e.entry_id = jl.entry_id
    where jl.workspace_id = ${ctx.workspace.id} and jl.account_id = ${acc.goodsReceivedClearing} and e.po_id = ${po.id} and e.status in ('posted','paid')`;
  const residual = Number(rcv!.v) - Number(bil!.v); // > 0: 2150 still owes credit for this order
  if (!residual) return null;
  const foreign = po.currency !== books.baseCurrency;
  const varianceAcct = foreign ? acc.fxGainLoss : acc.stockAdjustments;
  const onDay = await today(ctx);
  // Dr 2150 residual / Cr variance residual (signs flip automatically when residual < 0)
  const d = postStockAdjustment(po.id, onDay, residual, acc.goodsReceivedClearing, varianceAcct);
  await postAndLink(sql, ctx, d ? { ...d, memo: `${foreign ? "Exchange" : "Price"} difference on ${po.number ?? "purchase order"}` } : null, {});
  return { amount: residual, currency: books.baseCurrency, accountCode: foreign ? "7000" : "5100" };
}

async function closeOrCancel(ctx: ModuleContext, i: Input, action: "close" | "cancel"): Promise<OpResult> {
  const poId = id(i, "id");
  return tx(ctx, async (sql) => {
    const po = await getPo(sql, ctx, poId, { lock: true });
    if (!po) throw new NotFoundError("Purchase order");
    const status = step(po, action);
    const settled = action === "close" ? await settlePo(sql, ctx, po) : null;
    await sql`update one_erp.purchase_orders set status = ${status}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${poId}`;
    await ctx.audit.log({ action: `erp.purchase_order.${action === "close" ? "closed" : "cancelled"}`, targetType: "purchase_order", targetId: poId, data: settled ?? undefined });
    const note = settled?.amount ? ` A difference of ${money(Math.abs(settled.amount), settled.currency)} between the received value and the bills was settled.` : "";
    return { id: poId, message: action === "close" ? `${poLabel(po)} closed.${note}` : `${poLabel(po)} cancelled`, data: { status, settlement: settled } };
  });
}

/* ───────── op table ───────── */

export const ops: Record<string, Op> = {
  "item.save": {
    permission: PERM.inventoryManage,
    description:
      "Create or update an item. Fields: id?, name, sku, kind (stock|service), unit, description, salePrice (or salePriceCents), purchasePrice (or purchasePriceCents), saleTaxRateId?, purchaseTaxRateId?, incomeAccountId?, expenseAccountId? (services), reorderPoint?. On create of a stock item: openingQty?, openingCost (or openingCostCents)?, openingLocationId?, openingDate?.",
    run: saveItem,
  },
  "item.archive": {
    permission: PERM.inventoryManage,
    description: "Archive an item (or restore it with restore=true). Fields: id, restore?",
    destructive: true,
    run: async (ctx, i) => {
      const itemId = id(i, "id");
      const restore = String(i.restore ?? "") === "true" || i.restore === true;
      return tx(ctx, async (sql) => {
        const it = await getItem(sql, ctx, itemId, { lock: true });
        if (!it) throw new NotFoundError("Item");
        await sql`update one_erp.items set archived_at = ${restore ? null : new Date()}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${itemId}`;
        if (restore) await indexItem(ctx, it);
        else await ctx.search.remove("item", itemId);
        await ctx.audit.log({ action: restore ? "erp.item.restored" : "erp.item.archived", targetType: "item", targetId: itemId });
        return { id: itemId, message: restore ? `${it.name} restored` : `${it.name} archived` };
      });
    },
  },
  "stock.opening": {
    permission: PERM.inventoryManage,
    description: "Add opening stock to an item at a cost (posts to Inventory against Opening balances). Fields: itemId, quantity, unitCost (or unitCostCents), locationId?, date?",
    run: async (ctx, i) => {
      const itemId = id(i, "itemId");
      const q = qtyInput(i, "quantity", "Quantity", { required: true, positive: true })!;
      return tx(ctx, async (sql) => {
        const books = await getBooks(sql, ctx);
        const it = await getItem(sql, ctx, itemId);
        if (!it) throw new NotFoundError("Item");
        if (it.kind !== "stock") throw new UserError("Services don't have stock");
        const cost = moneyField(i, "unitCost", books.baseCurrency, { label: "Cost per unit" }) ?? it.purchasePrice;
        const loc = await locationIdOrDefault(sql, ctx, idOrNull(i, "locationId"));
        const r = await addOpeningStock(sql, ctx, itemId, loc, q, cost, (dateField(i, "date") ?? (await today(ctx))) as IsoDay);
        await ctx.audit.log({ action: "erp.stock.opening", targetType: "item", targetId: itemId, data: { quantity: q, unitCost: cost, locationId: loc } });
        return { id: itemId, message: `Added ${fmtQty(q)} to stock`, data: { value: r.value } };
      });
    },
  },
  "stock.count": {
    permission: PERM.inventoryManage,
    description: "Set an item's stock at a location to the counted quantity (gains/losses post to Stock adjustments). Fields: itemId, counted, locationId?, date?, note?",
    run: async (ctx, i) => {
      const itemId = id(i, "itemId");
      const counted = qtyInput(i, "counted", "Counted quantity", { required: true })!;
      return tx(ctx, async (sql) => {
        const it = await getItem(sql, ctx, itemId);
        if (!it) throw new NotFoundError("Item");
        if (it.kind !== "stock") throw new UserError("Services don't have stock");
        const loc = await locationIdOrDefault(sql, ctx, idOrNull(i, "locationId"));
        const onDay = (dateField(i, "date") ?? (await today(ctx))) as IsoDay;
        const acc = await systemAccounts(sql, ctx);
        const r = await moveStock(sql, ctx, itemId, { kind: "count", locationId: loc, counted }, { day: onDay, sourceType: "count", sourceId: null, note: str(i, "note", { max: 500 }) || "Stock count" });
        if (r.qtyDelta === 0) return { id: itemId, message: "Count matches. Nothing changed.", data: { qtyDelta: 0, valueDelta: 0 } };
        await postAndLink(sql, ctx, postStockAdjustment(itemId, onDay, r.value, acc.inventory, acc.stockAdjustments), { itemId });
        await ctx.audit.log({ action: "erp.stock.counted", targetType: "item", targetId: itemId, data: { counted, qtyDelta: r.qtyDelta, valueDelta: r.value, locationId: loc } });
        return { id: itemId, message: `Count saved (${r.qtyDelta > 0 ? "+" : ""}${fmtQty(r.qtyDelta)})`, data: { qtyDelta: r.qtyDelta, valueDelta: r.value } };
      });
    },
  },
  "stock.transfer": {
    permission: PERM.inventoryManage,
    description: "Move stock of an item between two locations (no money change). Fields: itemId, fromLocationId, toLocationId, quantity, date?",
    run: async (ctx, i) => {
      const itemId = id(i, "itemId");
      const from = id(i, "fromLocationId", { label: "From" });
      const to = id(i, "toLocationId", { label: "To" });
      const q = qtyInput(i, "quantity", "Quantity", { required: true, positive: true })!;
      if (from === to) throw new UserError("Pick two different locations", [{ path: "toLocationId", message: "Same location" }]);
      return tx(ctx, async (sql) => {
        const it = await getItem(sql, ctx, itemId);
        if (!it) throw new NotFoundError("Item");
        if (it.kind !== "stock") throw new UserError("Services don't have stock");
        await locationIdOrDefault(sql, ctx, from, "From location");
        await locationIdOrDefault(sql, ctx, to, "To location");
        const onDay = (dateField(i, "date") ?? (await today(ctx))) as IsoDay;
        await moveStock(sql, ctx, itemId, { kind: "transfer", fromLocationId: from, toLocationId: to, qty: q }, { day: onDay, sourceType: "transfer", note: "Moved between locations" });
        await ctx.audit.log({ action: "erp.stock.transferred", targetType: "item", targetId: itemId, data: { from, to, quantity: q } });
        return { id: itemId, message: `Moved ${fmtQty(q)}` };
      });
    },
  },
  "location.save": {
    permission: PERM.inventoryManage,
    description: "Create or rename a stock location. Fields: id?, name, isDefault? (true makes it the default)",
    run: async (ctx, i) => {
      const locId = idOrNull(i, "id");
      const name = str(i, "name", { required: true, max: 100, label: "Name" });
      const makeDefault = String(i.isDefault ?? "") === "true" || String(i.isDefault ?? "") === "on" || i.isDefault === true;
      return tx(ctx, async (sql) => {
        const [dup] = await sql`select id from one_erp.stock_locations where workspace_id = ${ctx.workspace.id} and archived_at is null and lower(name) = lower(${name}) ${locId ? sql`and id <> ${locId}` : sql``}`;
        if (dup) throw new UserError(`There is already a location called ${name}`, [{ path: "name", message: "Already used" }]);
        const [any] = await sql`select 1 from one_erp.stock_locations where workspace_id = ${ctx.workspace.id} and archived_at is null and is_default limit 1`;
        let lid = locId;
        if (locId) {
          const [r] = await sql`update one_erp.stock_locations set name = ${name} where workspace_id = ${ctx.workspace.id} and id = ${locId} and archived_at is null returning id`;
          if (!r) throw new NotFoundError("Location");
        } else {
          const [r] = await sql`insert into one_erp.stock_locations (workspace_id, name, is_default) values (${ctx.workspace.id}, ${name}, false) returning id`;
          lid = String(r!.id);
        }
        if (makeDefault || !any) {
          await sql`update one_erp.stock_locations set is_default = (id = ${lid}) where workspace_id = ${ctx.workspace.id}`;
        }
        await ctx.audit.log({ action: locId ? "erp.location.updated" : "erp.location.created", targetType: "stock_location", targetId: lid!, data: { name, isDefault: makeDefault } });
        return { id: lid!, message: locId ? "Location saved" : `${name} added`, data: { id: lid } };
      });
    },
  },
  "location.archive": {
    permission: PERM.inventoryManage,
    description: "Archive an empty, non-default stock location. Fields: id",
    destructive: true,
    run: async (ctx, i) => {
      const locId = id(i, "id");
      return tx(ctx, async (sql) => {
        const [l] = await sql`select * from one_erp.stock_locations where workspace_id = ${ctx.workspace.id} and id = ${locId} and archived_at is null for update`;
        if (!l) throw new NotFoundError("Location");
        if (l.is_default) throw new UserError("Make another location the default first");
        const [s] = await sql`select 1 from one_erp.stock_levels where workspace_id = ${ctx.workspace.id} and location_id = ${locId} and on_hand <> 0 limit 1`;
        if (s) throw new UserError(`${String(l.name)} still has stock. Move it to another location first.`);
        await sql`update one_erp.stock_locations set archived_at = now() where workspace_id = ${ctx.workspace.id} and id = ${locId}`;
        await ctx.audit.log({ action: "erp.location.archived", targetType: "stock_location", targetId: locId });
        return { id: locId, message: `${String(l.name)} archived` };
      });
    },
  },
  "purchase_order.save": {
    permission: PERM.purchaseManage,
    description:
      "Create or update a draft purchase order. Fields: id? (draft only), partyId OR supplierName (+ supplierEmail) for a new supplier, orderDate?, expectedDate?, currency?, locationId? (deliver to), notes?, lines: [{ itemId?, description, quantity, unitPrice (cents), taxRateId? }], pricesIncludeTax?",
    run: savePo,
  },
  "purchase_order.send": {
    permission: PERM.purchaseManage,
    description: "Send a purchase order: mode=email (emails the supplier a PDF link; to? overrides the supplier email) or mode=mark (mark as sent without emailing). Fields: id, mode, to?",
    run: sendPo,
  },
  "purchase_order.receive": {
    permission: PERM.purchaseManage,
    description: "Receive items on a sent order (partial is fine). Stock goes up at the order price. Fields: id, lines: [{ lineId, quantity }] (or receipt: { <lineId>: qty }), locationId?, date?, fxRate? (foreign currency)",
    run: receive,
  },
  "purchase_order.create_bill": {
    permission: PERM.purchaseManage,
    description: "Create a draft bill (expense) for everything received but not yet billed on the order. Fields: id, fxRate?",
    run: createBill,
  },
  "purchase_order.close": {
    permission: PERM.purchaseManage,
    description: "Close a received or partly received order (nothing more is expected). Fields: id",
    run: (ctx, i) => closeOrCancel(ctx, i, "close"),
  },
  "purchase_order.cancel": {
    permission: PERM.purchaseManage,
    description: "Cancel a draft or sent order that has nothing received. Fields: id",
    destructive: true,
    run: (ctx, i) => closeOrCancel(ctx, i, "cancel"),
  },
};

