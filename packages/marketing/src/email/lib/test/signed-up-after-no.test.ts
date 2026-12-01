// Consent adjudication 2026-11-28: someone signs up again on a form after staff set "No permission" in CRM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { crmConsentAction, holdSignedUpAfterNo, signedUpAfterNoNote } from "../util.ts";
import { partitionRecipients } from "../../../domain/consent.ts";

const base = { consent: "subscribed" as const, consentBasis: "express" as const, consentAt: "2026-11-01T00:00:00Z" };

test("estimate leaves out people who signed up again after No permission, with the CRM reason", () => {
  const members = [
    { ...base, id: "a", email: "ann@example.com", signedUpAfterNoAt: null },
    { ...base, id: "l", email: "lena@example.com", signedUpAfterNoAt: "2026-11-28T01:00:00Z" },
    { ...base, id: "u", email: "uma@example.com", consent: "unsubscribed" as const, signedUpAfterNoAt: null },
  ];
  const r = holdSignedUpAfterNo(partitionRecipients(members, { allowlist: null }));
  assert.deepEqual(r.send.map((s) => s.recipient.id), ["a"]);
  assert.deepEqual(r.suppressed.map((s) => [s.recipient.id, s.reason]).sort(), [["l", "crm_no_permission"], ["u", "unsubscribed"]]);
});

test("nobody held: lists unchanged", () => {
  const members = [{ ...base, id: "a", email: "ann@example.com", signedUpAfterNoAt: null as string | null }];
  const p = partitionRecipients(members, { allowlist: null });
  const r = holdSignedUpAfterNo(p);
  assert.equal(r.send.length, 1);
  assert.equal(r.suppressed.length, 0);
});

test("note wording, only while subscribed", () => {
  assert.equal(signedUpAfterNoNote("subscribed", "2026-11-28T12:00:00Z"), "Signed up again on Nov 28, 2026 after permission was removed");
  assert.equal(signedUpAfterNoNote("pending", "2026-11-28T12:00:00Z"), null);
  assert.equal(signedUpAfterNoNote("subscribed", null), null);
  assert.equal(signedUpAfterNoNote("subscribed", "nonsense"), null);
});

test("CRM restore (Said yes) or any change away from No clears the note; No again withdraws", () => {
  const lena = { consent: "subscribed", consent_source: "form:f1", signed_up_after_no_at: "2026-11-28T01:00:00Z" };
  const edit = ["consent_basis"];
  assert.deepEqual(crmConsentAction(lena, { consentBasis: "express", changedFields: edit }, false), { type: "clear_after_no" });
  assert.deepEqual(crmConsentAction(lena, { consentBasis: "implied", changedFields: edit }, false), { type: "clear_after_no" });
  assert.deepEqual(crmConsentAction(lena, { consentBasis: null, changedFields: edit }, false), { type: "clear_after_no" });
  assert.deepEqual(crmConsentAction(lena, { consentBasis: "none", changedFields: edit }, false), { type: "withdraw", mark: "none", anySource: true });
  // Another CRM field edited: nothing.
  assert.equal(crmConsentAction(lena, { consentBasis: "none", changedFields: ["phone"] }, false), null);
  assert.equal(crmConsentAction(lena, { consentBasis: "express", changedFields: ["phone"] }, false), null);
  // Without the note, Said yes on a subscribed person is still a no-op.
  assert.equal(crmConsentAction({ ...lena, signed_up_after_no_at: null }, { consentBasis: "express", changedFields: edit }, false), null);
});

test("signed-up notes use UTC dates and explain why someone kept out is still not emailed", async () => {
  const { signedUpWhileOutNote } = await import("../util.ts");
  // 23:30 UTC on Nov 27 is Nov 28 in some zones and Nov 27 in others: always the UTC day (matches CRM).
  assert.equal(signedUpAfterNoNote("subscribed", "2026-11-27T23:30:00Z"), "Signed up again on Nov 27, 2026 after permission was removed");
  assert.equal(signedUpWhileOutNote("bounced", "2026-11-27T23:30:00Z"), "Signed up again on Nov 27, 2026. Still not emailed: emails to this address bounced");
  assert.match(signedUpWhileOutNote("unsubscribed", "2026-11-28T10:00:00Z")!, /unsubscribed earlier/);
  assert.match(signedUpWhileOutNote("complained", "2026-11-28T10:00:00Z")!, /spam/);
  assert.equal(signedUpWhileOutNote("subscribed", "2026-11-28T10:00:00Z"), null);
  assert.equal(signedUpWhileOutNote("bounced", null), null);
});
