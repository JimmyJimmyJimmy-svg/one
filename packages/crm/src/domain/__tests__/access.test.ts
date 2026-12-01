/** Role scope (W2 release blocker): guest = own only; member = sees all, edits own, claims unowned; admin = all. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { canSeeOwned, editDenied, ownerChange, seesUnowned, type Caps } from "../access.ts";

// Same defaults as server/perm.ts PERMISSIONS (view / view_all / edit / edit_all).
const guest: Caps = { me: "g", view: true, viewAll: false, edit: false, editAll: false };
const member: Caps = { me: "m", view: true, viewAll: true, edit: true, editAll: false };
const admin: Caps = { me: "a", view: true, viewAll: true, edit: true, editAll: true };
const ownOnlyEditor: Caps = { me: "e", view: true, viewAll: false, edit: true, editAll: false }; // custom role

test("guest sees only records they own, never unowned leads", () => {
  assert.equal(seesUnowned(guest), false);
  assert.equal(canSeeOwned(guest, null), false);
  assert.equal(canSeeOwned(guest, "a"), false);
  assert.equal(canSeeOwned(guest, "g"), true);
});

test("guest can't edit or claim", () => {
  assert.ok(editDenied(guest, "g"));
  assert.ok(editDenied(guest, null, true));
  assert.equal(ownerChange(guest, null, "g"), "forbidden");
});

test("member sees all, edits own, claims unowned, can't reassign", () => {
  assert.equal(canSeeOwned(member, null), true);
  assert.equal(canSeeOwned(member, "a"), true);
  assert.equal(editDenied(member, "m"), null);
  assert.match(editDenied(member, "a")!, /own/);
  assert.match(editDenied(member, null)!, /no owner/);
  assert.equal(ownerChange(member, null, "m"), "claim");
  assert.equal(editDenied(member, null, true), null);
  assert.equal(ownerChange(member, null, "a"), "forbidden");
  assert.equal(ownerChange(member, "a", "m"), "forbidden");
  assert.equal(ownerChange(member, "m", null), "forbidden");
  assert.equal(ownerChange(member, "m", undefined), "none");
  assert.equal(ownerChange(member, "m", "m"), "none");
});

test("own-only editor (no view_all) sees own + unowned, not others'", () => {
  assert.equal(canSeeOwned(ownOnlyEditor, null), true);
  assert.equal(canSeeOwned(ownOnlyEditor, "a"), false);
});

test("admin edits and reassigns anything", () => {
  assert.equal(canSeeOwned(admin, "x"), true);
  assert.equal(editDenied(admin, null), null);
  assert.equal(editDenied(admin, "x"), null);
  assert.equal(ownerChange(admin, "x", "y"), "none");
});
