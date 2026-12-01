/**
 * ERP area "inventory": items, stock per location, counts/transfers, purchase orders (draft -> send -> receive ->
 * bill). Routes under "inventory/..."; ops item.*, stock.*, location.*, purchase_order.*.
 */
import type { AgentTool, ModuleContext } from "@one/contract";
import { opTool, type Area } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { getBooks, taxRatesById } from "../../server/books.ts";
import { pdfResponse } from "../../server/pdf.ts";
import { isUuid, NotFoundError, tx, type Input } from "../../server/util.ts";
import { json } from "../../server/http.ts";
import { money, qty } from "../../ui/fmt.ts";
import { billsForPo, findItem, getPo, itemDetail, listItems, listLocations, listPos, poLines, poTotals } from "./data.ts";
import { itemTab } from "./helpers.ts";
import { ops, poPdf } from "./ops.ts";
import { inventoryRouter } from "./pages.tsx";
import { inventoryDemo } from "./demo.ts";

async function stockSummary(ctx: ModuleContext, itemId: string) {
  return tx(ctx, async (sql) => {
    const d = await itemDetail(sql, ctx, itemId);
    const books = await getBooks(sql, ctx);
    return {
      id: d.item.id,
      sku: d.item.sku,
      name: d.item.name,
      kind: d.item.kind,
      unit: d.item.unit,
      onHand: d.onHand,
      reorderPoint: d.item.reorderPoint,
      low: d.low,
      currency: books.baseCurrency,
      stockValueCents: d.item.stockValue,
      averageCostCents: d.averageCost,
      salePriceCents: d.item.salePrice,
      purchasePriceCents: d.item.purchasePrice,
      byLocation: d.levels,
      lastSupplier: d.lastSupplier,
      url: ctx.href("inventory", "items", d.item.id),
    };
  });
}

const checkStock: AgentTool = {
  id: "erp.check_stock",
  description: "Check how much of an item is in stock (total and per location), its value and whether it is low. Input: { sku } or { name }.",
  inputSchema: { type: "object", properties: { sku: { type: "string" }, name: { type: "string" } } },
  permission: PERM.inventoryView,
  destructive: false,
  run: async (input, ctx) => {
    ctx.requirePermission(PERM.inventoryView);
    const i = (input ?? {}) as { sku?: string; name?: string };
    const needle = String(i.sku ?? i.name ?? "").trim();
    if (!needle) return { found: false, error: "Give a sku or a name" };
    const it = await tx(ctx, (sql) => findItem(sql, ctx, needle));
    if (!it) return { found: false, error: `No item matches "${needle}"` };
    return { found: true, item: await stockSummary(ctx, it.id) };
  },
};

const createPo = ops["purchase_order.save"]!;

