import { test } from "node:test";
import assert from "node:assert/strict";
import { creditNoteLabel, displayStatus, groupTimesheetLines, intervalLabel, invoiceEmail, parseAiDraft, parseTab, tabsFor } from "../logic.ts";

test("tabs and display status", () => {
  const today = "2026-11-20";
  assert.deepEqual(tabsFor({ kind: "invoice", status: "issued", dueDate: "2026-11-01" }, today), ["", "unpaid", "overdue"]);
  assert.deepEqual(tabsFor({ kind: "invoice", status: "issued", dueDate: "2026-12-01" }, today), ["", "unpaid"]);
  assert.deepEqual(tabsFor({ kind: "invoice", status: "paid", dueDate: "2026-11-01" }, today), ["", "paid"]);
  assert.deepEqual(tabsFor({ kind: "credit_note", status: "issued", dueDate: null }, today), ["credit"]);
  assert.equal(displayStatus("invoice", "partially_paid", "2026-11-19", today), "overdue");
  assert.equal(displayStatus("invoice", "paid", "2026-11-19", today), "paid");
  assert.equal(displayStatus("credit_note", "issued", "2026-11-01", today), "issued");
  assert.equal(parseTab("overdue"), "overdue");
  assert.equal(parseTab("bogus"), "");
  assert.equal(creditNoteLabel("paid"), "Used");
});

test("AI draft parsing tolerates prose and drops bad lines", () => {
  const r = parseAiDraft('Sure! {"lines":[{"description":"Logo","quantity":12,"unitPrice":"85"},{"description":"","quantity":1,"unitPrice":"5"},{"description":"Cards","quantity":500,"unitPrice":"0.40"},{"description":"Bad","quantity":-1,"unitPrice":"3"}],"notes":"Thanks"} done', "USD");
  assert.deepEqual(r.lines, [{ description: "Logo", quantity: 12, unitPrice: 8500 }, { description: "Cards", quantity: 500, unitPrice: 40 }]);
  assert.equal(r.notes, "Thanks");
  assert.deepEqual(parseAiDraft("no json here", "USD").lines, []);
  assert.deepEqual(parseAiDraft('{"lines":[{"description":"x","unitPrice":"1000"}]}', "JPY").lines, [{ description: "x", quantity: 1, unitPrice: 1000 }]);
});

test("timesheet entries group per person and rate", () => {
  const lines = groupTimesheetLines([
    { id: "a", personId: "p1", personName: "Ana", rate: 9000, hours: 2.5, day: "2026-11-03", description: "logo" },
    { id: "b", personId: "p1", personName: "Ana", rate: 9000, hours: 3, day: "2026-11-05", description: "layout" },
    { id: "c", personId: "p2", personName: "Ben", rate: 7000, hours: 1.25, day: "2026-11-04", description: "" },
  ]);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { description: "Ana: logo, layout (Nov 3 - Nov 5)", quantity: 5.5, unitPrice: 9000, timesheetEntryIds: ["a", "b"] });
  assert.deepEqual(lines[1], { description: "Ben (Nov 4)", quantity: 1.25, unitPrice: 7000, timesheetEntryIds: ["c"] });
});

test("email copy for first send and reminders", () => {
  const base = { businessName: "Northwind", customerName: "Acme", number: "INV-0001", kind: "invoice" as const, amountDue: "$10.00", total: "$10.00", dueDate: "Dec 1, 2026", viewUrl: "https://x/v", pdfUrl: "https://x/p", payable: true };
  const first = invoiceEmail(base);
  assert.equal(first.subject, "Invoice INV-0001 from Northwind");
  assert.match(first.text, /View and pay online: https:\/\/x\/v/);
  // no online pay link (payments not switched on): the email must not promise payment
  assert.match(invoiceEmail({ ...base, payable: false }).text, /View it online: https:\/\/x\/v/);
  assert.doesNotMatch(invoiceEmail({ ...base, payable: false }).text, /pay online/);
  assert.match(invoiceEmail({ ...base, reminderOffset: -3 }).subject, /^Reminder/);
  assert.match(invoiceEmail({ ...base, reminderOffset: 7 }).subject, /overdue/);
  assert.equal(intervalLabel("month", 1), "Every month");
  assert.equal(intervalLabel("week", 2), "Every 2 weeks");
});
