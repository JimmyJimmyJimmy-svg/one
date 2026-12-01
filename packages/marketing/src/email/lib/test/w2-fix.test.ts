import { test } from "node:test";
import assert from "node:assert/strict";
import { consentLabel, crmConsentAction, crmSendBlock, crmContactFacts, crmMarkOf, CRM_IMPLIED, CRM_NO_PERMISSION, SHARED_PERMISSION_LABELS } from "../util.ts";
import { emailExampleTextErrors, starterEmailBlocks, defaultEmailBlock } from "../../../domain/blocks.ts";

test("sample text in an email blocks sending (starter + newly added blocks), real copy does not", () => {
  const starter = starterEmailBlocks();
  const errs = emailExampleTextErrors(starter);
  assert.equal(errs.length, 3);
  assert.match(errs[0]!, /Block 1 \(Heading\).*A short, specific headline/);
  assert.match(errs[2]!, /sample address https:\/\/example\.com/);
  // Upper-cased / re-spaced sample text is still sample text (the checker saw "A SHORT, SPECIFIC HEADLINE").
  assert.equal(emailExampleTextErrors([{ type: "heading", text: "  A SHORT,  SPECIFIC HEADLINE " }]).length, 1);
  assert.equal(emailExampleTextErrors([defaultEmailBlock("heading"), defaultEmailBlock("text")]).length, 2);
  // Starter button label alone is fine; a real page on example.com (tests) is fine; real copy is fine.
  assert.deepEqual(emailExampleTextErrors([
    { type: "heading", text: "Spring is here" }, { type: "text", body: "Hi,\n\nTune-ups are 20% off." },
    { type: "button", label: "Find out more", href: "https://example.com/book?ref=1" }, { type: "divider" },
  ]), []);
  assert.deepEqual(emailExampleTextErrors("nope"), []);
});

test("CRM payload consent basis is parsed only when present", () => {
  assert.equal(crmContactFacts({ contactId: "a" }).consentBasis, undefined);
  assert.equal(crmContactFacts({ contactId: "a", consentBasis: "express" }).consentBasis, "express");
  assert.equal(crmContactFacts({ contactId: "a", consentBasis: null }).consentBasis, null);
  assert.equal(crmContactFacts({ contactId: "a", consentBasis: "weird" }).consentBasis, null);
  assert.equal(crmContactFacts({ consentRecordedAt: "2026-01-02T00:00:00Z" }).consentRecordedAt, "2026-01-02T00:00:00.000Z");
  assert.equal(crmContactFacts({ consentRecordedAt: "2999-01-01T00:00:00Z" }).consentRecordedAt, null);
});

test("CRM 'Said yes' subscribes only people with no consent yet; opt-outs are never undone", () => {
  const f = (consentBasis: any, changedFields: string[] | null = ["consent_basis"]) => ({ consentBasis, changedFields });
  const pending = { consent: "pending", consent_source: null };
  assert.deepEqual(crmConsentAction(pending, f("express"), true), { type: "subscribe", basis: "express" });
  // "Existing customer" from CRM cannot be dated to the relationship: never auto-subscribed.
  assert.deepEqual(crmConsentAction(pending, { ...f("implied"), consentRecordedAt: "2026-01-01T00:00:00.000Z" }, false), { type: "mark", mark: "implied" });
  assert.deepEqual(crmConsentAction(pending, f("implied"), false), { type: "mark", mark: "implied" }); // labelled, not subscribed
  for (const consent of ["unsubscribed", "bounced", "complained"]) {
    assert.equal(crmConsentAction({ consent, consent_source: "crm" }, f("express"), false), null, consent);
  }
  // Another field edited: consent not touched (marketing-side changes are not overwritten).
  assert.equal(crmConsentAction(pending, f("express", ["phone"]), false), null);
  // Older CRM payload without the field: nothing.
  assert.equal(crmConsentAction(pending, f(undefined), false), null);
  // Withdraw a subscription CRM gave.
  assert.deepEqual(crmConsentAction({ consent: "subscribed", consent_source: "crm" }, f("none"), false), { type: "withdraw", mark: "none" });
  assert.deepEqual(crmConsentAction({ consent: "subscribed", consent_source: "crm" }, f(null), false), { type: "withdraw", mark: null });
  // "Existing customer" / "Not recorded" leave a person's own sign-up alone.
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f(null), false), null);
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("implied"), false), null);
  // Staff explicitly set "No permission": overrides the person's own form sign-up (W2 checker 5 B2, Lena).
  assert.deepEqual(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("none"), false), { type: "withdraw", mark: "none", anySource: true });
  // ...but not when the field was not the edit (merge only, unknown changedFields, other field).
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("none", ["merged"]), false), null);
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("none", null), false), null);
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("none", ["phone"]), false), null);
  // A new CRM contact saved with "No permission" (CRM's field starts blank) is a choice too.
  assert.deepEqual(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("none"), true), { type: "withdraw", mark: "none", anySource: true });
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f(null), true), null);
  assert.deepEqual(crmConsentAction({ consent: "subscribed", consent_source: "crm" }, f("none"), true), { type: "withdraw", mark: "none" });
});

