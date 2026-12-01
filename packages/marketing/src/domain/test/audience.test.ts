import { test } from "node:test";
import assert from "node:assert/strict";
import { filterByRule, matchesRule, validateRule, type AudienceContact, type Rule } from "../segments.ts";
import { canSend, nextConsent, onAllowlist, partitionRecipients } from "../consent.ts";
import { normalizeEmail, safeHref, slugify } from "../text.ts";

const now = new Date("2026-11-20T12:00:00Z");
const c = (over: Partial<AudienceContact> = {}): AudienceContact => ({
  email: "ana@example.com", name: "Ana", consent: "subscribed", tags: ["VIP", "newsletter"],
  attrs: { stage: "Proposal", company: "Acme", employees: 40, customer: false },
  createdAt: "2026-01-10T00:00:00Z", lastEngagedAt: "2026-11-15T00:00:00Z", ...over,
});

test("text helpers", () => {
  assert.equal(normalizeEmail("  Ana@Example.COM "), "ana@example.com");
  assert.equal(normalizeEmail("nope"), null);
  assert.equal(normalizeEmail("a b@c.test"), null);
  assert.equal(slugify("Spring Sale — Café 2026!"), "spring-sale-cafe-2026");
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("//evil.com"), null);
  assert.equal(safeHref("/pricing"), "/pricing");
  assert.equal(safeHref("https://x.example/a"), "https://x.example/a");
});

test("segment rule validation", () => {
  assert.deepEqual(validateRule({ all: [{ field: "consent", op: "eq", value: "subscribed" }] }), []);
  assert.ok(validateRule({ all: [] }).length > 0);
  assert.ok(validateRule({ all: [{ field: "password", op: "eq", value: 1 }] }).length > 0);
  assert.ok(validateRule({ all: [{ field: "email", op: "like", value: 1 }] }).length > 0);
  assert.ok(validateRule({ all: [{ field: "email", op: "in", value: "x" }] }).length > 0);
  assert.ok(validateRule({ all: [], any: [] }).length > 0);
  const deep: Rule = { all: [{ any: [{ all: [{ any: [{ field: "email", op: "exists" }] }] }] }] };
  assert.ok(validateRule(deep).some((e) => e.includes("deeper")));
});

test("segment rule evaluation", () => {
  const r = (rule: Rule, contact = c()) => matchesRule(contact, rule, now);
  assert.ok(r({ all: [{ field: "attrs.stage", op: "eq", value: "proposal" }] }), "eq is case-insensitive");
  assert.ok(r({ all: [{ field: "tags", op: "contains", value: "vip" }] }));
  assert.ok(r({ all: [{ field: "tags", op: "has_tag", value: "Newsletter" }] }));
  assert.ok(r({ all: [{ field: "tags", op: "lacks_tag", value: "churned" }] }));
  assert.ok(r({ all: [{ field: "email", op: "contains", value: "@example." }] }));
  assert.ok(r({ all: [{ field: "attrs.employees", op: "gte", value: 40 }, { field: "attrs.employees", op: "lt", value: "41" }] }));
  assert.ok(!r({ all: [{ field: "attrs.employees", op: "gt", value: 40 }] }));
  assert.ok(r({ all: [{ field: "attrs.stage", op: "in", value: ["Won", "Proposal"] }] }));
  assert.ok(r({ all: [{ field: "attrs.missing", op: "not_exists" }] }));
  assert.ok(r({ all: [{ field: "last_engaged_at", op: "within_days", value: 7 }] }));
  assert.ok(!r({ all: [{ field: "last_engaged_at", op: "within_days", value: 3 }] }));
  assert.ok(r({ all: [{ field: "created_at", op: "older_than_days", value: 300 }] }));
  assert.ok(!r({ all: [{ field: "last_engaged_at", op: "older_than_days", value: 1 }] }, c({ lastEngagedAt: null })), "never engaged matches neither window");
  assert.ok(r({ any: [{ field: "attrs.customer", op: "eq", value: true }, { field: "name", op: "eq", value: "ana" }] }));
  assert.ok(!r({ all: [] } as Rule), "invalid rule matches nobody");
  assert.ok(!r({ all: [{ field: "attrs.constructor", op: "exists" }] }), "checker #9: no prototype reads");
  assert.ok(!r({ all: [{ field: "attrs.__proto__", op: "exists" }] }));
  assert.ok(!r({ all: [{ field: "attrs.stage", op: "exists" }] }, c({ attrs: null as never })), "null attrs");
  const list = [c(), c({ email: "b@x.test", tags: [] })];
  assert.equal(filterByRule(list, { all: [{ field: "tags", op: "has_tag", value: "vip" }] }, now).length, 1);
});

