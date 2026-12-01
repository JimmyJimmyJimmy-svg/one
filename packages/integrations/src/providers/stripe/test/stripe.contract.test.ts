/**
 * Contract tests against stripe-mock (Stripe's official mock, generated from Stripe's OpenAPI spec). It rejects
 * any parameter the real API would reject, so these prove our requests are well formed and our mapping reads
 * real-shaped objects. They do NOT prove live behaviour (data is canned; paging, events and idempotency are not
 * stateful). The real-API check needs a test-mode key you supply (see e2e/mocks/mocks.sh).
 * Skipped unless ONE_MOCK_STRIPE_URL is set: `e2e/mocks/mocks.sh test`.
 * Webhook signatures are cross-checked with Stripe's own Node SDK (ONE_MOCKS_SDK_DIR) and a locally made secret.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes, createHmac } from "node:crypto";
import { ProviderError, type NeutralKind } from "../../types.ts";
import { createStripeClient } from "../client.ts";
import { verifyStripeSignature } from "../webhook.ts";
import { verifyInbound } from "../../../webhooks/inbound.ts";

const URL_ = process.env.ONE_MOCK_STRIPE_URL;
const SDK = process.env.ONE_MOCKS_SDK_DIR;
const skip = URL_ ? false : "ONE_MOCK_STRIPE_URL not set (run e2e/mocks/mocks.sh test)";
const KEY = "sk_test_" + "contract0000000000000000"; // stripe-mock accepts any sk_test_ key; never a real one

const client = () => createStripeClient({ kind: "api_key", apiKey: KEY }, (r) => fetch(r), { baseUrl: URL_ });

test("stripe-mock: testConnection reads the account and flags the test key as sandbox", { skip }, async () => {
  const r = await client().testConnection();
  assert.equal(r.sandbox, true);
  assert.match(r.account, /\(sandbox\)$/);
});

for (const kind of ["customer", "invoice", "payment", "subscription", "product"] as NeutralKind[]) {
  test(`stripe-mock: backfill page of ${kind} is accepted and maps to records`, { skip }, async () => {
    const page = await client().fetchPage({ kind, cursor: null, since: null, pageSize: 2 });
    assert.ok(page.records.length >= 1, "no records mapped");
    for (const r of page.records) {
      assert.equal(r.kind, kind);
      assert.ok(typeof r.externalId === "string" && r.externalId.length > 0);
      assert.ok(Object.keys(r.fields).length > 0, "empty fields");
    }
  });
  test(`stripe-mock: incremental (events) page of ${kind} is accepted`, { skip }, async () => {
    const since = new Date(Date.now() - 3600_000).toISOString();
    const page = await client().fetchPage({ kind, cursor: null, since, pageSize: 2 });
    assert.ok(Array.isArray(page.records));
    for (const r of page.records) assert.equal(r.kind, kind);
  });
}

test("stripe-mock: push creates then updates a customer with an idempotency key", { skip }, async () => {
  const c = client();
  const created = await c.push({ kind: "customer", fields: { name: "Contract Test", email: "contract@example.com", phone: "+15550100" } }, "idem-" + Date.now());
  assert.ok(created.externalId.startsWith("cus_"));
  const updated = await c.push({ kind: "customer", externalId: created.externalId, fields: { name: "Contract Test 2" } }, "idem2-" + Date.now());
  assert.equal(typeof updated.externalId, "string");
});

test("stripe-mock: a missing object comes back as not_found in plain words", { skip }, async () => {
  // stripe-mock answers 404 for paths it does not know; the client must classify, never echo the body.
  const res = await fetch(`${URL_}/v1/customers/cus_x/not-a-route`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(res.status, 404);
  const e = await createStripeClient({ kind: "api_key", apiKey: KEY }, () => Promise.resolve(res), { baseUrl: URL_ }).testConnection().catch((x) => x);
  assert.ok(e instanceof ProviderError);
  assert.equal(e.code, "not_found");
});

const sdkSkip = !SDK ? "ONE_MOCKS_SDK_DIR not set" : false;
test("webhook: Stripe SDK-signed header verifies here and in the inbound path; tampering fails", { skip: sdkSkip }, async () => {
  const Stripe = createRequire(SDK + "/")("stripe");
  const stripe = new Stripe(KEY);
  const secret = "whsec_" + randomBytes(24).toString("hex"); // local, generated per run
  const payload = JSON.stringify({ id: "evt_contract", object: "event", type: "customer.updated", data: { object: { id: "cus_1", object: "customer" } } });
  const now = Math.floor(Date.now() / 1000);
  const header: string = stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: now });
  assert.deepEqual(verifyStripeSignature(secret, header, payload, now), { ok: true, timestamp: now });
  assert.equal(verifyStripeSignature(secret, header, payload + " ", now).ok, false);
  assert.equal(verifyStripeSignature("whsec_other", header, payload, now).ok, false);
  assert.equal(verifyStripeSignature(secret, header, payload, now + 301).ok, false);
  const hmac = async (alg: "sha1" | "sha256", data: string) => {
    const d = createHmac(alg, secret).update(data, "utf8").digest();
    return { hex: d.toString("hex"), base64: d.toString("base64") };
  };
  const headers = new Headers({ "stripe-signature": header });
  assert.equal(await verifyInbound("stripe", { url: "https://x.test/h", headers, body: payload }, hmac, now), true);
  assert.equal(await verifyInbound("stripe", { url: "https://x.test/h", headers, body: payload.replace("cus_1", "cus_2") }, hmac, now), false);
  // And the other direction: a header we compute is accepted by Stripe's SDK.
  const ours = `t=${now},v1=${createHmac("sha256", secret).update(`${now}.${payload}`).digest("hex")}`;
  assert.equal(stripe.webhooks.constructEvent(payload, ours, secret).id, "evt_contract");
});
