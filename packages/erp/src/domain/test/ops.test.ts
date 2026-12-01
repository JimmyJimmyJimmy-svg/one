import { test } from "node:test";
import assert from "node:assert/strict";
import { balanceBreaks, dedupe, detectDelimiter, guessDateFormat, importCsv, importOfx, parseAmount, parseCsv, parseDate, suggestMapping } from "../bankImport.ts";
import { autoMatch, firstMatchingRule, payeeKey, suggestFromHistory, suggestMatches, type BankRule } from "../reconcile.ts";
import { averageCost, count, emptyStock, issue, lowStockCrossing, onHand, receive, receivePo, StockError, transfer } from "../inventory.ts";
import { allowedActions, canApprove, EXPENSE, INVOICE, invoiceStatusFor, isOverdue, transition, TransitionError } from "../workflow.ts";
import { claimNumber, dueDateFor, dueOccurrences, nextOccurrence, occurrence, reminderToSend } from "../schedule.ts";
import { accruedDays, balance, billableLines, draftPayslip, finalizePayslip, payrollTotals, requestedDays, validateTimeOff, validateTimesheet, type TimeOffPolicy } from "../people.ts";
import { duplicateBills, missingRecurring, unusualAmounts } from "../anomalies.ts";
import { canArchiveAccount, countryPack } from "../coa.ts";

// ---------------------------------------------------------------- bank import

test("csv parsing: quotes, delimiters, BOM, CRLF", () => {
  assert.equal(detectDelimiter("a;b;c\n1;2;3"), ";");
  assert.equal(detectDelimiter('"x,y";b;c'), ";");
  assert.equal(detectDelimiter("a\tb\tc"), "\t");
  assert.deepEqual(parseCsv('﻿Date,Desc,Amt\r\n2026-11-01,"Coffee, ""large""",-4.50\r\n\r\n2026-11-02,"multi\nline",10'), [
    ["Date", "Desc", "Amt"],
    ["2026-11-01", 'Coffee, "large"', "-4.50"],
    ["2026-11-02", "multi\nline", "10"],
  ]);
  assert.throws(() => parseCsv('a,"b'));
});

test("amount and date parsing as banks print them", () => {
  const cases: [string, number | null][] = [["1,234.56", 123456], ["1.234,56", 123456], ["-12.00", -1200], ["(12.00)", -1200], ["12.00-", -1200], ["$1 234,56", 123456], ["12.00 DR", -1200], ["12.00 CR", 1200], ["12.00 USD", 1200], ["1,234", 123400], ["12,5", 1250], ["", null], ["abc", null]];
  for (const [s, v] of cases) assert.equal(parseAmount(s, "USD"), v, s);
  assert.equal(parseAmount("1.234", "USD", ","), 123400);
  assert.equal(parseAmount("1234", "JPY"), 1234);
  assert.equal(parseDate("03/11/2026", "DD/MM/YYYY"), "2026-11-03");
  assert.equal(parseDate("03/11/2026", "MM/DD/YYYY"), "2026-03-11");
  assert.equal(parseDate("05-Nov-2026", "YYYY-MM-DD"), "2026-11-05");
  assert.equal(parseDate("20261105", "YYYYMMDD"), "2026-11-05");
  assert.equal(parseDate("31/02/2026", "DD/MM/YYYY"), null);
  assert.equal(guessDateFormat(["13/01/2026", "02/02/2026"]), "DD/MM/YYYY");
  assert.equal(guessDateFormat(["01/13/2026"]), "MM/DD/YYYY");
  assert.equal(guessDateFormat(["2026-01-13"]), "YYYY-MM-DD");
});

const CSV = `Transaction Date,Description,Debit,Credit,Balance
13/11/2026,STRIPE PAYOUT,,1575.00,2575.00
14/11/2026,AMZN MKTP CA*1A2B3,45.20,,2529.80
14/11/2026,COFFEE BAR,4.50,,2525.30
14/11/2026,COFFEE BAR,4.50,,2520.80
15/11/2026,bad row,xx,,`;

