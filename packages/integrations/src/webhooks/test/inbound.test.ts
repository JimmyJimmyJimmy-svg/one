import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { checkInbound, verifyInbound, twilioSignedData, tokenHash, publicApiHref, flattenRow } from "../inbound.ts";
import { computeTwilioSignature } from "../../providers/twilio/webhook.ts";
import { sign } from "../outbound.ts";

/** Fake of ctx.connections.hmac bound to one secret. */
const hmacWith = (secret: string | Buffer) => async (alg: "sha1" | "sha256", data: string) => {
  const d = createHmac(alg, secret).update(data).digest();
  return { hex: d.toString("hex"), base64: d.toString("base64") };
};
const T = 1_764_331_200;

test("stripe + one_hmac schemes via hmac callback; replay and tamper refused", async () => {
  const body = '{"id":"evt_1"}';
  const h = new Headers({ "stripe-signature": sign(["whsec_abc"], body, T) });
  assert.equal(await verifyInbound("stripe", { url: "https://x/h", headers: h, body }, hmacWith("whsec_abc"), T + 1), true);
  assert.equal(await verifyInbound("stripe", { url: "https://x/h", headers: h, body: body + "x" }, hmacWith("whsec_abc"), T), false);
  assert.equal(await verifyInbound("stripe", { url: "https://x/h", headers: h, body }, hmacWith("whsec_abc"), T + 400), false);
  assert.equal(await verifyInbound("stripe", { url: "https://x/h", headers: h, body }, hmacWith("other"), T), false);
  const o = new Headers({ "one-signature": sign(["s1"], body, T) });
  assert.equal(await verifyInbound("one_hmac", { url: "https://x/h", headers: o, body }, hmacWith("s1"), T), true);
  assert.equal(await verifyInbound("one_hmac", { url: "https://x/h", headers: new Headers(), body }, hmacWith("s1"), T), false);
});

test("twilio: signed data matches the provider-helper algorithm; form params sorted", async () => {
  const url = "https://one.example/api/public/acme/integrations/hooks/tok";
  const body = "To=%2B15005550006&From=%2B14155551212&Body=Hi+there&MessageSid=SM1";
  const params = new URLSearchParams(body);
  const expected = computeTwilioSignature("tw_token", url, Object.fromEntries(params));
  assert.equal(createHmac("sha1", "tw_token").update(twilioSignedData(url, params)).digest("base64"), expected);
  const headers = new Headers({ "x-twilio-signature": expected, "content-type": "application/x-www-form-urlencoded" });
  assert.equal(await verifyInbound("twilio", { url, headers, body }, hmacWith("tw_token")), true);
  assert.equal(await verifyInbound("twilio", { url: url + "?x=1", headers, body }, hmacWith("tw_token")), false);
  // behind a proxy the server sees an internal host: only the public address (what Twilio was given) verifies
  assert.equal(await verifyInbound("twilio", { url: "http://127.0.0.1:3000/api/public/acme/integrations/hooks/tok", headers, body }, hmacWith("tw_token")), false);
  const ctx = { publicHref: (...s: string[]) => `https://one.example/p/acme/integrations/${s.join("/")}` };
  assert.equal(publicApiHref(ctx, "hooks", "tok"), url);
});

test("svix scheme with decoded key; token hash is sha256 hex", async () => {
  const key = Buffer.from("c2VjcmV0LWtleS1ieXRlcw==", "base64");
  const body = '{"type":"email.delivered"}';
  const sig = createHmac("sha256", key).update(`msg_1.${T}.${body}`).digest("base64");
  const headers = new Headers({ "svix-id": "msg_1", "svix-timestamp": String(T), "svix-signature": `v1,bad v1,${sig}` });
  assert.equal(await verifyInbound("svix", { url: "u", headers, body }, hmacWith(key), T), true);
  assert.equal(await verifyInbound("svix", { url: "u", headers, body }, hmacWith(key), T + 999), false);
  assert.match(tokenHash("abc"), /^[0-9a-f]{64}$/);
});

test("a JSON list stays a list: joined with the separator list fields split on (check A2 n4)", () => {
  assert.deepEqual(flattenRow({ name: "Ada", tags: ["first", "second"], extra: [1, null, { x: 1 }], org: { name: "Acme" } }), { name: "Ada", tags: "first; second", extra: "1", "org.name": "Acme" });
});

test("replay key comes from the signed parts, not the header text", async () => {
  const body = '{"id":"evt_1"}';
  const mac = hmacWith("s1");
  const v1 = createHmac("sha256", "s1").update(`${T}.${body}`).digest("hex");
  const req = (sig: string, name = "one-signature") => ({ url: "https://x/h", headers: new Headers({ [name]: sig }), body });
  const a = await checkInbound("one_hmac", req(`t=${T},v1=${v1}`), mac, T);
  const b = await checkInbound("one_hmac", req(`t=${T},v1=${v1},v1=00`), mac, T);
  const c = await checkInbound("one_hmac", req(`v1=00, t=${T} ,v1=${v1}`), mac, T);
  assert.ok(a.ok && b.ok && c.ok);
  assert.ok(a.replayKey);
  assert.equal(b.replayKey, a.replayKey);
  assert.equal(c.replayKey, a.replayKey);
  // stripe scheme gets a key too (it had no replay check)
  const s = await checkInbound("stripe", req(`t=${T},v1=${v1},v0=zz`, "stripe-signature"), mac, T);
  assert.ok(s.ok && s.replayKey && s.replayKey !== a.replayKey);
  // a new timestamp is a new request
  const v1b = createHmac("sha256", "s1").update(`${T + 1}.${body}`).digest("hex");
  assert.notEqual((await checkInbound("one_hmac", req(`t=${T + 1},v1=${v1b}`), mac, T)).replayKey, a.replayKey);
  // refused requests carry no key
  assert.deepEqual(await checkInbound("one_hmac", req(`t=${T},v1=00`), mac, T), { ok: false, replayKey: null });
  // svix: the signed message id, whatever extra signatures are listed
  const key = Buffer.from("svixsecretsvixsecret");
  const sv = createHmac("sha256", key).update(`msg_1.${T}.${body}`).digest("base64");
  const sreq = (sig: string) => ({ url: "https://x/h", headers: new Headers({ "svix-id": "msg_1", "svix-timestamp": String(T), "svix-signature": sig }), body });
  const x = await checkInbound("svix", sreq(`v1,${sv}`), hmacWith(key), T);
  const y = await checkInbound("svix", sreq(`v1,AAAA v1,${sv}`), hmacWith(key), T);
  assert.equal(x.replayKey, "svix:msg_1");
  assert.equal(y.replayKey, x.replayKey);
  // twilio: nothing signed identifies the event, so no key (record addresses refuse twilio)
  assert.equal((await checkInbound("token_only", req(""), mac, T)).replayKey, null);
});

test("a Stripe retry (new t, same event) has the same key", async () => {
  const body = '{"id":"evt_1Abc","type":"invoice.paid"}';
  const mac = hmacWith("whsec_abc");
  const at = async (t: number) => checkInbound("stripe", { url: "https://x/h", headers: new Headers({ "stripe-signature": `t=${t},v1=${createHmac("sha256", "whsec_abc").update(`${t}.${body}`).digest("hex")}` }), body }, mac, t);
  const a = await at(T), b = await at(T + 3600);
  assert.ok(a.ok && b.ok);
  assert.equal(a.replayKey, "stripe-event:evt_1Abc");
  assert.equal(b.replayKey, a.replayKey);
});
