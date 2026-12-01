import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { handleMock, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REALM, readToken, signToken, ACCESS_TTL_SECONDS } from "../mockhost.ts";
import { publicApiHref, unnumberedName, visibleConflictCount, waitingFor, xeroTenants } from "../service.ts";
import { CONNECTORS } from "../../connectors.ts";
import { attemptDelivery } from "../../webhooks/delivery.ts";
import { publicPayload, WEBHOOK_EVENTS } from "../../webhooks/events.ts";
import { verifyOneSignature } from "../../webhooks/outbound.ts";
import { createHmac } from "node:crypto";
import { newStream } from "../../sync/engine.ts";
import type { RecordTypeInfo } from "@one/contract";

const BASE = "https://one.example.com/api/public/acme/integrations/mock";
const basic = (a: string, b: string) => `Basic ${Buffer.from(`${a}:${b}`).toString("base64")}`;

async function authorize(challenge: string, redirect = "https://one.example.com/api/oauth/callback") {
  const u = new URL(`${BASE}/oauth/authorize`);
  for (const [k, v] of Object.entries({ client_id: MOCK_CLIENT_ID, redirect_uri: redirect, state: "st1", code_challenge: challenge, code_challenge_method: "S256", response_type: "code" })) u.searchParams.set(k, v);
  return handleMock(new Request(u), ["oauth", "authorize"]);
}
const token = (form: Record<string, string>, auth = basic(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET), now?: number) =>
  handleMock(new Request(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: auth }, body: new URLSearchParams(form).toString() }), ["oauth", "token"], now);

test("test host: authorize -> code exchange with PKCE -> refresh -> API, tokens expire", async () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const r = await authorize(challenge);
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location")!);
  assert.equal(loc.searchParams.get("state"), "st1");
  assert.equal(loc.searchParams.get("realmId"), MOCK_REALM);
  const code = loc.searchParams.get("code")!;
  // wrong verifier refused
  assert.equal((await token({ grant_type: "authorization_code", code, redirect_uri: "https://one.example.com/api/oauth/callback", code_verifier: "nope" })).status, 400);
  // wrong client refused
  assert.equal((await token({ grant_type: "authorization_code", code, redirect_uri: "https://one.example.com/api/oauth/callback", code_verifier: verifier }, basic(MOCK_CLIENT_ID, "bad"))).status, 401);
  const t1 = await (await token({ grant_type: "authorization_code", code, redirect_uri: "https://one.example.com/api/oauth/callback", code_verifier: verifier })).json() as Record<string, any>;
  assert.equal(t1.expires_in, ACCESS_TTL_SECONDS);
  assert.ok(readToken("at", t1.access_token));
  // body client auth also works; refresh issues a new generation
  const t2 = await (await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: MOCK_CLIENT_ID, client_secret: MOCK_CLIENT_SECRET }, "")).json() as Record<string, any>;
  assert.equal(readToken("at", t2.access_token)!.gen, 2);
  // API with a live token reaches the QuickBooks mock; generation is reported
  const api = await handleMock(new Request(`${BASE}/api/quickbooks/v3/company/${MOCK_REALM}/companyinfo/${MOCK_REALM}?minorversion=75`, { headers: { authorization: `Bearer ${t2.access_token}`, accept: "application/json" } }), ["api", "quickbooks", "v3", "company", MOCK_REALM, "companyinfo", MOCK_REALM]);
  assert.equal(api.status, 200, await api.clone().text());
  assert.equal(api.headers.get("x-mock-token-generation"), "2");
  // expired access token -> 401 (drives core's refresh-on-401)
  const late = Date.now() + (ACCESS_TTL_SECONDS + 5) * 1000;
  const exp = await handleMock(new Request(`${BASE}/api/quickbooks/v3/company/${MOCK_REALM}/companyinfo/${MOCK_REALM}`, { headers: { authorization: `Bearer ${t2.access_token}` } }), ["api", "quickbooks", "v3", "company", MOCK_REALM, "companyinfo", MOCK_REALM], late);
  assert.equal(exp.status, 401);
  // forged token refused
  assert.equal(readToken("at", t2.access_token.slice(0, -2) + "xx"), null);
  assert.equal(readToken("rt", t2.access_token), null);
});

