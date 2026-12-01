import { test } from "node:test";
import assert from "node:assert/strict";
import { allocate, applyBps, convert, currencyExponent, formatMinor, mulDivRound, multiplyQty, parseMajor, toScaled } from "../money.ts";
import { computeLineTax, type TaxRate } from "../tax.ts";
import { computeTotals, validateDocument, type DocLineInput } from "../documents.ts";
import { addMonths, businessDays, diffDays, fiscalYearStart, isIsoDay, startOfWeek } from "../dates.ts";

test("mulDivRound rounds half away from zero, exactly", () => {
  assert.equal(mulDivRound(5, 1, 2), 3);
  assert.equal(mulDivRound(-5, 1, 2), -3);
  assert.equal(mulDivRound(4, 1, 2), 2);
  assert.equal(mulDivRound(1, 1, 3), 0);
  assert.equal(mulDivRound(2, 1, 3), 1);
  assert.equal(mulDivRound(9_000_000_000_000, 3, 7), 3_857_142_857_143);
  assert.equal(Object.is(mulDivRound(-1, 1, 3), -0), false);
});

test("toScaled avoids float noise", () => {
  assert.equal(toScaled(0.1 + 0.2, 2), 30n);
  assert.equal(toScaled("1.005", 2), 101n);
  assert.equal(toScaled(1.005, 2), 101n); // String(1.005) === "1.005"
  assert.equal(toScaled("-2.5", 0), -3n);
  assert.equal(toScaled(1e-7, 8), 10n);
  assert.throws(() => toScaled("abc", 2));
});

test("quantities, discounts, currency exponents", () => {
  assert.equal(multiplyQty(1999, 1.5), 2999); // 29.985 -> 29.99
  assert.equal(multiplyQty(333, "0.3333"), 111);
  assert.equal(applyBps(10000, 1250), 1250);
  assert.equal(currencyExponent("JPY"), 0);
  assert.equal(currencyExponent("KWD"), 3);
  assert.equal(currencyExponent("CAD"), 2);
  assert.equal(formatMinor(-1234, "USD"), "-12.34");
  assert.equal(formatMinor(5, "USD"), "0.05");
  assert.equal(formatMinor(1234, "JPY"), "1234");
  assert.equal(parseMajor("12.34", "USD"), 1234);
});

test("fx conversion honours exponents", () => {
  assert.equal(convert(10000, "1.35", "USD", "CAD"), 13500);
  assert.equal(convert(10000, 0.0091, "JPY", "USD"), 9100); // ¥10,000 -> $91.00
  assert.equal(convert(9100, 109.89, "USD", "JPY"), 10000); // $91 -> ¥10,000 (rounded)
  assert.equal(convert(777, 3, "USD", "USD"), 777);
  assert.throws(() => convert(100, 0, "USD", "CAD"));
});

test("allocate sums exactly and is fair", () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(-100, [1, 1, 1]), [-34, -33, -33]);
  assert.deepEqual(allocate(0, [0, 0]), [0, 0]);
  assert.deepEqual(allocate(10, [3, 0, 7]), [3, 0, 7]);
  for (let i = 0; i < 300; i++) {
    const w = Array.from({ length: 1 + (i % 7) }, (_, k) => ((i * 31 + k * 17) % 997) + 1);
    const t = ((i * 7919) % 200001) - 100000;
    const parts = allocate(t, w);
    assert.equal(parts.reduce((a, b) => a + b, 0), t);
  }
});

const GST: TaxRate = { id: "gst", name: "GST", components: [{ id: "gst", name: "GST", ratePercent: 5, accountId: "tax" }] };
const QC: TaxRate = { id: "qc", name: "GST+QST", components: [{ id: "gst", name: "GST", ratePercent: 5, accountId: "tax" }, { id: "qst", name: "QST", ratePercent: 9.975, accountId: "qst" }] };
const VAT: TaxRate = { id: "vat", name: "VAT 20%", components: [{ id: "vat", name: "VAT", ratePercent: 20, accountId: "tax" }] };

