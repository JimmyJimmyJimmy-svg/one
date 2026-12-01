// every CRM agent tool that writes or sends must need a person's approval (destructive: true).
// Read-only tools are listed here by id; a new tool is a write tool until someone adds it to READ_ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SEND_LIMITS } from "../messaging.ts";

const READ_ONLY = new Set(["crm.search_contacts"]);
const src = readFileSync(new URL("../../index.tsx", import.meta.url), "utf8");
const tools = [...src.matchAll(/tool\(\{ id: "([^"]+)"[\s\S]*?destructive: (true|false)/g)].map((m) => ({ id: m[1]!, destructive: m[2] === "true" }));

test("every CRM agent tool that writes or sends asks for approval", () => {
  assert.ok(tools.length >= 8, `found ${tools.length} tools`);
  for (const t of tools) assert.equal(t.destructive, !READ_ONLY.has(t.id), `${t.id} destructive=${t.destructive}`);
});

test("per-person daily send caps are set", () => {
  assert.ok(SEND_LIMITS.messagesPerDay > 0 && SEND_LIMITS.messagesPerDay <= 1000);
  assert.ok(SEND_LIMITS.agreementsPerDay > 0 && SEND_LIMITS.agreementsPerDay <= 100);
});
