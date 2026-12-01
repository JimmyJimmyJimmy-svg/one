import { test } from "node:test";
import assert from "node:assert/strict";
import { approverIds, daysWithin, isFormer, monthBounds, monthGrid, parseAmountRows, parseStandingRows, policyBalance, standingValue, weekDays, weekParam } from "../lib.ts";

test("weekDays / weekParam are Monday based", () => {
  assert.deepEqual(weekDays("2026-11-20"), ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22"]);
  assert.equal(weekParam("2026-11-22", "2026-01-01"), "2026-11-16");
  assert.equal(weekParam("junk", "2026-11-20"), "2026-11-16");
});

test("monthBounds + monthGrid", () => {
  const m = monthBounds("2026-02", "2026-11-20");
  assert.deepEqual([m.start, m.end, m.prev, m.next], ["2026-02-01", "2026-02-28", "2026-01", "2026-03"]);
  assert.equal(monthBounds("2026-13", "2026-11-20").month, "2026-11");
  assert.equal(monthBounds("2026-12", "x").next, "2027-01");
  const g = monthGrid(m.start, m.end);
  assert.equal(g[0]![6], "2026-02-01"); // Feb 1 2026 is a Sunday
  assert.equal(g[0]![0], null);
  assert.ok(g.every((w) => w.length === 7));
});

test("isFormer and daysWithin", () => {
  assert.equal(isFormer({ archivedAt: null, endDate: null }, "2026-11-20"), false);
  assert.equal(isFormer({ archivedAt: null, endDate: "2026-11-19" }, "2026-11-20"), true);
  assert.equal(isFormer({ archivedAt: null, endDate: "2026-11-20" }, "2026-11-20"), false);
  assert.deepEqual(daysWithin("2026-10-30", "2026-11-02", "2026-11-01", "2026-11-30"), ["2026-11-01", "2026-11-02"]);
  assert.deepEqual(daysWithin("2026-10-01", "2026-10-02", "2026-11-01", "2026-11-30"), []);
});

test("approverIds: owner/admin users + manager, agents not counted", () => {
  const ids = approverIds(
    [{ id: "o", kind: "user", roleId: "owner" }, { id: "a", kind: "agent", roleId: "admin" }, { id: "m", kind: "user", roleId: "member" }],
    "m",
  );
  assert.deepEqual(ids.sort(), ["m", "o"]);
  assert.deepEqual(approverIds([{ id: "o", kind: "user", roleId: "owner" }], "o"), ["o"]);
});

test("policyBalance: accrual, carry-over cap, usage", () => {
  const pol = { id: "p", name: "Vacation", daysPerYear: 24, carryOverMax: 5 };
  const b = policyBalance(pol, { startDate: "2020-01-01", endDate: null }, "2026-11-20", { used: 3, pending: 2 }, { used: 10, pending: 0 });
  // 10 full months accrued (Nov not finished) = 20; last year 24-10 = 14 left, capped at 5
  assert.equal(b.accrued, 20);
  assert.equal(b.carriedOver, 5);
  assert.equal(b.available, 20);
  const newbie = policyBalance(pol, { startDate: "2026-11-01", endDate: null }, "2026-11-20", { used: 0, pending: 0 }, { used: 0, pending: 0 });
  assert.equal(newbie.carriedOver, 0);
  assert.equal(newbie.accrued, 0);
});

test("parseStandingRows: form rows with % or amount, and agent JSON", () => {
  const rows = parseStandingRows({ deductions_label_0: "Tax", deductions_value_0: "15%", deductions_label_1: "Union", deductions_value_1: "12.50", deductions_label_2: "", deductions_value_2: "" }, "deductions", "USD");
  assert.deepEqual(rows, [{ label: "Tax", bps: 1500 }, { label: "Union", fixed: 1250 }]);
  assert.deepEqual(parseStandingRows({ deductions: [{ label: "Tax", bps: 1000 }] }, "deductions", "USD"), [{ label: "Tax", bps: 1000 }]);
  assert.throws(() => parseStandingRows({ x_label_0: "", x_value_0: "5%" }, "x", "USD"));
  assert.throws(() => parseStandingRows({ x_label_0: "Tax", x_value_0: "150%" }, "x", "USD"));
  assert.throws(() => parseStandingRows({ x: [{ label: "Tax" }] }, "x", "USD"));
  assert.equal(standingValue({ label: "T", bps: 1500 }, (m) => String(m)), "15%");
  assert.equal(standingValue({ label: "T", fixed: 1250 }, (m) => (m / 100).toFixed(2)), "12.50");
});

test("parseAmountRows: payslip lines", () => {
  assert.deepEqual(parseAmountRows({ d_label_0: "Tax", d_amount_0: "750.00" }, "d", "USD"), [{ label: "Tax", amount: 75000 }]);
  assert.deepEqual(parseAmountRows({ d: JSON.stringify([{ label: "Tax", amount: 100 }]) }, "d", "USD"), [{ label: "Tax", amount: 100 }]);
  assert.throws(() => parseAmountRows({ d: [{ label: "Tax", amount: -1 }] }, "d", "USD"));
});
