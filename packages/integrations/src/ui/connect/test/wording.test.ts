import { test } from "node:test";
import assert from "node:assert/strict";
import { accountName, attemptsText, disconnectHeadline, mergeGroups, moneyKinds, problemParts, problemSummary, quickUrlProblem, rateStillNeeded, reportReason, reviewTitle, syncedLine, usefulExamples } from "../wording.ts";
import { cardStatus } from "../card.ts";

test("problem list heading and counters (design B M3)", () => {
  assert.equal(problemSummary({ failedCount: 0, retryingCount: 0 }), null);
  assert.deepEqual(problemSummary({ failedCount: 0, retryingCount: 4 }), { title: "Some rows need attention", detail: "4 rows are tried again on each sync" });
  assert.deepEqual(problemSummary({ failedCount: 1, retryingCount: 0 }), { title: "One row needs attention", detail: "1 row could not be brought in" });
  assert.equal(attemptsText(1), null);
  assert.equal(attemptsText(3), "Tried 3 times");
});

test("problem messages: Currencies named in full and linkable; internal asides dropped", () => {
  const parts = problemParts("Add an exchange rate for NZD (Settings > Currencies) or enter one on the document.");
  assert.deepEqual(parts, [{ text: "Add an exchange rate for NZD (" }, { link: "currencies", text: "Operations > Settings > Currencies" }, { text: ") or enter one on the document." }]);
  const pay = problemParts("Waiting for which invoices or bills this payment pays (not sent yet)");
  assert.equal(pay.length, 1);
  assert.doesNotMatch((pay[0] as { text: string }).text, /not sent yet/);
  assert.deepEqual(problemParts("Plain message."), [{ text: "Plain message." }]);
});

test("disconnect summary opens with one plain line; reasons read as a report (design B M7, A2 n8)", () => {
  const r = { removed: 7, kept: [
    { reason: "It was in the books, so it was voided (reversed) rather than deleted.", count: 12, examples: ["Payment", "Payment", "Bill B-300"], outcome: "voided" as const },
    { reason: "Used on documents or stock in One; archive it instead.", count: 2, examples: [], outcome: "kept" as const },
    { reason: "Customers used only on them were archived.", count: 2, examples: [], outcome: "archived" as const },
  ] };
  assert.equal(disconnectHeadline(r), "Of 23 records this connection brought in: 7 removed, 12 voided, 2 archived and 2 kept.");
  assert.equal(disconnectHeadline({ removed: 0, kept: [] }), "There were no records from this connection to remove.");
  assert.equal(disconnectHeadline({ removed: 1, kept: [] }), "Of 1 record this connection brought in: 1 removed.");
  assert.match(reportReason(r.kept[0]!.reason, 12), /^They were already in your books/);
  assert.match(reportReason(r.kept[0]!.reason, 1), /^It was already in your books/);
  assert.doesNotMatch(reportReason(r.kept[1]!.reason, 2), /instead\.$/);
  assert.equal(reportReason("Something new.", 3), "Something new.");
  assert.deepEqual(usefulExamples(["Payment", "Payment", "Bill B-300", "Invoice", "Acme"]), ["Bill B-300", "Acme"]);
});

test("catalogue card: account without demo tag, 'never synced' / 'synced … ago' (design B m2, m12)", () => {
  assert.equal(accountName("Demo Company (NZ) (demo company)", true), "Demo Company (NZ)");
  assert.equal(accountName("Acme (demo company)", false), "Acme (demo company)");
  const now = Date.parse("2026-11-29T12:00:00Z");
  assert.equal(syncedLine("Acme", null, now), "Acme · never synced");
  assert.equal(syncedLine(null, null, now), "Never synced");
  assert.equal(syncedLine("Acme", "2026-11-29T11:55:00Z", now), "Acme · synced 5 minutes ago");
  const c = cardStatus({ id: "x", provider: "xero", status: "connected", statusReason: null, account: "Demo Company (NZ) (demo company)", label: "Xero", providerName: "Xero", sandbox: true, lastSyncedAt: null }, "/w/a/integrations", now);
  assert.deepEqual(c, { provider: "xero", status: "connected", detail: "Demo Company (NZ) · never synced", href: "/w/a/integrations/connections/x", sandbox: true });
});

