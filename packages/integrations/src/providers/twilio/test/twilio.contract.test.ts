/**
 * Contract tests against Prism serving Twilio's published OpenAPI spec (twilio-oai, api v2010). Prism rejects
 * requests that break the spec (422 / 401), so these prove our requests are well formed and our mapping reads
 * spec-shaped objects. Canned data: they do NOT prove delivery, trial limits or paging end. The real-API check
 * needs Twilio test credentials you supply. Skipped unless ONE_MOCK_TWILIO_URL is set.
 * Signatures are cross-checked with Twilio's own Node SDK (ONE_MOCKS_SDK_DIR) and a locally generated token.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes, createHmac } from "node:crypto";
import { createTwilioClient } from "../client.ts";
import { computeTwilioSignature, verifyTwilioSignature } from "../webhook.ts";
import { verifyInbound } from "../../../webhooks/inbound.ts";

const URL_ = process.env.ONE_MOCK_TWILIO_URL;
const SDK = process.env.ONE_MOCKS_SDK_DIR;
const skip = URL_ ? false : "ONE_MOCK_TWILIO_URL not set (run e2e/mocks/mocks.sh test)";
const SID = "AC" + "0".repeat(32); // fake; never a real account
const client = () => createTwilioClient({ kind: "basic", username: SID, password: "contract-token" }, (r) => fetch(r), { baseUrl: URL_ });

test("prism/twilio: testConnection reads the account", { skip }, async () => {
  const r = await client().testConnection();
  assert.equal(typeof r.account, "string");
  assert.equal(typeof r.sandbox, "boolean");
});

for (const kind of ["message", "call"] as const) {
  test(`prism/twilio: first page and next page of ${kind}s are accepted and map`, { skip }, async () => {
    const c = client();
    const p1 = await c.fetchPage({ kind, cursor: null, since: null, pageSize: 2 });
    assert.ok(p1.records.length >= 1);
    for (const r of p1.records) { assert.equal(r.kind, kind); assert.ok(r.externalId.length > 0); }
    if (kind === "message") assert.equal(p1.records[0]!.fields.channel, "sms");
    // Prism's canned next_page_uri names a different account; the client must refuse a foreign cursor.
    if (p1.nextCursor && !p1.nextCursor.startsWith(`/2010-04-01/Accounts/${SID}/`)) {
      await assert.rejects(c.fetchPage({ kind, cursor: p1.nextCursor, since: null, pageSize: 2 }));
    }
    const own = `/2010-04-01/Accounts/${SID}/${kind === "message" ? "Messages" : "Calls"}.json?PageSize=2&Page=1&PageToken=PAtest`;
    const p2 = await c.fetchPage({ kind, cursor: own, since: null, pageSize: 2 });
    assert.ok(Array.isArray(p2.records));
  });
  test(`prism/twilio: incremental ${kind} filter is accepted`, { skip }, async () => {
    const page = await client().fetchPage({ kind, cursor: null, since: "2019-01-01T00:00:00Z", pageSize: 2 });
    assert.ok(Array.isArray(page.records));
  });
}

test("prism/twilio: sending an SMS (From and Messaging Service) passes spec validation", { skip }, async () => {
  const c = client();
  const a = await c.push({ kind: "message", fields: { to: ["+15550100"], from: "+15550199", body: "Contract test" } }, "k1");
  assert.match(a.externalId, /^(SM|MM)/);
  const b = await c.push({ kind: "message", fields: { to: ["+15550100"], from: "MG" + "0".repeat(32), body: "Contract test" } }, "k2");
  assert.equal(typeof b.externalId, "string");
});

test("prism/twilio: missing credentials are refused before any call", { skip }, async () => {
  const c = createTwilioClient({ kind: "basic", username: "not-a-sid", password: "x" }, (r) => fetch(r), { baseUrl: URL_ });
  await assert.rejects(c.testConnection(), (e: Error & { code?: string }) => e.code === "auth");
});

const sdkSkip = !SDK ? "ONE_MOCKS_SDK_DIR not set" : false;
test("webhook: Twilio SDK signature matches ours; verify accepts it here and in the inbound path", { skip: sdkSkip }, async () => {
  const twilio = createRequire(SDK + "/")("twilio");
  const token = randomBytes(16).toString("hex"); // local, generated per run
  const url = "https://one.example.test/api/public/ws/integrations/hooks/tok?x=1";
  const params = { MessageSid: "SM" + "1".repeat(32), MessageStatus: "delivered", To: "+15550100", Body: "a b&c=d" };
  const sdkSig: string = twilio.getExpectedTwilioSignature(token, url, params);
  assert.equal(computeTwilioSignature(token, url, params), sdkSig);
  assert.equal(verifyTwilioSignature(token, url, params, sdkSig), true);
  assert.equal(twilio.validateRequest(token, computeTwilioSignature(token, url, params), url, params), true);
  assert.equal(verifyTwilioSignature(token, url, { ...params, MessageStatus: "failed" }, sdkSig), false);
  const hmac = async (alg: "sha1" | "sha256", data: string) => {
    const d = createHmac(alg, token).update(data, "utf8").digest();
    return { hex: d.toString("hex"), base64: d.toString("base64") };
  };
  const body = new URLSearchParams(params).toString();
  assert.equal(await verifyInbound("twilio", { url, headers: new Headers({ "x-twilio-signature": sdkSig, "content-type": "application/x-www-form-urlencoded" }), body }, hmac), true);
  assert.equal(await verifyInbound("twilio", { url, headers: new Headers({ "x-twilio-signature": sdkSig, "content-type": "application/x-www-form-urlencoded" }), body: body + "&Extra=1" }, hmac), false);
});
