import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { APP_NAMES, appName, connectionHeadline, optionShown, placeLabel, rowLabel } from "../names.ts";

test("app names equal each module's manifest name (design B M5)", () => {
  for (const [id, name] of Object.entries(APP_NAMES)) {
    const src = readFileSync(fileURLToPath(new URL(`../../../${id}/src/index.tsx`, import.meta.url)), "utf8");
    assert.match(src, new RegExp(`\\n  name: "${name}",`), `${id} manifest name`);
  }
  assert.equal(appName("crm.contact"), "CRM");
  assert.equal(placeLabel("crm.contact", "Contacts"), "CRM > People");
  assert.equal(placeLabel("erp.invoice", "Invoices"), "Operations > Invoices");
});

const st = (o: Partial<{ enabled: boolean; status: string; lastSuccessAt: string | null; lastError: string | null; failedCount: number; retryingCount: number; hiddenForMe: boolean }> = {}) =>
  ({ enabled: true, status: "idle", lastSuccessAt: "2026-11-29T10:00:00Z", lastError: null, failedCount: 0, retryingCount: 0, ...o });

test("headline never says up to date while nothing ran or rows wait (design B M2)", () => {
  const h = (streams: ReturnType<typeof st>[], extra: Partial<{ status: string; paused: boolean; openConflicts: number }> = {}) =>
    connectionHeadline({ status: "connected", paused: false, openConflicts: 0, streams, ...extra }).text;
  assert.equal(h([st({ lastSuccessAt: null }), st({ lastSuccessAt: null })]), "First import starts in a few minutes");
  assert.equal(h([st({ lastSuccessAt: null, status: "running" }), st({ lastSuccessAt: null })]), "Importing for the first time…");
  assert.equal(h([st(), st({ retryingCount: 4 }), st({ retryingCount: 5 })]), "9 rows need attention");
  assert.equal(h([st(), st({ failedCount: 1 })]), "1 row needs attention");
  assert.equal(h([st()], { openConflicts: 3 }), "3 differences to review");
  assert.equal(h([st(), st({ status: "needs_attention", lastError: "x" })]), "1 list stopped with a problem");
  assert.equal(h([st()], { paused: true }), "Paused");
  assert.equal(h([st(), st({ hiddenForMe: true, lastSuccessAt: null })]), "Up to date for the lists you can see"); // check B2 n3
  assert.equal(h([st()]), "Up to date");
});

test("row labels name the record (design B M3, M7)", () => {
  assert.equal(rowLabel("Invoice", { number: "INV-0012", counterparty_name: "Ridgeway University", currency: "NZD", total_cents: 125000 }), "Invoice INV-0012 · Ridgeway University · NZD 1,250.00");
  assert.equal(rowLabel("Payment", { date: "2026-11-01", amount_cents: 50000, currency: "NZD" }), "Payment · NZD 500.00 · 2026-11-01");
  assert.equal(rowLabel("Bill", {}), "Bill");
});

test("paid_into shows only when invoices are marked paid (erp 12:11Z: no showWhen in the contract)", () => {
  assert.equal(optionShown("paid_into", { paid_documents: "mark_paid" }), true);
  assert.equal(optionShown("paid_into", { paid_documents: "payments" }), false);
  assert.equal(optionShown("paid_into", {}), true, "not chosen yet: shown");
  assert.equal(optionShown("amounts_include_tax", { paid_documents: "payments" }), true);
});

test("meetings and emails are placed where people find them (B3 n13)", async () => {
  const { placeLabel } = await import("../names.ts");
  assert.equal(placeLabel("crm.activity", "Meetings and emails"), "CRM > People (each person's History)");
  assert.equal(placeLabel("crm.contact", "Contacts"), "CRM > People");
});

test("History items: picker name, never 'admin-only', no conflict choice (B4 n18, n22, n23)", async () => {
  const { pickerName, downloadable, editedInOne } = await import("../names.ts");
  assert.equal(pickerName("crm.activity", "Meetings and emails"), "People's History (meetings and emails)");
  assert.equal(pickerName("crm.contact", "Contacts"), "People");
  assert.equal(downloadable("crm.activity"), false);
  assert.equal(downloadable("crm.contact"), true);
  assert.equal(editedInOne("crm.activity"), false);
  assert.equal(editedInOne("crm.contact"), true);
  assert.equal(editedInOne(null), false);
});

test("run log counts rows tried again once, as waiting (B4 n19)", async () => {
  const { countsText } = await import("../ui/connect/wording.ts");
  assert.equal(countsText({ created: 1, errors: 4, waiting: 4 }), "1 new, 4 waiting");
  assert.equal(countsText({ created: 1, errors: 5, waiting: 4 }), "1 new, 1 problem, 4 waiting");
  assert.equal(countsText({ waiting: 2 }), "2 waiting");
  assert.equal(countsText({}), "No changes");
});
