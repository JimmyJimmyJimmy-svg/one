import { test } from "node:test";
import assert from "node:assert/strict";
import type { Records, RecordTypeInfo, RecordUpsertInput, RecordFieldValue } from "@one/contract";
import { parseUpload, previewImport, runImport, errorsCsv, exportRecords, currencyExponent } from "../transfer.ts";
import { writeXlsx, readXlsx } from "../../tabular/xlsx.ts";
import { parseCsv, TabularError } from "../../tabular/csv.ts";

const CONTACT: RecordTypeInfo = {
  ref: "crm.contact", module: "crm", type: "contact", label: "Contact", pluralLabel: "Contacts", canImport: true, canExport: true,
  fields: [
    { key: "first_name", label: "First name", type: "string" },
    { key: "last_name", label: "Last name", type: "string" },
    { key: "email", label: "Email", type: "email", matchKey: true, required: true },
    { key: "deal_value", label: "Deal value", type: "money" },
    { key: "currency", label: "Currency", type: "string" },
    { key: "since", label: "Customer since", type: "date" },
    { key: "id", label: "ID", type: "string", readOnly: true },
  ],
};

/** Fake ctx.records for one type: email match key, dry run writes nothing, "blocked@" rows refused by the module. */
function fakeRecords() {
  const db = new Map<string, Record<string, RecordFieldValue>>();
  const calls: RecordUpsertInput[] = [];
  let n = 0;
  const api: Pick<Records, "upsert" | "list"> = {
    async upsert(_ref, input) {
      calls.push(input);
      return {
        results: input.rows.map((r) => {
          const email = String(r.fields.email);
          if (email.startsWith("blocked@")) return { key: r.key, status: "skipped" as const, message: "You can only change your own contacts." };
          const existing = [...db.entries()].find(([, v]) => v.email === email);
          if (input.dryRun) return { key: r.key, status: existing ? "updated" as const : "created" as const };
          if (existing) { Object.assign(existing[1], r.fields); return { key: r.key, status: "updated" as const, id: existing[0] }; }
          const id = `c${++n}`; db.set(id, { ...r.fields }); return { key: r.key, status: "created" as const, id };
        }),
      };
    },
    async list(_ref, input) {
      const all = [...db.entries()].map(([id, f]) => ({ id, updatedAt: "2026-11-28T00:00:00Z", fields: { ...f, id } }));
      const start = input.cursor ? Number(input.cursor) : 0;
      const rows = all.slice(start, start + input.limit);
      return { rows, nextCursor: start + input.limit < all.length ? String(start + input.limit) : null };
    },
  };
  return { db, calls, api };
}

const CSV = "Given name,Surname,E-mail,Deal value,Customer since,ID\r\nAnn,Lee,ANN@x.test,\"1,200.50\",03/04/2024,zzz\r\nBo,Kim,not-an-email,10,13/04/2024,\r\nCy,Ng,blocked@x.test,,,\r\nAnn,Lee,ann@x.test,\"1,200.50\",03/04/2024,\r\n";

