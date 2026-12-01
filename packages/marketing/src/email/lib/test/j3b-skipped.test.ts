import { test } from "node:test";
import assert from "node:assert/strict";
import { partitionRecipients } from "../../../domain/consent.ts";
import { permissionExcluded, splitAudience } from "../util.ts";

test("permissionExcluded: opted out, CRM No or withdrawn are listed; never-asked and subscribed are not", () => {
  assert.equal(permissionExcluded({ consent: "unsubscribed" }), true);
  assert.equal(permissionExcluded({ consent: "complained" }), true);
  assert.equal(permissionExcluded({ consent: "pending", noPermission: true }), true);
  assert.equal(permissionExcluded({ consent: "pending", consentAt: "2026-11-28T09:00:00Z" }), true);
  assert.equal(permissionExcluded({ consent: "pending" }), false);
  assert.equal(permissionExcluded({ consent: "subscribed" }), false);
});

test("splitAudience: CRM No is named as such; signed-up-again held; counts add up", () => {
  const people = [
    { id: "1", email: "a@x.example", consent: "subscribed" as const },
    { id: "2", email: "b@x.example", consent: "pending" as const, noPermission: true },
    { id: "3", email: "c@x.example", consent: "unsubscribed" as const },
    { id: "4", email: "d@x.example", consent: "subscribed" as const, signedUpAfterNoAt: "2026-11-28T00:00:00Z" },
  ];
  const r = splitAudience(partitionRecipients(people, { allowlist: null }));
  assert.deepEqual(r.send.map((s) => s.recipient.id), ["1"]);
  assert.deepEqual(Object.fromEntries(r.suppressed.map((s) => [s.recipient.id, s.reason])), { 2: "crm_no_permission", 3: "unsubscribed", 4: "crm_no_permission" });
});
