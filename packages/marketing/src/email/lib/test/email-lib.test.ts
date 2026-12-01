import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseImport, splitTags } from "../csv.ts";
import {
  buildRule, coerceRuleValue, consentEventFor, describeDelay, flattenRule, fromMinutes, publicApiFromPageHref, toMinutes, trackTextLinks, cleanTags,
} from "../util.ts";
import { nextConsent } from "../../../domain/consent.ts";
import { filterByRule, validateRule, type AudienceContact } from "../../../domain/segments.ts";
import { renderEmail, trackableLinks } from "../../../domain/render.ts";

test("csv parser handles quotes, CRLF and blank lines", () => {
  assert.deepEqual(parseCsv('a,b\r\n"c, d","e ""q"""\n\n'), [["a", "b"], ["c, d", 'e "q"']]);
  assert.deepEqual(splitTags("vip; Newsletter|vip"), ["vip", "Newsletter"]);
});

test("import: header optional, invalid rows reported, duplicates dropped", () => {
  const r = parseImport("Name,Email,Tags\nAna,ANA@example.com,vip;new\nBob,not-an-email,\nAna again,ana@example.com,\n");
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.rows[0], { line: 2, email: "ana@example.com", name: "Ana", tags: ["vip", "new"] });
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0]!.line, 3);
  const noHeader = parseImport("bo@example.com,Bo\nci@example.com");
  assert.deepEqual(noHeader.rows.map((x) => [x.email, x.name]), [["bo@example.com", "Bo"], ["ci@example.com", null]]);
  assert.ok(parseImport("").errors.length === 1);
});

test("staff-entered consent never resurrects an opted-out contact", () => {
  const { event, basis } = consentEventFor("express");
  assert.equal(basis, "express");
  assert.equal(nextConsent("pending", event), "subscribed");
  assert.equal(nextConsent("unsubscribed", event), "unsubscribed");
  assert.equal(nextConsent("complained", event), "complained");
  assert.equal(nextConsent("bounced", event), "bounced");
  assert.equal(nextConsent("pending", consentEventFor("none").event), "pending");
});

test("delays round-trip and read naturally", () => {
  assert.equal(toMinutes(2, 3), 2 * 1440 + 180);
  assert.deepEqual(fromMinutes(2 * 1440 + 180), { days: 2, hours: 3 });
  assert.equal(toMinutes("-1", "x"), 0);
  assert.equal(describeDelay(0), "right away");
  assert.equal(describeDelay(1440 + 60), "after 1 day 1 hour");
});

test("rule builder output validates and matches booleans in attrs", () => {
  const rule = buildRule({ match: "all", conditions: [{ field: "attrs.customer", op: "eq", value: "true" }, { field: "tags", op: "has_tag", value: "vip" }] });
  assert.deepEqual(validateRule(rule), []);
  const base: AudienceContact = { email: "a@example.com", consent: "subscribed", tags: ["VIP"], attrs: { customer: true }, createdAt: "2026-01-01T00:00:00Z" };
  assert.equal(filterByRule([base, { ...base, attrs: { customer: false } }], rule).length, 1);
  assert.deepEqual(flattenRule(rule).conditions.length, 2);
  assert.equal(flattenRule({ any: [{ field: "email", op: "exists" }] }).match, "any");
  assert.deepEqual(coerceRuleValue("in", "a, b"), ["a", "b"]);
  assert.equal(coerceRuleValue("within_days", "7"), 7);
  const exists = buildRule({ match: "any", conditions: [{ field: "name", op: "exists", value: "ignored" }] });
  assert.deepEqual(exists, { any: [{ field: "name", op: "exists" }] });
});

test("public api link derived from the public page link", () => {
  assert.equal(publicApiFromPageHref("https://app.test/p/acme/marketing/o/tok", "acme"), "https://app.test/api/public/acme/marketing/o/tok");
  assert.throws(() => publicApiFromPageHref("https://app.test/x", "acme"));
});

