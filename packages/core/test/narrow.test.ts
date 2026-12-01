import { test } from "node:test";
import assert from "node:assert/strict";
import { narrowToModules, hasPermission } from "../src/perm.ts";

const all = ["core.members.view", "core.files.upload", "crm.records.view", "crm.deals.edit", "erp.invoice.view", "messaging.channel.manage"];

test("null allowed keeps the role as is", () => {
  assert.deepEqual(narrowToModules(["*"], all, null), ["*"]);
});
test("wildcard role is expanded and limited to allowed apps + core", () => {
  const p = narrowToModules(["*"], all, ["crm"]);
  assert.ok(hasPermission(p, "crm.deals.edit"));
  assert.ok(hasPermission(p, "core.files.upload"));
  assert.ok(!hasPermission(p, "erp.invoice.view"));
  assert.ok(!hasPermission(p, "messaging.channel.manage"));
});
test("module wildcard of a disallowed app gives nothing", () => {
  assert.deepEqual(narrowToModules(["erp.*", "core.members.view"], all, ["crm"]), ["core.members.view"]);
});
test("never adds keys the role lacks", () => {
  assert.deepEqual(narrowToModules(["crm.records.view"], all, ["crm", "erp"]), ["crm.records.view"]);
});
test("empty allowed list keeps only core keys", () => {
  assert.deepEqual(narrowToModules(["*"], all, []), ["core.members.view", "core.files.upload"]);
});
