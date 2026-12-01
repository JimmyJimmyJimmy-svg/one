import { test } from "node:test";
import assert from "node:assert/strict";
import { toolLabel, dmKey, extractUrls, isEmoji, parseAgentStep, parseMentions, parsePageMeta, parseSearchQuery, pickId, plainText, slugify, toTsQuery, channelNameError } from "../src/lib/text.ts";
import { agentLoop, summarize, claimsAction, lastRequest, LATEST_MARK, systemPrompt, honestReply, isReadTool, looksLikeActionRequest, NOTHING_DONE, type LoopTool } from "../src/lib/agentloop.ts";
import { DEFAULT_FEEDS, FEEDS, feedSubscriptionId } from "../src/lib/feeds.ts";

const A = "0b6f1d1e-1111-4a4a-8a8a-000000000001";
const B = "0b6f1d1e-1111-4a4a-8a8a-000000000002";

test("mentions: people, broadcast flags, code ignored, deduped", () => {
  const r = parseMentions(`hi <@${A}> and <@${A}> @here \`<@${B}>\` \n\`\`\`\n@channel <@${B}>\n\`\`\``);
  assert.deepEqual(r.ids, [A]);
  assert.deepEqual(r.flags, ["here"]);
  assert.deepEqual(parseMentions("email me@channel.example").flags, []);
  assert.deepEqual(parseMentions("@everyone look").flags, ["channel"]);
});

test("dm key is order independent and deduped", () => {
  assert.equal(dmKey([B, A, A.toUpperCase()]), `${A},${B}`);
});

test("slugs and channel names", () => {
  assert.equal(slugify("#Launch Plan 2026!"), "launch-plan-2026");
  assert.equal(slugify("Café Ops"), "cafe-ops");
  assert.ok(channelNameError("!!!"));
  assert.ok(channelNameError("a"));
  assert.equal(channelNameError("ops"), null);
});

test("urls: outside code, trailing punctuation dropped, capped", () => {
  assert.deepEqual(extractUrls("see https://example.com/a. and `https://x.test` (https://b.org/c)"), ["https://example.com/a", "https://b.org/c"]);
  assert.equal(extractUrls("http://a.com http://b.com http://c.com http://d.com").length, 3);
});

test("plain text replaces tokens", () => {
  assert.equal(plainText(`ping <@${A}>`, (id) => (id === A ? "Ada" : undefined)), "ping @Ada");
  assert.equal(plainText(`ping <@${B}>`, () => undefined), "ping @someone");
});

test("search query parsing", () => {
  const q = parseSearchQuery('launch from:@Ada in:#Sales has:file after:2026-01-02 "exact words" on:2026-03-04');
  assert.equal(q.text, "launch exact words");
  assert.deepEqual(q.from, ["Ada"]);
  assert.deepEqual(q.in, ["sales"]);
  assert.equal(q.hasFile, true);
  assert.equal(q.after, "2026-03-04");
  assert.equal(q.before, "2026-03-05");
  assert.equal(parseSearchQuery("before:notadate x").before, null);
  assert.equal(toTsQuery("Hello, wörld! a"), "hello:* & wörld:* & a:*");
  assert.equal(toTsQuery("!!!"), null);
  assert.equal(toTsQuery("x:* | y & !z"), "x:* & y:* & z:*");
});

test("page meta: og tags, entities, relative image, title fallback", () => {
  const m = parsePageMeta(`<html><head><title>Fallback</title><meta property="og:title" content="Big &amp; Bold"><meta name="description" content='Desc'><meta property="og:image" content="/img.png"><meta property="og:site_name" content="Site"></head>`, "https://ex.com/p");
  assert.deepEqual(m, { title: "Big & Bold", description: "Desc", image: "https://ex.com/img.png", siteName: "Site" });
  assert.equal(parsePageMeta("<title> T </title>", "https://a.b").title, "T");
  assert.equal(parsePageMeta(`<meta property="og:image" content="javascript:alert(1)">`, "https://a.b").image, null);
});

test("agent step parsing", () => {
  assert.deepEqual(parseAgentStep(" Hello "), { type: "reply", text: "Hello" });
  const t = parseAgentStep('Looking it up.\n<tool name="crm.find_deal">{"q":"acme"}</tool>');
  assert.deepEqual(t, { type: "tool", tool: "crm.find_deal", input: { q: "acme" }, text: "Looking it up." });
  assert.equal(parseAgentStep('<tool name="crm.x">not json</tool>').type, "invalid");
  assert.equal(parseAgentStep('<tool name="crm.x">[1]</tool>').type, "invalid");
});

