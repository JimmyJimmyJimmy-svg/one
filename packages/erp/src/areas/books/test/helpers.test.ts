import { test } from "node:test";
import assert from "node:assert/strict";
import { changePercent, previousPeriod, quarterStart, resolvePeriod } from "../period.ts";
import { CsvAmount, csvCell, csvFileName, toCsv } from "../csv.ts";

test("resolvePeriod: months, quarters, years", () => {
  assert.deepEqual(resolvePeriod("this-month", "2026-02-14", 1), { key: "this-month", from: "2026-02-01", to: "2026-02-28", label: "This month" });
  const lm = resolvePeriod("last-month", "2026-01-31", 1);
  assert.equal(lm.from, "2025-12-01");
  assert.equal(lm.to, "2025-12-31");
  assert.equal(resolvePeriod("this-quarter", "2026-05-20", 1).from, "2026-04-01");
  assert.equal(resolvePeriod("this-quarter", "2026-05-20", 1).to, "2026-06-30");
  assert.equal(resolvePeriod("last-quarter", "2026-02-01", 1).from, "2025-10-01");
  // fiscal year from April (UK)
  assert.equal(resolvePeriod("this-year", "2026-02-01", 4).from, "2025-04-01");
  assert.equal(resolvePeriod("this-year", "2026-02-01", 4).to, "2026-03-31");
  assert.equal(resolvePeriod("last-year", "2026-02-01", 1).from, "2025-01-01");
  assert.equal(quarterStart("2026-06-15", 7), "2026-04-01");
  assert.equal(quarterStart("2026-08-15", 7), "2026-07-01");
});

test("resolvePeriod: custom + fallbacks", () => {
  assert.equal(resolvePeriod("nope", "2026-03-10", 1).key, "this-month");
  const c = resolvePeriod("custom", "2026-03-10", 1, { from: "2026-03-05", to: "2026-01-02" });
  assert.equal(c.from, "2026-01-02");
  assert.equal(c.to, "2026-03-05");
  assert.equal(resolvePeriod("custom", "2026-03-10", 1, { from: "bad" }).key, "this-month");
  assert.equal(resolvePeriod("custom", "2026-03-10", 1, { from: "2026-03-01" }).to, "2026-03-10");
});

test("previousPeriod: whole months shift by month, others by days", () => {
  assert.deepEqual(previousPeriod({ from: "2026-03-01", to: "2026-03-31" }), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(previousPeriod({ from: "2026-04-01", to: "2026-06-30" }), { from: "2026-01-01", to: "2026-03-31" });
  assert.deepEqual(previousPeriod({ from: "2026-01-01", to: "2026-12-31" }), { from: "2025-01-01", to: "2025-12-31" });
  assert.deepEqual(previousPeriod({ from: "2026-03-05", to: "2026-03-14" }), { from: "2026-02-23", to: "2026-03-04" });
  assert.equal(changePercent(150, 100), 50);
  assert.equal(changePercent(50, -100), 150);
  assert.equal(changePercent(5, 0), null);
});

test("csv: quoting, formula guard, amounts", () => {
  assert.equal(csvCell('a "b", c'), '"a ""b"", c"');
  assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvCell("-12.50"), "-12.50");
  assert.equal(csvCell("-cmd"), "'-cmd");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(new CsvAmount(-123450, "USD")), "-1234.50");
  assert.equal(csvCell(new CsvAmount(500, "JPY")), "500");
  assert.equal(toCsv([["Account", "Amount"], ["Sales", new CsvAmount(100, "USD")]]), "Account,Amount\r\nSales,1.00\r\n");
  assert.equal(csvFileName("profit-and-loss", "2026-01-01", "2026-01-31"), "profit-and-loss_2026-01-01_2026-01-31.csv");
  assert.equal(csvFileName("trial balance", null, "2026-01-31"), "trial-balance_2026-01-31.csv");
});
