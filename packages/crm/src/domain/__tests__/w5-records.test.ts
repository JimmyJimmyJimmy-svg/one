import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanBool, cleanCurrency, cleanDate, cleanDomain, cleanEmail, cleanLifecycle, cleanMoney, CONTACT_FIELDS, COMPANY_FIELDS,
  DEAL_FIELDS, decideField, decodeCursor, encodeCursor, rowStatus, same,
} from "../records.ts";
import { IMPORTABLE_TRIGGERS, triggerMatches } from "../automation.ts";

test("N5 three-way merge: unchanged, write, conflict, blank never erases, first-import differences held", () => {
  const none = { has: false, value: null };
  assert.equal(decideField("Ann", "Ann", none, "keep_one"), "unchanged");
  assert.equal(decideField("Ann", "Anne", none, "keep_one"), "conflict", "first import: a different non-empty One value is held for review");
  assert.equal(decideField("Ann", null, none, "keep_one"), "write", "first import fills an empty One value");
  assert.equal(decideField("Ann", "", none, "keep_one"), "write");
  assert.equal(decideField("Ann", "Anne", none, "take_incoming"), "write");
  assert.equal(decideField(null, "Anne", none, "keep_one"), "unchanged", "a blank cell does not erase One's value");
  assert.equal(decideField("Ann", "Anne", { has: true, value: "Anne" }, "keep_one"), "write", "One unchanged since last import");
  assert.equal(decideField(null, "Anne", { has: true, value: "Anne" }, "keep_one"), "write", "cleared upstream, unchanged in One");
  assert.equal(decideField("Ann", "Annie", { has: true, value: "Anne" }, "keep_one"), "conflict", "edited in One since");
  assert.equal(decideField("Ann", "Annie", { has: true, value: "Anne" }, "take_incoming"), "write");
  assert.equal(decideField(null, "Annie", none, "take_incoming"), "write", "checker M2: a person chose the blank incoming value");
  assert.equal(rowStatus(1, 2), "updated");
  assert.equal(rowStatus(0, 1), "conflict");
  assert.equal(rowStatus(0, 0), "unchanged");
  assert.ok(same(" a ", "a") && same("", null) && same(5, "5") && !same(null, "x"));
});

test("value cleaning: email, domain, lifecycle, money (minor units), currency, date, opt-out flags", () => {
  assert.deepEqual(cleanEmail(" Ann@X.test "), { ok: true, value: "ann@x.test" });
  assert.equal(cleanEmail("not-an-email").ok, false);
  assert.deepEqual(cleanEmail(["b@x.test", "c@x.test"]), { ok: true, value: "b@x.test" }, "first of a list");
  assert.deepEqual(cleanDomain("https://www.Acme.example/about"), { ok: true, value: "acme.example" });
  assert.deepEqual(cleanLifecycle("Customer"), { ok: true, value: "customer" });
  assert.equal(cleanLifecycle("marketingqualifiedlead").ok, false, "N7: unknown lifecycle is reported, not guessed");
  assert.deepEqual(cleanMoney(123450), { ok: true, value: 123450 });
  assert.deepEqual(cleanMoney("990"), { ok: true, value: 990 });
  assert.equal(cleanMoney(12.5).ok, false, "money is whole minor units");
  assert.equal(cleanMoney(-1).ok, false);
  assert.deepEqual(cleanCurrency("eur"), { ok: true, value: "EUR" });
  assert.equal(cleanCurrency("euro").ok, false);
  assert.deepEqual(cleanDate("2026-03-05T10:00:00Z"), { ok: true, value: "2026-03-05" });
  assert.equal(cleanDate("05/03/2026").ok, false);
  assert.equal(cleanBool("Yes"), true);
  assert.equal(cleanBool(false), false);
  assert.equal(cleanBool(""), null);
});

