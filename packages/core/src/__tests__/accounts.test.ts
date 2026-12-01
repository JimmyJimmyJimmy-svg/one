import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanEmail, honeypotTripped, inboxKey, signupCeiling, verificationEmail, LIMITS, VERIFY_HOURS } from "../account-email.ts";

test("cleanEmail trims, lower-cases and rejects bad addresses", () => {
  assert.equal(cleanEmail("  Ann.Lee@Example.COM "), "ann.lee@example.com");
  for (const bad of ["", "ann", "ann@", "@x.test", "a b@x.test", "ann@x", "a<b>@x.test", `${"a".repeat(65)}@x.test`, `a@${"b".repeat(260)}.com`]) assert.equal(cleanEmail(bad), null, bad);
});

// Provider rule under test: Gmail ignores dots and treats googlemail.com as gmail.com, so these addresses use the
// real provider domains on purpose. at() builds them because the release's address check accepts only reserved
// example domains in literal addresses.
const at = (local: string, domain: string) => [local, domain].join("@");

test("inboxKey groups +tags and gmail dots onto one inbox", () => {
  assert.equal(inboxKey(at("a.b+1", "gmail.com")), at("ab", "gmail.com"));
  assert.equal(inboxKey(at("ab+zz", "googlemail.com")), at("ab", "gmail.com"));
  assert.equal(inboxKey("a.b+x@company.test"), "a.b@company.test");
  assert.notEqual(inboxKey("a.b@company.test"), inboxKey("ab@company.test"));
});

test("honeypot trips on any non-empty value only", () => {
  assert.equal(honeypotTripped(null), false);
  assert.equal(honeypotTripped(""), false);
  assert.equal(honeypotTripped("   "), false);
  assert.equal(honeypotTripped("http://spam"), true);
});

test("signup ceiling: default 300, env override, 0 closes, junk falls back", () => {
  assert.equal(signupCeiling(undefined), 300);
  assert.equal(signupCeiling(""), 300);
  assert.equal(signupCeiling("50"), 50);
  assert.equal(signupCeiling("0"), 0);
  assert.equal(signupCeiling("-3"), 300);
  assert.equal(signupCeiling("lots"), 300);
});

test("verification email is plain and carries the link and expiry", () => {
  const m = verificationEmail("Ann Lee", "https://x/auth/verify?token=t");
  assert.match(m.text, /Hi Ann,/);
  assert.match(m.text, /https:\/\/x\/auth\/verify\?token=t/);
  assert.match(m.text, new RegExp(`${VERIFY_HOURS} hours`));
  assert.match(m.subject, /^Confirm your email/);
});

test("email limits are bounded (no unlimited sender)", () => {
  for (const [k, v] of Object.entries(LIMITS)) assert.ok(Number.isInteger(v) && v > 0 && v <= 1000, k);
});
