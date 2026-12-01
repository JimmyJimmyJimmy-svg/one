import { test } from "node:test";
import assert from "node:assert/strict";
import { marketingConsentMeansOptOut, optOutNotices, splitName } from "../consent.ts";

test("opt-out mirrored from marketing never re-emits; CRM-recorded opt-outs emit once", () => {
  assert.deepEqual(optOutNotices("marketing", true), []);
  assert.deepEqual(optOutNotices("marketing", false), []);
  assert.deepEqual(optOutNotices("person", true), ["crm.contact.opted_out"]);
  assert.deepEqual(optOutNotices("reply", true), ["crm.contact.opted_out"]);
  assert.deepEqual(optOutNotices("person", false), [], "already opted out: nothing to announce");
});

test("round trip: CRM opt-out -> marketing mirrors silently; marketing opt-out -> CRM mirrors silently", () => {
  // CRM first: CRM emits once; marketing (origin crm) emits nothing back -> CRM receives nothing -> loop ends.
  const crmFirst = optOutNotices("person", true);
  assert.equal(crmFirst.length, 1);
  // Marketing first: marketing emits marketing.contact.unsubscribed; CRM mirrors with origin "marketing".
  assert.equal(marketingConsentMeansOptOut("unsubscribed"), true);
  assert.deepEqual(optOutNotices("marketing", true), []);
});

test("which marketing consent states block CRM email", () => {
  assert.equal(marketingConsentMeansOptOut("complained"), true);
  assert.equal(marketingConsentMeansOptOut("bounced"), false);
  assert.equal(marketingConsentMeansOptOut("subscribed"), false);
});

test("splitName", () => {
  assert.deepEqual(splitName("Ada Lovelace"), { firstName: "Ada", lastName: "Lovelace" });
  assert.deepEqual(splitName("  Mary Ann  Smith "), { firstName: "Mary Ann", lastName: "Smith" });
  assert.deepEqual(splitName("Cher"), { firstName: "Cher", lastName: null });
  assert.deepEqual(splitName(null), { firstName: null, lastName: null });
});

import { cleanLead } from "../consent.ts";
test("cleanLead trims oversize fields instead of failing; rejects unusable email", () => {
  const long = "A".repeat(300);
  const l = cleanLead({ email: " Ana@Example.COM ", name: `${long} Ruiz`, phone: "+1 (416) 555-0100 ext 9" + "9".repeat(80), company: long })!;
  assert.equal(l.email, "ana@example.com");
  assert.equal(l.firstName!.length, 100);
  assert.equal(l.lastName, "Ruiz");
  assert.ok(l.phone!.length <= 40);
  assert.equal(l.company!.length, 200);
  assert.equal(cleanLead({ email: "not-an-email" }), null);
  assert.equal(cleanLead({}), null);
  assert.equal(cleanLead({ email: "x@gmail..com" }), null); // same rule as contact creation (checker M9)
  assert.equal(cleanLead({ email: "x@.gmail.com" }), null);
  assert.deepEqual(cleanLead({ email: "x@y.test" }), { email: "x@y.test", firstName: null, lastName: null, phone: null, company: null });
});