test("text part links are tracked like the html ones", () => {
  const blocks = [{ type: "button" as const, label: "Book", href: "https://example.com/book" }, { type: "button" as const, label: "Shop", href: "https://example.com/book/shop" }];
  const links = trackableLinks(blocks);
  const r = renderEmail({ subject: "Hi", blocks, sender: { businessName: "Acme", postalAddress: "1 Main St" }, unsubscribeUrl: "https://app.test/u" });
  const t = trackTextLinks(r.text, links, (h) => `https://t.test/c/${links.indexOf(h)}`);
  assert.match(t, /Book: https:\/\/t\.test\/c\/0/);
  assert.match(t, /Shop: https:\/\/t\.test\/c\/1/);
  assert.doesNotMatch(t, /example\.com/);
  assert.match(t, /1 Main St/);
});

test("tags clean-up", () => {
  assert.deepEqual(cleanTags(" a, b ,a,,"), ["a", "b"]);
  assert.deepEqual(cleanTags(["x", 3, "y"]), ["x", "y"]);
});

import { clickTarget, consentNotices, crmContactFacts, isOneClickBody } from "../util.ts";

test("opt-out recorded because CRM said so never echoes back; our own link does emit", () => {
  assert.deepEqual(consentNotices("crm", true, "unsubscribed"), []);
  assert.deepEqual(consentNotices("person", true, "unsubscribed"), ["marketing.contact.unsubscribed", "marketing.contact.consent_changed"]);
  assert.deepEqual(consentNotices("person", false, "unsubscribed"), []);
  assert.deepEqual(consentNotices("provider", true, "bounced"), ["marketing.contact.consent_changed"]);
  assert.deepEqual(consentNotices("staff", true, "subscribed"), ["marketing.contact.consent_changed"]);
});

test("click redirect only goes to http(s) links stored on the message", () => {
  const links = ["https://example.com/a", "javascript:alert(1)", "http://localhost:3000/x"];
  assert.equal(clickTarget(links, 0), "https://example.com/a");
  assert.equal(clickTarget(links, "0"), "https://example.com/a");
  assert.equal(clickTarget(links, 1), null);
  assert.equal(clickTarget(links, 2), "http://localhost:3000/x");
  assert.equal(clickTarget(links, 3), null);
  assert.equal(clickTarget(links, -1), null);
  assert.equal(clickTarget(links, 0.5), null);
  assert.equal(clickTarget(null, 0), null);
  assert.equal(clickTarget(["//evil.test"], 0), null);
});

test("CRM payloads are read defensively", () => {
  assert.deepEqual(crmContactFacts({ contactId: "c1", email: " Ana@Example.com ", firstName: "Ana", lastName: "Li" }), { crmId: "c1", email: "ana@example.com", name: "Ana Li", optedOut: false, mergedFromId: null, consentBasis: undefined, consentRecordedAt: null, changedFields: null });
  assert.deepEqual(crmContactFacts({ contactId: "c2", email: null }), { crmId: "c2", email: null, name: null, optedOut: false, mergedFromId: null, consentBasis: undefined, consentRecordedAt: null, changedFields: null });
  assert.equal(crmContactFacts({ contactId: "c3", changedFields: ["merged"], mergedFrom: { contactId: "c9", email: "old@example.com" } }).mergedFromId, "c9");
  assert.equal(crmContactFacts({ contactId: "c3", mergedFrom: "c9" }).mergedFromId, null);
  assert.deepEqual(crmContactFacts(undefined), { crmId: null, email: null, name: null, optedOut: false, mergedFromId: null, consentBasis: undefined, consentRecordedAt: null, changedFields: null });
  assert.equal(crmContactFacts({ contactId: "c3", email: "x@example.com", optedOut: true, mergedFromId: null }).optedOut, true);
  assert.equal(isOneClickBody({ "List-Unsubscribe": "One-Click" }), true);
  assert.equal(isOneClickBody({}), false);
});