test("csv import with suggested mapping, re-import is idempotent", () => {
  const rows = parseCsv(CSV);
  const m = suggestMapping(rows[0]!, rows.slice(1).map((r) => r[0]!));
  assert.equal(m.dateColumn, 0);
  assert.deepEqual(m.descriptionColumns, [1]);
  assert.equal(m.debitColumn, 2);
  assert.equal(m.creditColumn, 3);
  assert.equal(m.balanceColumn, 4);
  assert.equal(m.dateFormat, "DD/MM/YYYY");
  const mapping = { hasHeader: true, dateColumn: 0, descriptionColumns: [1], debitColumn: 2, creditColumn: 3, balanceColumn: 4, dateFormat: "DD/MM/YYYY" as const };
  const r1 = importCsv(CSV, mapping, "CAD", "acct1");
  assert.equal(r1.lines.length, 4);
  assert.deepEqual(r1.lines.map((l) => l.amount), [157500, -4520, -450, -450]);
  assert.equal(r1.errors.length, 1);
  assert.equal(new Set(r1.lines.map((l) => l.externalHash)).size, 4); // two coffees stay two lines
  assert.deepEqual(balanceBreaks(r1.lines), []);
  const r2 = importCsv(CSV, mapping, "CAD", "acct1");
  const d = dedupe(r2.lines, new Set(r1.lines.map((l) => l.externalHash)));
  assert.deepEqual([d.fresh.length, d.duplicates], [0, 4]);
  const other = importCsv(CSV, mapping, "CAD", "acct2");
  assert.notEqual(other.lines[0]!.externalHash, r1.lines[0]!.externalHash);
  // signed single column, inverted
  const signed = importCsv("d,desc,amt\n2026-11-01,x,12.00", { hasHeader: true, dateColumn: 0, descriptionColumns: [1], amountColumn: 2, invertAmount: true, dateFormat: "YYYY-MM-DD" }, "CAD");
  assert.equal(signed.lines[0]!.amount, -1200);
});

test("ofx import uses FITID", () => {
  const ofx = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261114120000[-5:EST]<TRNAMT>-45.20<FITID>A1<NAME>AMZN MKTP<MEMO>order</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261113<TRNAMT>1575.00<FITID>A2<NAME>STRIPE</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const r = importOfx(ofx, "CAD", "acct");
  assert.deepEqual(r.lines.map((l) => [l.date, l.amount, l.description]), [["2026-11-14", -4520, "AMZN MKTP · order"], ["2026-11-13", 157500, "STRIPE"]]);
  assert.equal(importOfx(ofx, "CAD", "acct").lines[0]!.externalHash, r.lines[0]!.externalHash);
  assert.throws(() => importOfx("hello", "CAD"));
});

// ---------------------------------------------------------------- reconcile

test("match suggestions, auto-match is one-to-one", () => {
  const line = { id: "l1", date: "2026-11-13", description: "STRIPE PAYOUT INV-0042 Acme Corp", amount: 157500 };
  const cands = [
    { id: "i42", type: "invoice" as const, amount: 157500, date: "2026-11-10", number: "INV-0042", partyName: "Acme Corp" },
    { id: "i43", type: "invoice" as const, amount: 157500, date: "2026-10-01", number: "INV-0043", partyName: "Other Ltd" },
    { id: "i44", type: "invoice" as const, amount: 157400, date: "2026-11-13", number: "INV-0044", partyName: "Acme Corp" },
  ];
  const s = suggestMatches(line, cands);
  assert.deepEqual(s.map((x) => x.candidate.id), ["i42", "i43"]);
  assert.equal(s[0]!.score, 100);
  const two = autoMatch([line, { ...line, id: "l2", description: "STRIPE" }], cands, 60);
  assert.equal(two.get("l1")!.candidate.id, "i42");
  assert.equal(two.get("l2")!.candidate.id, "i43");
});