test("CRM's real payload shape (consent nested) is read", () => {
  // As published by packages/crm/src/server/records.ts (consentOf).
  const p = { contactId: "c1", email: "a@b.test", name: "A", optedOut: false, changedFields: ["consent_basis", "consent_recorded_at"],
    consent: { basis: "express", recordedAt: "2026-11-26T20:00:00.000Z", emailOptOutAt: null } };
  const f = crmContactFacts(p);
  assert.equal(f.consentBasis, "express");
  assert.equal(f.consentRecordedAt, "2026-11-26T20:00:00.000Z");
  assert.deepEqual(crmConsentAction({ consent: "pending", consent_source: null }, f, false), { type: "subscribe", basis: "express" });
  assert.equal(crmContactFacts({ ...p, consent: { basis: null, recordedAt: null, emailOptOutAt: "2026-11-01T00:00:00Z" } }).optedOut, true);
  assert.equal(crmContactFacts({ ...p, consent: { basis: null, recordedAt: null, emailOptOutAt: null } }).consentBasis, null);
});

test("half-edited sample text is still caught", () => {
  assert.equal(emailExampleTextErrors([{ type: "text", body: "Hi Sam,\n\nWrite like you talk. We open Monday." }]).length, 1);
  assert.equal(emailExampleTextErrors([{ type: "text", body: "Hi there,\n\nWe have new hours." }]).length, 0);
});

test("CRM 'No permission' on someone with no consent yet shows as No permission, not 'No consent yet'", () => {
  const f = (consentBasis: any, changedFields: string[] | null = ["consent_basis"]) => ({ consentBasis, changedFields });
  const pending = { consent: "pending", consent_source: null };
  const marked = { consent: "pending", consent_source: CRM_NO_PERMISSION };
  assert.deepEqual(crmConsentAction(pending, f("none"), false), { type: "mark", mark: "none" });
  assert.deepEqual(crmConsentAction(pending, f("none"), true), { type: "mark", mark: "none" });
  assert.equal(crmConsentAction(marked, f("none"), false), null); // already marked
  assert.deepEqual(crmConsentAction(marked, f(null), false), { type: "mark", mark: null }); // back to "Not recorded"
  assert.equal(crmConsentAction(pending, f(null), false), null);
  assert.deepEqual(crmConsentAction(marked, f("express"), false), { type: "subscribe", basis: "express" }); // "Said yes" still subscribes
  assert.equal(crmConsentAction(pending, f("none", ["phone"]), false), null); // other field edited
  assert.deepEqual(crmConsentAction(marked, f("implied"), false), { type: "mark", mark: "implied" }); // "Existing customer" replaces it
  assert.equal(crmConsentAction({ consent: "unsubscribed", consent_source: "crm" }, f("none"), false), null); // opt-out label stays
  assert.deepEqual(consentLabel("pending", true), { label: "No permission", tone: "neutral" });
  assert.equal(consentLabel("pending").label, "No consent yet");
  assert.equal(consentLabel("unsubscribed", true).label, "Unsubscribed");
});