test("currency warning names only the money records the streams bring in (A2 n7)", () => {
  assert.equal(moneyKinds([{ recordRef: "erp.customer" }, { recordRef: "erp.invoice" }]), "Invoices");
  assert.equal(moneyKinds([{ recordRef: "erp.invoice" }, { recordRef: "erp.bill" }, { recordRef: "erp.payment" }]), "Invoices, bills and payments");
  assert.equal(moneyKinds([{ recordRef: "erp.invoice", enabled: false }]), null);
});

test("review card title is the record (design B m5)", () => {
  const base = { recordName: null, recordLabel: "Account", one: null, incoming: null };
  assert.equal(reviewTitle([{ ...base, recordName: "Cost of goods sold", field: "name" }]), "Cost of goods sold");
  assert.equal(reviewTitle([{ ...base, field: "name", one: "Cost of goods sold", incoming: "Cost of Goods Sold" }, { ...base, field: "code", one: "5000", incoming: "310" }]), "Account 5000 · Cost of goods sold");
  assert.equal(reviewTitle([{ ...base, field: "code", one: "4000", incoming: "200" }]), "Account 4000");
  assert.equal(reviewTitle([{ ...base, field: "tax", one: 1, incoming: 2 }]), "Account");
});

test("add-address URL message matches the cause (design B m9)", () => {
  assert.match(quickUrlProblem("https://localhost/hook")!, /public web address/);
  assert.match(quickUrlProblem(`https://${["192", "168", "1", "4"].join(".")}/hook`)!, /public web address/);
  assert.match(quickUrlProblem("http://hooks.example.com/x")!, /must start with https/);
  assert.match(quickUrlProblem("hooks.example.com")!, /starting with https/);
  assert.match(quickUrlProblem("https://intranet/x")!, /full domain name/);
  assert.equal(quickUrlProblem("https://hooks.zapier.com/hooks/catch/1/abc"), null);
});

test("pluralReason: a group reads in plural (check B2 M7)", () => {
  assert.equal(reportReason("Named only on voided documents, so it was archived.", 9), "Named only on voided documents, so they were archived.");
  assert.equal(reportReason("Named only on voided documents, so it was archived.", 1), "Named only on voided documents, so it was archived.");
  assert.equal(reportReason("Its payment is matched to a bank line in One, so kept.", 2), "Their payment is matched to a bank line in One, so kept.");
  assert.equal(reportReason("Draft, never in the books, so it was voided.", 3), "Drafts that never reached your books, so they were voided (cancelled) instead of deleted.");
});

test("remove summary: notes that went with people count; erp's two 'Used by' groups merge (A4 n17b, B3 n12)", () => {
  assert.equal(disconnectHeadline({ removed: 7, kept: [{ reason: "x, so kept.", count: 2, outcome: "kept" }], alsoRemoved: { notes: 1, meetingsAndEmails: 0 } }),
    "Of 10 records this connection brought in: 8 removed and 2 kept.");
  const g = mergeGroups([
    { reason: "Used by documents or products in One, so it was archived instead of deleted.", count: 2, examples: ["Product: Services"], outcome: "archived" as const },
    { reason: "Used by entries or documents in One, so it was archived instead of deleted.", count: 1, examples: ["Account: 200 · Sales"], outcome: "archived" as const },
    { reason: "Named only on voided documents, so it was archived.", count: 9, examples: [], outcome: "archived" as const },
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0]!.count, 3);
  assert.deepEqual(g[0]!.examples, ["Product: Services", "Account: 200 · Sales"]);
  assert.equal(g[0]!.text, "Still used by documents, entries or products in One, so they were archived instead of deleted.");
});

test("rateStillNeeded: waiting rows -> true; synced with none waiting -> false; nothing synced -> null (check B2 n1)", () => {
  const inv = { recordRef: "erp.invoice", enabled: true, lastSuccessAt: "2026-11-29T12:00:00Z", retrying: [] as { message: string }[], failed: [] as { message: string }[] };
  assert.equal(rateStillNeeded([{ ...inv, retrying: [{ message: "Add an exchange rate for NZD in Operations > Settings > Currencies, then sync." }] }]), true);
  assert.equal(rateStillNeeded([inv]), false);
  assert.equal(rateStillNeeded([{ ...inv, lastSuccessAt: null }]), null);
  assert.equal(rateStillNeeded([{ recordRef: "crm.contact", enabled: true, lastSuccessAt: "x" }]), null);
});