test("bank rules and history suggestions", () => {
  const rules: BankRule[] = [
    { id: "r2", priority: 2, match: { contains: "amzn" }, action: { accountId: "6500" } },
    { id: "r1", priority: 1, match: { contains: "amzn", amountMin: 10000 }, action: { accountId: "1500" } },
    { id: "r0", priority: 0, match: {}, action: { accountId: "never" } },
  ];
  const small = { id: "a", date: "2026-11-14", description: "AMZN Mktp CA", amount: -4520 };
  assert.equal(firstMatchingRule(rules, small)!.id, "r2");
  assert.equal(firstMatchingRule(rules, { ...small, amount: -250000 })!.id, "r1");
  assert.equal(firstMatchingRule(rules, { ...small, description: "Coffee" }), null);
  assert.equal(payeeKey("POS AMZN MKTP 12/03 #4411"), payeeKey("AMZN MKTP 01/04 #9012"));
  const h = suggestFromHistory(small, [
    { description: "AMZN MKTP 12/03", direction: "out", accountId: "6500" },
    { description: "AMZN MKTP 01/04", direction: "out", accountId: "6500" },
    { description: "AMZN MKTP 02/04", direction: "out", accountId: "6200" },
    { description: "AMZN MKTP refund", direction: "in", accountId: "4900" },
  ]);
  assert.equal(h, null); // "AMZN Mktp CA" key differs (has "ca"): exact payee keys only
  const h2 = suggestFromHistory({ ...small, description: "AMZN MKTP 05/05" }, [
    { description: "AMZN MKTP 12/03", direction: "out", accountId: "6500" },
    { description: "AMZN MKTP 01/04", direction: "out", accountId: "6500" },
    { description: "AMZN MKTP 02/04", direction: "out", accountId: "6200" },
  ])!;
  assert.equal(h2.accountId, "6500");
  assert.equal(h2.seen, 3);
  assert.ok(Math.abs(h2.confidence - 2 / 3) < 1e-9);
});

// ---------------------------------------------------------------- inventory

test("average cost, negative stock blocked, transfers, counts, low stock", () => {
  let s = emptyStock("w");
  s = receive(s, "main", 10, 100).stock;
  s = receive(s, "main", 10, 200).stock;
  assert.equal(averageCost(s), 150);
  assert.throws(() => issue(s, "main", 21), StockError);
  assert.throws(() => issue(s, "back", 1), StockError);
  s = transfer(s, "main", "back", 5);
  assert.deepEqual([onHand(s, "main"), onHand(s, "back"), onHand(s)], [15, 5, 20]);
  const a = issue(s, "main", 3);
  assert.equal(a.cost, 450);
  // last units remove exactly the remaining value: no drift
  let t = emptyStock("t");
  t = receive(t, "m", 3, 100).stock; // value 300
  const x1 = issue(t, "m", 1); // 100
  const x2 = issue(x1.stock, "m", 1);
  const x3 = issue(x2.stock, "m", 1);
  assert.equal(x1.cost + x2.cost + x3.cost, 300);
  assert.equal(x3.stock.value, 0);
  const c = count(a.stock, "main", 10);
  assert.equal(c.qtyDelta, -2);
  assert.equal(c.valueDelta, -300);
  const c2 = count(c.stock, "back", 6);
  assert.equal(c2.valueDelta, 150);
  // fractional quantities
  const f = receive(emptyStock("f"), "m", "2.5", 1000);
  assert.equal(f.value, 2500);
  const before = receive(emptyStock("l"), "m", 6, 10).stock;
  const after = issue(before, "m", 2).stock;
  assert.deepEqual(lowStockCrossing(before, after, 4), { itemId: "l", locationId: null, onHand: 4, reorderPoint: 4 });
  assert.equal(lowStockCrossing(after, issue(after, "m", 1).stock, 4), null); // already below: no repeat
  assert.equal(lowStockCrossing(before, after, null), null);
});

test("purchase order receiving", () => {
  const lines = [{ id: "a", qty: 10, qtyReceived: 0 }, { id: "b", qty: 2, qtyReceived: 0 }];
  const r1 = receivePo(lines, { a: 4 });
  assert.equal(r1.status, "partially_received");
  const r2 = receivePo(r1.lines, { a: 6, b: 2 });
  assert.equal(r2.status, "received");
  assert.throws(() => receivePo(r2.lines, { a: 1 }), /more than ordered/);
  assert.throws(() => receivePo(lines, { z: 1 }), /Unknown/);
});

// ---------------------------------------------------------------- workflow