test("import: guess, preview, dry run writes nothing, import, problems spreadsheet", async () => {
  const file = parseUpload(new TextEncoder().encode(CSV));
  assert.deepEqual(file.header, ["Given name", "Surname", "E-mail", "Deal value", "Customer since", "ID"]);
  const p = previewImport(file, CONTACT);
  assert.deepEqual(p.guesses.map((g) => g.field), ["first_name", "last_name", "email", "deal_value", "since", null], "read-only ID is never a target");
  assert.equal(p.dayFirst, true, "13/04 seen -> day first");
  assert.equal(p.invalidRows, 1);
  assert.deepEqual(p.missingRequired, []);
  const mapping = Object.fromEntries(p.guesses.map((g) => [g.column, g.field]));

  const f = fakeRecords();
  const dry = await runImport(f.api, file, CONTACT, mapping, { dryRun: true, dayFirst: p.dayFirst });
  assert.equal(f.db.size, 0, "dry run wrote nothing");
  assert.equal(f.calls[0]!.dryRun, true);
  // line 5 is a copy of line 2: the trial run and the import agree on 1 added + 1 unchanged (design B M9)
  assert.deepEqual([dry.counts.created, dry.counts.invalid, dry.counts.skipped, dry.counts.unchanged], [1, 1, 1, 1]);

  const out = await runImport(f.api, file, CONTACT, mapping, { dayFirst: p.dayFirst, chunk: 2 });
  assert.deepEqual([out.counts.created, out.counts.updated, out.counts.unchanged, out.counts.skipped, out.counts.invalid], [1, 0, 1, 1, 1]);
  assert.equal(f.calls.length, 2, "the copy is not sent: dry run + 1 call of 2 rows");
  assert.equal(f.calls[1]!.source.kind, "import");
  assert.deepEqual(f.db.get("c1"), { first_name: "Ann", last_name: "Lee", email: "ann@x.test", deal_value: 120050, since: "2024-04-03" });
  assert.deepEqual(out.createdIds, ["c1"]);
  assert.deepEqual(out.problems.map((x) => [x.row, x.fix]), [[3, true], [4, true], [5, false]]);
  assert.match(out.problems[1]!.message, /^Cy Ng: You can only change your own contacts\.$/);
  assert.match(out.problems[2]!.message, /copy of line 2/);
  assert.deepEqual(out.saved, [{ row: 2, name: "Ann Lee", status: "created" }]);
  const errs = parseCsv(errorsCsv(file, out.problems));
  assert.deepEqual(errs[0], [...file.header, "Problem"]);
  assert.equal(errs[1]![2], "not-an-email");
  assert.match(errs[1]![6]!, /Email: "not-an-email" is not a valid email address/);
  assert.match(errs[2]![6]!, /only change your own/);
  assert.equal(errs.length, 3, "the copy (saved with a note) is not in the problems file");
});

test("import: xlsx upload picks the first sheet with data; plain errors for bad files", () => {
  const x = writeXlsx([{ name: "Notes", header: ["x"], rows: [] }, { name: "People", header: ["Email", "First name"], rows: [["a@x.test", "A"]] }]);
  const f = parseUpload(x);
  assert.deepEqual([f.sheet, f.sheets, f.records], ["People", ["Notes", "People"], [{ Email: "a@x.test", "First name": "A" }]]);
  assert.throws(() => parseUpload(new Uint8Array()), /empty/);
  assert.throws(() => parseUpload(new TextEncoder().encode("only,header\n")), /no data rows/);
  assert.throws(() => parseUpload(x, { sheet: "Nope" }), TabularError);
  const p = previewImport(parseUpload(new TextEncoder().encode("Name\nAnn\n")), CONTACT);
  assert.deepEqual(p.missingRequired, ["Email"]);
});

test("export: pages through list, money as decimal by currency, labels as headers, csv + xlsx", async () => {
  const f = fakeRecords();
  for (let i = 0; i < 7; i++) f.db.set(`c${i}`, { first_name: `P${i}`, email: `p${i}@x.test`, deal_value: 123456, currency: i === 0 ? "JPY" : "USD" });
  const csv = await exportRecords(f.api, CONTACT, "csv", { pageSize: 3, columns: ["email", "deal_value", "currency", "nope"] });
  assert.equal(csv.rows, 7);
  assert.match(csv.fileName, /^contacts-\d{4}-\d{2}-\d{2}\.csv$/);
  const rows = parseCsv(new TextDecoder().decode(csv.bytes));
  assert.deepEqual(rows[0], ["Email", "Deal value", "Currency"]);
  assert.deepEqual(rows[1], ["p0@x.test", "123456", "JPY"]);
  assert.deepEqual(rows[2], ["p1@x.test", "1234.56", "USD"]);
  const x = await exportRecords(f.api, CONTACT, "xlsx");
  const [sheet] = readXlsx(x.bytes);
  assert.equal(sheet!.name, "Contacts");
  assert.equal(sheet!.rows.length, 8);
  assert.deepEqual([currencyExponent("kwd"), currencyExponent(null)], [3, 2]);
});

