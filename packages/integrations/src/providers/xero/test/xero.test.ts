import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderWriter } from "../../types.ts";
import { createXeroClient, parseXeroDate, xeroYmd } from "../client.ts";
import { createMock, XERO_MOCK_TENANT, XERO_MOCK_TOKEN } from "../mock.ts";

function setup(token = XERO_MOCK_TOKEN, tenantId = XERO_MOCK_TENANT) {
  const mock = createMock();
  const client = createXeroClient({ kind: "oauth2", accessToken: token, tenantId }, mock.handle, { baseUrl: mock.baseUrl });
  return { mock, client };
}

async function drain(client: ReturnType<typeof setup>["client"], kind: NeutralKind, since: string | null, pageSize: number) {
  const out: NeutralRecord[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await client.fetchPage({ kind, cursor, since, pageSize });
    out.push(...page.records);
    cursor = page.nextCursor;
    assert.ok(++pages < 50, "paging terminates");
  } while (cursor);
  return { out, pages };
}

async function rejects(p: Promise<unknown>): Promise<ProviderError> {
  try { await p; } catch (e) { assert.ok(e instanceof ProviderError, "ProviderError"); return e; }
  throw new Error("expected rejection");
}

test("Xero date formats", () => {
  assert.equal(parseXeroDate("/Date(1700000000000+0000)/")?.toISOString(), "2023-11-14T22:13:20.000Z");
  assert.equal(parseXeroDate("/Date(1700000000000)/")?.toISOString(), "2023-11-14T22:13:20.000Z");
  assert.equal(parseXeroDate("2026-01-15T10:30:00")?.toISOString(), "2026-01-15T10:30:00.000Z");
  assert.equal(xeroYmd("2026-01-15T00:00:00"), "2026-01-15");
  assert.equal(xeroYmd("/Date(1768435200000+0000)/"), "2026-01-15");
  assert.equal(parseXeroDate("garbage"), null);
});

test("testConnection returns the organisation name and demo flag", async () => {
  const { client } = setup();
  assert.deepEqual(await client.testConnection(), { account: "Demo Company (NZ) (demo company)", sandbox: true, currency: "NZD" });
});

test("full backfill over >=3 pages equals the seed (contacts split into customers and vendors)", async () => {
  const { client, mock } = setup();
  const cust = await drain(client, "customer", null, 2);
  assert.ok(cust.pages >= 3, `pages=${cust.pages}`);
  const expected = mock.db.Contacts.filter((c) => c.IsCustomer === true || c.IsSupplier !== true).map((c) => c.ContactID);
  assert.deepEqual(cust.out.map((r) => r.externalId), expected);
  assert.equal(cust.out.filter((r) => r.fields.active === false).length, 1, "archived contact included as active:false");
  assert.equal(cust.out.filter((r) => r.deleted).length, 0, "archived is not a removal");
  const vend = await drain(client, "vendor", null, 2);
  assert.deepEqual(vend.out.map((r) => r.fields.name), ["Pine & Pixel Studio", "Acorn Paper Supply", "Delta Freight Co"]);
  const inv = await drain(client, "invoice", null, 2);
  assert.ok(inv.pages >= 3);
  assert.deepEqual(inv.out.map((r) => r.externalId), mock.db.Invoices.filter((r) => r.Type === "ACCREC").map((r) => r.InvoiceID));
  assert.equal((await drain(client, "bill", null, 2)).out.length, 3);
  assert.equal((await drain(client, "payment", null, 1)).out.length, 3);
  const acc = await client.fetchPage({ kind: "account", cursor: null, since: null, pageSize: 2 });
  assert.equal(acc.records.length, 5, "accounts are not paged");
  assert.equal(acc.nextCursor, null);
  const kinds = Object.fromEntries(acc.records.filter((r) => r.fields.subtype).map((r) => [r.fields.code, r.fields.subtype]));
  assert.deepEqual(kinds, { "090": "bank", "800": "ap" }, "bank + system accounts carry a kind; the rest are plain");
  assert.equal((await drain(client, "product", null, 1)).out.length, 3);
});

