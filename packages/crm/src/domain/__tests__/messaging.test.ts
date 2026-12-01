import { test } from "node:test";
import assert from "node:assert/strict";
import { extractReplyToken, isAutoReply, matchReply, referencedFields, renderTemplate, tokenFromBytes, type ReplyIndex } from "../messaging.ts";

test("merge fields: values, fallbacks, missing, unknown, html escaping, no injection", () => {
  const data = { contact: { first_name: "Ana", last_name: "", company: { name: "<Acme & Co>" } }, deal: { title: "{{contact.first_name}}" } };
  const r = renderTemplate('Hi {{ contact.first_name }} {{contact.last_name | "friend"}}, re {{deal.title}} {{contact.title}} {{secret.key}} {{contact}}', data);
  assert.equal(r.text, "Hi Ana friend, re {{contact.first_name}}  {{secret.key}} {{contact}}");
  assert.deepEqual(r.missing, ["contact.title"]);
  assert.deepEqual(r.unknown, ["secret.key", "contact"]);
  assert.equal(renderTemplate("{{contact.company.name}}", data, { html: true }).text, "&lt;Acme &amp; Co&gt;");
  assert.equal(renderTemplate('{{contact.x | "a \\"b\\""}}', data).text, 'a "b"');
  assert.equal(renderTemplate("{{contact.__proto__}}", data).text, "{{contact.__proto__}}"); // not a field token: left verbatim, never resolved
  assert.equal(renderTemplate("{{contact.constructor}}", data).text, ""); // own props only
  assert.equal(renderTemplate("{{contact.company}}", data).text, ""); // objects never stringify
  assert.deepEqual(referencedFields("{{contact.first_name}} {{Deal.Title}} {{contact.first_name}}"), ["contact.first_name", "deal.title"]);
});

const ix: ReplyIndex = {
  enrollmentByToken: (t) => (t === "abcdef0123456789" ? "en-token" : null),
  outboundByMessageId: (id) => (id === "out-1@one.test" ? { enrollmentId: "en-hdr", contactId: "k1", threadKey: "out-1@one.test" } : null),
  contactByEmail: (e) => (e === "ana@acme.example" ? "k1" : null),
  contactByPhone: (p) => (p === "+14165550100" ? "k2" : null),
  contactByTelegramChat: (c) => (c === "777" ? "k3" : null),
  activeEnrollmentFor: (c) => `active-${c}`,
};

test("reply matching order: token, In-Reply-To, References, sender; sms; telegram; unknown", () => {
  assert.equal(extractReplyToken(["Sales <reply+abcdef0123456789@in.one.test>"]), "abcdef0123456789");
  assert.equal(extractReplyToken(["reply+short@x.test"]), null);
  const tok = matchReply({ channel: "email", from: "Ana <ana@acme.example>", to: ["reply+abcdef0123456789@in.one.test"], inReplyTo: "<out-1@one.test>" }, ix);
  assert.deepEqual([tok.matchedBy, tok.enrollmentId, tok.contactId], ["token", "en-token", "k1"]);
  const hdr = matchReply({ channel: "email", from: "x@y.test", to: ["sales@acme-io.example"], inReplyTo: "<out-1@one.test>" }, ix);
  assert.deepEqual([hdr.matchedBy, hdr.enrollmentId, hdr.threadKey], ["in_reply_to", "en-hdr", "out-1@one.test"]);
  const refs = matchReply({ channel: "email", from: "x@y.test", references: ["<out-1@one.test>", "<other@x>"] }, ix);
  assert.equal(refs.matchedBy, "references");
  const sender = matchReply({ channel: "email", from: "ANA@acme.example" }, ix);
  assert.deepEqual([sender.matchedBy, sender.enrollmentId], ["sender", "active-k1"]);
  assert.equal(matchReply({ channel: "email", from: "nobody@x.test" }, ix).matchedBy, "none");
  const sms = matchReply({ channel: "sms", from: "+1 416-555-0100" }, ix);
  assert.deepEqual([sms.contactId, sms.threadKey], ["k2", "sms:+14165550100"]);
  const tg = matchReply({ channel: "telegram", telegramChatId: 777 }, ix);
  assert.deepEqual([tg.matchedBy, tg.contactId], ["telegram_chat", "k3"]);
  assert.equal(matchReply({ channel: "telegram", telegramChatId: 1 }, ix).matchedBy, "none");
});

test("auto-reply detection", () => {
  assert.ok(isAutoReply({ "Auto-Submitted": "auto-replied" }));
  assert.ok(!isAutoReply({ "Auto-Submitted": "no" }));
  assert.ok(isAutoReply({ Precedence: "bulk" }));
  assert.ok(isAutoReply({}, "Out of Office: back Monday"));
  assert.ok(isAutoReply({}, "Automatic reply: Re: proposal"));
  assert.ok(!isAutoReply({}, "Re: proposal — looks good"));
});

test("tokens", () => {
  const t = tokenFromBytes(new Uint8Array(32).fill(171));
  assert.equal(t.length, 64);
  assert.match(t, /^[0-9a-f]+$/);
  assert.throws(() => tokenFromBytes(new Uint8Array(8)));
});
