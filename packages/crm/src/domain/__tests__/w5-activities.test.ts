// crm.activity helpers (integrations ask 2026-11-29T12:05Z) + deal contact by name/"Name <email>" (12:35Z).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIVITY_FIELDS, cleanDateTime, emailIn, nameKey, NO_CONTACT_FOR_ADDRESSES, participantEmails } from "../records.ts";

test("participantEmails: list or string, display names, dedupe, lowercase, junk dropped", () => {
  assert.deepEqual(participantEmails(["Ada Lovelace <ADA@x.example>", "bob@y.example", "ada@x.example", "not an email"]), ["ada@x.example", "bob@y.example"]);
  assert.deepEqual(participantEmails("a@x.example; B <b@x.example>, c@x.example\nd@x.example"), ["a@x.example", "b@x.example", "c@x.example", "d@x.example"]);
  assert.deepEqual(participantEmails(null), []);
  assert.equal(participantEmails(Array.from({ length: 150 }, (_, i) => `p${i}@x.example`)).length, 100);
});

test("emailIn: plain, angle brackets, none", () => {
  assert.equal(emailIn("Ada <ada@x.example>"), "ada@x.example");
  assert.equal(emailIn(" mailto:Ada@X.example "), "ada@x.example");
  assert.equal(emailIn("Ada Lovelace"), null);
});

test("cleanDateTime: ISO with zone, no zone = UTC, date only, invalid", () => {
  assert.deepEqual(cleanDateTime("2026-11-29T14:30:00-05:00"), { ok: true, value: "2026-11-29T19:30:00.000Z" });
  assert.deepEqual(cleanDateTime("2026-11-29 14:30"), { ok: true, value: "2026-11-29T14:30:00.000Z" });
  assert.deepEqual(cleanDateTime("2026-11-29"), { ok: true, value: "2026-11-29T00:00:00.000Z" });
  assert.deepEqual(cleanDateTime(""), { ok: true, value: null });
  assert.equal(cleanDateTime("tomorrow-ish").ok, false);
});

test("nameKey collapses whitespace and case", () => assert.equal(nameKey("  Ada   LOVELACE "), "ada lovelace"));

test("ACTIVITY_FIELDS: keys integrations map to, all source-owned, stable skip message", () => {
  assert.deepEqual(ACTIVITY_FIELDS.map((f) => f.key), ["type", "subject", "body", "occurred_at", "ends_at", "all_day", "location", "video_link", "direction", "participants", "thread_key", "status", "my_response", "my_email"]);
  assert.ok(ACTIVITY_FIELDS.every((f) => f.merge === "module"));
  assert.equal(ACTIVITY_FIELDS.find((f) => f.key === "type")?.required, true);
  assert.equal(NO_CONTACT_FOR_ADDRESSES, "No contact in One for these addresses.");
});
