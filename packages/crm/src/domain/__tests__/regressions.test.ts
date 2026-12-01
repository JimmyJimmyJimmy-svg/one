/** Regression tests for the independent checker's findings (2026-11-20). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, validateAutomation, type Automation } from "../automation.ts";
import { CsvError, escapeCell, parseCsv } from "../csv.ts";
import { mergeRecords } from "../dedupe.ts";
import { renderTemplate } from "../messaging.ts";
import { nextSendTime } from "../sequence.ts";

const ev = { id: "e1", type: "crm.deal.created", payload: {} };
const auto = (actions: Automation["actions"]): Automation => ({ id: "a", name: "x", enabled: true, trigger: { event: "crm.deal.created" }, conditions: [], actions, runAs: "agent" });
const deps = { context: {}, alreadyRan: () => false, can: (_p: string, perm: string) => perm !== "crm.records.edit_all", aiOpen: () => false };

test("F1: update_field cannot set owner/stage/opt-out fields", () => {
  for (const field of ["owner_id", "deal.owner_id", "stage_id", "status", "contact.email_opt_out_at", "__proto__"]) {
    const p = evaluate(auto([{ type: "update_field", field, value: "x" }]), ev, deps);
    assert.equal(p.record?.status, "failed", field);
    assert.equal(p.actions.length, 0);
  }
  assert.ok(validateAutomation(auto([{ type: "update_field", field: "owner_id" }])).some((e) => e.includes("cannot be set")));
  assert.equal(evaluate(auto([{ type: "update_field", field: "custom.tier", value: "gold" }]), ev, deps).record?.status, "succeeded");
});

test("F2: inherited property names are not action types", () => {
  for (const type of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    const a = auto([{ type } as unknown as Automation["actions"][number]]);
    assert.equal(evaluate(a, ev, { ...deps, can: () => true }).record?.status, "failed", type);
    assert.doesNotThrow(() => validateAutomation(a));
    assert.ok(validateAutomation(a).some((e) => e.includes("unknown type")));
  }
});

test("F3/F4: delimiter sniff ignores quoted commas; unclosed quote throws", () => {
  assert.deepEqual(parseCsv('"Name, Inc";"Email, primary";x\n1;2;3'), [["Name, Inc", "Email, primary", "x"], ["1", "2", "3"]]);
  assert.throws(() => parseCsv('a,"b\nc,d\ne,f'), CsvError);
});

test("F5: custom field named id survives; arrays union", () => {
  const { merged } = mergeRecords(
    { id: "1", tags: ["vip"], custom: { id: "EXT-1", deletedAt: null as string | null, list: ["a"] } },
    { id: "2", tags: ["q4", "vip"], custom: { id: "EXT-2", deletedAt: "x", list: ["b"] } },
  );
  assert.deepEqual(merged.custom, { id: "EXT-1", deletedAt: "x", list: ["a", "b"] });
  assert.deepEqual(merged.tags, ["vip", "q4"]);
});

test("F6: unsafe URL schemes dropped in html; header newlines collapsed", () => {
  const data = { contact: { website: " javascript:alert(1)", site2: "https://acme.example", name: "x\r\nBcc: v@x.example" } };
  const r = renderTemplate('<a href="{{contact.website}}">a</a><a href="{{contact.site2}}">b</a>', data, { html: true });
  assert.equal(r.text, '<a href="">a</a><a href="https://acme.example">b</a>');
  assert.deepEqual(r.missing, ["contact.website"]);
  assert.equal(renderTemplate("Re: {{contact.name}}", data, { singleLine: true }).text, "Re: x Bcc: v@x.example");
});

test("F7: skipped calendar day does not throw", () => {
  // Pacific/Apia skipped Friday 2011-12-30; window only on Fridays.
  const at = nextSendTime(new Date("2011-12-29T12:00:00Z"), { days: [5], start: "09:00", end: "17:00", tz: "Pacific/Apia" }, "Pacific/Apia");
  assert.ok(at > new Date("2011-12-29T12:00:00Z"));
});

test("F9: phone numbers export unprefixed; formulas still guarded", () => {
  assert.equal(escapeCell("+14165550100"), "+14165550100");
  assert.equal(escapeCell("-12.5"), "-12.5");
  assert.equal(escapeCell("+1 (416) 555-0100"), "+1 (416) 555-0100");
  assert.equal(escapeCell("-2+3+cmd|' /C calc'!A0"), `'-2+3+cmd|' /C calc'!A0`);
  assert.equal(escapeCell("+SUM(A1)"), "'+SUM(A1)");
});
