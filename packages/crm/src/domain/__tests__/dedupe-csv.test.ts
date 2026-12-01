import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FREE_MAIL, companyDomainFromEmail, findCompanyDuplicates, findContactDuplicates, mergeRecords, normalizeCompanyName,
  normalizeDomain, normalizeEmail, normalizePhone, pickSurvivor,
} from "../dedupe.ts";
import { countPlan, errorCsv, escapeCell, guessMapping, mapCompanyRows, mapContactRows, parseCsv, planImport, toCsv } from "../csv.ts";

test("normalizers", () => {
  assert.equal(normalizeEmail("  Ana@Example.COM "), "ana@example.com");
  assert.equal(normalizeEmail("mailto:x@y.test"), "x@y.test");
  assert.equal(normalizeEmail("not-an-email"), null);
  assert.equal(normalizeEmail("a@b"), null);
  assert.equal(normalizeDomain("https://www.Acme.example/about?x=1"), "acme.example");
  assert.equal(normalizeDomain("acme.co.uk:443"), "acme.co.uk");
  assert.equal(normalizeDomain("bob@sub.acme.example"), "sub.acme.example");
  assert.equal(normalizeDomain("localhost"), null);
  for (const d of FREE_MAIL) assert.equal(companyDomainFromEmail(`x@${d}`), null, d);
  assert.equal(companyDomainFromEmail("x@acme.example"), "acme.example");
  assert.equal(normalizePhone("(416) 555-0100"), "+14165550100");
  assert.equal(normalizePhone("1-416-555-0100 ext 22"), "+14165550100");
  assert.equal(normalizePhone("+44 20 7946 0958"), "+442079460958");
  assert.equal(normalizePhone("0044 20 7946 0958"), "+442079460958");
  assert.equal(normalizePhone("12345"), null);
  assert.equal(normalizeCompanyName("Acmé, Inc."), "acme");
});

test("duplicate detection", () => {
  const groups = findContactDuplicates([
    { id: "1", email: "ana@acme.example", firstName: "Ana", lastName: "Ruiz", companyId: "c1" },
    { id: "2", email: "ANA@acme.example " },
    { id: "3", phone: "416-555-0100" },
    { id: "4", phone: "+1 416 555 0100", firstName: "ana", lastName: "ruiz", companyId: "c1" },
    { id: "5", email: "bad" },
  ]);
  assert.deepEqual(groups.map((g) => [g.reason, g.ids]), [["email", ["1", "2"]], ["phone", ["3", "4"]], ["name_company", ["1", "4"]]]);
  const cg = findCompanyDuplicates([
    { id: "a", name: "Acme Inc", domain: "acme.example" }, { id: "b", name: "ACME", domain: "https://www.acme.example" }, { id: "c", name: "Other" },
  ]);
  assert.deepEqual(cg.map((g) => [g.reason, g.ids]), [["domain", ["a", "b"]], ["name", ["a", "b"]]]);
});

test("merge keeps survivor values, fills gaps, opt-outs sticky, reports conflicts", () => {
  const early = new Date("2026-01-01T00:00:00Z"), late = new Date("2026-06-01T00:00:00Z");
  const survivor = { id: "1", workspaceId: "w", firstName: "Ana", title: null as string | null, phone: "+14165550100", emailOptOutAt: null as Date | null,
    smsOptOutAt: late as Date | null, createdAt: late, lastActivityAt: early, custom: { tier: "gold", region: null as string | null } };
  const loser = { id: "2", workspaceId: "w", firstName: "Anna", title: "CEO", phone: "+14165550100", emailOptOutAt: late,
    smsOptOutAt: early, createdAt: early, lastActivityAt: late, custom: { tier: "silver", region: "ON" } };
  const { merged, conflicts } = mergeRecords(survivor, loser);
  assert.equal(merged.id, "1");
  assert.equal(merged.firstName, "Ana");
  assert.equal(merged.title, "CEO");
  assert.equal(merged.emailOptOutAt, late); // opt-out never lost
  assert.equal(merged.smsOptOutAt, early); // earliest kept
  assert.equal(merged.createdAt, early);
  assert.equal(merged.lastActivityAt, late);
  assert.deepEqual(merged.custom, { tier: "gold", region: "ON" });
  assert.deepEqual(conflicts.map((c) => c.field).sort(), ["custom.tier", "firstName"]);
  const [s] = pickSurvivor({ id: "x", a: 1, b: null } as Record<string, unknown> & { id: string }, { id: "y", a: 1, b: 2 } as Record<string, unknown> & { id: string });
  assert.equal(s.id, "y");
});

