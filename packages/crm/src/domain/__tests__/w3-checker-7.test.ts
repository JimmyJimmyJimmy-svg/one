import { test } from "node:test";
import assert from "node:assert/strict";
import { readOnlyNote, type Caps } from "../access.ts";
import { permissionPicker, PERMISSION_OPTIONS } from "../consent.ts";

test("J3a: unsubscribed contact's permission picker reads Unsubscribed, locked, stored value kept", () => {
  const p = permissionPicker({ consentBasis: "express", emailOptedOut: true });
  assert.equal(p.locked, true);
  assert.deepEqual(p.options, [{ value: "express", label: "Unsubscribed" }]);
  assert.equal(p.value, "express");
  assert.ok(!p.options.some((o) => /said yes/i.test(o.label)));
  const open = permissionPicker({ consentBasis: null, emailOptedOut: false });
  assert.equal(open.locked, false);
  assert.equal(open.options, PERMISSION_OPTIONS);
  assert.equal(open.value, "");
});

test("J7: read-only details say why, same rule as the API", () => {
  const member: Caps = { me: "m", view: true, viewAll: true, edit: true, editAll: false };
  const guest: Caps = { me: "g", view: true, viewAll: false, edit: false, editAll: false };
  const admin: Caps = { me: "a", view: true, viewAll: true, edit: true, editAll: true };
  assert.equal(readOnlyNote(member, "m", "contact"), null);
  assert.equal(readOnlyNote(admin, "x", "deal"), null);
  assert.equal(readOnlyNote(member, "x", "contact", "Casey"), "Only the owner (Casey) or an admin can edit this contact.");
  assert.equal(readOnlyNote(member, "x", "deal"), "Only the owner or an admin can edit this deal.");
  assert.match(readOnlyNote(member, null, "company")!, /Assign to me/);
  assert.equal(readOnlyNote(member, "g", "deal", "Gail", false), "Only an admin can edit this deal.");
  assert.equal(readOnlyNote(guest, "g", "deal"), "You can view this deal but not change it.");
});