test("test host: authorize refuses non-PKCE, wrong client and plain-http redirects", async () => {
  const u = new URL(`${BASE}/oauth/authorize`);
  u.searchParams.set("client_id", MOCK_CLIENT_ID); u.searchParams.set("redirect_uri", "https://x.example/cb"); u.searchParams.set("state", "s");
  assert.equal((await handleMock(new Request(u), ["oauth", "authorize"])).status, 400);
  assert.equal((await authorize("abc", "http://evil.example/cb")).status, 400);
  assert.equal((await token({ grant_type: "password" })).status, 400);
  assert.ok(signToken("code", {}).startsWith("code."));
});

test("waitingFor: invoices wait for customers until customers finished one run", () => {
  const def = CONNECTORS.quickbooks!;
  const types = [{ ref: "erp.invoice", dependsOn: ["erp.customer", "erp.item", "erp.account"] }, { ref: "erp.customer" }] as unknown as RecordTypeInfo[];
  const mk = (id: string, kind: string, ref: string, wm: string | null, status = "idle") => ({ id, kind, record_ref: ref, enabled: true, state: { ...newStream(), watermark: wm, status: status as never } });
  const cust = mk("c", "customer", "erp.customer", null), inv = mk("i", "invoice", "erp.invoice", null), pay = mk("p", "payment", "erp.payment", null);
  assert.deepEqual(waitingFor(inv, [cust, inv, pay], def, types).map((x) => x.id), ["c"]);
  assert.deepEqual(waitingFor(cust, [cust, inv, pay], def, types), []);
  // payment has no dependsOn in types -> waits for all earlier streams (import order)
  assert.deepEqual(waitingFor(pay, [cust, inv, pay], def, types).map((x) => x.id).sort(), ["c", "i"]);
  const custDone = mk("c", "customer", "erp.customer", "2026-11-28T00:00:00Z");
  assert.deepEqual(waitingFor(inv, [custDone, inv], def, types), []);
  const custRunning = mk("c", "customer", "erp.customer", "2026-11-28T00:00:00Z", "running");
  assert.deepEqual(waitingFor(inv, [custRunning, inv], def, types).map((x) => x.id), ["c"]);
  // disabled earlier stream never blocks
  assert.deepEqual(waitingFor(inv, [{ ...cust, enabled: false }, inv], def, types), []);
  // tax stream added to an existing connection: blocks while it has not run, not once it is failing
  const t2 = [...types, { ref: "erp.tax_rate" }] as unknown as RecordTypeInfo[];
  (t2[0] as { dependsOn: string[] }).dependsOn = ["erp.customer", "erp.tax_rate"];
  const tax = { ...mk("t", "tax_rate", "erp.tax_rate", null), state: { ...newStream(), addedLater: true } };
  assert.deepEqual(waitingFor(inv, [custDone, tax, inv], def, t2).map((x) => x.id), ["t"]);
  const taxFailing = { ...tax, state: { ...tax.state, lastError: { code: "invalid" as const, message: "x", at: "2026-11-29T00:00:00Z" } } };
  assert.deepEqual(waitingFor(inv, [custDone, taxFailing, inv], def, t2), []);
  // a failing stream that was there from the start still blocks (unchanged)
  const taxNew = { ...taxFailing, state: { ...taxFailing.state, addedLater: undefined } };
  assert.deepEqual(waitingFor(inv, [custDone, taxNew, inv], def, t2).map((x) => x.id), ["t"]);
});

