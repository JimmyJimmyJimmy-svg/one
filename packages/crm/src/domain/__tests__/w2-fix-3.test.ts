import { test } from "node:test";
import assert from "node:assert/strict";
import { emailPermission, lifecycleAfterPaid, PERMISSION_OPTIONS } from "../consent.ts";

// The words Marketing > Audience shows (packages/marketing/src/email/lib/util.ts consentLabel), agreed by wall.
const MARKETING = { subscribed: "Subscribed", pending: "No consent yet", none: "No permission", implied: "Existing customer", unsubscribed: "Unsubscribed" };

test("M2: CRM permission badge uses the same words as Marketing for every state", () => {
  const p = (consentBasis: string | null, emailOptedOut = false) => emailPermission({ consentBasis, emailOptedOut }).label;
  assert.equal(p("express"), MARKETING.subscribed);
  assert.equal(p("implied"), MARKETING.implied, "implied is not subscribed in Marketing; CRM must not say 'Can be messaged'");
  assert.equal(p("none"), MARKETING.none);
  assert.equal(p(null), MARKETING.pending, "not recorded = 'No consent yet' in both apps");
  assert.equal(p("express", true), MARKETING.unsubscribed);
  assert.equal(p("implied", true), MARKETING.unsubscribed);
});

test("M2: implied consent says plainly it is one-to-one only (not in broadcasts)", () => {
  const e = emailPermission({ consentBasis: "implied", emailOptedOut: false });
  assert.notEqual(e.tone, "success");
  assert.match(e.hint ?? "", /one-to-one/i);
  assert.match(e.hint ?? "", /broadcast/i);
});

test("M2: the permission picker offers the same words as the badge", () => {
  const byValue = Object.fromEntries(PERMISSION_OPTIONS.map((o) => [o.value, o.label]));
  assert.equal(byValue[""], MARKETING.pending);
  assert.equal(byValue.none, MARKETING.none);
  assert.match(byValue.express!, /said yes/i);
  assert.match(byValue.implied!, /existing customer/i);
});

test("m3: paid invoice makes a lead or prospect a customer; customers, partners and others stay", () => {
  assert.equal(lifecycleAfterPaid("lead"), "customer");
  assert.equal(lifecycleAfterPaid("prospect"), "customer");
  assert.equal(lifecycleAfterPaid(null), "customer");
  assert.equal(lifecycleAfterPaid("customer"), null);
  assert.equal(lifecycleAfterPaid("partner"), null);
  assert.equal(lifecycleAfterPaid("other"), null);
});

test("stage bar: the stage being moved to shows as current while the move is in flight", async () => {
  const { stageView } = await import("../pipeline.ts");
  const st = [{ id: "a", kind: "open" }, { id: "b", kind: "open" }, { id: "w", kind: "won" }, { id: "l", kind: "lost" }];
  assert.equal(stageView(st, "a", null).shownId, "a");
  assert.equal(stageView(st, "a", st[1]!).current, 1);
  assert.equal(stageView(st, "a", st[2]!).currentKind, "won");
});
