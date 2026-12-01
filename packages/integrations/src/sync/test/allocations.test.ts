import { test } from "node:test";
import assert from "node:assert/strict";
import { mapRecord } from "../../providers/quickbooks/client.ts";
import { planUpserts, absorbResults } from "../engine.ts";
import { resolveAllocations } from "../runner.ts";
import type { RecordLink } from "../engine.ts";

test("QuickBooks payment -> allocations per linked invoice with the line amount", () => {
  const r = mapRecord("payment", { Id: "55", TotalAmt: 150, TxnDate: "2026-11-01", CustomerRef: { value: "7" }, MetaData: { LastUpdatedTime: "2026-11-01T10:00:00Z" },
    Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "130", TxnType: "Invoice" }] }, { Amount: 50, LinkedTxn: [{ TxnId: "131", TxnType: "Invoice" }] }, { Amount: 5, LinkedTxn: [{ TxnId: "9", TxnType: "CreditMemo" }] }] });
  assert.deepEqual(r.allocations, [{ targetKind: "invoice", externalId: "130", amountCents: 10000 }, { targetKind: "invoice", externalId: "131", amountCents: 5000 }]);
});

test("allocations: planned with provider ids, resolved to One ids, unknown documents left out, hash stable", async () => {
  const rec = { kind: "payment" as const, externalId: "p1", updatedAt: null, fields: { amount_cents: 15000 }, allocations: [{ targetKind: "invoice" as const, externalId: "130", amountCents: 10000 }, { targetKind: "invoice" as const, externalId: "999", amountCents: 5000 }] };
  const plan = planUpserts([rec], new Map(), {}, new Set(["amount_cents"]));
  assert.deepEqual(plan.rows[0]!.allocations, [{ target: "erp.invoice", document: "130", amountMinor: 10000 }, { target: "erp.invoice", document: "999", amountMinor: 5000 }]);
  const store = { links: async (kind: string, ids: string[]) => new Map<string, RecordLink>(kind === "invoice" ? ids.filter((i) => i === "130").map((i) => [i, { recordId: "inv-uuid-130", lastValues: {}, valuesHash: "x" }]) : []) };
  const [sent] = await resolveAllocations(plan.rows, store);
  assert.deepEqual(sent!.allocations, [{ target: "erp.invoice", document: "inv-uuid-130", amountMinor: 10000 }]);
  // the link hash is computed from the plan row (provider ids), so the next identical page is "unchanged"
  const res = absorbResults(plan, { results: [{ key: "p1", status: "created", id: "pay-1" }] });
  const links = new Map(res.links.map((l) => [l.externalId, { recordId: l.recordId, lastValues: l.lastValues, valuesHash: l.valuesHash }]));
  assert.deepEqual(planUpserts([rec], links, {}, new Set(["amount_cents"])).unchanged, ["p1"]);
  // a changed allocation amount is a change
  assert.equal(planUpserts([{ ...rec, allocations: [{ ...rec.allocations[0]!, amountCents: 9000 }] }], links, {}, new Set(["amount_cents"])).rows.length, 1);
});

test("runner: a payment sent with an allocation left out is resent once its invoice is linked (checker M3)", async () => {
  const { runStep, memoryStore } = await import("../runner.ts");
  const { newStream } = await import("../engine.ts");
  const store = memoryStore();
  const pay = { kind: "payment" as const, externalId: "p1", updatedAt: "2026-11-01T00:00:00Z", fields: { amount_cents: 100 }, allocations: [{ targetKind: "invoice" as const, externalId: "inv9", amountCents: 100 }] };
  const client = { provider: "x", name: "X", kinds: ["payment"] as const, testConnection: async () => ({ account: "a", sandbox: true }), fetchPage: async () => ({ records: [pay], nextCursor: null }) };
  const sent: unknown[] = [];
  const upsert = async (_r: string, input: { rows: { key: string; allocations?: unknown[] }[] }) => { sent.push(input.rows[0]!.allocations); return { results: input.rows.map((r) => ({ key: r.key, status: (sent.length === 1 ? "created" : "updated") as "created", id: "pay-1" })) }; };
  const base = { client: client as never, provider: "x", connectionId: "c", kind: "payment" as const, recordRef: "erp.payment" as const, mapping: {}, destKeys: new Set(["amount_cents"]), conflictPolicy: "keep_one" as const, store, upsert: upsert as never };
  const r1 = await runStep({ ...base, state: newStream() });
  assert.deepEqual(sent[0], []);
  // the invoice arrives later
  await store.saveLinks("invoice", "erp.invoice", [{ externalId: "inv9", recordId: "inv-uuid-9", lastValues: {}, valuesHash: "h" }], new Set(["inv9"]));
  await runStep({ ...base, state: { ...r1.state, nextRunAt: null } });
  assert.deepEqual(sent[1], [{ target: "erp.invoice", document: "inv-uuid-9", amountMinor: 100 }]);
  // check A B1: the invoice the payment was applied to counts as written by this sync now (its link is touched)
  assert.deepEqual(store.touched, ["inv-uuid-9"]);
});