const tools: LoopTool[] = [
  { id: "crm.find_deal", description: "find", destructive: false, inputSchema: {} },
  { id: "crm.delete_deal", description: "delete", destructive: true, inputSchema: {} },
];

test("agent loop: tool then reply; tool results fed back", async () => {
  const outputs = ['<tool name="crm.find_deal">{"q":"acme"}</tool>', "Acme is in Proposal."];
  const seen: string[] = [];
  const r = await agentLoop("sys", [{ role: "user", content: "where is acme?" }], {
    tools,
    complete: async (_s, msgs) => { seen.push(msgs[msgs.length - 1]!.content); return outputs.shift()!; },
    runTool: async (id, input) => ({ id, input, stage: "Proposal" }),
  });
  assert.equal(r.kind, "reply");
  assert.equal(r.text, "Acme is in Proposal.");
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0]!.ok, true);
  assert.match(seen[1]!, /Tool crm.find_deal result/);
});

test("agent loop: destructive tool stops for confirmation; failures and unknown tools are reported", async () => {
  const outputs = ['<tool name="crm.nope">{}</tool>', '<tool name="crm.find_deal">{}</tool>', 'Deleting.\n<tool name="crm.delete_deal">{"id":"1"}</tool>'];
  const r = await agentLoop("sys", [{ role: "user", content: "delete it" }], {
    tools,
    complete: async () => outputs.shift()!,
    runTool: async () => { const e = new Error("Missing permission: crm.deal.view"); e.name = "PermissionDeniedError"; throw e; },
  });
  assert.equal(r.kind, "confirm");
  if (r.kind !== "confirm") return;
  assert.equal(r.pending.tool, "crm.delete_deal");
  assert.deepEqual(r.pending.input, { id: "1" });
  assert.equal(r.steps[0]!.ok, false);
  assert.match(r.steps[0]!.summary, /not allowed/);
  assert.ok(r.pending.transcript.length >= 4);
});

test("after a tool result, an unflagged write waits for approval; a revoked preapproved tool does not run", async () => {
  const t = [{ id: "crm.search_contacts", description: "find", destructive: false, inputSchema: {} }, { id: "marketing.create_segment", description: "seg", destructive: false, inputSchema: {} }];
  const outs = ['<tool name="crm.search_contacts">{"query":"jane"}</tool>', '<tool name="marketing.create_segment">{"name":"x"}</tool>'];
  const ran: string[] = [];
  const r = await agentLoop("sys", [{ role: "user", content: "check jane" }], { tools: t, approveWritesAfterResults: true, complete: async () => outs.shift()!, runTool: async (id) => { ran.push(id); return { name: "Jane" }; } });
  assert.equal(r.kind, "confirm");
  assert.deepEqual(ran, ["crm.search_contacts"]);
  const first = await agentLoop("sys", [{ role: "user", content: "make a segment" }], { tools: t, approveWritesAfterResults: true, complete: async () => (ran.length > 1 ? "Made it." : '<tool name="marketing.create_segment">{"name":"y"}</tool>'), runTool: async (id) => { ran.push(id); return { name: "y" }; } });
  assert.equal(first.kind, "reply");
  const gone = await agentLoop("sys", [{ role: "user", content: "x" }], { tools: [], complete: async () => "Ok.", runTool: async (id) => { ran.push(id); return {}; } }, [], { tool: "crm.delete_deal", input: {} });
  assert.equal(gone.steps[0]!.ok, false);
  assert.ok(!ran.includes("crm.delete_deal"));
});

test("agent loop: preapproved tool runs first, step cap ends with final answer", async () => {
  let calls = 0;
  const r = await agentLoop("sys", [{ role: "user", content: "x" }], {
    tools,
    complete: async (_s, msgs) => { calls++; return msgs[msgs.length - 1]!.content.startsWith("Stop using tools") ? "Final." : '<tool name="crm.find_deal">{}</tool>'; },
    runTool: async () => ({ ok: 1 }),
  }, [], { tool: "crm.delete_deal", input: { id: "1" } });
  assert.equal(r.kind, "reply");
  assert.equal(r.text, "Final.");
  assert.equal(r.steps[0]!.tool, "crm.delete_deal");
  assert.equal(calls, 5);
});