test("contract: tenant header, Accept, paging params, where filter, If-Modified-Since", async () => {
  const { client, mock } = setup();
  await drain(client, "invoice", "2026-01-03T00:00:00.000Z", 2);
  assert.equal(mock.calls[0]?.path, "/api.xro/2.0/Invoices");
  assert.deepEqual(mock.calls[0]?.query, { where: 'Type=="ACCREC"', page: "1", pageSize: "2" });
  assert.deepEqual(mock.headers[0], { "xero-tenant-id": XERO_MOCK_TENANT, "if-modified-since": "2026-01-03T00:00:00", accept: "application/json" });
  assert.deepEqual(mock.calls.map((c) => c.query.page), ["1", "2", "3"]);
  const c2 = setup();
  await drain(c2.client, "customer", null, 5);
  assert.deepEqual(c2.mock.calls[0]?.query, { includeArchived: "true", page: "1", pageSize: "5" });
  assert.equal(c2.mock.headers[0]?.["if-modified-since"], undefined);
  assert.ok(!JSON.stringify([mock.calls, mock.headers]).includes(XERO_MOCK_TOKEN));
});

test("incremental since a timestamp returns only changed records", async () => {
  const { client, mock } = setup();
  const c2 = mock.db.Contacts[1]?.ContactID as string;
  const i4 = mock.db.Invoices[4]?.InvoiceID as string;
  mock.touch("Contacts", c2, "2026-03-02T08:00:00Z", { Name: "Northfield Dental Group" });
  mock.touch("Invoices", i4, "2026-03-03T08:00:00Z");
  const cust = await drain(client, "customer", "2026-03-01T00:00:00Z", 2);
  assert.deepEqual(cust.out.map((r) => [r.externalId, r.fields.name, r.updatedAt]), [[c2, "Northfield Dental Group", "2026-03-02T08:00:00.000Z"]]);
  const inv = await drain(client, "invoice", "2026-03-01T00:00:00Z", 2);
  assert.deepEqual(inv.out.map((r) => [r.externalId, r.fields.status]), [[i4, "void"]]);
  assert.equal((await client.fetchPage({ kind: "account", cursor: null, since: "2026-03-01T00:00:00Z", pageSize: 10 })).records.length, 0);
});

test("money, date, status and line mapping on a known invoice", async () => {
  const { client, mock } = setup();
  const { out } = await drain(client, "invoice", null, 100);
  const inv = out.find((r) => r.fields.number === "INV-0004");
  assert.ok(inv);
  assert.deepEqual(inv.fields, {
    number: "INV-0004", counterparty_external_id: mock.db.Contacts[7]?.ContactID as string, counterparty_name: "Bluewater Tutors",
    issue_date: "2026-01-08", due_date: "2026-02-07", currency: "NZD",
    subtotal_cents: 38250, tax_cents: 5738, total_cents: 43988, balance_cents: 43988, status: "open",
  });
  assert.equal(inv.updatedAt, "2026-01-04T11:00:00.000Z");
  assert.deepEqual(inv.lines?.[0], { description: "Brand refresh", quantity: 4, unitAmountCents: 8500, amountCents: 34000, accountExternalId: "a0000000-0000-4000-8000-000000000002", itemExternalId: "e0000000-0000-4000-8000-000000000001", taxCents: 5100, taxRateExternalId: "OUTPUT2" });
  assert.deepEqual(out.map((r) => r.fields.status), ["open", "paid", "draft", "open", "void", "void", "open"]);
  assert.equal(out[5]?.deleted, true);
  const pays = (await drain(client, "payment", null, 10)).out;
  assert.deepEqual(pays[0]?.fields, { amount_cents: 10000, currency: "NZD", date: "2026-01-20", counterparty_external_id: mock.db.Contacts[0]?.ContactID as string, account_external_id: (mock.db.Payments[0] as { Account: { AccountID: string } }).Account.AccountID, applied_to: [mock.db.Invoices[0]?.InvoiceID as string] });
  assert.equal(pays[2]?.deleted, true);
  const acc = (await client.fetchPage({ kind: "account", cursor: null, since: null, pageSize: 10 })).records;
  assert.deepEqual(acc[1]?.fields, { name: "Sales", code: "200", type: "income", active: true });
  assert.equal(acc[4]?.fields.active, false, "archived account");
  assert.equal(acc[4]?.deleted, undefined);
});