test("status machines", () => {
  assert.equal(transition(INVOICE, "draft", "issue"), "issued");
  assert.throws(() => transition(INVOICE, "paid", "void"), TransitionError);
  assert.throws(() => transition(INVOICE, "partially_paid", "void"), /Can't void when partially paid/);
  assert.deepEqual(allowedActions(INVOICE, "draft").sort(), ["issue", "void"]);
  assert.equal(invoiceStatusFor(1000, 0, "issued"), "paid");
  assert.equal(invoiceStatusFor(1000, 400, "issued"), "partially_paid");
  assert.equal(invoiceStatusFor(1000, 1000, "paid"), "issued");
  assert.equal(invoiceStatusFor(1000, 0, "draft"), "draft");
  assert.ok(isOverdue("issued", "2026-11-19", "2026-11-20"));
  assert.ok(!isOverdue("paid", "2026-11-19", "2026-11-20"));
  assert.equal(transition(EXPENSE, transition(EXPENSE, "draft", "submit"), "approve"), "approved");
  assert.ok(!canApprove("u1", "u1", 2));
  assert.ok(canApprove("u1", "u1", 1));
});

// ---------------------------------------------------------------- schedule

test("recurring schedules keep month-end and catch up", () => {
  const s = { interval: "month" as const, intervalCount: 1, startDate: "2026-01-31" };
  assert.deepEqual([0, 1, 2, 3].map((n) => occurrence(s, n)), ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
  assert.deepEqual(dueOccurrences(s, 1, "2026-04-01"), ["2026-02-28", "2026-03-31"]);
  assert.deepEqual(dueOccurrences({ ...s, endDate: "2026-03-01" }, 0, "2026-12-31"), ["2026-01-31", "2026-02-28"]);
  assert.equal(nextOccurrence({ ...s, endDate: "2026-03-01" }, 2), null);
  assert.equal(occurrence({ interval: "week", intervalCount: 2, startDate: "2026-11-02" }, 3), "2026-12-14");
  assert.equal(occurrence({ interval: "quarter", intervalCount: 1, startDate: "2026-11-30" }, 1), "2027-02-28");
  assert.equal(dueOccurrences({ interval: "week", intervalCount: 1, startDate: "2020-01-01" }, 0, "2026-01-01", 5).length, 5);
});

test("reminders: one at a time, idempotent", () => {
  const offs = [-3, 7, 14];
  assert.deepEqual(reminderToSend("2026-11-20", offs, [], "2026-11-16"), { send: null, skip: [] });
  assert.deepEqual(reminderToSend("2026-11-20", offs, [], "2026-11-17"), { send: -3, skip: [] });
  assert.deepEqual(reminderToSend("2026-11-20", offs, [-3], "2026-11-17"), { send: null, skip: [] });
  assert.deepEqual(reminderToSend("2026-11-20", offs, [], "2026-12-10"), { send: 14, skip: [-3, 7] });
  assert.deepEqual(reminderToSend("2026-11-20", offs, [], "2026-11-19", "2026-11-19"), { send: null, skip: [] });
});

test("numbering and terms", () => {
  const a = claimNumber({ prefix: "INV-", next: 42, padding: 4 });
  assert.equal(a.number, "INV-0042");
  assert.equal(claimNumber(a.rule).number, "INV-0043");
  assert.equal(dueDateFor("2026-11-20", { days: 30 }), "2026-12-20");
  assert.equal(dueDateFor("2026-11-20", { endOfMonthPlus: 1 }), "2026-12-31");
  assert.equal(dueDateFor("2026-01-15", { endOfMonthPlus: 0 }), "2026-01-31");
});

// ---------------------------------------------------------------- people

const PTO: TimeOffPolicy = { id: "pto", name: "Vacation", daysPerYear: 15, carryOverMax: 5 };

test("time off accrual, balance, requests", () => {
  assert.equal(accruedDays(PTO, 2026, "2020-01-01", "2026-12-31"), 15);
  assert.equal(accruedDays(PTO, 2026, "2020-01-01", "2026-06-30"), 7.5);
  assert.equal(accruedDays(PTO, 2026, "2020-01-01", "2026-06-29"), 6.25);
  assert.equal(accruedDays(PTO, 2026, "2026-03-10", "2026-12-31"), 12.5); // Mar..Dec
  assert.equal(accruedDays(PTO, 2026, "2026-03-20", "2026-12-31"), 11.25); // Apr..Dec
  assert.equal(accruedDays(PTO, 2026, "2020-01-01", "2026-12-31", "2026-02-20"), 2.5); // Jan + leaver Feb
  assert.equal(accruedDays(PTO, 2026, "2027-01-01", "2026-12-31"), 0);
  const b = balance(PTO, 8, 10, 2, 1);
  assert.deepEqual(b, { carriedOver: 5, accrued: 10, used: 2, pending: 1, available: 12 });
  assert.equal(requestedDays({ startDate: "2026-11-20", endDate: "2026-11-24" }), 3); // Fri, Mon, Tue
  assert.equal(requestedDays({ startDate: "2026-11-20", endDate: "2026-11-24", halfDayStart: true }), 2.5);
  const errs = validateTimeOff({ startDate: "2026-11-23", endDate: "2026-11-27" }, PTO, 3, [{ id: "x", startDate: "2026-11-27", endDate: "2026-11-30", status: "approved" }]);
  assert.equal(errs.length, 2);
  assert.deepEqual(validateTimeOff({ startDate: "2026-11-21", endDate: "2026-11-22" }, PTO, 3, []), ["Those dates have no working days"]);
  assert.deepEqual(validateTimeOff({ startDate: "2026-11-23", endDate: "2026-11-23" }, PTO, 3, [{ id: "x", startDate: "2026-11-23", endDate: "2026-11-23", status: "rejected" }]), []);
});

test("timesheets and billable lines", () => {
  const entries = [
    { id: "1", date: "2026-11-16", hours: 8, billable: true, partyId: "acme", description: "Build" },
    { id: "2", date: "2026-11-17", hours: 7.5, billable: true, partyId: "acme", description: "Build" },
    { id: "3", date: "2026-11-17", hours: 1, billable: false },
  ];
  assert.deepEqual(validateTimesheet("2026-11-16", entries), []);
  assert.ok(validateTimesheet("2026-11-17", entries).some((e) => /first day/.test(e)));
  assert.ok(validateTimesheet("2026-11-16", [{ id: "x", date: "2026-11-16", hours: 25, billable: false }]).some((e) => /24/.test(e)));
  assert.ok(validateTimesheet("2026-11-16", [{ id: "x", date: "2026-11-16", hours: 1, billable: true }]).some((e) => /customer/.test(e)));
  const lines = billableLines(entries.map((e) => ({ ...e, personName: "Ana" })), () => 12000);
  assert.deepEqual(lines, [{ partyId: "acme", description: "Build", quantity: 15.5, unitPrice: 12000, entryIds: ["1", "2"] }]);
});

test("payroll drafts", () => {
  const sal = draftPayslip({ payType: "salary", payRate: 6000000, deductions: [{ label: "Income tax", bps: 2000 }, { label: "Benefits", fixed: 5000 }], employerCosts: [{ label: "Pension", bps: 500 }] }, "monthly", 0);
  assert.deepEqual([sal.gross, sal.net], [500000, 500000 - 100000 - 5000]);
  assert.equal(sal.employerCosts[0]!.amount, 25000);
  const pro = draftPayslip({ payType: "salary", payRate: 6000000 }, "monthly", 0, { start: "2026-11-01", end: "2026-11-30", employedFrom: "2026-11-16" });
  assert.equal(pro.gross, 250000);
  const hr = draftPayslip({ payType: "hourly", payRate: 2550 }, "biweekly", 75.5);
  assert.deepEqual([hr.gross, hr.hours], [192525, 75.5]);
  assert.throws(() => finalizePayslip({ ...hr, deductions: [{ label: "x", amount: 200000 }] }));
  assert.deepEqual(payrollTotals([sal, hr]), { gross: 692525, deductions: 105000, employerCosts: 25000, net: 587525, cost: 717525 });
});

// ---------------------------------------------------------------- anomalies + coa

test("anomaly detectors", () => {
  const d = duplicateBills([
    { id: "a", partyId: "s", date: "2026-11-01", total: 5000 },
    { id: "b", partyId: "s", date: "2026-11-05", total: 5000 },
    { id: "c", partyId: "t", date: "2026-11-05", total: 5000 },
    { id: "e", partyId: "s", date: "2026-10-01", total: 100, reference: "R1" },
    { id: "f", partyId: "s", date: "2026-11-15", total: 900, reference: "R1" },
  ]);
  const got = d.map((x) => `${[...x.recordIds].sort().join()}:${x.severity}`).sort();
  assert.deepEqual(got, ["a,b:medium", "e,f:high"]);
  assert.equal(d.length, 2);
  const hist = [1000, 1100, 950, 1050, 1000].map((t, i) => ({ id: `h${i}`, partyId: "s", date: "2026-01-01", total: t }));
  const u = unusualAmounts(hist, [{ id: "big", partyId: "s", date: "2026-11-01", total: 5000 }, { id: "ok", partyId: "s", date: "2026-11-01", total: 1100 }]);
  assert.deepEqual(u.map((x) => x.recordIds[0]), ["big"]);
  const m = missingRecurring([{ id: "1", partyId: "rent", date: "2026-08-01", total: 1 }, { id: "2", partyId: "rent", date: "2026-09-01", total: 1 }, { id: "3", partyId: "rent", date: "2026-10-01", total: 1 }], "2026-11-20");
  assert.equal(m.length, 1);
  assert.equal(missingRecurring([], "2026-11-05").length, 0);
});

test("country packs and system accounts", () => {
  assert.equal(countryPack("ca").currency, "CAD");
  assert.equal(countryPack("ZZ").country, "XX");
  assert.equal(countryPack("GB").fiscalYearStartMonth, 4);
  assert.equal(canArchiveAccount("1100").ok, false);
  assert.equal(canArchiveAccount("6400").ok, true);
});

test("checker regressions (independent review 2026-11-20)", async () => {
  const { postBankLine } = await import("../posting.ts");
  const { taxSummary } = await import("../reports.ts");
  // 1 OFX decimal comma
  const ofx = "<OFX><STMTTRN><DTPOSTED>20261114<TRNAMT>-12,50<FITID>X</STMTTRN></OFX>";
  assert.equal(importOfx(ofx, "EUR").lines[0]!.amount, -1250);
  // 2 two-digit years are not YYYY-MM-DD
  assert.equal(guessDateFormat(["05/11/26", "28/02/26"]), "DD/MM/YYYY");
  assert.equal(parseDate("05/11/26", "DD/MM/YYYY"), "2026-11-05");
  assert.equal(parseDate("2026/11/05", "YYYY-MM-DD"), "2026-11-05");
  // 3 unicode minus
  assert.equal(parseAmount("−12.00", "USD"), -1200);
  // 4 separators by currency exponent
  assert.equal(parseAmount("12,345", "KWD"), 12345);
  assert.equal(parseAmount("1.234.567", "EUR"), 123456700);
  assert.equal(parseAmount("1,234", "USD"), 123400);
  assert.equal(parseAmount("1,234", "JPY"), 1234);
  // 5 INV-1 is not mentioned by "INV-12"
  const s = suggestMatches({ id: "l", date: "2026-11-01", description: "Payment INV-12", amount: 100 }, [{ id: "a", type: "invoice", amount: 100, date: "2026-11-01", number: "INV-1" }]);
  assert.ok(!s[0]!.reasons.some((r) => r.startsWith("Mentions")));
  // 6 supplier refund keeps purchase side
  const rates = new Map([["t", { id: "t", name: "T", components: [{ id: "t", name: "T", ratePercent: 15, accountId: "tax" }] }]]);
  const e = postBankLine({ id: "r", date: "2026-11-01", bankAccountId: "bank", amount: 1150, splits: [{ accountId: "6500", amount: 1150, taxRateId: "t", taxSide: "purchase" }], taxRates: rates });
  const t = taxSummary(e.lines.map((l) => ({ entryId: "1", date: e.date, ...l, taxRateId: l.taxRateId ?? null, taxComponentId: l.taxComponentId ?? null })), "2026-01-01", "2026-12-31");
  assert.deepEqual([t[0]!.collected, t[0]!.paid, t[0]!.purchasesBase], [0, -150, -1000]);
  // 7 negative stock backlog costed on receipt
  let st = receive(emptyStock("n"), "m", 5, 100).stock;
  st = issue(st, "m", 8, true).stock;
  const r = receive(st, "m", 10, 100);
  assert.equal(r.cogsCorrection, 300);
  assert.equal(averageCost(r.stock), 100);
  assert.equal(r.stock.value, 700);
  // 8 never send an older reminder after a newer one
  assert.deepEqual(reminderToSend("2026-11-10", [-3, 7, 14], [14], "2026-11-30"), { send: null, skip: [] });
  // 9 float hours
  assert.deepEqual(validateTimesheet("2026-11-16", [{ id: "x", date: "2026-11-16", hours: 1.15, billable: false }, { id: "y", date: "2026-11-17", hours: 0.29, billable: false }]), []);
});