test("CSV parse: quotes, escaped quotes, newlines in fields, BOM, CRLF, semicolons", () => {
  assert.deepEqual(parseCsv('﻿name,note\r\n"Doe, Jane","said ""hi""\nthen left"\r\n\r\nBob,\n'), [
    ["name", "note"], ["Doe, Jane", 'said "hi"\nthen left'], ["Bob", ""],
  ]);
  assert.deepEqual(parseCsv("a;b\n1;2"), [["a", "b"], ["1", "2"]]);
});

test("export guards formulas and round-trips", () => {
  assert.equal(escapeCell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
  assert.equal(escapeCell("+1 416"), "+1 416"); // numeric-looking: safe
  assert.equal(escapeCell("@sum"), "'@sum");
  assert.equal(escapeCell(-5), "-5");
  assert.equal(escapeCell(null), "");
  const header = ["Name", "Email", "Note"];
  const rows = [["Doe, Jane", "j@acme.example", 'multi\nline "q"'], ["Bob", "", ""]];
  assert.deepEqual(parseCsv(toCsv(header, rows)), [header, ...rows.map((r) => r.map((c) => c))].map((r) => r.map(String)).filter((r) => r.some((c) => c !== "")));
});

test("mapping guess", () => {
  assert.deepEqual(guessMapping(["First Name", "Last Name", "E-mail Address", "Mobile", "Company", "Job Title", "Favourite colour"], "contact"),
    ["first_name", "last_name", "email", "phone", "company_name", "title", null]);
  assert.deepEqual(guessMapping(["Name", "Email"], "contact"), ["full_name", "email"]);
  assert.deepEqual(guessMapping(["Company Name", "Website", "Domain", "Industry"], "company"), ["name", "website", "domain", "industry"]);
});

/** Spec flow 5 shape: 50 rows, 2 match existing, 1 bad email → 47 created, 2 updated, 1 error. */
test("import plan: create / update / error counts, in-file duplicates merged", () => {
  const header = ["First name", "Last name", "Email", "Company"];
  const rows: string[][] = [];
  for (let i = 0; i < 50; i++) rows.push([`P${i}`, "Test", `p${i}@acme.example`, "Acme"]);
  rows[10]![2] = "broken@@acme";
  const mapping = guessMapping(header, "contact");
  const { ok, errors } = mapContactRows(rows, mapping);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.row, 11);
  assert.equal(ok[0]!.companyDomain, "acme.example"); // from email
  const existing = new Map([["p1@acme.example", "c-1"], ["p2@acme.example", "c-2"]]);
  const { plan } = planImport(ok, (c) => c.email, existing, "update");
  assert.deepEqual(countPlan(plan, errors), { created: 47, updated: 2, skipped: 0, errors: 1 });
  assert.equal(plan.find((p) => p.data.email === "p1@acme.example")?.existingId, "c-1");
  assert.equal(countPlan(planImport(ok, (c) => c.email, existing, "skip").plan, errors).skipped, 2);
  assert.equal(countPlan(planImport(ok, (c) => c.email, existing, "create").plan, errors).created, 49);

  const dup = mapContactRows([["Ana", "", "ana@x.test", ""], ["", "Ruiz", "ANA@x.test", "Acme"]], mapping).ok;
  const r = planImport(dup, (c) => c.email, new Map(), "update");
  assert.equal(r.plan.length, 1);
  assert.deepEqual(r.inFileDuplicates, [2]);
  assert.equal(r.plan[0]!.data.lastName, "Ruiz");
  assert.equal(r.plan[0]!.data.companyName, "Acme");

  const ec = parseCsv(errorCsv(header, rows, errors));
  assert.deepEqual(ec[0], [...header, "error"]);
  assert.equal(ec[1]![2], "broken@@acme");
  assert.match(ec[1]![4]!, /invalid email/);
});

test("contact row rules: full name split, lifecycle, empty rows; company rows", () => {
  const m = ["full_name", "email", "phone", "lifecycle"];
  const { ok, errors } = mapContactRows([["Mary Jane Watson", "", "", "Customer"], ["", "", "", ""], ["X", "", "999", ""], ["Y", "", "", "vip"]], m);
  assert.equal(ok[0]!.firstName, "Mary");
  assert.equal(ok[0]!.lastName, "Jane Watson");
  assert.equal(ok[0]!.lifecycle, "customer");
  assert.deepEqual(errors.map((e) => [e.row, e.field]), [[2, null], [3, "phone"], [4, "lifecycle"]]);
  const c = mapCompanyRows([["Acme", "", "https://acme.example"], ["", "x.example", ""], ["Bad", "not a domain", ""]], ["name", "domain", "website"]);
  assert.equal(c.ok[0]!.domain, "acme.example");
  assert.deepEqual(c.errors.map((e) => e.field), ["name", "domain"]);
});
