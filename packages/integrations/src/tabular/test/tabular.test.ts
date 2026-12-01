import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseCsvLines, toCsv, rowsToObjects, TabularError, guardFormula } from "../csv.ts";
import { readXlsx, writeXlsx, serialToIso, colIndex, colName, isXlsx } from "../xlsx.ts";
import { writeZip } from "../zip.ts";
import { checkDuplicates, checkIdentity, guessMapping, identityLabels, mapRows, parseDate, parseMoneyCents, guessDayFirst } from "../mapping.ts";
import type { RecordFieldDefinition } from "@one/contract";

test("csv: quotes, CRLF, BOM, semicolon sniff, blank lines", () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\n1,\n'), [["a", "b"], ["x, y", 'say "hi"'], ["1", ""]]);
  assert.deepEqual(parseCsv("a;b;c\n1;2;3"), [["a", "b", "c"], ["1", "2", "3"]]);
  assert.deepEqual(parseCsv("a\tb\n1\t2"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(parseCsv('a,b\n"multi\nline",2'), [["a", "b"], ["multi\nline", "2"]]);
  assert.throws(() => parseCsv('a,b\n"open,2'), TabularError);
});

test("csv: export round-trips and guards formulas", () => {
  const out = toCsv(["name", "note", "phone", "n"], [["Ann", "=HYPERLINK(1)", "+14165550100", -5], ['Q "x"', "@cmd", "-", 3.5]]);
  assert.ok(out.startsWith("﻿"));
  const back = parseCsv(out);
  assert.deepEqual(back[1], ["Ann", "'=HYPERLINK(1)", "+14165550100", "-5"]);
  assert.deepEqual(back[2], ['Q "x"', "'@cmd", "'-", "3.5"]);
  assert.equal(guardFormula(-12), "-12");
});

test("csv: rowsToObjects dedupes headers", () => {
  const { header, records } = rowsToObjects([["Email", "email", ""], ["a@x.test", "b@x.test", "z"]]);
  assert.deepEqual(header, ["Email", "email (2)", "Column 3"]);
  assert.equal(records[0]!["email (2)"], "b@x.test");
});

test("xlsx: write then read round-trip (strings, numbers, booleans, unicode, escapes)", () => {
  const bytes = writeXlsx([{ name: "Contacts", header: ["Name", "Amount", "Active", "Note"], rows: [["Zoë <& \"co\">", 12.5, true, "=1+1"], ["Bob", -3, false, null], ["", 0, null, "tab\there"]] }, { name: "Contacts", header: ["x"], rows: [[1]] }]);
  assert.ok(isXlsx(bytes));
  const sheets = readXlsx(bytes);
  assert.deepEqual(sheets.map((s) => s.name), ["Contacts", "Contacts 2"]);
  assert.deepEqual(sheets[0]!.rows, [["Name", "Amount", "Active", "Note"], ["Zoë <& \"co\">", "12.5", "TRUE", "=1+1"], ["Bob", "-3", "FALSE", ""], ["", "0", "", "tab\there"]]);
  assert.deepEqual(readXlsx(bytes, { sheet: 1 })[0]!.rows, [["x"], ["1"]]);
  assert.throws(() => readXlsx(bytes, { sheet: "Nope" }), TabularError);
});

test("xlsx: reads Excel-style shared strings, rich text, sparse cells and date styles", () => {
  const enc = new TextEncoder();
  const files: Record<string, string> = {
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": '<workbook xmlns:r="r"><workbookPr/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": '<sst><si><t>Email</t></si><si><r><t>Due </t></r><r><rPr><b/></rPr><t xml:space="preserve">date</t></r><rPh><t>X</t></rPh></si><si><t>a&amp;b@x.test</t></si></sst>',
    "xl/styles.xml": '<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>',
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="A3" t="s"><v>2</v></c><c r="C3" s="1"><v>45627</v></c><c r="D3" s="2"><v>45627.5</v></c><c r="E3" t="str"><f>A1</f><v>Email</v></c></row></sheetData></worksheet>',
  };
  const bytes = writeZip(Object.entries(files).map(([name, xml]) => ({ name, data: enc.encode(xml) })));
  const [s] = readXlsx(bytes);
  assert.deepEqual(s!.rows, [["Email", "", "Due date", "", ""], ["a&b@x.test", "", "2024-12-01", "2024-12-01T12:00:00Z", "Email"]]);
});

test("xlsx: rejects non-zip and truncated input in plain words", () => {
  assert.throws(() => readXlsx(new TextEncoder().encode("hello")), /not a valid Excel workbook/);
  const good = writeXlsx([{ name: "S", header: ["a"], rows: [["b"]] }]);
  assert.throws(() => readXlsx(good.slice(0, good.length - 30)), TabularError);
});

test("xlsx helpers", () => {
  assert.equal(colIndex("A1"), 0); assert.equal(colIndex("AA10"), 26); assert.equal(colName(27), "AB");
  assert.equal(serialToIso(1), "1899-12-31"); // Excel shows 1900-01-01; the 1900 leap bug offsets pre-March 1900 only
  assert.equal(serialToIso(45627), "2024-12-01");
});

const CONTACT: RecordFieldDefinition[] = [
  { key: "first_name", label: "First name", type: "string" },
  { key: "last_name", label: "Last name", type: "string" },
  { key: "email", label: "Email", type: "email", matchKey: true, required: true },
  { key: "phone", label: "Phone", type: "phone" },
  { key: "lifecycle", label: "Stage", type: "select", options: [{ value: "lead", label: "Lead" }, { value: "customer", label: "Customer" }] },
  { key: "value", label: "Deal value", type: "money", aliases: ["amount"] },
  { key: "since", label: "Customer since", type: "date" },
  { key: "vip", label: "VIP", type: "boolean" },
  { key: "id", label: "ID", type: "string", readOnly: true },
];

test("mapping: guesses exact, alias, once per field, ignores read-only", () => {
  const g = guessMapping(["E-mail", "Given name", "Surname", "Email Address", "Amount", "Stage", "ID", "Whatever"], CONTACT);
  assert.deepEqual(g.map((x) => x.field), ["email", "first_name", "last_name", null, "value", "lifecycle", null, null]);
  assert.equal(g[0]!.confidence, "alias");
  assert.equal(g[5]!.confidence, "exact");
});

test("mapping: normalises and reports row errors in plain words", () => {
  const rows = mapRows(
    [
      { Email: "ANN@X.TEST ", Stage: "customer", Amount: "$1,234.50", Since: "2024-03-05", VIP: "yes", Phone: "(416) 555-0100" },
      { Email: "not-an-email", Stage: "Partner", Amount: "abc", Since: "31/02/2024", VIP: "maybe", Phone: "" },
      { Email: "", Stage: "", Amount: "", Since: "", VIP: "", Phone: "" },
    ],
    { Email: "email", Stage: "lifecycle", Amount: "value", Since: "since", VIP: "vip", Phone: "phone" },
    CONTACT,
  );
  assert.deepEqual(rows[0], { row: 2, fields: { email: "ann@x.test", lifecycle: "customer", value: 123450, since: "2024-03-05", vip: true, phone: "4165550100" }, errors: [], notes: [] });
  // An unknown choice in an optional field is a note (row still saved without it), not an error.
  assert.equal(rows[1]!.errors.length, 5);
  assert.doesNotMatch(rows[1]!.errors.join(" "), /Stage/);
  assert.match(rows[1]!.notes.join(" "), /Stage: "Partner" is not one of: Lead, Customer, so it was left as it was\./);
  assert.equal(rows[1]!.fields.lifecycle, undefined);
  assert.deepEqual(rows[2]!.errors, ["Email is required."]);
  // A required choice field stays strict.
  const strict = mapRows([{ S: "Partner" }], { S: "lifecycle" }, CONTACT.map((f) => (f.key === "lifecycle" ? { ...f, required: true } : f)));
  assert.match(strict[0]!.errors.join(" "), /Stage: "Partner" is not one of/);
});

test("mapping: money and dates in common formats", () => {
  const cases: [string, number | null][] = [["1,234.56", 123456], ["1.234,56", 123456], ["1 234,5", 123450], ["(12.00)", -1200], ["-0.5", -50], ["12", 1200], ["1,234", 123400], ["€99,99", 9999], ["USD 10.005", 1001], ["12.3.4", null], ["x", null]];
  for (const [s, want] of cases) assert.equal(parseMoneyCents(s), want, s);
  assert.equal(parseDate("03/04/2024"), "2024-03-04");
  assert.equal(parseDate("03/04/2024", true), "2024-04-03");
  assert.equal(parseDate("25/12/24"), "2024-12-25");
  assert.equal(parseDate("5 Sept 2024"), "2024-09-05");
  assert.equal(parseDate("Jan 2, 2025"), "2025-01-02");
  assert.equal(parseDate("2024-02-30"), null);
  assert.equal(guessDayFirst(["01/02/2024", "13/02/2024"]), true);
  assert.equal(guessDayFirst(["01/13/2024"]), false);
});

test("csv: line numbers survive blank lines and multi-line cells (check A m6)", () => {
  const { rows, lines } = parseCsvLines('a,b\r\n\r\n1,2\r\n"x\ny",3\n\n4,5');
  assert.deepEqual(rows, [["a", "b"], ["1", "2"], ["x\ny", "3"], ["4", "5"]]);
  assert.deepEqual(lines, [1, 3, 4, 7]);
});

test("mapping: common header spellings (design B M8)", () => {
  const fields: RecordFieldDefinition[] = [
    { key: "first_name", label: "First name", type: "string" }, { key: "last_name", label: "Last name", type: "string" },
    { key: "full_name", label: "Full name", type: "string" }, { key: "email", label: "Email", type: "email", matchKey: true },
    { key: "phone", label: "Phone", type: "phone" },
  ];
  const g = (cols: string[]) => guessMapping(cols, fields).map((x) => x.field);
  assert.deepEqual(g(["E-mail Address", "Full Name", "Work Phone"]), ["email", "full_name", "phone"]);
  assert.deepEqual(g(["EmailAddress", "FIRST_NAME", "Last-Name"]), ["email", "first_name", "last_name"]);
  assert.deepEqual(g(["Primary E-mail", "Name"]), ["email", "full_name"]);
  assert.deepEqual(g(["Notes"]), [null]);
  assert.deepEqual(identityLabels(fields), ["Full name", "First name", "Last name", "Email"]);
  assert.deepEqual(identityLabels([{ key: "name", label: "Name", type: "string", required: true }]), [], "required fields already name the record");
});

test("mapping: identity and in-file duplicates by match key sets", () => {
  const fields: RecordFieldDefinition[] = [{ key: "supplier", label: "Supplier", type: "string" }, { key: "number", label: "Bill number", type: "string" }, { key: "memo", label: "Memo", type: "string" }];
  const rows = mapRows([{ s: "A", n: "1", m: "" }, { s: "B", n: "1", m: "" }, { s: "a", n: "1", m: "" }, { s: "A", n: "1", m: "late" }, { s: "", n: "", m: "x" }], { s: "supplier", n: "number", m: "memo" }, fields, { lines: [2, 3, 5, 6, 7] });
  checkIdentity(rows, fields);
  const copies = checkDuplicates(rows, { fields, matchKeys: [["supplier", "number"]] });
  assert.equal(copies, 1);
  assert.deepEqual(rows.map((r) => [r.row, r.errors.length, (r as { copyOf?: number }).copyOf ?? null]), [[2, 0, null], [3, 0, null], [5, 0, 2], [6, 1, null], [7, 1, null]]);
  assert.match(rows[3]!.errors[0]!, /same supplier and bill number as line 2/);
  assert.match(rows[4]!.errors[0]!, /no bill number/);
});

test("parsers stop at the column, row and cell limits before building rows", () => {
  const L = { maxColumns: 5, maxRows: 4, maxCells: 12, maxTextChars: 1e9 };
  assert.deepEqual(parseCsv("a,b,c,d,e\n1,2,3,4,5", undefined, L), [["a", "b", "c", "d", "e"], ["1", "2", "3", "4", "5"]]);
  assert.throws(() => parseCsv("a,b,c,d,e,f\n1", undefined, L), /more than 5 columns/);
  assert.throws(() => parseCsv("h\n1\n2\n3\n4", undefined, L), /more than 3 rows/);
  // blank lines are dropped as they end and never count
  assert.equal(parseCsv("h\n\n\n\n\n,,,\n1\n2\n3", undefined, L).length, 4);
  assert.throws(() => parseCsv("a,b,c,d\n1,2,3,4\n5,6,7,8\n9,9,9,9", undefined, L), /too many cells/);
  // header x rows counts even when the rows are short (every record gets every header key)
  assert.throws(() => rowsToObjects([["a", "b", "c", "d", "e"], ["1"], ["2"], ["3"]], { ...L, maxCells: 14 }), /too many cells/);
  assert.equal(rowsToObjects([["a", "b"], ["1"], ["2"]], L).records.length, 2);
  // default limits: 500 columns, 50,000 data rows
  assert.throws(() => parseCsv(Array.from({ length: 501 }, (_, i) => `c${i}`).join(",") + "\n1"), /more than 500 columns/);
  assert.throws(() => parseCsv("h\n" + "1\n".repeat(50_001)), /more than 50,000 rows/);
  assert.equal(parseCsv("h\n" + "1\n".repeat(50_000)).length, 50_001);
});

test("workbook reader stops at the column, row and shared-string limits", () => {
  const L = { maxColumns: 3, maxRows: 3, maxCells: 100, maxTextChars: 1e9 };
  const wide = writeXlsx([{ name: "S", header: ["a", "b", "c", "d"], rows: [["1"]] }]);
  assert.throws(() => readXlsx(wide, { limits: L }), /more than 3 columns/);
  const long = writeXlsx([{ name: "S", header: ["a"], rows: [["1"], ["2"], ["3"]] }]);
  assert.throws(() => readXlsx(long, { limits: L }), /more than 2 rows/);
  assert.equal(readXlsx(long, { limits: { ...L, maxRows: 4 } })[0]!.rows.length, 4);
  // a shared-strings table larger than the cell limit is refused before the sheet is read
  const enc = new TextEncoder();
  const sst = `<sst>${"<si><t>x</t></si>".repeat(11)}</sst>`;
  const wb = writeZip([
    { name: "xl/workbook.xml", data: enc.encode('<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>') },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
    { name: "xl/sharedStrings.xml", data: enc.encode(sst) },
    { name: "xl/worksheets/sheet1.xml", data: enc.encode('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>') },
  ]);
  assert.throws(() => readXlsx(wb, { limits: { ...L, maxCells: 10 } }), /too many cells/);
  assert.equal(readXlsx(wb, { limits: { ...L, maxCells: 11 } })[0]!.rows[0]![0], "x");
});

test("one long shared string repeated in every cell stops at the text limit", () => {
  const enc = new TextEncoder();
  const long = "y".repeat(1000);
  const cells = (r: number) => Array.from({ length: 10 }, (_, c) => `<c r="${String.fromCharCode(65 + c)}${r}" t="s"><v>0</v></c>`).join("");
  const wb = writeZip([
    { name: "xl/workbook.xml", data: enc.encode('<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>') },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
    { name: "xl/sharedStrings.xml", data: enc.encode(`<sst><si><t>${long}</t></si></sst>`) },
    { name: "xl/worksheets/sheet1.xml", data: enc.encode(`<worksheet><sheetData>${Array.from({ length: 20 }, (_, r) => `<row r="${r + 1}">${cells(r + 1)}</row>`).join("")}</sheetData></worksheet>`) },
  ]);
  const L = { maxColumns: 500, maxRows: 100, maxCells: 1000, maxTextChars: 150_000 };
  assert.throws(() => readXlsx(wb, { limits: L }), /too many cells/);
  assert.equal(readXlsx(wb, { limits: { ...L, maxTextChars: 200_000 } })[0]!.rows.length, 20);
});