test("outbound delivery: signed body verifies with the endpoint secret; headers and envelope", async () => {
  const secret = "whsec_test_secret_value_123";
  let seen: Request | null = null;
  const r = await attemptDelivery(
    { endpointId: "e1", eventId: "ev_1", type: "crm.deal.won", occurredAt: "2026-11-28T10:00:00.000Z", data: publicPayload({ dealId: "d1", depth: 2, fromReplay: false }), attempt: 2, firstAttemptAt: null },
    { url: "https://hooks.example.com/in", secret_connection_id: "sc1" }, "acme",
    { now: () => new Date(), hmac: async (_id, data) => ({ hex: createHmac("sha256", secret).update(data).digest("hex") }), post: async (_id, req) => { seen = req; return new Response("ok", { status: 200 }); } },
  );
  assert.equal(r.status, 200);
  const req = seen as unknown as Request;
  const body = await req.text();
  assert.equal(req.method, "POST");
  assert.equal(req.headers.get("one-event-type"), "crm.deal.won");
  assert.equal(req.headers.get("one-delivery-attempt"), "2");
  assert.ok(verifyOneSignature(secret, req.headers.get("one-signature"), body));
  assert.equal(verifyOneSignature("other", req.headers.get("one-signature"), body), false);
  const env = JSON.parse(body);
  assert.deepEqual(env, { id: "ev_1", type: "crm.deal.won", created_at: "2026-11-28T10:00:00.000Z", workspace: "acme", data: { dealId: "d1" } });
});

test("outbound delivery: network failure reports null status (retry), events list is unique", async () => {
  const r = await attemptDelivery({ endpointId: "e", eventId: "x", type: "t", occurredAt: new Date().toISOString(), data: {}, attempt: 1, firstAttemptAt: null }, { url: "https://h.example", secret_connection_id: "s" }, "w",
    { now: () => new Date(), hmac: async () => ({ hex: "00" }), post: async () => { throw new Error("down"); } });
  assert.equal(r.status, null);
  assert.equal(new Set(WEBHOOK_EVENTS.map((e) => e.type)).size, WEBHOOK_EVENTS.length);
});

test("publicApiHref maps publicHref (/p/...) to the public API path", () => {
  const ctx = { publicHref: (...s: string[]) => `https://one.example.com/p/acme/integrations${s.length ? "/" + s.join("/") : ""}` };
  assert.equal(publicApiHref(ctx, "hooks", "tok"), "https://one.example.com/api/public/acme/integrations/hooks/tok");
  assert.equal(publicApiHref(ctx, "mock"), "https://one.example.com/api/public/acme/integrations/mock");
});

test("xeroTenants keeps organisations only and never throws on odd bodies", async () => {
  const ok = await xeroTenants(async () => Response.json([{ tenantId: "t1", tenantName: "Demo Co", tenantType: "ORGANISATION" }, { tenantId: "p1", tenantType: "PRACTICEMANAGER" }, { nope: 1 }]));
  assert.deepEqual(ok, [{ id: "t1", name: "Demo Co" }]);
  assert.deepEqual(await xeroTenants(async () => Response.json({ weird: true })), []);
  await assert.rejects(() => xeroTenants(async () => new Response("", { status: 401 })), /did not accept/);
});

test("visibleConflictCount: counts only kinds of record this person can read (badge, home, connection page agree)", () => {
  const rows = [{ record_ref: "crm.contact", n: 3 }, { record_ref: "erp.invoice", n: 2 }, { record_ref: "erp.bill", n: 4 }];
  assert.equal(visibleConflictCount(rows, [{ ref: "crm.contact" }, { ref: "erp.bill" }]), 7);
  assert.equal(visibleConflictCount(rows, []), 0);
  assert.equal(visibleConflictCount([], [{ ref: "crm.contact" }]), 0);
});

test("currencyMismatch: warns only when both currencies are known and differ", async () => {
  const { currencyMismatch } = await import("../service.ts");
  assert.deepEqual(currencyMismatch("NZD", "USD"), { theirs: "NZD", ours: "USD" });
  assert.deepEqual(currencyMismatch(" nzd", "usd"), { theirs: "NZD", ours: "USD" });
  assert.equal(currencyMismatch("USD", "USD"), null);
  assert.equal(currencyMismatch(undefined, "USD"), null);
  assert.equal(currencyMismatch("NZD", ""), null);
  assert.equal(currencyMismatch("dollars", "USD"), null);
});

