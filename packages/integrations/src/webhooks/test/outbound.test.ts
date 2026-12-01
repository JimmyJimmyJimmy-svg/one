import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { envelope, sign, verifyOneSignature, afterAttempt, shouldDisable, validateEndpointUrl, RETRY_AFTER, pointsAtOne } from "../outbound.ts";
import { verifyStripeSignature } from "../../providers/stripe/webhook.ts";

const T = 1_764_331_200;

test("signature: independent HMAC matches, Stripe verifiers accept it, tamper/expiry/rotation", () => {
  const { body } = envelope({ eventId: "evt_1", type: "crm.deal.won", createdAt: new Date(T * 1000), workspaceSlug: "acme", data: { dealId: "d1" } });
  const header = sign(["whsec_new"], body, T);
  const hex = createHmac("sha256", "whsec_new").update(`${T}.${body}`).digest("hex");
  assert.equal(header, `t=${T},v1=${hex}`);
  assert.equal(verifyOneSignature("whsec_new", header, body, T + 10), true);
  assert.equal(verifyOneSignature("whsec_new", header, body + " ", T), false, "tampered body");
  assert.equal(verifyOneSignature("whsec_new", header, body, T + 301), false, "too old");
  assert.equal(verifyOneSignature("whsec_old", sign(["whsec_old", "whsec_new"], body, T), body, T), true, "rotation: both signatures sent");
  assert.equal(verifyOneSignature("x", "t=abc,v1=zz", body, T), false);
  // Same scheme as Stripe: an existing Stripe verifier accepts our header.
  const r = verifyStripeSignature("whsec_new", header, body, T + 5) as unknown;
  assert.ok(r === true || (typeof r === "object" && r !== null && (r as { ok?: boolean }).ok === true), `stripe verifier: ${JSON.stringify(r)}`);
});

test("retry schedule over 24 h, 410 stops, 2xx delivered, disable after 3 days", () => {
  const first = new Date("2026-11-28T00:00:00Z");
  assert.deepEqual(afterAttempt(1, 200, first), { kind: "delivered" });
  assert.deepEqual(afterAttempt(1, 500, first), { kind: "retry", nextAttemptAt: new Date("2026-11-28T00:01:00Z") });
  assert.deepEqual(afterAttempt(3, null, first), { kind: "retry", nextAttemptAt: new Date("2026-11-28T00:30:00Z") });
  assert.deepEqual(afterAttempt(RETRY_AFTER.length, 503, first), { kind: "retry", nextAttemptAt: new Date("2026-11-29T00:00:00Z") });
  assert.deepEqual(afterAttempt(RETRY_AFTER.length + 1, 503, first), { kind: "gave_up" });
  assert.deepEqual(afterAttempt(1, 410, first), { kind: "gave_up" });
  assert.equal(shouldDisable(new Date("2026-11-25T00:00:00Z"), new Date("2026-11-28T00:00:00Z")), true);
  assert.equal(shouldDisable(new Date("2026-11-26T00:00:00Z"), new Date("2026-11-28T00:00:00Z")), false);
  assert.equal(shouldDisable(null, first), false);
});

test("endpoint address rules in plain words", () => {
  assert.deepEqual(validateEndpointUrl(" https://hooks.zapier.com/hooks/catch/1/abc "), { ok: true, url: "https://hooks.zapier.com/hooks/catch/1/abc", host: "hooks.zapier.com" });
  for (const bad of ["http://example.com/h", "https://localhost/h", `https://${["10", "0", "0", "1"].join(".")}/h`, "https://[::1]/h", "https://a:b@example.com/", "nonsense", "https://db.internal/x", "https://localhost./x", "https://metadata.google.internal./x", "https://169.254.169.254.nip.io/x", "https://intranet/hook"]) {
    assert.equal(validateEndpointUrl(bad).ok, false, bad);
  }
});

test("restored contacts pass through with restored:true; internal fields stripped (contract 1.3.5 note)", async () => {
  const { publicPayload } = await import("../events.ts");
  assert.deepEqual(publicPayload({ contactId: "c1", restored: true, depth: 1, fromReplay: false }), { contactId: "c1", restored: true });
});

test("an outgoing address that reaches One itself is refused on any port or scheme", () => {
  const one = ["https://one.example.org/api/public/acme/integrations", "https://app.example.org", "onesites.example.org", undefined, ""];
  assert.equal(pointsAtOne("https://one.example.org/hook", one), true);
  assert.equal(pointsAtOne("https://ONE.example.org.:8443/hook", one), true);
  assert.equal(pointsAtOne("https://app.example.org/x", one), true);
  assert.equal(pointsAtOne("https://onesites.example.org/x", one), true);
  assert.equal(pointsAtOne("https://hooks.example.com/api/public/acme/integrations/hooks/t", one), true);
  assert.equal(pointsAtOne("https://hooks.example.com/api/%70ublic/acme/integrations/hooks/t", one), true);
  assert.equal(pointsAtOne("https://hooks.example.com/%E0%A4%A/x", one), false);
  assert.equal(pointsAtOne("https://hooks.example.com/one", one), false);
  assert.equal(pointsAtOne("https://example.org/x", one), false);
});
