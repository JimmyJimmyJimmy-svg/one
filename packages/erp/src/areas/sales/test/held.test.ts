/** Held won deals (crm.deal.won while Operations was off, or from an import / sync): the headline says why. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { heldHeadline } from "../held.ts";

test("held headline by reason (off wording unchanged: core's cross-module spec matches it)", () => {
  assert.equal(heldHeadline(3, 0), "3 won deals arrived while Operations was off");
  assert.equal(heldHeadline(1, 1), "1 won deal came in from a connected app");
  assert.equal(heldHeadline(4, 1), "4 won deals to review before invoicing");
});