test("tax rates: TaxType is the id, parts from TaxComponents, archived active:false; bills without TaxType carry no rate", async () => {
  const { client, mock } = setup();
  const { records, nextCursor } = await client.fetchPage({ kind: "tax_rate", cursor: null, since: "2026-03-01T00:00:00Z", pageSize: 2 });
  assert.equal(nextCursor, null);
  assert.deepEqual(records.map((r) => r.externalId), ["OUTPUT2", "INPUT2", "NONE", "TAX001"]);
  assert.deepEqual(records[0]?.fields, { name: "15% GST on Income", components: ["GST 15"], rate_percent: 15, active: true });
  assert.deepEqual(records[3]?.fields, { name: "Old 12.5% GST", components: ["GST 12.5"], rate_percent: 12.5, active: false });
  const call = mock.calls.find((c) => c.path.endsWith("/TaxRates"));
  assert.ok(call);
  const bills = (await drain(client, "bill", null, 10)).out;
  assert.ok(bills.every((b) => b.lines?.every((l) => l.taxRateExternalId === null)));
});

test("401 -> auth, 403 bad tenant -> permission, 429 -> rate_limited with Retry-After; no credential in messages", async () => {
  const bad = setup("expired-secret-xyz");
  const e1 = await rejects(bad.client.testConnection());
  assert.equal(e1.code, "auth");
  const wrongTenant = setup(XERO_MOCK_TOKEN, "00000000-dead-beef-0000-000000000000");
  const e2 = await rejects(wrongTenant.client.fetchPage({ kind: "customer", cursor: null, since: null, pageSize: 10 }));
  assert.equal(e2.code, "permission");
  const { client, mock } = setup();
  mock.failNext(429, 1, 12);
  const e3 = await rejects(client.fetchPage({ kind: "invoice", cursor: null, since: null, pageSize: 10 }));
  assert.equal(e3.code, "rate_limited");
  assert.equal(e3.retryAfterSeconds, 12);
  mock.failNext(500);
  assert.equal((await rejects(client.testConnection())).code, "unavailable");
  for (const e of [e1, e2, e3]) for (const s of ["expired-secret-xyz", XERO_MOCK_TOKEN, XERO_MOCK_TENANT, "00000000-dead", "AuthenticationUnsuccessful"]) {
    assert.ok(!e.message.includes(s), `message leaks ${s}`);
  }
  const noTenant = createXeroClient({ kind: "oauth2", accessToken: "x" }, mock.handle);
  assert.equal((await rejects(noTenant.testConnection())).code, "auth");
});

test("writer: idempotent contact create and invoice create", async () => {
  const { client, mock } = setup();
  const w = client as typeof client & ProviderWriter;
  const a = await w.push({ kind: "customer", fields: { name: "Fernwood Pottery", email: "hi@example.org", phone: "555 0199" } }, "idem-1");
  const b = await w.push({ kind: "customer", fields: { name: "Fernwood Pottery", email: "hi@example.org", phone: "555 0199" } }, "idem-1");
  assert.equal(a.externalId, b.externalId);
  assert.equal(mock.db.Contacts.filter((c) => c.Name === "Fernwood Pottery").length, 1);
  assert.equal(mock.headers.at(-1)?.["idempotency-key"], "idem-1");
  const inv = await w.push({ kind: "invoice", fields: { counterparty_external_id: a.externalId, issue_date: "2026-04-01", status: "open" }, lines: [{ description: "Mugs", quantity: 2, unitAmountCents: 1850, amountCents: 3700, accountExternalId: "200" }] }, "idem-2");
  const saved = mock.db.Invoices.find((r) => r.InvoiceID === inv.externalId);
  assert.equal(saved?.Type, "ACCREC");
  assert.equal(saved?.Status, "AUTHORISED");
  assert.deepEqual((saved?.LineItems as unknown[])[0], { Description: "Mugs", Quantity: 2, UnitAmount: 18.5, AccountCode: "200" });
});

test("a line with only AccountCode is mapped to the account's AccountID (One keeps its own codes); an unknown code stays", async () => {
  const { client, mock } = setup();
  const inv = mock.db.Invoices[0] as { LineItems: Record<string, unknown>[] };
  delete inv.LineItems[0]!.AccountID;
  delete inv.LineItems[1]!.AccountID;
  inv.LineItems[1]!.AccountCode = "999";
  const { out } = await drain(client, "invoice", null, 100);
  const got = out.find((r) => r.externalId === (mock.db.Invoices[0] as { InvoiceID: string }).InvoiceID);
  assert.equal(got?.lines?.[0]?.accountExternalId, "a0000000-0000-4000-8000-000000000002");
  assert.equal(got?.lines?.[1]?.accountExternalId, "999");
});
