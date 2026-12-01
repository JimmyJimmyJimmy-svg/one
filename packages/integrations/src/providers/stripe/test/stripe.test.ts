import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderClient } from "../../types.ts";
import { createStripeClient, STRIPE_API_VERSION } from "../client.ts";
import { createMock } from "../mock.ts";
import { verifyStripeSignature } from "../webhook.ts";

async function drain(client: ProviderClient, kind: NeutralKind, since: string | null, pageSize = 2) {
  const records: NeutralRecord[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let watermark: string | null | undefined;
  do {
    const page = await client.fetchPage({ kind, cursor, since, pageSize });
    records.push(...page.records);
    cursor = page.nextCursor;
    watermark = page.watermark;
    pages++;
    assert.ok(pages < 100, "paging did not terminate");
  } while (cursor);
  return { records, pages, watermark };
}

function setup() {
  const mock = createMock();
  const client = createStripeClient({ kind: "api_key", apiKey: mock.secretKey }, mock.handle, { baseUrl: mock.baseUrl });
  return { mock, client };
}

async function caught(p: Promise<unknown>): Promise<ProviderError> {
  try { await p; } catch (e) { assert.ok(e instanceof ProviderError, "expected ProviderError"); return e; }
  assert.fail("expected an error");
}

test("testConnection returns the dashboard name and flags test keys as sandbox", async () => {
  const { client } = setup();
  { const t = await client.testConnection(); assert.deepEqual({ account: t.account, sandbox: t.sandbox }, { account: "Mock Goods (sandbox)", sandbox: true }); assert.ok(t.accountId, "provider account id"); }
});

test("customer backfill over >=3 pages equals the seed, newest first, with field mapping", async () => {
  const { mock, client } = setup();
  const { records, pages, watermark } = await drain(client, "customer", null, 2);
  assert.ok(pages >= 3, `pages=${pages}`);
  assert.deepEqual(records.map((r) => r.externalId).sort(), mock.db.customer.map((c) => String(c.id)).sort());
  assert.equal(new Set(records.map((r) => r.externalId)).size, records.length, "no duplicates across pages");
  assert.ok(watermark && !Number.isNaN(Date.parse(watermark)));
  const ben = records.find((r) => r.fields.email === "ben@example.test")!;
  assert.deepEqual(ben.fields, {
    name: "Ben Sample", email: "ben@example.test", phone: "+14165550101", currency: "CAD",
    address: "101 Example St, Unit 4", city: "Ottawa", region: "ON", postal_code: "K1P 1B1", country: "CA",
  });
  assert.equal(ben.kind, "customer");
  assert.equal(ben.updatedAt, null);
  // contract: documented paging params only, Bearer auth, pinned version
  const listCalls = mock.calls.filter((c) => c.path === "/v1/customers");
  assert.equal(listCalls[0]!.query.limit, "2");
  assert.equal(listCalls[0]!.query.starting_after, undefined);
  assert.equal(listCalls[1]!.query.starting_after, String(records[1]!.externalId));
  assert.ok(mock.seen.every((s) => s.scheme === "Bearer" && s.stripeVersion === STRIPE_API_VERSION));
});

test("invoices map cents, statuses, dates, and fetch lines beyond the embedded 10", async () => {
  const { mock, client } = setup();
  const { records } = await drain(client, "invoice", null, 2);
  assert.equal(records.length, mock.db.invoice.length);
  const big = records.find((r) => r.fields.number === "MOCK-0002")!;
  assert.equal(big.lines!.length, 12);
  assert.ok(mock.calls.some((c) => c.path === `/v1/invoices/${big.externalId}/lines` && c.query.starting_after?.endsWith("_9")));
  const seed = mock.db.invoice.find((i) => i.id === big.externalId)!;
  assert.equal(big.fields.total_cents, seed.total);
  assert.equal(big.fields.subtotal_cents, big.lines!.reduce((s, l) => s + l.amountCents, 0));
  assert.equal(big.fields.tax_cents, big.lines!.reduce((s, l) => s + (l.taxCents ?? 0), 0));
  assert.equal(big.fields.status, "open");
  assert.equal(big.fields.currency, "CAD");
  assert.match(String(big.fields.due_date), /^\d{4}-\d{2}-\d{2}$/);
  const l0 = big.lines![0]!;
  assert.deepEqual(l0, { description: "Line 1", quantity: 1, unitAmountCents: 15000, amountCents: 15000, itemExternalId: String(mock.db.product[0]!.id), taxCents: 1950 });
  const statuses = records.map((r) => r.fields.status).sort();
  assert.deepEqual(statuses, ["draft", "open", "paid", "void", "void"]);
});

test("products carry the expanded default price; subscriptions include canceled; charges link invoices", async () => {
  const { mock, client } = setup();
  const products = (await drain(client, "product", null, 3)).records;
  assert.equal(products.length, 4);
  const legacy = products.find((p) => p.fields.name === "Legacy add-on")!;
  assert.deepEqual(legacy.fields, { name: "Legacy add-on", description: "Legacy add-on (synthetic)", unit_price_cents: 999, currency: "CAD", active: false });
  assert.ok(mock.calls.some((c) => c.path === "/v1/products" && c.query["expand[]"] === "data.default_price"));

  const subs = (await drain(client, "subscription", null, 2)).records;
  assert.equal(subs.length, 4);
  assert.ok(subs.some((s) => s.fields.status === "canceled"));
  const trial = subs.find((s) => s.fields.status === "trialing")!;
  assert.equal(trial.fields.amount_cents, 5800);
  assert.equal(trial.fields.interval, "month");
  assert.equal(trial.fields.plan_name, "Monthly");
  assert.match(String(trial.fields.current_period_end), /Z$/);

  const pays = (await drain(client, "payment", null, 2)).records;
  assert.equal(pays.length, 5);
  const linked = pays.find((p) => (p.fields.applied_to as string[]).length === 1)!;
  assert.deepEqual(linked.fields.applied_to, [String(mock.db.invoice[0]!.id)]);
  assert.equal(linked.fields.amount_cents, mock.db.invoice[0]!.total);
  assert.equal(linked.fields.method, "card");
});

test("incremental uses /v1/events and returns only changed customers, including deletions", async () => {
  const { mock, client } = setup();
  const { watermark } = await drain(client, "customer", null, 5);
  const [c1, c2] = [String(mock.db.customer[1]!.id), String(mock.db.customer[2]!.id)];
  mock.update("customer", c1, { email: "ben.new@example.test" });
  mock.update("customer", c1, { phone: "+14165559999" });
  mock.remove("customer", c2);
  const added = mock.add("customer", { name: "Hal New", email: "hal@example.test" });
  mock.update("subscription", String(mock.db.subscription[0]!.id), { status: "past_due" }); // customer.subscription.* must be filtered out
  const { records } = await drain(client, "customer", watermark!, 2);
  const byId = new Map(records.map((r) => [r.externalId, r]));
  assert.deepEqual([...byId.keys()].sort(), [c1, c2, String(added.id)].sort());
  assert.equal(byId.get(c2)!.deleted, true);
  assert.equal(byId.get(c1)!.fields.phone, "+14165559999", "newest snapshot wins");
  assert.equal(byId.get(c1)!.fields.email, "ben.new@example.test");
  assert.ok(byId.get(c1)!.updatedAt);
  const ev = mock.calls.filter((c) => c.path === "/v1/events");
  assert.ok(ev.length >= 1);
  assert.equal(ev[0]!.query.type, "customer.*");
  assert.equal(ev[0]!.query["created[gte]"], String(Math.floor(Date.parse(watermark!) / 1000)));
});

test("since older than the 30-day event window falls back to a full list", async () => {
  const { mock, client } = setup();
  const old = new Date(Date.now() - 40 * 86400_000).toISOString();
  const { records } = await drain(client, "customer", old, 10);
  assert.equal(records.length, mock.db.customer.length);
  assert.ok(!mock.calls.some((c) => c.path === "/v1/events"));
});

test("errors: 401 -> auth, 429 -> rate_limited with retryAfterSeconds, 500 -> unavailable; no secrets in messages", async () => {
  const mock = createMock();
  const bad = createStripeClient({ kind: "api_key", apiKey: "sk_test_WRONG_key_not_real" }, mock.handle, { baseUrl: mock.baseUrl });
  const e1 = await caught(bad.testConnection());
  assert.equal(e1.code, "auth");
  assert.equal(e1.status, 401);
  const good = createStripeClient({ kind: "api_key", apiKey: mock.secretKey }, mock.handle, { baseUrl: mock.baseUrl });
  mock.failNext(429, 1, 7);
  const e2 = await caught(good.fetchPage({ kind: "customer", cursor: null, since: null, pageSize: 2 }));
  assert.equal(e2.code, "rate_limited");
  assert.equal(e2.retryAfterSeconds, 7);
  assert.ok(e2.retryable);
  mock.failNext(429);
  assert.equal((await caught(good.testConnection())).retryAfterSeconds, 30);
  mock.failNext(500);
  assert.equal((await caught(good.testConnection())).code, "unavailable");
  mock.failNext(401);
  const e5 = await caught(good.testConnection());
  for (const e of [e1, e2, e5]) {
    const text = `${e.message} ${JSON.stringify(e)} ${String(e.stack)}`;
    for (const secret of ["sk_test_WRONG", "1234", mock.secretKey, mock.secretKey.slice(0, 8), "Invalid API Key"]) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
  }
  const e6 = await caught(good.fetchPage({ kind: "event", cursor: null, since: null, pageSize: 2 }));
  assert.equal(e6.code, "invalid");
});

test("writer creates a customer with Idempotency-Key; replays return the same id", async () => {
  const { mock, client } = setup();
  const rec = { kind: "customer" as const, fields: { name: "Ivy Push", email: "ivy@example.test", city: "Toronto", country: "CA" } };
  const a = await client.push(rec, "idem-123");
  const b = await client.push(rec, "idem-123");
  assert.equal(a.externalId, b.externalId);
  assert.equal(mock.db.customer.filter((c) => c.email === "ivy@example.test").length, 1);
  const post = mock.seen.filter((s) => s.form !== null);
  assert.equal(post[0]!.idempotencyKey, "idem-123");
  assert.deepEqual(post[0]!.form, { name: "Ivy Push", email: "ivy@example.test", "address[city]": "Toronto", "address[country]": "CA" });
  const upd = await client.push({ ...rec, externalId: a.externalId, fields: { phone: "+15550001111" } }, "idem-456");
  assert.equal(upd.externalId, a.externalId);
  assert.equal(mock.db.customer.find((c) => c.id === a.externalId)!.phone, "+15550001111");
});

// ---- webhook signatures (expected value computed here from the documented scheme) ---------------------------
const SECRET = "whsec_test_synthetic_secret";
const sign = (t: number, body: string, secret = SECRET) => createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");

test("verifyStripeSignature accepts a valid header and any of several v1 values", () => {
  const body = JSON.stringify({ id: "evt_1", type: "customer.updated" });
  const t = 1_800_000_000;
  assert.deepEqual(verifyStripeSignature(SECRET, `t=${t},v1=${sign(t, body)}`, body, t + 10), { ok: true, timestamp: t });
  const rotated = `t=${t},v1=${sign(t, body, "whsec_old")},v1=${sign(t, body)},v0=deadbeef`;
  assert.equal(verifyStripeSignature(SECRET, rotated, new TextEncoder().encode(body), t).ok, true);
});

test("verifyStripeSignature rejects tampering, wrong secret, expiry and malformed headers", () => {
  const body = '{"id":"evt_2"}';
  const t = 1_800_000_000;
  const h = `t=${t},v1=${sign(t, body)}`;
  assert.deepEqual(verifyStripeSignature(SECRET, h, body.replace("2", "3"), t), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyStripeSignature("whsec_other", h, body, t), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyStripeSignature(SECRET, `t=${t + 1},v1=${sign(t, body)}`, body, t), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyStripeSignature(SECRET, h, body, t + 301), { ok: false, reason: "expired" });
  assert.equal(verifyStripeSignature(SECRET, h, body, t + 300).ok, true);
  assert.deepEqual(verifyStripeSignature(SECRET, h, body, t - 301), { ok: false, reason: "expired" });
  assert.deepEqual(verifyStripeSignature(SECRET, `v1=${sign(t, body)}`, body, t), { ok: false, reason: "malformed" });
  assert.deepEqual(verifyStripeSignature(SECRET, `t=${t},v0=${sign(t, body)}`, body, t), { ok: false, reason: "no_signature" });
  assert.deepEqual(verifyStripeSignature(SECRET, null, body, t), { ok: false, reason: "malformed" });
  assert.deepEqual(verifyStripeSignature(SECRET, `t=${t},v1=zz`, body, t), { ok: false, reason: "no_signature" });
});

test("incremental products and invoices re-read current objects (expand on retrieve, lines beyond 10)", async () => {
  const { mock, client } = setup();
  const prod = String(mock.db.product[0]!.id);
  mock.update("product", prod, { name: "Consulting hour (2027)" });
  const inv = String(mock.db.invoice[1]!.id);
  mock.update("invoice", inv, { status: "paid", amount_remaining: 0 });
  const since = new Date(Date.now() - 5000).toISOString();
  const products = (await drain(client, "product", since, 5)).records;
  assert.deepEqual(products.map((p) => [p.externalId, p.fields.name, p.fields.unit_price_cents]), [[prod, "Consulting hour (2027)", 15000]]);
  assert.ok(mock.calls.some((c) => c.path === `/v1/products/${prod}` && c.query["expand[]"] === "default_price"));
  const invoices = (await drain(client, "invoice", since, 5)).records;
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0]!.fields.status, "paid");
  assert.equal(invoices[0]!.lines!.length, 12);
});
