import { test } from "node:test";
import assert from "node:assert/strict";
import { afterSave, closingBalance, historyFromRows, isReceiptType, looksWrong, mappingFromInput, nextBankCode, parseCategoriseReply, parseReceiptGuess, parseTab, pdfText, tabStatuses } from "../logic.ts";
import { importCsv, suggestMapping } from "../../../domain/bankImport.ts";
import { suggestFromHistory } from "../../../domain/reconcile.ts";

test("expense tabs and what happens after save", () => {
  assert.equal(parseTab("unpaid"), "unpaid");
  assert.equal(parseTab("bogus"), "");
  assert.deepEqual(tabStatuses("drafts"), ["draft", "rejected"]);
  assert.equal(tabStatuses(""), null);
  assert.equal(afterSave("", true), "post");
  assert.equal(afterSave("", false), "submit");
  assert.equal(afterSave("post", false), "submit"); // members can't post: they submit
  assert.equal(afterSave("draft", false), "draft");
});

test("next bank account code skips used codes", () => {
  assert.equal(nextBankCode(["1000", "1050", "1100"]), "1001");
  assert.equal(nextBankCode(["1000", "1001", "1002"]), "1003");
  const all = Array.from({ length: 49 }, (_, i) => String(1001 + i));
  assert.equal(nextBankCode(all), "1051");
});

test("closing balance follows the running-balance chain on the last day", () => {
  assert.equal(closingBalance([{ day: "2026-11-01", amount: 100, balance: null }]), null);
  const lines = [
    { day: "2026-11-02", amount: -50, balance: 950 }, // listed first but continues from 1000
    { day: "2026-11-02", amount: 1000, balance: 1000 }, // started at 0
    { day: "2026-11-01", amount: 10, balance: 0 },
  ];
  assert.deepEqual(closingBalance(lines), { balance: 950, day: "2026-11-02" });
});

test("mapping from the mapping step or an agent's JSON", () => {
  assert.equal(mappingFromInput({ dateColumn: "0", dateFormat: "YYYY-MM-DD" }), null); // no money column
  const m = mappingFromInput({ dateColumn: "0", dateFormat: "DD/MM/YYYY", descriptionColumns: ["1"], amountColumn: "2", hasHeader: "true", invertAmount: "on", balanceColumn: "none" });
  assert.deepEqual(m, { hasHeader: true, dateColumn: 0, descriptionColumns: [1], dateFormat: "DD/MM/YYYY", amountColumn: 2, invertAmount: true });
  const m2 = mappingFromInput({ mapping: { dateColumn: 0, dateFormat: "YYYY-MM-DD", descriptionColumns: [1, 2], debitColumn: 3, creditColumn: 4, hasHeader: false } });
  assert.equal(m2?.debitColumn, 3);
  assert.equal(m2?.hasHeader, false);
  // a header suggestion is complete enough to import directly
  const csv = "Date,Description,Amount,Balance\n2026-11-03,Coffee,-4.50,95.50\n2026-11-04,Client pays,100.00,195.50\n";
  const sug = suggestMapping(["Date", "Description", "Amount", "Balance"], ["2026-11-03", "2026-11-04"]);
  const full = mappingFromInput(sug as Record<string, unknown>);
  assert.ok(full);
  const r = importCsv(csv, full!, "USD", "acct");
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0]!.amount, -450);
  assert.equal(looksWrong(r.lines, "2026-11-20"), false);
  assert.equal(looksWrong([], "2026-11-20"), true);
});

test("history rows become past categorisations", () => {
  const h = historyFromRows([
    { lineId: "a", description: "STRIPE FEE 1123", amount: -300, accountId: "fees", partyId: null, taxRateId: null, taxSide: null },
    { lineId: "b", description: "Adobe *CC 12/11", amount: -5999, accountId: "soft", partyId: "adobe", taxRateId: null, taxSide: null },
    { lineId: "b", description: "Adobe *CC 12/11", amount: -5999, accountId: "tax", partyId: null, taxRateId: "vat", taxSide: "purchase" },
  ]);
  assert.equal(h.length, 2);
  const s = suggestFromHistory({ id: "x", date: "2026-11-20", description: "ADOBE *CC 01/12", amount: -5999 }, h);
  assert.deepEqual([s?.accountId, s?.partyId, s?.taxRateId], ["soft", "adobe", "vat"]);
});

test("receipt helpers", () => {
  assert.ok(isReceiptType("image/png"));
  assert.ok(isReceiptType("application/pdf"));
  assert.ok(!isReceiptType("text/html"));
  const pdf = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nstream\nBT /F1 12 Tf (Paper Co) Tj ET\nBT [(Total ) (42.50)] TJ ET\nendstream\n");
  assert.equal(pdfText(pdf), "Paper Co\nTotal 42.50");
  assert.equal(pdfText(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), "");
  assert.deepEqual(parseReceiptGuess('Sure: {"supplier":"Paper Co","date":"2026-11-03","total":"$1,042.50","tax":4.2}'), { supplier: "Paper Co", date: "2026-11-03", total: "1042.50", tax: "4.2" });
  assert.equal(parseReceiptGuess("no idea"), null);
  assert.deepEqual(parseReceiptGuess('{"supplier":"","date":"03/11/2026","total":null}'), { supplier: null, date: null, total: null, tax: null });
});

test("categoriser reply keeps known accounts only", () => {
  const out = parseCategoriseReply('[{"line":1,"account":"6700","why":"bank fee"},{"line":2,"account":"9999"},{"line":9,"account":"6700"}]', ["l1", "l2"], new Map([["6700", "acc-fees"]]));
  assert.deepEqual(out, { l1: { accountId: "acc-fees", note: "bank fee" } });
  assert.deepEqual(parseCategoriseReply("nothing", ["l1"], new Map()), {});
});
