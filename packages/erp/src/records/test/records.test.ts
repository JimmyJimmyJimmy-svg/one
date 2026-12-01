/**
 * Contract 1.3.1 records: pure parts (merge, address, amounts, cursor) and the shape integrations relies on
 * (field keys = its neutral names, match keys exist, dependsOn points at registered types).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeFields } from "../shared.ts";
import { composeAddress, cursorOf, nextCursor } from "../master.ts";
import { oneAmounts, sourceAmounts } from "../documents.ts";
import { RECORDS } from "../index.ts";
import { parsePart } from "../taxes.ts";

test("three-way merge: take source when One unchanged, keep One when source unchanged, conflict when both changed", () => {
  const base = { a: "1", b: "1", c: "1" };
  const one = { a: "1", b: "2", c: "2" };
  const inc = { a: "9", b: "1", c: "3" };
  const r = mergeFields(base, one, inc);
  assert.deepEqual(r.patch, { a: "9" });
  assert.deepEqual(r.conflicts, [{ field: "c", one: "2", incoming: "3" }]);
  assert.deepEqual(mergeFields(base, one, inc, "take_incoming").patch, { a: "9", c: "3" });
});

test("first import fills empty fields only", () => {
  const r = mergeFields(undefined, { a: null, b: "x" }, { a: "1", b: "y" });
  assert.deepEqual(r.patch, { a: "1" });
  assert.equal(r.conflicts.length, 1);
});

test("address parts compose into one block; absent parts mean no change", () => {
  assert.equal(composeAddress({ address: "1 Main", city: "Oslo", postal_code: "0150", country: "Norway" }), "1 Main\nOslo 0150\nNorway");
  assert.equal(composeAddress({ name: "x" }), null);
});

test("line money compares across representations (account code vs id)", () => {
  const src = [{ description: "Work ", quantity: 2, unitAmountCents: 500, amountCents: 1000, account: "4000" }];
  const one = [{ description: "Work", net: 1000, gross: 1130 }];
  assert.equal(sourceAmounts(src), oneAmounts(one, false));
  assert.notEqual(sourceAmounts(src), oneAmounts(one, true));
});

test("cursor keeps microseconds and rejects junk", () => {
  const c = nextCursor([{ _ts: "2026-11-28 21:03:50.824974+00", id: "0ec952d2-a29d-44ff-9135-5661129c536a" }], 1)!;
  assert.deepEqual(cursorOf({ cursor: c, limit: 1 }), { after: "2026-11-28 21:03:50.824974+00", afterId: "0ec952d2-a29d-44ff-9135-5661129c536a" });
  assert.equal(nextCursor([], 1), null);
  assert.throws(() => cursorOf({ cursor: Buffer.from("x|y").toString("base64url"), limit: 1 }));
});

test("record types: registered in dependency order, match keys and dependsOn resolve, neutral field names", () => {
  assert.deepEqual(Object.keys(RECORDS), ["account", "tax_rate", "customer", "supplier", "item", "invoice", "bill", "payment"]);
  for (const [type, d] of Object.entries(RECORDS)) {
    const keys = d.fields.map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length, `${type}: duplicate field`);
    for (const mk of d.matchKeys ?? []) for (const k of mk) assert.ok(keys.includes(k), `${type}: match key ${k}`);
    for (const dep of d.dependsOn ?? []) assert.ok(dep.slice(4) in RECORDS && dep.startsWith("erp."), `${type}: dependsOn ${dep}`);
    assert.ok(d.upsert && d.list && d.removeImported, `${type}: all three functions`);
    assert.ok((d.batchSize ?? 200) <= 100, `${type}: batch size`);
    for (const f of d.fields) assert.doesNotMatch(f.label, /_|erp\./, "plain labels");
  }
  const has = (t: string, ks: string[]) => { const k = RECORDS[t]!.fields.map((f) => f.key); for (const x of ks) assert.ok(k.includes(x), `${t}.${x}`); };
  has("account", ["name", "code", "type", "active"]);
  has("customer", ["name", "email", "phone", "address", "city", "region", "postal_code", "country", "currency", "tax_id", "notes"]);
  has("item", ["name", "sku", "description", "unit_price_cents", "active"]);
  has("invoice", ["number", "counterparty_name", "issue_date", "due_date", "currency", "tax_cents", "total_cents", "balance_cents", "status"]);
  has("bill", ["number", "counterparty_name", "issue_date", "due_date", "currency", "total_cents", "status"]);
  has("payment", ["amount_cents", "currency", "date", "method"]);
  has("tax_rate", ["name", "rate_percent", "components", "active"]);
  assert.ok(RECORDS.invoice!.dependsOn!.includes("erp.tax_rate") && RECORDS.bill!.dependsOn!.includes("erp.tax_rate"), "documents wait for tax rates");
});

test("tax rate parts parse name + percent and refuse bad percents", () => {
  assert.deepEqual(parsePart("State 6.25", "x"), { name: "State", ratePercent: 6.25 });
  assert.deepEqual(parsePart("County: 1.5%", "x"), { name: "County", ratePercent: 1.5 });
  assert.deepEqual(parsePart("8.875", "NYC"), { name: "NYC", ratePercent: 8.875 });
  assert.deepEqual(parsePart("GST 5", "x"), { name: "GST", ratePercent: 5 });
  assert.throws(() => parsePart("State", "x"));
  assert.throws(() => parsePart("State 101", "x"));
  assert.throws(() => parsePart("State -1", "x"));
  assert.throws(() => parsePart("State 1.1234567", "x"));
});