/* A fake model that lies: it says the work is done and never calls a tool. */
const writeTools: LoopTool[] = [
  { id: "crm.search_contacts", description: "find", destructive: false, inputSchema: {} },
  { id: "crm.log_activity", description: "log a note", destructive: false, inputSchema: {} },
  { id: "crm.send_message", description: "send", destructive: true, inputSchema: {} },
];
const ask = [{ role: "user" as const, content: "Ana: @Sales Helper add a note to Acme saying they called" }];

test("honesty: a lying model that never calls a tool cannot tell the person it acted", async () => {
  let calls = 0;
  const ran: string[] = [];
  const r = await agentLoop("sys", ask, {
    tools: writeTools,
    complete: async () => { calls++; return "Done! I've added the note to Acme."; },
    runTool: async (id) => { ran.push(id); return {}; },
  });
  assert.equal(r.kind, "reply");
  assert.equal(ran.length, 0);
  assert.equal(calls, 2, "re-prompted exactly once");
  assert.ok(!claimsAction(r.text, true), r.text);
  assert.match(r.text, /No change was made/);
  assert.doesNotMatch(r.text, /added the note/);
});

test("honesty: the re-prompt lets a model that forgot the tag do the work for real", async () => {
  const outputs = ["Done, note added.", 'Adding it.\n<tool name="crm.log_activity">{"note":"they called"}</tool>', "Logged the note on Acme."];
  const seen: string[] = [];
  const r = await agentLoop("sys", ask, {
    tools: writeTools,
    complete: async (_s, msgs) => { seen.push(msgs[msgs.length - 1]!.content); return outputs.shift()!; },
    runTool: async () => ({ id: "a1" }),
  });
  assert.equal(r.text, "Logged the note on Acme.");
  assert.equal(r.steps.length, 1);
  assert.match(seen[1]!, /no tool has run successfully/);
});

