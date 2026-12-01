import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderWriter } from "../../types.ts";
import { createQuickBooksClient, qboKind } from "../client.ts";
import { createMock, QBO_MOCK_REALM, QBO_MOCK_TOKEN } from "../mock.ts";

function setup(token = QBO_MOCK_TOKEN) {
  const mock = createMock();
  const client = createQuickBooksClient({ kind: "oauth2", accessToken: token, realmId: QBO_MOCK_REALM }, mock.handle, { baseUrl: mock.baseUrl });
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
    pages++;
    assert.ok(pages < 50, "paging terminates");
  } while (cursor);
  return { out, pages };
}

async function rejects(p: Promise<unknown>): Promise<ProviderError> {
  try { await p; } catch (e) { assert.ok(e instanceof ProviderError, "ProviderError"); return e; }
  throw new Error("expected rejection");
}

test("testConnection returns the company name and sandbox flag", async () => {
  const { client, mock } = setup();
  assert.deepEqual(await client.testConnection(), { account: "Sandbox Company_US_1 (sandbox)", sandbox: true, currency: "USD" });
  assert.equal(mock.calls[0]?.path, `/v3/company/${QBO_MOCK_REALM}/companyinfo/${QBO_MOCK_REALM}`);
  assert.equal(mock.calls[0]?.query.minorversion, "75");
});

test("full backfill over >=3 pages equals the seed, inactive rows sent as active:false (not deleted)", async () => {
  const { client, mock } = setup();
  const { out, pages } = await drain(client, "customer", null, 2);
  assert.ok(pages >= 3, `pages=${pages}`);
  assert.deepEqual(out.map((r) => r.externalId), mock.db.Customer.map((c) => String(c.Id)));
  assert.equal(out.find((r) => r.externalId === "5")?.fields.active, false);
  assert.equal(out.filter((r) => r.fields.active === false).length, 1);
  assert.equal(out.filter((r) => r.deleted).length, 0, "inactive is archived, never a removal");
  const inv = await drain(client, "invoice", null, 3);
  assert.equal(inv.out.length, mock.db.Invoice.length);
  assert.ok(inv.pages >= 3);
  for (const k of ["vendor", "product", "account", "tax_rate", "bill", "payment"] as const) {
    const r = await drain(client, k, null, 2);
    assert.ok(r.out.length > 0, k);
  }
});

test("contract: query string, paging and auth match the documented API", async () => {
  const { client, mock } = setup();
  await drain(client, "customer", "2026-02-01T00:00:00.000Z", 2);
  const first = mock.calls[0];
  assert.equal(first?.method, "GET");
  assert.equal(first?.path, `/v3/company/${QBO_MOCK_REALM}/query`);
  assert.equal(first?.query.query, "SELECT * FROM Customer WHERE Active IN (true, false) AND MetaData.LastUpdatedTime >= '2026-02-01T00:00:00+00:00' ORDERBY Id STARTPOSITION 1 MAXRESULTS 2");
  assert.equal(first?.query.minorversion, "75");
  const { client: c2, mock: m2 } = setup();
  await drain(c2, "invoice", null, 3);
  assert.deepEqual(m2.calls.map((c) => /STARTPOSITION (\d+) MAXRESULTS (\d+)/.exec(c.query.query ?? "")?.slice(1)), [["1", "3"], ["4", "3"], ["7", "3"]]);
  assert.ok(!JSON.stringify(m2.calls).includes(QBO_MOCK_TOKEN), "no token recorded");
});

test("incremental since a timestamp returns only changed records", async () => {
  const { client, mock } = setup();
  mock.touch("Customer", "3", "2026-03-02T10:00:00Z", { DisplayName: "Pine & Pixel Studio Ltd" });
  mock.touch("Customer", "5", "2026-03-03T10:00:00Z");
  mock.touch("Invoice", "131", "2026-03-04T10:00:00Z");
  const { out } = await drain(client, "customer", "2026-03-01T00:00:00Z", 2);
  assert.deepEqual(out.map((r) => r.externalId), ["3", "5"]);
  assert.equal(out[0]?.fields.name, "Pine & Pixel Studio Ltd");
  assert.equal(out[0]?.updatedAt, "2026-03-02T10:00:00.000Z");
  assert.equal(out[1]?.fields.active, false);
  assert.equal(out[1]?.deleted, undefined);
  const inv = await drain(client, "invoice", "2026-03-01T00:00:00Z", 2);
  assert.deepEqual(inv.out.map((r) => r.externalId), ["131"]);
});

