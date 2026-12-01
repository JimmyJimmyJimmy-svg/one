/**
 * Security: every agent tool that writes or sends must be destructive, so the agent loop
 * stops for a person's approval (a run can start from untrusted text). A test enforces it, not only the docs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { opTool } from "../area.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Read-only tools: the only erp tools allowed to run without approval. Adding one here needs a reason. */
const READ_ONLY = new Set(["erp.list_overdue_invoices", "erp.who_is_off", "erp.list_bills_due", "erp.get_profit_and_loss", "erp.get_balance_sheet", "erp.check_stock"]);

test("opTool always needs approval, whatever the op's UI flag", () => {
  const t = opTool("x.save", { permission: null, description: "d", destructive: false, run: async () => ({}) }, {}, async () => ({}));
  assert.equal(t.destructive, true);
});

/*
 * Every `destructive:` in erp source that is not the literal `true` fails the gate unless it is the literal `false`
 * inside a tool whose id (a plain string literal) is on READ_ONLY. Computed flags, spread tool objects and template ids
 * fail rather than slip past. (opTool in server/area.ts builds ids from op names and is pinned to true by the first test.) (A runtime check over the module's tools list is not possible here: the area files are
 * TSX, which node's type stripping cannot load.)
 */
const EXEMPT = [{ file: "server/http.ts", text: "destructive: op.destructive ?? false" }]; // op listing for API docs, not a tool

test("every erp tool runs only with approval unless it is on the read-only list", () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) { if (n !== "test" && n !== "__tests__" && n !== "node_modules") walk(p); }
      else if (/\.tsx?$/.test(n)) files.push(p);
    }
  };
  walk(SRC);
  const seen = new Set<string>();
  for (const f of files) {
    const rel = f.slice(SRC.length + 1);
    const s = readFileSync(f, "utf8");
    if (rel !== "server/area.ts") assert.ok(!/id:\s*`erp\./.test(s), `${rel}: tool id built from a template; use a string literal`);
    assert.ok(!/["']destructive["']\s*:|[{,]\s*destructive\s*[,}]/.test(s), `${rel}: quoted or shorthand destructive key; write destructive: true|false`);
    for (const m of s.matchAll(/destructive\s*:\s*([^,\n}]+)/g)) {
      const value = m[1]!.trim();
      if (value === "true") continue;
      const line = s.slice(s.lastIndexOf("\n", m.index!) + 1, s.indexOf("\n", m.index!)).trim();
      if (line.startsWith("*") || line.startsWith("//")) continue; // comment
      if (EXEMPT.some((e) => rel === e.file && line.includes(e.text))) continue;
      assert.equal(value, "false", `${rel}: "${line}" is not a literal true/false`);
      const before = s.slice(Math.max(0, m.index! - 2000), m.index!);
      const ids = [...before.matchAll(/\bid:\s*([^,\n}]+)/g)];
      const id = ids.at(-1)?.[1]!.trim().match(/^"(erp\.[a-z0-9_]+)"$/)?.[1];
      assert.ok(id && READ_ONLY.has(id), `${rel}: "${line}" belongs to ${id ?? "an unnamed tool"}, which is not on the read-only list`);
      seen.add(id);
    }
  }
  assert.deepEqual([...seen].sort(), [...READ_ONLY].sort(), "READ_ONLY must list exactly the read-only tools (remove stale ids)");
});