test("line tax exclusive and inclusive", () => {
  assert.deepEqual(computeLineTax(10000, GST, false), { net: 10000, tax: 500, gross: 10500, components: [{ componentId: "gst", amount: 500 }] });
  const qc = computeLineTax(10000, QC, false);
  assert.equal(qc.tax, 500 + 998); // 9.975% of 100.00 = 9.975 -> 9.98
  assert.equal(qc.gross, 11498);
  const inc = computeLineTax(1200, VAT, true);
  assert.deepEqual([inc.net, inc.tax, inc.gross], [1000, 200, 1200]);
  for (const g of [1, 99, 1001, 11498, 123457]) {
    const r = computeLineTax(g, QC, true);
    assert.equal(r.net + r.tax, g);
    assert.equal(r.components.reduce((a, c) => a + c.amount, 0), r.tax);
  }
  assert.deepEqual(computeLineTax(500, null, false), { net: 500, tax: 0, gross: 500, components: [] });
});

test("document totals with per-line rounding and multiple rates", () => {
  const rates = new Map([["gst", GST], ["qc", QC]]);
  const lines: DocLineInput[] = [
    { description: "A", quantity: 3, unitPrice: 333, taxRateId: "gst", accountId: "sales" },
    { description: "B", quantity: 1, unitPrice: 10000, discountBps: 1000, taxRateId: "qc", accountId: "sales" },
    { description: "C", quantity: 2, unitPrice: 250, accountId: "services" },
  ];
  const t = computeTotals(lines, rates, false);
  assert.equal(t.lines[0]!.net, 999);
  assert.equal(t.lines[0]!.tax, 50); // 49.95 -> 50
  assert.equal(t.lines[1]!.net, 9000);
  assert.equal(t.lines[1]!.tax, 450 + 898); // 897.75 -> 898
  assert.equal(t.subtotal, 999 + 9000 + 500);
  assert.equal(t.total, t.subtotal + t.taxTotal);
  const gstRow = t.taxes.find((x) => x.taxRateId === "gst")!;
  assert.deepEqual([gstRow.base, gstRow.amount], [999, 50]);
  assert.equal(t.taxes.length, 3);
  assert.throws(() => computeTotals([{ ...lines[0]!, taxRateId: "nope" }], rates, false));
});

test("document validation", () => {
  const ok = validateDocument({ kind: "invoice", currency: "CAD", issueDate: "2026-11-20", dueDate: "2026-12-20", partyId: "p", lines: [{ description: "x", quantity: 1, unitPrice: 100, accountId: "a" }] }, true);
  assert.deepEqual(ok, []);
  const bad = validateDocument({ kind: "invoice", currency: "cad", issueDate: "2026-11-20", dueDate: "2026-11-01", lines: [{ description: "", quantity: 0, unitPrice: -1, accountId: "" }] }, true);
  const paths = bad.map((i) => i.path).sort();
  assert.deepEqual(paths, ["currency", "dueDate", "lines.0.accountId", "lines.0.description", "lines.0.quantity", "lines.0.unitPrice", "partyId"]);
  assert.deepEqual(validateDocument({ kind: "invoice", currency: "CAD", issueDate: "2026-11-20", lines: [] }, false), []);
});

test("dates", () => {
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2028-01-31", 1), "2028-02-29");
  assert.equal(addMonths("2026-01-31", 2, 31), "2026-03-31");
  assert.equal(addMonths("2026-11-15", -12), "2025-11-15");
  assert.equal(diffDays("2026-03-01", "2026-02-01"), 28);
  assert.equal(businessDays("2026-11-16", "2026-11-22"), 5);
  assert.equal(businessDays("2026-11-16", "2026-11-22", ["2026-11-18"]), 4);
  assert.equal(startOfWeek("2026-11-20"), "2026-11-16");
  assert.equal(startOfWeek("2026-11-20", 0), "2026-11-15");
  assert.equal(fiscalYearStart("2026-03-31", 4), "2025-04-01");
  assert.equal(fiscalYearStart("2026-04-01", 4), "2026-04-01");
  assert.ok(!isIsoDay("2026-02-30"));
});
