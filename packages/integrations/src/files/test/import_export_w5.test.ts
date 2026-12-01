import { test } from "node:test";
import assert from "node:assert/strict";
import type { Records, RecordTypeInfo, RecordFieldDefinition } from "@one/contract";
import { exportRecords, parseUpload, previewImport, runImport, sameAsLink } from "../transfer.ts";
import { guessMapping, mapRows, splitFullName, targetLabel } from "../../tabular/mapping.ts";
import { parseCsv } from "../../tabular/csv.ts";

const PEOPLE: RecordTypeInfo = {
  ref: "crm.contact", module: "crm", type: "contact", label: "Contact", pluralLabel: "Contacts", canImport: true, canExport: true,
  fields: [
    { key: "first_name", label: "First name", type: "string" },
    { key: "last_name", label: "Last name", type: "string" },
    { key: "full_name", label: "Full name", type: "string", aliases: ["name", "full name", "contact name"] },
    { key: "email", label: "Email", type: "email", matchKey: true },
    { key: "phone", label: "Phone", type: "phone" },
    { key: "title", label: "Job title", type: "string" },
  ],
};
const enc = (s: string) => new TextEncoder().encode(s);

test("B2 M8: Full Name / Name / Contact / Contact name go to the split full-name target by default", () => {
  for (const h of ["Full Name", "Name", "Contact", "Contact name"]) assert.equal(guessMapping([h, "Email"], PEOPLE.fields)[0]!.field, "full_name", h);
  assert.equal(targetLabel(PEOPLE.fields[2]!, PEOPLE.fields), "Full name (split into first and last)");
  // a first or last name column of its own wins: no default to full name
  assert.deepEqual(guessMapping(["First name", "Name"], PEOPLE.fields).map((g) => g.field), ["first_name", null]);
  // a type without first/last keeps the plain label
  const only: RecordFieldDefinition[] = [{ key: "full_name", label: "Full name", type: "string" }];
  assert.equal(targetLabel(only[0]!, only), "Full name");
});

test("B2 M8: split rule; own first/last column is never overwritten", () => {
  assert.deepEqual(splitFullName("Alice Martin"), { first: "Alice", last: "Martin" });
  assert.deepEqual(splitFullName("Mary Ann Lee"), { first: "Mary Ann", last: "Lee" });
  assert.deepEqual(splitFullName("Cher"), { first: "Cher", last: null });
  assert.deepEqual(splitFullName("Lovelace, Ada"), { first: "Ada", last: "Lovelace" });
  const rows = mapRows([{ N: "Alice Martin", F: "" }, { N: "Bob Li", F: "Robert" }, { N: "Cher", F: "" }], { N: "full_name", F: "first_name" }, PEOPLE.fields);
  assert.deepEqual(rows.map((r) => r.fields), [{ first_name: "Alice", last_name: "Martin" }, { first_name: "Robert" }, { first_name: "Cher" }]);
});

test("B2 M8: the check and the import show real names; no name column warns before import", async () => {
  const file = parseUpload(enc("Full Name,E-mail Address,Phone Number\nAlice Martin,alice@x.test,4165550100\n,carol@x.test,\nEve Patel,eve@x.test,\n"));
  const p = previewImport(file, PEOPLE);
  assert.deepEqual(p.guesses.map((g) => g.field), ["full_name", "email", "phone"]);
  assert.deepEqual(p.sample[0]!.fields, { first_name: "Alice", last_name: "Martin", email: "alice@x.test", phone: "4165550100" });
  assert.deepEqual(p.warnings, []);
  const sent: Record<string, unknown>[] = [];
  const api: Pick<Records, "upsert"> = { async upsert(_r, input) { if (!input.dryRun) sent.push(...input.rows.map((r) => r.fields)); return { results: input.rows.map((r) => ({ key: r.key, status: "created" as const, id: r.key })) }; } };
  const map = Object.fromEntries(p.guesses.map((g) => [g.column, g.field]));
  const dry = await runImport(api, file, PEOPLE, map, { dryRun: true });
  assert.deepEqual(dry.saved.map((s) => s.name), ["Alice Martin", "carol@x.test", "Eve Patel"]);
  await runImport(api, file, PEOPLE, map);
  assert.equal(sent[0]!.first_name, "Alice"); assert.equal(sent[0]!.last_name, "Martin"); assert.equal(sent[0]!.full_name, undefined);

  const noName = previewImport(file, PEOPLE, { "Full Name": null, "E-mail Address": "email", "Phone Number": "phone" });
  assert.equal(noName.warnings.length, 1);
  assert.match(noName.warnings[0]!, /No column goes to a name, so these contacts will be saved without names/);
  const nothing = previewImport(file, PEOPLE, { "Full Name": null, "E-mail Address": null, "Phone Number": "phone" });
  assert.match(nothing.warnings[0]!, /No column goes to a name or an email/);
  assert.ok(nothing.missingRequired.length > 0, "and the import is blocked");
});

