import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderWriter } from "../../types.ts";
import { comboId, createWaveClient, mapRecord, moneyCents } from "../client.ts";
import { createMock, WAVE_MOCK_BUSINESS, WAVE_MOCK_TOKEN } from "../mock.ts";

function setup(token = WAVE_MOCK_TOKEN, businessId: string | null = WAVE_MOCK_BUSINESS) {
  const mock = createMock();
  const auth = businessId === null ? { kind: "oauth2" as const, accessToken: token } : { kind: "oauth2" as const, accessToken: token, businessId };
  const client = createWaveClient(auth, mock.handle, { baseUrl: mock.baseUrl });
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

test("Money mapping prefers raw minor units, falls back to the decimal string", () => {
  assert.equal(moneyCents({ raw: 12345, value: "123.45" }), 12345);
  assert.equal(moneyCents({ value: "99.995" }), 10000);
  assert.equal(moneyCents(null), null);
});

test("testConnection returns the business name; resolves the business when none is saved", async () => {
  const { client } = setup();
  assert.deepEqual(await client.testConnection(), { account: "Maple Print Co.", sandbox: false, currency: "CAD", accountId: WAVE_MOCK_BUSINESS });
  const { client: c2, mock: m2 } = setup(WAVE_MOCK_TOKEN, null);
  assert.deepEqual(await c2.testConnection(), { account: "Maple Print Co.", sandbox: false, currency: "CAD", accountId: WAVE_MOCK_BUSINESS });
  assert.deepEqual(m2.operations.map((o) => o.operationName), ["OneBusinesses", "OneBusiness"]);
  assert.deepEqual(m2.operations[1]?.variables, { businessId: WAVE_MOCK_BUSINESS });
});

test("full backfill over >=3 pages equals the seed", async () => {
  const { client, mock } = setup();
  const cust = await drain(client, "customer", null, 2);
  assert.ok(cust.pages >= 3, `pages=${cust.pages}`);
  assert.deepEqual(cust.out.map((r) => r.externalId), mock.db.customers.map((c) => c.id));
  assert.equal(cust.out.filter((r) => r.deleted).length, 0, "archived customers come in inactive, not deleted (A2 N1)");
  assert.equal(cust.out.filter((r) => r.fields.active === false).length, 1);
  const inv = await drain(client, "invoice", null, 3);
  assert.equal(inv.pages, 3);
  assert.deepEqual(inv.out.map((r) => r.externalId), mock.db.invoices.map((r) => r.id));
  assert.equal((await drain(client, "product", null, 1)).out.length, 4);
  assert.equal((await drain(client, "account", null, 2)).out.length, 5);
  await assert.rejects(client.fetchPage({ kind: "payment", cursor: null, since: null, pageSize: 10 }), (e: unknown) => e instanceof ProviderError && e.code === "invalid");
});

test("contract: one POST endpoint, Bearer, GraphQL variables for paging and incremental", async () => {
  const { client, mock } = setup();
  await drain(client, "invoice", "2026-01-03T00:00:00Z", 2);
  assert.ok(mock.calls.every((c) => c.method === "POST" && c.path === "/graphql/public"));
  assert.deepEqual(mock.operations.map((o) => o.variables), [
    { businessId: WAVE_MOCK_BUSINESS, page: 1, pageSize: 2, modifiedAtAfter: "2026-01-03T00:00:00.000Z" },
    { businessId: WAVE_MOCK_BUSINESS, page: 2, pageSize: 2, modifiedAtAfter: "2026-01-03T00:00:00.000Z" },
    { businessId: WAVE_MOCK_BUSINESS, page: 3, pageSize: 2, modifiedAtAfter: "2026-01-03T00:00:00.000Z" },
  ]);
  const op = mock.operations[0];
  assert.equal(op?.operationName, "OneInvoices");
  assert.match(op?.query ?? "", /invoices\(page: \$page, pageSize: \$pageSize, sort: \[CREATED_AT_ASC\], modifiedAtAfter: \$modifiedAtAfter\)/);
  assert.match(op?.query ?? "", /pageInfo \{ currentPage totalPages totalCount \}/);
  const { client: c2, mock: m2 } = setup();
  await c2.fetchPage({ kind: "customer", cursor: null, since: null, pageSize: 50 });
  assert.deepEqual(m2.operations[0]?.variables, { businessId: WAVE_MOCK_BUSINESS, page: 1, pageSize: 50 });
  assert.ok(!JSON.stringify([mock.calls, mock.operations]).includes(WAVE_MOCK_TOKEN));
});

test("incremental since a timestamp returns only changed records", async () => {
  const { client, mock } = setup();
  const c = mock.db.customers[1]?.id as string;
  const inv = mock.db.invoices[5]?.id as string;
  const prod = mock.db.products[2]?.id as string;
  mock.touch("customers", c, "2026-03-02T09:00:00Z", { email: "new@example.com" });
  mock.touch("invoices", inv, "2026-03-03T09:00:00Z", { status: "PAID" });
  mock.touch("products", prod, "2026-03-04T09:00:00Z");
  const cust = await drain(client, "customer", "2026-03-01T00:00:00Z", 2);
  assert.deepEqual(cust.out.map((r) => [r.externalId, r.fields.email, r.updatedAt]), [[c, "new@example.com", "2026-03-02T09:00:00.000Z"]]);
  assert.deepEqual((await drain(client, "invoice", "2026-03-01T00:00:00Z", 2)).out.map((r) => [r.externalId, r.fields.status]), [[inv, "paid"]]);
  assert.deepEqual((await drain(client, "product", "2026-03-01T00:00:00Z", 2)).out.map((r) => r.externalId), [prod]);
});

test("money, date, status and line mapping on a known invoice", async () => {
  const { client, mock } = setup();
  const { out } = await drain(client, "invoice", null, 50);
  const inv = out.find((r) => r.fields.number === "1004");
  assert.ok(inv);
  assert.deepEqual(inv.fields, {
    number: "1004", counterparty_external_id: mock.db.customers[3]?.id as string, counterparty_name: "Quarry Road Cycles",
    issue_date: "2026-01-08", due_date: "2026-02-07", currency: "CAD",
    subtotal_cents: 38250, tax_cents: 4973, total_cents: 43223, balance_cents: 43223, status: "overdue",
  });
  assert.equal(inv.updatedAt, "2026-01-04T15:00:00.000Z");
  assert.deepEqual(inv.lines?.[0], { description: "Brand refresh", quantity: 4, unitAmountCents: 8500, amountCents: 34000, itemExternalId: mock.db.products[0]?.id as string, accountExternalId: mock.db.accounts[1]?.id as string, taxCents: 4420, taxRateExternalId: mock.db.salesTaxes[0]?.id as string });
  assert.deepEqual(out.map((r) => r.fields.status), ["open", "paid", "draft", "overdue", "open", "open", "open"]);
  const accts = (await drain(client, "account", null, 10)).out;
  assert.deepEqual(accts[1]?.fields, { name: "Sales", code: "4000", type: "income", currency: "CAD", active: true });
  assert.equal(accts[4]?.deleted, undefined);
  assert.equal(accts[4]?.fields.active, false);
  assert.deepEqual(accts.map((r) => r.fields.subtype ?? null), ["bank", null, "ap", null, null], "cash-and-bank + payable-bills carry a kind");
  const prods = (await drain(client, "product", null, 10)).out;
  assert.deepEqual(prods[1]?.fields, { name: "Printed cards (box)", unit_price_cents: 4250, active: true });
  const cust = (await drain(client, "customer", null, 10)).out[0];
  assert.deepEqual(cust?.fields, { name: "Harbor Lane Bakery", email: "hello1@example.com", phone: "416-555-0100", address: "30 King St W", city: "Toronto", region: "CA-ON", postal_code: "M5H 1A1", country: "CA", currency: "CAD", active: true });
});

test("errors: GraphQL UNAUTHENTICATED on HTTP 200 -> auth, HTTP 401 -> auth, 429 -> rate_limited; no credential in messages", async () => {
  const bad = setup("revoked-secret-777");
  const e1 = await rejects(bad.client.fetchPage({ kind: "customer", cursor: null, since: null, pageSize: 10 }));
  assert.equal(e1.code, "auth");
  assert.equal(e1.status, 200);
  const { client, mock } = setup();
  mock.failNext(401);
  const e2 = await rejects(client.testConnection());
  assert.equal(e2.code, "auth");
  assert.equal(e2.status, 401);
  mock.failNext(429, 1, 9);
  const e3 = await rejects(client.fetchPage({ kind: "invoice", cursor: null, since: null, pageSize: 10 }));
  assert.equal(e3.code, "rate_limited");
  assert.equal(e3.retryAfterSeconds, 9);
  mock.failNextGraphQL("INTERNAL_SERVER_ERROR");
  assert.equal((await rejects(client.testConnection())).code, "unavailable");
  mock.failNextGraphQL("GRAPHQL_VALIDATION_FAILED", 'Cannot query field "x"');
  assert.equal((await rejects(client.testConnection())).code, "invalid");
  const wrongBiz = setup(WAVE_MOCK_TOKEN, Buffer.from("Business:nope").toString("base64"));
  assert.equal((await rejects(wrongBiz.client.testConnection())).code, "not_found");
  for (const e of [e1, e2, e3]) for (const s of ["revoked-secret-777", WAVE_MOCK_TOKEN, WAVE_MOCK_BUSINESS, "logged in", "UNAUTHENTICATED"]) {
    assert.ok(!e.message.includes(s), `message leaks ${s}`);
  }
});

test("writer: customer create + patch, invoice create, input errors -> invalid", async () => {
  const { client, mock } = setup();
  const w = client as typeof client & ProviderWriter;
  const a = await w.push({ kind: "customer", fields: { name: "Fernwood Pottery", email: "hi@example.org", city: "Ottawa", region: "CA-ON", country: "CA" } }, "k1");
  const op = mock.operations.at(-1);
  assert.equal(op?.operationName, "OneCustomerCreate");
  assert.deepEqual(op?.variables, { input: { businessId: WAVE_MOCK_BUSINESS, name: "Fernwood Pottery", email: "hi@example.org", address: { city: "Ottawa", provinceCode: "CA-ON", countryCode: "CA" } } });
  await w.push({ kind: "customer", externalId: a.externalId, fields: { phone: "613-555-0100" } }, "k2");
  assert.equal(mock.db.customers.find((c) => c.id === a.externalId)?.phone, "613-555-0100");
  const inv = await w.push({ kind: "invoice", fields: { counterparty_external_id: a.externalId, issue_date: "2026-04-01" }, lines: [{ description: "Mugs", quantity: 2, unitAmountCents: 1850, amountCents: 3700, itemExternalId: mock.db.products[0]?.id as string }] }, "k3");
  const saved = mock.db.invoices.find((r) => r.id === inv.externalId);
  assert.equal((saved?.total as { raw: number }).raw, 3700);
  const e = await rejects(w.push({ kind: "invoice", fields: { counterparty_external_id: "nope" }, lines: [] }, "k4"));
  assert.equal(e.code, "invalid");
});

test("sales taxes: fraction -> percent, names; two additive taxes on a line -> one combined rate; compound stays unmapped", async () => {
  const mock = createMock();
  const client = createWaveClient({ kind: "oauth2", accessToken: mock.token, businessId: mock.businessId }, mock.handle, { baseUrl: mock.baseUrl });
  const p = await client.fetchPage({ kind: "tax_rate", cursor: null, since: null, pageSize: 50 });
  assert.deepEqual(p.records.map((r) => r.fields), [
    { name: "Harmonized Sales Tax (HST)", rate_percent: 13, active: true },
    { name: "Goods and Services Tax (GST)", rate_percent: 5, active: true },
    { name: "Provincial Sales Tax (PST)", rate_percent: 7, active: true },
  ]);
  assert.equal(p.nextCursor, "i:1");
  const pairs = await client.fetchPage({ kind: "tax_rate", cursor: p.nextCursor, since: null, pageSize: 50 });
  const combo = comboId([mock.db.salesTaxes[1]!.id as string, mock.db.salesTaxes[2]!.id as string]);
  assert.deepEqual(pairs.records.map((r) => [r.externalId, r.fields]), [[combo, { name: "GST + PST", components: ["GST 5", "PST 7"], rate_percent: 12, active: true }]]);
  assert.equal(pairs.nextCursor, null);
  // the invoice line links to the same combined id
  const inv = (await client.fetchPage({ kind: "invoice", cursor: null, since: null, pageSize: 50 })).records.at(-1)!;
  assert.equal(inv.lines?.[1]?.taxRateExternalId, combo);
  assert.equal(inv.lines?.[1]?.taxCents, 213 + 298);
  const compound = mapRecord("invoice", { id: "x", items: [{ subtotal: { raw: 1000 }, taxes: [{ amount: { raw: 50 }, salesTax: { id: "a" } }, { amount: { raw: 70 }, salesTax: { id: "b", isCompound: true } }] }] });
  assert.equal(compound.lines?.[0]?.taxRateExternalId, null);
  assert.equal(compound.lines?.[0]?.taxCents, 120);
});