test("test host: Xero (connections + Organisation through the real client) and Wave answer with a live token; refuse without", async () => {
  process.env.ONE_INTEGRATIONS_MOCKS_SECRET ??= "unit-test-secret-0123456789";
  const at = signToken("at", { gen: 1, exp: Math.floor(Date.now() / 1000) + 30 });
  const viaMock = (provider: string) => async (req: Request) => {
    const u = new URL(req.url);
    const rest = u.pathname.replace(/^.*\/mock\//, "").split("/");
    const h = new Headers(req.headers); h.set("authorization", `Bearer ${at}`);
    return handleMock(new Request(req.url, { method: req.method, headers: h, body: req.method === "GET" ? undefined : await req.text() }), rest);
  };
  const tenants = await xeroTenants(viaMock("xero"), `${BASE}/api/xero`);
  assert.equal(tenants.length, 1);
  const { createXeroClient } = await import("../../providers/xero/client.ts");
  const xero = createXeroClient({ kind: "oauth2", accessToken: "ignored", tenantId: tenants[0]!.id }, viaMock("xero"), { baseUrl: `${BASE}/api/xero` });
  assert.deepEqual(await xero.testConnection(), { account: "Demo Company (NZ) (demo company)", sandbox: true, currency: "NZD" });
  const { createWaveClient } = await import("../../providers/wave/client.ts");
  const wave = createWaveClient({ kind: "oauth2", accessToken: "ignored" }, viaMock("wave"), { baseUrl: `${BASE}/api/wave` });
  assert.equal((await wave.testConnection()).currency, "CAD");
  const page = await wave.fetchPage({ kind: "customer", cursor: null, pageSize: 50, since: null } as never);
  assert.ok(page.records.length > 0);
  // no / forged token -> 401 for every mocked provider
  for (const p of ["xero", "wave", "quickbooks"]) {
    assert.equal((await handleMock(new Request(`${BASE}/api/${p}/x`, { headers: { authorization: "Bearer nope" } }), ["api", p, "x"])).status, 401);
  }
  // unknown provider is not served
  assert.equal((await handleMock(new Request(`${BASE}/api/stripe/x`, { headers: { authorization: `Bearer ${at}` } }), ["api", "stripe", "x"])).status, 404);
});

test("test host: authorize only redirects to this host; odd signatures are refused without throwing", async () => {
  const r = await authorize("x".repeat(43), "https://evil.example/api/oauth/callback");
  assert.equal(r.status, 400);
  assert.match(await r.text(), /redirect_uri host/);
  assert.equal((await authorize("x".repeat(43))).status, 302);
  const t = signToken("at", { gen: 1 });
  assert.equal(readToken("at", t.slice(0, -1) + "é"), null);
});

test("disconnect wording: record names for people, field keys shown as labels", async () => {
  const { recordName, plainKeptReason } = await import("../service.ts");
  assert.equal(recordName({ name: "Northfield Dental" }), "Northfield Dental");
  assert.equal(recordName({ number: "1002" }, "Invoice"), "Invoice 1002");
  assert.equal(recordName({}, "Bill"), "Bill");
  const t = { fields: [{ key: "balance_cents", label: "Still to pay" }, { key: "status", label: "Status" }] } as never;
  assert.equal(plainKeptReason("Changed in One since the import (balance_cents, status).", t), "Changed in One since the import (Still to pay, Status).");
  assert.equal(plainKeptReason("Changed (tax_cents).", undefined), "Changed (tax).");
});

test("accountKey: same provider account -> same key; test-host and real never share; no identity -> null", async () => {
  const { accountKey } = await import("../service.ts");
  assert.equal(accountKey("quickbooks", { realmId: "123", account: "A" }), accountKey("quickbooks", { realmId: "123", account: "B" }));
  assert.notEqual(accountKey("quickbooks", { realmId: "123" }), accountKey("quickbooks", { realmId: "123", mock: true }));
  assert.equal(accountKey("wave", { account: "Maple Print Co." }), null, "a display name alone is not an identity");
  assert.equal(accountKey("wave", { accountId: "QnVz" }), "qnvz");
  assert.equal(accountKey("stripe", { account: "Acme", accountId: "acct_1" }), "acct_1");
  assert.notEqual(accountKey("stripe", { accountId: "acct_1", sandbox: true }), accountKey("stripe", { accountId: "acct_1" }));
  assert.equal(accountKey("xero", {}), null);
});

test("test host: Google (People, Calendar, Gmail) through the stateless host: full run, then incremental with its tokens", async () => {
  process.env.ONE_INTEGRATIONS_MOCKS_SECRET ??= "unit-test-secret-0123456789";
  const at = signToken("at", { gen: 1, exp: Math.floor(Date.now() / 1000) + 30 });
  const via = async (req: Request) => {
    const rest = new URL(req.url).pathname.replace(/^.*\/mock\//, "").split("/");
    const h = new Headers(req.headers); h.set("authorization", `Bearer ${at}`);
    return handleMock(new Request(req.url, { method: req.method, headers: h }), rest);
  };
  const { createGoogleClient } = await import("../../providers/google/client.ts");
  const g = createGoogleClient({ kind: "oauth2", accessToken: "ignored" }, via, { baseUrl: `${BASE}/api/google` });
  assert.match((await g.testConnection()).account, /@/);
  for (const kind of ["contact", "event", "message"] as const) {
    let cursor: string | null = null, n = 0, next: unknown = null;
    for (let i = 0; i < 20; i++) {
      const p = await g.fetchPage({ kind, cursor, since: null, pageSize: 100 });
      n += p.records.length; cursor = p.nextCursor; next = (p as { nextSync?: unknown }).nextSync ?? next;
      if (!cursor) break;
    }
    assert.ok(n > 0, `${kind} records`);
    // incremental from "now": must not throw (expired-token handling, if any, falls back to a full run)
    const inc = await g.fetchPage({ kind, cursor: null, since: new Date().toISOString(), pageSize: 100 });
    assert.ok(Array.isArray(inc.records), `${kind} incremental`);
  }
});

test("editedSince: a person's edit after our last write counts at any later time; our own writes and the disconnect's do not", async () => {
  const { editedSince } = await import("../service.ts");
  const link = "2026-11-29T10:00:00Z", start = Date.parse("2026-11-29T12:00:00Z");
  assert.equal(editedSince("2026-11-29T10:00:00.500Z", link, start), false, "same write (trigger now())");
  assert.equal(editedSince("2026-11-29T10:30:00Z", link, start), true, "edited later, even if other syncs ran since");
  assert.equal(editedSince("2026-11-29T12:00:01Z", link, start), false, "changed by the disconnect itself (void touches customer)");
  assert.equal(editedSince("2026-11-29T09:00:00Z", link, start), false);
});

test("disconnect outcome, own-app shapes, payment names (design B M6/M7, check A2 m2)", async () => {
  const { keptOutcome, ownAppShapeError, recordName } = await import("../service.ts");
  assert.equal(keptOutcome("It was in the books, so it was voided (reversed) rather than deleted."), "voided");
  assert.equal(keptOutcome("Already void"), "kept");
  assert.equal(keptOutcome("Named only on voided documents, so it was archived; the books keep the trail."), "archived"); // check B2 M7: the verb after "so" decides
  assert.equal(keptOutcome("Used by entries or documents in One, so it was archived instead of deleted."), "archived");
  assert.equal(keptOutcome("Changed in One after it was brought in, so kept."), "kept");
  assert.match(ownAppShapeError("quickbooks", "madeup-client-id", "madeup-secret-value") ?? "", /starts with AB/);
  assert.equal(ownAppShapeError("quickbooks", "AB" + "x1".repeat(24), "s3".repeat(20)), null);
  assert.match(ownAppShapeError("xero", "not-a-hex-client-id", "secretsecret") ?? "", /32 letters/);
  assert.match(ownAppShapeError("google", "1234-abc", "GOCSPX-abcdefgh") ?? "", /googleusercontent/);
  assert.equal(ownAppShapeError("google", "1234-abc.apps.googleusercontent.com", "GOCSPX-abcdefgh"), null);
  assert.equal(recordName({ date: "2026-11-01", amount_cents: 50000, currency: "CAD" }, "Payment"), "Payment · CAD 500.00 · 2026-11-01");
});

test("disconnect names drafts without a number by the source's short id (erp 12:11Z)", () => {
  const f = { status: "draft", counterparty_name: "Ridgeway", currency: "NZD", total_cents: 125000 };
  assert.equal(unnumberedName(f, "Invoice", "1042", "Xero"), "Draft invoice · ID 1042 in Xero · Ridgeway · NZD 1,250.00");
  assert.equal(unnumberedName(f, "Invoice", "8f1c2b7e-0000-4000-8000-1234567890ab", "Xero"), "Draft invoice · Ridgeway · NZD 1,250.00");
  assert.equal(unnumberedName({ ...f, status: "issued", number: "INV-7" }, "Invoice", "1042", "Xero"), "Invoice INV-7 · Ridgeway · NZD 1,250.00");
  assert.equal(unnumberedName({ name: "Acorn" }, "Customer", "12", "Wave"), "Acorn");
});

test("keptOutcome: Operations and CRM keep reasons map to what happened (check B2 M7)", async () => {
  const { keptOutcome } = await import("../service.ts");
  assert.equal(keptOutcome("Already in your books, so voided (reversed) instead of deleted, with the payment the import made to mark it paid."), "voided");
  assert.equal(keptOutcome("Draft, never in the books, so it was voided."), "voided");
  assert.equal(keptOutcome("Has payments that stay in One, so kept."), "kept");
  assert.equal(keptOutcome("Their app is turned off, so they were left in place."), "kept");
  assert.equal(keptOutcome("Changed in One after it was brought in (for example a payment recorded in One), so kept."), "kept");
});

test("kindLabelled + paidChoices (B3 n12, A4 obs a)", async () => {
  const { kindLabelled, paidChoices } = await import("../service.ts");
  assert.equal(kindLabelled("Exempt", "Tax rate"), "Tax rate: Exempt");
  assert.equal(kindLabelled("Payment · ID 300 in QuickBooks Online · USD 100.00", "Payment"), "Payment: ID 300 in QuickBooks Online · USD 100.00");
  assert.equal(kindLabelled("Draft invoice · ID 1042 in Xero", "Invoice"), "Draft invoice: ID 1042 in Xero");
  // B4 n12: no "Bill: Bill B-300"; a name that only starts with the kind word is left whole.
  assert.equal(kindLabelled("Bill B-300 · Northwind", "Bill"), "Bill: B-300 · Northwind");
  assert.equal(kindLabelled("Product Hunt", "Product"), "Product: Product Hunt");
  assert.equal(kindLabelled("Payment", "Payment"), "Payment");
  const opts = [{ value: "payments", label: "Their payments come in too" }, { value: "mark_paid", label: "Mark them paid" }];
  assert.equal(paidChoices("paid_documents", opts, [{ record_ref: "erp.payment", enabled: true }], "Xero")![0]!.label, "Their payments come in too");
  assert.equal(paidChoices("paid_documents", opts, [{ record_ref: "erp.invoice", enabled: true }], "Wave")![0]!.label, "Leave them unpaid in One (Wave does not send payments)");
  assert.equal(paidChoices("other", opts, [], "Wave"), opts);
});
