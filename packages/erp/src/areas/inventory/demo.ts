/**
 * Demo data for "Northwind Studio" (design + print studio): 2 locations, 8 items with opening stock, one received
 * and one sent purchase order, one item below its reorder point. Idempotent: skips when items exist.
 * Runs first in the demo order (inventory -> sales -> purchases -> people -> books) as the Automations agent.
 */
import type { ModuleContext } from "@one/contract";
import { tx } from "../../server/util.ts";
import { ops } from "./ops.ts";
import { poLines } from "./data.ts";

type DemoItem = { sku: string; name: string; kind: "stock" | "service"; unit: string; sale: number; buy: number; reorder?: number; opening?: number; description?: string };

const ITEMS: DemoItem[] = [
  { sku: "POS-A2", name: "Printed poster A2", kind: "stock", unit: "poster", sale: 2500, buy: 600, reorder: 20, opening: 35, description: "Giclée print on 200 gsm matte, A2" },
  { sku: "POS-A3", name: "Printed poster A3", kind: "stock", unit: "poster", sale: 1800, buy: 400, reorder: 20, opening: 60, description: "Giclée print on 200 gsm matte, A3" },
  { sku: "FRM-OAK-A2", name: "Oak frame A2", kind: "stock", unit: "frame", sale: 6500, buy: 2400, reorder: 5, opening: 12 },
  { sku: "FRM-BLK-A3", name: "Black frame A3", kind: "stock", unit: "frame", sale: 4500, buy: 1500, reorder: 5, opening: 18 },
  { sku: "PAP-MATTE", name: "Matte paper stock (100 sheets)", kind: "stock", unit: "pack", sale: 3000, buy: 1800, reorder: 10, opening: 14 },
  { sku: "INK-SET", name: "Ink cartridge set", kind: "stock", unit: "set", sale: 12000, buy: 7000, reorder: 3, opening: 2 },
  { sku: "SRV-DESIGN", name: "Design hour", kind: "service", unit: "hour", sale: 9500, buy: 0 },
  { sku: "SRV-HANG", name: "Framing and hanging", kind: "service", unit: "job", sale: 4000, buy: 0 },
];

export async function inventoryDemo(ctx: ModuleContext): Promise<void> {
  const [existing] = await tx(ctx, (sql) => sql`select 1 from one_erp.items where workspace_id = ${ctx.workspace.id} limit 1`);
  if (existing) return;
  const run = (op: string, input: Record<string, unknown>) => ops[op]!.run(ctx, input);

  await run("location.save", { name: "Warehouse" });
  const ids: Record<string, string> = {};
  for (const it of ITEMS) {
    const r = await run("item.save", {
      sku: it.sku, name: it.name, kind: it.kind, unit: it.unit, description: it.description ?? "",
      salePriceCents: it.sale, purchasePriceCents: it.buy,
      ...(it.reorder !== undefined ? { reorderPoint: it.reorder } : {}),
      ...(it.opening ? { openingQty: it.opening, openingCostCents: it.buy } : {}),
    });
    ids[it.sku] = r.id!;
  }

  // Received order from the paper supplier
  const po1 = await run("purchase_order.save", {
    supplierName: "Paper & Pulp Co.", supplierEmail: "orders.paperpulp@example.com",
    lines: [
      { itemId: ids["POS-A2"], description: "Printed poster A2", quantity: 20, unitPrice: 600 },
      { itemId: ids["PAP-MATTE"], description: "Matte paper stock (100 sheets)", quantity: 6, unitPrice: 1800 },
    ],
    notes: "Please deliver to the back door.",
  });
  await run("purchase_order.send", { id: po1.id, mode: "mark" });
  const lines1 = await tx(ctx, (sql) => poLines(sql, ctx, po1.id!));
  await run("purchase_order.receive", { id: po1.id, lines: lines1.map((l) => ({ lineId: l.id, quantity: l.quantity })) });

  // Sent order for frames, still to arrive
  const po2 = await run("purchase_order.save", {
    supplierName: "Hartley Frames Ltd", supplierEmail: "sales.hartley@example.com",
    lines: [
      { itemId: ids["FRM-OAK-A2"], description: "Oak frame A2", quantity: 10, unitPrice: 2400 },
      { itemId: ids["FRM-BLK-A3"], description: "Black frame A3", quantity: 10, unitPrice: 1500 },
    ],
  });
  await run("purchase_order.send", { id: po2.id, mode: "mark" });
}