// W2 checker 3 M2: CRM said "Can be messaged" for "Existing customer or inquiry" while Marketing said "No consent yet".
// One label set (agreed with crm; CRM copy in crm/src/domain/consent.ts): the same words for the same person.
test("M2: a CRM 'Existing customer' with no consent yet reads 'Existing customer' in Marketing, never 'No consent yet'", () => {
  const f = (consentBasis: any) => ({ consentBasis, changedFields: ["consent_basis"] });
  const pending = { consent: "pending", consent_source: null };
  const action = crmConsentAction(pending, f("implied"), true);
  assert.deepEqual(action, { type: "mark", mark: "implied" }); // labelled; still not emailed in broadcasts
  const stored = { consent: "pending", consent_source: CRM_IMPLIED };
  assert.equal(crmMarkOf(stored), "implied");
  assert.deepEqual(consentLabel(stored.consent, crmMarkOf(stored)), { label: "Existing customer", tone: "neutral" });
  // moving between CRM values relabels; "Said yes" subscribes; an opt-out wins
  assert.deepEqual(crmConsentAction(stored, f("none"), false), { type: "mark", mark: "none" });
  assert.deepEqual(crmConsentAction(stored, f(null), false), { type: "mark", mark: null });
  assert.deepEqual(crmConsentAction(stored, f("express"), false), { type: "subscribe", basis: "express" });
  assert.equal(consentLabel("unsubscribed", "implied").label, "Unsubscribed");
  // subscribed by CRM "Said yes", then CRM downgrades to existing customer: out of broadcasts, labelled like CRM
  assert.deepEqual(crmConsentAction({ consent: "subscribed", consent_source: "crm" }, f("implied"), false), { type: "withdraw", mark: "implied" });
  // ...but someone who subscribed themselves stays subscribed
  assert.equal(crmConsentAction({ consent: "subscribed", consent_source: "form" }, f("implied"), false), null);
});

test("M2: the agreed shared words (must equal CRM's SHARED_PERMISSION_LABELS)", () => {
  const words = Object.fromEntries(Object.entries(SHARED_PERMISSION_LABELS).map(([k, v]) => [k, v.label]));
  assert.deepEqual(words, { subscribed: "Subscribed", implied: "Existing customer", none: "No permission", pending: "No consent yet", unsubscribed: "Unsubscribed" });
  assert.equal(consentLabel("pending", "none").label, "No permission");
  assert.equal(consentLabel("pending", null).label, "No consent yet");
  assert.equal(consentLabel("subscribed").label, "Subscribed");
});

test("send-time CRM check (W2 B2): CRM's no wins; a person's own yes is not undone by Existing customer / Not recorded", () => {
  const own = { consent_source: "form" }, viaCrm = { consent_source: "crm" };
  const crm = (basis: string | null, optedOutEmail = false) => ({ optedOutEmail, consent: { basis, emailOptOutAt: null } });
  assert.equal(crmSendBlock(own, null), null); // CRM has no such person
  assert.equal(crmSendBlock(own, crm("none")), "crm_no_permission");
  assert.equal(crmSendBlock(own, crm("express", true)), "crm_opted_out");
  assert.equal(crmSendBlock(own, { optedOutEmail: false, consent: { basis: "express", emailOptOutAt: "2026-11-01T00:00:00Z" } }), "crm_opted_out");
  assert.equal(crmSendBlock(own, crm("implied")), null);
  assert.equal(crmSendBlock(own, crm(null)), null);
  assert.equal(crmSendBlock(own, crm("express")), null);
  assert.equal(crmSendBlock(viaCrm, crm("express")), null);
  assert.equal(crmSendBlock(viaCrm, crm("implied")), "crm_no_permission");
  assert.equal(crmSendBlock(viaCrm, crm(null)), "crm_no_permission");
});