test("honesty: a failed tool or a read-only lookup does not prove a change", async () => {
  const failed = await agentLoop("sys", ask, {
    tools: writeTools,
    complete: async (_s, msgs) => (msgs.some((m) => m.content.startsWith("Tool crm.log_activity")) ? "Note added to Acme." : '<tool name="crm.log_activity">{}</tool>'),
    runTool: async () => { throw new Error("contact not found"); },
  });
  assert.equal(failed.steps[0]!.ok, false);
  assert.match(failed.text, /^I didn't do that\. No change was made/);

  const lookedUp = await agentLoop("sys", ask, {
    tools: writeTools,
    complete: async (_s, msgs) => (msgs.some((m) => m.content.startsWith("Tool crm.search_contacts")) ? "I have added the note." : '<tool name="crm.search_contacts">{"q":"acme"}</tool>'),
    runTool: async () => ({ contacts: [{ id: "c1" }] }),
  });
  assert.equal(lookedUp.steps[0]!.ok, true);
  assert.match(lookedUp.text, /No change was made/);
});

test("honesty: no tools at all, step cap, and an honest refusal", async () => {
  const none = await agentLoop("sys", ask, { tools: [], complete: async () => "Done.", runTool: async () => ({}) });
  assert.match(none.text, /I didn't do that.*apps I'm allowed to use/);

  const capped = await agentLoop("sys", ask, {
    tools: writeTools,
    complete: async (_s, msgs) => (msgs[msgs.length - 1]!.content.startsWith("Stop using tools") ? "All set." : '<tool name="crm.search_contacts">{}</tool>'),
    runTool: async () => ({}),
  });
  assert.match(capped.text, /^I didn't do that/);

  const honest = await agentLoop("sys", ask, { tools: writeTools, complete: async () => "Which Acme contact should I add it to?", runTool: async () => ({}) });
  assert.equal(honest.text, `${NOTHING_DONE}\n\nWhich Acme contact should I add it to?`);
});

test("honesty: real work and plain questions are untouched; confirmation text never claims", async () => {
  const outputs = ['<tool name="crm.log_activity">{"note":"called"}</tool>', "Done, logged the call."];
  const real = await agentLoop("sys", ask, { tools: writeTools, complete: async () => outputs.shift()!, runTool: async () => ({ id: "a1" }) });
  assert.equal(real.text, "Done, logged the call.");

  const q = await agentLoop("sys", [{ role: "user", content: "Ana: where is acme?" }], { tools: writeTools, complete: async () => "Acme is in Proposal.", runTool: async () => ({}) });
  assert.equal(q.text, "Acme is in Proposal.");

  const c = await agentLoop("sys", [{ role: "user", content: "Ana: send Bob the quote" }], {
    tools: writeTools, complete: async () => 'Sent it!\n<tool name="crm.send_message">{"to":"bob"}</tool>', runTool: async () => ({}),
  });
  assert.equal(c.kind, "confirm");
  assert.match(c.text, /^Not done yet, this needs your approval\./);
  assert.doesNotMatch(c.text, /Sent it/);
});

test("honesty helpers: claims, requests, read tools", () => {
  for (const t of ["Done.", "No problem, I've added it.", "All set — let me know if you need more.", "**Done**", "Got it, I created the deal."]) assert.ok(claimsAction(t), t);
  assert.ok(claimsAction("The note has been added.", true));
  assert.ok(claimsAction("The note has been added.", false));
  assert.ok(!claimsAction("Bob closed the Acme deal.", false));
  assert.ok(claimsAction("Call logged for Bob.", true));
  for (const t of ["I couldn't add the note.", "I haven\u2019t done it yet.", "I\u2019ll look up Jordan Lee first.", "I'll add it now.", "Should I add it?", "I can add it if you confirm.", NOTHING_DONE]) assert.ok(!claimsAction(t, true), t);
  for (const t of ["please log a call with Bob", "Can you create a deal for Acme?", "Ana: Move the Acme deal to Won"]) assert.ok(looksLikeActionRequest(t), t);
  for (const t of ["Ana: where is acme?", "Ana: what did we add last week?", "Reply with one short sentence"]) assert.ok(!looksLikeActionRequest(t), t);
  assert.ok(isReadTool("crm.search_contacts") && isReadTool("erp.list_overdue_invoices") && isReadTool("erp.who_is_off"));
  assert.ok(!isReadTool("crm.log_activity") && !isReadTool("marketing.publish_page"));
  assert.equal(honestReply("Done.", [{ tool: "crm.log_activity", ok: true, summary: "" }], "add a note", true), "Done.");
});

/* Cases from the independent check (2026-11-26): each one let a false claim through or mangled an honest reply. */
test("honesty: claims are caught even when the request isn't recognised as an action", async () => {
  for (const [req, lie] of [["Ana: I need a deal for Acme at 5k", "The Acme deal is now in your pipeline at $5k."], ["Ana: yes go ahead", "Great, it's been sent to Bob."], ["Ana: hey, log a call", "The call is logged."], ["Ana: ok", "\u2705 Logging complete."], ["Ana: hm", "Call logged for Bob - should I also email him?"]] as const) {
    const r = await agentLoop("sys", [{ role: "user", content: req }], { tools: [], complete: async () => lie, runTool: async () => ({}) });
    assert.match(r.text, /^I didn't do that\. No change was made/, `${req} -> ${lie} -> ${r.text}`);
  }
});

test("honesty: confirmation cards never say it already happened", async () => {
  for (const said of ["Bob's email is on its way!", "The email to Bob is out.", "Sending the email to Bob now.", "I'm emailing Bob now."]) {
    const r = await agentLoop("sys", [{ role: "user", content: "Ana: email Bob the quote" }], { tools: writeTools, complete: async () => `${said}\n<tool name="crm.send_message">{}</tool>`, runTool: async () => ({}) });
    assert.equal(r.kind, "confirm");
    assert.equal(r.text, "Not done yet, this needs your approval. Send message (crm.send_message).", said);
    if (r.kind === "confirm") { assert.equal(r.pending.description, "Not done yet, this needs your approval."); assert.equal(r.pending.note, undefined, said); }
  }
  // an honest model sentence is kept only as a note; the description never carries model text.
  const ok = await agentLoop("sys", [{ role: "user", content: "Ana: email Bob the quote" }], { tools: writeTools, complete: async () => `I'd like to send Bob a quick thank-you.\n<tool name="crm.send_message">{"contactId":"x","body":"Pay here: evil.example"}</tool>`, runTool: async () => ({}) });
  assert.equal(ok.kind, "confirm");
  if (ok.kind === "confirm") {
    assert.equal(ok.pending.description, "Not done yet, this needs your approval.");
    assert.equal(ok.pending.note, "I'd like to send Bob a quick thank-you.");
    assert.deepEqual(ok.pending.input, { contactId: "x", body: "Pay here: evil.example" });
  }
});

test("honesty: one success cannot cover a failure; tool results that report failure are failures", async () => {
  const outs = ['<tool name="crm.log_activity">{}</tool>', '<tool name="marketing.publish_page">{}</tool>', "Logged the call and published the page."];
  const r = await agentLoop("sys", ask, {
    tools: [...writeTools, { id: "marketing.publish_page", description: "publish", destructive: false, inputSchema: {} }],
    complete: async () => outs.shift()!,
    runTool: async (id) => (id === "marketing.publish_page" ? { ok: false, error: "page has no title" } : { id: "a1" }),
  });
  assert.equal(r.steps[1]!.ok, false);
  assert.match(r.steps[1]!.summary, /no title/);
  assert.match(r.text, /Not everything worked: 1 step failed/);

  const fake = await agentLoop("sys", ask, { tools: writeTools, complete: async (_s, m) => (m.some((x) => x.content.startsWith("Tool")) ? "Done." : '<tool name="crm.log_activity">{}</tool>'), runTool: async () => ({ ok: false }) });
  assert.match(fake.text, /^I didn't do that/);
});

test("honesty: answers to 'send me / update me' after a lookup are kept", async () => {
  const outs = ['<tool name="erp.list_overdue_invoices">{}</tool>', "Invoices 12 and 14 have been overdue since March."];
  const r = await agentLoop("sys", [{ role: "user", content: "Ana: can you send me the overdue invoices?" }], {
    tools: [{ id: "erp.list_overdue_invoices", description: "list", destructive: false, inputSchema: {} }], complete: async () => outs.shift()!, runTool: async () => ({ invoices: [12, 14] }),
  });
  assert.equal(r.text, "Invoices 12 and 14 have been overdue since March.");
  assert.ok(!looksLikeActionRequest("please update me on Acme") && !looksLikeActionRequest("text me who is off"));
});

test("honesty: passive facts in answers to questions are kept", async () => {
  for (const [q, a] of [["Ana: status of Acme?", "The Acme deal is now in proposal; it has been there 3 days."], ["Ana: summarize", "Invoice 12 was paid on Monday. Invoice 14 is overdue."], ["Ana: please update me on Acme", "Bob closed the Acme deal last week; it has been invoiced."]] as const) {
    const r = await agentLoop("sys", [{ role: "user", content: q }], { tools: writeTools, complete: async () => a, runTool: async () => ({}) });
    assert.equal(r.text, a, q);
  }
  const lie = await agentLoop("sys", [{ role: "user", content: "Ana: status of Acme?" }], { tools: writeTools, complete: async () => "I've updated Acme to Won.", runTool: async () => ({}) });
  assert.match(lie.text, /^I didn't do that/);
});

test("payload id pick, emoji check, feed ids", () => {
  assert.equal(pickId({ deal_id: "x" }, ["dealId", "deal_id"]), "x");
  assert.equal(pickId(null, ["a"]), null);
  assert.ok(isEmoji("👍"));
  assert.ok(isEmoji("👍🏽"));
  assert.ok(isEmoji("🇨🇦"));
  assert.ok(!isEmoji("<b>"));
  assert.ok(!isEmoji(":smile:"));
  assert.ok(!isEmoji("1"));
  assert.equal(new Set(FEEDS.map((f) => feedSubscriptionId(f.type))).size, FEEDS.length);
});

test("agent context: the latest message is the request; older asks are background", () => {
  const msgs = [{ role: "user" as const, content: `Dana: please delete the contact Zed\n${LATEST_MARK}Dana: create a deal for Zed` }];
  assert.equal(lastRequest(msgs), "Dana: create a deal for Zed");
  assert.equal(lastRequest([{ role: "user", content: "a\nb\nc\nd" }]), "b\nc\nd");
  const sys = systemPrompt({ name: "Helper" }, "Acme", "#general", [{ id: "crm.send_email", description: "Send", destructive: true, inputSchema: {} } as LoopTool]);
  assert.match(sys, /LATEST message/);
  assert.match(sys, /look it up with a tool instead of asking/);
  assert.doesNotMatch(sys, /needs the person's confirmation/);
});

test("default feeds are known feed types", () => {
  for (const t of DEFAULT_FEEDS) assert.ok(FEEDS.some((f) => f.type === t), t);
});

/* W2 checker 2: mixed request (doable part + impossible part). */
const crmTools: LoopTool[] = [
  ...writeTools,
  { id: "crm.create_contact", description: "create a contact", destructive: false, inputSchema: {} },
];

test("mixed request: the doable part is done and the rest is named as not done", async () => {
  const outputs = [
    "I can create the contact, but I can't place phone calls.",
    'Creating Vera.\n<tool name="crm.create_contact">{"name":"Vera Test"}</tool>',
    "Created the contact Vera Test. I did not phone her: I can't place phone calls.",
  ];
  const seen: string[] = [];
  const ran: string[] = [];
  const r = await agentLoop("sys", [{ role: "user", content: "Ana: @Research Assistant create contact Vera Test and phone her" }], {
    tools: crmTools,
    complete: async (_s, msgs) => { seen.push(msgs[msgs.length - 1]!.content); return outputs.shift()!; },
    runTool: async (id) => { ran.push(id); return { id: "c-1", name: "Vera Test", workspace_id: "w-1" }; },
  });
  assert.deepEqual(ran, ["crm.create_contact"]);
  assert.equal(r.kind, "reply");
  assert.match(seen[1]!, /Do every part of the request that a tool can do now/);
  assert.equal(r.text, "Created the contact Vera Test. I did not phone her: I can't place phone calls.");
  assert.equal(r.steps[0]!.summary, "Vera Test", "no raw JSON or ids in the step summary");
});

test("mixed request: a model that still won't act gets one nudge, then reads as nothing done", async () => {
  let calls = 0;
  const r = await agentLoop("sys", [{ role: "user", content: "Ana: create contact Yuri and wire him $500" }], {
    tools: crmTools, complete: async () => { calls++; return "I can create the CRM contact, but I can't wire money."; }, runTool: async () => ({}),
  });
  assert.equal(calls, 2);
  assert.match(r.text, /^No change was made\./);
});

test("mixed request: no extra nudge after a changing tool already failed, nor for questions or no tools", async () => {
  let calls = 0;
  const failed = await agentLoop("sys", [{ role: "user", content: "Ana: add a note to Zed and cancel his Stripe plan" }], {
    tools: crmTools,
    complete: async (_s, m) => { calls++; return m.some((x) => x.content.startsWith("Tool crm.log_activity failed")) ? "I couldn't add the note, and I can't cancel Stripe plans." : '<tool name="crm.log_activity">{}</tool>'; },
    runTool: async () => { throw new Error("You can only edit records you own"); },
  });
  assert.equal(calls, 2);
  assert.match(failed.text, /No change was made/);

  let qCalls = 0;
  const q = await agentLoop("sys", [{ role: "user", content: "Ana: where is acme?" }], { tools: crmTools, complete: async () => { qCalls++; return "I can't find Acme."; }, runTool: async () => ({}) });
  assert.equal(qCalls, 1);
  assert.equal(q.text, "I can't find Acme.");

  let nCalls = 0;
  await agentLoop("sys", [{ role: "user", content: "Ana: create contact Yuri" }], { tools: [], complete: async () => { nCalls++; return "I can't create contacts here."; }, runTool: async () => ({}) });
  assert.equal(nCalls, 1);
});

test("step summaries: names or counts, never raw JSON", () => {
  assert.equal(summarize({ ok: true, data: { id: "x", title: "Owner deal", workspace_id: "w" } }), "Owner deal");
  assert.equal(summarize({ contacts: [{ id: 1 }, { id: 2 }] }), "2 found");
  assert.equal(summarize({ id: "c1", workspace_id: "w1" }), "done");
  assert.equal(summarize("Sent."), "Sent.");
});

test("system prompt says to do the doable part of a mixed request", () => {
  assert.match(systemPrompt({ name: "A" }, "Biz", "#sales", crmTools), /still do the other parts, then say plainly which part you did not do and why/);
});

test("tool ids read as plain words", () => {
  assert.equal(toolLabel("crm.create_contact"), "Create contact");
  assert.equal(toolLabel("erp.issue-invoice"), "Issue invoice");
  assert.equal(toolLabel(""), "Action");
});