test("cursor keeps Postgres microseconds and rejects tampering", () => {
  const id = "0b9a3c1e-8d2f-4a5b-9c6d-7e8f9a0b1c2d";
  const c = encodeCursor("2026-11-28 20:49:19.123456+00", id);
  assert.deepEqual(decodeCursor(c), { at: "2026-11-28 20:49:19.123456+00", id });
  assert.equal(decodeCursor(Buffer.from("x|y").toString("base64url")), null);
  assert.equal(decodeCursor(Buffer.from(`2026-11-28 20:49:19+00|${id}'; drop`).toString("base64url")), null);
  assert.equal(decodeCursor(null), null);
});

test("field definitions match what integrations was told (N2, N3, N6, C3, merge:'module')", () => {
  const f = (defs: typeof CONTACT_FIELDS, k: string) => defs.find((x) => x.key === k)!;
  assert.equal(f(CONTACT_FIELDS, "email").matchKey, true);
  assert.notEqual(f(CONTACT_FIELDS, "phone").matchKey, true, "phone is not a match key");
  for (const k of ["email_opt_out", "sms_opt_out"]) assert.equal(f(CONTACT_FIELDS, k).merge, "module", `${k} never enters the review queue`);
  assert.equal(f(CONTACT_FIELDS, "consent_basis").readOnly, true, "consent is recorded by a person in One");
  assert.equal(f(CONTACT_FIELDS, "company").createsMissing, true);
  assert.equal(f(DEAL_FIELDS, "company").createsMissing, true);
  assert.equal(f(DEAL_FIELDS, "amount").type, "money");
  assert.equal(f(COMPANY_FIELDS, "name").required, true);
  assert.ok(DEAL_FIELDS.every((d) => !d.matchKey), "deals have no match key (create_only unless linked)");
  const keys = (d: typeof CONTACT_FIELDS) => d.map((x) => x.key);
  for (const d of [CONTACT_FIELDS, COMPANY_FIELDS, DEAL_FIELDS]) assert.equal(new Set(keys(d)).size, d.length, "unique keys");
});

test("N4: imported events start an automation only when the rule opts in", () => {
  const ev = { id: "e1", type: "crm.contact.created", payload: {} };
  const imported = { ...ev, source: { provider: "google", kind: "sync" } };
  assert.equal(triggerMatches({ event: "crm.contact.created" }, ev), true);
  assert.equal(triggerMatches({ event: "crm.contact.created" }, imported), false, "default: a backfill sends nothing");
  assert.equal(triggerMatches({ event: "crm.contact.created", includeImported: true }, imported), true);
  assert.equal(triggerMatches({ event: "crm.contact.created" }, { ...ev, source: null }), true);
  assert.ok(IMPORTABLE_TRIGGERS.has("crm.contact.created") && IMPORTABLE_TRIGGERS.has("crm.deal.won"));
  assert.ok(!IMPORTABLE_TRIGGERS.has("crm.message.received"), "replies are never imported");
});

// m6 (integrations check A): one "Name" column on contacts.
test("withFullName splits a full name, explicit first/last win, full_name never stored", async () => {
  const { withFullName, CONTACT_FIELDS } = await import("../records.ts");
  assert.deepEqual(withFullName({ full_name: "Ada Lovelace", email: "a@x.test" }), { email: "a@x.test", first_name: "Ada", last_name: "Lovelace" });
  assert.deepEqual(withFullName({ full_name: "Mary Ann Smith" }), { first_name: "Mary Ann", last_name: "Smith" });
  assert.deepEqual(withFullName({ full_name: "Lovelace, Ada" }), { first_name: "Ada", last_name: "Lovelace" });
  assert.deepEqual(withFullName({ full_name: "Cher" }), { first_name: "Cher", last_name: null });
  assert.deepEqual(withFullName({ full_name: "", phone: "1" }), { phone: "1", first_name: null, last_name: null });
  assert.deepEqual(withFullName({ full_name: "Ada Lovelace", first_name: "Augusta" }), { first_name: "Augusta" });
  assert.deepEqual(withFullName({ email: "a@x.test" }), { email: "a@x.test" });
  assert.equal(withFullName(undefined), undefined);
  const def = CONTACT_FIELDS.find((f) => f.key === "full_name")!;
  assert.ok(!def.readOnly && ["name", "full name", "contact name"].every((a) => def.aliases!.includes(a)));
});
