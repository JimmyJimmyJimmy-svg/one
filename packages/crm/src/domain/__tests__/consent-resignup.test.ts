import { test } from "node:test";
import assert from "node:assert/strict";
import { consentOnPersonYes, oneToOneEmailWarning, signedUpAgainLine, signUpDate } from "../consent.ts";

test("adjudication 2026-11-28: a person's yes fills an empty permission, never overrides staff's No or an opt-out", () => {
  const y = (consentBasis: string | null, emailOptedOut = false) => consentOnPersonYes({ consentBasis, emailOptedOut });
  assert.equal(y(null), "express");
  assert.equal(y("implied"), "express");
  assert.equal(y("none"), "signed_up_again");
  assert.equal(y("express"), null);
  assert.equal(y("none", true), null);
  assert.equal(y(null, true), null);
});

test("checker M1: a yes older than the current permission (retry / held / replay) changes nothing", () => {
  const set = "2026-11-28T10:00:00Z";
  assert.equal(consentOnPersonYes({ consentBasis: "none", emailOptedOut: false, recordedAt: set, at: "2026-11-28T09:59:00Z" }), null);
  assert.equal(consentOnPersonYes({ consentBasis: "none", emailOptedOut: false, recordedAt: set, at: "2026-11-28T10:01:00Z" }), "signed_up_again");
  assert.equal(consentOnPersonYes({ consentBasis: "implied", emailOptedOut: false, recordedAt: set, at: "2026-11-28T09:00:00Z" }), null);
  assert.equal(signUpDate("2026-11-28T23:30:00-05:00"), "Nov 29, 2026"); // UTC, same in page + history
});

test("signed-up-again line: same words as Marketing, only while still 'No permission'", () => {
  const l = (consentBasis: string | null, resignupAt: unknown, emailOptedOut = false) => signedUpAgainLine({ consentBasis, emailOptedOut, resignupAt }, "Nov 28, 2026");
  assert.equal(l("none", "2026-11-28T01:00:00Z"), "Signed up again on Nov 28, 2026 after permission was removed");
  assert.equal(l("none", null), null);
  assert.equal(l("express", "2026-11-28T01:00:00Z"), null);
  assert.equal(l("none", "2026-11-28T01:00:00Z", true), null);
});

test("one-to-one warning names the rule in plain words", () => {
  const w = oneToOneEmailWarning({ consentBasis: "none", emailOptedOut: false, name: "Lena" })!;
  assert.match(w.note, /no permission for marketing email/);
  assert.match(w.note, /reply to something they asked is fine/);
  assert.match(w.note, /don't send promotions/);
});