test("B2 n7: a nameless line says it will be skipped before, and was skipped after", async () => {
  const file = parseUpload(enc("Full Name,Email,Phone\n,,4165550100\nAnn Lee,ann@x.test,\n"));
  const p = previewImport(file, PEOPLE);
  assert.match(p.issues[0]!.message, /so it will be skipped\.$/);
  const api: Pick<Records, "upsert"> = { async upsert(_r, input) { return { results: input.rows.map((r) => ({ key: r.key, status: "created" as const, id: r.key })) }; } };
  const out = await runImport(api, file, PEOPLE, Object.fromEntries(p.guesses.map((g) => [g.column, g.field])));
  assert.match(out.problems[0]!.message, /so it was skipped\.$/);
  assert.doesNotMatch(out.problems[0]!.message, /would/);
});

test("A3 m8: a text field with choices exports its label; 'Customer name' equal to 'Customer' is left out", async () => {
  const PAY: RecordTypeInfo = { ref: "erp.payment", module: "erp", type: "payment", label: "Payment", pluralLabel: "Payments", canImport: true, canExport: true,
    fields: [{ key: "method", label: "Method", type: "string", options: [{ value: "bank", label: "Bank transfer" }] }] };
  const pay: Pick<Records, "list"> = { async list() { return { rows: [{ id: "1", updatedAt: "x", fields: { method: "bank" } }, { id: "2", updatedAt: "x", fields: { method: "odd" } }], nextCursor: null }; } };
  assert.deepEqual(parseCsv(new TextDecoder().decode((await exportRecords(pay, PAY, "csv")).bytes)).slice(1), [["Bank transfer"], ["odd"]]);

  const INV: RecordTypeInfo = { ref: "erp.invoice", module: "erp", type: "invoice", label: "Invoice", pluralLabel: "Invoices", canImport: true, canExport: true,
    fields: [{ key: "number", label: "Invoice number", type: "string" }, { key: "customer", label: "Customer", type: "reference", reference: "erp.customer" }, { key: "counterparty_name", label: "Customer name", type: "string" }] };
  const inv = (second: string): Pick<Records, "list"> => ({ async list(ref) {
    if (ref === "erp.customer") return { rows: [{ id: "k1", updatedAt: "x", fields: { name: "Nora Ltd" } }], nextCursor: null };
    return { rows: [{ id: "i1", updatedAt: "x", fields: { number: "INV-1", customer: "k1", counterparty_name: "Nora Ltd" } }, { id: "i2", updatedAt: "x", fields: { number: "INV-2", customer: "k1", counterparty_name: second } }], nextCursor: null };
  } });
  const same = parseCsv(new TextDecoder().decode((await exportRecords(inv("nora ltd"), INV, "csv")).bytes));
  assert.deepEqual(same, [["Invoice number", "Customer"], ["INV-1", "Nora Ltd"], ["INV-2", "Nora Ltd"]]);
  const differs = parseCsv(new TextDecoder().decode((await exportRecords(inv("Old Name Inc"), INV, "csv")).bytes));
  assert.deepEqual(differs[0], ["Invoice number", "Customer", "Customer name"], "a different snapshot name keeps both");
  assert.deepEqual(sameAsLink(INV.fields, []), [0, 1], "no rows: the duplicate column is left out");
});