test("1.3.1: required import options block the import and travel in input.options", async () => {
  const AUDIENCE = { ...CONTACT, ref: "marketing.contact", importOptions: [{ key: "consent_choice", label: "Email permission", type: "select", required: true }] } as RecordTypeInfo;
  const file = parseUpload(new TextEncoder().encode("Email\nann@x.test\n"));
  assert.deepEqual(previewImport(file, AUDIENCE).missingOptions, ["Email permission"]);
  assert.deepEqual(previewImport(file, AUDIENCE, undefined, { options: { consent_choice: "none" } }).missingOptions, []);
  const { api, calls } = fakeRecords();
  await assert.rejects(runImport(api, file, AUDIENCE, { Email: "email" }), /Email permission/);
  assert.equal(calls.length, 0, "nothing sent without the choice");
  await runImport(api, file, AUDIENCE, { Email: "email" }, { options: { consent_choice: "none" } });
  assert.deepEqual(calls[0]?.options, { consent_choice: "none" });
  assert.deepEqual(previewImport(file, CONTACT).missingOptions, []);
});

/** CRM-like contacts: no required field, email match key, a full name column, a company link. */
const PEOPLE: RecordTypeInfo = {
  ref: "crm.contact", module: "crm", type: "contact", label: "Contact", pluralLabel: "Contacts", canImport: true, canExport: true,
  fields: [
    { key: "first_name", label: "First name", type: "string" },
    { key: "last_name", label: "Last name", type: "string" },
    { key: "full_name", label: "Full name", type: "string", aliases: ["name", "full name", "contact name"] },
    { key: "email", label: "Email", type: "email", matchKey: true, aliases: ["email address", "e-mail"] },
    { key: "company", label: "Company", type: "reference", reference: "crm.company", createsMissing: true },
    { key: "lifecycle", label: "Stage", type: "select", options: [{ value: "lead", label: "Lead" }, { value: "customer", label: "Customer" }] },
    { key: "email_opt_out", label: "Unsubscribed from email", type: "boolean" },
  ],
};

test("design B M8/M9 + check A m6: line numbers, nameless rows, in-file duplicates, names in messages", async () => {
  const text = "Full Name,E-mail Address,Company\n\nAlice Martin,alice@x.test,Acme Bakery\n,,Acme Bakery\nBob Li,bob@x.test,\nAlice M.,ALICE@x.test,Other Co\nAlice Martin,alice@x.test,Acme Bakery\n";
  const file = parseUpload(new TextEncoder().encode(text));
  assert.deepEqual(file.lines, [3, 4, 5, 6, 7], "the blank line 2 is counted");
  const p = previewImport(file, PEOPLE);
  assert.deepEqual(p.guesses.map((g) => g.field), ["full_name", "email", "company"]);
  assert.deepEqual(p.sample.map((s) => s.row), [3, 4, 5, 6, 7]);
  assert.equal(p.invalidRows, 2, "nameless + emailless line 4, conflicting duplicate line 6");
  assert.equal(p.copies, 1);
  assert.deepEqual(p.issues.map((i) => [i.row, i.fix]), [[4, true], [6, true], [7, false]]);
  assert.match(p.issues[0]!.message, /no full name, first name, last name or email/);
  assert.match(p.issues[1]!.message, /same email as line 3 but different details/);

  // CRM-like module: company created with the contact, says so in the row message
  const api: Pick<Records, "upsert"> = { async upsert(_r, input) {
    return { results: input.rows.map((r) => ({ key: r.key, status: "created" as const, id: r.key, message: r.fields.company ? `Company "${String(r.fields.company)}" ${input.dryRun ? "will be added" : "added"}` : undefined })) };
  } };
  const mapping = Object.fromEntries(p.guesses.map((g) => [g.column, g.field]));
  const dry = await runImport(api, file, PEOPLE, mapping, { dryRun: true });
  const real = await runImport(api, file, PEOPLE, mapping);
  assert.deepEqual([dry.counts.created, dry.counts.unchanged, dry.counts.invalid], [2, 1, 2]);
  assert.deepEqual([real.counts.created, real.counts.unchanged, real.counts.invalid], [2, 1, 2], "trial run and import agree");
  assert.equal(dry.problems.find((x) => x.row === 3)!.message, 'Alice Martin will be added. Company "Acme Bakery" will be added.');
  assert.equal(real.problems.find((x) => x.row === 3)!.message, 'Alice Martin added. Company "Acme Bakery" added.');
  assert.deepEqual(real.saved.map((x) => x.name), ["Alice Martin", "Bob Li"]);
  const errs = parseCsv(errorsCsv(file, real.problems));
  assert.deepEqual(errs.slice(1).map((r) => r[1]), ["", "ALICE@x.test"], "problems file picks the right rows despite the blank line");

  // No column names the record at all -> the import is blocked like a missing required column.
  const blocked = previewImport(file, PEOPLE, { "Full Name": null, "E-mail Address": null, Company: "company" });
  assert.deepEqual(blocked.missingRequired, ["Full name, First name, Last name or Email"]);
});