export const inventory: Area = {
  id: "inventory",
  pages: { inventory: inventoryRouter },
  ops,
  reads: {
    "inventory/items": async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.inventoryView);
      if (rest[0] && !isUuid(rest[0])) throw new NotFoundError("Item");
      if (rest[0]) return stockSummary(ctx, rest[0]).then(async (s) => ({ ...s, movements: (await tx(ctx, (sql) => itemDetail(sql, ctx, rest[0]!))).movements }));
      return tx(ctx, async (sql) => {
        const books = await getBooks(sql, ctx);
        const items = await listItems(sql, ctx, { tab: itemTab(query.get("status") ?? undefined), q: query.get("q") });
        return {
          currency: books.baseCurrency,
          items: items.map((i) => ({
            id: i.id, sku: i.sku, name: i.name, kind: i.kind, unit: i.unit, onHand: i.onHand, reorderPoint: i.reorderPoint, low: i.low,
            stockValueCents: i.stockValue, salePriceCents: i.salePrice, purchasePriceCents: i.purchasePrice, archived: i.archived, url: ctx.href("inventory", "items", i.id),
          })),
        };
      });
    },
    "inventory/locations": async ({ ctx }) => {
      ctx.requirePermission(PERM.inventoryView);
      return { locations: await tx(ctx, (sql) => listLocations(sql, ctx)) };
    },
    "inventory/purchase-orders": async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.purchaseManage);
      return tx(ctx, async (sql) => {
        if (rest[0]) {
          if (!isUuid(rest[0])) throw new NotFoundError("Purchase order");
          const po = await getPo(sql, ctx, rest[0]);
          if (!po) throw new NotFoundError("Purchase order");
          const lines = await poLines(sql, ctx, po.id);
          const t = poTotals(po, lines, await taxRatesById(sql, ctx));
          return { ...po, pricesIncludeTax: t.inclusive, subtotalCents: t.subtotal, taxCents: t.taxTotal, totalCents: t.total, lines, bills: await billsForPo(sql, ctx, po.id), url: ctx.href("inventory", "purchase-orders", po.id) };
        }
        return { purchaseOrders: (await listPos(sql, ctx, { status: query.get("status"), q: query.get("q") })).map((p) => ({ ...p, totalCents: p.total, url: ctx.href("inventory", "purchase-orders", p.id) })) };
      });
    },
  },
  raw: {
    "inventory/po-pdf": async (_req, { ctx, rest }) => {
      ctx.requirePermission(PERM.purchaseManage);
      if (!rest[0] || !isUuid(rest[0])) return json(404, { error: "Not found" });
      const { bytes, filename } = await tx(ctx, (sql) => poPdf(sql, ctx, rest[0]!));
      return pdfResponse(bytes, filename);
    },
  },
  publicApi: {
    // Link emailed to the supplier: signed token, no sign-in.
    "purchase-order-pdf": async (_req, { ctx, rest }) => {
      const p = ctx.tokens.verify<{ po: string }>(rest[0] ?? "", "po_pdf");
      if (!p?.po || !isUuid(p.po)) return json(404, { error: "This link is not valid or has expired" });
      if (!(await ctx.rateLimit(`po-pdf:${p.po}`, 60, 3600))) return json(429, { error: "Too many requests. Try again later." });
      const sys = await ctx.elevate("verified purchase order PDF link");
      const { bytes, filename } = await tx(sys, (sql) => poPdf(sql, sys, p.po));
      return pdfResponse(bytes, filename);
    },
  },
  tools: [
    checkStock,
    opTool(
      "create_purchase_order",
      createPo,
      {
        type: "object",
        required: ["lines"],
        properties: {
          partyId: { type: "string", description: "Existing supplier id" },
          supplierName: { type: "string", description: "Name of a new or existing supplier (used when partyId is empty)" },
          supplierEmail: { type: "string" },
          expectedDate: { type: "string", description: "YYYY-MM-DD" },
          currency: { type: "string" },
          locationId: { type: "string", description: "Deliver to (default location when empty)" },
          notes: { type: "string" },
          lines: {
            type: "array",
            items: {
              type: "object",
              properties: { itemId: { type: "string" }, description: { type: "string" }, quantity: { type: "number" }, unitPrice: { type: "integer", description: "cents" }, taxRateId: { type: "string" } },
            },
          },
        },
      },
      async (ctx, input: Input) => {
        ctx.requirePermission(PERM.purchaseManage);
        const { id: _ignored, ...rest } = input;
        const r = await createPo.run(ctx, rest);
        return { ...r, url: r.id ? ctx.href("inventory", "purchase-orders", r.id) : undefined, message: "Draft purchase order created. It is not sent until a person sends it." };
      },
    ),
  ],
  entities: {
    item: async (itemId, ctx) => {
      if (!ctx.can(PERM.inventoryView) || !isUuid(itemId)) return null;
      try {
        const s = await stockSummary(ctx, itemId);
        return {
          title: s.name,
          subtitle: s.sku,
          icon: "package",
          status: s.kind === "service" ? { label: "Service", tone: "neutral" } : s.low ? { label: "Low stock", tone: "warning" } : { label: "In stock", tone: "success" },
          fields: [
            ...(s.kind === "stock" ? [{ label: "On hand", value: `${qty(s.onHand)} ${s.unit}${s.onHand === 1 ? "" : "s"}` }, { label: "Value", value: money(s.stockValueCents, s.currency) }] : []),
            { label: "Sale price", value: money(s.salePriceCents, s.currency) },
          ],
          url: s.url,
        };
      } catch (e) {
        if (e instanceof NotFoundError) return null;
        throw e;
      }
    },
  },
  demo: inventoryDemo,
};