test("send gate: consent, implied expiry, allow-list, dedupe", () => {
  const prod = { allowlist: null, now };
  assert.deepEqual(canSend({ email: "A@x.test", consent: "subscribed" }, prod), { ok: true, email: "a@x.test" });
  for (const consent of ["unsubscribed", "bounced", "complained", "pending"] as const) {
    assert.equal(canSend({ email: "a@x.test", consent }, prod).ok, false, consent);
  }
  assert.deepEqual(canSend({ email: "a@x.test", consent: "pending" }, prod), { ok: false, reason: "no_consent" });
  assert.deepEqual(canSend({ email: "bad", consent: "subscribed" }, prod), { ok: false, reason: "invalid_email" });
  const implied = { email: "a@x.test", consent: "subscribed" as const, consentBasis: "implied" as const };
  assert.equal(canSend({ ...implied, consentAt: "2026-01-01T00:00:00Z" }, prod).ok, true);
  assert.deepEqual(canSend({ ...implied, consentAt: "2024-01-01T00:00:00Z" }, prod), { ok: false, reason: "implied_consent_expired" });
  assert.deepEqual(canSend({ ...implied, consentAt: null }, prod), { ok: false, reason: "implied_consent_expired" });

  const staging = { allowlist: ["owner@example.com", "@test.example.com"], now };
  assert.ok(onAllowlist("qa@test.example.com", staging.allowlist));
  assert.equal(canSend({ email: "owner@example.com", consent: "subscribed" }, staging).ok, true);
  assert.deepEqual(canSend({ email: "real@customer.example", consent: "subscribed" }, staging), { ok: false, reason: "not_on_staging_allowlist" });
  // Test sends skip consent but never the allow-list.
  assert.equal(canSend({ email: "owner@example.com", consent: "pending" }, { ...staging, isTestSend: true }).ok, true);
  assert.equal(canSend({ email: "real@customer.example", consent: "subscribed" }, { ...staging, isTestSend: true }).ok, false);

  const { send, suppressed } = partitionRecipients(
    [{ email: "a@x.test", consent: "subscribed" }, { email: "A@X.test ", consent: "subscribed" }, { email: "b@x.test", consent: "unsubscribed" }],
    prod,
  );
  assert.equal(send.length, 1);
  assert.deepEqual(suppressed.map((s) => s.reason), ["duplicate", "unsubscribed"]);
});

test("consent transitions are sticky for opt-outs", () => {
  assert.equal(nextConsent("pending", { type: "opt_in", basis: "implied" }), "subscribed");
  assert.equal(nextConsent("unsubscribed", { type: "opt_in", basis: "implied" }), "unsubscribed");
  assert.equal(nextConsent("unsubscribed", { type: "opt_in", basis: "express" }), "subscribed");
  assert.equal(nextConsent("unsubscribed", { type: "import", consent: "subscribed" }), "unsubscribed");
  assert.equal(nextConsent("pending", { type: "import", consent: "subscribed" }), "subscribed");
  assert.equal(nextConsent("complained", { type: "unsubscribe" }), "complained");
  assert.equal(nextConsent("unsubscribed", { type: "hard_bounce" }), "unsubscribed");
  assert.equal(nextConsent("subscribed", { type: "hard_bounce" }), "bounced");
  assert.equal(nextConsent("subscribed", { type: "complaint" }), "complained");
});
