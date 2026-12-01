import { test } from "node:test";
import assert from "node:assert/strict";
import { cronMatches, lastSlot } from "../src/cron.ts";
import { hasPermission } from "../src/perm.ts";

test("permission matching", () => {
  assert.ok(hasPermission(["*"], "crm.deal.edit"));
  assert.ok(hasPermission(["crm.*"], "crm.deal.edit"));
  assert.ok(hasPermission(["crm.deal.*"], "crm.deal.edit"));
  assert.ok(hasPermission(["crm.deal.edit"], "crm.deal.edit"));
  assert.ok(!hasPermission(["crm.deal.view"], "crm.deal.edit"));
  assert.ok(!hasPermission(["erp.*"], "crm.deal.edit"));
  assert.ok(!hasPermission([], "core.members.view"));
});

test("cron matching", () => {
  const d = new Date(Date.UTC(2026, 10, 20, 9, 30)); // Fri 20 Nov 2026 09:30 UTC
  assert.ok(cronMatches("* * * * *", d));
  assert.ok(cronMatches("30 9 * * *", d));
  assert.ok(cronMatches("*/15 * * * *", d));
  assert.ok(!cronMatches("*/7 * * * *", d));
  assert.ok(cronMatches("0-45/30 9 20 11 5", d));
  assert.ok(!cronMatches("30 9 * * 1", d));
  assert.ok(cronMatches("0,30 * * * *", d));
  assert.equal(lastSlot("0 * * * *", d)!.toISOString(), "2026-11-20T09:00:00.000Z");
  assert.equal(lastSlot("0 0 * * 1", d)!.toISOString(), "2026-11-16T00:00:00.000Z");
  assert.equal(lastSlot("bad", d), null);
});

import { safeNext } from "../src/safe.ts";
import { tokensFor } from "../src/tokens.ts";

test("cron: standard semantics", () => {
  const sun = new Date(Date.UTC(2026, 10, 22, 8, 0)); // Sunday 22 Nov 2026
  assert.ok(cronMatches("0 8 * * 7", sun), "7 = Sunday");
  assert.ok(cronMatches("0 8 * * sun", sun), "names");
  assert.ok(cronMatches("0 8 1 * sun", sun), "dom OR dow when both restricted");
  assert.ok(!cronMatches("0 8 1 * mon", sun));
  assert.ok(cronMatches("0 8 * nov *", sun));
  assert.equal(lastSlot("61 * * * *", sun), null, "out of range = invalid");
});

test("safeNext blocks open redirects", () => {
  for (const bad of ["//evil.com", "/\\evil.com", "/\\\\evil.com", "https://evil.com", "javascript:alert(1)", "/ok\nx", "", null])
    assert.equal(safeNext(bad as string), "/", String(bad));
  assert.equal(safeNext("/w/acme/crm?x=1#y"), "/w/acme/crm?x=1#y");
  assert.equal(safeNext("/invite/abc"), "/invite/abc");
});

test("tokens: scope, workspace, module, expiry, tamper", () => {
  const a = tokensFor("ws-a", "crm", "k");
  const t = a.sign({ c: "123" }, { scope: "unsubscribe", expiresInSeconds: 60 });
  assert.deepEqual(a.verify(t, "unsubscribe"), { c: "123" });
  assert.equal(a.verify(t, "sign"), null);
  assert.equal(tokensFor("ws-b", "crm", "k").verify(t, "unsubscribe"), null);
  assert.equal(tokensFor("ws-a", "erp", "k").verify(t, "unsubscribe"), null);
  assert.equal(a.verify(t.slice(0, -2) + "xx", "unsubscribe"), null);
  assert.equal(a.verify(a.sign({}, { scope: "s", expiresInSeconds: -1 }), "s"), null);
});

import { isBlockedAddress } from "../src/ipguard.ts";

test("SSRF guard blocks private, mapped and NAT64 addresses", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "198.18.0.1", "0.0.0.0",
    "::1", "::", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "fd00::1", "fe80::1", "not-an-ip"])
    assert.ok(isBlockedAddress(ip), ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.ok(!isBlockedAddress(ip), ip);
});

test("tokens: only the canonical signature string verifies (no spare-bit variants)", () => {
  const tk = tokensFor("ws-a", "crm", "k");
  const t = tk.sign({ id: 1 }, { scope: "unsubscribe", expiresInSeconds: 60 });
  assert.deepEqual(tk.verify(t, "unsubscribe"), { id: 1 });
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = t.at(-1)!;
  const idx = A.indexOf(last);
  let variants = 0;
  for (let k = 0; k < 4; k++) {
    const c = A[(idx & ~3) | k]!;
    if (c === last) continue;
    variants++;
    assert.equal(tk.verify(t.slice(0, -1) + c, "unsubscribe"), null);
  }
  assert.equal(variants, 3);
});

test("system agent keeps every read key when an admin removes view_all from the admin role", async () => {
  const { systemPermissions, isReadKey } = await import("../src/perm.ts");
  const all = ["crm.records.view", "crm.records.view_all", "crm.records.edit_all", "crm.inbox.view_all", "erp.invoice.view", "marketing.email.send", "core.audit.view"];
  const adminEdited = ["crm.records.view", "crm.records.edit_all", "marketing.email.send"]; // view_all removed
  const sys = systemPermissions(adminEdited, all);
  for (const k of all.filter(isReadKey)) assert.ok(hasPermission(sys, k), `system keeps ${k}`);
  assert.ok(!hasPermission(sys, "crm.records.delete"), "writes still follow the role");
  assert.ok(hasPermission(sys, "crm.records.edit_all"));
  assert.deepEqual(systemPermissions(["*"], all), ["*"], "no duplicates when role already grants all");
  assert.ok(!isReadKey("marketing.email.send") && !isReadKey("crm.records.edit_all") && !isReadKey("crm.viewer.x"));
});

test("AI test share: tests stop at their share, people keep the rest", async () => {
  const { aiTestShare, aiTestLeft } = await import("../src/ai-share.ts");
  assert.equal(aiTestShare(300_000, undefined), 150_000);
  assert.equal(aiTestShare(300_000, "50000"), 50_000);
  assert.equal(aiTestShare(300_000, "900000"), 300_000);
  assert.equal(aiTestShare(300_000, "junk"), 150_000);
  assert.equal(aiTestLeft(300_000, 0, 150_000, 0), 150_000);
  assert.equal(aiTestLeft(300_000, 140_000, 150_000, 100_000), 50_000);
  assert.equal(aiTestLeft(300_000, 150_000, 150_000, 149_000), 0); // < one call left in the share
  assert.equal(aiTestLeft(300_000, 299_000, 150_000, 10_000), 0); // day used up by people
  assert.equal(aiTestLeft(300_000, 150_000, 150_000, 150_000), 0);
});