test("field refs: invoice customer, bill supplier, payment account resolved to One ids through links; unknown left out", async () => {
  const { resolveFieldRefs, memoryStore } = await import("../runner.ts");
  const store = memoryStore();
  await store.saveLinks("customer", "erp.customer", [{ externalId: "C1", recordId: "one-cust-1", lastValues: {}, valuesHash: "h" }], new Set());
  await store.saveLinks("vendor", "erp.supplier", [{ externalId: "V1", recordId: "one-sup-1", lastValues: {}, valuesHash: "h" }], new Set());
  await store.saveLinks("account", "erp.account", [{ externalId: "35", recordId: "one-bank", lastValues: {}, valuesHash: "h" }], new Set());
  const dest = new Set(["customer", "supplier", "account", "number", "counterparty_name"]);
  const out = await resolveFieldRefs([
    { kind: "invoice", externalId: "i1", updatedAt: null, fields: { number: "1", counterparty_external_id: "C1" } },
    { kind: "invoice", externalId: "i2", updatedAt: null, fields: { number: "2", counterparty_external_id: "C9", counterparty_name: "Nine" } },
    { kind: "bill", externalId: "b1", updatedAt: null, fields: { number: "B", counterparty_external_id: "V1" } },
    { kind: "payment", externalId: "p1", updatedAt: null, fields: { amount_cents: 100, account_external_id: "35" } },
  ], store, dest);
  assert.equal(out[0]!.fields.customer, "one-cust-1");
  assert.equal(out[1]!.fields.customer, undefined);
  assert.equal(out[2]!.fields.supplier, "one-sup-1");
  assert.equal(out[2]!.fields.customer, undefined);
  assert.equal(out[3]!.fields.account, "one-bank");
  // QBO payment carries DepositToAccountRef as account_external_id
  const p = mapRecord("payment", { Id: "9", TotalAmt: 1, TxnDate: "2026-01-02", DepositToAccountRef: { value: "35" }, Line: [], MetaData: { LastUpdatedTime: "2026-01-02T00:00:00Z" } });
  assert.equal(p.fields.account_external_id, "35");
});

test("runner: before writing, existing records and allocated documents are checked for edits in One (B1 round 3)", async () => {
  const { runStep, memoryStore } = await import("../runner.ts");
  const { newStream } = await import("../engine.ts");
  const store = memoryStore();
  const checked: [string, string[]][] = [];
  store.flagEditedBefore = async (ref, ids) => { checked.push([ref, ids]); };
  await store.saveLinks("invoice", "erp.invoice", [{ externalId: "inv9", recordId: "inv-uuid-9", lastValues: {}, valuesHash: "h" }], new Set(["inv9"]));
  await store.saveLinks("payment", "erp.payment", [{ externalId: "p1", recordId: "pay-1", lastValues: {}, valuesHash: "old" }], new Set(["p1"]));
  const pay = { kind: "payment" as const, externalId: "p1", updatedAt: "2026-11-01T00:00:00Z", fields: { amount_cents: 100 }, allocations: [{ targetKind: "invoice" as const, externalId: "inv9", amountCents: 100 }] };
  const client = { provider: "x", name: "X", kinds: ["payment"] as const, testConnection: async () => ({ account: "a", sandbox: true }), fetchPage: async () => ({ records: [pay], nextCursor: null }) };
  const upsert = async (_r: string, input: { rows: { key: string }[] }) => ({ results: input.rows.map((r) => ({ key: r.key, status: "updated" as const, id: "pay-1" })) });
  await runStep({ client: client as never, provider: "x", connectionId: "c", kind: "payment", recordRef: "erp.payment", mapping: {}, destKeys: new Set(["amount_cents"]), conflictPolicy: "keep_one", store, upsert: upsert as never, state: newStream() });
  assert.deepEqual(checked, [["erp.payment", ["pay-1"]], ["erp.invoice", ["inv-uuid-9"]]]);
  assert.deepEqual(store.touched, ["inv-uuid-9"]);
});