test("money, date, status and line mapping on a known invoice", async () => {
  const { client } = setup();
  const { out } = await drain(client, "invoice", null, 100);
  const inv = out.find((r) => r.externalId === "132");
  assert.ok(inv);
  assert.equal(inv.updatedAt, "2026-01-03T18:00:00.000Z");
  assert.deepEqual(inv.fields, {
    number: "1003", counterparty_external_id: "3", counterparty_name: "Pine & Pixel Studio", issue_date: "2026-01-07", due_date: "2026-02-06",
    currency: "USD", subtotal_cents: 29750, tax_cents: 2640, total_cents: 32390, balance_cents: 32390, status: "open",
  });
  // US "TAX" lines take the document's code (TxnTaxDetail.TxnTaxCodeRef = 3).
  assert.deepEqual(inv.lines, [
    { description: "Brand refresh", quantity: 3, unitAmountCents: 8500, amountCents: 25500, itemExternalId: "2", accountExternalId: "79", taxCents: null, taxRateExternalId: "3" },
    { description: null, quantity: 1, unitAmountCents: 4250, amountCents: 4250, itemExternalId: "3", accountExternalId: "79", taxCents: null, taxRateExternalId: "3" },
  ]);
  // "NON" lines carry no rate.
  assert.deepEqual(out.find((r) => r.externalId === "131")?.lines?.map((l) => l.taxRateExternalId), ["3", null]);
  assert.equal(out.find((r) => r.externalId === "131")?.fields.status, "paid");
  assert.equal(out.find((r) => r.externalId === "135")?.fields.status, "void");
  const pay = (await drain(client, "payment", null, 10)).out[1];
  assert.deepEqual(pay?.fields, { amount_cents: 10100, currency: "USD", date: "2026-01-21", method: "Credit Card", counterparty_external_id: "2", account_external_id: "4", applied_to: ["131"] });
  // No DepositToAccountRef = Undeposited Funds (id 4); an explicit deposit account is kept.
  assert.equal((await drain(client, "payment", null, 10)).out[2]?.fields.account_external_id, "35");
  const accts = (await drain(client, "account", null, 10)).out;
  assert.equal(accts.find((r) => r.externalId === "35")?.fields.subtype, "bank");
  assert.equal(accts.find((r) => r.externalId === "4")?.fields.subtype, "cash");
  // role accounts carry their kind so One's starting 1100/2000 can take them over
  assert.equal(accts.find((r) => r.externalId === "84")?.fields.subtype, "ar");
  assert.equal(accts.find((r) => r.externalId === "33")?.fields.subtype, "ap");
  assert.equal(qboKind({ AccountType: "Other Current Liability", AccountSubType: "SalesTaxPayable" }), "tax");
  assert.equal(qboKind({ AccountType: "Other Current Liability", AccountSubType: "GlobalTaxPayable" }), "tax");
  assert.equal(qboKind({ AccountType: "Other Current Liability", AccountSubType: "LoanPayable" }), null);
  const acct = (await drain(client, "account", null, 10)).out.find((r) => r.externalId === "79");
  assert.deepEqual(acct?.fields, { name: "Sales of Product Income", code: "4000", type: "income", currency: "USD", active: true });
});

test("401 -> auth, 429 -> rate_limited with retryAfterSeconds, 500 -> unavailable; no credential in messages", async () => {
  const bad = setup("wrong-token-secret-123");
  const e1 = await rejects(bad.client.fetchPage({ kind: "customer", cursor: null, since: null, pageSize: 10 }));
  assert.equal(e1.code, "auth");
  assert.equal(e1.status, 401);
  const { client, mock } = setup();
  mock.failNext(429, 1, 7);
  const e2 = await rejects(client.fetchPage({ kind: "customer", cursor: null, since: null, pageSize: 10 }));
  assert.equal(e2.code, "rate_limited");
  assert.equal(e2.retryAfterSeconds, 7);
  assert.equal(e2.retryable, true);
  mock.failNext(429);
  assert.equal((await rejects(client.testConnection())).retryAfterSeconds, 30);
  mock.failNext(503);
  assert.equal((await rejects(client.testConnection())).code, "unavailable");
  mock.failNext(401);
  const e3 = await rejects(client.testConnection());
  for (const e of [e1, e2, e3]) {
    for (const secret of ["wrong-token-secret-123", QBO_MOCK_TOKEN, QBO_MOCK_REALM, "fault", "Token"]) assert.ok(!e.message.includes(secret), `message leaks ${secret}`);
  }
  const net = createQuickBooksClient({ kind: "oauth2", accessToken: "t", realmId: "1" }, async () => { throw new Error("ECONNRESET t"); });
  assert.equal((await rejects(net.testConnection())).code, "unavailable");
  const noRealm = createQuickBooksClient({ kind: "oauth2", accessToken: "t" }, mock.handle);
  assert.equal((await rejects(noRealm.testConnection())).code, "auth");
});

