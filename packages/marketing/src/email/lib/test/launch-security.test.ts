/** Security fixes: core send refusals, click host. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLICK_SEGMENTS, onSitesHost, publicApiFromPageHref, sendRefusal } from "../util.ts";

const now = new Date("2026-11-30T14:25:10Z");

test("core's refusal texts map to a pause with the right reopen time", () => {
  const unv = sendRefusal("Verify your email address to send email from One.", now)!;
  assert.equal(unv.kind, "unverified");
  assert.equal(unv.retryAt.toISOString(), "2026-11-30T15:25:10.000Z");
  const ws = sendRefusal("Daily email limit reached for this workspace", now)!;
  assert.equal(ws.kind, "workspace_daily");
  assert.equal(ws.retryAt.toISOString(), "2026-12-01T00:01:00.000Z");
  const acct = sendRefusal("Daily email limit reached for new workspaces on this account", now)!;
  assert.equal(acct.kind, "account_daily");
  assert.equal(acct.retryAt.toISOString(), "2026-12-01T00:01:00.000Z");
  const busy = sendRefusal("Email is busy right now. Try again in an hour.", now)!;
  assert.equal(busy.kind, "busy");
  assert.equal(busy.retryAt.toISOString(), "2026-11-30T15:01:00.000Z");
  for (const r of [unv, ws, acct, busy]) assert.ok(r.text.length > 20);
});

test("provider errors and unknown failures are not refusals (normal failed + retry)", () => {
  assert.equal(sendRefusal("http 500", now), null);
  assert.equal(sendRefusal("Invalid `to` field", now), null);
  assert.equal(sendRefusal(undefined, now), null);
  assert.equal(sendRefusal("Workspace not found", now), null);
});

test("month and year roll-over", () => {
  assert.equal(sendRefusal("Daily email limit reached for this workspace", new Date("2026-12-31T23:59:00Z"))!.retryAt.toISOString(), "2027-01-01T00:01:00.000Z");
  assert.equal(sendRefusal("Email is busy right now.", new Date("2026-12-31T23:30:00Z"))!.retryAt.toISOString(), "2027-01-01T00:01:00.000Z");
});

test("click links go to the sites host under the s/-/ prefix; unset = app origin", () => {
  const app = publicApiFromPageHref(`https://oneapp.example.org/p/acme/marketing/${CLICK_SEGMENTS.join("/")}/tok.en`, "acme");
  assert.equal(app, "https://oneapp.example.org/api/public/acme/marketing/s/-/c/tok.en");
  assert.equal(onSitesHost(app, "onesites.example.org"), "https://onesites.example.org/api/public/acme/marketing/s/-/c/tok.en");
  assert.equal(onSitesHost(app, " OneSites.example.org "), "https://onesites.example.org/api/public/acme/marketing/s/-/c/tok.en");
  assert.equal(onSitesHost("/api/public/acme/marketing/s/-/c/t", "onesites.example.org"), "https://onesites.example.org/api/public/acme/marketing/s/-/c/t");
  assert.equal(onSitesHost(app, ""), app);
  assert.equal(onSitesHost(app, undefined), app);
});
