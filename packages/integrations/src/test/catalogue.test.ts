import { test } from "node:test";
import assert from "node:assert/strict";
import { CATALOGUE } from "../catalogue.ts";

/**
 * Provider logos stay off until the maintainer approves each provider under its brand rules.
 * Approving one: add its id here together with the logo path.
 */
const LOGO_APPROVED = new Set<string>([]);

test("no provider logo is shown without owner approval", () => {
  for (const e of CATALOGUE) {
    if (e.logo !== undefined) assert.ok(LOGO_APPROVED.has(e.id), `${e.id} has a logo but no recorded approval`);
  }
});

test("card lists read in sentence case; acronyms keep their capitals", async () => {
  const { sentence } = await import("../ui/format.ts");
  assert.equal(sentence(["Customers", "Invoices", "Payments"]), "Customers, invoices, payments");
  assert.equal(sentence(["Contacts", "HST rates"]), "Contacts, HST rates");
  assert.equal(sentence([]), "");
});

test("stream badge: never ran -> waiting; rows with problems -> needs attention; else the status", async () => {
  const { streamBadge } = await import("../ui/format.ts");
  assert.equal(streamBadge({ status: "idle", lastSuccessAt: null, failed: [] }).label, "Waiting for first sync");
  assert.equal(streamBadge({ status: "idle", lastSuccessAt: "2026-11-29T00:00:00Z", failed: [], retrying: [{}] }).label, "Some rows need attention");
  assert.equal(streamBadge({ status: "idle", lastSuccessAt: "2026-11-29T00:00:00Z", failed: [] }).label, "Up to date");
  assert.equal(streamBadge({ status: "running", lastSuccessAt: null, failed: [] }).label, "Syncing");
});

test("webhooks and Zapier/Make cards are live (Developers page), never 'coming soon'", () => {
  for (const id of ["webhooks", "zapier"]) {
    const e = CATALOGUE.find((x) => x.id === id)!;
    assert.equal(e.availability, "available");
    assert.equal(e.auth, "webhook_secret");
  }
});
