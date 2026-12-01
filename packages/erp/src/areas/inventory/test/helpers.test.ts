import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanSku, inferInclusive, isLow, parseQty, parseReceipt, pickSupplier, receiptUnitCost, remainingQty, reorderQty, unbilledQty, itemTab, ReceiptInputError } from "../helpers.ts";
import type { TaxRate } from "../../../domain/tax.ts";

const gst: TaxRate = { id: "t", name: "GST 10%", components: [{ id: "g", name: "GST", ratePercent: 10, accountId: "a" }] as TaxRate["components"] };
const rates = new Map([["t", gst]]);

test("isLow: at or below reorder point; null reorder never low", () => {
  assert.equal(isLow(5, 5), true);
  assert.equal(isLow(5.0001, 5), false);
  assert.equal(isLow(0, null), false);
});

test("reorderQty brings stock to twice the reorder point, at least 1", () => {
  assert.equal(reorderQty(2, 3), 4);
  assert.equal(reorderQty(10, 5), 1);
  assert.equal(reorderQty(0, 0), 1);
  assert.equal(reorderQty(1.5, 3), 5);
});

test("pickSupplier picks the most common, ignores empties", () => {
  assert.equal(pickSupplier(["a", "b", "b", null]), "b");
  assert.equal(pickSupplier([null, undefined]), null);
  assert.equal(pickSupplier(["a", "b"]), "a");
});

test("parseReceipt accepts lines, receipt map, and form fields", () => {
  assert.deepEqual(parseReceipt({ lines: [{ lineId: "x", quantity: 3 }, { lineId: "y", quantity: 0 }] }), { x: 3 });
  assert.deepEqual(parseReceipt({ lines: JSON.stringify([{ lineId: "x", quantity: "2" }]) }), { x: 2 });
  assert.deepEqual(parseReceipt({ receipt: { x: 1.5 } }), { x: 1.5 });
  assert.deepEqual(parseReceipt({ qty_a: "4", qty_b: "", other: "9" }), { a: 4 });
  assert.throws(() => parseReceipt({ qty_a: "-1" }), ReceiptInputError);
  assert.throws(() => parseReceipt({ qty_a: "abc" }), ReceiptInputError);
  assert.throws(() => parseReceipt({ lines: [{ quantity: 1 }] }), ReceiptInputError);
});

test("unbilled and remaining never go negative", () => {
  assert.equal(unbilledQty(5, 3), 2);
  assert.equal(unbilledQty(3, 5), 0);
  assert.equal(remainingQty(5, 3), 2);
  assert.equal(remainingQty(5, 6), 0);
  assert.equal(unbilledQty(0.3, 0.1), 0.2);
});

test("receiptUnitCost strips tax and converts currency", () => {
  assert.equal(receiptUnitCost(1100, gst, true, 1, "USD", "USD"), 1000);
  assert.equal(receiptUnitCost(1000, gst, false, 1, "USD", "USD"), 1000);
  assert.equal(receiptUnitCost(1000, null, false, "1.5", "EUR", "USD"), 1500);
});

test("inferInclusive recovers the tax mode from the stored total", () => {
  const lines = [{ description: "x", quantity: 2, unitPrice: 1100, taxRateId: "t", accountId: "-" }];
  assert.equal(inferInclusive(lines, rates, 2200), true);
  assert.equal(inferInclusive(lines, rates, 2420), false);
  assert.equal(inferInclusive([{ ...lines[0]!, taxRateId: null }], rates, 2200), false);
});

test("parseQty, cleanSku, itemTab", () => {
  assert.equal(parseQty(""), null);
  assert.equal(parseQty("2.5"), 2.5);
  assert.ok(Number.isNaN(parseQty("-1")!));
  assert.ok(Number.isNaN(parseQty("0", { positive: true })!));
  assert.ok(Number.isNaN(parseQty("1.00001")!));
  assert.equal(cleanSku("  POS  A2 "), "POS-A2");
  assert.equal(itemTab("low"), "low");
  assert.equal(itemTab("nope"), "");
});

import { billedByLine } from "../helpers.ts";
test("billedByLine matches by item, else description, in PO order, capped at ordered", () => {
  const po = [
    { id: "a", itemId: "i1", description: "Poster", quantity: 5 },
    { id: "b", itemId: "i1", description: "Poster again", quantity: 3 },
    { id: "c", itemId: null, description: "Delivery", quantity: 1 },
  ];
  assert.deepEqual(billedByLine(po, []), { a: 0, b: 0, c: 0 });
  assert.deepEqual(billedByLine(po, [{ itemId: "i1", description: "x", quantity: 6 }, { itemId: null, description: " delivery ", quantity: 1 }, { itemId: null, description: "Rounding", quantity: 1 }]), { a: 5, b: 1, c: 1 });
  assert.deepEqual(billedByLine(po, [{ itemId: null, description: "Poster", quantity: 2 }]), { a: 0, b: 0, c: 0 });
});
