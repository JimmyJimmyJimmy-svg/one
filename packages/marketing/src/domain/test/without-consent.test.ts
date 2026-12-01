import { test } from "node:test";
import assert from "node:assert/strict";
import { withoutConsent, type Rule } from "../segments.ts";

test("withoutConsent: Everyone subscribed -> all; no consent condition -> null; other conditions kept (J3b)", () => {
  assert.equal(withoutConsent({ all: [{ field: "consent", op: "eq", value: "subscribed" }] }), "all");
  assert.equal(withoutConsent({ all: [{ field: "tags", op: "has_tag", value: "vip" }] }), null);
  assert.deepEqual(withoutConsent({ all: [{ field: "consent", op: "eq", value: "subscribed" }, { field: "tags", op: "has_tag", value: "vip" }] }),
    { all: [{ field: "tags", op: "has_tag", value: "vip" }] });
  const nested: Rule = { all: [{ any: [{ field: "consent", op: "eq", value: "subscribed" }, { field: "tags", op: "has_tag", value: "x" }] }, { field: "attrs.customer", op: "eq", value: true }] };
  // Consent inside "any", or any other consent test: members listed as they are (checker r1: no inflated Skipped).
  assert.equal(withoutConsent(nested), null);
  assert.equal(withoutConsent({ all: [{ field: "consent", op: "eq", value: "unsubscribed" }] }), null);
  assert.equal(withoutConsent({ all: [{ field: "consent", op: "neq", value: "subscribed" }] }), null);
  assert.deepEqual(withoutConsent({ all: [{ all: [{ field: "consent", op: "in", value: ["subscribed"] }] }, { field: "attrs.customer", op: "eq", value: true }] }),
    { all: [{ field: "attrs.customer", op: "eq", value: true }] });
});
