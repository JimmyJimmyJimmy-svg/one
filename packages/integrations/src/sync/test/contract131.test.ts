/** Contract 1.3.1 behaviour on the sync path: line references resolved through links, options and module fields. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RecordRef, RecordUpsertInput, RecordUpsertResult } from "@one/contract";
import { runToIdle, memoryStore } from "../runner.ts";
import { newStream } from "../engine.ts";
import type { NeutralKind, NeutralRecord, ProviderClient } from "../../providers/types.ts";

function client(records: Partial<Record<NeutralKind, NeutralRecord[]>>): ProviderClient {
  return {
    provider: "xero", name: "Xero", kinds: Object.keys(records) as NeutralKind[],
    async testConnection() { return { account: "Demo", sandbox: true }; },
    async fetchPage(req) { return { records: records[req.kind] ?? [], nextCursor: null }; },
  };
}

test("1.3.1: invoice lines reach the module as One ids (linked) or the raw code (not linked); re-run stays idempotent", async () => {
  const store = memoryStore();
  const calls: RecordUpsertInput[] = [];
  let n = 0;
  const upsert = async (_ref: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => {
    calls.push(input);
    return { results: input.rows.map((r) => ({ key: r.key, status: r.id ? "updated" as const : "created" as const, id: r.id ?? `r${++n}` })) };
  };
  const acct: NeutralRecord = { kind: "account", externalId: "ACC-UUID-1", updatedAt: "2026-11-01T00:00:00Z", fields: { name: "Sales", code: "200" } };
  const inv: NeutralRecord = { kind: "invoice", externalId: "INV-1", updatedAt: "2026-11-02T00:00:00Z", fields: { number: "INV-1", currency: "CAD" },
    lines: [{ description: "Work", quantity: 1, unitAmountCents: 1000, amountCents: 1000, accountExternalId: "ACC-UUID-1", itemExternalId: "SKU-9" }] };
  const c = client({ account: [acct], invoice: [inv] });
  const base = { client: c, provider: "xero", connectionId: "conn-1", mapping: {}, destKeys: new Set(["name", "code", "number", "currency"]), conflictPolicy: "keep_one" as const, store, upsert };
  await runToIdle({ ...base, kind: "account", recordRef: "erp.account", state: newStream() });
  const accountId = store.all.get("account:ACC-UUID-1")?.recordId;
  assert.ok(accountId);
  const r = await runToIdle({ ...base, kind: "invoice", recordRef: "erp.invoice", state: newStream(), options: { reminders: "off" } });
  assert.equal(r.state.status, "idle");
  const sent = calls.at(-1)!;
  assert.deepEqual(sent.rows[0]?.lines?.[0], { description: "Work", quantity: 1, unitAmountCents: 1000, amountCents: 1000, account: accountId, item: "SKU-9" });
  assert.deepEqual(sent.options, { reminders: "off" });
  const before = calls.length;
  await runToIdle({ ...base, kind: "invoice", recordRef: "erp.invoice", state: r.state });
  assert.equal(calls.length, before, "unchanged invoice is not re-sent (hash kept on provider values)");
});

test("1.3.1: a consent conflict returned by the module is not stored as a review item", async () => {
  const store = memoryStore();
  const upsert = async (_ref: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({
    results: input.rows.map((row) => ({ key: row.key, status: "conflict" as const, id: "m1", conflicts: [{ field: "consent", one: "unsubscribed", incoming: "subscribed" }, { field: "name", one: "Ann", incoming: "Anne" }] })),
  });
  const c = client({ contact: [{ kind: "contact", externalId: "p1", updatedAt: "2026-11-02T00:00:00Z", fields: { email: "a@x.test", name: "Anne", consent: "subscribed" } }] });
  await runToIdle({ client: c, provider: "mailchimp", connectionId: "conn-2", kind: "contact", recordRef: "marketing.contact", state: newStream(), mapping: {}, destKeys: new Set(["email", "name", "consent"]), moduleFields: new Set(["consent"]), conflictPolicy: "keep_one", store, upsert });
  assert.deepEqual(store.conflicts.map((x) => x.field), ["name"]);
});

test("tax rates: line taxRate = linked One id, else the provider code; untaxed lines send none; skipped rows retry", async () => {
  const store = memoryStore();
  const calls: RecordUpsertInput[] = [];
  let n = 0;
  let rateKnown = false;
  const upsert = async (ref: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => {
    calls.push(input);
    return { results: input.rows.map((r) => {
      // Before the tax stream ran, the module answers "skipped" for a rate it does not have.
      if (ref === "erp.invoice" && !rateKnown) return { key: r.key, status: "skipped" as const, message: "Tax rate OUTPUT2 is not in One yet" };
      return { key: r.key, status: r.id ? "updated" as const : "created" as const, id: r.id ?? `r${++n}` };
    }) };
  };
  const rate: NeutralRecord = { kind: "tax_rate", externalId: "OUTPUT2", updatedAt: null, fields: { name: "15% GST on Income", rate_percent: 15, components: ["GST 15"], active: true } };
  const inv: NeutralRecord = { kind: "invoice", externalId: "INV-T", updatedAt: "2026-11-02T00:00:00Z", fields: { number: "INV-T", currency: "NZD" },
    lines: [
      { description: "Taxed", quantity: 1, unitAmountCents: 1000, amountCents: 1000, taxRateExternalId: "OUTPUT2" },
      { description: "Exempt", quantity: 1, unitAmountCents: 500, amountCents: 500, taxRateExternalId: null },
    ] };
  const c = client({ tax_rate: [rate], invoice: [inv] });
  const base = { client: c, provider: "xero", connectionId: "conn-t", mapping: {}, destKeys: new Set(["name", "rate_percent", "components", "active", "number", "currency"]), conflictPolicy: "keep_one" as const, store, upsert };
  const first = await runToIdle({ ...base, kind: "invoice", recordRef: "erp.invoice", state: newStream() });
  assert.equal(calls.at(-1)!.rows[0]?.lines?.[0]?.taxRate, "OUTPUT2", "not linked yet: provider code passed as is");
  assert.equal(first.state.retry?.length, 1, "skipped row kept for retry");
  await runToIdle({ ...base, kind: "tax_rate", recordRef: "erp.tax_rate", state: newStream() });
  const rateId = store.all.get("tax_rate:OUTPUT2")?.recordId;
  assert.ok(rateId);
  assert.deepEqual(calls.at(-1)!.rows[0]?.fields, { name: "15% GST on Income", rate_percent: 15, components: ["GST 15"], active: true });
  rateKnown = true;
  await runToIdle({ ...base, kind: "invoice", recordRef: "erp.invoice", state: { ...first.state, nextRunAt: null } });
  const lines = calls.at(-1)!.rows[0]?.lines;
  assert.equal(lines?.[0]?.taxRate, rateId);
  assert.ok(!("taxRate" in (lines?.[1] ?? {})), "untaxed line sends no taxRate");
  assert.ok(!("taxRateExternalId" in (lines?.[0] ?? {})), "provider field not leaked to the module");
  assert.ok(store.all.get("invoice:INV-T")?.recordId, "invoice landed after the tax stream");
});

test("erp 11:08Z: a line whose account is not linked yet is held (never sent as a raw code), then sent once the account links", async () => {
  const store = memoryStore();
  const calls: RecordUpsertInput[] = [];
  let n = 0;
  const upsert = async (_ref: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => {
    calls.push(input);
    return { results: input.rows.map((r) => ({ key: r.key, status: r.id ? "updated" as const : "created" as const, id: r.id ?? `r${++n}` })) };
  };
  const acct: NeutralRecord = { kind: "account", externalId: "79", updatedAt: "2026-11-01T00:00:00Z", fields: { name: "Sales of Product Income", code: "4000" } };
  const held: NeutralRecord = { kind: "invoice", externalId: "INV-H", updatedAt: "2026-11-02T00:00:00Z", fields: { number: "INV-H", currency: "CAD" },
    lines: [{ description: "Work", quantity: 1, unitAmountCents: 1000, amountCents: 1000, accountExternalId: "79", itemExternalId: null }] };
  const free: NeutralRecord = { kind: "invoice", externalId: "INV-F", updatedAt: "2026-11-02T00:00:00Z", fields: { number: "INV-F", currency: "CAD" },
    lines: [{ description: "No account", quantity: 1, unitAmountCents: 500, amountCents: 500, accountExternalId: null, itemExternalId: null }] };
  const c = client({ account: [acct], invoice: [held, free] });
  const base = { client: c, provider: "quickbooks", connectionId: "conn-1", mapping: {}, destKeys: new Set(["name", "code", "number", "currency"]), conflictPolicy: "keep_one" as const, store, upsert };
  const r1 = await runToIdle({ ...base, kind: "invoice", recordRef: "erp.invoice", state: newStream() });
  assert.deepEqual(calls.flatMap((x) => x.rows.map((row) => row.key)), ["INV-F"], "only the row without an unlinked account is sent");
  assert.ok(!JSON.stringify(calls).includes('"79"'), "the raw QuickBooks id never reaches One");
  assert.deepEqual(r1.state.retry?.map((x) => x.row.key), ["INV-H"]);
  assert.match(r1.state.retry?.[0]?.message ?? "", /account/);
  await runToIdle({ ...base, kind: "account", recordRef: "erp.account", state: newStream() });
  const accountId = store.all.get("account:79")?.recordId;
  assert.ok(accountId);
  const r2 = await runToIdle({ ...base, kind: "invoice", recordRef: "erp.invoice", state: { ...r1.state, nextRunAt: null } });
  const sentH = calls.flatMap((x) => x.rows).find((row) => row.key === "INV-H");
  assert.equal(sentH?.lines?.[0]?.account, accountId);
  assert.deepEqual(r2.state.retry ?? [], []);
});