test("writer: idempotent customer create, SyncToken update, invoice create", async () => {
  const { client, mock } = setup();
  const w = client as typeof client & ProviderWriter;
  const a = await w.push({ kind: "customer", fields: { name: "Fernwood Pottery", email: "hi@example.org" } }, "idem-1");
  const b = await w.push({ kind: "customer", fields: { name: "Fernwood Pottery", email: "hi@example.org" } }, "idem-1");
  assert.equal(a.externalId, b.externalId);
  assert.equal(mock.db.Customer.filter((c) => c.DisplayName === "Fernwood Pottery").length, 1);
  const post = mock.calls.find((c) => c.method === "POST");
  assert.equal(post?.path, `/v3/company/${QBO_MOCK_REALM}/customer`);
  assert.equal(post?.query.requestid, "idem-1");
  await w.push({ kind: "customer", externalId: a.externalId, fields: { phone: "555-0199" } }, "idem-2");
  const row = mock.db.Customer.find((c) => c.Id === a.externalId);
  assert.equal(row?.SyncToken, "1");
  assert.equal(row?.DisplayName, "Fernwood Pottery");
  const inv = await w.push({ kind: "invoice", fields: { counterparty_external_id: a.externalId, issue_date: "2026-04-01" }, lines: [{ description: "Mugs", quantity: 2, unitAmountCents: 1850, amountCents: 3700, itemExternalId: "3" }] }, "idem-3");
  const saved = mock.db.Invoice.find((r) => r.Id === inv.externalId);
  assert.deepEqual((saved?.Line as unknown[])[0], { Amount: 37, Description: "Mugs", DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "3" }, Qty: 2, UnitPrice: 18.5 } });
  assert.equal((await rejects(w.push({ kind: "invoice", fields: { counterparty_external_id: "1" }, lines: [{ description: "x", quantity: 1, unitAmountCents: 1, amountCents: 1 }] }, "k"))).code, "invalid");
});

test("tax codes become tax rates: parts from TaxRate.RateValue, inactive codes active:false, exempt = 0%", async () => {
  const { client, mock } = setup();
  const { out } = await drain(client, "tax_rate", null, 100);
  assert.deepEqual(out.map((r) => r.externalId), ["2", "3", "7"], "inactive codes included");
  const nyc = out.find((r) => r.externalId === "3");
  assert.deepEqual(nyc?.fields, { name: "NYC combined", components: ["NY State 4", "NYC 4.875"], rate_percent: 8.875, active: true });
  assert.deepEqual(out.find((r) => r.externalId === "2")?.fields, { name: "Old county rate", components: ["Old county 1.5"], rate_percent: 1.5, active: false });
  assert.deepEqual(out.find((r) => r.externalId === "7")?.fields, { name: "Exempt", rate_percent: 0, active: true });
  assert.ok(out.every((r) => !r.deleted));
  // Codes + rates read in full (no change-time filter), inactive included.
  const qs = mock.calls.map((c) => c.query.query);
  assert.ok(qs.includes("SELECT * FROM TaxCode WHERE Active IN (true, false) ORDERBY Id STARTPOSITION 1 MAXRESULTS 100"), String(qs));
  assert.ok(qs.some((q) => q?.startsWith("SELECT * FROM TaxRate WHERE Active IN (true, false) ORDERBY Id")));
  const inc = await client.fetchPage({ kind: "tax_rate", cursor: null, since: "2026-03-01T00:00:00Z", pageSize: 100 });
  assert.equal(inc.records.length, 3, "since ignored for the tax list");
  // A rate whose percent we cannot read: name only, no partial parts (the module would reject a wrong sum).
  const { taxCodeRecord } = await import("../client.ts");
  const half = taxCodeRecord({ Id: "9", Name: "Half known", Active: true, SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: "4" } }, { TaxRateRef: { value: "99", name: "Missing" } }] } }, new Map([["4", { name: "NY State", percent: 4 }]]));
  assert.deepEqual(half.fields, { name: "Half known", active: true });
});
