import { test } from "node:test";
import assert from "node:assert/strict";
import { substitute, hostAllowed, cleanHosts, cleanSecret, VaultError, ANY_PLACEHOLDER } from "../src/connections-pure.ts";

const secret = { api_key: "sk_live_SENTINEL", user: "AC123", pass: "tok" };

test("header placeholders: secret.<key> and basic(a,b)", () => {
  assert.equal(substitute("Bearer {{secret.api_key}}", secret), "Bearer sk_live_SENTINEL");
  assert.equal(substitute("Basic {{ basic(user, pass) }}", secret), `Basic ${Buffer.from("AC123:tok").toString("base64")}`);
  assert.equal(substitute("no placeholder", secret), "no placeholder");
});

test("unknown secret key fails without leaking any value", () => {
  assert.throws(() => substitute("{{secret.nope}}", secret), (e: Error) => e instanceof VaultError && !e.message.includes("SENTINEL"));
  assert.throws(() => substitute("{{basic(user,nope)}}", secret), VaultError);
});

test("allowed hosts: exact and *.suffix, never the bare parent or a lookalike", () => {
  const allowed = ["api.stripe.com", "*.googleapis.com"];
  assert.ok(hostAllowed("api.stripe.com", allowed));
  assert.ok(hostAllowed("API.Stripe.com", allowed));
  assert.ok(hostAllowed("gmail.googleapis.com", allowed));
  assert.ok(!hostAllowed("googleapis.com", allowed));
  assert.ok(!hostAllowed("evilgoogleapis.com", allowed));
  assert.ok(!hostAllowed("api.stripe.com.evil.io", allowed));
});

test("host and secret validation", () => {
  assert.deepEqual(cleanHosts([" API.Stripe.com ", "api.stripe.com"]), ["api.stripe.com"]);
  assert.throws(() => cleanHosts(["http://x.com"]), VaultError);
  assert.throws(() => cleanHosts(["localhost"]), VaultError);
  assert.throws(() => cleanSecret({ "bad key": "x" }), VaultError);
  assert.ok(ANY_PLACEHOLDER.test("https://x.com/?k={{secret.api_key}}"));
});