test("transfer.ts:94: an updated row with kept values and no message is reported", async () => {
  const file = parseUpload(new TextEncoder().encode("Email,Full name\nann@x.test,Ann Lee\n"));
  const api: Pick<Records, "upsert"> = { async upsert(_r, input) {
    return { results: input.rows.map((r) => ({ key: r.key, status: "updated" as const, id: "c1", conflicts: [{ field: "full_name", oneValue: "Ann", incomingValue: "Ann Lee" }] as never })) };
  } };
  const out = await runImport(api, file, PEOPLE, { Email: "email", "Full name": "full_name" });
  assert.deepEqual(out.problems, [{ row: 2, message: "Ann Lee updated. Kept the value already in One for: Full name.", fix: false }]);
  assert.equal(parseCsv(errorsCsv(file, out.problems)).length, 1, "nothing to fix: header only");
});

test("check A m8: export shows choices by label, yes/no, and links by name", async () => {
  const contacts = [{ id: "p1", updatedAt: "x", fields: { email: "a@x.test", company: "co1", lifecycle: "lead", email_opt_out: true } }, { id: "p2", updatedAt: "x", fields: { email: "b@x.test", company: "gone", lifecycle: "odd", email_opt_out: false } }];
  const seen: (string[] | undefined)[] = [];
  const api: Pick<Records, "list"> = { async list(ref, input) {
    if (ref === "crm.company") { seen.push(input.ids); return { rows: [{ id: "co1", updatedAt: "x", fields: { name: "Acme Bakery" } }], nextCursor: null }; }
    return { rows: contacts, nextCursor: null };
  } };
  const out = await exportRecords(api, PEOPLE, "csv", { columns: ["email", "company", "lifecycle", "email_opt_out"] });
  const rows = parseCsv(new TextDecoder().decode(out.bytes));
  assert.deepEqual(rows.slice(1), [["a@x.test", "Acme Bakery", "Lead", "Yes"], ["b@x.test", "gone", "odd", "No"]]);
  assert.deepEqual(seen, [["co1", "gone"]]);
  const refused: Pick<Records, "list"> = { async list(ref) { if (ref === "crm.company") throw new Error("403"); return { rows: contacts, nextCursor: null }; } };
  const back = parseCsv(new TextDecoder().decode((await exportRecords(refused, PEOPLE, "csv", { columns: ["company"] })).bytes));
  assert.deepEqual(back.slice(1), [["co1"], ["gone"]], "no access to the linked list: ids stay");
});

test("a parsed file is kept and read back without parsing the upload again", async () => {
  const { packParsed, unpackParsed } = await import("../transfer.ts");
  const file = parseUpload(new TextEncoder().encode("Name,Email\nAnn,ann@x.test\n\nBob,\n"));
  const back = unpackParsed(packParsed(file))!;
  assert.deepEqual(back, file);
  assert.equal(unpackParsed(new TextEncoder().encode("Name,Email\n")), null);
  // kept gzipped: 30k rows x 8 columns stays well under the 4 MB file limit
  const big = parseUpload(new TextEncoder().encode("a,b,c,d,e,f,g,h\n" + Array.from({ length: 30_000 }, (_, i) => `Person ${i},p${i}@example.com,+1 555 ${i},Acme ${i % 97},Street ${i},City,Region,${i}`).join("\n")));
  const packed = packParsed(big);
  assert.ok(packed.length < 4 * 1024 * 1024, String(packed.length));
  assert.equal(unpackParsed(packed)!.records.length, 30_000);
  assert.equal(unpackParsed(new TextEncoder().encode('{"v":2}')), null);
});
